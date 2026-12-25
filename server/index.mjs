#!/usr/bin/env node
/**
 * 蘑菇鸭本地 Web 模式入口（不依赖 Electron）：
 *   pnpm build:web && pnpm start:web
 *
 * 同时提供 dist-web/ 静态资源与 /api/*；默认只监听 127.0.0.1，数据写入 .moguya-data/。
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWebApi } from './httpApi.mjs';
import { resolveServerPaths } from './paths.mjs';
import { loadLocalEnv } from './loadEnv.mjs';
import { formatHardwareStartupLine, getHardwareSnapshot } from './hardware.mjs';
import { createMcpHttpHandler, isAgentHttpPath } from './agent/httpServer.mjs';

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

function mimeFor(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

async function fileExists(filePath) {
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * 启动本地 Web 服务。导出以便测试直接调用。
 * @param {{port?: number, host?: string, rootDir?: string, dataDir?: string, pluginsRoot?: string, webDistDir?: string, quiet?: boolean}} opts
 */
export async function startWebServer(opts = {}) {
  if (!opts.rootDir) loadLocalEnv();
  const paths = resolveServerPaths({ rootDir: opts.rootDir, env: process.env });
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : paths.dataDir;
  const pluginsRoot = opts.pluginsRoot ? path.resolve(opts.pluginsRoot) : paths.pluginsRoot;
  const webDistDir = opts.webDistDir ? path.resolve(opts.webDistDir) : paths.webDistDir;
  const host = opts.host || process.env.MOGUYA_WEB_HOST || '127.0.0.1';
  const port = Number(opts.port ?? process.env.MOGUYA_WEB_PORT ?? 4173);
  const quiet = opts.quiet === true;
  const log = quiet
    ? { log: () => {}, warn: () => {}, error: (...a) => console.error(...a) }
    : console;

  const api = createWebApi({ dataDir, pluginsRoot, log });
  /** Web 站点同源挂载的 MCP HTTP 端点（/mcp、/sse、/health、/.well-known/moguya-agent.json）。 */
  let agentHandler = null;
  let agentBase = '';

  // 启动时探测本地显卡并打印一行摘要；探测失败只提示，不影响服务启动。
  let hardwareSnapshot = null;
  try {
    hardwareSnapshot = await getHardwareSnapshot();
  } catch (e) {
    if (!quiet) {
      console.log(
        `本地显卡：检测失败（${e instanceof Error ? e.message : String(e)}）；安装插件前会再尝试检测。`,
      );
    }
    hardwareSnapshot = null;
  }

  async function serveStatic(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Method Not Allowed');
      return;
    }
    let pathname = '/';
    try {
      pathname = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }
    const distIndex = path.join(webDistDir, 'index.html');
    const hasDist = await fileExists(distIndex);
    if (!hasDist) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><meta charset="utf-8"><title>蘑菇鸭 Web</title><body style="font-family:system-ui;padding:32px;background:#141414;color:#eee"><h2>尚未构建 Web 前端</h2><p>请先运行 <code>pnpm build:web</code>，再执行 <code>pnpm start:web</code>；开发时可直接运行 <code>pnpm dev:web</code>。</p></body>',
      );
      return;
    }
    const normalized = path.posix.normalize(pathname);
    const relative = normalized.replace(/^\/+/, '');
    const target = path.resolve(webDistDir, relative);
    const inside = target === webDistDir || target.startsWith(webDistDir + path.sep);
    let filePath = inside ? target : '';
    let serveIndex = false;
    if (!filePath || !(await fileExists(filePath))) {
      if (!path.extname(pathname)) {
        filePath = distIndex;
        serveIndex = true;
      } else {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Not Found');
        return;
      }
    }
    try {
      const data = await fs.readFile(filePath);
      res.statusCode = 200;
      res.setHeader('Content-Type', mimeFor(filePath));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const isHashedAsset = filePath.includes(`${path.sep}assets${path.sep}`);
      res.setHeader(
        'Cache-Control',
        serveIndex || filePath.endsWith('index.html')
          ? 'no-cache'
          : isHashedAsset
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
      );
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(`读取静态文件失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url.startsWith('/api/')) {
      void api.handle(req, res);
      return;
    }
    let pathname = '';
    try {
      pathname = new URL(url, 'http://127.0.0.1').pathname;
    } catch {
      pathname = '';
    }
    if (agentHandler && pathname && isAgentHttpPath(pathname)) {
      void Promise.resolve(agentHandler(req, res)).catch((e) => {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('Internal Server Error');
        }
        log.error('[moguya-web] MCP Agent 请求失败', e);
      });
      return;
    }
    void serveStatic(req, res).catch((e) => {
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.end('Internal Server Error');
      }
      log.error('[moguya-web] 静态请求失败', e);
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (e) => {
      if (e && e.code === 'EADDRINUSE') {
        reject(
          new Error(
            `端口 ${port} 已被占用，请设置环境变量 MOGUYA_WEB_PORT 使用其他端口（例如 MOGUYA_WEB_PORT=4174）`,
          ),
        );
      } else {
        reject(e);
      }
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const actualPort = server.address()?.port ?? port;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `http://${displayHost}:${actualPort}/`;
  agentBase = `http://${displayHost}:${actualPort}`;
  try {
    // 在 listen 之后创建，确保 mcpUrl / sseUrl / discovery 使用实际端口（含 port=0 的测试）。
    agentHandler = createMcpHttpHandler({
      dataDir,
      pluginsRoot,
      log,
      serveIndex: false,
      mcpUrl: `${agentBase}/mcp`,
      sseUrl: `${agentBase}/sse`,
      webUrl: `${agentBase}/`,
    });
  } catch (e) {
    log.warn?.(
      `[moguya-web] 挂载 MCP Agent 网关失败：${e instanceof Error ? e.message : String(e)}`,
    );
    agentHandler = null;
  }
  server.on('close', () => {
    void Promise.resolve(agentHandler?.close?.()).catch(() => {});
  });
  if (!quiet) {
    console.log(`\n蘑菇鸭 · 本地 Web 模式已启动`);
    console.log(`  ${formatHardwareStartupLine(hardwareSnapshot)}`);
    console.log(`  地址: ${url}`);
    if (agentHandler) {
      console.log(`  MCP: ${agentBase}/mcp（Streamable HTTP；SSE: ${agentBase}/sse）`);
      console.log(`  发现: ${agentBase}/.well-known/moguya-agent.json`);
    }
    console.log(`  数据: ${dataDir}`);
    console.log(`  插件: ${pluginsRoot}`);
    if (host !== '127.0.0.1' && host !== 'localhost') {
      console.log(`  注意: 当前监听 ${host}，局域网内其他设备可访问；请勿在不可信网络使用。`);
    }
    console.log('  按 Ctrl+C 退出\n');
  }
  return {
    server,
    url,
    port: actualPort,
    host,
    dataDir,
    pluginsRoot,
    webDistDir,
    api,
    hardware: hardwareSnapshot,
    agent: agentHandler,
  };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startWebServer().catch((e) => {
    console.error('[moguya-web] 启动失败：', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}

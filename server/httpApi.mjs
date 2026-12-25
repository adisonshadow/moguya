/**
 * 本地 Web 模式的 HTTP API（仅监听 127.0.0.1，由 server/index.mjs 或 Vite 中间件挂载）。
 *
 * 端点与渲染进程 web bridge 的 window.yiman 方法一一对应；Electron 仍走 IPC。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWebRuntime } from './webRuntime.mjs';
import {
  checkPluginInstall,
  getPluginInstallJob,
  listPlugins,
  runPlugin,
  startPluginInstall,
  testProvider,
} from './pluginHost.mjs';
import { APP_VERSION } from './appInfo.mjs';
import { matteImageFromDataUrlWithLlm } from './imageMatting.mjs';
import { checkComfyuiInstallDir } from './comfyuiInstallDir.mjs';
import { getHardwareSnapshot } from './hardware.mjs';
import { buildAgentManifest } from './agent/manifest.mjs';

const MAX_BODY_BYTES = Number(process.env.MOGUYA_MAX_BODY_BYTES) || 96 * 1024 * 1024;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(text);
}

async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared && declared > maxBytes) {
    throw new HttpError(413, `请求体过大（上限 ${Math.round(maxBytes / 1024 / 1024)} MB）`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new HttpError(413, `请求体过大（上限 ${Math.round(maxBytes / 1024 / 1024)} MB）`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf-8').replace(/^\uFEFF/, ''));
  } catch {
    throw new HttpError(400, '请求体不是有效的 JSON');
  }
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'URL 编码无效');
  }
}

export function createWebApi({ dataDir, pluginsRoot, log = console } = {}) {
  if (!dataDir) throw new Error('createWebApi 需要 dataDir');
  if (!pluginsRoot) throw new Error('createWebApi 需要 pluginsRoot');
  const runtime = createWebRuntime({ dataDir });
  const resolvedPluginsRoot = path.resolve(pluginsRoot);

  async function handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, error: 'URL 无效' });
      return;
    }
    const pathname = url.pathname;

    try {
      // 读取硬件快照（带缓存；任何异常都降级为 null，不阻断其它 API）。
      async function readHardware({ refresh = false } = {}) {
        try {
          return await getHardwareSnapshot({ refresh });
        } catch (e) {
          log?.warn?.('[webApi] 读取本地显卡信息失败：', e instanceof Error ? e.message : e);
          return null;
        }
      }

      // ---------- 本地显卡 ----------
      if (method === 'GET' && pathname === '/api/hardware') {
        const snapshot = await readHardware();
        sendJson(res, 200, snapshot || { ok: false, available: false, error: '读取本地显卡信息失败' });
        return;
      }
      if (method === 'POST' && pathname === '/api/hardware/refresh') {
        const snapshot = await readHardware({ refresh: true });
        sendJson(res, 200, snapshot || { ok: false, available: false, error: '读取本地显卡信息失败' });
        return;
      }

      // ---------- Agent / MCP 发现清单 ----------
      if (method === 'GET' && pathname === '/api/agent/discovery') {
        // Web 站点本身也挂载 /mcp 与 /sse；按当前请求的 origin 生成，避免与 4399 独立网关混淆。
        const host = req.headers?.host || `127.0.0.1:${Number(process.env.MOGUYA_WEB_PORT) || 4173}`;
        const origin = `http://${host}`;
        sendJson(
          res,
          200,
          buildAgentManifest({
            mcpUrl: `${origin}/mcp`,
            sseUrl: `${origin}/sse`,
            webUrl: `${origin}/`,
            repoRoot: REPO_ROOT,
          }),
        );
        return;
      }

      // ---------- 健康检查 ----------
      if (method === 'GET' && pathname === '/api/health') {
        let pluginCount = 0;
        try {
          pluginCount = (
            await listPlugins({
              pluginsRoot: resolvedPluginsRoot,
              getSettings: runtime.getSettings,
              log,
            })
          ).length;
        } catch {
          pluginCount = 0;
        }
        let hardware = null;
        try {
          const snapshot = await readHardware();
          if (snapshot) {
            hardware = {
              available: snapshot.available === true,
              summary: snapshot.summary,
              vramGb: snapshot.vramGb ?? null,
              source: snapshot.source,
            };
          }
        } catch {
          hardware = null;
        }
        sendJson(res, 200, {
          ok: true,
          mode: 'web',
          appVersion: APP_VERSION,
          dataDir: runtime.dataDir,
          pluginCount,
          node: process.version,
          ...(hardware ? { hardware } : {}),
        });
        return;
      }

      // ---------- 设置 ----------
      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, await runtime.getSettings());
        return;
      }
      if (method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await runtime.saveSettings(body));
        return;
      }
      if (method === 'POST' && pathname === '/api/local-comfyui/check-install-dir') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await checkComfyuiInstallDir(body?.installDir));
        return;
      }

      // ---------- 图像插件 ----------
      if (method === 'GET' && pathname === '/api/plugins') {
        const hardware = await readHardware();
        const list = await listPlugins({
          pluginsRoot: resolvedPluginsRoot,
          getSettings: runtime.getSettings,
          ...(hardware ? { hardware } : {}),
          log,
        });
        sendJson(res, 200, list);
        return;
      }
      const pluginInstallMatch = /^\/api\/plugins\/([^/]+)\/install(?:-(check|status))?$/.exec(
        pathname,
      );
      if (pluginInstallMatch) {
        const pluginId = decodeSegment(pluginInstallMatch[1]);
        const action = pluginInstallMatch[2] || '';
        if (method === 'GET' && action === 'check') {
          const status = await checkPluginInstall({
            pluginsRoot: resolvedPluginsRoot,
            pluginId,
            getSettings: runtime.getSettings,
          });
          sendJson(res, 200, status);
          return;
        }
        if (method === 'POST' && action === '') {
          const body = await readJsonBody(req);
          const hardware = await readHardware();
          const result = await startPluginInstall({
            pluginsRoot: resolvedPluginsRoot,
            pluginId,
            getSettings: runtime.getSettings,
            ...(hardware ? { hardware } : {}),
            acknowledgeHardwareWarning: body?.acknowledgeHardwareWarning === true,
            log,
          });
          sendJson(res, 200, result);
          return;
        }
        if (method === 'GET' && action === 'status') {
          sendJson(res, 200, { ok: true, job: getPluginInstallJob(pluginId) });
          return;
        }
      }
      if (method === 'POST' && pathname === '/api/plugins/run') {
        const body = await readJsonBody(req);
        const result = await runPlugin({
          pluginsRoot: resolvedPluginsRoot,
          getSettings: runtime.getSettings,
          request: body,
          log,
        });
        sendJson(res, 200, result);
        return;
      }
      if (method === 'POST' && pathname === '/api/providers/test') {
        const body = await readJsonBody(req);
        const result = await testProvider({
          getSettings: runtime.getSettings,
          target: body,
        });
        sendJson(res, 200, result);
        return;
      }

      // ---------- 旧「抠图」：仅大模型 API（与 Electron 实现共用同一函数） ----------
      if (method === 'POST' && pathname === '/api/matte') {
        const body = await readJsonBody(req);
        const result = await matteImageFromDataUrlWithLlm({
          settings: await runtime.getSettings(),
          image: body?.image,
          modelId: body?.modelId,
        });
        sendJson(res, 200, result);
        return;
      }

      // ---------- 图片项目 ----------
      if (method === 'GET' && pathname === '/api/image-projects') {
        sendJson(res, 200, await runtime.listProjects());
        return;
      }
      if (method === 'POST' && pathname === '/api/image-projects') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await runtime.createProject(body));
        return;
      }
      const projectMatch = /^\/api\/image-projects\/([^/]+)(?:\/(doc|rename|cover))?$/.exec(pathname);
      if (projectMatch) {
        const id = decodeSegment(projectMatch[1]);
        const action = projectMatch[2] || '';
        if (method === 'GET' && action === 'doc') {
          sendJson(res, 200, await runtime.loadProjectDoc(id));
          return;
        }
        if (method === 'POST' && action === 'doc') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await runtime.saveProjectDoc({ ...body, id }));
          return;
        }
        if (method === 'POST' && action === 'rename') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await runtime.renameProject(id, body?.name));
          return;
        }
        if (method === 'POST' && action === 'cover') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await runtime.saveProjectCover(id, body?.base64Png));
          return;
        }
        if (method === 'GET' && action === 'cover') {
          const buf = await runtime.readProjectCover(id);
          if (!buf) {
            sendJson(res, 404, { ok: false, error: '没有封面' });
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'image/png');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.end(buf);
          return;
        }
        if (method === 'DELETE' && action === '') {
          sendJson(res, 200, await runtime.deleteProject(id));
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: `未找到 API：${method} ${pathname}` });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const message = e instanceof Error ? e.message : String(e);
      if (status >= 500) log?.error?.('[webApi] 请求失败', method, pathname, e);
      sendJson(res, status, { ok: false, error: message });
    }
  }

  /** Connect/Express 风格中间件；非 /api/ 请求交给下一个中间件。 */
  function middleware(req, res, next) {
    if (!req.url || !req.url.startsWith('/api/')) {
      if (typeof next === 'function') next();
      return Promise.resolve(false);
    }
    return handle(req, res).then(() => true);
  }

  return { runtime, handle, middleware };
}

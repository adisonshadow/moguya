/**
 * 蘑菇鸭 MCP HTTP 传输层（Node 原生 http，无额外依赖）。
 *
 * 路由：
 *   POST   /mcp                            Streamable HTTP（JSON-RPC 2.0，单条或批量；通知返回 202 空 body）
 *   GET    /mcp                            405 JSON（提示改用 POST；如需旧版 SSE 用 /sse）
 *   DELETE /mcp                            204（无状态，无会话可删）
 *   GET    /sse                            旧版 MCP SSE 传输（endpoint 事件 → POST /messages?sessionId=...）
 *   POST   /messages?sessionId=...         旧版 SSE 的消息入口（响应经 SSE 的 message 事件返回）
 *   GET    /health                         健康检查（无需 MCP initialize；设置 token 时需鉴权）
 *   GET    /.well-known/moguya-agent.json  发现清单（由 manifest.mjs 动态生成，与 tools/list 不漂移）
 *   GET    /                               简短连接说明页（serveIndex:false 时 404，方便挂到已有站点）
 *
 * 安全：默认只监听 127.0.0.1；可选 MOGUYA_AGENT_TOKEN（Authorization: Bearer <token>）保护所有路由。
 * 可复用：
 *   const handler = createMcpHttpHandler({ dataDir, pluginsRoot, webUrl: 'http://127.0.0.1:4173', mcpUrl: 'http://127.0.0.1:4173/mcp', sseUrl: 'http://127.0.0.1:4173/sse' });
 *   // 在已有 server 中：if (isAgentHttpPath(pathname)) return handler(req, res);
 *   await handler.close();
 */
import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

import { APP_VERSION } from '../appInfo.mjs';
import {
  AGENT_DISPLAY_NAME,
  AGENT_SERVER_NAME,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MCP_PORT,
  DEFAULT_WEB_PORT,
} from './constants.mjs';
import { createAgentGateway } from './gateway.mjs';
import { buildAgentManifest } from './manifest.mjs';
import { createMcpCore, rpcError } from './mcpCore.mjs';
import { TOOL_NAMES } from './tools.mjs';

/** 可挂载到已有站点上的 agent 路由（供 server/index.mjs / vitePlugin 路由判断）。 */
export const AGENT_HTTP_PATHS = Object.freeze([
  '/mcp',
  '/health',
  '/.well-known/moguya-agent.json',
  '/sse',
  '/messages',
]);

export function isAgentHttpPath(pathname) {
  const pathValue = String(pathname || '');
  return (
    pathValue === '/mcp' ||
    pathValue === '/health' ||
    pathValue === '/.well-known/moguya-agent.json' ||
    pathValue === '/sse' ||
    pathValue === '/messages'
  );
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function errText(error) {
  return error instanceof Error ? error.message : String(error);
}

function isLoopbackHost(host) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host || '').toLowerCase());
}

/** 读取端口类环境变量；空/非法 → null。0 是合法临时端口，不能按 falsy 丢弃。 */
function envPortOf(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null;
}

function originOf(url, fallback = `http://127.0.0.1:${DEFAULT_MCP_PORT}`) {
  try {
    return new URL(String(url)).origin;
  } catch {
    return fallback;
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  try {
    return timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function bearerFromRequest(req) {
  const header = req.headers?.authorization;
  if (typeof header !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

/** 读取请求体，带体积上限（超限时不无限占用内存，等请求结束后返回 tooLarge）。 */
function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      // 提前知道超限：丢弃内容，但仍等待请求结束，避免直接断开导致客户端收不到 413。
      req.resume();
      resolve({ tooLarge: true, buffer: Buffer.alloc(0) });
      return;
    }
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(tooLarge ? { tooLarge: true, buffer: Buffer.alloc(0) } : { tooLarge: false, buffer: Buffer.concat(chunks) });
    });
    req.on('error', (error) => reject(error));
  });
}

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(
    status,
    baseHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders,
    }),
  );
  res.end(body);
}

function sendText(res, status, body, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(
    status,
    baseHeaders({
      'Content-Type': contentType,
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders,
    }),
  );
  res.end(body);
}

function sendEmpty(res, status, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, baseHeaders({ 'Content-Length': '0', ...extraHeaders }));
  res.end();
}

function tinyHtmlPage({ mcpUrl, sseUrl, webUrl, healthUrl, discoveryUrl, tokenRequired }) {
  const toolList = TOOL_NAMES.map((name) => `<code>${escapeHtml(name)}</code>`).join(' · ');
  return [
    '<!doctype html>',
    '<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(AGENT_DISPLAY_NAME)} · MCP 网关</title>`,
    '<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;max-width:860px;margin:40px auto;padding:0 20px;line-height:1.65;color:#1f2328;background:#f7f7f8}code{background:#eceef1;border-radius:4px;padding:1px 5px;font-size:90%}pre{background:#16181d;color:#e8eaed;padding:14px 16px;border-radius:8px;overflow:auto}a{color:#0b57d0}.card{background:#fff;border:1px solid #e2e4e8;border-radius:10px;padding:18px 22px;margin:16px 0}</style>',
    '</head><body>',
    `<h1>${escapeHtml(AGENT_DISPLAY_NAME)} · MCP 网关</h1>`,
    `<p>版本 ${escapeHtml(APP_VERSION)} · ${TOOL_NAMES.length} 个工具。本页仅用于确认网关已运行；豆包工作 / DeepSeek Harness / 其他 MCP 客户端请连接下面的地址。</p>`,
    '<div class="card">',
    `<p><b>Streamable HTTP（首选）</b>：<code>${escapeHtml(mcpUrl)}</code>（POST JSON-RPC 2.0；notification 返回 202）</p>`,
    `<p><b>旧版 SSE</b>：<code>${escapeHtml(sseUrl)}</code> → <code>POST /messages?sessionId=…</code></p>`,
    `<p><b>健康检查</b>：<a href="${escapeHtml(healthUrl)}">${escapeHtml(healthUrl)}</a> · <b>发现清单</b>：<a href="${escapeHtml(discoveryUrl)}">${escapeHtml(discoveryUrl)}</a></p>`,
    `<p><b>蘑菇鸭 Web UI</b>：<a href="${escapeHtml(webUrl)}">${escapeHtml(webUrl)}</a>（未启动时可调用工具 <code>moguya_start_web</code> 或运行 <code>pnpm start:web</code>）</p>`,
    tokenRequired ? '<p><b>鉴权</b>：已启用 MOGUYA_AGENT_TOKEN，所有 HTTP 请求需带 <code>Authorization: Bearer &lt;token&gt;</code>。</p>' : '<p><b>鉴权</b>：未设置 token（默认仅本机回环访问，请勿暴露到公网）。</p>',
    '</div>',
    '<div class="card"><p><b>工具</b>：</p><p>',
    toolList,
    '</p></div>',
    '<div class="card"><p><b>DeepSeek Harness（stdio）</b>：</p><pre>node scripts/moguya-mcp-stdio.mjs</pre><p>或安装 <code>integrations/dsh/moguya</code> 本地 bundle（自动以 stdio 拉起网关，工具名为 <code>mcp__moguya__&lt;name&gt;</code>）。</p></div>',
    '<p>说明：默认只监听 127.0.0.1；非回环监听需 <code>MOGUYA_AGENT_ALLOW_REMOTE=1</code>。详见 <code>docs/AGENT-INTEGRATION.md</code>。</p>',
    '</body></html>',
  ].join('\n');
}

/**
 * 创建可挂载的 MCP HTTP handler：`handler(req, res)`。
 *
 * 可传 `gateway`/`core`（复用已有实例），也可只传 `{dataDir, pluginsRoot, webUrl, mcpUrl}` 让本函数创建。
 * 挂载到已有站点时请传 `mcpUrl`（如 http://127.0.0.1:4173/mcp）、`sseUrl`、`webUrl`，且不要传 autoWeb。
 * handler 附带 `.gateway` `.core` `.close()` `.sseSessions` 等属性。
 */
export function createMcpHttpHandler(options = {}) {
  const log = options.log || console;
  const maxBodyBytes =
    Number(options.maxBodyBytes) > 0 ? Number(options.maxBodyBytes) : Number(process.env.MOGUYA_AGENT_MAX_BODY_BYTES) || DEFAULT_MAX_BODY_BYTES;
  const token = asText(options.token !== undefined ? options.token : process.env.MOGUYA_AGENT_TOKEN);
  const serveIndex = options.serveIndex !== false;

  const ownsGateway = !options.gateway;
  const gateway =
    options.gateway ||
    createAgentGateway({
      dataDir: options.dataDir,
      pluginsRoot: options.pluginsRoot,
      rootDir: options.rootDir,
      webUrl: typeof options.webUrl === 'string' ? options.webUrl : undefined,
      mcpUrl: typeof options.mcpUrl === 'string' ? options.mcpUrl : undefined,
      sseUrl: typeof options.sseUrl === 'string' ? options.sseUrl : undefined,
      autoWeb: false,
      log,
    });
  const core = options.core || createMcpCore({ gateway, log });

  /** 当前端点（支持函数以便 port=0 时在 listen 后给实际端口）。 */
  function currentEndpoints() {
    const resolveValue = (value, fallback) => (typeof value === 'function' ? value() : value) || fallback;
    const mcpUrl = resolveValue(options.mcpUrl, gateway.state?.mcpUrl || gateway.mcpUrl);
    const sseUrl = resolveValue(options.sseUrl, gateway.state?.sseUrl || gateway.sseUrl);
    const origin = originOf(mcpUrl);
    const webUrl = (
      (typeof options.webUrl === 'function' ? options.webUrl() : options.webUrl) ||
      gateway.state?.web?.url ||
      asText(process.env.MOGUYA_WEB_URL) ||
      `http://127.0.0.1:${Number(process.env.MOGUYA_WEB_PORT) || DEFAULT_WEB_PORT}`
    ).replace(/\/+$/, '');
    const healthUrl = origin + '/health';
    const discoveryUrl = origin + '/.well-known/moguya-agent.json';
    return { mcpUrl, sseUrl, webUrl, healthUrl, discoveryUrl };
  }

  /** sessionId -> { res, keepAlive }（旧版 SSE）。 */
  const sseSessions = new Map();

  function applyCors(req, res) {
    const origin = req.headers?.origin;
    if (typeof origin === 'string' && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
      );
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
      res.setHeader('Access-Control-Max-Age', '600');
    }
  }

  // ------------------------------ 路由处理 ------------------------------

  async function handleMcpPost(req, res) {
    let body;
    try {
      body = await readRequestBody(req, maxBodyBytes);
    } catch (error) {
      sendJson(res, 400, rpcError(null, -32700, `读取请求体失败：${errText(error)}`));
      return;
    }
    if (body.tooLarge) {
      sendJson(res, 413, rpcError(null, -32600, `请求体过大：上限 ${Math.round(maxBodyBytes / 1024 / 1024)} MB`));
      return;
    }
    const text = body.buffer.toString('utf8').trim();
    if (!text) {
      sendJson(res, 400, rpcError(null, -32700, '解析错误：请求体为空'));
      return;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      sendJson(res, 400, rpcError(null, -32700, '解析错误：请求不是有效 JSON'));
      return;
    }
    let response;
    try {
      response = await core.handleMessage(message);
    } catch (error) {
      log?.warn?.(`[moguya-mcp] 处理 JSON-RPC 失败：${errText(error)}`);
      response = rpcError(
        Array.isArray(message) ? null : message && typeof message === 'object' && 'id' in message ? message.id : null,
        -32603,
        '服务器内部错误',
      );
    }
    if (response === null || response === undefined) {
      // 通知（如 notifications/initialized）或仅含通知的批量请求：202 且无 body。
      sendEmpty(res, 202);
      return;
    }
    sendJson(res, 200, response);
  }

  function handleSseGet(req, res) {
    res.writeHead(
      200,
      baseHeaders({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      }),
    );
    const sessionId = randomUUID();
    const endpoint = `/messages?sessionId=${encodeURIComponent(sessionId)}`;
    res.write(': moguya mcp legacy sse\n\n');
    res.write(`event: endpoint\ndata: ${endpoint}\n\n`);
    const keepAlive = setInterval(() => {
      try {
        if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 25_000);
    keepAlive.unref?.();
    sseSessions.set(sessionId, { res, keepAlive });
    const cleanup = () => {
      clearInterval(keepAlive);
      sseSessions.delete(sessionId);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function handleSseMessagePost(req, res) {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const sessionId = parsedUrl.searchParams.get('sessionId') || parsedUrl.searchParams.get('session_id') || '';
    const session = sessionId ? sseSessions.get(sessionId) : null;
    if (!session) {
      sendJson(res, 404, { ok: false, error: 'unknown_session', message: '未知或已关闭的 SSE 会话；请重新 GET /sse 获取 endpoint' });
      return;
    }
    let body;
    try {
      body = await readRequestBody(req, maxBodyBytes);
    } catch (error) {
      sendJson(res, 400, rpcError(null, -32700, `读取请求体失败：${errText(error)}`));
      return;
    }
    if (body.tooLarge) {
      sendJson(res, 413, rpcError(null, -32600, `请求体过大：上限 ${Math.round(maxBodyBytes / 1024 / 1024)} MB`));
      return;
    }
    let message;
    try {
      message = JSON.parse(body.buffer.toString('utf8'));
    } catch {
      sendJson(res, 400, rpcError(null, -32700, '解析错误：请求不是有效 JSON'));
      return;
    }
    let response;
    try {
      response = await core.handleMessage(message);
    } catch (error) {
      response = rpcError(
        Array.isArray(message) ? null : message && typeof message === 'object' && 'id' in message ? message.id : null,
        -32603,
        '服务器内部错误',
      );
    }
    const writeEvent = (payload) => {
      try {
        if (!session.res.writableEnded && !session.res.destroyed) {
          session.res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      } catch {
        /* ignore broken pipe */
      }
    };
    if (Array.isArray(response)) {
      for (const item of response) writeEvent(item);
    } else if (response !== null && response !== undefined) {
      writeEvent(response);
    }
    // 旧版 SSE 传输：POST 立即返回 202，真正的 JSON-RPC 响应经 SSE message 事件返回。
    sendEmpty(res, 202);
  }

  async function handleHealth(req, res) {
    let health;
    try {
      health = await gateway.getHealth();
    } catch (error) {
      sendJson(res, 500, { ok: false, name: 'moguya-agent', error: `健康检查失败：${errText(error)}` });
      return;
    }
    const endpoints = currentEndpoints();
    sendJson(res, 200, {
      ...health,
      ok: true,
      name: 'moguya-agent',
      version: APP_VERSION,
      serverName: AGENT_SERVER_NAME,
      mcpUrl: endpoints.mcpUrl,
      sseUrl: endpoints.sseUrl,
      webUrl: endpoints.webUrl,
      healthUrl: endpoints.healthUrl,
      discoveryUrl: endpoints.discoveryUrl,
      tokenRequired: Boolean(token),
      tools: TOOL_NAMES.length,
    });
  }

  function handleDiscovery(req, res) {
    const endpoints = currentEndpoints();
    const manifest = buildAgentManifest({
      mcpUrl: endpoints.mcpUrl,
      sseUrl: endpoints.sseUrl,
      healthUrl: endpoints.healthUrl,
      discoveryUrl: endpoints.discoveryUrl,
      webUrl: endpoints.webUrl,
      repoRoot: gateway.state?.rootDir || process.cwd(),
    });
    sendJson(res, 200, manifest);
  }

  function handleIndex(req, res) {
    if (!serveIndex) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: '此服务器只提供 MCP/健康检查/发现清单端点' });
      return;
    }
    const endpoints = currentEndpoints();
    sendText(
      res,
      200,
      tinyHtmlPage({ ...endpoints, tokenRequired: Boolean(token) }),
      'text/html; charset=utf-8',
    );
  }

  async function handler(req, res) {
    try {
      applyCors(req, res);
      const method = String(req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      // CORS 预检不需要 Authorization（浏览器 preflight 不携带自定义头）。
      if (method === 'OPTIONS') {
        sendEmpty(res, 204, {
          Allow: 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers':
            'Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
        });
        return;
      }

      // 可选 Bearer token：设置后保护所有路由（含 /health 与发现清单）。
      if (token) {
        const provided = bearerFromRequest(req);
        if (!provided || !constantTimeEqual(provided, token)) {
          sendJson(
            res,
            401,
            {
              ok: false,
              error: 'unauthorized',
              message: '需要 Authorization: Bearer <MOGUYA_AGENT_TOKEN>',
            },
            { 'WWW-Authenticate': 'Bearer realm="moguya-agent"' },
          );
          return;
        }
      }

      if (pathname === '/mcp') {
        if (method === 'POST') {
          await handleMcpPost(req, res);
          return;
        }
        if (method === 'GET') {
          sendJson(
            res,
            405,
            rpcError(
              null,
              -32000,
              'Method Not Allowed：本网关的 /mcp 支持 Streamable HTTP 的 POST（JSON-RPC 2.0）；如需旧版 SSE 请用 GET /sse',
            ),
            { Allow: 'POST, DELETE, OPTIONS' },
          );
          return;
        }
        if (method === 'DELETE') {
          // 无状态：没有会话需要删除。
          sendEmpty(res, 204, { Allow: 'POST, DELETE, OPTIONS' });
          return;
        }
        sendJson(res, 405, rpcError(null, -32000, `Method Not Allowed：${method} /mcp`), {
          Allow: 'POST, DELETE, OPTIONS',
        });
        return;
      }

      if (pathname === '/sse') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '请用 GET /sse 建立旧版 SSE 连接' }, { Allow: 'GET' });
          return;
        }
        handleSseGet(req, res);
        return;
      }

      if (pathname === '/messages') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '请用 POST /messages?sessionId=... 发送 JSON-RPC' }, { Allow: 'POST' });
          return;
        }
        await handleSseMessagePost(req, res);
        return;
      }

      if (pathname === '/health') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET' });
          return;
        }
        await handleHealth(req, res);
        return;
      }

      if (pathname === '/.well-known/moguya-agent.json') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET' });
          return;
        }
        handleDiscovery(req, res);
        return;
      }

      if (pathname === '/') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET' });
          return;
        }
        handleIndex(req, res);
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: 'not_found',
        message: `未找到路由：${method} ${pathname}`,
        endpoints: { mcp: '/mcp', health: '/health', discovery: '/.well-known/moguya-agent.json', sse: '/sse' },
      });
    } catch (error) {
      log?.warn?.(`[moguya-mcp] HTTP 处理异常：${errText(error)}`);
      if (!res.writableEnded && !res.destroyed) {
        try {
          sendJson(res, 500, { ok: false, error: 'internal_error', message: '服务器内部错误' });
        } catch {
          /* ignore */
        }
      }
    }
  }

  handler.gateway = gateway;
  handler.core = core;
  handler.ownedGateway = ownsGateway;
  handler.sseSessions = sseSessions;
  handler.tokenRequired = Boolean(token);
  handler.endpoints = currentEndpoints;
  handler.close = async () => {
    for (const session of sseSessions.values()) {
      try {
        clearInterval(session.keepAlive);
      } catch {
        /* ignore */
      }
      try {
        if (!session.res.writableEnded && !session.res.destroyed) session.res.end();
      } catch {
        /* ignore */
      }
    }
    sseSessions.clear();
    if (ownsGateway) {
      try {
        await gateway.close();
      } catch {
        /* ignore */
      }
    }
  };
  return handler;
}

/**
 * 创建独立 MCP HTTP 服务器（默认 127.0.0.1:4399）。调用 listen() 后才开始监听。
 * 返回 { server, gateway, core, handler, listen, close, url, mcpUrl, sseUrl, port }。
 *
 * 选项：dataDir, pluginsRoot, rootDir, host, port, token, autoWeb, log, gateway, core, maxBodyBytes, serveIndex, webUrl。
 * - autoWeb=true 时 listen() 后会尝试启动/复用 Web UI（失败只记录告警，不影响 MCP）。
 * - 非回环 host 需 allowRemote:true 或 MOGUYA_AGENT_ALLOW_REMOTE=1，否则直接抛错拒绝。
 */
export function createAgentHttpServer(options = {}) {
  const log = options.log || console;
  const host = asText(options.host !== undefined ? options.host : process.env.MOGUYA_AGENT_HOST) || '127.0.0.1';
  const allowRemote = options.allowRemote === true || process.env.MOGUYA_AGENT_ALLOW_REMOTE === '1';
  if (!isLoopbackHost(host) && !allowRemote) {
    throw new Error(
      `拒绝监听非回环地址 ${host}：MCP 网关默认只允许本机回环。如确需远程访问，请显式设置 MOGUYA_AGENT_ALLOW_REMOTE=1 并配置 MOGUYA_AGENT_TOKEN，且仅在可信网络中短时使用。`,
    );
  }
  const envAgentPort = envPortOf('MOGUYA_AGENT_PORT') ?? envPortOf('MOGUYA_MCP_PORT');
  const requestedPort =
    options.port !== undefined ? Number(options.port) : envAgentPort ?? DEFAULT_MCP_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`MCP 网关端口无效：${String(options.port)}（应为 0–65535 的整数）`);
  }

  const ownsGateway = !options.gateway;
  const gateway =
    options.gateway ||
    createAgentGateway({
      dataDir: options.dataDir,
      pluginsRoot: options.pluginsRoot,
      rootDir: options.rootDir,
      webUrl: typeof options.webUrl === 'string' ? options.webUrl : undefined,
      autoWeb: options.autoWeb === true,
      log,
    });
  const core = options.core || createMcpCore({ gateway, log });

  const control = { port: null, mcpUrl: '', sseUrl: '' };
  const handler = createMcpHttpHandler({
    gateway,
    core,
    token: options.token,
    log,
    maxBodyBytes: options.maxBodyBytes,
    serveIndex: options.serveIndex,
    mcpUrl: () => control.mcpUrl || gateway.state?.mcpUrl || gateway.mcpUrl,
    sseUrl: () => control.sseUrl || gateway.state?.sseUrl || gateway.sseUrl,
    webUrl: () =>
      gateway.state?.web?.url ||
      gateway.state?.configuredWebUrl ||
      (typeof options.webUrl === 'string' ? options.webUrl : ''),
  });

  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      log?.warn?.(`[moguya-mcp] 请求处理异常：${errText(error)}`);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
        } catch {
          /* ignore */
        }
      }
    });
  });

  const state = {
    server,
    gateway,
    core,
    handler,
    host,
    get port() {
      return control.port ?? requestedPort;
    },
    get url() {
      return `http://${displayHost()}:${control.port ?? requestedPort}/`;
    },
    get mcpUrl() {
      return control.mcpUrl || `http://${displayHost()}:${control.port ?? requestedPort}/mcp`;
    },
    get sseUrl() {
      return control.sseUrl || `http://${displayHost()}:${control.port ?? requestedPort}/sse`;
    },
  };

  function displayHost() {
    if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
    if (host === 'localhost') return '127.0.0.1';
    return host;
  }

  async function listen() {
    if (server.listening) return state;
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        if (error && error.code === 'EADDRINUSE') {
          reject(
            new Error(
              `MCP 网关端口 ${requestedPort} 已被占用：请设置环境变量 MOGUYA_AGENT_PORT（或 MOGUYA_MCP_PORT）使用其他端口，或关闭占用该端口的进程。`,
            ),
          );
        } else {
          reject(new Error(`MCP 网关监听 ${host}:${requestedPort} 失败：${errText(error)}`));
        }
      };
      server.once('error', onError);
      server.listen(requestedPort, host, () => {
        server.off('error', onError);
        resolve();
      });
    });
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : requestedPort;
    control.port = actualPort;
    control.mcpUrl = `http://${displayHost()}:${actualPort}/mcp`;
    control.sseUrl = `http://${displayHost()}:${actualPort}/sse`;
    // 让 gateway 的 status / manifest / health 显示实际端口。
    try {
      gateway.state.mcpPort = actualPort;
      gateway.state.mcpUrl = control.mcpUrl;
      gateway.state.sseUrl = control.sseUrl;
    } catch {
      /* ignore */
    }
    if (options.autoWeb === true) {
      try {
        const web = await gateway.ensureWeb();
        if (!web.ok) log?.warn?.(`[moguya-mcp] ${web.error || 'Web UI 启动失败'}（MCP 网关继续运行）`);
      } catch (error) {
        log?.warn?.(`[moguya-mcp] 启动 Web UI 异常：${errText(error)}（MCP 网关继续运行）`);
      }
    }
    return state;
  }

  async function close() {
    try {
      handler.close?.();
    } catch {
      /* ignore */
    }
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    if (server.listening) {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        try {
          server.close(() => done());
        } catch {
          done();
        }
        const timer = setTimeout(done, 2000);
        timer.unref?.();
      });
    }
    if (ownsGateway) {
      try {
        await gateway.close();
      } catch {
        /* ignore */
      }
    }
  }

  state.listen = listen;
  state.close = close;
  return state;
}

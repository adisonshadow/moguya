#!/usr/bin/env node
/**
 * 蘑菇鸭 MCP HTTP 网关入口（豆包工作 / 其他 MCP 客户端 / 手工调试）。
 *
 *   pnpm moguya:mcp            # 默认 127.0.0.1:4399/mcp，并尝试启动/复用 Web UI（4173）
 *   MOGUYA_AGENT_NO_WEB=1 pnpm moguya:mcp
 *
 * - Streamable HTTP：POST http://127.0.0.1:4399/mcp
 * - 旧版 SSE：GET /sse + POST /messages?sessionId=...
 * - 健康检查：GET /health；发现清单：GET /.well-known/moguya-agent.json
 * - 默认仅回环监听；可选 MOGUYA_AGENT_TOKEN（Authorization: Bearer <token>）保护所有 HTTP 请求。
 * - 环境变量：MOGUYA_AGENT_PORT / MOGUYA_MCP_PORT、MOGUYA_AGENT_HOST、MOGUYA_AGENT_NO_WEB、
 *   MOGUYA_WEB_URL / MOGUYA_WEB_PORT、MOGUYA_DATA_DIR、MOGUYA_PLUGINS_DIR、MOGUYA_HARDWARE_MOCK 等。
 */
import { loadLocalEnv } from '../server/loadEnv.mjs';

loadLocalEnv();

const { createAgentHttpServer } = await import('../server/agent/httpServer.mjs');
const { APP_VERSION } = await import('../server/appInfo.mjs');

const noWeb = process.env.MOGUYA_AGENT_NO_WEB === '1';
let server = null;
let stopping = false;

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  try {
    await server?.close?.();
  } catch {
    /* ignore */
  }
  process.exit(code);
}

try {
  const host = process.env.MOGUYA_AGENT_HOST || '127.0.0.1';
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase());
  server = createAgentHttpServer({ autoWeb: !noWeb, log: console });
  await server.listen();

  const base = server.url.replace(/\/+$/, '');
  console.log(`\n蘑菇鸭 MCP 网关 v${APP_VERSION} 已启动`);
  console.log(`  Streamable HTTP: ${server.mcpUrl}`);
  console.log(`  旧版 SSE:        ${server.sseUrl}  →  POST /messages?sessionId=...`);
  console.log(`  发现清单:        ${base}/.well-known/moguya-agent.json`);
  console.log(`  健康检查:        ${base}/health`);
  console.log(`  数据目录:        ${server.gateway.dataDir}`);
  console.log(`  插件目录:        ${server.gateway.pluginsRoot}`);

  const web = server.gateway.state.web;
  if (web?.url) {
    console.log(`  Web UI:          ${web.url}（${web.startedByAgent ? '本次启动' : '已存在，复用'}）`);
  } else if (noWeb) {
    console.log('  Web UI:          未启动（MOGUYA_AGENT_NO_WEB=1；可稍后调用 moguya_start_web）');
  } else {
    console.log('  Web UI:          未启动（自动启动失败；可稍后调用 moguya_start_web 或查看上方告警）');
  }

  if (process.env.MOGUYA_AGENT_TOKEN && process.env.MOGUYA_AGENT_TOKEN.trim()) {
    console.log('  鉴权:            已启用 MOGUYA_AGENT_TOKEN（所有 HTTP 请求需带 Authorization: Bearer <token>）');
  }
  if (!loopback) {
    console.warn(`  警告:            正在监听非回环地址 ${host}；请确认已设置 MOGUYA_AGENT_TOKEN 且仅在可信网络中短时使用。`);
  }

  try {
    const health = await server.gateway.getHealth();
    console.log(`  本地显卡:        ${health.hardware?.summary || '未知'}${health.hardware?.vramGb ? `（${health.hardware.vramGb} GB 显存）` : ''}`);
    console.log(`  插件/项目:       ${health.counts?.plugins ?? 0} 个插件（已安装/可用 ${health.counts?.installed ?? 0} 个）· ${health.counts?.projects ?? 0} 个项目`);
  } catch {
    /* 硬件/插件摘要失败不影响网关 */
  }
  console.log(`\n连接地址：${server.mcpUrl}`);
  console.log('按 Ctrl+C 退出\n');

  process.on('SIGINT', () => {
    void stop(0);
  });
  process.on('SIGTERM', () => {
    void stop(0);
  });
  process.on('uncaughtException', (error) => {
    console.error('[moguya-mcp] uncaughtException:', error);
    void stop(1);
  });
  process.on('unhandledRejection', (error) => {
    console.error('[moguya-mcp] unhandledRejection:', error);
    void stop(1);
  });
} catch (error) {
  console.error(`[moguya-mcp] 启动失败：${error instanceof Error ? error.message : String(error)}`);
  try {
    await server?.close?.();
  } catch {
    /* ignore */
  }
  process.exit(1);
}

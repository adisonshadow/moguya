#!/usr/bin/env node
/**
 * 蘑菇鸭 MCP stdio 入口（DeepSeek Harness 等自动拉起）。
 *
 *   pnpm moguya:mcp:stdio
 *   node scripts/moguya-mcp-stdio.mjs
 *
 * - stdin/stdout：换行分隔 JSON-RPC 2.0（MCP stdio）。stdout 绝不写日志；日志只写 stderr。
 * - 不自动启动 Web UI；需要时 Agent 调用 moguya_start_web / moguya_open_app。
 * - 目录默认 <repo>/.moguya-data 与 <repo>/plugins，可用 MOGUYA_DATA_DIR / MOGUYA_PLUGINS_DIR 覆盖。
 * - stdin 结束后等待已入队请求处理完，关闭网关并干净退出。
 */
import { loadLocalEnv } from '../server/loadEnv.mjs';

loadLocalEnv();

const stderrLog = {
  log: (...args) => console.error(...args),
  info: (...args) => console.error(...args),
  warn: (...args) => console.error(...args),
  error: (...args) => console.error(...args),
};

let gateway = null;
let stdio = null;
let stopping = false;

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  try {
    await stdio?.close?.();
  } catch {
    /* ignore */
  }
  try {
    await gateway?.close?.();
  } catch {
    /* ignore */
  }
  try {
    process.exit(code);
  } catch {
    process.exitCode = code;
  }
}

try {
  const { createAgentGateway } = await import('../server/agent/gateway.mjs');
  const { createMcpCore } = await import('../server/agent/mcpCore.mjs');
  const { createStdioServer } = await import('../server/agent/stdio.mjs');

  gateway = createAgentGateway({ log: stderrLog });
  const core = createMcpCore({ gateway, log: stderrLog });
  console.error(
    `[moguya-mcp:stdio] ready · dataDir=${gateway.dataDir} · pluginsRoot=${gateway.pluginsRoot} · tools=${core.toolNames.length}`,
  );

  stdio = createStdioServer({ gateway, core, log: stderrLog });

  process.on('SIGINT', () => {
    void stop(0);
  });
  process.on('SIGTERM', () => {
    void stop(0);
  });
  process.on('uncaughtException', (error) => {
    console.error('[moguya-mcp:stdio] uncaughtException:', error);
    void stop(1);
  });
  process.on('unhandledRejection', (error) => {
    console.error('[moguya-mcp:stdio] unhandledRejection:', error);
    void stop(1);
  });

  await stdio.done;
  // stdin 结束：正常关闭；不用 process.exit 立即截断，先让 stdout 缓冲刷完，再兜底退出。
  stopping = true;
  try {
    await gateway.close();
  } catch {
    /* ignore */
  }
  process.exitCode = 0;
  const guard = setTimeout(() => process.exit(0), 1500);
  guard.unref?.();
} catch (error) {
  console.error('[moguya-mcp:stdio] 启动失败：', error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
}

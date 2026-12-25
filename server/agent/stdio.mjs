/**
 * MCP stdio 传输：stdin/stdout 上的换行分隔 JSON-RPC 2.0（MCP stdio 规范）。
 *
 * - 每一行是一个完整 JSON 对象；响应同样一行一个 JSON 对象（批量请求的响应逐条写出）。
 * - 通知（无 id）不写任何输出。
 * - stdout 只写 JSON-RPC；所有日志/错误只能走 stderr（由调用方传入 log）。
 * - 按行顺序串行处理，保证 initialize → tools/list → tools/call 的顺序；stdin 结束后等待队列排空再 resolve。
 * - 不自动启动 Web UI（需要时由 Agent 调用 moguya_start_web / moguya_open_app）。
 */
import readline from 'node:readline';
import { rpcError } from './mcpCore.mjs';

const MAX_STDIO_LINE_CHARS = 160 * 1024 * 1024;

/**
 * @param {{
 *   gateway: object, core: object,
 *   input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream,
 *   log?: {warn?: Function, error?: Function, info?: Function},
 * }} options
 * @returns {{done: Promise<void>, close: () => Promise<void>}}
 */
export function createStdioServer({ gateway, core, input = process.stdin, output = process.stdout, log = console } = {}) {
  if (!gateway || !core) throw new Error('createStdioServer 需要 gateway 与 core');

  let closed = false;
  let chain = Promise.resolve();
  let rl = null;

  function writeLine(payload) {
    if (output.destroyed || output.writableEnded) return;
    try {
      output.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      log?.warn?.(`[moguya-mcp:stdio] 写 stdout 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function handleLine(line) {
    if (closed) return;
    let text = String(line ?? '').trim();
    if (!text) return;
    if (text.length > MAX_STDIO_LINE_CHARS) {
      writeLine(rpcError(null, -32700, 'Parse error：单行请求过大'));
      return;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      writeLine(rpcError(null, -32700, 'Parse error：stdin 行不是有效 JSON'));
      return;
    }
    let response;
    try {
      response = await core.handleMessage(message);
    } catch (error) {
      log?.warn?.(`[moguya-mcp:stdio] 处理消息异常：${error instanceof Error ? error.message : String(error)}`);
      const id =
        !Array.isArray(message) && message && typeof message === 'object' && 'id' in message ? message.id : null;
      response = rpcError(id, -32603, '服务器内部错误');
    }
    if (response === null || response === undefined) return;
    if (Array.isArray(response)) {
      for (const item of response) writeLine(item);
    } else {
      writeLine(response);
    }
  }

  output.on?.('error', (error) => {
    // 父进程关闭管道时避免未处理 error 事件导致崩溃；stdin 通常会随后结束。
    log?.warn?.(`[moguya-mcp:stdio] stdout 错误：${error instanceof Error ? error.message : String(error)}`);
  });

  const done = new Promise((resolve) => {
    rl = readline.createInterface({ input, crlfDelay: Infinity, terminal: false });
    rl.on('line', (line) => {
      chain = chain
        .then(() => handleLine(line))
        .catch((error) => {
          log?.error?.(`[moguya-mcp:stdio] 行处理失败：${error instanceof Error ? error.message : String(error)}`);
        });
    });
    rl.once('close', () => {
      // 等待已入队的行处理完（包括最后的 tools/call）再 resolve。
      chain.then(resolve, resolve);
    });
    input.on?.('error', (error) => {
      log?.warn?.(`[moguya-mcp:stdio] stdin 错误：${error instanceof Error ? error.message : String(error)}`);
      try {
        rl.close();
      } catch {
        /* ignore */
      }
    });
  });

  return {
    done,
    async close() {
      if (closed) {
        await chain.catch(() => {});
        return;
      }
      closed = true;
      try {
        rl?.close();
      } catch {
        /* ignore */
      }
      await chain.catch(() => {});
    },
  };
}

/** 运行 stdio 直到 stdin 结束（脚本入口用）。 */
export async function runStdioServer(options) {
  const server = createStdioServer(options);
  await server.done;
  return server;
}

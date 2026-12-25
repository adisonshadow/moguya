/** 把本地 Web API 挂到 Vite dev / preview server 上，单命令即可运行纯 Web 模式。 */
import { createWebApi } from './httpApi.mjs';
import { resolveServerPaths } from './paths.mjs';
import { loadLocalEnv } from './loadEnv.mjs';
import { formatHardwareStartupLine, getHardwareSnapshot } from './hardware.mjs';
import { createMcpHttpHandler, isAgentHttpPath } from './agent/httpServer.mjs';

export function localWebApiPlugin() {
  let api = null;
  let paths = null;
  let hardwareLogged = false;
  let agentHandler = null;
  let agentBase = '';

  function ensureApi() {
    if (api) return api;
    loadLocalEnv();
    paths = resolveServerPaths();
    api = createWebApi({ dataDir: paths.dataDir, pluginsRoot: paths.pluginsRoot });
    return api;
  }

  function attach(server) {
    const current = ensureApi();
    /** 在 listening 之后按实际端口创建（Vite dev 5174 / preview 4173），与 /api 同源挂载 MCP。 */
    function ensureAgent(port) {
      if (agentHandler) return agentHandler;
      try {
        agentBase = `http://127.0.0.1:${port}`;
        agentHandler = createMcpHttpHandler({
          dataDir: paths.dataDir,
          pluginsRoot: paths.pluginsRoot,
          log: console,
          serveIndex: false,
          mcpUrl: `${agentBase}/mcp`,
          sseUrl: `${agentBase}/sse`,
          webUrl: `${agentBase}/`,
        });
      } catch (e) {
        console.warn(
          `[moguya-web] 挂载 MCP Agent 网关失败：${e instanceof Error ? e.message : String(e)}`,
        );
        agentHandler = null;
      }
      return agentHandler;
    }
    // 开发/预览服务器启动时只探测并打印一次本地显卡（不阻塞服务启动；失败时降级提示）。
    if (!hardwareLogged) {
      hardwareLogged = true;
      void getHardwareSnapshot()
        .then((snapshot) => {
          console.log(formatHardwareStartupLine(snapshot));
        })
        .catch((e) => {
          console.log(
            `本地显卡：检测失败（${e instanceof Error ? e.message : String(e)}）；安装插件前会再尝试检测。`,
          );
        });
    }
    server.middlewares.use((req, res, next) => {
      let pathname = '';
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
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
          console.error('[moguya-web] MCP Agent 请求失败', e);
        });
        return;
      }
      void current.middleware(req, res, next);
    });
    server.httpServer?.once('listening', () => {
      const address = server.httpServer?.address?.();
      const actualPort =
        address && typeof address === 'object'
          ? address.port
          : Number(server.config?.server?.port) || Number(process.env.MOGUYA_WEB_PORT) || 5174;
      ensureAgent(actualPort);
      console.log(
        `[moguya-web] 本地 API 已挂载；数据目录 ${paths.dataDir}，插件目录 ${paths.pluginsRoot}`,
      );
      if (agentHandler) {
        console.log(
          `[moguya-web] MCP 已挂载：${agentBase}/mcp（Streamable HTTP；SSE: ${agentBase}/sse；发现: ${agentBase}/.well-known/moguya-agent.json）`,
        );
      }
    });
    server.httpServer?.once('close', () => {
      void Promise.resolve(agentHandler?.close?.()).catch(() => {});
    });
  }

  return {
    name: 'moguya-local-web-api',
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

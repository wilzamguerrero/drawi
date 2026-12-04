import { defineConfig, loadEnv, type Plugin } from "vite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleAi } from "./server/ai/index.ts";
import type { AiEnv } from "./server/ai/types.ts";

const toRequest = async (req: IncomingMessage): Promise<Request> => {
  const secure = "encrypted" in req.socket && req.socket.encrypted === true;
  const host = req.headers.host ?? "localhost";
  const url = new URL(req.url ?? "/", `${secure ? "https" : "http"}://${host}`);

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }

  const method = req.method ?? "GET";
  let body: Buffer | null = null;
  if (method !== "GET" && method !== "HEAD") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    body = Buffer.concat(chunks);
  }

  return new Request(url, {
    method,
    headers,
    body: body !== null && body.length > 0 ? new Uint8Array(body) : null,
  });
};

const writeResponse = async (res: ServerResponse, response: Response): Promise<void> => {
  res.statusCode = response.status;
  const cookies = response.headers.getSetCookie?.() ?? [];
  if (cookies.length > 0) res.setHeader("Set-Cookie", cookies);
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() !== "set-cookie") res.setHeader(name, value);
  });

  if (response.body !== null) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined && value.byteLength > 0) res.write(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  res.end();
};

const aiApiPlugin = (env: AiEnv): Plugin => ({
  name: "drawi-ai-api",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use((req: IncomingMessage, res: ServerResponse, next) => {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      if (
        !path.startsWith("/api/ai-") &&
        !path.startsWith("/api/freepi-") &&
        path !== "/api/github-device" &&
        path !== "/api/health"
      ) {
        next();
        return;
      }

      void (async () => {
        try {
          const response = await handleAi(await toRequest(req), { ...env, INRE_DEV: "1" });
          if (response === null) {
            next();
            return;
          }
          await writeResponse(res, response);
        } catch (caught) {
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.end(
              JSON.stringify({
                error: "internal_error",
                message: caught instanceof Error ? caught.message : String(caught),
              }),
            );
          }
        }
      })();
    });
  },
});

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    base: "/",
    plugins: [aiApiPlugin(env as AiEnv)],
    server: { host: true, port: 5173 },
    build: { target: "es2022", sourcemap: true },
    optimizeDeps: { exclude: ["ag-psd"] },
  };
});

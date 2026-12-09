import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { invalidateMagpie } from "./magpie.mjs";
import { buildState, getMagpieState, httpError, invalidate, performCodexSync, performInit, performMagpieSet, performOpen, performSave } from "./state.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = path.join(HERE, "..", "ui");
const TOKEN = crypto.randomBytes(32).toString("hex");
const TOKEN_HEADER = "x-pstack-control-token";
const SERVICE_HEADER = "x-pstack-control";
const DEFAULT_PORT = Number(process.env.PSTACK_CONTROL_PORT) || 3773;
const STATIC = new Map([
  ["/app.js", "text/javascript; charset=utf-8"],
  ["/style.css", "text/css; charset=utf-8"],
  ["/icon.svg", "image/svg+xml"]
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    [SERVICE_HEADER]: "1"
  });
  res.end(body);
}

function text(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    [SERVICE_HEADER]: "1"
  });
  res.end(body);
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(httpError(413, "请求体太大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(httpError(400, "请求体不是 JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function state() {
  return buildState();
}

async function uiIndex() {
  const html = await fs.readFile(path.join(UI, "index.html"), "utf8");
  const meta = `<meta name="pstack-control-token" content="${TOKEN}">`;
  return html.includes("<head>") ? html.replace("<head>", `<head>\n${meta}`) : `${meta}\n${html}`;
}

// magpie 可能同时拉起多个插件宿主；只让第一个绑定端口，其余安静退出并共用它的页面。
function probeExisting(port) {
  return new Promise((resolve) => {
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: "/api/health",
      method: "GET",
      headers: { host: `127.0.0.1:${port}` },
      timeout: 600
    }, (response) => {
      const ours = response.headers[SERVICE_HEADER] === "1";
      response.resume();
      resolve(ours && response.statusCode === 200);
    });
    request.on("timeout", () => { request.destroy(); resolve(false); });
    request.on("error", () => resolve(false));
    request.end();
  });
}

export async function startControlService() {
  let port = DEFAULT_PORT;
  const allowedHosts = () => new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`
  ]);
  const allowedOrigins = () => new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`
  ]);

  const handler = async (req, res) => {
    const host = req.headers.host || "";
    if (!allowedHosts().has(host)) {
      return json(res, 403, { error: "只服务本机页面" });
    }
    const origin = req.headers.origin;
    const originAllowed = origin === undefined || origin === "null" || allowedOrigins().has(origin);
    if (!originAllowed) {
      return json(res, 403, { error: "来源不被允许" });
    }

    const url = new URL(req.url || "/", `http://${host}`);
    const pathname = url.pathname;

    // 沙箱 frame 的 Origin 是 null，接口是跨域请求；只给 /api 放开 CORS，
    // 不把含口令的 HTML 暴露给其他网页。
    if (pathname.startsWith("/api/")) {
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-headers", "content-type, x-pstack-control-token");
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      res.setHeader("access-control-max-age", "600");
    }
    if (req.method === "OPTIONS" && pathname.startsWith("/api/")) {
      res.writeHead(204, { [SERVICE_HEADER]: "1" });
      return res.end();
    }

    try {
      if (req.method === "GET" && pathname === "/") {
        const body = await uiIndex();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          [SERVICE_HEADER]: "1"
        });
        return res.end(body);
      }
      if (req.method === "GET" && STATIC.has(pathname)) {
        const file = path.join(UI, pathname.slice(1));
        return text(res, 200, await fs.readFile(file), STATIC.get(pathname));
      }
      if (req.method === "GET" && pathname === "/api/health") {
        return json(res, 200, { ok: true });
      }

      // 除 /api/health 外，所有 API 都要求页面拿到的口令；这挡住本机其他网页与 DNS rebinding。
      if (pathname.startsWith("/api/")) {
        const got = String(req.headers[TOKEN_HEADER] || "");
        const want = Buffer.from(TOKEN);
        const actual = Buffer.from(got);
        if (actual.length !== want.length || !crypto.timingSafeEqual(actual, want)) {
          return json(res, 403, { error: "口令不对，请重新打开页面" });
        }
      }

      if (req.method === "GET" && pathname === "/api/state") {
        // 手动刷新时绕过 magpie 缓存，看到外部刚改过的模型。
        if (url.searchParams.has("fresh")) {
          invalidate();
          invalidateMagpie();
        }
        return json(res, 200, await state());
      }
      if (req.method === "POST" && pathname === "/api/save") {
        const body = await readBody(req);
        return json(res, 200, await performSave(body));
      }
      if (req.method === "POST" && pathname === "/api/init") {
        const body = await readBody(req);
        return json(res, 200, await performInit(body));
      }
      if (req.method === "POST" && pathname === "/api/sync") {
        const body = await readBody(req);
        return json(res, 200, await performCodexSync(body));
      }
      if (req.method === "GET" && pathname === "/api/magpie/state") {
        const id = url.searchParams.get("id") || "";
        if (!id) return json(res, 400, { error: "缺少 id" });
        const withModels = url.searchParams.get("models") !== "0";
        return json(res, 200, { magpie: await getMagpieState(id, url.searchParams.has("fresh"), withModels) });
      }
      if (req.method === "POST" && pathname === "/api/magpie") {
        const body = await readBody(req);
        return json(res, 200, await performMagpieSet(body));
      }
      if (req.method === "POST" && pathname === "/api/open") {
        const body = await readBody(req);
        return json(res, 200, await performOpen(body));
      }
      return json(res, 404, { error: "没有这个接口" });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error("[pstack-control]", error);
      return json(res, status, { error: error.message || "服务出错了" });
    }
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      console.error("[pstack-control]", error);
      json(res, 500, { error: "服务出错了" });
    });
  });

  // 与 page-chat 相同的重试策略：插件宿主可能先于端口释放启动。
  const listenOnce = () => new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });

  // magpie 的插件宿主是常驻进程，可能多个宿主同时加载本模块。抢到端口的那个服务页面；
  // 其余宿主定期重试，等持有者退出后自动接管，避免页面永久指向一个已死的端口。
  let waited = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await listenOnce();
      console.log(`[pstack-control] http://127.0.0.1:${port}`);
      return { server, port, token: TOKEN };
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      if (await probeExisting(port)) {
        if (!waited) {
          console.log(`[pstack-control] 127.0.0.1:${port} 已有实例，等待接管`);
          waited = true;
          attempt = 0;
        }
        await sleep(2000);
        continue;
      }
      if (attempt >= 3) throw new Error(`端口 ${port} 被其他程序占用`);
      await sleep(500);
    }
  }
}

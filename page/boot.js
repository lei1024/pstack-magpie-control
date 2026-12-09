// 启动页只做一件事：把沙箱 frame 跳到本地控制服务。页面 CSP 不允许 fetch，所以无法先探测端口。
(async () => {
  const DEFAULT_PORT = 3773;
  const $ = (id) => document.getElementById(id);
  const bridge = window.magpie || {};
  let theme = null;
  try { theme = await bridge.ready; } catch { /* 老 magpie 没有 ready，直接按默认样式打开 */ }
  let options = {};
  try { options = (await bridge.options?.get?.()) || {}; } catch { /* 没有选项就用默认端口 */ }
  const port = Number(options.port) || DEFAULT_PORT;

  const query = new URLSearchParams();
  if (theme) {
    query.set("theme", theme.dark ? "dark" : "light");
    try {
      const slim = {};
      for (const [key, value] of Object.entries(theme.tokens || {})) slim[key] = String(value);
      query.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim)))));
    } catch { /* 主题变量带不过去就退回系统配色 */ }
  }

  const service = typeof bridge.service === "string" && /^https?:\/\//.test(bridge.service) ? bridge.service : "";
  const join = (base) => base + (base.includes("?") ? "&" : "?") + query.toString();
  const local = `http://127.0.0.1:${port}/`;
  const target = service ? join(service) : join(local);

  const host = location.hostname;
  const protocol = location.protocol;
  const loopback = protocol !== "http:" && protocol !== "https:"
    || host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "wails"
    || host.endsWith(".localhost");

  if (!service && !loopback) {
    showRemote(target, port, host);
    return;
  }
  go(target);
})();

function go(target) {
  // WebKit 有时会静默地不跳转；保留 5 秒兜底提示。
  const timer = setTimeout(() => {
    const hint = document.getElementById("hint");
    if (hint) hint.textContent = "控制服务没有响应。确认 magpie 里的插件还开着，然后重试。";
  }, 5000);
  window.addEventListener("pagehide", () => clearTimeout(timer));
  setTimeout(() => location.replace(target), 150);
}

function showRemote(target, port, host) {
  const hint = document.getElementById("hint");
  const pre = document.getElementById("remote");
  const retry = document.getElementById("retry");
  if (hint) hint.textContent = "页面不在本机，无法直接访问本地控制服务。先建一条 SSH 隧道，或把页面在本机打开。";
  if (pre) {
    pre.hidden = false;
    pre.textContent = `ssh -N -L ${port}:127.0.0.1:${port} <用户名>@${host}`;
  }
  if (retry) {
    retry.textContent = "仍然打开";
    retry.onclick = () => location.replace(target);
  }
}

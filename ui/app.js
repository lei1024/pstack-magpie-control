const TOKEN = document.querySelector('meta[name="pstack-control-token"]')?.content || "";
const $ = (selector) => document.querySelector(selector);

const state = {
  data: null,
  selected: null,
  scope: "attached",
  query: ""
};

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[char]));

function applyTheme() {
  const params = new URLSearchParams(location.search);
  const theme = params.get("theme");
  if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
  const raw = params.get("tokens");
  if (!raw) return;
  try {
    const tokens = JSON.parse(decodeURIComponent(escape(atob(raw))));
    for (const [key, value] of Object.entries(tokens)) {
      document.documentElement.style.setProperty(`--magpie-${key}`, String(value));
    }
  } catch {
    // 主题参数坏掉时用系统配色
  }
}

// magpie web 会把服务挂在 _magpie/service/ 下，接口必须跟着页面路径走，不能写死 /api。
const API_BASE = (() => {
  const url = new URL(location.href);
  url.search = "";
  url.hash = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  url.pathname += "api/";
  return url.href;
})();

async function api(path, body) {
  const res = await fetch(API_BASE + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "x-pstack-control-token": TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let toastTimer = 0;
function toast(message, bad = false) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.toggle("bad", bad);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, bad ? 6000 : 3200);
}

function currentAgent() {
  return state.data?.runtimes.find((item) => item.id === state.selected) || null;
}

function visibleAgents() {
  const items = state.data?.runtimes || [];
  const query = state.query.trim().toLowerCase();
  return items.filter((item) => {
    if (state.scope === "attached" && !item.exists) return false;
    if (!query) return true;
    return `${item.name} ${item.path} ${item.runtime}`.toLowerCase().includes(query);
  });
}

function fmtTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function pathShort(file) {
  const home = state.data?.home || "";
  if (home && file.startsWith(home)) return `~${file.slice(home.length)}`;
  return file;
}

function piMappings(agent) {
  const value = agent.sheet?.extras?.["pi models"]?.value || "";
  const out = {};
  for (const pair of value.split(",")) {
    const [key, model] = pair.split("=").map((part) => part?.trim());
    if (key && model) out[key] = model;
  }
  return out;
}

// 角色行写的是别名时，尽量把实际落点摊开给用户看。
function actualFor(agent, entry) {
  if (!entry?.model) return "";
  if (agent.runtime === "pi") {
    const mapped = piMappings(agent)[entry.model];
    return mapped ? `${entry.model} → ${mapped}` : "";
  }
  if (agent.runtime === "claude" && ["opus", "sonnet", "haiku", "fable"].includes(entry.model)) {
    const familyModel = agent.magpie?.families?.[entry.model];
    if (familyModel) return `${entry.model} → ${familyModel}`;
    return agent.magpie?.model ? `${entry.model} → 主模型 ${agent.magpie.model}` : "";
  }
  return "";
}

const COMMON_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function magpieEntry(agent, id) {
  return (agent.magpie?.models || []).find((entry) => entry.id === id) || null;
}

function render() {
  if (!state.data) return;
  $("#catalog-source").textContent = `角色表 ${state.data.catalog.version} · ${state.data.catalog.roles.length} 个角色`;
  renderAgents();
  renderPanel();
}

function renderAgents() {
  const list = $("#agents");
  const items = visibleAgents();
  if (state.selected && !items.some((item) => item.id === state.selected)) state.selected = null;
  if (!state.selected && items.length) state.selected = items[0].id;

  const groups = [
    { key: "user", label: "用户表", items: items.filter((item) => item.kind === "user") },
    { key: "project", label: "项目覆盖", items: items.filter((item) => item.kind === "project") }
  ];
  list.innerHTML = groups.map((group) => {
    if (!group.items.length) return "";
    const rows = group.items.map((item) => {
      const dot = item.exists ? "on" : "off";
      const badge = item.exists ? "" : "未配置";
      const model = item.magpie?.available && item.magpie.model ? item.magpie.model : "";
      return `<button class="agent-item ${item.id === state.selected ? "active" : ""}" data-agent="${esc(item.id)}" type="button">
        <span class="dot ${dot}"></span>
        <span class="names"><span class="name">${esc(item.name)}</span><span class="path">${esc(pathShort(item.path))}</span>${model ? `<span class="model">${esc(model)}</span>` : ""}</span>
        <span class="badge">${esc(badge)}</span>
      </button>`;
    }).join("");
    return `<div class="group-label">${group.label}</div>${rows}`;
  }).join("") || `<p class="muted small empty-note">没有匹配的 agent</p>`;

  list.querySelectorAll("[data-agent]").forEach((node) => {
    node.addEventListener("click", () => {
      state.selected = node.dataset.agent;
      render();
      const agent = currentAgent();
      if (agent?.magpie?.available && agent.magpie.modelsLoading && !(agent.magpie.models || []).length) {
        fetchMagpieModels(agent.runtime);
      }
    });
  });
}

function chip(entry) {
  const model = entry.model || entry.raw || "";
  const effort = entry.effort ? `<em>@${esc(entry.effort)}</em>` : "";
  const alias = model === "inherit-parent" || model === "auto" ? " alias" : "";
  const title = entry.invalid ? "这个条目格式不被 pstack 识别" : model;
  return `<span class="chip${alias}" title="${esc(title)}">${esc(model)}${effort}</span>`;
}

function banner(kind, title, body) {
  return `<div class="banner ${kind}"><div><div class="b-title">${esc(title)}</div><div>${body}</div></div></div>`;
}

function magpieCard(agent) {
  const mp = agent.magpie;
  if (!mp) {
    return `<section class="card">
      <div class="card-head"><h3>magpie 运行模型</h3><p>正在读取这个 agent 的 magpie 状态…</p></div>
      <div class="card-body"><p class="muted small">加载中…</p></div>
    </section>`;
  }
  if (!mp.available) {
    return `<section class="card">
      <div class="card-head"><h3>magpie 运行模型</h3><p>这个 agent 在 magpie 里的主模型</p></div>
      <div class="card-body">
        ${banner("warn", "magpie 不可用", esc(mp.error || "确认 magpie 正在运行，然后重试"))}
        <div class="retry-row"><button class="button" type="button" data-action="reload-magpie">重试</button></div>
      </div>
    </section>`;
  }

  const base = mp.modelBase;
  const waitingModels = Boolean(mp.modelsLoading && !(mp.models || []).length);
  const groups = mp.groups || [];
  const hasCurrent = groups.some((group) => group.models.some((model) => model.id === base));
  const current = magpieEntry(agent, base);
  const levels = current?.levels?.length ? [...current.levels] : [...COMMON_LEVELS];
  if (mp.effort && !levels.includes(mp.effort)) levels.push(mp.effort);

  const option = (model) => `<option value="${esc(model.id)}"${model.id === base ? " selected" : ""}>${esc(model.id)}${model.label && model.label !== model.id ? ` — ${esc(model.label)}` : ""}</option>`;
  const modelOptions = [
    ...(hasCurrent ? [] : `<optgroup label="当前"><option value="${esc(base)}" selected>${esc(mp.model)}（当前）</option></optgroup>`),
    ...groups.map((group) => `<optgroup label="${esc(group.name)}">${group.models.map(option).join("")}</optgroup>`)
  ].join("");
  const effortOptions = [
    `<option value="">保持当前</option>`,
    ...levels.map((level) => `<option value="${esc(level)}"${mp.effort === level ? " selected" : ""}>${esc(level)}</option>`),
    `<option value="default">恢复模型默认</option>`
  ].join("");

  let familyHtml = "";
  if (agent.runtime === "claude" && mp.families) {
    const familyOptions = (raw) => {
      const selected = String(raw || "").replace(/\[[^\]]*\]$/, "");
      const present = groups.some((group) => group.models.some((model) => model.id === selected));
      return [
        `<option value="default"${selected ? "" : " selected"}>跟随主模型</option>`,
        ...(selected && !present
          ? [`<optgroup label="当前"><option value="${esc(selected)}" selected>${esc(raw)}（当前）</option></optgroup>`]
          : []),
        ...groups.map((group) => `<optgroup label="${esc(group.name)}">${group.models.map((model) => `<option value="${esc(model.id)}"${model.id === selected ? " selected" : ""}>${esc(model.id)}${model.label && model.label !== model.id ? ` — ${esc(model.label)}` : ""}</option>`).join("")}</optgroup>`)
      ].join("");
    };
    familyHtml = `<div class="family-title">Claude 家族落点</div>
      <div class="families">
        ${["opus", "sonnet", "haiku", "fable"].map((family) => {
          const value = mp.families[family] || "";
          return `<div class="family-row">
            <span class="tag">${family}</span>
            <span class="chip${value ? "" : " alias"}">${esc(value || "跟随主模型")}</span>
            <select data-family="${family}">${familyOptions(value)}</select>
            <button class="button" type="button" data-action="apply-family" data-family="${family}"${waitingModels ? " disabled" : ""}>应用</button>
          </div>`;
        }).join("")}
      </div>`;
  }

  return `<section class="card">
    <div class="card-head"><h3>magpie 运行模型</h3><p>这个 agent 实际请求的 magpie 主模型</p></div>
    <div class="card-body">
      <div class="magpie-current">
        <span class="chip">${esc(mp.model || "—")}</span>
        ${mp.effort ? `<span class="tag">${esc(mp.effortField)} ${esc(mp.effort)}</span>` : ""}
        <span class="tag">${esc(mp.agentId)}</span>
      </div>
      <div class="magpie-form">
        <div class="field"><label for="magpie-model">模型</label><select id="magpie-model">${modelOptions}</select></div>
        <div class="field"><label for="magpie-effort">effort / thinking</label><select id="magpie-effort">${effortOptions}</select></div>
        <button class="button primary" id="magpie-apply" type="button"${waitingModels ? " disabled" : ""}>应用到 magpie</button>
      </div>
      ${waitingModels ? `<p class="hint">正在加载 magpie 模型列表…</p>` : ""}
      ${familyHtml}
      <p class="hint">这里改的是 magpie 给这个 agent 的主模型；模型列表来自 <code>magpie models ${esc(mp.agentId)}</code>（该 agent 可见/已勾选的模型）。pstack 角色表里的模型名保持原样。${agent.runtime === "claude" ? " Claude Code 的 opus/sonnet/haiku/fable 是家族名：家族落点单独设置后覆盖主模型，否则跟随主模型。" : ""}</p>
    </div>
  </section>`;
}

function renderPanel() {
  const agent = currentAgent();
  $("#empty").hidden = !!agent;
  $("#agent").hidden = !agent;
  if (!agent) return;

  const badges = [
    agent.kind === "project" ? "项目覆盖" : "用户表",
    agent.exists ? "已接入" : "未配置",
    agent.encoding === "utf16le" ? "UTF-16" : "UTF-8",
    agent.eol === "\r\n" ? "CRLF" : "LF"
  ].map((label) => `<span class="tag">${esc(label)}</span>`).join("");

  const head = `<div class="agent-head">
    <div class="agent-title">
      <h2>${esc(agent.name)}</h2>
      <div class="path">${esc(pathShort(agent.path))}</div>
      <div class="badges">${badges}${agent.mtime ? `<span class="tag">修改于 ${esc(fmtTime(agent.mtime))}</span>` : ""}</div>
    </div>
    <div class="agent-actions">
      ${agent.exists ? `<button class="button" data-action="open-folder" type="button">打开所在文件夹</button>
      <button class="button" data-action="copy-path" type="button">复制路径</button>` : ""}
      ${agent.runtime === "codex" && agent.exists ? `<button class="button primary" data-action="sync-codex" type="button">同步到 AGENTS.md</button>` : ""}
      ${!agent.exists && agent.canInit ? `<button class="button primary" data-action="init" type="button">初始化这张表</button>` : ""}
    </div>
  </div>`;

  const parts = [head];

  if (!agent.exists) {
    parts.push(banner("warn", "这张表还不存在", agent.canInit
      ? "初始化后会写入 pstack 的默认角色表；Claude Code 还会补上 CLAUDE.md 的 @ 行。"
      : "这个 agent 的配置目录没有找到，先安装它，或用显示范围“全部”查看其他 agent。"));
    $("#agent").innerHTML = parts.join("");
    bindPanel(agent);
    return;
  }

  if (agent.wiring?.status === "unwired") {
    parts.push(banner("warn", "这张表还没有被加载", `${esc(agent.wiring.hint)} <span class="muted small">${esc(agent.wiring.file || "")}</span>`));
  } else if (agent.wiring?.status === "wired" && agent.wiring.file) {
    parts.push(banner("ok", "已接入", `${esc(agent.wiring.file)} 会加载这张表。`));
  }
  for (const note of agent.notes || []) {
    if (agent.wiring?.status === "wired" && note.includes("加载")) continue;
    parts.push(banner("", "说明", esc(note)));
  }
  for (const warning of agent.sheet?.warnings || []) {
    parts.push(banner("warn", "表里有需要注意的行", esc(warning)));
  }

  parts.push(magpieCard(agent));

  const settings = agent.sheet?.settings || {};
  const defaultEffort = settings["default effort"]?.value ?? "";
  const hook = settings["session hook"]?.value ?? "";
  const panelVendors = settings["panel vendors"]?.value;
  const efforts = state.data.catalog.efforts;
  const effortValues = [...new Set(["", "session", ...efforts, defaultEffort])];
  const effortLabels = { "": "未写入（默认 session）", session: "session（跟随父会话）" };
  const effortOptions = effortValues.map((level) => (
    `<option value="${esc(level)}"${defaultEffort === level ? " selected" : ""}>${esc(effortLabels[level] || level)}</option>`
  )).join("");

  parts.push(`<section class="card">
    <div class="card-head"><h3>会话设置</h3><p>作用于这个 agent 的所有 pstack 角色</p></div>
    <div class="card-body settings-grid">
      <div class="field">
        <label for="default-effort">default effort</label>
        <select id="default-effort" data-setting="default effort">${effortOptions}</select>
        <span class="hint">没有写 @effort 的角色用它；留空则用技能默认。</span>
      </div>
      <div class="field">
        <label>session hook</label>
        <div class="seg" role="group" aria-label="session hook">
          ${["", "on", "off"].map((value) => `<button type="button" data-hook="${value}" class="${hook === value ? "on" : ""}">${value === "" ? "未写入" : value}</button>`).join("")}
        </div>
        <span class="hint">off 会停掉 pstack 的 SessionStart 路由提示；留空等同 on。</span>
      </div>
      ${panelVendors !== undefined ? `<div class="field">
        <label for="panel-vendors">panel vendors</label>
        <input id="panel-vendors" data-setting="panel vendors" value="${esc(panelVendors)}">
        <span class="hint">面板角色默认要求跨厂商；填 any 可跳过检查。</span>
      </div>` : ""}
    </div>
  </section>`);

  const rows = state.data.catalog.roles.map((role) => {
    const entry = agent.sheet?.roles?.[role];
    const chips = entry?.entries?.length
      ? entry.entries.map(chip).join("")
      : `<span class="muted small">使用技能默认</span>`;
    const actual = (entry?.entries || []).map((item) => actualFor(agent, item)).filter(Boolean);
    const skill = state.data.catalog.skills[role];
    const panel = state.data.catalog.panelRoles.includes(role);
    return `<div class="role-row">
      <div class="role-meta">
        <div class="role-name">${esc(role)}</div>
        <div class="role-sub">
          ${skill ? `<span class="tag">${esc(skill)}</span>` : ""}
          ${panel ? `<span class="tag accent">多模型面板</span>` : ""}
        </div>
      </div>
      <div class="role-value">
        <div class="chips">${chips}</div>
        ${actual.length ? `<div class="actual">实际：${actual.map(esc).join(" · ")}</div>` : ""}
      </div>
      <button class="button" type="button" data-action="edit-role" data-role="${esc(role)}">编辑</button>
    </div>`;
  }).join("");

  parts.push(`<section class="card">
    <div class="card-head"><h3>角色模型</h3><p>点“编辑”改这一行；清空条目会删掉该行，回落到技能默认。</p></div>
    <div class="card-body">${rows}</div>
  </section>`);

  const extraKeys = [...new Set([...(agent.extraKeys || []), ...Object.keys(agent.sheet?.extras || {})])];
  if (extraKeys.length) {
    const extraRows = extraKeys.map((key) => `<div class="extra-row">
      <span class="extra-key">${esc(key)}</span>
      <input type="text" data-extra-input="${esc(key)}" value="${esc(agent.sheet?.extras?.[key]?.value || "")}" placeholder="用逗号分隔的键值对，例如 opus=provider/model">
      <button class="button" type="button" data-action="save-extra" data-key="${esc(key)}">保存</button>
    </div>`).join("");
    parts.push(`<section class="card">
      <div class="card-head"><h3>运行时专用行</h3><p>例如 Pi 的 <code>pi models:</code> 别名映射</p></div>
      <div class="card-body extras">${extraRows}</div>
    </section>`);
  }

  parts.push(`<details class="card raw"><summary>查看原文件</summary><pre>${esc(agent.raw)}</pre></details>`);

  $("#agent").innerHTML = parts.join("");
  bindPanel(agent);
}

function bindPanel(agent) {
  const panel = $("#agent");
  panel.querySelectorAll("[data-action]").forEach((node) => {
    node.addEventListener("click", async () => {
      const action = node.dataset.action;
      try {
        if (action === "edit-role") openEditor(agent, node.dataset.role);
        if (action === "init") await initAgent(agent);
        if (action === "open-folder") await api("open", { id: agent.id, path: agent.path });
        if (action === "copy-path") await copyText(agent.path);
        if (action === "sync-codex") await syncCodex(agent);
        if (action === "apply-family") await applyFamily(agent, node.dataset.family);
        if (action === "reload-magpie") await hydrateMagpie({ fresh: true });
        if (action === "save-extra") {
          const input = panel.querySelector(`[data-extra-input="${cssEscape(node.dataset.key)}"]`);
          await saveUpdates(agent, { extras: { [node.dataset.key]: input?.value.trim() || null } });
        }
      } catch (error) {
        toast(error.message, true);
      }
    });
  });

  const effort = panel.querySelector("#default-effort");
  effort?.addEventListener("change", async () => {
    try {
      await saveUpdates(agent, { settings: { "default effort": effort.value || null } });
    } catch (error) {
      toast(error.message, true);
    }
  });

  const vendors = panel.querySelector("#panel-vendors");
  vendors?.addEventListener("change", async () => {
    try {
      await saveUpdates(agent, { settings: { "panel vendors": vendors.value.trim() || null } });
    } catch (error) {
      toast(error.message, true);
    }
  });

  panel.querySelectorAll("[data-hook]").forEach((node) => {
    node.addEventListener("click", async () => {
      try {
        await saveUpdates(agent, { settings: { "session hook": node.dataset.hook || null } });
      } catch (error) {
        toast(error.message, true);
      }
    });
  });

  const magpieModel = panel.querySelector("#magpie-model");
  const magpieEffort = panel.querySelector("#magpie-effort");
  magpieModel?.addEventListener("change", () => {
    const entry = magpieEntry(agent, magpieModel.value);
    const levels = entry?.levels?.length ? entry.levels : COMMON_LEVELS;
    magpieEffort.innerHTML = [
      `<option value="">保持当前</option>`,
      ...levels.map((level) => `<option value="${esc(level)}">${esc(level)}</option>`),
      `<option value="default">恢复模型默认</option>`
    ].join("");
    // 新模型支持原来的 effort 就保留，切换模型时也把它重新写一遍。
    magpieEffort.value = levels.includes(agent.magpie.effort) ? agent.magpie.effort : "";
  });
  panel.querySelector("#magpie-apply")?.addEventListener("click", () => applyMagpie(agent));
}

async function applyMagpie(agent) {
  const panel = $("#agent");
  const model = panel.querySelector("#magpie-model")?.value || "";
  const effort = panel.querySelector("#magpie-effort")?.value ?? "";
  const modelChanged = model !== agent.magpie.modelBase;
  const effortChanged = effort !== "" && effort !== agent.magpie.effort;
  if (!modelChanged && !effortChanged) {
    toast("没有变化");
    return;
  }
  const body = { id: agent.id };
  if (modelChanged) body.model = model;
  if (effortChanged || (modelChanged && effort !== "")) body.effort = effort;
  try {
    toast("正在写入 magpie…");
    const data = await api("magpie", body);
    for (const item of state.data.runtimes) {
      if (item.runtime === agent.runtime) item.magpie = data.magpie;
    }
    toast("magpie 模型已更新");
    render();
  } catch (error) {
    toast(error.message, true);
  }
}

async function applyFamily(agent, family) {
  const panel = $("#agent");
  const select = panel.querySelector(`select[data-family="${cssEscape(family)}"]`);
  const model = select?.value || "default";
  const current = agent.magpie?.families?.[family] || "";
  const currentBase = current.replace(/\[[^\]]*\]$/, "");
  if (model !== "default" && model === currentBase) {
    toast("没有变化");
    return;
  }
  try {
    toast(`正在写 Claude ${family} 模型…`);
    const data = await api("magpie", { id: agent.id, family, model });
    for (const item of state.data.runtimes) {
      if (item.runtime === agent.runtime) item.magpie = data.magpie;
    }
    toast(`Claude ${family} 模型已更新`);
    render();
  } catch (error) {
    toast(error.message, true);
  }
}

function cssEscape(value) {
  return String(value).replace(/["\\]/g, "\\$&");
}

async function initAgent(agent) {
  const data = await api("init", { id: agent.id });
  state.data = mergeMagpie(data.state);
  toast("已初始化模型表");
  render();
  hydrateMagpie();
}

async function syncCodex(agent) {
  try {
    toast("正在同步 AGENTS.md…");
    const data = await api("sync", { id: agent.id });
    state.data = mergeMagpie(data.state);
    toast(data.changed ? "AGENTS.md 已同步，过时角色行已清理" : "AGENTS.md 已经是最新");
    render();
  } catch (error) {
    toast(error.message, true);
  }
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    toast("已复制路径");
  } catch {
    const node = document.createElement("textarea");
    node.value = value;
    document.body.appendChild(node);
    node.select();
    document.execCommand("copy");
    node.remove();
    toast("已复制路径");
  }
}

async function saveUpdates(agent, updates, { syncAgents = false, quiet = false } = {}) {
  if (!quiet) toast("保存中…");
  const data = await api("save", { id: agent.id, path: agent.path, updates, syncAgents });
  state.data = mergeMagpie(data.state);
  if (!quiet) {
    toast(data.backup ? `已保存 · 备份 ${data.backup.split("/").pop()}` : "没有变化");
  }
  render();
  return data;
}

function openEditor(agent, role) {
  const dialog = $("#editor");
  const form = $("#editor-form");
  const existing = agent.sheet?.roles?.[role]?.entries || [];
  let entries = existing.map((entry) => ({ model: entry.model, effort: entry.effort || "" }));
  if (!entries.length) entries = [{ model: "", effort: "" }];

  const panel = state.data.catalog.panelRoles.includes(role);
  const skill = state.data.catalog.skills[role];
  // Claude Code 的 Agent 工具只认家族名；把 magpie 的完整 ID 塞进建议里反而容易选错。
  const magpieSuggestions = agent.runtime === "claude" ? [] : (agent.magpie?.models || []).map((model) => model.id);
  const datalist = $("#model-list");
  datalist.innerHTML = [...new Set([...(agent.models || []), ...magpieSuggestions])]
    .map((model) => `<option value="${esc(model)}"></option>`).join("");

  const entryRow = (entry, index) => {
    // 表里已有的等级即使不在本地列表里（例如 Codex 的 ultra）也要保留，避免保存时被悄悄改掉。
    const levels = [...new Set([...state.data.catalog.efforts, entry.effort].filter(Boolean))];
    return `<div class="entry-row" data-index="${index}">
    <input type="text" list="model-list" data-model value="${esc(entry.model)}" placeholder="opus / provider/model / inherit-parent" spellcheck="false">
    <select data-effort>
      <option value=""${entry.effort === "" ? " selected" : ""}>无 @effort</option>
      ${levels.map((level) => `<option value="${esc(level)}"${entry.effort === level ? " selected" : ""}>${esc(level)}</option>`).join("")}
    </select>
    <button class="button ghost" type="button" data-remove="${index}" title="移除">移除</button>
  </div>`;
  };

  const renderEntries = () => {
    form.querySelector(".editor-body").innerHTML = entries.map(entryRow).join("")
      + `<button class="button add-entry" type="button" data-add>＋ 添加一个模型</button>`;
    form.querySelectorAll("[data-remove]").forEach((node) => {
      node.addEventListener("click", () => {
        syncEntries();
        entries.splice(Number(node.dataset.remove), 1);
        if (!entries.length) entries.push({ model: "", effort: "" });
        renderEntries();
      });
    });
    form.querySelector("[data-add]").addEventListener("click", () => {
      syncEntries();
      entries.push({ model: "", effort: "" });
      renderEntries();
    });
  };

  const syncEntries = () => {
    form.querySelectorAll(".entry-row").forEach((row, index) => {
      entries[index] = {
        model: row.querySelector("[data-model]").value.trim(),
        effort: row.querySelector("[data-effort]").value
      };
    });
  };

  const actualHint = agent.runtime === "claude"
    ? " Claude Code 的 Agent 工具只接受 opus/sonnet/haiku/fable 家族名；实际模型由上面的 magpie 主模型决定。"
    : agent.runtime === "pi"
      ? " 这里写别名时，实际模型由 pi models 行决定。"
      : agent.runtime === "codex"
        ? " 这里应是 Codex 模型目录里的 slug（格式以本机模型目录为准）；保存时会同步到 AGENTS.md。"
        : "";

  form.innerHTML = `<div class="editor-head">
    <h3>编辑「${esc(role)}」</h3>
    <p>${panel ? "这是面板角色：每个条目会运行一个子代理，可以填多个模型。" : "每个条目是一个模型；留空并保存会删掉这一行。"}${skill ? ` 技能：${esc(skill)}` : ""}${actualHint}</p>
  </div>
  <div class="editor-body"></div>
  <div class="editor-foot">
    <div class="left"><button class="button danger" type="button" data-default>使用技能默认</button></div>
    <div class="right">
      <label class="apply-scope">应用到
        <select id="apply-scope">
          <option value="one">仅此 agent</option>
          <option value="users">所有用户表（不含项目）</option>
          <option value="all">所有表（含项目）</option>
        </select>
      </label>
      <button class="button" type="button" data-cancel>取消</button>
      <button class="button primary" type="button" data-save>保存</button>
    </div>
  </div>`;

  renderEntries();

  form.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
  form.querySelector("[data-default]").addEventListener("click", async () => {
    try {
      await applyRole(agent, role, [], form.querySelector("#apply-scope").value);
      dialog.close();
    } catch (error) {
      toast(error.message, true);
    }
  });
  form.querySelector("[data-save]").addEventListener("click", async () => {
    syncEntries();
    const values = entries
      .map((entry) => ({ model: entry.model, effort: entry.effort }))
      .filter((entry) => entry.model)
      .map((entry) => (entry.effort ? `${entry.model} @${entry.effort}` : entry.model));
    try {
      await applyRole(agent, role, values, form.querySelector("#apply-scope").value);
      dialog.close();
    } catch (error) {
      toast(error.message, true);
    }
  });

  dialog.showModal();
}

async function applyRole(agent, role, values, scope) {
  const agents = state.data.runtimes.filter((item) => item.exists);
  const targets = scope === "all"
    ? agents
    : scope === "users"
      ? agents.filter((item) => item.kind === "user")
      : agents.filter((item) => item.id === agent.id);

  if (!targets.length) throw new Error("没有可写入的模型表");
  if (targets.length > 1) toast(`正在写入 ${targets.length} 个 agent…`);

  const failures = [];
  for (const target of targets) {
    try {
      const data = await api("save", {
        id: target.id,
        path: target.path,
        updates: { roles: { [role]: values } },
        syncAgents: target.runtime === "codex"
      });
      state.data = mergeMagpie(data.state);
    } catch (error) {
      failures.push(`${target.name}: ${error.message}`);
    }
  }
  render();
  if (failures.length) throw new Error(`部分失败：${failures.join("；")}`);
  toast(targets.length > 1 ? `已写入 ${targets.length} 个 agent` : "已保存");
}

const modelsLoading = new Set();
async function fetchMagpieModels(runtime) {
  if (modelsLoading.has(runtime)) return;
  modelsLoading.add(runtime);
  try {
    const data = await api(`magpie/state?id=${encodeURIComponent(runtime)}&models=1`);
    for (const item of state.data.runtimes) {
      if (item.runtime === runtime) item.magpie = { ...data.magpie, modelsLoading: false };
    }
  } catch {
    for (const item of state.data.runtimes) {
      if (item.runtime === runtime && item.magpie) item.magpie = { ...item.magpie, modelsLoading: false };
    }
  } finally {
    modelsLoading.delete(runtime);
  }
  renderAgents();
  renderPanel();
}

async function hydrateMagpie({ fresh = false } = {}) {
  if (!state.data) return;
  const runtimes = [...new Set(state.data.runtimes.filter((item) => item.exists).map((item) => item.runtime))];
  const selectedRuntime = currentAgent()?.runtime;

  // 先只取主模型/effort/家族落点，让卡片和侧栏马上有内容；模型列表随后补。
  const fetchBasic = async (runtime) => {
    let value;
    try {
      const data = await api(`magpie/state?id=${encodeURIComponent(runtime)}&models=0${fresh ? "&fresh=1" : ""}`);
      value = { ...data.magpie, modelsLoading: true };
    } catch (error) {
      value = {
        available: false, agentId: runtime, model: "", modelBase: "", effort: "",
        effortField: "effort", models: [], groups: [], error: error.message
      };
    }
    for (const item of state.data.runtimes) {
      if (item.exists && item.runtime === runtime) item.magpie = value;
    }
    renderAgents();
    renderPanel();
    if (currentAgent()?.runtime === runtime) fetchMagpieModels(runtime);
  };
  if (selectedRuntime && runtimes.includes(selectedRuntime)) {
    await fetchBasic(selectedRuntime);
  }
  const others = runtimes.filter((runtime) => runtime !== selectedRuntime);
  await Promise.all(others.map(fetchBasic));
}

function mergeMagpie(next) {
  const known = new Map((state.data?.runtimes || []).filter((item) => item.magpie).map((item) => [item.runtime, item.magpie]));
  for (const item of next.runtimes) {
    if (!item.magpie && known.has(item.runtime)) item.magpie = known.get(item.runtime);
  }
  return next;
}

async function load({ quiet = false, fresh = false } = {}) {
  if (!quiet) $("#refresh").disabled = true;
  try {
    state.data = mergeMagpie(await api(fresh ? "state?fresh=1" : "state"));
    render();
    if (!quiet) toast("已刷新");
    hydrateMagpie({ fresh });
  } catch (error) {
    toast(error.message, true);
  } finally {
    $("#refresh").disabled = false;
  }
}

applyTheme();
$("#search").addEventListener("input", (event) => {
  state.query = event.target.value;
  renderAgents();
  renderPanel();
});
$("#scope").addEventListener("change", (event) => {
  state.scope = event.target.value;
  renderAgents();
  renderPanel();
});
$("#refresh").addEventListener("click", () => load({ fresh: true }));
load();

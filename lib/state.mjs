import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadCatalog, newSheetText, RETIRED_ROLES } from "./catalog.mjs";
import { invalidateMagpie, readClaudeFamilies, readMagpieAgent, setMagpieAgent, setMagpieFamily } from "./magpie.mjs";
import { RUNTIME_DEFS, sheetPathOf } from "./runtimes.mjs";
import {
  checkWiring, isDir, isFile, parseSheet, readSheet, renderSheet, scanProjectSheets,
  validateExtras, validateSettings, validateValues, writeSheet
} from "./sheets.mjs";

const ALIASES = ["inherit-parent", "auto"];
let cache = { at: 0, value: null };

export function invalidate() {
  cache = { at: 0, value: null };
}

export function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function sheetView(parsed) {
  const roles = {};
  for (const [role, entry] of parsed.roles) {
    roles[role] = { value: entry.value, entries: entry.entries };
  }
  const settings = {};
  for (const [key, entry] of parsed.settings) settings[key] = { value: entry.value };
  const extras = {};
  for (const [key, entry] of parsed.extras) extras[key] = { value: entry.value };
  return { roles, settings, extras, warnings: parsed.warnings };
}

async function readRuntime(def, catalog) {
  const dir = def.dir();
  const sheet = sheetPathOf(def);
  const [exists, dirExists] = await Promise.all([isFile(sheet), isDir(dir)]);
  if (!exists && !dirExists) return null;
  const item = {
    id: def.id,
    name: def.name,
    runtime: def.runtime,
    kind: "user",
    path: sheet,
    dir,
    exists,
    dirExists,
    canInit: !exists && dirExists,
    encoding: "utf8",
    eol: "\n",
    bom: false,
    mode: 0o600,
    mtime: "",
    sheet: null,
    raw: "",
    models: [],
    notes: def.notes || [],
    extraKeys: def.extraKeys || [],
    pinned: false
  };
  if (exists) {
    try {
      const meta = await readSheet(sheet);
      const parsed = parseSheet(meta.text, catalog);
      item.encoding = meta.encoding;
      item.eol = meta.eol;
      item.bom = meta.bom;
      item.mode = meta.mode;
      item.mtime = meta.mtime;
      item.sheet = sheetView(parsed);
      item.raw = meta.text;
    } catch (error) {
      item.sheet = { roles: {}, settings: {}, extras: {}, warnings: [`无法读取：${error.message}`] };
    }
  }
  item.wiring = await checkWiring(def, sheet);
  item.attached = exists;
  return item;
}

async function readProject(entry, catalog) {
  const repo = entry.repo;
  const id = `project:${crypto.createHash("sha1").update(entry.sheet).digest("hex").slice(0, 10)}`;
  const item = {
    id,
    name: path.basename(repo) || repo,
    runtime: "claude",
    kind: "project",
    path: entry.sheet,
    dir: path.join(repo, ".claude"),
    exists: true,
    dirExists: true,
    canInit: false,
    encoding: "utf8",
    eol: "\n",
    bom: false,
    mode: 0o600,
    mtime: entry.mtime,
    sheet: null,
    raw: "",
    models: [],
    notes: ["项目覆盖：在这个仓库里替换用户的 pstack-models.md。"],
    extraKeys: [],
    pinned: true
  };
  try {
    const meta = await readSheet(entry.sheet);
    const parsed = parseSheet(meta.text, catalog);
    item.encoding = meta.encoding;
    item.eol = meta.eol;
    item.bom = meta.bom;
    item.mode = meta.mode;
    item.mtime = meta.mtime;
    item.sheet = sheetView(parsed);
    item.raw = meta.text;
  } catch (error) {
    item.sheet = { roles: {}, settings: {}, extras: {}, warnings: [`无法读取：${error.message}`] };
  }
  const claudeMd = path.join(repo, "CLAUDE.md");
  try {
    const text = await fs.readFile(claudeMd, "utf8");
    const wired = text.includes("pstack-models.md");
    item.wiring = {
      status: wired ? "wired" : "unwired",
      file: claudeMd,
      hint: wired ? "" : "在仓库根目录的 CLAUDE.md 中加入 @.claude/pstack-models.md"
    };
  } catch {
    item.wiring = {
      status: "unwired",
      file: claudeMd,
      hint: "仓库根目录还没有 CLAUDE.md，项目表不会被加载"
    };
  }
  item.attached = true;
  return item;
}

function collectModels(items, catalog) {
  const models = new Set(ALIASES);
  for (const item of items) {
    if (!item.sheet) continue;
    for (const entry of Object.values(item.sheet.roles)) {
      for (const value of entry.entries || []) if (value.model) models.add(value.model);
    }
    for (const entry of Object.values(item.sheet.extras)) {
      for (const pair of String(entry.value || "").split(",")) {
        const mapped = pair.split("=")[1]?.trim();
        if (mapped) models.add(mapped);
      }
    }
  }
  for (const name of catalog.available) models.add(name);
  for (const name of ["opus", "fable", "sonnet", "haiku"]) models.add(name);
  return [...models].filter(Boolean).sort((a, b) => a.localeCompare(b));
}

function attachModels(item, models) {
  if (item.runtime === "pi") {
    const extra = item.sheet?.extras?.["pi models"]?.value || "";
    const mapped = extra.split(",").map((pair) => pair.split("=")[1]?.trim()).filter(Boolean);
    item.models = [...new Set([...models, ...mapped])];
    return;
  }
  item.models = models;
}

// Codex 的 spawn_agent 只认它模型目录里的 slug；这些 slug 也可能带空格。
async function readCodexCatalog(def) {
  try {
    const config = await fs.readFile(path.join(def.dir(), "config.toml"), "utf8");
    const match = config.match(/^model_catalog_json\s*=\s*"([^"]+)"/m);
    let file = match ? match[1] : path.join(def.dir(), "magpie-desktop-models.json");
    if (file.startsWith("~/")) file = path.join(os.homedir(), file.slice(2));
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    return (data.models || []).map((model) => model.slug).filter(Boolean);
  } catch {
    return [];
  }
}

async function buildStateUncached() {
  const catalog = loadCatalog();
  const items = [];
  for (const def of RUNTIME_DEFS) {
    const item = await readRuntime(def, catalog);
    if (item) items.push(item);
  }
  for (const entry of await scanProjectSheets()) {
    items.push(await readProject(entry, catalog));
  }
  const models = collectModels(items, catalog);
  for (const item of items) attachModels(item, models);
  const codexModels = await readCodexCatalog(RUNTIME_DEFS.find((entry) => entry.id === "codex"));
  for (const item of items) {
    if (item.runtime === "codex" && codexModels.length) {
      item.codexModels = codexModels;
      item.models = [...new Set([...item.models, ...codexModels])];
    }
  }

  return {
    now: new Date().toISOString(),
    home: os.homedir(),
    catalog: {
      source: catalog.source,
      version: catalog.version,
      roles: catalog.roles,
      panelRoles: catalog.panelRoles,
      skills: catalog.skills,
      efforts: catalog.efforts,
      defaultEffort: catalog.defaultEffort,
      available: catalog.available
    },
    runtimes: items
  };
}

export async function buildState() {
  if (cache.value && Date.now() - cache.at < 2000) return cache.value;
  const value = await buildStateUncached();
  cache = { at: Date.now(), value };
  return value;
}

async function targets() {
  const state = await buildState();
  return state.runtimes;
}

export async function findTarget(id, requestedPath) {
  const all = await targets();
  const item = all.find((entry) => entry.id === id);
  if (!item) throw httpError(404, "找不到这个 agent 的模型表，请刷新页面");
  if (requestedPath && path.resolve(requestedPath) !== path.resolve(item.path)) {
    throw httpError(409, "模型表路径已变化，请刷新页面");
  }
  return item;
}

async function ensureInclude(def, sheet) {
  if (!def.includeLine || !def.includeFile) return;
  const file = path.join(def.dir(), def.includeFile);
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    // 没有 include 文件时新建一份
  }
  if (text.includes("pstack-models.md")) return;
  const line = def.includeLine(sheet);
  const next = `${text.replace(/\s*$/, "")}${text.trim() ? "\n" : ""}${line}\n`;
  await fs.writeFile(file, next, "utf8");
}

export async function performSave({ id, path: requestedPath, updates, syncAgents = false }) {
  const catalog = loadCatalog();
  const item = await findTarget(id, requestedPath);
  if (!item.exists) throw httpError(400, "这张表还不存在，请先初始化");

  for (const [role, values] of Object.entries(updates?.roles || {})) {
    const problem = validateValues(values, catalog);
    if (problem) throw httpError(400, `角色「${role}」：${problem}`);
  }
  const settingProblem = validateSettings(updates?.settings || {}, catalog);
  if (settingProblem) throw httpError(400, settingProblem);
  const extraProblem = validateExtras(updates?.extras);
  if (extraProblem) throw httpError(400, extraProblem);

  const meta = await readSheet(item.path);
  const next = renderSheet(meta.text, updates || {}, catalog);
  if (next === meta.text) {
    invalidate();
    return { changed: false, backup: null, state: await buildState() };
  }
  const written = await writeSheet(item.path, next, meta);
  if (item.runtime === "codex") {
    await syncCodexFromSheet(item, next, catalog);
  }
  invalidate();
  return { changed: true, backup: written.backup, state: await buildState() };
}

// Codex 真正读的是 AGENTS.md 里的角色行和 default effort；每次保存都从模型表镜像过去，
// 并清掉 pstack 已退役的角色行，避免旧模型继续留在会话上下文里。
async function syncCodexFromSheet(item, sheetText, catalog) {
  const parsed = parseSheet(sheetText, catalog);
  const roles = {};
  for (const role of catalog.roles) {
    const entry = parsed.roles.get(role);
    roles[role] = entry ? entry.entries.map((value) => value.raw) : [];
  }
  // 退役角色在表里不是“已知角色”，按普通行删掉。
  const extras = {};
  for (const role of RETIRED_ROLES) extras[role] = null;
  const effort = parsed.settings.get("default effort");
  const settings = { "default effort": effort ? effort.value : null };

  const file = path.join(item.dir, "AGENTS.md");
  try {
    const text = await fs.readFile(file, "utf8");
    const next = renderSheet(text, { roles, settings, extras }, catalog);
    if (next === text) return false;
    const stat = await fs.stat(file);
    await writeSheet(file, next, { encoding: "utf8", eol: "\n", bom: false, mode: stat.mode & 0o777 });
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function performCodexSync({ id }) {
  const catalog = loadCatalog();
  const item = await findTarget(id);
  if (item.runtime !== "codex") throw httpError(400, "只有 Codex 需要同步 AGENTS.md");
  const meta = await readSheet(item.path);
  const changed = await syncCodexFromSheet(item, meta.text, catalog);
  invalidate();
  return { ok: true, changed, state: await buildState() };
}

export async function performInit({ id }) {
  const catalog = loadCatalog();
  const def = RUNTIME_DEFS.find((entry) => entry.id === id);
  if (!def) throw httpError(404, "找不到这个 agent");
  const file = sheetPathOf(def);
  if (await isFile(file)) return { changed: false, state: await buildState() };
  if (!(await isDir(def.dir()))) throw httpError(400, `${def.dir()} 不存在，先安装这个 agent`);
  await writeSheet(file, newSheetText(catalog), { encoding: "utf8", eol: "\n", bom: false, mode: 0o600 });
  await ensureInclude(def, file);
  invalidate();
  return { changed: true, state: await buildState() };
}

export function magpieDefForId(id) {
  if (String(id).startsWith("project:")) return RUNTIME_DEFS.find((entry) => entry.id === "claude") || null;
  return RUNTIME_DEFS.find((entry) => entry.id === id) || null;
}

export async function getMagpieState(id, fresh = false, withModels = true) {
  const def = magpieDefForId(id);
  if (!def?.magpieAgent) throw httpError(404, "这个 agent 没有 magpie 映射");
  if (fresh) invalidateMagpie(def.magpieAgent);
  const state = await readMagpieAgent(def.magpieAgent, def.magpieEffortField || "effort", { withModels });
  if (def.id === "claude" && state.available) {
    const families = await readClaudeFamilies(def.dir());
    return { ...state, families };
  }
  return state;
}

export async function performMagpieSet({ id, family, model, effort }) {
  const def = magpieDefForId(id);
  if (!def?.magpieAgent) throw httpError(404, "这个 agent 没有 magpie 映射");
  try {
    let output;
    if (family) {
      if (!model) throw new Error("没有指定家族模型");
      output = await setMagpieFamily(def.magpieAgent, family, model);
    } else {
      const current = await readMagpieAgent(def.magpieAgent, def.magpieEffortField || "effort");
      if (!current.available) throw new Error(current.error || "读不到 magpie 状态，确认 magpie 正在运行");
      output = await setMagpieAgent(def.magpieAgent, {
        model: model || "",
        effort: effort || "",
        effortField: def.magpieEffortField || "effort"
      });
    }
    invalidate();
    return { ok: true, output, magpie: await getMagpieState(id) };
  } catch (error) {
    throw httpError(400, error.message);
  }
}

export async function performOpen({ id, path: requestedPath }) {
  const item = await findTarget(id, requestedPath);
  if (!item.exists) throw httpError(400, "这张表还不存在");
  const file = await fs.realpath(item.path).catch(() => item.path);
  const args = process.platform === "darwin"
    ? ["-R", file]
    : process.platform === "win32"
      ? [`/select,${file}`]
      : [path.dirname(file)];
  const command = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  await new Promise((resolve, reject) => {
    execFile(command, args, (error) => (error ? reject(error) : resolve()));
  });
  return { ok: true };
}

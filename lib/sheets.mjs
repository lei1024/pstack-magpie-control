import crypto from "node:crypto";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { projectRoots } from "./runtimes.mjs";

const SETTINGS = new Set(["default effort", "session hook", "panel vendors"]);
const SKIP_DIRS = new Set([
  ".git", "node_modules", "target", "build", "dist", "out", ".idea", ".gradle",
  ".venv", "venv", "vendor", "Library", "Caches", ".cache", "cache", "obj", "bin"
]);
// Codex 的模型 slug 可以带空格和括号（如 provider/model name），
// 因此模型部分允许内部空格，只把结尾的 ` @effort` 当作等级后缀。
const EFFORT_SUFFIX = /^(.*?)\s+@([a-z][a-z0-9-]*)$/;
const PLAIN_MODEL = /^\S(?:[\s\S]*\S)?$/;

function splitEntry(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  const withEffort = text.match(EFFORT_SUFFIX);
  if (withEffort) return { model: withEffort[1].trim(), effort: withEffort[2], raw: text };
  if (PLAIN_MODEL.test(text)) return { model: text, effort: "", raw: text };
  return null;
}
const KEY_RE = /^([a-z][a-z0-9., _-]{0,60}):(.*)$/;

export async function isFile(file) {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

export async function isDir(file) {
  try {
    return (await fs.stat(file)).isDirectory();
  } catch {
    return false;
  }
}

export function decodeSheet(buffer) {
  let text;
  let encoding = "utf8";
  let bom = false;
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    text = buffer.subarray(2).toString("utf16le");
    encoding = "utf16le";
  } else {
    text = buffer.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
      bom = true;
    }
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return { text, encoding, eol, bom };
}

// 写回时保留原来的编码、BOM 与换行风格，避免 Windows 编辑器或钩子读不懂。
function encodeSheet(text, meta) {
  const body = meta.eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
  if (meta.encoding === "utf16le") {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, "utf16le")]);
  }
  return Buffer.from(meta.bom ? `﻿${body}` : body, "utf8");
}

function parseEntries(value, catalog, role, warnings) {
  if (!value.trim()) return [];
  return value.split(",").map((raw) => raw.trim()).filter(Boolean).map((raw) => {
    const entry = splitEntry(raw);
    if (!entry) {
      warnings.push(`角色「${role}」的条目「${raw}」不是模型 ID 或带了未知的 @effort`);
      return { model: raw, effort: "", raw, invalid: true };
    }
    if (entry.effort && !catalog.efforts.includes(entry.effort)) {
      warnings.push(`角色「${role}」的 effort「${entry.effort}」不在支持列表里`);
    }
    return entry;
  });
}

function pushIndex(map, key, index) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(index);
}

export function parseSheet(text, catalog) {
  const lines = text.split("\n");
  const roles = new Map();
  const roleIndexes = new Map();
  const settings = new Map();
  const settingIndexes = new Map();
  const extras = new Map();
  const extraIndexes = new Map();
  const warnings = [];
  const knownRoles = new Set(catalog.roles);

  lines.forEach((line, index) => {
    const match = line.match(KEY_RE);
    if (!match) return;
    const key = match[1].trim();
    const value = match[2].trim();
    if (knownRoles.has(key)) {
      if (roles.has(key)) warnings.push(`角色「${key}」出现了多行，以最后一行为准`);
      pushIndex(roleIndexes, key, index);
      roles.set(key, { index, value, entries: parseEntries(value, catalog, key, warnings) });
      return;
    }
    if (SETTINGS.has(key)) {
      pushIndex(settingIndexes, key, index);
      settings.set(key, { index, value });
      return;
    }
    pushIndex(extraIndexes, key, index);
    extras.set(key, { index, value });
  });

  return { lines, roles, roleIndexes, settings, settingIndexes, extras, extraIndexes, warnings };
}

function roleUpdates(catalog, updates) {
  const wanted = Object.keys(updates || {});
  const ordered = catalog.roles.filter((role) => wanted.includes(role));
  const extra = wanted.filter((role) => !catalog.roles.includes(role));
  return [...ordered, ...extra];
}

// 只重写被改动的行；注释、未知设置和文件里的其他内容保持原样。
export function renderSheet(text, updates, catalog) {
  const parsed = parseSheet(text, catalog);
  const remove = new Set();
  const replace = new Map();
  const insertRoles = [];
  const appendTail = [];

  const applyKey = (key, value, indexes, isRole) => {
    const found = indexes.get(key) || [];
    if (value == null || (Array.isArray(value) && value.length === 0)) {
      found.forEach((index) => remove.add(index));
      return;
    }
    const line = Array.isArray(value) ? `${key}: ${value.join(", ")}` : `${key}: ${value}`;
    if (found.length) {
      replace.set(found[found.length - 1], line);
      found.slice(0, -1).forEach((index) => remove.add(index));
    } else if (isRole) {
      insertRoles.push(line);
    } else {
      appendTail.push(line);
    }
  };

  for (const role of roleUpdates(catalog, updates.roles)) {
    applyKey(role, updates.roles[role], parsed.roleIndexes, true);
  }
  for (const [key, value] of Object.entries(updates.settings || {})) {
    if (!SETTINGS.has(key)) continue;
    applyKey(key, value, parsed.settingIndexes, false);
  }
  for (const [key, value] of Object.entries(updates.extras || {})) {
    if (SETTINGS.has(key) || catalog.roles.includes(key)) continue;
    applyKey(key, value, parsed.extraIndexes, false);
  }

  const allRoleIndexes = [...parsed.roleIndexes.values()].flat();
  const allSettingIndexes = [...parsed.settingIndexes.values()].flat();
  let insertAt = parsed.lines.length;
  if (allRoleIndexes.length) {
    insertAt = Math.max(...allRoleIndexes) + 1;
  } else if (allSettingIndexes.length) {
    insertAt = Math.min(...allSettingIndexes);
  }

  const out = [];
  for (let index = 0; index <= parsed.lines.length; index += 1) {
    if (index === insertAt) out.push(...insertRoles);
    if (index === parsed.lines.length) break;
    if (remove.has(index)) continue;
    out.push(replace.get(index) ?? parsed.lines[index]);
  }
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  if (appendTail.length) {
    if (out.length) out.push("");
    out.push(...appendTail);
  }
  out.push("");
  return out.join("\n");
}

export function validateValues(values, catalog) {
  if (!Array.isArray(values)) return "模型列表格式不对";
  for (const raw of values) {
    if (typeof raw !== "string" || !raw.trim()) return "模型不能为空";
    const entry = splitEntry(raw);
    if (!entry) return `「${raw}」不是模型 ID，或 @effort 只能是字母和数字`;
    // 不同运行时可能多支持一个 effort 等级（如 Codex 的 ultra），不在本地就拒绝。
    if (entry.effort && !catalog.efforts.includes(entry.effort) && !/^[a-z][a-z0-9-]*$/.test(entry.effort)) {
      return `effort「${entry.effort}」格式不对`;
    }
    // 逗号会把一个条目拆成两个，换行会破坏整张表；其余字符交给运行时自己判断。
    if (entry.model.includes(",")) return `模型 ID「${entry.model}」不能包含逗号`;
    if (/[\u0000-\u001f]/.test(entry.model)) return `模型 ID「${entry.model}」包含控制字符`;
  }
  return null;
}

export function validateSettings(updates, catalog) {
  const effort = updates["default effort"];
  if (effort != null && effort !== "" && effort !== "session" && !catalog.efforts.includes(effort)) {
    return `default effort 只能是 session 或 ${catalog.efforts.join("/")}`;
  }
  const hook = updates["session hook"];
  if (hook != null && hook !== "" && hook !== "on" && hook !== "off") {
    return "session hook 只能是 on 或 off";
  }
  for (const [key, value] of Object.entries(updates)) {
    if (typeof value === "string" && /[\r\n]/.test(value)) return `${key} 不能包含换行`;
  }
  return null;
}

export function validateExtras(extras) {
  for (const [key, value] of Object.entries(extras || {})) {
    if (value == null) continue;
    if (typeof value !== "string") return `${key} 的值必须是字符串`;
    if (/[\r\n]/.test(value)) return `${key} 不能包含换行`;
  }
  return null;
}

async function realTarget(file) {
  try {
    return await fs.realpath(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await fs.mkdir(path.dirname(file), { recursive: true });
    return path.join(await fs.realpath(path.dirname(file)), path.basename(file));
  }
}

async function pruneBackups(file) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.bak-`;
  try {
    const names = (await fs.readdir(dir)).filter((name) => name.startsWith(prefix)).sort().reverse();
    await Promise.all(names.slice(20).map((name) => fs.rm(path.join(dir, name), { force: true })));
  } catch {
    // 清理失败不影响本次保存
  }
}

export async function readSheet(file) {
  const buffer = await fs.readFile(file);
  const meta = decodeSheet(buffer);
  const stat = await fs.stat(file);
  return { ...meta, mode: stat.mode & 0o777, mtime: stat.mtime.toISOString() };
}

export async function writeSheet(file, text, meta) {
  const target = await realTarget(file);
  let backup = null;
  try {
    const old = await fs.readFile(target);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
    backup = `${target}.bak-${stamp}`;
    await fs.writeFile(backup, old, { mode: meta.mode ?? 0o600 });
    await pruneBackups(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
  );
  await fs.writeFile(tmp, encodeSheet(text, meta), { mode: meta.mode ?? 0o600 });
  await fs.rename(tmp, target);
  return { file: target, backup };
}

export async function checkWiring(def, sheetPath) {
  if (def.wiring === "include") {
    const file = path.join(def.dir(), def.includeFile);
    try {
      const text = await fs.readFile(file, "utf8");
      const wired = text.includes("pstack-models.md");
      return {
        status: wired ? "wired" : "unwired",
        file,
        hint: wired ? "" : `在 ${file} 中加入 ${def.includeLine ? def.includeLine(sheetPath) : "这张表的路径"}`
      };
    } catch {
      return { status: "unwired", file, hint: `${file} 不存在，模型行不会被加载` };
    }
  }
  if (def.wiring === "agents") {
    const file = path.join(def.dir(), "AGENTS.md");
    try {
      const text = await fs.readFile(file, "utf8");
      const wired = /^[ \t]*(feature, refactoring|bug-fix|judgment and prose|strongest judgment)[ \t]*:/m.test(text)
        || text.includes("pstack-models");
      return {
        status: wired ? "wired" : "unwired",
        file,
        hint: wired ? "" : "把角色行写进 AGENTS.md，Codex 才会在会话里看到它们"
      };
    } catch {
      return { status: "unwired", file, hint: `${file} 不存在，模型行还没有进入 Codex 上下文` };
    }
  }
  return { status: "native", file: "", hint: "" };
}

async function walkProjects(root, depth, found, seen) {
  if (depth > 4 || found.length >= 80) return;
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  const sheet = path.join(root, ".claude", "pstack-models.md");
  if (await isFile(sheet)) {
    const real = await fs.realpath(sheet).catch(() => sheet);
    if (!seen.has(real)) {
      seen.add(real);
      const stat = await fs.stat(sheet).catch(() => null);
      found.push({ repo: root, sheet, mtime: stat?.mtime?.toISOString() || "" });
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    await walkProjects(path.join(root, entry.name), depth + 1, found, seen);
  }
}

export async function scanProjectSheets() {
  const found = [];
  const seen = new Set();
  for (const root of projectRoots()) {
    if (existsSync(root)) await walkProjects(root, 0, found, seen);
  }
  return found.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime))).slice(0, 80);
}

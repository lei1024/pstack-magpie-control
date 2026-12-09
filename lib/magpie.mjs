import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const AGENT_TTL = 30_000;
const FAIL_TTL = 5_000;
const MODELS_TTL = 60_000;
const LEVELS = "none|minimal|low|medium|high|xhigh|max|ultra";
const LEVEL_RE = new RegExp(`(?:^|\\s{2,})((?:${LEVELS})(?:/(?:${LEVELS}))*)$`);

const agentCache = new Map();
const modelsCache = new Map();

export function magpieBin() {
  const env = process.env.MAGPIE_EXE;
  if (env && existsSync(env)) return env;
  if (process.platform === "darwin") {
    const app = "/Applications/magpie.app/Contents/MacOS/magpie";
    if (existsSync(app)) return app;
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const exe = path.join(process.env.LOCALAPPDATA, "Programs", "magpie", "magpie.exe");
    if (existsSync(exe)) return exe;
  }
  return "magpie";
}

function run(args, timeout = 8_000) {
  return new Promise((resolve, reject) => {
    execFile(magpieBin(), args, {
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: "1", CLICOLOR: "0" }
    }, (error, stdout, stderr) => {
      if (error) {
        error.message = (stderr || stdout || error.message).trim();
        reject(error);
        return;
      }
      resolve(String(stdout || "").trim());
    });
  });
}

// CLI 偶尔把插件宿主日志混在输出里，解析前先剔掉。
function clean(text) {
  return String(text || "")
    .split("\n")
    .filter((line) => !/^\d{4}\/\d\d\/\d\d /.test(line) && !line.includes("plugin: "))
    .join("\n")
    .trim();
}

function lastLine(text) {
  return clean(text).split("\n").filter(Boolean).pop() || "";
}

function parseModel(text) {
  return lastLine(text).match(/\bmodel\s+(.+)$/)?.[1]?.trim() || "";
}

function parseField(text, field) {
  const pattern = new RegExp(`\\b${field}\\s+(.+)$`);
  return lastLine(text).match(pattern)?.[1]?.trim() || "";
}

function baseModel(model) {
  return String(model || "").replace(/\[[^\]]*\]$/, "");
}

function parseModels(text) {
  const groups = [];
  const all = [];
  let current = { name: "可选模型", models: [] };
  groups.push(current);
  for (const raw of clean(text).split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+$/, "");
    if (!line.trim()) continue;
    const match = line.match(/^\s+(\S+)\s{2,}(.+)$/);
    if (match && match[1].includes("/")) {
      const id = match[1];
      const rest = match[2].trim();
      const levels = rest.match(LEVEL_RE);
      const label = (levels ? rest.slice(0, levels.index) : rest).trim();
      const entry = { id, label, levels: levels ? levels[1].split("/") : [] };
      current.models.push(entry);
      all.push(entry);
      continue;
    }
    const header = line.trim();
    if (header) {
      current = { name: header, models: [] };
      groups.push(current);
    }
  }
  return { models: all, groups: groups.filter((group) => group.models.length) };
}

async function readModels(agentId, fresh = false) {
  const cached = modelsCache.get(agentId);
  if (!fresh && cached && Date.now() - cached.at < MODELS_TTL) return cached.value;
  const value = parseModels(await run(["models", agentId], 10_000));
  modelsCache.set(agentId, { at: Date.now(), value });
  return value;
}

export async function readMagpieAgent(agentId, effortField = "effort", { withModels = true } = {}) {
  const cached = agentCache.get(agentId);
  if (cached) {
    const freshEnough = Date.now() - cached.at < (cached.value.available ? AGENT_TTL : FAIL_TTL);
    if (freshEnough && (!withModels || cached.value.models.length || !cached.value.available)) {
      return cached.value;
    }
    // 先拿主模型、再补模型列表：补列表时不必重跑字段命令。
    if (freshEnough && cached.value.available && withModels && !cached.value.models.length) {
      try {
        const list = await readModels(agentId);
        const value = { ...cached.value, models: list.models, groups: list.groups };
        agentCache.set(agentId, { at: Date.now(), value });
        return value;
      } catch {
        return cached.value;
      }
    }
  }
  try {
    const [modelOut, fieldOut, list] = await Promise.all([
      run([agentId, "model"], 5_000),
      run([agentId, effortField], 5_000).catch(() => run([agentId, effortField === "effort" ? "thinking" : "effort"], 5_000)),
      withModels ? readModels(agentId) : Promise.resolve({ models: [], groups: [] })
    ]);
    const model = parseModel(modelOut);
    let effort = parseField(fieldOut, effortField);
    if (!effort) effort = parseField(fieldOut, effortField === "effort" ? "thinking" : "effort");
    const value = {
      available: Boolean(model),
      agentId,
      model,
      modelBase: baseModel(model),
      effort,
      effortField,
      models: list.models,
      groups: list.groups,
      error: ""
    };
    agentCache.set(agentId, { at: Date.now(), value });
    return value;
  } catch (error) {
    const value = {
      available: false,
      agentId,
      model: "",
      modelBase: "",
      effort: "",
      effortField,
      models: [],
      groups: [],
      error: error.message || "magpie CLI 调用失败"
    };
    agentCache.set(agentId, { at: Date.now(), value });
    return value;
  }
}

export function invalidateMagpie(agentId) {
  if (agentId) {
    agentCache.delete(agentId);
    modelsCache.delete(agentId);
    return;
  }
  agentCache.clear();
  modelsCache.clear();
}

// Claude Code 把家族模型写在 settings.json 的环境变量里；这里只读取模型相关的值。
export async function readClaudeFamilies(configDir) {
  try {
    const raw = (await fs.readFile(path.join(configDir, "settings.json"), "utf8")).replace(/^﻿/, "");
    const data = JSON.parse(raw);
    const env = data.env || {};
    const pick = (key) => (typeof env[key] === "string" ? env[key] : "");
    return {
      main: typeof data.model === "string" ? data.model : "",
      opus: pick("ANTHROPIC_DEFAULT_OPUS_MODEL"),
      sonnet: pick("ANTHROPIC_DEFAULT_SONNET_MODEL"),
      haiku: pick("ANTHROPIC_DEFAULT_HAIKU_MODEL"),
      fable: pick("ANTHROPIC_DEFAULT_FABLE_MODEL")
    };
  } catch {
    return null;
  }
}

export async function setMagpieFamily(agentId, family, model) {
  if (!["opus", "sonnet", "haiku", "fable"].includes(family)) throw new Error("未知的 Claude 家族");
  if (model !== "default") {
    const list = await readModels(agentId, true);
    if (!list.models.some((entry) => entry.id === model)) {
      throw new Error(`「${model}」不在 magpie 给这个 agent 的模型列表里`);
    }
  }
  const output = await run([agentId, family, model], 30_000);
  invalidateMagpie(agentId);
  return clean(output);
}

// 只接受 magpie 自己列出的模型；这会挡住把 Claude 家族名（opus 等）误设为主模型。
export async function setMagpieAgent(agentId, { model, effort, effortField = "effort" }) {
  if (!model && !effort) throw new Error("没有要修改的模型或 effort");
  const list = await readModels(agentId, true);
  const current = (await readMagpieAgent(agentId, effortField)).modelBase;
  let picked = null;
  if (model) {
    picked = list.models.find((entry) => entry.id === model);
    if (!picked) throw new Error(`「${model}」不在 magpie 给这个 agent 的模型列表里`);
  } else {
    picked = list.models.find((entry) => entry.id === current);
  }

  if (effort && effort !== "default") {
    const levels = picked?.levels?.length ? picked.levels : [];
    if (levels.length && !levels.includes(effort)) {
      throw new Error(`这模型不支持 effort「${effort}」；可用：${levels.join("/")}`);
    }
  }

  const messages = [];
  if (model) messages.push(await run([agentId, model], 30_000));
  if (effort) messages.push(await run([agentId, effortField, effort], 30_000));
  invalidateMagpie(agentId);
  return messages.map(clean).filter(Boolean).join("\n");
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 兜底角色表：找不到已安装的 pstack models.json 时，用它保证页面仍可工作。
const FALLBACK = {
  tiers: { default: "opus", strongest: "fable", worker: "sonnet", panel: ["opus", "fable", "sonnet", "haiku"] },
  efforts: ["low", "medium", "high", "xhigh", "max"],
  defaultEffort: "session",
  available: ["opus", "fable", "sonnet", "haiku"],
  roles: [
    { role: "feature, refactoring", models: "worker", skill: "poteto-mode" },
    { role: "bug-fix", models: "default", skill: "poteto-mode" },
    { role: "perf-issue", models: "default", skill: "poteto-mode" },
    { role: "hillclimb", models: "default", skill: "poteto-mode" },
    { role: "judgment and prose", models: "default", skill: "poteto-mode" },
    { role: "strongest judgment", models: "strongest", skill: "poteto-mode" },
    { role: "arena runners", models: "panel", skill: "arena" },
    { role: "arena cross-judge pool", models: "panel", skill: "arena" },
    { role: "swarm workers", models: "default", skill: "swarm" },
    { role: "interrogate reviewers", models: "panel", skill: "interrogate" },
    { role: "thermos reviewers", models: "default", skill: "thermos" },
    { role: "no-comments reviewer", models: "default", skill: "no-comments" }
  ]
};

const PANEL_ROLES = new Set(["arena runners", "arena cross-judge pool", "interrogate reviewers"]);

// pstack 历史版本里的角色；Codex 的 AGENTS.md 里残留这些行时，同步会顺手清掉。
export const RETIRED_ROLES = [
  "how explorer",
  "how explainer",
  "how critics",
  "why investigators",
  "why synthesizer",
  "reflect tooling",
  "reflect judgment",
  "reflect judgment, divergent, synthesizer",
  "architect runners"
];

// 新表沿用 setup-pstack 的说明，避免用户面对一张没有上下文的空文件。
const HEADER = `# pstack model configuration

Per-role model overrides for pstack skills. Each pstack SKILL.md names its defaults in a Models section; the values here override those defaults. Delete a line to fall back to the skill default. A value of \`inherit-parent\` or \`auto\` runs that role on the parent session's model; an alias entry in a panel list still counts toward that panel's fan-out. A model may carry a reasoning effort, as in \`opus @xhigh\` (levels: low, medium, high, xhigh, max). \`default effort\` sets the level for a value without one; \`session\` uses the parent session's effort. \`session hook: off\` stops the runtime's pstack routing hook; any other value, or no line, leaves it on.`;

function versionKey(value) {
  return value.split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
}

function newerVersion(a, b) {
  const left = versionKey(a);
  const right = versionKey(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

function candidates(home) {
  const files = [];
  const cacheRoot = path.join(home, ".claude", "plugins", "cache", "pstack-claude", "pstack");
  try {
    for (const version of fs.readdirSync(cacheRoot)) {
      files.push({ file: path.join(cacheRoot, version, "models.json"), version });
    }
  } catch {
    // 没有插件缓存时继续找下面的路径
  }
  files.push({
    file: path.join(home, ".local", "share", "open-pstack", "pstack", "plugins", "pstack", "models.json"),
    version: "0.0.0"
  });
  return files;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// 目录里可能有多个 pstack 版本；取语义版本最大的那份，让新增角色跟得上上游。
function pickSource(home) {
  let best = null;
  for (const candidate of candidates(home)) {
    const raw = readJson(candidate.file);
    if (!raw || !Array.isArray(raw.roles) || raw.roles.length === 0) continue;
    if (!best || newerVersion(candidate.version, best.version)) best = { ...candidate, raw };
  }
  return best;
}

export function loadCatalog() {
  const home = os.homedir();
  const picked = pickSource(home);
  const raw = picked?.raw || FALLBACK;
  const tiers = raw.tiers || FALLBACK.tiers;
  const roles = raw.roles
    .map((entry) => (typeof entry === "string" ? { role: entry } : entry))
    .filter((entry) => typeof entry.role === "string" && entry.role.trim());

  const defaults = new Map();
  const skills = {};
  for (const entry of roles) {
    const role = entry.role.trim();
    const tier = entry.models;
    let value;
    if (tier === "panel" || PANEL_ROLES.has(role)) {
      value = [...(tiers.panel || FALLBACK.tiers.panel)];
    } else if (typeof tier === "string" && Object.prototype.hasOwnProperty.call(tiers, tier)) {
      value = [String(tiers[tier])];
    } else if (typeof tier === "string") {
      value = [tier];
    } else {
      value = [];
    }
    defaults.set(role, value);
    if (entry.skill) skills[role] = entry.skill;
  }

  return {
    source: picked?.file || "内置默认",
    version: picked?.version || "内置",
    roles: roles.map((entry) => entry.role.trim()),
    panelRoles: [...PANEL_ROLES],
    skills,
    defaults,
    efforts: raw.efforts || FALLBACK.efforts,
    defaultEffort: raw.defaultEffort || FALLBACK.defaultEffort,
    available: raw.available || FALLBACK.available,
    header: HEADER
  };
}

export function newSheetText(catalog) {
  const rows = catalog.roles.map((role) => {
    const values = catalog.defaults.get(role) || [];
    return `${role}: ${values.join(", ")}`;
  });
  return [
    catalog.header,
    "",
    ...rows,
    "",
    "default effort: session",
    "session hook: on",
    ""
  ].join("\n");
}

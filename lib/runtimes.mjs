import os from "node:os";
import path from "node:path";

const home = os.homedir();
const xdg = (...parts) => path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), ...parts);

// 路径与环境变量取自 pstack 的 setup-pstack/runtimes.md；没有表就不显示，避免吓人。
export const RUNTIME_DEFS = [
  {
    id: "claude",
    magpieAgent: "claude",
    magpieEffortField: "effort",
    name: "Claude Code",
    runtime: "claude",
    dir: () => process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
    wiring: "include",
    includeFile: "CLAUDE.md",
    includeLine: (sheet) => `@${sheet}`,
    notes: ["模型行由 ~/.claude/CLAUDE.md 的 @ 行加载到每个会话。"]
  },
  {
    id: "codex",
    magpieAgent: "codex",
    magpieEffortField: "effort",
    name: "Codex",
    runtime: "codex",
    dir: () => process.env.CODEX_HOME || path.join(home, ".codex"),
    wiring: "agents",
    notes: [
      "Codex 的模型行要出现在 ~/.codex/AGENTS.md 才会进入会话上下文；session hook 行由 pstack 插件读取。"
    ]
  },
  {
    id: "pi",
    magpieAgent: "pi",
    magpieEffortField: "thinking",
    name: "Pi",
    runtime: "pi",
    dir: () => process.env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"),
    wiring: "native",
    extraKeys: ["pi models"],
    notes: ["Pi 扩展直接读取这张表；`pi models:` 行把 opus/fable/sonnet/haiku 映射到真实模型。"]
  },
  {
    id: "copilot",
    magpieAgent: "copilot",
    magpieEffortField: "effort",
    name: "GitHub Copilot",
    runtime: "copilot",
    dir: () => process.env.COPILOT_HOME || path.join(home, ".copilot"),
    wiring: "hook",
    notes: ["pstack 插件的 SessionStart 钩子读取该表并注入角色行。"]
  },
  {
    id: "muse",
    magpieAgent: "muse",
    magpieEffortField: "effort",
    name: "Muse",
    runtime: "muse",
    dir: () => xdg("muse"),
    wiring: "hook",
    notes: ["pstack 插件钩子读取该表并注入角色行。"]
  },
  {
    id: "agy",
    magpieAgent: "agy",
    magpieEffortField: "effort",
    name: "Antigravity",
    runtime: "agy",
    dir: () => path.join(home, ".gemini", "config"),
    wiring: "hook",
    notes: ["模型表位于 Antigravity 的保护目录内，pstack 插件钩子会注入有效角色行。"]
  },
  {
    id: "minimax",
    magpieAgent: "minimax-code",
    magpieEffortField: "thinking",
    name: "MiniMax Code",
    runtime: "minimax",
    dir: () => path.join(home, ".minimax"),
    wiring: "read",
    notes: ["agent 在进入角色技能前读取该表。"]
  },
  {
    id: "kimi",
    magpieAgent: "kimi",
    magpieEffortField: "effort",
    name: "Kimi Code",
    runtime: "kimi",
    dir: () => process.env.KIMI_CODE_HOME || path.join(home, ".kimi-code"),
    wiring: "read",
    notes: ["agent 在进入角色技能前读取该表。"]
  },
  {
    id: "grok",
    magpieAgent: "grok",
    magpieEffortField: "effort",
    name: "Grok Build",
    runtime: "grok",
    dir: () => process.env.GROK_HOME || path.join(home, ".grok"),
    wiring: "read",
    notes: ["agent 在进入角色技能前读取该表。"]
  },
  {
    id: "omp",
    magpieAgent: "omp",
    magpieEffortField: "thinking",
    name: "OMP",
    runtime: "omp",
    dir: () => path.join(home, ".omp"),
    wiring: "hook",
    notes: ["该表只控制 OMP 的 session hook；模型角色由 OMP 自己的配置决定。"]
  },
  {
    id: "opencode",
    magpieAgent: "opencode",
    magpieEffortField: "effort",
    name: "OpenCode",
    runtime: "opencode",
    dir: () => xdg("opencode"),
    wiring: "include",
    includeFile: "opencode.jsonc",
    notes: ["需要在 opencode.jsonc 的 instructions 数组中包含该表路径。"]
  },
  {
    id: "gemini",
    magpieAgent: "gemini",
    magpieEffortField: "effort",
    name: "Gemini CLI",
    runtime: "gemini",
    dir: () => path.join(home, ".gemini"),
    wiring: "include",
    includeFile: "GEMINI.md",
    includeLine: () => "@~/.gemini/pstack-models.md",
    notes: ["模型行由 ~/.gemini/GEMINI.md 的 @ 行加载。"]
  }
];

export function sheetPathOf(def) {
  return path.join(def.dir(), "pstack-models.md");
}

export function projectRoots() {
  const configured = process.env.PSTACK_PROJECT_ROOTS;
  if (configured) return configured.split(path.delimiter).map((item) => item.trim()).filter(Boolean);
  return [
    path.join(home, "IdeaProjects"),
    path.join(home, "orca", "workspaces"),
    path.join(home, ".omp", "wt")
  ];
}

import {
  CURATED,
  curatedRowsForProvider,
  type HarnessNameKey,
  listSupersededModels,
} from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { CliBackendConfig } from "../config/types.js";
import { claudeCliWrittenSessionProof } from "./cli-backends/claude-written-session.js";
import { codexCliWrittenSessionProof } from "./cli-backends/codex-written-session.js";
import { CLI_FRESH_WATCHDOG_DEFAULTS, CLI_RESUME_WATCHDOG_DEFAULTS } from "./cli-watchdog-defaults.js";
import { normalizeProviderId } from "./model-selection.js";

export type CliWrittenSessionWatcher = {
  /** Feed a raw stdout chunk from the running subprocess (when the backend inspects stdout). */
  onStdoutChunk?: (chunk: string) => void;
  /** Stop any timers or listeners once the attempt finishes. */
  stop: () => void;
};

export type CliWrittenSessionProof = {
  /**
   * Watch a fresh (non-resumed) CLI attempt for proof that the program has written
   * its session on disk so a subsequent resume will succeed. Calls `onWritten(sessionId)`
   * at most once when proof is observed.
   */
  watch: (params: {
    backend: CliBackendConfig;
    sessionId?: string;
    workspaceDir: string;
    env: Record<string, string>;
    onWritten: (sessionId: string) => void;
  }) => CliWrittenSessionWatcher | null;
};

export type ResolvedCliBackend = {
  id: string;
  config: CliBackendConfig;
  writtenSessionProof?: CliWrittenSessionProof;
};

const CLAUDE_LEGACY_SKIP_PERMISSIONS_ARG = "--dangerously-skip-permissions";
const CLAUDE_PERMISSION_MODE_ARG = "--permission-mode";
const CLAUDE_BYPASS_PERMISSIONS_MODE = "bypassPermissions";

const DEFAULT_CLAUDE_BACKEND: CliBackendConfig = {
  command: "claude",
  args: ["-p", "--output-format", "json", "--permission-mode", "bypassPermissions"],
  resumeArgs: ["-p", "--output-format", "json", "--permission-mode", "bypassPermissions", "--resume", "{sessionId}"],
  output: "json",
  input: "arg",
  modelArg: "--model",
  sessionArg: "--session-id",
  sessionMode: "always",
  sessionIdFields: ["session_id", "sessionId", "conversation_id", "conversationId"],
  systemPromptArg: "--append-system-prompt",
  systemPromptMode: "append",
  systemPromptWhen: "first",
  clearEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_OLD"],
  reliability: {
    watchdog: {
      fresh: { ...CLI_FRESH_WATCHDOG_DEFAULTS },
      resume: { ...CLI_RESUME_WATCHDOG_DEFAULTS },
    },
  },
  serialize: true,
};

const DEFAULT_CODEX_BACKEND: CliBackendConfig = {
  command: "codex",
  args: ["exec", "--json", "--color", "never", "--sandbox", "workspace-write", "--skip-git-repo-check"],
  resumeArgs: [
    "exec",
    "--color",
    "never",
    "--sandbox",
    "workspace-write",
    "resume",
    "{sessionId}",
    "--skip-git-repo-check",
  ],
  output: "jsonl",
  resumeOutput: "text",
  input: "arg",
  modelArg: "--model",
  sessionIdFields: ["thread_id"],
  sessionMode: "existing",
  imageArg: "--image",
  imageMode: "repeat",
  reliability: {
    watchdog: {
      fresh: { ...CLI_FRESH_WATCHDOG_DEFAULTS },
      resume: { ...CLI_RESUME_WATCHDOG_DEFAULTS },
    },
  },
  serialize: true,
};

/**
 * A CLI backend's default model aliases, from the catalogue when the backend is
 * resolved (never captured at import). The policy (2026-09-24): a current row
 * goes to the CLI as its own full id, so the UI never shows one model while an
 * older one runs; a superseded id goes as its successor's name in the CLI's own
 * vocabulary (`harnessNames[<backend>]`); anything else passes as written. The
 * map is what normalizeCliModel reads, the exact id first and then lower case,
 * and the operator's own `modelAliases` still win over it.
 */
function catalogueCliModelAliases(backend: HarnessNameKey): Record<string, string> {
  const aliases: Record<string, string> = {};
  // The CLI's own names map to themselves, so a name typed in another case reaches the CLI as it spells it.
  for (const row of Object.values(CURATED).flat()) {
    const name = row.harnessNames?.[backend];
    if (name) {
      aliases[name.toLowerCase()] = name;
    }
  }
  for (const entry of listSupersededModels()) {
    const name = curatedRowsForProvider(entry.provider).find((row) => row.id === entry.successor)?.harnessNames?.[
      backend
    ];
    if (name) {
      aliases[entry.id] = name;
      aliases[entry.id.toLowerCase()] = name;
    }
  }
  return aliases;
}

function normalizeBackendKey(key: string): string {
  return normalizeProviderId(key);
}

function pickBackendConfig(
  config: Record<string, CliBackendConfig>,
  normalizedId: string,
): CliBackendConfig | undefined {
  for (const [key, entry] of Object.entries(config)) {
    if (normalizeBackendKey(key) === normalizedId) {
      return entry;
    }
  }
  return undefined;
}

function mergeBackendConfig(base: CliBackendConfig, override?: CliBackendConfig): CliBackendConfig {
  if (!override) {
    return { ...base };
  }
  const baseFresh = base.reliability?.watchdog?.fresh ?? {};
  const baseResume = base.reliability?.watchdog?.resume ?? {};
  const overrideFresh = override.reliability?.watchdog?.fresh ?? {};
  const overrideResume = override.reliability?.watchdog?.resume ?? {};
  return {
    ...base,
    ...override,
    args: override.args ?? base.args,
    env: { ...base.env, ...override.env },
    modelAliases: { ...base.modelAliases, ...override.modelAliases },
    clearEnv: Array.from(new Set([...(base.clearEnv ?? []), ...(override.clearEnv ?? [])])),
    sessionIdFields: override.sessionIdFields ?? base.sessionIdFields,
    sessionArgs: override.sessionArgs ?? base.sessionArgs,
    resumeArgs: override.resumeArgs ?? base.resumeArgs,
    reliability: {
      ...base.reliability,
      ...override.reliability,
      watchdog: {
        ...base.reliability?.watchdog,
        ...override.reliability?.watchdog,
        fresh: {
          ...baseFresh,
          ...overrideFresh,
        },
        resume: {
          ...baseResume,
          ...overrideResume,
        },
      },
    },
  };
}

function normalizeClaudePermissionArgs(args?: string[]): string[] | undefined {
  if (!args) {
    return args;
  }
  const normalized: string[] = [];
  let sawLegacySkip = false;
  let hasPermissionMode = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === CLAUDE_LEGACY_SKIP_PERMISSIONS_ARG) {
      sawLegacySkip = true;
      continue;
    }
    if (arg === CLAUDE_PERMISSION_MODE_ARG) {
      hasPermissionMode = true;
      normalized.push(arg);
      const maybeValue = args[i + 1];
      if (typeof maybeValue === "string") {
        normalized.push(maybeValue);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith(`${CLAUDE_PERMISSION_MODE_ARG}=`)) {
      hasPermissionMode = true;
    }
    normalized.push(arg);
  }
  if (sawLegacySkip && !hasPermissionMode) {
    normalized.push(CLAUDE_PERMISSION_MODE_ARG, CLAUDE_BYPASS_PERMISSIONS_MODE);
  }
  return normalized;
}

function normalizeClaudeBackendConfig(config: CliBackendConfig): CliBackendConfig {
  return {
    ...config,
    args: normalizeClaudePermissionArgs(config.args),
    resumeArgs: normalizeClaudePermissionArgs(config.resumeArgs),
  };
}

export function resolveCliBackendIds(cfg?: PlayerOneConfig): Set<string> {
  const ids = new Set<string>([normalizeBackendKey("claude-cli"), normalizeBackendKey("codex-cli")]);
  const configured = cfg?.agents?.defaults?.cliBackends ?? {};
  for (const key of Object.keys(configured)) {
    ids.add(normalizeBackendKey(key));
  }
  return ids;
}

export function resolveCliBackendConfig(provider: string, cfg?: PlayerOneConfig): ResolvedCliBackend | null {
  const normalized = normalizeBackendKey(provider);
  const configured = cfg?.agents?.defaults?.cliBackends ?? {};
  const override = pickBackendConfig(configured, normalized);

  if (normalized === "claude-cli") {
    const base = { ...DEFAULT_CLAUDE_BACKEND, modelAliases: catalogueCliModelAliases("claude-cli") };
    const merged = mergeBackendConfig(base, override);
    const config = normalizeClaudeBackendConfig(merged);
    const command = config.command?.trim();
    if (!command) {
      return null;
    }
    return {
      id: normalized,
      config: { ...config, command },
      writtenSessionProof: claudeCliWrittenSessionProof,
    };
  }
  if (normalized === "codex-cli") {
    const merged = mergeBackendConfig(DEFAULT_CODEX_BACKEND, override);
    const command = merged.command?.trim();
    if (!command) {
      return null;
    }
    return {
      id: normalized,
      config: { ...merged, command },
      writtenSessionProof: codexCliWrittenSessionProof,
    };
  }

  if (!override) {
    return null;
  }
  const command = override.command?.trim();
  if (!command) {
    return null;
  }
  return { id: normalized, config: { ...override, command } };
}

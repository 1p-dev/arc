/**
 * Canon fact: what a coding harness is, as data. One definition per harness (`claude.ts`, `codex.ts`, ...), read
 * through `index.ts`; every other place that needs a fact about a harness reads it from there (the harness agents
 * plan, part 1, and decision 3: one interface in core and one definition per harness, clean enough that a harness can
 * later come from an extension). What a harness does with these facts (its endpoint environment and settings files,
 * readying its own login) is behaviour, in `agents/harnesses/<id>.ts`, reached through `harnessBehaviour(id)`.
 *
 * Data only: no I/O, no imports beyond this directory. A fact marked unverified in a definition's `unverified` list is
 * what Arc believes and has not yet seen the harness do through its ACP adapter; the verification lane confirms it
 * before a harness agent relies on it (decision 23).
 */

/** Every built-in harness, by its routing name, in the order the pages list them. */
export const HARNESS_IDS = ["claude", "codex", "kimi", "opencode", "pi", "gemini"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

/**
 * How a harness signs in when its session does not go through Arc's endpoint: a canonical OAuth account of Arc's
 * projected into its on-disk login (`agents/claude-cli-provision.ts`), its own login in its own home, or an approved
 * Vault binding.
 */
export const HARNESS_LOGIN_KINDS = ["canonical-oauth", "native-login", "vault-binding"] as const;
export type HarnessLoginKind = (typeof HARNESS_LOGIN_KINDS)[number];

/** The surface of Arc's model endpoint a harness speaks to (a `PROTOCOL_PROXY_ENDPOINTS` id), and its wire there. */
export type HarnessEndpointSurface = "anthropic" | "openai";
export type HarnessEndpointWire = "anthropic-messages" | "responses" | "chat-completions";

/**
 * How a harness knows a model Arc's endpoint serves it.
 * - `catalogue-names`: by the catalogue's `harnessNames` entries (`arc` is the key Arc's model control names it by,
 *   `harness` the one the harness lists it by behind the endpoint).
 * - `qualified`: by the qualified `provider/model` id the OpenAI surface takes, after its settings provider's id and a
 *   slash when `prefixed` (OpenCode's `arc/openai/gpt-6`).
 * - `served-id`: by the bare id the endpoint lists.
 */
export type HarnessEndpointModelNaming =
  | { kind: "catalogue-names"; arc: string; harness: string }
  | { kind: "qualified"; prefixed: boolean }
  | { kind: "served-id" };

/**
 * How Arc's model control names a model to the harness (`harnessModelIdFor`): the catalogue's `harnessNames` entry
 * for it, the bare id with any `[effort]` suffix taken off, or the bare id.
 */
export type HarnessModelControlNaming = "catalogue-name" | "bare-without-effort" | "bare";

/** The environment variables that name the harness's own model slots, filled from what the endpoint serves. */
export type HarnessModelSlots = {
  /** The session's model. */
  main: string;
  /** Each alias the harness picks by itself (background work, subagents), and the variable it reads it from. */
  aliases: Readonly<Record<string, string>>;
  /** An older name for the variable of its small fast model, set with the alias named here. */
  smallFast?: { env: string; alias: string };
};

/**
 * How a per-session setting reaches the harness.
 * - `acp-mode`: a session mode (`session/set_mode`).
 * - `acp-meta`: a field of `session/new`'s `_meta` its adapter reads.
 * - `acp`: the ACP field itself (`additionalDirectories`).
 * - `config`: a value of the harness's own config (Codex's `-c key=value` or `config.toml`).
 * - `claude-settings`: Claude Code settings handed to the adapter for the session.
 * - `first-prompt`: no per-session field is known; it goes at the head of the first prompt, as today's brief does.
 */
export type HarnessSettingDelivery =
  | { via: "acp-mode"; mode: string }
  | { via: "acp-meta"; field: string }
  | { via: "acp"; field: string }
  | { via: "config"; key: string; value?: string | boolean }
  | { via: "claude-settings"; path: string; value: string | boolean }
  | { via: "first-prompt" };

/**
 * A harness's reach and access flags (decisions 16, 18 and 20): read-only, `folder` (writes in its home and extra
 * folders, reads anywhere), `computer` (its own sandbox off) and network on. Absent where the harness has no such flag
 * or none is known yet.
 */
export type HarnessReach = {
  readOnly?: HarnessSettingDelivery;
  folder?: HarnessSettingDelivery;
  computer?: HarnessSettingDelivery;
  /** What turns network on inside its `folder` sandbox, where it is off by default. */
  network?: HarnessSettingDelivery;
};

/**
 * What a harness does to the MCP servers it is given that a translation must allow for.
 * - `scrubs-credential-env-names`: a `${VAR}` in a server header whose name looks like a credential is sent blank
 *   (Claude Code's `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` name rule, `docs/technical/subsystems/machines.md`).
 * - `approves-tools-by-name`: an MCP tool runs only when approved by name in its config
 *   (`mcp_servers.<server>.tools.<tool>.approval_mode = "approve"`), Codex's rule under an approval policy of never.
 */
export type HarnessMcpQuirk = "scrubs-credential-env-names" | "approves-tools-by-name";

export type HarnessDefinition = {
  /** Its routing name: the session key's agent segment, its `harness:<id>` scope, its folder in the state dir. */
  id: HarnessId;
  /** Its name as the pages say it. */
  displayName: string;
  /** The UI's bundled mark for it (a path under the UI's public folder); none for a harness the UI has none for. */
  logo?: string;
  /** The platform skill that sets it up (`runtime/assets/skills/<setupSkill>/SKILL.md`). */
  setupSkill: string;
  install: {
    /** The npm package whose binary is `binary` (`npm i -g <npmPackage>`). */
    npmPackage: string;
    binary: string;
    /** Where an image bakes the binary, checked before the runtime's PATH. */
    binaryPaths: readonly string[];
  };
  acp: {
    /** The command that starts its ACP adapter. */
    command: string;
    /** The adapter's npm package and version (an exact pin or a range) when the command runs one through npx. */
    adapter?: { package: string; version: string };
    /** The config option id it takes effort under, where that is not the ACP category `thought_level`. */
    effortOptionId?: string;
    /** The effort Arc sets when nothing else named one. */
    defaultEffort?: string;
    /** The session mode Arc sets on Linux when nothing else named one. */
    linuxDefaultMode?: string;
  };
  login: {
    kind: HarnessLoginKind;
    /** Its own login's folder in the gateway user's home (`~/.claude`). */
    home?: string;
    /** For a canonical-OAuth harness: the folder in the state dir its home is linked to, so the login is durable. */
    stateFolder?: string;
  };
  /**
   * The provider whose accounts its own login draws on (`anthropic`, `openai-codex`). None for a harness with no
   * provider of its own (OpenCode, Pi), which runs on whatever accounts it is given.
   */
  provider?: string;
  /** How its sessions go through Arc's endpoint; absent for one whose wire the endpoint does not serve (Gemini CLI). */
  endpoint?: {
    surface: HarnessEndpointSurface;
    wire: HarnessEndpointWire;
    /** The id Arc's provider has in the harness's own settings, for a harness that reads its provider from them. */
    settingsProvider?: string;
    /**
     * The variables it reads the endpoint's address and key from, for a harness that reads them from its environment.
     * One that reads them from its settings reads the key from `HARNESS_ENDPOINT_KEY_ENV`, which they name.
     */
    env?: { baseUrl: string; token: string };
    models: HarnessEndpointModelNaming;
    /** The model slots it reads from its environment. */
    slots?: HarnessModelSlots;
  };
  models: { control: HarnessModelControlNaming };
  /** Where it keeps its settings: the variable that moves them and the default folder, or the variable that carries them inline. */
  settings: { homeEnv?: string; contentEnv?: string; defaultHome?: string };
  /** How the hand-over reaches it at every session start (decision 6). */
  systemPrompt: HarnessSettingDelivery;
  /** How it is given folders beyond its working folder (its home, decision 6). */
  extraFolders?: HarnessSettingDelivery;
  reach: HarnessReach;
  mcp: {
    /** Whether Arc's own MCP is connected to its sessions today. */
    arcMcp: boolean;
    quirks: readonly HarnessMcpQuirk[];
  };
  /** Where it reads Agent Skills, for the person's own harness: the user's folder and a project's. */
  skills?: { user: string; project: string };
  /** Compatibility flags added to its environment at every start. No credential is ever one. */
  spawnEnv?: Readonly<Record<string, string>>;
  /**
   * Fields believed but not yet seen through its ACP adapter, or absent because its way is not yet known (decision 23).
   */
  unverified: readonly (keyof HarnessDefinition | `reach.${keyof HarnessReach}`)[];
};

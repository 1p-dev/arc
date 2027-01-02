import type { MachineSignInProvider } from "../machine-sign-in.js";

/**
 * Canon fact: what a coding harness is, as data. One definition per harness (`claude.ts`, `codex.ts`, ...), read
 * through `index.ts`; every other place that needs a fact about a harness reads it from there (the harness agents
 * plan, part 1, and decision 3: one interface in core and one definition per harness, clean enough that a harness can
 * later come from an extension). What a harness does with these facts (its endpoint environment and settings files)
 * is behaviour, in `agents/harnesses/<id>.ts`, reached through `harnessBehaviour(id)`.
 *
 * Data only: no I/O, no imports beyond this directory. A fact marked unverified in a definition's `unverified` list is
 * what Arc believes and has not yet seen the harness do through its ACP adapter; the verification lane confirms it
 * before a harness agent relies on it (decision 23).
 */

/** Every built-in harness, by its routing name, in the order the pages list them. */
export const HARNESS_IDS = ["claude", "codex", "kimi", "opencode", "copilot", "antigravity"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

/**
 * The two technical transport modes for coding harnesses (D-1203; plan 03-pools-and-harnesses.md §3).
 * Gated strictly on technical wire capability, never vendor commercial policy:
 * - `endpoint-routed`: accepts a custom API endpoint + key from Arc and consumes an Account Pool by reference.
 * - `machine-signed-in`: cannot point at a custom endpoint today; runs via paired Sidekick machines' own sign-in.
 */
export const HARNESS_TRANSPORT_MODES = ["endpoint-routed", "machine-signed-in"] as const;
export type HarnessTransportMode = (typeof HARNESS_TRANSPORT_MODES)[number];

/**
 * How a harness's CLI signs in on its own: a canonical OAuth account of Arc's projected into its on-disk login
 * (`agents/claude-cli-provision.ts`), its own login in its own home, or `none`: it has no sign-in of its family. No
 * harness session uses the first three: those harnesses run only through Arc's endpoint, on an account of their own
 * list (Frank, 22 Nov 2026: "we can get rid of harnesses using their own keys method"). They stay a fact for the CLI's
 * own use (the toolbox, the plugin SDK).
 *
 * `own-sign-in-on-machine` is the one waiver of that rule (Frank, 26 Nov 2026, Antigravity CLI only): the harness runs
 * on the person's own sign-in, made by hand on one paired computer and kept in the CLI's default home there. Arc never
 * copies it, never holds it in the Vault and never calls its maker; a session of it runs only on that computer, never
 * through Arc's endpoint, and is refused anywhere else (`acp/control-plane/harness-endpoint.ts`). Such a harness has no
 * `endpoint` and no `settings.homeEnv`, since moving its home would lose the sign-in.
 */
export const HARNESS_LOGIN_KINDS = ["canonical-oauth", "native-login", "none", "own-sign-in-on-machine"] as const;
export type HarnessLoginKind = (typeof HARNESS_LOGIN_KINDS)[number];

/**
 * The surface of Arc's model endpoint a harness speaks to (a `PROTOCOL_PROXY_ENDPOINTS` id), and its wire there.
 */
export type HarnessEndpointSurface = "anthropic" | "openai";
export type HarnessEndpointWire = "anthropic-messages" | "responses" | "chat-completions";

/**
 * Where a harness's request to Arc's endpoint names its own conversation, so the endpoint holds the session's key plus
 * that id to one account (account placement part 5, `gateway/harness-pool/conversation.ts`). Each is tried in turn and
 * the first that yields an id wins:
 * - `body`: a body field, by its path, that holds the id as a string (Kimi Code's `prompt_cache_key`);
 * - `body-json`: a body field, by its path, that holds a JSON object as a string, and the key in it (Claude Code's
 *   `metadata.user_id`, `{"device_id", "account_uuid", "session_id"}`);
 * - `header`: a request header (OpenCode's `x-session-id`).
 */
export type HarnessSessionIdSource =
  | { from: "body"; field: readonly string[] }
  | { from: "body-json"; field: readonly string[]; key: string }
  | { from: "header"; name: string };

/**
 * How a harness knows a model Arc's endpoint serves it.
 * - `catalogue-names`: by the catalogue's `harnessNames` entry under `key` (Arc names it as `models.control` says).
 * - `qualified`: by the qualified `provider/model` id the OpenAI surface takes, after its settings provider's id and a
 *   slash when `prefixed` (OpenCode's `arc/openai/gpt-6`).
 * - `served-id`: by the bare id the endpoint lists.
 */
export type HarnessEndpointModelNaming =
  | { kind: "catalogue-names"; key: string }
  | { kind: "qualified"; prefixed: boolean }
  | { kind: "served-id" };

/**
 * How Arc's model control names a model to the harness (`harnessModelIdFor`): the catalogue's `harnessNames` entry
 * under `key`, the bare id with any `[effort]` suffix taken off, or the bare id.
 */
export type HarnessModelControlNaming =
  | { kind: "catalogue-name"; key: string }
  | { kind: "bare-without-effort" }
  | { kind: "bare" };

/** The environment variables that name the harness's own model slots, filled from what the endpoint serves. */
export type HarnessModelSlots = {
  /** The session's model. */
  main: string;
  /**
   * The name the harness reports, and takes, for whatever model `main` names: its own "default" behind a gateway. Read
   * back as the session's model, never as a model of that name in Arc's vocabulary (`harnessEndpointArcModelName`).
   */
  mainAlias?: string;
  /** Each alias the harness picks by itself (background work, subagents), and the variable it reads it from. */
  aliases: Readonly<Record<string, string>>;
  /**
   * Aliases whose variable is left unset when no served row carries the name, rather than set to the session's model:
   * the harness's own model for the name is then what it asks for, as before Arc set the variable, and the endpoint
   * serves it where the session's provider has it, else the session's model.
   */
  unsetWhenUnnamed?: readonly string[];
  /** An older name for the variable of its small fast model, set with the alias named here. */
  smallFast?: { env: string; alias: string };
};

/**
 * How a setting reaches the harness.
 * - `acp-mode`: a session mode (`session/set_mode`).
 * - `acp-meta`: a field of `session/new`'s `_meta` its adapter reads (a dotted path), with the value to set there.
 * - `acp`: a field of `session/new` itself (`additionalDirectories`, `systemPrompt`).
 * - `config`: a value of the harness's own config, which reaches its adapter process through `settings.configEnv`, so
 *   every session of that process shares it.
 * - `claude-settings`: Claude Code settings handed to the adapter for the session (a dotted path).
 * - `first-prompt`: no field is known; it goes at the head of the first prompt, as today's brief does.
 */
export type HarnessSettingDelivery =
  | { via: "acp-mode"; mode: string }
  | { via: "acp-meta"; field: string; value?: string | boolean | readonly string[] }
  | { via: "acp"; field: string }
  | { via: "config"; key: string; value?: string | boolean }
  | { via: "claude-settings"; path: string; value: string | boolean }
  | { via: "first-prompt" };

/**
 * A harness's reach and access flags (decisions 16, 18 and 20): read-only, `folder` (writes in its home and extra
 * folders, reads anywhere), `computer` (its own sandbox off) and network on. Absent where the harness has no such flag
 * or none is known yet. A mode that only asks before a write is not read-only: under approve-all the write goes ahead
 * (Claude Code's `plan`, Codex's `read-only`), so a read-only session without a flag here needs its client to refuse
 * the `edit`, `execute` and `switch_mode` permission requests itself.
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
 * - `refuses-session-stdio-servers`: its adapter refuses the stdio servers `session/new` names and takes only HTTP and
 *   SSE ones there (Copilot CLI 1.0.114: "Rejecting non-http/sse MCP server … from client"); a stdio server reaches it
 *   only at launch (`mcp.launchFlag`), where no secret may go, so an agent's own local server is left out with a notice.
 */
export type HarnessMcpQuirk =
  | "scrubs-credential-env-names"
  | "approves-tools-by-name"
  | "refuses-session-stdio-servers";

/**
 * How Arc's own MCP reaches a session of the harness (decision 12). Every harness has it, on this installation and on a
 * paired computer alike (Frank, 21 Nov 2026: "they should ALL be working the same way or they're not working"). Each
 * route hands the gateway MCP messages, which it answers in its own process as the session's `eh_` credential
 * (`mcp-server/harness-session/in-process.ts`), so the credential never leaves the gateway. Read by Arc's ACP client in
 * one place (`acp/harness-client/arc-mcp.ts`).
 * - `over-acp`: inside the ACP connection itself (`{ type: "acp" }`), for a harness whose adapter serves it.
 * - `stdio-bridge`: Arc's bridge, a stdio server the harness starts (`acp/harness-client/arc-mcp-bridge-script.ts`),
 *   which exchanges the session's MCP lines over a Unix socket named by `HARNESS_ARC_MCP_RELAY_ENV`: the gateway's own
 *   on this installation, Sidekick's on a paired computer, which carries the lines over its stream (`arc-mcp-relay.ts`).
 *   Its process is the session's own, so the relay is the session's. The bridge goes in the session's `session/new`.
 */
export type HarnessArcMcpRoute = "over-acp" | "stdio-bridge";

/**
 * How a harness takes a reasoning effort, for its chats' picker (`agents/harness-chat-model/chat-models.ts`) and Arc's
 * ACP client, which sends it (`acp/harness-client/runtime.ts`).
 * - `acp-option`: a session config option in ACP's `thought_level` category (`session/set_config_option`), found by
 *   that category once the session lists its options, and by `id` before then. `levels` is every value it takes,
 *   lowest first, in the harness's own words. A chat offers the levels its model takes: the catalogue's levels for the
 *   model that are among these, and only where `throughEndpoint` (a session through Arc's endpoint lists no such option
 *   where Arc's settings for the harness name no model as reasoning). `default` is the level Arc sets when nothing else names one.
 * - `none`: it takes none, or none is known, and its chats offer no effort.
 */
/** ACP's config option category for reasoning effort, the key Arc names a session's effort by (`backendExtras`). */
export const HARNESS_EFFORT_CATEGORY = "thought_level";

export type HarnessEffort =
  | { via: "acp-option"; id: string; levels: readonly string[]; throughEndpoint: boolean; default?: string }
  | { via: "none" };

/**
 * How a harness's ACP adapter holds sessions (lane F, 21 Nov 2026).
 * - `shared`: one adapter process serves many sessions, each with its own key, environment and instructions
 *   (Claude Code; each session still runs its own Claude Code process under it).
 * - `per-session`: its key, environment and instructions are the process's, so a session that must not share them
 *   needs an adapter process of its own (Codex, OpenCode, Kimi Code).
 */
export type HarnessProcess = "shared" | "per-session";

/**
 * How a harness steers a follow-up message into a running turn without cancelling it (`acp/harness-client/steering.ts`).
 * - Absent (default): the pre-standard `_session/steering` extension request, used when the adapter's `initialize`
 *   answer advertises `_meta.steering.supported: true` (Claude Code, Codex).
 * - `session-prompt`: a second `session/prompt` request on the same session while the first is in flight. The server
 *   settles the first prompt early (`stopReason: "end_turn"`, no `usage`), finishes its in-flight step, reads the
 *   second prompt inside the same turn, and settles the second prompt with the combined `usage`. Refused with `-32603`
 *   while the running prompt waits for a permission or question answer.
 */
export type HarnessSteeringMode = { via: "session-prompt"; seen: string };

/** What a harness's notice is, by the typed entry Arc writes for it (`sessions/system-entry.ts`): a usage limit (the
 * account's allowance for a period, reached or close) or a rate limit (too many requests just now).
 */
export type HarnessNoticeKind = "usage-limit" | "rate-limit";

/**
 * Capabilities a coding harness declares for Arc's central orchestration systems, such as the memory nudges
 * (`acp/harness-nudge/`, T-f557a90b9645). Data-only declarations; optional everywhere.
 */
export type HarnessCapabilities = {
  /** Whether/how the harness reports live context fill (e.g. ACP `usage_update { used, size }`). */
  contextFill?: {
    reports: boolean;
    source?: string;
  };
  /**
   * Whether the harness can compact its own context on demand, or exposes compaction lifecycle hooks; and, for the
   * memory nudges (`acp/harness-nudge/`), how Arc sees that it compacted and where it compacts:
   *
   * - `call`: the title of the tool call it reports a compaction as (Claude Code's and Codex's adapters report one,
   *   titled "Compact conversation", kind `think`, when the client declares no ACP compaction capability, as Arc
   *   does not). Absent: a fall of `used` to under half of its last value is read as one.
   * - `at`: where it compacts on its own, against the `size` it reports: `reserveTokens` short of it, or a `fraction`
   *   of it. Absent: Arc does not know, and sends no notice before it compacts.
   * - `seen`: where those were read.
   */
  compaction?: {
    onDemand: boolean;
    hooks?: readonly ("pre-compact" | "post-compact" | "session-start-compact")[];
    call?: { title: string };
    at?: { reserveTokens: number } | { fraction: number };
    seen?: string;
  };
  /** How a mid-turn nudge can be delivered (reusing the harness's existing steer mechanism). */
  steer?: {
    mode: "acp-steering" | "session-prompt" | "stop-and-resume" | "next-prompt";
    cutsToolCalls?: boolean;
  };
};

/**
 * A model a harness on its own sign-in offers, by the value its session's model option takes (`value`, its base model:
 * the effort is a separate option) and its own name for it. `catalogue` is the catalogue row it is (`provider/model`),
 * only where the catalogue has a current row for that very model, and for display only: the picker shows that row's
 * name, grades and badges. It is never the model's ref, which stays the harness's own (`own-models.ts`), so nothing
 * routes it to that provider on an account of Arc's. Absent, the model shows by its own name. `levels` are the efforts
 * it takes, in the harness's words, lowest first; none for a model that takes no level.
 */
export type HarnessOwnModel = { value: string; name: string; catalogue?: string; levels: readonly string[] };

/** A kind of paired computer a harness runs on. */
export type HarnessComputerOs = "linux" | "macos" | "windows";

/** Canonical identifier of one machine-held sign-in store on a paired computer. */
/**
 * A sign-in store's id on a computer: the account's own (`default` on POSIX, `file` on Windows), the desktop app's
 * (never touched), or a home of an agent's own under the account's home (`home:<name>`; POSIX only).
 */
export type HarnessMachineSignInStoreId = "default" | "file" | "desktop" | `home:${string}`;

/** Isolation classification of a machine-held sign-in store. */
export type HarnessMachineSignInStoreKind = "default-posix" | "isolated-file" | "desktop-shared";

/** Canon spec of one sign-in store on a paired computer (no secrets, env toggles only). */
export type HarnessMachineSignInStoreSpec = {
  readonly storeId: HarnessMachineSignInStoreId;
  readonly storeKind: HarnessMachineSignInStoreKind;
  readonly isolated: boolean;
  /** Whether Arc may trigger interactive re-auth on this store (false for shared desktop app stores). */
  readonly reauthAllowed: boolean;
  readonly label: string;
  readonly env: Readonly<Record<string, string>>;
};

/** Read-only status probe and interactive re-auth metadata for an own-sign-in harness. */
export type HarnessMachineSignInProbeSpec = {
  readonly statusArgs: readonly string[];
  readonly reauthArgs: readonly string[];
  readonly stores: {
    readonly posix: readonly HarnessMachineSignInStoreSpec[];
    readonly windows: readonly HarnessMachineSignInStoreSpec[];
  };
};

export type HarnessDefinition = {
  /** Its routing name: the session key's agent segment, its `harness:<id>` scope, its folder in the state dir. */
  id: HarnessId;
  /** Technical transport mode: endpoint-routed (pool consumer) or machine-signed-in (paired Sidekick machine). */
  transportMode: HarnessTransportMode;
  /** Its name as the pages say it. */
  displayName: string;
  /**
   * What it is, in one or two plain sentences: what the harness itself does, notable features and notable limits
   * (subagents, plan mode, extensions, open source; read-only or not), taken from its maker's own documentation and
   * from what Arc's integration can do with it. It says nothing about models, since every harness takes its models
   * from the agent's allowed list. The default description of a harness agent (the seeded two, and a new one whose
   * creator gives none), so no page keeps a description of its own.
   */
  description: string;
  /** The UI's bundled mark for it (a path under the UI's public folder); none for a harness the UI has none for. */
  logo?: string;
  /**
   * The colour a harness agent's picture is composed on: its mark centred on
   * it with room around (`agents/agent-harness/picture.ts`). A six-digit hex
   * colour. Only a harness whose mark is an SVG has one, since only an SVG
   * draws sharply at a picture's size.
   */
  avatarTint?: `#${string}`;
  /** The platform skill that sets it up (`runtime/assets/skills/<setupSkill>/SKILL.md`). */
  setupSkill: string;
  install: {
    /**
     * The npm package whose binary is `binary` (`npm i -g <npmPackage>`); absent for a harness Arc never installs, set
     * up by hand from its maker's downloads (`downloads`).
     */
    npmPackage?: string;
    binary: string;
    /** Where an image bakes the binary, checked before the runtime's PATH. */
    binaryPaths: readonly string[];
    /**
     * For a harness set up by hand on a paired computer: where its maker's installer puts the binary there, per kind
     * of computer. Arc looks there first, then on that account's login shell's PATH, and launches it by the absolute
     * path it found, since Sidekick's own PATH need not hold either (`acp/harness-client/computer-cli.ts`). Absent, the
     * computer resolves the bare name itself, as for every other harness.
     *
     * - `posix`: relative to the home of the account Sidekick runs as (`.local/bin/agy`), on Linux, macOS and WSL.
     * - `windows`: each starts with `%LOCALAPPDATA%`, `%APPDATA%` or `%USERPROFILE%` (`%LOCALAPPDATA%\agy\bin\agy.exe`).
     *   Expanding them is the computer's place's job (`acp/harness-client/place/`); nothing reads them yet.
     */
    computerPaths?: { posix?: readonly string[]; windows?: readonly string[] };
    /**
     * The exact version `harness_setup` installs, for a harness whose sessions run its own CLI (`agents/harnesses/
     * cli-install.ts`): the one its ACP facts were seen with (`acp.verifiedWith`). A harness whose sessions need its CLI
     * and that names none is never installed by Arc, since an unpinned install takes whatever the registry serves.
     */
    version?: string;
    /**
     * The oldest version of its CLI that works with what Arc gives it, where one already installed may be older than
     * that. `harness_setup` reads the found CLI's version from its own package's `package.json` (never by running it)
     * and says not ready below it (`agents/harnesses/setup-readiness.ts`); a version it cannot read passes with a note.
     */
    minVersion?: string;
    /** The oldest Node the pinned `version` runs on (its package's `engines.node`), named in that not-ready answer. */
    node?: string;
    /**
     * For a harness set up by hand on the computer it runs on: its maker's pinned build for each platform, as its
     * maker's release manifest lists it (`manifest`, with `<platform>` in it), for the setup skill and the person to
     * check a download against. Documentation only: Arc downloads none of them.
     */
    downloads?: {
      manifest: string;
      builds: Readonly<Record<string, { url: string; sha512: string }>>;
    };
  };
  acp: {
    /** The command that starts its ACP adapter. */
    command: string;
    /**
     * How its adapter starts on a Windows computer, where `command` does not: the executable (a `.exe`, never a
     * `.cmd`, `.bat` or `.ps1` shim, which would run through `cmd.exe`) and its arguments, as an argv with no shell.
     * Absent for a harness with no Windows launch. Data only: nothing reads it yet, and Windows stays refused.
     */
    windows?: { command: string; args: readonly string[] };
    /** The adapter's npm package and version (an exact pin or a range) when the command runs one through npx. */
    adapter?: { package: string; version: string };
    /** The session mode Arc sets on Linux when nothing else named one. */
    linuxDefaultMode?: string;
    /**
     * The mode Arc sets on every session it opens or loads when nothing else names one, on every platform (Claude
     * Code's initial `auto` refuses tools behind Arc's endpoint; `default` with approve-all asks once per tool).
     */
    defaultMode?: string;
    process: HarnessProcess;
    /** How one session gets an environment (and so a key) of its own; absent means the process's, `per-session`. */
    sessionEnv?: { via: "acp-meta"; field: string };
    /**
     * The harness CLI its adapter runs: its own bundled copy, not the one on PATH, unless the variable named here
     * points it at another. A version pin names the adapter, or sets that variable.
     */
    bundledCli?: { version: string; overrideEnv: string };
    /**
     * The variable that puts a password on the HTTP server its adapter serves on loopback, which without one answers
     * any process on the machine and drives the session, its shell and Arc's MCP included (`opencode acp` on port 4096
     * and up, a test instance, 21 Nov 2026). Arc sets a random one for each session, in that session's own process
     * environment only.
     */
    serverPasswordEnv?: string;
    /**
     * Which tool calls are the harness's own subagents: the `_meta` field that names a call's tool, and the names
     * (Claude Code's Agent and Task, `claudeCode.toolName`). Its chat shows each as a step with its brief and its
     * report, not as a line of thinking, which their ACP kind (`think`) would otherwise make it. `stripTags` names the
     * tags whose blocks the harness wraps around a report for its own model, which the step's result leaves out
     * (Claude Code's `<tools-used-before-summary>`).
     */
    subagentTools?: { metaField: string; names: readonly string[]; stripTags?: readonly string[] };
    /**
     * Its subagents, which Arc shows as helper sessions of the harness chat (`acp/harness-client/subagent-sessions.ts`),
     * in the shape it sends them, and where that was seen. Absent: they stay steps.
     *
     * - `rfd` and `spawned`: ACP sessions of their own, when Arc declares the `subagents` client capability (`rfd`:
     *   `subagent_update` naming the child's session and its state, the ACP subagents RFD; `spawned`:
     *   `subagent_spawned` and `subagent_state_update`).
     * - `prefixed-steps`: no session and no state of their own. The parent's tool call titled `call.title` starts one,
     *   its JSON input naming it (`call.nameField`) and briefing it (`call.briefField`); the child's steps then come on
     *   the parent's session, each `toolCallId` prefixed with the child's conversation id and a colon. A child whose
     *   input sets `call.inheritsModel.field` to its `value` runs on its parent's model.
     */
    subagentSessions?: HarnessSubagentSessionsForm;
    /**
     * Which of its steps leave work running after they return, as Arc's transcript records a step (its `input`, its
     * title): a step whose input sets `inputFlag` true (Claude Code's `run_in_background`), or whose title is one of
     * `titles` (Claude Code's Monitor). A gateway restart ends that work with the harness's process tree, so a harness
     * between turns is told which of these it had started (`gateway/harness-work-lost.ts`). Absent: nothing is told.
     */
    backgroundWork?: { inputFlag?: string; titles?: readonly string[] };
    /**
     * How its call to Arc's `context_search` is titled in its tool calls, so Arc sees when it last searched memory
     * (`acp/harness-client/context-fill.ts`, the memory nudges). `alternateTitles` covers secondary shapes such as
     * lazy MCP wrapper calls, optionally gated by `serverField` in `rawInput` when the title omits the server name.
     * Absent: not yet read from a real transcript.
     */
    memorySearchCall?: {
      title: string;
      alternateTitles?: readonly string[];
      serverField?: { field: string; value: string };
      seen: string;
    };
    /** Tool call carrying the harness's own step list (`acp/harness-client/harness-steps.ts`). */
    stepsToolCall?: { title: string; seen: string };
    /**
     * Declared steering mode for harnesses that steer without `_meta.steering.supported` (`acp/harness-client/steering.ts`).
     * Absent: Arc checks the adapter's `initialize` answer for `_meta.steering.supported: true` and sends `_session/steering`.
     */
    steering?: HarnessSteeringMode;
    /**
     * A message steered into its running turn stops a tool call that is still running, and the harness answers that
     * call with `stoppedWith`, words that read as the user refusing it. Arc's steer then tells the harness that a call
     * stopped so was the message arriving, not a refusal (`acp/harness-client/steer-cut-note.ts`), so it never reads
     * Arc's own delivery as an operator stop (A-1125-27). `seen`: where that was seen. Absent: its steer cuts nothing.
     */
    steerCutsToolCalls?: { stoppedWith: string; seen: string };
    /**
     * How a turn the harness starts on its own, with no prompt of Arc's (a background task ending, a message from
     * another of its sessions, a timer of its own), ends and says what started it: the update that ends it and the
     * `_meta` key on that update holding the cause (`acp/harness-client/own-turn.ts`). Without it, such a turn ends
     * after a quiet spell.
     */
    ownTurns?: { endsOn: "usage-with-cost"; originMeta?: string };
    /**
     * Where the harness says something that is a notice, not its reply (a usage or rate limit), so Arc writes it as
     * its own typed entry, as its own chats show one (`acp/harness-client/notices.ts`). Each part names where the
     * harness puts it; a harness that names none has its notices read as it sends them.
     *
     * - `limitRecord`: a usage limit's record, `{ status: "allowed" | "allowed_warning" | "rejected", resetsAt?,
     *   rateLimitType?, utilization? }` (`resetsAt` in epoch seconds), under this `_meta` key of a `usage_update`, and
     *   under `failureDataKey` of a failed prompt's error data.
     * - `failureKind`: the field of a failed prompt's error data that names what failed, and which of its values is
     *   which notice. Read before the failure's words, which are English and the harness's own.
     */
    notices?: {
      limitRecord?: { metaKey: string; failureDataKey?: string };
      failureKind?: { field: string; kinds: Readonly<Partial<Record<string, HarnessNoticeKind>>> };
    };
    /**
     * Patterns matching a terminal assistant text chunk that this adapter emits instead of a JSON-RPC error when the
     * upstream provider fails mid-turn (T-1213). Tested only against the trimmed final `text_delta` chunk of a
     * resolved `session/prompt` turn (`acp/harness-client/turn.ts`), ending the turn via `finishWithError` instead of
     * `done`. Absent for adapters that report provider errors as ACP JSON-RPC errors.
     */
    terminalErrorChunks?: {
      patterns: readonly RegExp[];
      seen: string;
    };
    /** Capabilities declared for central orchestration, such as the memory nudges (`acp/harness-nudge/`, T-f557a90b9645). */
    capabilities?: HarnessCapabilities;
    /** The adapter and harness versions these facts were seen with. */
    verifiedWith?: string;
  };
  /**
   * Its own folder in the gateway user's home, relative to that home (`.claude`): where it keeps its settings and its
   * own login unless `settings.homeEnv` moves them.
   */
  home: string;
  login: {
    kind: HarnessLoginKind;
    /** For a canonical-OAuth harness: the folder in the state dir its home is linked to, so the login is durable. */
    stateFolder?: string;
    /** For a canonical-OAuth harness: the file in its home that Arc projects the account into. */
    credentialFile?: string;
    /**
     * For a harness on its own sign-in (`own-sign-in-on-machine`): the provider of the account Arc keeps for that
     * sign-in, one per computer and home there (`google-antigravity:<nodeId>`, `~<home>` after it for an agent's sign-in
     * home, canon `machine-sign-in.ts`). It holds no secret and
     * never routes. Kept here, not in `provider` below, since that one feeds endpoint routing.
     */
    provider?: MachineSignInProvider;
  };
  /**
   * The provider of its family (`anthropic`, `openai-codex`), whose plan accounts join its list by themselves. None for
   * a harness with no provider of its own (OpenCode), which runs on whatever accounts it is given.
   */
  provider?: string;
  /** Its maker's other provider (`openai`, `moonshot`), used when `provider` has no usable account. */
  fallbackProvider?: string;
  /**
   * The id of its built-in routing profile (`agents/routing/profiles.ts`): a view of its `harness:<id>` rule, which its
   * harness agents use unless they name another profile. A lowercase slug, unique among harnesses and kept apart from
   * the names of the profiles an operator makes.
   */
  routingProfile: string;
  /** How its sessions go through Arc's endpoint; absent for one whose wire the endpoint does not serve. */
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
    /**
     * How it is told about a model its release does not describe, one served to it through its wire's translating
     * surface (Claude Code on a GPT model): the variable it reads that model's real context window from, and the alias
     * (in the catalogue's `harnessNames[models.key]`) of the model of its own family whose handling it borrows.
     */
    foreignModels?: { windowEnv: string; behavesAsAlias: string };
    /**
     * Where its requests name its own conversation, which must hold across a resume, its own compaction and its own
     * subagents and helpers. Declared only once a live check has proven that, since an id that changes inside one
     * conversation would split it across accounts. Absent, the endpoint holds the session to its account by its key
     * alone, which every harness gets until its id is proven (Frank, 24 Nov 2026, 00:33).
     */
    sessionId?: readonly HarnessSessionIdSource[];
    /**
     * A conversation of it may go on on another account: nothing it sends back can be read only by the account that
     * made it. Its chats take an account a person names (`/model <provider/model>@<account>`). Absent, they refuse one.
     */
    changesAccount?: { seen: string };
  };
  models: {
    control: HarnessModelControlNaming;
    /**
     * `false` for a harness that runs one model for a session's life (GitHub Copilot CLI: its endpoint settings name one
     * model per process): an open chat of it offers only the model it runs, and a change is refused saying so; a new
     * chat still picks the model its first session starts on. Absent: it switches mid-session.
     */
    switchMidSession?: false;
    /**
     * For a harness on its own sign-in (`own-sign-in-on-machine`), which no endpoint or account list of Arc's serves: the
     * models its own sign-in is known to offer, read by `own-models.ts`. Its chats pick among the models its open
     * session lists, else those a session of the same agent last listed, else these; one a session lists that is not
     * here shows by its own name, and one here that no session lists is not offered. `defaults` are the
     * models a new session runs when nothing names one, in order: the first that its session's own list offers
     * (`harnessOwnDefaultModel`). None offered, it runs the harness's own choice. `outside` marks the models its maker
     * may stop serving to a client such as Arc: every model whose value does not start with one of `keep`, the one
     * plain line `note` in its chats' picker (`harnessOwnModelNote`). The model is still offered.
     */
    own?: {
      known: readonly HarnessOwnModel[];
      defaults?: readonly string[];
      outside?: { keep: readonly string[]; note: string };
    };
  };
  /** How it takes a reasoning effort. */
  effort: HarnessEffort;
  /**
   * The variable that moves its home, the one that carries its settings inline, and the one its adapter reads config
   * overrides from as JSON (Codex's `CODEX_CONFIG`, which carries `developer_instructions` for its process).
   */
  settings: { homeEnv?: string; contentEnv?: string; configEnv?: string };
  /** How the hand-over reaches it (decision 6). */
  systemPrompt: HarnessSettingDelivery;
  /**
   * A new system prompt sent at `session/load` or `session/resume` is ignored and the first start's kept (Claude Code
   * keeps it in its transcript, Codex in its thread), so a resume refreshes the hand-over only as a message.
   */
  systemPromptFirstStartOnly?: boolean;
  /** The file it reads from the session's working folder as instructions of its own accord. */
  instructionFile?: string;
  /** How it is given folders beyond its working folder (its home, decision 6). */
  extraFolders?: HarnessSettingDelivery;
  reach: HarnessReach;
  /**
   * The kinds of paired computer it can run on (WSL counts as Linux). Data only for now: the computer's check
   * (`agents/harness-permissions/computer.ts`) still refuses Windows for every harness.
   */
  runsOn?: readonly HarnessComputerOs[];
  mcp: {
    /** How Arc's own MCP reaches its sessions. */
    arcMcp: HarnessArcMcpRoute;
    /** The transports it takes in `session/new`'s `mcpServers` beside stdio, which ACP requires of every agent. */
    transports: readonly ("http" | "sse")[];
    /** Whether it takes an MCP server carried inside the ACP connection (`{ type: "acp" }`, decision 11). */
    overAcp: boolean;
    /**
     * The flag its adapter takes extra MCP servers in at launch, as JSON (`{ "mcpServers": { <name>: { type: "local",
     * command, args, env, tools } } }`), for a harness that refuses stdio servers in `session/new`
     * (`refuses-session-stdio-servers`): Arc's bridge goes there. Only a harness with a process per session has one, so
     * the flag is the session's own; nothing secret goes in it, since any process on the machine reads a command line.
     */
    launchFlag?: string;
    /**
     * Whether the MCP servers it starts stay in its own process session (it never starts one with `setsid` or Node's
     * `detached`), seen on a live probe. Where true, Sidekick's relay on a paired computer takes a connection only from
     * a process of the harness's own session; elsewhere from any process of the computer's account (lane L, decision 4).
     */
    serversInSession?: boolean;
    /**
     * Whether the harness starts and lists its `stdio-bridge` MCP servers during `session/new` and `session/resume`,
     * and can still answer `session/new` OK after silently dropping a server whose discovery timed out (Antigravity CLI
     * 1.5.18, T-137011162840). Where true, Arc verifies a bridge connection attached before sending `session/prompt`.
     */
    attachesAtOpen?: boolean;
    quirks: readonly HarnessMcpQuirk[];
  };
  /** Where it reads Agent Skills, for the person's own harness: the user's folder and a project's. */
  skills?: { user: string; project: string };
  /** Compatibility flags added to its environment at every start. No credential is ever one. */
  spawnEnv?: Readonly<Record<string, string>>;
  /**
   * Optional read-only usage/quota subcommand for a harness on its own sign-in (`own-sign-in-on-machine`), run on
   * that sign-in's own paired computer over Sidekick's process stream (never on the gateway and never per turn).
   */
  usage?: {
    args: readonly string[];
    /** Extra non-secret environment variables needed when running the usage command on native Windows. */
    windowsEnv?: Readonly<Record<string, string>>;
    /** Minimum CLI version known to support this read-only command (older versions report "not reported"). */
    minVersion?: string;
  };
  /**
   * What the harness reports to its maker by itself, and the documented way to stop it, which Arc applies when its
   * "Reporting to <maker>" setting resolves to off (`gateway/harness-pool/reporting.ts`; A-1125-41, 25 Nov 2026).
   * Required, so a harness cannot ship without saying: one with nothing to stop says so in `none`.
   */
  reporting: HarnessReporting;
  /**
   * The person's own connectors the harness loads from its maker's account by itself (Claude Code's claude.ai MCP
   * servers), and the documented way to stop it, applied when "Load my <maker> connectors" is off.
   */
  connectors?: { service: string; off: { env: Readonly<Record<string, string>> }; source: string };
  /** Read-only sign-in status probe & interactive re-auth metadata for machine-signed-in harnesses. */
  signInProbe?: HarnessMachineSignInProbeSpec;
  /**
   * Fields believed but not yet seen through its ACP adapter, or absent because its way is not yet known (decision 23).
   */
  unverified: readonly (
    | keyof HarnessDefinition
    | `reach.${keyof HarnessReach}`
    | `acp.${"subagentSessions" | "subagentTools" | "ownTurns" | "notices"}`
  )[];
};

/** How a harness's own subagents reach Arc (`HarnessDefinition["acp"]["subagentSessions"]`). */
export type HarnessSubagentSessionsForm =
  | { form: "rfd" | "spawned"; seen: string }
  | {
      form: "prefixed-steps";
      call: {
        title: string;
        nameField: string;
        briefField: string;
        inheritsModel?: { field: string; value: string };
      };
      seen: string;
    };

/**
 * A harness's reporting to its maker: who, the documented opt-outs (variables in its environment, arguments of a
 * process that is the session's own, or a key of the config Arc writes for it), what they also stop, and the pages
 * that document them. Or `none`, with why, for a harness that reports nothing by itself.
 */
export type HarnessReporting =
  | {
      maker: string;
      off: { env?: Readonly<Record<string, string>>; args?: readonly string[]; config?: string };
      /** What turning reporting off also stops, in a few words, for the page's help line. */
      alsoStops?: string;
      /** Anything else the operator should know to choose, in a sentence, for the help line. */
      note?: string;
      sources: readonly string[];
    }
  | { maker: string; none: string; sources: readonly string[] };

import { GOOGLE_ANTIGRAVITY_PROVIDER } from "../machine-sign-in.js";
import type { HarnessDefinition, HarnessOwnModel } from "./types.js";

/** Google's release manifest for the Antigravity CLI, one per platform (`<platform>` is e.g. `linux_amd64`). */
const MANIFEST = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json";

/** The folder of the pinned builds in Google's public bucket. */
const BUILDS = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.18-6386224290725888";

/**
 * The models agy 1.5.18 offered on 26 Nov 2026 (`session/new`, its `model` option's values and names), on a Google AI
 * Pro sign-in and on a Google AI Ultra one, each with the levels its older `models` list names it with. Each plan lists
 * its own set, so this is both: the Ultra list's models, then the two 4.6 models only the Pro list still had. A model
 * is matched to a catalogue row only where the catalogue has a current row for that very model (Frank, 26 Nov 2026:
 * our names, grades and badges where we have them, agy's own name where we do not). The match is for display only:
 * every model's ref is `antigravity/<value>`, which no provider of Arc's serves, so nothing reads it as a model to
 * route to Google or Anthropic on an API key:
 * - `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, `gemini-4-hydrogen` and `gemini-3.8-flash` are the
 *   catalogue's Google rows of those models.
 * - `claude-opus-5-5` and `claude-sonnet-5-5` are the catalogue's Anthropic-on-Vertex rows (still current).
 * - The three Orchestrators have no row.
 * - `claude-sonnet-4-6` and `claude-opus-4-6-thinking`: the catalogue keeps no current row for either, only old ids it
 *   moves to the 5.5 models, so neither is read as those.
 * - `gpt-oss-120b-medium`: the catalogue's only gpt-oss-120b row is Synthetic's, a provider agy does not run on.
 * A model its session lists that is not here (a model Google rolls out later) shows by agy's own name, with no change
 * here (`own-models.ts`).
 */
const OWN_MODELS = [
  {
    value: "gemini-4-neon",
    name: "Gemini 4 Neon",
    catalogue: "google/gemini-4-neon",
    levels: ["low", "medium", "high", "xhigh"],
  },
  {
    value: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    catalogue: "google/gemini-4-carbon",
    levels: ["low", "medium", "high"],
  },
  {
    value: "gemini-4-argon",
    name: "Gemini 4 Argon",
    catalogue: "google/gemini-4-argon",
    levels: ["low", "medium", "high"],
  },
  {
    value: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    catalogue: "google/gemini-4-hydrogen",
    levels: ["low", "medium", "high", "xhigh"],
  },
  { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", levels: [] },
  { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", levels: [] },
  { value: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)", levels: [] },
  {
    value: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    catalogue: "google/gemini-3.8-flash",
    levels: ["low", "medium", "high"],
  },
  {
    value: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    catalogue: "anthropic-vertex/claude-opus-5-5",
    levels: ["low", "medium", "high"],
  },
  {
    value: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    catalogue: "anthropic-vertex/claude-sonnet-5-5",
    levels: ["low", "medium", "high"],
  },
  { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", levels: [] },
  { value: "claude-opus-4-6-thinking", name: "Claude Opus 4.6", levels: [] },
  { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B", levels: [] },
] as const satisfies readonly HarnessOwnModel[];

/**
 * The model a new session runs when nothing names one (Frank, 27 Nov 2026: "neon as default recommend"): the first of
 * these that the session's own model list offers. Gemini 4 Neon where the sign-in offers it (Google AI Ultra on 26 Nov
 * 2026), else Gemini 4 Hydrogen (Google AI Pro, which lists no Neon). A sign-in that offers neither keeps agy's own
 * choice.
 */
const DEFAULT_MODELS = ["gemini-4-neon", "gemini-4-hydrogen"] as const;

/**
 * Antigravity CLI (`agy`), Google's agent for the terminal. Since 18 June 2026 free individual use and Google AI Pro
 * and Ultra are served by it, not Gemini CLI (`gemini.ts`).
 *
 * The one harness that runs on the person's own sign-in (Frank, 26 Nov 2026, a waiver of the 22 Nov rule that every
 * harness talks only to Arc's endpoint, for this harness alone): their own Google account, signed in by hand with
 * `agy acp --login` on one paired computer, and kept where agy keeps it there (`~/.gemini/antigravity-cli` and the
 * system keyring). So its session runs only on that computer, over Sidekick's process stream, never on this
 * installation and never through Arc's endpoint (`acp/control-plane/harness-endpoint.ts`); Arc never copies the sign-in,
 * never holds it in the Vault and never calls Google. Its home is never moved behind its back (no `settings.homeEnv`), or
 * it would lose the sign-in: an agent runs in the account's own home, or in the sign-in home of its own its row names
 * (`agent_harness.sign_in_home`), where that home's own sign-in is. Arc installs nothing for it: setup is by hand (`antigravity-setup`), from Google's pinned builds below.
 *
 * Seen on a Linux computer on 26 Nov 2026 (agy 1.5.18, `initialize` and `session/new` only): `agy acp` speaks ACP v1 on
 * stdio as "Antigravity ACP Server"; it advertises `loadSession`, the session capabilities resume, close, load, list and
 * additional folders, image and embedded-context prompts, and the sign-in methods oauth-personal, oauth-business,
 * gemini-api-key and agent-platform. `session/new` lists its models (Gemini's and others', `currentModelId` its own
 * default), its modes (`default`, `accept-edits`, `auto`, `plan`) and config options: `model` (category `model`), whose
 * values are base models, and `thought_level` (category `thought_level`), the thinking level, `low` to `xhigh`; its
 * older `models` list names each base model with each level it takes (`gemini-3.8-flash-high`). Its models are the
 * session's, matched to the catalogue by `OWN_MODELS` above, the one place that matching lives. A prompt's
 * result carries its token usage, which is its turn's usage in the chat (`sessions/harness-turn-usage.ts`). Google
 * shares no quota left, so Arc reads none and runs no `agy -p`: a turn that fails on Google's limit rests the sign-in's
 * account (`extensions/google-antigravity/antigravity-quota.ts`). `--disable-telemetry` turns its reports to Google off:
 * Arc adds it to the launch while the harness's Reporting setting is off, its default (`reporting.off.args`). It reads
 * `GEMINI.md` and `AGENTS.md` as folder rules (its binary's own rule text).
 */
export const ANTIGRAVITY_HARNESS = {
  id: "antigravity",
  transportMode: "machine-signed-in",
  displayName: "Antigravity CLI",
  description:
    "Google's agent for the terminal, the successor to Gemini CLI for personal Google accounts and Google AI Pro and Ultra, with a plan mode and an auto mode.",
  // A neutral mark in Arc's own style, a letter on a tint, not Google's: Google asks for its approval form before a
  // product icon is used (Brand Resource Center, "Product icons", read 27 Nov 2026).
  logo: "/harness-logos/antigravity.svg",
  avatarTint: "#E4ECEA",
  setupSkill: "antigravity-setup",
  install: {
    binary: "agy",
    binaryPaths: [],
    // Google's installer puts it here, which Sidekick's PATH need not hold: Arc finds it and launches it by full path.
    // On Windows it is a bare `.exe` that is not on PATH either (Windows host, 27 Nov 2026).
    computerPaths: { posix: [".local/bin/agy"], windows: ["%LOCALAPPDATA%\\agy\\bin\\agy.exe"] },
    version: "1.5.18",
    downloads: {
      manifest: MANIFEST,
      builds: {
        linux_amd64: {
          url: `${BUILDS}/linux-x64/cli_linux_x64.tar.gz`,
          sha512:
            "ef379ec869719112f696e8c7cfddf776618712e58fc38e53df80801d6528abb4677782c7c8778f9c09c9123fa44c2c32675d228c06f2a8f7a8f4214e75f5bb26",
        },
        linux_arm64: {
          url: `${BUILDS}/linux-arm/cli_linux_arm64.tar.gz`,
          sha512:
            "6c59cbce5a7632083dd4ef594296e52ce0abdc12f8b4ecb55523e093748cf178f8f8383d7e51e9ed7859ea6e46c83a43a7b46364b0e033dd13afb24d6bfbe4c8",
        },
        darwin_arm64: {
          url: `${BUILDS}/darwin-arm/cli_mac_arm64.tar.gz`,
          sha512:
            "d10e124f5eb4da94ebb6c494cd2e7b38744f9f66e8e87145d2cbad1cbd3c4160fd88a79cd4220dfce7c9da0ddead652346bcc839914575f6447438ae8d1d5dcc",
        },
        darwin_amd64: {
          url: `${BUILDS}/darwin-x64/cli_mac_x64.tar.gz`,
          sha512:
            "c6ab39b41511ee0951223b6c178e0571e83105800701041d9abc520161ef0381724425ec6e9273fbc609411941c8986ed9aafd711b1a3f86857c705efe3ac2a0",
        },
        windows_amd64: {
          url: `${BUILDS}/windows-x64/cli_windows_x64.exe`,
          sha512:
            "53605db7013dfed51e8c416d51e0c17a3b5ad0750c13da5669954ba4a281318746be0cf8cde2b256cfdb4bfbdade4badad1a0503931f8458416184549afa06b6",
        },
      },
    },
  },
  acp: {
    command: "agy acp",
    // Its Windows build is a bare `.exe`, started with the same arguments, no shell (Windows host, 27 Nov 2026).
    windows: { command: "agy.exe", args: ["acp"] },
    process: "per-session",
    // agy acp advertises no `_meta.steering`, yet accepts a second `session/prompt` mid-turn: prompt 1 settles early
    // with `stopReason: "end_turn"` and no usage, the in-flight step finishes, prompt 2 joins the same turn and settles
    // with the combined usage; blocked on a permission or question prompt it refuses with `-32603`.
    steering: {
      via: "session-prompt",
      seen: "agy 1.5.18, live two-prompt wire trace, 27 Nov 2026",
    },
    // Its subagents have no ACP session: its `invoke_subagent` step (kind `other`, input `{ Prompt, Role, TypeName,
    // Workspace }`) completes at once with no output, and the child's steps then come on the parent's session, their
    // `toolCallId` prefixed `<child conversation id>:`, with no text, thinking, state or usage of the child's. A
    // `TypeName` of `self` is agy's subagent that inherits its parent's configuration, model included.
    subagentSessions: {
      form: "prefixed-steps",
      call: {
        title: "Run invoke_subagent",
        nameField: "Role",
        briefField: "Prompt",
        inheritsModel: { field: "TypeName", value: "self" },
      },
      seen: "agy 1.5.18, Arc's transcript of a live session and agy's own conversation records, 26 Nov 2026",
    },
    // An MCP tool's call is titled `Run mcp_<server>_<tool>`, kind `other` (Arc's transcripts of agy-pc, 1,701 such
    // calls up to 30 Nov 2026), or `MCP Tool <tool>`, kind `execute`, with `rawInput.ServerName === "player-one"` when
    // invoked through agy's lazy `call_mcp_tool` wrapper (Arc's transcripts of agy-pc, 12 Dec 2026); Arc's MCP is
    // listed as `player-one` (`ARC_MCP_SERVER_NAME`).
    memorySearchCall: {
      title: "Run mcp_player-one_context_search",
      alternateTitles: ["MCP Tool context_search"],
      serverField: { field: "ServerName", value: "player-one" },
      seen: "agy 1.5.18 (`Run mcp_player-one_context_search`, 30 Nov 2026) and lazy `call_mcp_tool` (`MCP Tool context_search`, 12 Dec 2026)",
    },
    stepsToolCall: { title: "Run update_steps", seen: "agy 1.6.4" },
    // agy acp 1.5.18 surfaces upstream provider 4xx/5xx failures (e.g. `⚠ NOT_FOUND (code 404): Requested entity was
    // not found.`) as an ordinary `agent_message_chunk` followed by a normal `stopReason: "end_turn"` instead of an
    // ACP JSON-RPC error (T-1213, 13 Dec 2026). Matching this exact prefix on the turn's final text chunk lets
    // `turn.ts` end the turn via `finishWithError` without general free-text matching across other harnesses.
    // A spent quota and a busy server come the same way, in a sentence of agy's own with no code in front.
    terminalErrorChunks: {
      patterns: [
        /^⚠\s+([A-Z][A-Z0-9_]*)\s+\(code\s+([45]\d{2})\):\s*(.+)$/su,
        // Each is one whole line as agy writes it, with a time above zero and nothing after it.
        /^⚠ Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?=[\ddhms]*[1-9])(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?\.$/u,
        /^⚠ Third-party quota reached\. Please switch to Gemini models or upgrade your subscription to increase your limits\. Resets in (?=[\ddhms]*[1-9])(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?\.$/u,
        /^⚠ Our servers are experiencing high traffic right now, please try again in a minute\. \([A-Z_]+ \(code 5\d{2}\): [^\r\n]+\)$/u,
      ],
      seen: "agy 1.5.18: NOT_FOUND code 404, the two quota sentences, and high traffic with code 503, each ending as end_turn",
    },
    // For the memory nudges (`acp/harness-nudge/`): it sends `usage_update { used, size }` (the 27 Nov wire trace),
    // but no compaction over ACP and no point it compacts at. Its binary has compaction internally
    // (`compaction_threshold`, `CompactionStep`), yet `cli/acp` holds nothing of it, and no agy-pc transcript has a
    // compaction step. So no `compaction.at`: it gets no notice before it compacts (agy 1.5.18, 30 Nov 2026).
    capabilities: {
      contextFill: { reports: true, source: "usage_update used/size" },
    },
    verifiedWith: "Antigravity CLI 1.5.18 (initialize and session/new only)",
  },
  home: ".gemini/antigravity-cli",
  // Its account is the sign-in on the agent's computer, `google-antigravity:<nodeId>`, which holds no secret.
  login: { kind: "own-sign-in-on-machine", provider: GOOGLE_ANTIGRAVITY_PROVIDER },
  signInProbe: {
    statusArgs: ["login", "--status"],
    reauthArgs: ["login"],
    stores: {
      posix: [
        {
          storeId: "default",
          storeKind: "default-posix",
          isolated: true,
          reauthAllowed: true,
          label: "Isolated store",
          env: {},
        },
      ],
      // D-1215: Windows probes only the isolated file store (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`).
      // Never probe or touch the shared desktop app store (even `agy login --status` may refresh/write it).
      windows: [
        {
          storeId: "file",
          storeKind: "isolated-file",
          isolated: true,
          reauthAllowed: true,
          label: "Isolated store",
          env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
        },
      ],
    },
  },
  // No provider: its models are the ones its own sign-in serves, listed by its session.
  routingProfile: "antigravity",
  models: {
    control: { kind: "bare" },
    own: {
      known: OWN_MODELS,
      defaults: DEFAULT_MODELS,
      // Google scopes ACP clients other than its own to the Gemini models of the person's plan (its staff answer of
      // 2 Nov 2026), yet agy 1.5.18 still serves Claude and GPT-OSS to Arc: offered, and marked (the lead, 27 Nov 2026).
      outside: {
        keep: ["gemini-"],
        note: "Served now; Google says ACP clients get Gemini only, so it may be withdrawn.",
      },
    },
  },
  // Its thinking level: Arc's effort names are agy's own (`low`, `medium`, `high`, `xhigh`), so no level is renamed.
  // High, the platform's resting effort for coding agents (as Codex's), unless the chat, the agent or its route names one.
  effort: {
    via: "acp-option",
    id: "thought_level",
    levels: ["low", "medium", "high", "xhigh"],
    throughEndpoint: false,
    default: "high",
  },
  settings: {},
  systemPrompt: { via: "first-prompt" },
  instructionFile: "GEMINI.md",
  // Its `plan` mode is not yet seen to refuse a write, so it has no read-only flag; nor a sandbox for `folder` reach.
  reach: {},
  runsOn: ["linux", "macos", "windows"],
  mcp: { arcMcp: "stdio-bridge", transports: [], overAcp: false, attachesAtOpen: true, quirks: [] },
  // Every start of agy checks for a newer build (at most every 15 minutes) and spawns its own updater, which moves the
  // CLI off `install.version` and, on Windows, ran `agy.exe --version` in a console window of its own over and over
  // (agy 1.5.32's log on a paired Windows computer, 16 Dec 2026). Arc's pin is the version wanted, updated on purpose,
  // so every start Arc makes turns it off: the ACP launch, the usage read and the sign-in probe all take `spawnEnv`.
  // agy reads the value as a boolean string: "true" turns the updater off; "1" is ignored and the check still runs
  // (agy 1.5.32 on Windows, 17 Dec 2026: its log says "Auto-update disabled via environment variable" only for "true").
  spawnEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  // Read-only quota check (agy 1.5.30+, no model call): runs strictly on the sign-in's own computer over Sidekick,
  // minutes apart or on demand (never per turn). On Windows, AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 reads the file token
  // store instead of Credential Manager.
  usage: {
    args: ["usage", "--json"],
    windowsEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    minVersion: "1.5.30",
  },
  // On, what it collects also follows the Enable Telemetry choice in agy's /config, which Google keeps with the
  // signed-in account; Google requires that choice on for some third-party models in Antigravity (its terms).
  reporting: {
    maker: "Google",
    // An argument of `agy acp` alone, which takes it for the whole server; there is no variable or settings key for it
    // (Google's answer on antigravity-cli issue 2476, 11 Dec 2026). Seen accepted by agy 1.5.31 on a paired computer.
    off: { args: ["--disable-telemetry"] },
    alsoStops: "Stops nothing else.",
    sources: [
      "https://antigravity.google/docs/settings",
      "https://antigravity.google/terms",
      "https://github.com/google-antigravity/antigravity-cli/issues/2476",
    ],
  },
  unverified: ["effort", "mcp", "instructionFile", "reach.readOnly", "reach.computer", "skills"],
} as const satisfies HarnessDefinition;

import type { HarnessDefinition } from "./types.js";

/** Google's release manifest for the Antigravity CLI, one per platform (`<platform>` is e.g. `linux_amd64`). */
const MANIFEST = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json";

/** The folder of the pinned builds in Google's public bucket. */
const BUILDS = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.18-6386224290725888";

/**
 * Antigravity CLI (`agy`), Google's agent for the terminal. Since 18 June 2026 free individual use and Google AI Pro
 * and Ultra are served by it, not Gemini CLI (`gemini.ts`).
 *
 * The one harness that runs on the person's own sign-in (Frank, 26 Nov 2026, a waiver of the 22 Nov rule that every
 * harness talks only to Arc's endpoint, for this harness alone): their own Google account, signed in by hand with
 * `agy acp --login` on one paired computer, and kept where agy keeps it there (`~/.gemini/antigravity-cli` and the
 * system keyring). So its session runs only on that computer, over Sidekick's process stream, never on this
 * installation and never through Arc's endpoint (`acp/control-plane/harness-endpoint.ts`); Arc never copies the sign-in,
 * never holds it in the Vault and never calls Google. Its home is never moved (no `settings.homeEnv`), or it would lose
 * the sign-in. Arc installs nothing for it: setup is by hand (`antigravity-setup`), from Google's pinned builds below.
 *
 * Seen on a Linux computer on 26 Nov 2026 (agy 1.5.18, `initialize` and `session/new` only): `agy acp` speaks ACP v1 on
 * stdio as "Antigravity ACP Server"; it advertises `loadSession`, the session capabilities resume, close, load, list and
 * additional folders, image and embedded-context prompts, and the sign-in methods oauth-personal, oauth-business,
 * gemini-api-key and agent-platform. `session/new` lists its models (Gemini's and others', `currentModelId` its own
 * default), its modes (`default`, `accept-edits`, `auto`, `plan`) and config options, one of them the model (category
 * `model`) and one a thinking level. So its models and effort are read from the session, never listed here. A prompt's
 * result carries its token usage, which is its turn's usage in the chat (`sessions/harness-turn-usage.ts`), and its
 * Google quota is read from `agy -p /usage` on the same computer (`acp/harness-client/antigravity-quota.ts`). `--disable-telemetry` turns its reports to Google off, and
 * Arc always starts it with it. It reads `GEMINI.md` and `AGENTS.md` as folder rules (its binary's own rule text).
 */
export const ANTIGRAVITY_HARNESS = {
  id: "antigravity",
  displayName: "Antigravity CLI",
  description:
    "Google's agent for the terminal, the successor to Gemini CLI for personal Google accounts and Google AI Pro and Ultra, with a plan mode and an auto mode.",
  setupSkill: "antigravity-setup",
  install: {
    binary: "agy",
    binaryPaths: [],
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
    command: "agy acp --disable-telemetry",
    process: "per-session",
    verifiedWith: "Antigravity CLI 1.5.18 (initialize and session/new only)",
  },
  home: ".gemini/antigravity-cli",
  login: { kind: "own-sign-in-on-machine" },
  // No provider: its models are the ones its own sign-in serves, listed by its session.
  routingProfile: "antigravity",
  models: { control: { kind: "bare" } },
  // Its thinking-level option is found by its category once the session lists it; the levels are the session's.
  effort: { via: "acp-option", id: "thinking_level", levels: [], throughEndpoint: false },
  settings: {},
  systemPrompt: { via: "first-prompt" },
  instructionFile: "GEMINI.md",
  // Its `plan` mode is not yet seen to refuse a write, so it has no read-only flag; nor a sandbox for `folder` reach.
  reach: {},
  mcp: { arcMcp: "stdio-bridge", transports: [], overAcp: false, quirks: [] },
  reporting: {
    maker: "Google",
    // Always off: `--disable-telemetry` is in its launch command, whatever the setting says.
    none: "Arc always starts it with --disable-telemetry, so it sends Google no usage reports of its own.",
    sources: ["https://antigravity.google/docs/cli"],
  },
  unverified: ["effort", "mcp", "instructionFile", "reach.readOnly", "reach.computer", "reporting", "skills"],
} as const satisfies HarnessDefinition;

import { describe, expect, it } from "vitest";

import { buildSystemPathPromptSections } from "../../easyclaw/src/agents/prompt/system-paths.js";

describe("cache-ordered system paths", () => {
  it("keeps host paths identical while isolating each agent workspace path", () => {
    const common = {
      stateDir: "/data/state",
      configFile: "/data/state/openclaw.json",
      publicUrl: "https://easy.example",
      toolsDir: "/data/state/tools",
      showPersistenceNote: true,
    };
    const main = buildSystemPathPromptSections({
      ...common,
      workspaceDir: "/data/state/workspaces/main",
    });
    const general = buildSystemPathPromptSections({
      ...common,
      workspaceDir: "/data/state/workspaces/general",
    });

    expect(main.shared).toBe(general.shared);
    expect(main.shared).toContain("## System paths");
    expect(main.shared).toContain("/data/state/openclaw.json");
    expect(main.shared).toContain("https://easy.example");
    expect(main.shared).toContain("platform-managed skill and credential locations");
    expect(main.shared).toContain("If a required file is missing");
    expect(main.shared).toContain("never keep using a legacy path");
    expect(main.shared).not.toContain("skills/ + skill-data/");
    expect(main.shared).not.toContain("/data/state/workspaces/main");
    expect(main.shared).not.toContain("/data/state/workspaces/general");
    expect(main.agentSpecific).toContain("/data/state/workspaces/main");
    expect(general.agentSpecific).toContain("/data/state/workspaces/general");
    expect(main.agentSpecific).not.toBe(general.agentSpecific);
  });

  it("labels a config path outside the state directory as an override", () => {
    const result = buildSystemPathPromptSections({
      stateDir: "/state",
      configFile: "/config/openclaw.json",
      workspaceDir: "/workspaces/assistant",
    });

    expect(result.shared).toContain("explicit override via OPENCLAW_CONFIG_PATH");
  });
});

// Plugin-migration chunk 22: the exact bytes of both shapes, pinned before
// the renderer moves into the gateway. These blocks sit in the shared prefix.
describe("the exact bytes", () => {
  it("with the persistence note (default tools dir) and a public URL", () => {
    const result = buildSystemPathPromptSections({
      stateDir: "/data/state",
      configFile: "/data/state/openclaw.json",
      workspaceDir: "/workspaces/assistant",
      publicUrl: "https://easy.example",
      showPersistenceNote: true,
    });

    expect(result.shared).toBe(
      [
        "## System paths",
        "",
        "State dir (gateway runtime; read freely; do NOT write `openclaw.json` directly, use `site_admin` action=`update_config` or `update_agent`): `/data/state`",
        "  openclaw.json (gateway config), agents/ (per-agent runtime state), config-backups/ (atomic .bak ring), engram/ (platform memory), services.json (registered services), models.json (auto), jobs/ (flow runs)",
        "",
        "Config file (single source of truth, lives inside the state dir above): `/data/state/openclaw.json`",
        "Keep runtime state in the State directory, your own files in the Workspace directory, and skills or credentials in their platform-managed locations. If a required file is missing, check its old location once, recover and verify it in the resolved location, then remove the old copy; never keep using a legacy path, and preserve the old copy if recovery is uncertain.",
        "",
        "## What survives a restart",
        "Only the following locations persist across restarts and redeploys:",
        "  - the State directory (and the Config file inside it): config, agents, engram and jobs",
        "  - your agent Workspace directory, shown in the agent-specific section below",
        "  - platform-managed skill and credential locations; use their tools and resolved paths rather than guessing a directory",
        "  - the tools directory `/data/state/tools`: tools you install survive too (`npm i -g`, `pnpm add -g`, `pip install`, `pipx install`, `uv tool install`, or a binary placed in `/data/state/tools/bin`; these managers and your PATH already point here)",
        "Everything else is temporary scratch space and is wiped on every restart: the home directory (including `~/.config`), app code, `/tmp`, the legacy `/data/tools`, and anything installed or saved outside the persistent locations above.",
        "Install durable tools into `/data/state/tools`, and keep files you need under the State or Workspace directory.",
        "Do not use `sudo` or `apt-get` to install software. You do not have sudo, and those changes land on the ephemeral image layer. Use the supplied package managers, which are already wired to the tools directory.",
        "Public UI base URL: `https://easy.example` (prepend it to relative UI routes such as `/jobs/<id>` when linking from non-webchat channels)",
      ].join("\n"),
    );
    expect(result.agentSpecific).toBe(
      [
        "## Agent workspace",
        "",
        "Workspace dir (your own files; free to read and write with `write`/`edit`): `/workspaces/assistant`",
        "  ROLE.md (your identity), USER.md (operator profile), AGENTS.md (extra system prompt for you), engram/ or memory/ (your notes), flows/ (flowdown definitions), .openclaw/workspace-state.json (workspace metadata)",
      ].join("\n"),
    );
  });

  it("without the note or a URL, with a Windows-style path normalised for the config check", () => {
    const result = buildSystemPathPromptSections({
      stateDir: "C:\\state\\",
      configFile: "C:/state/openclaw.json",
      workspaceDir: "/workspaces/assistant",
    });

    expect(result.shared).toBe(
      [
        "## System paths",
        "",
        "State dir (gateway runtime; read freely; do NOT write `openclaw.json` directly, use `site_admin` action=`update_config` or `update_agent`): `C:\\state\\`",
        "  openclaw.json (gateway config), agents/ (per-agent runtime state), config-backups/ (atomic .bak ring), engram/ (platform memory), services.json (registered services), models.json (auto), jobs/ (flow runs)",
        "",
        "Config file (single source of truth, lives inside the state dir above): `C:/state/openclaw.json`",
        "Keep runtime state in the State directory, your own files in the Workspace directory, and skills or credentials in their platform-managed locations. If a required file is missing, check its old location once, recover and verify it in the resolved location, then remove the old copy; never keep using a legacy path, and preserve the old copy if recovery is uncertain.",
      ].join("\n"),
    );
  });

  it("honours an explicit tools directory in every line that names it", () => {
    const result = buildSystemPathPromptSections({
      stateDir: "/data/state",
      configFile: "/data/state/openclaw.json",
      workspaceDir: "/workspaces/x",
      toolsDir: "/mnt/tools",
      showPersistenceNote: true,
    });
    expect(result.shared).toContain("  - the tools directory `/mnt/tools`: tools you install survive too");
    expect(result.shared).toContain("a binary placed in `/mnt/tools/bin`;");
    expect(result.shared).toContain("Install durable tools into `/mnt/tools`,");
    expect(result.shared).not.toContain("/data/state/tools");
  });
});

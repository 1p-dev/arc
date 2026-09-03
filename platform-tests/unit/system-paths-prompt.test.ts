import { describe, expect, it } from "vitest";

import { WORKSPACE_STATE_DIRNAME, WORKSPACE_STATE_FILENAME } from "../../runtime/src/canon/paths.js";
import { buildSystemPathPromptSections } from "../../runtime/src/agents/prompt/system-paths.js";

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

    expect(result.shared).toContain("explicit override via EASY_CONFIG_PATH");
  });
});

// Plugin-migration chunk 22: the exact bytes of both shapes, pinned before
// the renderer moves into the runtime. These blocks sit in the shared prefix.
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

  // The minimal shape, and the exact bytes of the OTHER config-file phrase.
  // This case used to pin a Windows-style state dir (`C:\state\`) against a
  // forward-slash config path and expect "lives inside": the renderer folded
  // every backslash to a slash before comparing, so the pair matched on any
  // host. Since `510f33b4c` the question goes through the canon comparison
  // API, which is platform-aware -- backslash is a separator on Windows and a
  // legal filename character on POSIX -- so that fixture now answers "lives
  // inside" on Windows and "explicit override" on Linux, and pinning either
  // reds on the other platform. The separator normalisation itself is pinned
  // where it belongs, in `runtime/src/infra/path-guards.test.ts`, and the
  // spelling-aware branch in `runtime/src/canon/containment-guards-spelling.test.ts`.
  it("without the note or a URL, with the config file outside the state dir", () => {
    const result = buildSystemPathPromptSections({
      stateDir: "/data/state",
      configFile: "/etc/easy/openclaw.json",
      workspaceDir: "/workspaces/assistant",
    });

    expect(result.shared).toBe(
      [
        "## System paths",
        "",
        "State dir (gateway runtime; read freely; do NOT write `openclaw.json` directly, use `site_admin` action=`update_config` or `update_agent`): `/data/state`",
        "  openclaw.json (gateway config), agents/ (per-agent runtime state), config-backups/ (atomic .bak ring), engram/ (platform memory), services.json (registered services), models.json (auto), jobs/ (flow runs)",
        "",
        "Config file (single source of truth, explicit override via EASY_CONFIG_PATH): `/etc/easy/openclaw.json`",
        "Keep runtime state in the State directory, your own files in the Workspace directory, and skills or credentials in their platform-managed locations. If a required file is missing, check its old location once, recover and verify it in the resolved location, then remove the old copy; never keep using a legacy path, and preserve the old copy if recovery is uncertain.",
      ].join("\n"),
    );
  });

  // The two lines that name the config file by name used to spell
  // `openclaw.json` outright while the line under them printed the resolved
  // path. On an install whose config is `easy.json` -- which the canon resolver
  // now prefers -- the agent was told to avoid a file that is not there, and
  // handed a state-dir listing naming an entry that does not exist. It reads
  // like the platform calling itself by another name, which is what the
  // operator saw the model repeat back on 2026-09-03.
  it("names the config file the install actually has, on both spellings", () => {
    const easy = buildSystemPathPromptSections({
      stateDir: "/data/state",
      configFile: "/data/state/easy.json",
      workspaceDir: "/workspaces/assistant",
    });

    expect(easy.shared).toContain(
      "State dir (gateway runtime; read freely; do NOT write `easy.json` directly, use `site_admin` action=`update_config` or `update_agent`): `/data/state`",
    );
    expect(easy.shared).toContain("  easy.json (gateway config), agents/ (per-agent runtime state)");
    expect(easy.shared).not.toContain("openclaw");

    // The control: an install that really is `openclaw.json` reads exactly as
    // it always did, byte for byte. This is a rename of nothing on those hosts.
    const legacy = buildSystemPathPromptSections({
      stateDir: "/data/state",
      configFile: "/data/state/openclaw.json",
      workspaceDir: "/workspaces/assistant",
    });
    expect(legacy.shared).toContain(
      "State dir (gateway runtime; read freely; do NOT write `openclaw.json` directly, use `site_admin` action=`update_config` or `update_agent`): `/data/state`",
    );
    expect(legacy.shared).toContain("  openclaw.json (gateway config), agents/ (per-agent runtime state)");
  });

  // The workspace-state marker is a real directory inside every workspace and
  // the canon owns its spelling, so the line quotes the canon rather than a
  // literal: the day that constant moves, the prompt moves with it.
  it("takes the workspace-state marker from the canon, not from a literal", () => {
    const result = buildSystemPathPromptSections({
      stateDir: "/data/state",
      configFile: "/data/state/easy.json",
      workspaceDir: "/workspaces/assistant",
    });

    expect(result.agentSpecific).toContain(`${WORKSPACE_STATE_DIRNAME}/${WORKSPACE_STATE_FILENAME} (workspace metadata)`);
    expect(result.agentSpecific).toContain(".openclaw/workspace-state.json (workspace metadata)");
  });

  // A trailing separator on the state dir is the normalisation this section
  // does still owe every host, and it is platform-independent: the config file
  // lives in the state dir whether or not the resolver handed the root back
  // with a trailing slash.
  it("still reads the config file as living in the state dir through a trailing separator", () => {
    const result = buildSystemPathPromptSections({
      stateDir: "/data/state/",
      configFile: "/data/state/openclaw.json",
      workspaceDir: "/workspaces/assistant",
    });

    expect(result.shared).toContain(
      "Config file (single source of truth, lives inside the state dir above): `/data/state/openclaw.json`",
    );
    expect(result.shared).not.toContain("explicit override via EASY_CONFIG_PATH");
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

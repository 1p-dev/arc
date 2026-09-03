// Moved out of `plugin/src/system-paths-prompt.ts` by plugin-migration chunk 22, body verbatim;
// its bytes are pinned in platform-tests/unit/system-paths-prompt.test.ts and the prompt-builder pins.

import nodePath from "node:path";
import { isSamePath, WORKSPACE_STATE_DIRNAME, WORKSPACE_STATE_FILENAME } from "../../canon/paths.js";

export interface SystemPathPromptOptions {
  stateDir: string;
  configFile: string;
  workspaceDir: string;
  publicUrl?: string;
  toolsDir?: string;
  showPersistenceNote?: boolean;
}

export interface SystemPathPromptSections {
  /** Host-wide paths that are identical for every agent on the instance. */
  shared: string;
  /** The current agent's workspace path and workspace layout. */
  agentSpecific: string;
}

/** Build cache-ordered system-path guidance without reading process state. */
export function buildSystemPathPromptSections(options: SystemPathPromptOptions): SystemPathPromptSections {
  const { stateDir, configFile, workspaceDir } = options;
  // Spelling-aware, and asking the real question: does the config file LIVE
  // in the state dir? The old test compared the whole path against a
  // hardcoded `<stateDir>/openclaw.json`, so it answered "explicit override"
  // for every host on the Easy config filename, and for every host whose two
  // sides spelled the config home differently -- telling the agent its config
  // was somewhere it is not. `realpath: false` keeps this section pure: it
  // builds prompt text and must not touch the disk.
  const configLivesInState = isSamePath(nodePath.dirname(configFile), stateDir, {
    realpath: false,
  });
  // The config file's own name, not a literal. Both lines below named
  // `openclaw.json` outright, so on an install whose config is `easy.json` the
  // prompt told the agent to avoid a file that is not there and listed a state
  // dir entry that does not exist -- while the line beneath it printed the real
  // path. On an install that really is `openclaw.json` the bytes are the same.
  const configFileName = nodePath.basename(configFile);
  const sharedLines = [
    "## System paths",
    "",
    `State dir (gateway runtime; read freely; do NOT write \`${configFileName}\` directly, use \`site_admin\` action=\`update_config\` or \`update_agent\`): \`${stateDir}\``,
    `  ${configFileName} (gateway config), agents/ (per-agent runtime state), config-backups/ (atomic .bak ring), engram/ (platform memory), services.json (registered services), models.json (auto), jobs/ (flow runs)`,
    "",
    `Config file (single source of truth, ${configLivesInState ? "lives inside the state dir above" : "explicit override via EASY_CONFIG_PATH"}): \`${configFile}\``,
    "Keep runtime state in the State directory, your own files in the Workspace directory, and skills or credentials in their platform-managed locations. If a required file is missing, check its old location once, recover and verify it in the resolved location, then remove the old copy; never keep using a legacy path, and preserve the old copy if recovery is uncertain.",
  ];

  if (options.showPersistenceNote) {
    const toolsDir = options.toolsDir ?? `${stateDir}/tools`;
    sharedLines.push(
      "",
      "## What survives a restart",
      "Only the following locations persist across restarts and redeploys:",
      "  - the State directory (and the Config file inside it): config, agents, engram and jobs",
      "  - your agent Workspace directory, shown in the agent-specific section below",
      "  - platform-managed skill and credential locations; use their tools and resolved paths rather than guessing a directory",
      `  - the tools directory \`${toolsDir}\`: tools you install survive too (\`npm i -g\`, \`pnpm add -g\`, \`pip install\`, \`pipx install\`, \`uv tool install\`, or a binary placed in \`${toolsDir}/bin\`; these managers and your PATH already point here)`,
      "Everything else is temporary scratch space and is wiped on every restart: the home directory (including `~/.config`), app code, `/tmp`, the legacy `/data/tools`, and anything installed or saved outside the persistent locations above.",
      `Install durable tools into \`${toolsDir}\`, and keep files you need under the State or Workspace directory.`,
      "Do not use `sudo` or `apt-get` to install software. You do not have sudo, and those changes land on the ephemeral image layer. Use the supplied package managers, which are already wired to the tools directory.",
    );
  }

  if (options.publicUrl) {
    sharedLines.push(
      `Public UI base URL: \`${options.publicUrl}\` (prepend it to relative UI routes such as \`/jobs/<id>\` when linking from non-webchat channels)`,
    );
  }

  return {
    shared: sharedLines.join("\n"),
    agentSpecific: [
      "## Agent workspace",
      "",
      `Workspace dir (your own files; free to read and write with \`write\`/\`edit\`): \`${workspaceDir}\``,
      `  ROLE.md (your identity), USER.md (operator profile), AGENTS.md (extra system prompt for you), engram/ or memory/ (your notes), flows/ (flowdown definitions), ${WORKSPACE_STATE_DIRNAME}/${WORKSPACE_STATE_FILENAME} (workspace metadata)`,
    ].join("\n"),
  };
}

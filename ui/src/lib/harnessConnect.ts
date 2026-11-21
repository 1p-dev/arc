/**
 * How a coding harness connects to this instance's `/mcp` endpoint with a
 * harness key (private-repo/1p/plans/easy-mcp/PLAN.md, "Keys and contacts"), and the
 * prompts that have it set itself up. One module for every place that shows
 * them: the MCP page and the API keys MCP tab, with the real key once the page
 * holds one and `<your key>` until then.
 *
 * Each harness follows its own documentation as of 2026-09-23:
 * - Claude Code: `claude mcp add --transport http <name> <url> --header ...
 *   --scope user`, kept in ~/.claude.json for every project; `/mcp` shows it
 *   (code.claude.com/docs/en/mcp).
 * - Codex: a `[mcp_servers.<name>]` table in ~/.codex/config.toml with `url`
 *   and a static `http_headers` map; a restart loads it and `/mcp` lists it
 *   (learn.chatgpt.com/docs/extend/mcp). `codex mcp add` reads a key only from
 *   an environment variable that must stay set wherever Codex starts, so the
 *   file is the way that keeps working.
 * - Cursor: an `mcpServers` entry with `url` and `headers` in
 *   ~/.cursor/mcp.json (cursor.com/docs/context/mcp).
 * - VS Code: a `servers` entry with `type: "http"`, `url` and `headers` in the
 *   user profile's mcp.json, which `code --add-mcp` also writes; VS Code asks
 *   to trust a server when it first starts
 *   (code.visualstudio.com/docs/agents/reference/mcp-configuration).
 * - Any other client: the common `mcpServers` shape with `type: "http"`. A
 *   client that runs only local (stdio) servers bridges with `mcp-remote`
 *   (private-repo/1p/plans/easy-mcp/PLAN.md, decision 10), whose README puts the header
 *   in `env` because some clients mangle spaces inside `args`. Player One ships no
 *   stdio package of its own.
 *
 * No `@/` imports: the runtime's parity test loads this file by path.
 */

import { MCP_SETUP_TOOL } from "./mcpTools";

/** The MCP page, where a harness is connected. */
export const MCP_PAGE_PATH = "/admin/mcp";

/** Where harness keys are listed and revoked: the MCP tab of API keys. */
export const HARNESS_KEYS_PATH = "/admin/api-keys/mcp";

/** The name each harness files the server under. */
export const HARNESS_SERVER_NAME = "player-one";

/** What stands for the key wherever the page holds no key yet. */
export const HARNESS_KEY_PLACEHOLDER = "<your key>";

/** The one address every harness connects to. */
export function mcpEndpointUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/mcp`;
}

/**
 * The harnesses the page offers: a coding harness Arc also runs goes by the runtime's routing name for it (`claude`,
 * `codex`) and its name there, pinned by `runtime/src/canon/harnesses/harnesses.ui-parity.test.ts`; the others are MCP
 * clients Arc does not run.
 */
export type HarnessId = "claude" | "codex" | "cursor" | "vscode" | "other";

/** A command or a piece of config, with where it goes. */
export type HarnessSnippet = {
  label: string;
  /** Where it goes, and anything to do after. */
  where: string;
  text: string;
};

type HarnessSpec = {
  id: HarnessId;
  label: string;
  /** How the harness adds the server itself, for the agent prompt. */
  addYourself: (url: string, authorization: string) => string;
  /** The same, by hand. */
  addByHand: (url: string, authorization: string) => HarnessSnippet[];
  /** What the operator may have to do before a newly added server loads. */
  toLoad: string;
  /** The harness in a sentence, and as `setup` names it when it says where the skill goes. */
  called: string;
};

const json = (value: unknown) => JSON.stringify(value, null, 2);

function claudeCodeCommand(url: string, authorization: string): string {
  return `claude mcp add --transport http ${HARNESS_SERVER_NAME} ${url} --header "Authorization: ${authorization}" --scope user`;
}

function codexConfig(url: string, authorization: string): string {
  return [`[mcp_servers.${HARNESS_SERVER_NAME}]`, `url = "${url}"`, `http_headers = { Authorization = "${authorization}" }`].join(
    "\n",
  );
}

function cursorConfig(url: string, authorization: string): string {
  return json({ mcpServers: { [HARNESS_SERVER_NAME]: { url, headers: { Authorization: authorization } } } });
}

function vsCodeServer(url: string, authorization: string) {
  return { type: "http", url, headers: { Authorization: authorization } };
}

function httpClientConfig(url: string, authorization: string): string {
  return json({ mcpServers: { [HARNESS_SERVER_NAME]: { type: "http", url, headers: { Authorization: authorization } } } });
}

function mcpRemoteCommand(url: string, authorization: string): string {
  return `npx mcp-remote ${url} --header "Authorization: ${authorization}"`;
}

/** The harnesses the page offers, in its order: Claude Code first, and the default. */
const HARNESS_SPECS: readonly HarnessSpec[] = [
  {
    id: "claude",
    label: "Claude Code",
    addYourself: (url, authorization) =>
      [
        "Run this in a terminal:",
        claudeCodeCommand(url, authorization),
        `If a server called ${HARNESS_SERVER_NAME} is already there, remove it first with: claude mcp remove ${HARNESS_SERVER_NAME} --scope user`,
      ].join("\n"),
    addByHand: (url, authorization) => [
      {
        label: "Claude Code",
        where: "Run in a terminal, then restart Claude Code if it is open.",
        text: claudeCodeCommand(url, authorization),
      },
    ],
    toLoad: "restart Claude Code, for example with claude --continue, and check that /mcp shows player-one connected",
    called: "Claude Code",
  },
  {
    id: "codex",
    label: "Codex",
    addYourself: (url, authorization) =>
      [
        `Add this to ~/.codex/config.toml, replacing any [mcp_servers.${HARNESS_SERVER_NAME}] table already there:`,
        codexConfig(url, authorization),
      ].join("\n"),
    addByHand: (url, authorization) => [
      { label: "Codex", where: "Add to ~/.codex/config.toml, then restart Codex.", text: codexConfig(url, authorization) },
    ],
    toLoad: "restart Codex, for example with codex resume --last, and check that /mcp lists player-one",
    called: "Codex",
  },
  {
    id: "cursor",
    label: "Cursor",
    addYourself: (url, authorization) =>
      [
        `Add this server to ~/.cursor/mcp.json, keeping any servers already there and replacing one called ${HARNESS_SERVER_NAME}:`,
        cursorConfig(url, authorization),
      ].join("\n"),
    addByHand: (url, authorization) => [
      {
        label: "Cursor",
        where: "Add to ~/.cursor/mcp.json, keeping any servers already there.",
        text: cursorConfig(url, authorization),
      },
    ],
    toLoad: "open Cursor Settings, check that player-one is switched on under MCP, and start a new chat",
    called: "Cursor",
  },
  {
    id: "vscode",
    label: "VS Code",
    addYourself: (url, authorization) =>
      [
        "Run this in a terminal, which adds the server to my VS Code user profile:",
        `code --add-mcp '${JSON.stringify({ name: HARNESS_SERVER_NAME, ...vsCodeServer(url, authorization) })}'`,
        "If you cannot, add the same server to my user mcp.json instead.",
      ].join("\n"),
    addByHand: (url, authorization) => [
      {
        label: "VS Code",
        where: "Add to your user mcp.json (Command Palette: MCP: Open User Configuration), then trust the server when VS Code asks.",
        text: json({ servers: { [HARNESS_SERVER_NAME]: vsCodeServer(url, authorization) } }),
      },
    ],
    toLoad: "trust the player-one server when VS Code asks, or start it from MCP: List Servers in the Command Palette",
    called: "VS Code",
  },
  {
    id: "other",
    label: "Other",
    addYourself: (url, authorization) =>
      [
        "Add Player One to your MCP settings as a remote server over HTTP:",
        httpClientConfig(url, authorization),
        "If you can run only local (stdio) servers, use this command as the server instead. It needs Node.js:",
        mcpRemoteCommand(url, authorization),
      ].join("\n"),
    addByHand: (url, authorization) => [
      {
        label: "Any MCP client",
        where: "In the client's MCP settings, for one that connects over HTTP.",
        text: httpClientConfig(url, authorization),
      },
      {
        label: "Local-only clients",
        where: "For a client that runs only local (stdio) servers: have it run this command. It needs Node.js.",
        text: mcpRemoteCommand(url, authorization),
      },
    ],
    toLoad: "restart your client, or reload its MCP servers",
    called: "your harness",
  },
];

/** The harness selector's choices, in order. */
export const HARNESSES: ReadonlyArray<{ id: HarnessId; label: string; called: string }> = HARNESS_SPECS.map(
  ({ id, label, called }) => ({ id, label, called }),
);

/** The harness the page starts on. */
export const DEFAULT_HARNESS: HarnessId = "claude";

function spec(harness: HarnessId): HarnessSpec {
  return HARNESS_SPECS.find((entry) => entry.id === harness) ?? HARNESS_SPECS[0];
}

function authorizationFor(key: string | null): string {
  return `Bearer ${key ?? HARNESS_KEY_PLACEHOLDER}`;
}

/** The command or config that adds Player One to one harness, by hand. */
export function harnessAddByHand(harness: HarnessId, origin: string, key: string | null): HarnessSnippet[] {
  return spec(harness).addByHand(mcpEndpointUrl(origin), authorizationFor(key));
}

/**
 * The one prompt that has a harness do everything itself: add Player One's server to
 * its own settings with the real address and key, say what the operator must
 * do for the new server to load, then call `setup`, save the skill where it
 * says, and say what it can do. With no key yet it carries `<your key>` and
 * has the harness ask for the key before it adds anything.
 */
export function harnessAgentPrompt(harness: HarnessId, origin: string, key: string | null): string {
  const entry = spec(harness);
  return [
    "Connect yourself to my Player One instance and set yourself up, doing each step yourself.",
    "",
    "1. Add Player One's MCP server to your user settings, not this project's files, so the key is never committed.",
    ...(key ? [] : [`Where it says ${HARNESS_KEY_PLACEHOLDER}, ask me for my Player One key first.`]),
    entry.addYourself(mcpEndpointUrl(origin), authorizationFor(key)),
    "",
    `2. If you cannot use the ${HARNESS_SERVER_NAME} server's tools yet, tell me exactly what to do to load it (${entry.toLoad}), then stop. When I say it is loaded, carry on from step 3.`,
    `3. Call the ${MCP_SETUP_TOOL} tool on the ${HARNESS_SERVER_NAME} server. Save the Player One skill it returns, unchanged, where it says for ${entry.called}.`,
    "4. Tell me in a line or two what you can do in Player One.",
    "",
    "The key is a secret: keep it in that one setting, and do not repeat it or save it anywhere else.",
    `Later, when Player One's server instructions name a newer skill version than the one you saved, call ${MCP_SETUP_TOOL} again and replace your copy. When I ask you to connect to Player One and watch, keep an eye on your inbox there and answer in the same chat.`,
  ].join("\n");
}

/**
 * The short prompt for after the server is added by hand. It holds no key
 * (the key is already in the harness's MCP settings), names the key only when
 * the page knows which key is meant, and has the harness do the rest itself:
 * call `setup`, save the skill where it says, and say what it can do. The same
 * words cover an update, so the harness keeps itself current (operator,
 * 2026-09-23).
 */
export function harnessSetupPrompt(origin: string, keyLabel?: string): string {
  const label = keyLabel?.trim();
  return [
    `You are connected to my Player One instance at ${mcpEndpointUrl(origin)}, as the MCP server "${HARNESS_SERVER_NAME}"${label ? `, with the key "${label}"` : ""}.`,
    `1. Call the ${MCP_SETUP_TOOL} tool on that server. Save the Player One skill it returns, unchanged, where it says for your harness.`,
    "2. Tell me in a line or two what you can do in Player One.",
    `Later, when Player One's server instructions name a newer skill version than the one you saved, call ${MCP_SETUP_TOOL} again and replace your copy. When I ask you to connect to Player One and watch, keep an eye on your inbox there and answer in the same chat.`,
  ].join("\n");
}

/** The line to paste when the operator wants the harness to watch Player One. */
export const HARNESS_WATCH_PROMPT = "Connect to Player One and watch your inbox; take up what arrives and answer in the same chat.";

export type HarnessConnectLine = {
  harness: string;
  /** Where the line goes, when it is not a command to run. */
  where: string;
  line: string;
};

/** Every harness's by-hand setup in one flat list, in the selector's order. */
export function harnessConnectLines(origin: string, token: string): HarnessConnectLine[] {
  return HARNESS_SPECS.flatMap((entry) =>
    entry
      .addByHand(mcpEndpointUrl(origin), `Bearer ${token}`)
      .map((snippet) => ({ harness: snippet.label, where: snippet.where, line: snippet.text })),
  );
}

/**
 * The config for a client that runs only local (stdio) servers, such as
 * Claude Desktop: `mcp-remote` bridges it to the HTTP endpoint. The header
 * travels in `env` with no space after the colon, as mcp-remote's README
 * advises, because some clients split `args` on spaces.
 */
export function harnessStdioConfig(origin: string, key: string | null): string {
  return json({
    mcpServers: {
      [HARNESS_SERVER_NAME]: {
        command: "npx",
        args: ["mcp-remote", mcpEndpointUrl(origin), "--header", "Authorization:${AUTH_HEADER}"],
        env: { AUTH_HEADER: authorizationFor(key) },
      },
    },
  });
}

/**
 * Where each harness keeps the Player One skill, for saving it by hand. A copy of
 * `HARNESS_SKILL_LOCATIONS` in runtime/src/mcp-server/harness-skill.ts, which
 * the `setup` tool gives a harness; the parity test pins the two.
 */
export const HARNESS_SKILL_LOCATIONS: ReadonlyArray<{ harness: string; user: string; project: string }> = [
  { harness: "Claude Code", user: "~/.claude/skills/player-one/SKILL.md", project: ".claude/skills/player-one/SKILL.md" },
  { harness: "Codex", user: "~/.agents/skills/player-one/SKILL.md", project: ".agents/skills/player-one/SKILL.md" },
  { harness: "Cursor", user: "~/.cursor/skills/player-one/SKILL.md", project: ".cursor/skills/player-one/SKILL.md" },
  { harness: "VS Code", user: "~/.copilot/skills/player-one/SKILL.md", project: ".github/skills/player-one/SKILL.md" },
  {
    harness: "Any other harness that reads Agent Skills",
    user: "~/.agents/skills/player-one/SKILL.md",
    project: ".agents/skills/player-one/SKILL.md",
  },
];

/** For a harness with no skills at all. */
export const HARNESS_SKILL_FALLBACK =
  "A harness without skills keeps the text in its standing instructions instead, such as AGENTS.md or its rules.";

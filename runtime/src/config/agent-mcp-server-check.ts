import path from "node:path";
import { claudeCodeScrubsEnvName } from "../acp/control-plane/harness-mcp-servers.js";
import { isWithin } from "../canon/paths.js";
import { isExecAffectingEnvVarName } from "../infra/host-env-security.js";
import { TOKEN_SHAPE_PATTERNS } from "../logging/redact.js";
import { findVaultReferenceTokens } from "../vault/agent-exec-use.js";
import { namesSecretBearingFile } from "../workspaces/protected-names.js";
import { mcpServerKind, mcpServerSecretPlacementRefusal, mcpServerVaultItems } from "./mcp-selection.js";
import type { McpServerKind } from "./types.mcp.js";

/**
 * What a harness agent may add as an MCP server of its own (harness agents
 * plan, decision 13), checked once here for the tool that asks, the card that
 * puts it to the operator and the apply that writes it, so all three hold the
 * same rule. Pure: the agent's home and the registry's names come in.
 *
 * - **Shape.** A local server is `command`, `args` and `env`; a remote one
 *   `url` and `headers`. Nothing else: a working folder, signed requests and
 *   residency are the operator's registry's, never an agent's own entry.
 * - **Size.** A name of 64 characters, 32 arguments, 32 variables or 16
 *   headers, short values, 16 KiB in all (`AGENT_MCP_SERVER_LIMITS`).
 * - **What runs.** A local server starts through a package launcher
 *   (`AGENT_MCP_LOCAL_COMMANDS`), never a path or a shell, and the launcher is
 *   given none of its own options that run a command line
 *   (`LAUNCHER_SHELL_OPTIONS`) and no variable that changes which program runs
 *   or what it loads (`PATH`, `NODE_OPTIONS`, `LD_*`: `isExecAffectingEnvVarName`):
 *   anything else is for the operator to put in the registry.
 * - **Paths.** An argument or value that names a path names one inside the
 *   agent's own home, and never a file that carries secrets (`.env`, `.ssh`,
 *   `.git`, `.npmrc`); `~`, a way out of the home and encoded traversal are
 *   refused.
 * - **Keys.** Only as `vault:{id}`, only where the server is handed a value
 *   (`mcpServerSecretPlacementRefusal`), and never as a literal: a value shaped
 *   like a credential (`TOKEN_SHAPE_PATTERNS`), or a literal under a name that
 *   reads as one (a variable, a header or a url's query), is refused. A server
 *   holding a reference goes to the operator first (`vaultItems`).
 */

export const AGENT_MCP_SERVER_LIMITS = {
  /** Servers one agent may hold of its own. */
  servers: 16,
  nameChars: 64,
  args: 32,
  argChars: 1024,
  envPairs: 32,
  headers: 16,
  valueChars: 4096,
  urlChars: 2048,
  /** The whole entry, as JSON. */
  entryBytes: 16 * 1024,
} as const;

/** The package launchers an agent's own local server may start with. */
export const AGENT_MCP_LOCAL_COMMANDS: readonly string[] = ["npx", "uvx", "bunx"];

/**
 * A launcher's own options, before the package it runs, that run a command
 * line instead of a package (`npx -c`, `npx --call`) or change the shell or
 * node it runs under. Refused anywhere in the arguments: a package that takes
 * one of these as its own is the operator's to add to the registry.
 */
const LAUNCHER_SHELL_OPTIONS: ReadonlySet<string> = new Set([
  "-c",
  "--call",
  "--shell",
  "--script-shell",
  "--node-options",
  "--node-arg",
]);

/** The name Arc's own MCP has in a harness's list, which no server of an agent's may take. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(["player-one"]);

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/u;
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
]);
/** A control character (C0 or DEL), which no argument, name or value of a server needs. */
function holdsControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}
/** An encoded dot, slash, backslash or percent: the last is how a double encoding starts (`%252e`). */
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c|25)/iu;
const TOKEN_SHAPES: readonly RegExp[] = TOKEN_SHAPE_PATTERNS.map((pattern) => new RegExp(pattern, "u"));

export type AgentMcpServerCheck =
  | {
      ok: true;
      name: string;
      kind: McpServerKind;
      /** The entry as stored and given to the harness: only the fields its kind takes. */
      entry: Record<string, unknown>;
      /** The Vault items it names, which make it the operator's to say yes to. */
      vaultItems: string[];
    }
  | { ok: false; reason: string };

const refuse = (reason: string): AgentMcpServerCheck => ({ ok: false, reason });

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function holdsCredentialShape(text: string): boolean {
  return TOKEN_SHAPES.some((shape) => shape.test(text));
}

/** Why a text that names a path is out of bounds, or undefined when it names none or one inside the home. */
function pathRefusal(text: string, home: string): string | undefined {
  for (const part of text.includes("=") ? [text, text.slice(text.indexOf("=") + 1)] : [text]) {
    if (ENCODED_TRAVERSAL.test(part)) {
      return "it holds an encoded path separator, dot or percent";
    }
    if (part.includes("\\")) {
      return "it holds a backslash path";
    }
    if (part.startsWith("~")) {
      return "it names a path under the user's home; name one inside your own home";
    }
    // A bare relative name (`.env`, `site/.env`) resolves inside the home but may still name a file that carries secrets.
    const looksLikePath =
      part.startsWith("/") || part.startsWith("./") || part.startsWith("../") || part.split("/").includes("..");
    if (!looksLikePath) {
      if (namesSecretBearingFile(part)) {
        return "it names a file that carries secrets";
      }
      continue;
    }
    // Lexically, as the harness's own folder is held (`agents/agent-harness/start-target.ts`): a `..` is never forgiven.
    const resolved = path.resolve(home, part);
    if (!isWithin(home, resolved, { realpath: false })) {
      return "it names a path outside your home";
    }
    if (namesSecretBearingFile(path.relative(home, resolved))) {
      return "it names a file that carries secrets";
    }
  }
  return undefined;
}

/** Each value of a name/value record, checked: a key only as a reference, never a literal. */
function pairsRefusal(
  record: unknown,
  options: {
    what: "env" | "headers";
    max: number;
    home?: string;
    credentialName: (name: string) => boolean;
    /** A name this record may not set at all, with why. */
    refusedName?: (name: string) => string | undefined;
  },
): string | undefined {
  if (record === undefined) {
    return undefined;
  }
  if (!isRecord(record)) {
    return `${options.what} is an object of names to values`;
  }
  const entries = Object.entries(record);
  if (entries.length > options.max) {
    return `${options.what} holds at most ${options.max} entries`;
  }
  for (const [name, raw] of entries) {
    const nameOk = options.what === "env" ? ENV_NAME.test(name) : HEADER_NAME.test(name);
    if (!nameOk) {
      return `${options.what} has a name that is not one: ${JSON.stringify(name.slice(0, 40))}`;
    }
    const refusedName = options.refusedName?.(name);
    if (refusedName) {
      return `${options.what}.${name} ${refusedName}`;
    }
    if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
      return `${options.what}.${name} is a string, a number or a boolean`;
    }
    const value = String(raw);
    if (value.length > AGENT_MCP_SERVER_LIMITS.valueChars || holdsControl(value)) {
      return `${options.what}.${name} is too long or holds a control character`;
    }
    const refs = findVaultReferenceTokens(value);
    const literal = refs.reduce((rest, ref) => rest.split(ref.token).join(""), value);
    if (holdsCredentialShape(literal) || (refs.length === 0 && options.credentialName(name) && literal.trim())) {
      return `${options.what}.${name} holds a key as a literal: put the key in the Vault and write it as vault:{id}`;
    }
    const where = options.home ? pathRefusal(literal, options.home) : undefined;
    if (where) {
      return `${options.what}.${name}: ${where}`;
    }
  }
  return undefined;
}

function localRefusal(server: Record<string, unknown>, home: string): string | undefined {
  const command = server.command;
  if (typeof command !== "string" || !AGENT_MCP_LOCAL_COMMANDS.includes(command)) {
    return `a server of your own starts with ${AGENT_MCP_LOCAL_COMMANDS.join(", ")}; for any other command, ask the operator to add it to the registry`;
  }
  const args = server.args ?? [];
  if (!Array.isArray(args) || args.length > AGENT_MCP_SERVER_LIMITS.args) {
    return `args is a list of at most ${AGENT_MCP_SERVER_LIMITS.args} strings`;
  }
  // Anywhere in the list, since a launcher option that takes a value (`npx -p <pkg> -c ...`) hides where its own end.
  const shellOption = args
    .map((arg) => String(arg).split("=")[0] ?? "")
    .find((option) => LAUNCHER_SHELL_OPTIONS.has(option));
  if (shellOption) {
    return `${command} ${shellOption} runs a command line, not a package: name the package to run, or ask the operator to add it to the registry`;
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.length > AGENT_MCP_SERVER_LIMITS.argChars || holdsControl(arg)) {
      return "each argument is a short string with no control character";
    }
    if (holdsCredentialShape(arg)) {
      return "an argument holds a key: a key goes in env, as vault:{id}";
    }
    const where = pathRefusal(arg, home);
    if (where) {
      return `an argument: ${where}`;
    }
  }
  return pairsRefusal(server.env, {
    what: "env",
    max: AGENT_MCP_SERVER_LIMITS.envPairs,
    home,
    credentialName: claudeCodeScrubsEnvName,
    // PATH would find another program under the launcher's name, and the rest change what the launcher runs.
    refusedName: (name) =>
      isExecAffectingEnvVarName(name)
        ? "changes which program runs or what it loads, so a server of your own may not set it"
        : undefined,
  });
}

function remoteRefusal(server: Record<string, unknown>): string | undefined {
  const raw = String(server.url);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "url is not a URL";
  }
  if (raw.length > AGENT_MCP_SERVER_LIMITS.urlChars || url.protocol !== "https:") {
    return "url is an https address of at most 2048 characters";
  }
  const credentialQuery = [...url.searchParams.keys()].some(
    (name) => claudeCodeScrubsEnvName(name) || CREDENTIAL_HEADERS.has(name.toLowerCase()),
  );
  if (url.username || url.password || credentialQuery || holdsCredentialShape(raw)) {
    return "url carries a credential: put it in a header, as vault:{id}";
  }
  return pairsRefusal(server.headers, {
    what: "headers",
    max: AGENT_MCP_SERVER_LIMITS.headers,
    credentialName: (name) => CREDENTIAL_HEADERS.has(name.toLowerCase()) || claudeCodeScrubsEnvName(name),
  });
}

/**
 * Whether a server entry carries a credential in its `url` (userinfo, a credential-named query key, a token's
 * shape) or its `args` (a token's shape), by the rules an agent's own server is refused by. The harness rules read
 * a registry server that does as the operator's to give (`agents/harness-permissions/mcp-servers.ts`).
 */
export function mcpServerCarriesCredential(server: Readonly<Record<string, unknown>>): boolean {
  if (typeof server.url === "string") {
    if (holdsCredentialShape(server.url)) {
      return true;
    }
    try {
      const url = new URL(server.url);
      const credentialQuery = [...url.searchParams.keys()].some(
        (name) => claudeCodeScrubsEnvName(name) || CREDENTIAL_HEADERS.has(name.toLowerCase()),
      );
      if (url.username || url.password || credentialQuery) {
        return true;
      }
    } catch {
      // Not a URL: nothing in it reads as a credential beyond its shape, checked above.
    }
  }
  const args = Array.isArray(server.args) ? server.args : [];
  return args.some((arg) => typeof arg === "string" && holdsCredentialShape(arg));
}

/** An agent's own MCP server, checked; see the header for what is refused and why. */
export function checkAgentMcpServer(input: {
  name: unknown;
  server: unknown;
  /** The agent's own home (its workspace), the only place a path may name. */
  home: string;
  /** The registry's names, which an agent's own server may not take. */
  registryNames: ReadonlySet<string>;
}): AgentMcpServerCheck {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > AGENT_MCP_SERVER_LIMITS.nameChars || !NAME.test(name)) {
    return refuse(`name is 1 to ${AGENT_MCP_SERVER_LIMITS.nameChars} letters, digits, ., - and _`);
  }
  if (RESERVED_NAMES.has(name.toLowerCase()) || input.registryNames.has(name)) {
    return refuse(`${name} is taken: Arc's own MCP, or a server in the registry, has that name`);
  }
  if (!isRecord(input.server)) {
    return refuse("server is an object: command, args and env, or url and headers");
  }
  if (JSON.stringify(input.server).length > AGENT_MCP_SERVER_LIMITS.entryBytes) {
    return refuse(`the server's entry is over ${AGENT_MCP_SERVER_LIMITS.entryBytes / 1024} KiB`);
  }
  const kind = mcpServerKind(input.server);
  if (!kind) {
    return refuse("a server has a command (local) or a url (remote), not both and not neither");
  }
  const fields = kind === "local" ? ["command", "args", "env"] : ["url", "headers"];
  const extra = Object.keys(input.server).find((field) => !fields.includes(field));
  if (extra) {
    return refuse(`${extra} is not a field of a ${kind} server of your own: it takes ${fields.join(", ")}`);
  }
  const placement = mcpServerSecretPlacementRefusal(name, input.server);
  if (placement) {
    return refuse(placement);
  }
  const problem = kind === "local" ? localRefusal(input.server, input.home) : remoteRefusal(input.server);
  if (problem) {
    return refuse(problem);
  }
  const entry = Object.fromEntries(
    fields.flatMap((field) =>
      (input.server as Record<string, unknown>)[field] === undefined
        ? []
        : [[field, (input.server as Record<string, unknown>)[field]]],
    ),
  );
  const vaultItems = mcpServerVaultItems(entry);
  return { ok: true, name, kind, entry, vaultItems };
}

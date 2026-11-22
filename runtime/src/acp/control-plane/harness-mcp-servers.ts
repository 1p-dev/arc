/**
 * A harness agent's own MCP servers, in the form one ACP `session/new` takes
 * (harness agents plan, decision 13 and part 7; round contract 6).
 *
 * The agent's profile names servers from the one registry (`mcp.servers`,
 * through its `agent_harness` row's `mcpServers`); this turns that selection
 * into the servers its harness is given for one session, never into the
 * harness's own global config. Arc's own MCP is not here: the client adds it
 * itself, with the session's credential (`harness-mcp.ts`).
 *
 * KIND decides the form (`config/mcp-selection.ts`, `mcpServerKind`): a local
 * server is `{ name, command, args, env }` and runs where the harness runs, so
 * it must be installed there; a remote one is `{ type: "http", name, url,
 * headers }`.
 *
 * SECRETS are filled here, at session start, and only where the value is
 * handed to the server: a local server's `env` values and a remote server's
 * `headers` values (`vault:{id}`, as the harness agent, `fillRef`). The
 * selection already refused a reference anywhere else, so a filled value never
 * reaches argv, a log or the harness's own config. A reference that will not
 * fill (not granted, gone) drops its server with a notice; the literal is
 * never sent. This deliberately reverses acpx's rule against `env` on its
 * global `mcpServers` ("it exposes values to the ACP process"): the values go
 * to one session of one agent that was granted them.
 *
 * QUIRKS come from the harness's definition (`canon/harnesses`, `mcp.quirks`):
 * - `scrubs-credential-env-names` (Claude Code): a variable whose name looks
 *   like a credential is blanked on its way to the server
 *   (`claudeCodeScrubsEnvName`), so a local server that needs one would start
 *   with an empty value. It is dropped with a notice rather than started
 *   broken; a remote server's headers are sent as values and pass.
 * - `approves-tools-by-name` (Codex): its tools run only once approved by
 *   name, which the client's permission answer does, not the server's form.
 * - `refuses-session-stdio-servers` (GitHub Copilot CLI): its adapter refuses
 *   a local server in `session/new` and takes one only on its command line,
 *   where no filled value may go, so a local server is left out with a notice
 *   rather than sent to be refused unseen; a remote server passes.
 *
 * A server this cannot give the harness (it needs a working folder, or signs
 * its requests with this instance's identity) is dropped with a notice too.
 * Notices name the server and why, never a value.
 */

import type { HarnessMcpQuirk } from "../../canon/harnesses/types.js";
import type { ConfigMcpServers } from "../../config/mcp-config.js";
import { resolveMcpServerSelection, type SelectedMcpServer } from "../../config/mcp-selection.js";
import { findVaultReferenceTokens } from "../../vault/agent-exec-use.js";

export type AcpSessionMcpServer =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> };

export type HarnessSessionMcpServers = {
  servers: AcpSessionMcpServer[];
  /** One plain line per server left out, naming it and why; never a value. */
  notices: string[];
};

export type HarnessSessionMcpInput = {
  /** The registry (`mcp.servers`, normalized). */
  registry: ConfigMcpServers;
  /** The agent's selection, in its order. */
  names: readonly string[];
  /** The harness's MCP quirks, from its definition. */
  quirks: readonly HarnessMcpQuirk[];
  /** A Vault item's value, as the harness agent, or undefined when it may not have it. */
  fillRef: (itemId: string) => Promise<string | undefined>;
};

// Claude Code's own name rule (2.1.327) for the variables its
// CLAUDE_CODE_SUBPROCESS_ENV_SCRUB blanks: these anywhere in the name...
const SCRUBBED_ANYWHERE = /key|token|secret|password|passphrase|passwd|jwt|dsn|webhook|apikey/i;
// ...and these as a whole word, case-insensitive, camelCase split
// (`docs/technical/subsystems/machines.md`, "Claude Code on a paired computer").
const SCRUBBED_WORD = /^(auth|pass|pwd|creds?|credentials?|pat|cookies?)$/i;

/** Whether Claude Code blanks a variable of this name on its way to a server or a command. */
export function claudeCodeScrubsEnvName(name: string): boolean {
  if (SCRUBBED_ANYWHERE.test(name)) {
    return true;
  }
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .split(/[^A-Za-z0-9]+/)
    .some((word) => SCRUBBED_WORD.test(word));
}

/** A value with each `vault:{id}` in it filled, or undefined when one will not fill. */
async function filled(value: string, fillRef: HarnessSessionMcpInput["fillRef"]): Promise<string | undefined> {
  let out = value;
  for (const ref of findVaultReferenceTokens(value)) {
    const secret = await fillRef(ref.itemId);
    if (secret === undefined) {
      return undefined;
    }
    out = out.split(ref.token).join(secret);
  }
  return out;
}

/** A record of names to scalar values, as an ACP name/value list, filled; undefined when a reference will not fill. */
async function filledPairs(
  record: unknown,
  fillRef: HarnessSessionMcpInput["fillRef"],
): Promise<Array<{ name: string; value: string }> | undefined> {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return [];
  }
  const pairs: Array<{ name: string; value: string }> = [];
  for (const [name, raw] of Object.entries(record)) {
    if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
      continue;
    }
    const value = await filled(String(raw), fillRef);
    if (value === undefined) {
      return undefined;
    }
    pairs.push({ name, value });
  }
  return pairs;
}

type Translated = { ok: true; server: AcpSessionMcpServer } | { ok: false; notice: string };

async function translate(selected: SelectedMcpServer, input: HarnessSessionMcpInput): Promise<Translated> {
  const { name, kind, server } = selected;
  const refused = (why: string): Translated => ({ ok: false, notice: `The MCP server ${name} was left out: ${why}.` });
  if (kind === "local") {
    if (input.quirks.includes("refuses-session-stdio-servers")) {
      return refused(
        "its harness takes a local MCP server only on its command line, where no setting of the agent's goes; a remote server works",
      );
    }
    if (typeof server.cwd === "string" || typeof server.workingDirectory === "string") {
      return refused("it needs a working folder, which a harness's session cannot give a server");
    }
    const env = await filledPairs(server.env, input.fillRef);
    if (!env) {
      return refused("a key it needs is not granted to this agent, or is gone");
    }
    if (input.quirks.includes("scrubs-credential-env-names")) {
      const blanked = env.map((pair) => pair.name).filter(claudeCodeScrubsEnvName);
      if (blanked.length > 0) {
        return refused(
          `its harness blanks ${blanked.join(", ")}, so it would start without ${blanked.length === 1 ? "it" : "them"}`,
        );
      }
    }
    const args = Array.isArray(server.args) ? server.args.filter((arg): arg is string => typeof arg === "string") : [];
    return { ok: true, server: { name, command: String(server.command), args, env } };
  }
  if (server.auth !== undefined) {
    return refused("it signs its requests with this instance's identity, which a harness cannot do");
  }
  const headers = await filledPairs(server.headers, input.fillRef);
  if (!headers) {
    return refused("a key it needs is not granted to this agent, or is gone");
  }
  return { ok: true, server: { type: "http", name, url: String(server.url), headers } };
}

/**
 * The servers one session of a harness agent is given, in the order its
 * profile names them, and a notice for each left out. A name the registry
 * does not hold, or holds in a form no harness can take, is left out with a
 * notice; the rest of the selection still goes.
 */
export async function buildHarnessSessionMcpServers(input: HarnessSessionMcpInput): Promise<HarnessSessionMcpServers> {
  const servers: AcpSessionMcpServer[] = [];
  const notices: string[] = [];
  for (const name of new Set(input.names)) {
    const selection = resolveMcpServerSelection(input.registry, [name]);
    if (!selection.ok) {
      notices.push(`The MCP server ${name} was left out: ${selection.error}`);
      continue;
    }
    for (const selected of selection.servers) {
      const translated = await translate(selected, input);
      if (translated.ok) {
        servers.push(translated.server);
      } else {
        notices.push(translated.notice);
      }
    }
  }
  return { servers, notices };
}

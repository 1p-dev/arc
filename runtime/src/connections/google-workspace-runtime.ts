import { createHash } from "node:crypto";
import path from "node:path";
import { analyzeShellCommand } from "../infra/exec-approvals-analysis.js";
import { GOOGLE_WORKSPACE_API_TARGETS } from "./google-workspace-api-targets.js";
import { GMAIL_SETTINGS, type GoogleWorkspaceCapability } from "./google-workspace-config.js";
import { GOOGLE_WORKSPACE_BROKER_CONSUMER } from "./google-workspace-oauth.js";

export const GOOGLE_WORKSPACE_CONFIG_DIR_ENV = "GOOGLE_WORKSPACE_CLI_CONFIG_DIR";

export type GoogleWorkspaceConnectionContext = {
  itemId: string;
  consumer: string;
};

export type GoogleWorkspaceSchemaCommand = {
  target: string;
  resolveRefs: boolean;
};

export type GoogleWorkspaceApiCommand = {
  capability: GoogleWorkspaceCapability;
  access: "readonly" | "readwrite";
};

const GWS_SCHEMA_COMMAND_PATTERN =
  /^\s*gws[ \t]+schema[ \t]+([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,})(?:[ \t]+(--resolve-refs))?[ \t]*$/u;

const READ_ONLY_METHODS = new Set([
  "batchget",
  "download",
  "export",
  "get",
  "getiampolicy",
  // Directory's members.hasMember, a GET the read-only group scope covers.
  "hasmember",
  "list",
  "query",
  "search",
  "testiampermissions",
  // Gmail's settings getters, which the ordinary Gmail scopes can read.
  "getautoforwarding",
  "getimap",
  "getlanguage",
  "getpop",
  "getvacation",
]);

const READ_ONLY_COMPOSITES = new Set(["calendar:+agenda", "sheets:+read"]);

export function parseGoogleWorkspaceSchemaCommand(command: string): GoogleWorkspaceSchemaCommand | undefined {
  const match = command.match(GWS_SCHEMA_COMMAND_PATTERN);
  const target = match?.[1];
  if (!target) {
    return undefined;
  }
  return { target, resolveRefs: match[2] === "--resolve-refs" };
}

/** Resolve a direct GWS API command to the connection capability Player One owns. */
export function parseGoogleWorkspaceApiCommand(command: string): GoogleWorkspaceApiCommand | undefined {
  const analysis = analyzeShellCommand({ command, platform: "linux" });
  if (!analysis.ok || analysis.chains || analysis.segments.length !== 1) {
    return undefined;
  }
  const segment = analysis.segments[0];
  // Direct means the one command and nothing around it: no loop or
  // conditional, and no file redirected into or out of the connected run.
  if (!segment || segment.nested || segment.fileRedirects || path.posix.basename(segment.argv[0] ?? "") !== "gws") {
    return undefined;
  }
  const capability = segment.argv[1]?.trim().toLowerCase();
  if (!capability || !Object.hasOwn(GOOGLE_WORKSPACE_API_TARGETS, capability)) {
    return undefined;
  }

  const commandArgs = segment.argv.slice(2);
  const firstFlag = commandArgs.findIndex((value) => value.startsWith("-"));
  const positional = firstFlag === -1 ? commandArgs : commandArgs.slice(0, firstFlag);
  if (positional.length === 0) {
    return undefined;
  }

  const first = positional[0]?.toLowerCase();
  const method = positional.at(-1)?.toLowerCase();
  const access =
    first?.startsWith("+") && READ_ONLY_COMPOSITES.has(`${capability}:${first}`)
      ? "readonly"
      : first?.startsWith("+")
        ? "readwrite"
        : method && READ_ONLY_METHODS.has(method)
          ? "readonly"
          : "readwrite";
  // A write under Gmail's users.settings (a filter, the vacation reply) needs
  // the opt-in Gmail settings scope, so it is its own capability: the use check
  // then refuses it with the remedy before Google can answer with a bare 403.
  if (
    capability === GMAIL_SETTINGS.service &&
    access === "readwrite" &&
    first === "users" &&
    positional[1]?.toLowerCase() === "settings"
  ) {
    return { capability: GMAIL_SETTINGS.capability, access };
  }
  return { capability: capability as GoogleWorkspaceCapability, access };
}

export function isGoogleWorkspaceConnection(context: GoogleWorkspaceConnectionContext): boolean {
  return context.consumer === GOOGLE_WORKSPACE_BROKER_CONSUMER;
}

/** Resolve opaque, connection-scoped GWS state inside the isolated runtime home. */
export function resolveGoogleWorkspaceConfigDir(params: { homeDir: string; itemId: string }): string {
  const homeDir = path.posix.resolve(params.homeDir);
  if (homeDir === "/" || !homeDir.startsWith("/home/")) {
    throw new Error("Google Workspace runtime home is invalid");
  }
  const itemId = params.itemId.trim();
  if (!itemId) {
    throw new Error("Google Workspace connection ID is missing");
  }
  const connectionKey = createHash("sha256").update(itemId).digest("hex");
  return path.posix.join(homeDir, ".cache", "player-one", "gws", connectionKey);
}

export function applyGoogleWorkspaceConnectionEnvironment(params: {
  env: Record<string, string>;
  homeDir: string;
  connection: GoogleWorkspaceConnectionContext;
}): Record<string, string> {
  if (!isGoogleWorkspaceConnection(params.connection)) {
    return { ...params.env };
  }
  return {
    ...params.env,
    [GOOGLE_WORKSPACE_CONFIG_DIR_ENV]: resolveGoogleWorkspaceConfigDir({
      homeDir: params.homeDir,
      itemId: params.connection.itemId,
    }),
  };
}

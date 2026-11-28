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

/**
 * The gws service spellings that carry a version override, and the capability
 * each one reaches. gws 0.22 has no `admin` service: it reaches the Admin SDK
 * APIs other than Reports only through the Reports alias with a version
 * override, as `gws admin-reports:directory_v1 ...` or
 * `gws admin-reports --api-version directory_v1 ...` (googleworkspace/cli#473).
 * Any other override is refused, so a version flag cannot point a granted
 * service at a different API.
 */
const VERSIONED_GWS_SERVICES: Readonly<Record<string, GoogleWorkspaceCapability>> = {
  "admin-reports:directory_v1": "admin",
  "reports:directory_v1": "admin",
  "admin-reports:datatransfer_v1": "admin-datatransfer",
  "reports:datatransfer_v1": "admin-datatransfer",
  "admin-reports:reports_v1": "admin-reports",
  "reports:reports_v1": "admin-reports",
};

/** gws's other name for a service, with no version override. */
const GWS_SERVICE_ALIASES: Readonly<Record<string, GoogleWorkspaceCapability>> = {
  reports: "admin-reports",
};

/**
 * Capabilities on the Google Workspace connection that the installed gws CLI
 * (0.22.5) does not register and refuses with "Unknown service". Agents reach
 * them through `connections` `request` or `use` instead of `exec` + `gws`.
 */
const NON_GWS_CAPABILITIES = new Set<string>(["youtube"]);

const API_VERSION_FLAG = "--api-version";

/**
 * The capability a gws command's service names, with the version override
 * taken out of its arguments. gws reads the override from `service:version` or
 * from `--api-version <version>` anywhere in the command; a command with both,
 * with the flag twice or in its `=` form, is refused rather than guessed at.
 */
function resolveGwsService(
  args: readonly string[],
): { capability: GoogleWorkspaceCapability; commandArgs: string[] } | undefined {
  const [serviceArg, ...rest] = args;
  // gws matches the version exactly; the name is lowercased like every other service here.
  const [rawName, inlineVersion, ...extra] = (serviceArg ?? "").trim().split(":");
  const name = rawName?.toLowerCase();
  if (!name || extra.length > 0 || inlineVersion === "") {
    return undefined;
  }
  if (rest.some((value) => value.startsWith(`${API_VERSION_FLAG}=`))) {
    return undefined;
  }
  const flagAt = rest.flatMap((value, index) => (value === API_VERSION_FLAG ? [index] : []));
  if (flagAt.length > 1 || (flagAt.length === 1 && (inlineVersion !== undefined || flagAt[0] + 1 >= rest.length))) {
    return undefined;
  }
  const version = flagAt.length === 1 ? rest[flagAt[0] + 1] : inlineVersion;
  const commandArgs =
    flagAt.length === 1 ? rest.filter((_, index) => index !== flagAt[0] && index !== flagAt[0] + 1) : rest;
  if (version !== undefined) {
    const capability = VERSIONED_GWS_SERVICES[`${name}:${version}`];
    return Object.hasOwn(VERSIONED_GWS_SERVICES, `${name}:${version}`) && capability
      ? { capability, commandArgs }
      : undefined;
  }
  if (Object.hasOwn(GWS_SERVICE_ALIASES, name)) {
    return { capability: GWS_SERVICE_ALIASES[name], commandArgs };
  }
  return Object.hasOwn(GOOGLE_WORKSPACE_API_TARGETS, name) && !NON_GWS_CAPABILITIES.has(name)
    ? { capability: name as GoogleWorkspaceCapability, commandArgs }
    : undefined;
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
  const service = resolveGwsService(segment.argv.slice(1));
  if (!service) {
    return undefined;
  }
  const { capability, commandArgs } = service;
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
  return { capability, access };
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

import { createHash } from "node:crypto";
import path from "node:path";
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

const GWS_SCHEMA_COMMAND_PATTERN =
  /^\s*gws[ \t]+schema[ \t]+([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,})(?:[ \t]+(--resolve-refs))?[ \t]*$/u;

const CONNECTED_SCHEMA_SCRIPT = String.raw`
const { readdirSync, readFileSync } = require("node:fs");
const { basename, join } = require("node:path");

const target = process.argv[1];
const configDir = process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR;
const parts = target.split(".");
const service = parts[0];
const resources = parts.slice(1, -1);
const methodName = parts.at(-1);

function findMethod(doc) {
  let level = doc.resources;
  let resource;
  for (const name of resources) {
    resource = level && level[name];
    if (!resource) return undefined;
    level = resource.resources;
  }
  return resource && resource.methods && resource.methods[methodName];
}

function score(doc, file) {
  let value = 0;
  if (doc.name === service) value += 8;
  if (typeof doc.id === "string" && doc.id.split(":")[0] === service) value += 4;
  if (basename(file).startsWith(service + "_")) value += 2;
  return value;
}

let candidates = [];
try {
  const cacheDir = join(configDir, "cache");
  for (const name of readdirSync(cacheDir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(cacheDir, name);
    try {
      const doc = JSON.parse(readFileSync(file, "utf8"));
      const method = findMethod(doc);
      if (method) candidates.push({ doc, method, file, score: score(doc, file) });
    } catch {}
  }
} catch {
  candidates = [];
}
candidates.sort((left, right) => right.score - left.score);
const selected = candidates[0];
const doc = selected && selected.doc;
const method = selected && selected.method;
const baseUrl = doc && (doc.baseUrl || (doc.rootUrl && doc.servicePath && doc.rootUrl + doc.servicePath));
if (!baseUrl || !method) {
  process.stderr.write("Easy could not resolve the Google API destination from Discovery.\n");
  process.exit(1);
}

let parsed;
try {
  parsed = new URL(baseUrl);
} catch {
  process.stderr.write("Easy received an invalid Google API destination from Discovery.\n");
  process.exit(1);
}
const basePath = parsed.pathname.endsWith("/") ? parsed.pathname : parsed.pathname + "/";
const methodPath = String(method.path || "").replace(/^\/+/, "");
process.stdout.write(JSON.stringify({
  easyVaultPolicyHint: {
    scheme: parsed.protocol.replace(/:$/, ""),
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80,
    method: method.httpMethod,
    pathTemplate: basePath + methodPath,
  },
}, null, 2) + "\n");
`;

export function parseGoogleWorkspaceSchemaCommand(
  command: string,
): GoogleWorkspaceSchemaCommand | undefined {
  const match = command.match(GWS_SCHEMA_COMMAND_PATTERN);
  const target = match?.[1];
  if (!target) return undefined;
  return { target, resolveRefs: match[2] === "--resolve-refs" };
}

/** Build a trusted wrapper that adds the public API origin from cached Discovery. */
export function buildConnectedGoogleWorkspaceSchemaCommand(
  schema: GoogleWorkspaceSchemaCommand,
  schemaCommand: string,
): string {
  const encoded = Buffer.from(CONNECTED_SCHEMA_SCRIPT, "utf8").toString("base64");
  const hintCommand = [
    "node",
    "-e",
    `\"eval(Buffer.from('${encoded}','base64').toString('utf8'))\"`,
    "--",
    schema.target,
  ].join(" ");
  return `${schemaCommand} && ${hintCommand}`;
}

export function isGoogleWorkspaceConnection(context: GoogleWorkspaceConnectionContext): boolean {
  return context.consumer === GOOGLE_WORKSPACE_BROKER_CONSUMER;
}

/** Resolve opaque, connection-scoped GWS state inside the isolated runtime home. */
export function resolveGoogleWorkspaceConfigDir(params: {
  homeDir: string;
  itemId: string;
}): string {
  const homeDir = path.posix.resolve(params.homeDir);
  if (homeDir === "/" || !homeDir.startsWith("/home/")) {
    throw new Error("Google Workspace runtime home is invalid");
  }
  const itemId = params.itemId.trim();
  if (!itemId) {
    throw new Error("Google Workspace connection ID is missing");
  }
  const connectionKey = createHash("sha256").update(itemId).digest("hex");
  return path.posix.join(homeDir, ".cache", "easy", "gws", connectionKey);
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

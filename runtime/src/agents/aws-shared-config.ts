/**
 * The AWS SDK's shared config and credentials files, read the way the SDK
 * reads them, for the two things the runtime needs from them: a profile's
 * region (amazon-bedrock-region.ts) and whether a profile sends Bedrock
 * requests to an endpoint of its own (bedrock-request-shape.ts refuses to send
 * a Bedrock API key then). Only those settings are read, never a credential.
 *
 * The parse follows the SDK's two rules so the guard counts the same section
 * and settings the SDK applies: a `;`/`#` comment is stripped from the whole
 * line before a header is read (so `[default] # c` is still the `default`
 * header), and a profile, sso-session or services name in double or single
 * quotes is unquoted (`[profile "prod"]` and `[profile 'prod']` are profile
 * `prod`). It stays linear and skips a file over
 * the size cap (#14 review, rounds 2 and 3).
 */
import fs from "node:fs";
import path from "node:path";
import { AWS_CONFIG_FILE_ENV, AWS_PROFILE_ENV, AWS_SHARED_CREDENTIALS_FILE_ENV } from "./aws-credentials.js";

/**
 * One `key = value` line, with the section it sits in (whitespace collapsed:
 * `profile prod`, `services local`). A key indented under an empty
 * `parent =` line is `parent.key`, as `bedrock_runtime =` then
 * `  endpoint_url = ...` in a `[services]` section. Keys are lower case.
 */
export type AwsIniEntry = { section: string; key: string; value: string };

/** 1 MiB. `~/.aws/config` and the credentials file are a few KiB; a larger one is not read. */
export const AWS_INI_MAX_BYTES = 1024 * 1024;

/**
 * Strip an inline comment, as the AWS SDK's parseIni does: a `;` or `#` at the
 * start of the line or after whitespace begins a comment to end of line, so
 * `[default] # main` is a bare header and `endpoint_url = https://x # c` drops
 * the comment, while a `#` with no space before it (a URL fragment) stays. One
 * left-to-right scan, no backtracking.
 */
function stripInlineComment(line: string): string {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if ((ch === "#" || ch === ";") && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Normalise a section name the way the SDK reads one: collapse whitespace, then
 * unquote a profile, sso-session or services name in double or single quotes
 * (`profile "prod"` and `profile 'prod'` are profile `prod`, `"default"` is
 * `default`), so the guard counts the same section the SDK applies.
 */
function normalizeSection(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  // Double or single quotes, as the SDK's prefixKeyRegex accepts (["'])...\2.
  const prefixed = /^(profile|sso-session|services)\s+(["'])(.*)\2$/.exec(collapsed);
  if (prefixed) {
    return `${prefixed[1]} ${prefixed[3]}`;
  }
  const bare = /^(["'])(.*)\1$/.exec(collapsed);
  return bare ? bare[2] : collapsed;
}

export function parseAwsIni(text: string): AwsIniEntry[] {
  const entries: AwsIniEntry[] = [];
  let section: string | undefined;
  let parent: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    // Strip a whole-line comment first (the SDK does), so a comment after a
    // header still leaves a header, then detect the nesting from the original.
    const indented = /^\s/.test(raw);
    const line = stripInlineComment(raw).trim();
    if (!line) {
      continue;
    }
    // Linear: match the brackets without a backtracking inner quantifier, then
    // normalise the captured name (a lazy `[^\]]+?` before `\s*\]$` backtracked
    // super-linearly on a `[` with no closing `]`).
    const header = line.startsWith("[") && line.endsWith("]") ? line.slice(1, -1) : undefined;
    if (header !== undefined) {
      section = normalizeSection(header);
      parent = undefined;
      continue;
    }
    const setting = section === undefined ? null : /^([^=\s]+)\s*=\s*(.*)$/.exec(line);
    if (!setting || section === undefined) {
      continue;
    }
    const key = setting[1].toLowerCase();
    const value = setting[2].trim();
    if (indented && parent) {
      entries.push({ section, key: `${parent}.${key}`, value });
      continue;
    }
    parent = value === "" ? key : undefined;
    entries.push({ section, key, value });
  }
  return entries;
}

function readAwsIni(file: string | undefined): AwsIniEntry[] {
  if (!file) {
    return [];
  }
  try {
    if (fs.statSync(file).size > AWS_INI_MAX_BYTES) {
      return [];
    }
    return parseAwsIni(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

function awsHome(env: NodeJS.ProcessEnv): string | undefined {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || undefined;
}

/** The shared config file: AWS_CONFIG_FILE, else `<HOME>/.aws/config`. */
export function awsConfigFilePath(env: NodeJS.ProcessEnv): string | undefined {
  const home = awsHome(env);
  return env[AWS_CONFIG_FILE_ENV]?.trim() || (home ? path.join(home, ".aws", "config") : undefined);
}

function awsCredentialsFilePath(env: NodeJS.ProcessEnv): string | undefined {
  const home = awsHome(env);
  return env[AWS_SHARED_CREDENTIALS_FILE_ENV]?.trim() || (home ? path.join(home, ".aws", "credentials") : undefined);
}

/** The config file's section names for a profile: `[default]` or `[profile default]`, else `[profile <name>]`. */
export function awsConfigProfileSections(profile: string): string[] {
  return profile === "default" ? ["default", "profile default"] : [`profile ${profile}`];
}

/**
 * Where the shared files send the active profile's Bedrock requests instead
 * of the region's endpoint, described for an error message, or undefined. The
 * active profile is AWS_PROFILE, else `default`, as the SDK picks it. Counted:
 * the profile's own `endpoint_url` (config or credentials file), and a
 * `services` section it names that gives `bedrock_runtime` an `endpoint_url`.
 * The SDK ignores both when AWS_IGNORE_CONFIGURED_ENDPOINT_URLS is true, and
 * so does this.
 */
export function awsProfileBedrockEndpoint(env: NodeJS.ProcessEnv): string | undefined {
  if (env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS?.trim().toLowerCase() === "true") {
    return undefined;
  }
  const profile = env[AWS_PROFILE_ENV]?.trim() || "default";
  const sections = awsConfigProfileSections(profile);
  const config = readAwsIni(awsConfigFilePath(env));
  const inProfile = config.filter((entry) => sections.includes(entry.section));
  if (inProfile.some((entry) => entry.key === "endpoint_url")) {
    return `the endpoint_url of AWS profile ${profile}`;
  }
  const services = inProfile.findLast((entry) => entry.key === "services")?.value;
  if (
    services &&
    config.some(
      (entry) => entry.section === `services ${services}` && /^bedrock[-_]runtime\.endpoint_url$/.test(entry.key),
    )
  ) {
    return `the bedrock_runtime endpoint_url of AWS services ${services}`;
  }
  if (
    readAwsIni(awsCredentialsFilePath(env)).some((entry) => entry.section === profile && entry.key === "endpoint_url")
  ) {
    return `the endpoint_url of AWS profile ${profile} in the credentials file`;
  }
  return undefined;
}

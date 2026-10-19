/**
 * Amazon Bedrock's region: where a connection's endpoint says it is, and
 * which region the host's own credentials use.
 *
 * A Bedrock API key works only in the region it was created in, so a
 * connection's region is its stored endpoint (`baseUrl`), and every request
 * on that connection is pinned to it. pi-ai otherwise lets the host's
 * `AWS_REGION` win over the endpoint (pi-ai `bedrock-converse-stream.js`,
 * getConfiguredBedrockRegion), which would send a key to the wrong region.
 */
import fs from "node:fs";
import path from "node:path";
import type { PlayerOneConfig } from "../config/config.js";
import { AWS_BEDROCK_SKIP_AUTH_ENV, AWS_CONFIG_FILE_ENV } from "./aws-credentials.js";

export const AMAZON_BEDROCK_PROVIDER_ID = "amazon-bedrock";
export const AMAZON_BEDROCK_DEFAULT_REGION = "us-east-1";

/** A standard Bedrock runtime host, as pi-ai recognizes one: `bedrock-runtime[-fips].<region>.amazonaws.com[.cn]`. */
const BEDROCK_RUNTIME_HOST = /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/;
/** An AWS region name: `us-east-1`, `eu-central-2`, `us-gov-west-1`, `ap-southeast-5`. */
const AWS_REGION_NAME = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

/** True when `region` reads as an AWS region name. */
export function isAwsRegionName(region: string | undefined): region is string {
  return typeof region === "string" && AWS_REGION_NAME.test(region);
}

/**
 * The region a Bedrock runtime endpoint serves, or undefined when the URL is
 * not a standard Bedrock runtime endpoint over https (a VPC endpoint, a proxy,
 * a URL with credentials or a port, or anything else). Nothing is pinned for
 * such a URL.
 */
export function bedrockRegionFromBaseUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    return undefined;
  }
  const region = BEDROCK_RUNTIME_HOST.exec(url.hostname.toLowerCase())?.[1];
  return isAwsRegionName(region) ? region : undefined;
}

/** True for a region in AWS's China partition, whose endpoints are on amazonaws.com.cn. */
const isChinaRegion = (region: string): boolean => region.startsWith("cn-");

/**
 * True for a region in AWS's commercial partition, the one the catalogue's
 * prices and inference profiles are read for. GovCloud (`us-gov-`), China
 * (`cn-`) and the isolated partitions (`us-iso`) serve no Global profile and
 * price separately.
 */
export function isAwsCommercialRegion(region: string): boolean {
  return !region.startsWith("us-gov-") && !isChinaRegion(region) && !region.startsWith("us-iso");
}

/** The Bedrock runtime endpoint for a region (China's are on amazonaws.com.cn). */
export function bedrockRuntimeBaseUrl(region: string): string {
  return `https://bedrock-runtime.${region}.amazonaws.com${isChinaRegion(region) ? ".cn" : ""}`;
}

/**
 * The `region` of the profile `AWS_PROFILE` names, read from the shared config
 * file (`AWS_CONFIG_FILE`, else `<HOME>/.aws/config`) as the AWS SDK reads it:
 * `[default]` for the default profile, `[profile <name>]` for any other.
 * pi-ai leaves the region to the SDK when AWS_PROFILE is set and no region
 * variable is, and the SDK then takes this one. Only the region is read, never
 * a credential, and only when the given environment names a profile and a
 * home directory, so a test's bare environment never reads the developer's
 * file. Undefined when there is no such profile or region.
 */
export function awsProfileRegion(env: NodeJS.ProcessEnv): string | undefined {
  const profile = env.AWS_PROFILE?.trim();
  if (!profile) {
    return undefined;
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  const file = env[AWS_CONFIG_FILE_ENV]?.trim() || (home ? path.join(home, ".aws", "config") : undefined);
  if (!file) {
    return undefined;
  }
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const sections = profile === "default" ? ["default", "profile default"] : [`profile ${profile}`];
  let inProfile = false;
  let region: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const section = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (section) {
      inProfile = sections.includes(section[1].replace(/\s+/g, " "));
      continue;
    }
    const setting = inProfile ? /^region\s*=\s*([^\s#;]+)/.exec(line) : null;
    if (setting) {
      region = setting[1].toLowerCase();
    }
  }
  return isAwsRegionName(region) ? region : undefined;
}

/**
 * The region the host's own AWS credentials use for Bedrock: the operator's
 * `models.bedrockDiscovery.region`, then `AWS_REGION`, then
 * `AWS_DEFAULT_REGION`, then the region of the profile AWS_PROFILE names
 * (awsProfileRegion), then us-east-1. A value that is not a region name is
 * skipped, so it never becomes part of a hostname. The rows are listed for
 * this region and every request on it is pinned to it
 * (bedrock-request-shape.ts), so what is listed, at its price, is where the
 * request goes.
 */
export function resolveAmazonBedrockRegion(
  cfg: PlayerOneConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidates = [
    cfg?.models?.bedrockDiscovery?.region,
    env.AWS_REGION,
    env.AWS_DEFAULT_REGION,
    awsProfileRegion(env),
  ];
  for (const candidate of candidates) {
    const region = candidate?.trim().toLowerCase();
    if (isAwsRegionName(region)) {
      return region;
    }
  }
  return AMAZON_BEDROCK_DEFAULT_REGION;
}

/** A Bedrock Geo inference-profile prefix (`us.`, `eu.`, `apac.`, `au.`, `jp.`, `ca.`, `us-gov.`). */
const BEDROCK_GEO_PREFIX = /^(?:us|eu|apac|au|jp|ca|us-gov)\./;

/** True for a Bedrock id that names the Global cross-Region inference profile (`global.`). */
export function isBedrockGlobalProfileId(id: string): boolean {
  return id.trim().toLowerCase().startsWith("global.");
}

/**
 * The Global profile id for the same model as a Geo profile id
 * (`eu.anthropic.x` -> `global.anthropic.x`), or undefined for any other id.
 */
export function bedrockGlobalProfileIdFor(id: string): string | undefined {
  const lower = id.trim().toLowerCase();
  return BEDROCK_GEO_PREFIX.test(lower) ? lower.replace(BEDROCK_GEO_PREFIX, "global.") : undefined;
}

/**
 * The variables through which the AWS SDK sends a request to an endpoint of
 * the environment's choosing (@smithy/core getEndpointUrlConfig reads them
 * from the process environment, ahead of the region's own endpoint). A Bedrock
 * API key never travels while one is set, and the config's env block cannot
 * set them (config-env-vars.ts).
 */
/** The AWS SDK's endpoint override for every service that has no override of its own. */
export const AWS_ENDPOINT_URL_ENV = "AWS_ENDPOINT_URL";

export const AWS_ENDPOINT_OVERRIDE_ENV = ["AWS_ENDPOINT_URL_BEDROCK_RUNTIME", AWS_ENDPOINT_URL_ENV] as const;

/** True for a variable name that redirects an AWS SDK client's endpoint (`AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_<SERVICE>`). */
export function isAwsEndpointOverrideEnvName(name: string): boolean {
  const upper = name.trim().toUpperCase();
  return upper === AWS_ENDPOINT_URL_ENV || upper.startsWith(`${AWS_ENDPOINT_URL_ENV}_`);
}

/**
 * True for a name that moves Bedrock traffic or takes its authentication off:
 * AWS_BEDROCK_SKIP_AUTH (no bearer check, no signing), every Bedrock endpoint
 * override (`AWS_ENDPOINT_URL_BEDROCK_RUNTIME`, `AWS_ENDPOINT_URL_BEDROCK`,
 * `AWS_ENDPOINT_URL_BEDROCK_AGENT_RUNTIME` and the rest) and the generic
 * AWS_ENDPOINT_URL, which reaches Bedrock whenever no Bedrock-specific
 * override is set, in any case. Every Bedrock request reads them from the
 * process environment, so a skill's env, which is written into the gateway's
 * own process.env for a run, may not set them (agents/skills/env-overrides.ts).
 * Other services' own overrides are not in it: an S3-compatible skill sets
 * AWS_ENDPOINT_URL_S3 (operator ruling, 2026-10-19).
 */
export function isBedrockDispatchEnvName(name: string): boolean {
  const upper = name.trim().toUpperCase();
  return (
    upper === AWS_BEDROCK_SKIP_AUTH_ENV ||
    upper === AWS_ENDPOINT_URL_ENV ||
    upper.startsWith(`${AWS_ENDPOINT_URL_ENV}_BEDROCK`)
  );
}

/** Thrown when a Bedrock API key would be sent anywhere but a standard Bedrock runtime endpoint. */
export class BedrockEndpointRefusedError extends Error {
  constructor(baseUrl: string | undefined, reason?: string) {
    super(
      `Amazon Bedrock: refusing to send a Bedrock API key to ${JSON.stringify(baseUrl ?? "")}, ` +
        (reason ??
          "which is not a Bedrock runtime endpoint (bedrock-runtime.<region>.amazonaws.com) over Bedrock's Converse API") +
        ". Reconnect the key on the Amazon Bedrock card, or remove the endpoint from models.providers.amazon-bedrock; " +
        "a VPC endpoint or proxy needs the host's AWS credentials (SigV4), not an API key.",
    );
    this.name = "BedrockEndpointRefusedError";
  }
}

/**
 * The registration a one-shot Bedrock completion runs through
 * (simple-completion-transport.ts): one per provider, endpoint and level, each
 * the Converse shaper over pi-ai's adapter. A model on it is a Converse model.
 */
export const BEDROCK_SHAPED_API_PREFIX = "player-one-bedrock-shaped:";

/** True for Bedrock's Converse API, directly or through a shaped one-shot registration. */
export function isBedrockConverseApi(api: string | undefined): boolean {
  return api === "bedrock-converse-stream" || Boolean(api?.startsWith(BEDROCK_SHAPED_API_PREFIX));
}

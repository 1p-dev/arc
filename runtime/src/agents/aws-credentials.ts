/**
 * The one answer to "does this host hold an AWS credential Amazon Bedrock can
 * use?", read from the environment alone.
 *
 * Every place that asks (the implicit Bedrock provider's gate, the auth
 * checks, the pi API registry's ambient marker and `models list`) reads it
 * here, so they cannot disagree about which hosts get Bedrock rows.
 *
 * It reads environment variables only. It never opens `~/.aws/credentials` or
 * `~/.aws/config` and never calls the instance metadata service: a developer
 * box with a default profile in `~/.aws`, or any EC2 host with a role, would
 * otherwise list Bedrock whether or not its account can call Bedrock. Those
 * hosts opt in with `models.bedrockDiscovery.enabled: true`
 * (`bedrockHostCredentialsEnabled`), and pi-ai's SDK chain then finds the
 * credential at dispatch.
 *
 * A Bedrock API key in the environment (`AWS_BEARER_TOKEN_BEDROCK`) is not
 * one of them (operator, 2026-11-13): a provider key in the environment is
 * only ever imported, never used to call a provider, so it does not list
 * Bedrock, does not count as Bedrock auth, and no Bedrock request carries it
 * (pi-ai's Bedrock adapter is patched so that neither it nor the AWS SDK
 * takes the token from the environment). The Providers page imports it.
 */
import type { PlayerOneConfig } from "../config/config.js";

export const AWS_BEARER_TOKEN_ENV = "AWS_BEARER_TOKEN_BEDROCK";
export const AWS_ACCESS_KEY_ID_ENV = "AWS_ACCESS_KEY_ID";
export const AWS_SECRET_ACCESS_KEY_ENV = "AWS_SECRET_ACCESS_KEY";
export const AWS_PROFILE_ENV = "AWS_PROFILE";
/** pi-ai's switch that sends Bedrock requests unsigned and without a bearer token. */
export const AWS_BEDROCK_SKIP_AUTH_ENV = "AWS_BEDROCK_SKIP_AUTH";
export const AWS_CONFIG_FILE_ENV = "AWS_CONFIG_FILE";
export const AWS_SHARED_CREDENTIALS_FILE_ENV = "AWS_SHARED_CREDENTIALS_FILE";
export const AWS_CONTAINER_CREDENTIALS_RELATIVE_URI_ENV = "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI";
export const AWS_CONTAINER_CREDENTIALS_FULL_URI_ENV = "AWS_CONTAINER_CREDENTIALS_FULL_URI";
export const AWS_CONTAINER_AUTHORIZATION_TOKEN_ENV = "AWS_CONTAINER_AUTHORIZATION_TOKEN";
export const AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE_ENV = "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE";
export const AWS_EC2_METADATA_SERVICE_ENDPOINT_ENV = "AWS_EC2_METADATA_SERVICE_ENDPOINT";
export const AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE_ENV = "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE";
export const AWS_WEB_IDENTITY_TOKEN_FILE_ENV = "AWS_WEB_IDENTITY_TOKEN_FILE";
export const AWS_ROLE_ARN_ENV = "AWS_ROLE_ARN";
export const AWS_ROLE_SESSION_NAME_ENV = "AWS_ROLE_SESSION_NAME";

/**
 * The names that decide where the AWS SDK reads its profiles and credentials
 * from: the shared config and credentials files, the container credentials
 * endpoint with the token it presents there, the instance metadata endpoint,
 * and the web-identity token file with the role it is exchanged for (the
 * nested STS client sends the token to that role's account). A profile can carry
 * `endpoint_url`, or name a `[services]` section that does, and the SDK sends
 * Bedrock requests there; bedrock-request-shape.ts checks only the endpoint
 * environment variables. A credentials source of the writer's choosing also
 * swaps whose account the gateway's Bedrock requests run under. A skill's
 * env, written into the gateway's own process.env for a run, and a config
 * write may not set them (agents/skills/env-overrides.ts,
 * config/config-env-vars.ts); only the host does (#14 security review).
 * AWS_PROFILE is not among them: once the files are the host's, it picks only
 * among the host's profiles. Nor are the credential values themselves
 * (AWS_ACCESS_KEY_ID and the rest): a skill may hand its own commands an AWS
 * key, and while skill env shares the gateway's process.env that key also
 * reaches the gateway's own AWS calls, an accepted risk until it no longer
 * does.
 */
const AWS_SDK_SOURCE_ENV_KEYS: ReadonlySet<string> = new Set([
  AWS_CONFIG_FILE_ENV,
  AWS_SHARED_CREDENTIALS_FILE_ENV,
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI_ENV,
  AWS_CONTAINER_CREDENTIALS_FULL_URI_ENV,
  AWS_CONTAINER_AUTHORIZATION_TOKEN_ENV,
  AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE_ENV,
  AWS_EC2_METADATA_SERVICE_ENDPOINT_ENV,
  AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE_ENV,
  AWS_WEB_IDENTITY_TOKEN_FILE_ENV,
  AWS_ROLE_ARN_ENV,
  AWS_ROLE_SESSION_NAME_ENV,
]);

/** True for a name that moves where the AWS SDK reads profiles and credentials from, in any case. */
export function isAwsSdkSourceEnvName(name: string): boolean {
  return AWS_SDK_SOURCE_ENV_KEYS.has(name.trim().toUpperCase());
}

/**
 * Every environment variable that changes which AWS credential, region or
 * transport Bedrock uses: the detector's credentials, the regions pi-ai
 * reads, and pi-ai's Bedrock switches. Test harnesses clear exactly these, so
 * a developer's shell never decides whether a suite sees Bedrock.
 */
export const AWS_ENVIRONMENT_KEYS = [
  AWS_BEARER_TOKEN_ENV,
  AWS_ACCESS_KEY_ID_ENV,
  AWS_SECRET_ACCESS_KEY_ENV,
  "AWS_SESSION_TOKEN",
  AWS_PROFILE_ENV,
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI_ENV,
  AWS_CONTAINER_CREDENTIALS_FULL_URI_ENV,
  AWS_CONTAINER_AUTHORIZATION_TOKEN_ENV,
  AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE_ENV,
  AWS_WEB_IDENTITY_TOKEN_FILE_ENV,
  AWS_ROLE_ARN_ENV,
  AWS_CONFIG_FILE_ENV,
  AWS_SHARED_CREDENTIALS_FILE_ENV,
  AWS_BEDROCK_SKIP_AUTH_ENV,
  "AWS_BEDROCK_FORCE_CACHE",
  "AWS_BEDROCK_FORCE_HTTP1",
] as const;

/** Where a detected AWS credential comes from, in the order they are looked for. */
export type AwsCredentialKind = "access-key" | "profile" | "container" | "web-identity";

export interface AwsCredentialSource {
  kind: AwsCredentialKind;
  /** The environment variables that carry it (names only, never values). */
  envVars: readonly string[];
  /** A label for status output, such as `AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY`. */
  label: string;
}

const present = (env: NodeJS.ProcessEnv, name: string): boolean => Boolean(env[name]?.trim());

function source(kind: AwsCredentialKind, envVars: readonly string[]): AwsCredentialSource {
  return { kind, envVars, label: envVars.join(" + ") };
}

/**
 * The AWS credential the environment carries, looked for in order: a key pair
 * (a session token rides along when present), a named profile, ECS container
 * credentials, then web identity (EKS IRSA). Undefined when the environment
 * holds none of them. `AWS_BEARER_TOKEN_BEDROCK` is not one (the module's
 * note).
 */
export function detectAwsCredentialSource(env: NodeJS.ProcessEnv = process.env): AwsCredentialSource | undefined {
  if (present(env, AWS_ACCESS_KEY_ID_ENV) && present(env, AWS_SECRET_ACCESS_KEY_ENV)) {
    return source("access-key", [AWS_ACCESS_KEY_ID_ENV, AWS_SECRET_ACCESS_KEY_ENV]);
  }
  if (present(env, AWS_PROFILE_ENV)) {
    return source("profile", [AWS_PROFILE_ENV]);
  }
  if (present(env, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI_ENV)) {
    return source("container", [AWS_CONTAINER_CREDENTIALS_RELATIVE_URI_ENV]);
  }
  if (present(env, AWS_CONTAINER_CREDENTIALS_FULL_URI_ENV)) {
    return source("container", [AWS_CONTAINER_CREDENTIALS_FULL_URI_ENV]);
  }
  if (present(env, AWS_WEB_IDENTITY_TOKEN_FILE_ENV) && present(env, AWS_ROLE_ARN_ENV)) {
    return source("web-identity", [AWS_WEB_IDENTITY_TOKEN_FILE_ENV, AWS_ROLE_ARN_ENV]);
  }
  return undefined;
}

/**
 * Whether the host's own AWS credentials authenticate Amazon Bedrock: the
 * operator turned it on (`models.bedrockDiscovery.enabled: true`, for an
 * instance role or a profile read from `~/.aws`), or the environment carries a
 * credential. `enabled: false` turns host credentials off, whatever the
 * environment holds.
 */
export function bedrockHostCredentialsEnabled(
  cfg: PlayerOneConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = cfg?.models?.bedrockDiscovery?.enabled;
  if (enabled === false) {
    return false;
  }
  return enabled === true || detectAwsCredentialSource(env) !== undefined;
}

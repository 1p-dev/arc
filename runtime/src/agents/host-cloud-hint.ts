/**
 * Which cloud model services the host's own credentials could reach once the
 * operator adds them as an account, for the "no provider is connected" answer.
 *
 * Host cloud credentials are not a connection: routing counts only accounts
 * and provider rows (router.ts `resolveProviderConnectivity`), so a host that
 * once chatted through them alone now has nothing to route to, by design (no
 * silent spill onto a service billed per use). The answer names the fix
 * instead. This only looks: it reads environment variable names and whether
 * the default credential files exist, never what they hold, and calls nothing.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { detectAwsCredentialSource } from "./aws-credentials.js";

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  return Boolean(env[name]?.trim());
}

function hasAwsHostCredentials(env: NodeJS.ProcessEnv, home: string): boolean {
  return (
    detectAwsCredentialSource(env) !== undefined ||
    existsSync(join(home, ".aws", "credentials")) ||
    existsSync(join(home, ".aws", "config"))
  );
}

function hasGoogleHostCredentials(env: NodeJS.ProcessEnv, home: string): boolean {
  const explicit = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  return explicit
    ? existsSync(explicit)
    : existsSync(join(home, ".config", "gcloud", "application_default_credentials.json"));
}

/** The services the host's credentials could reach, in plain words, in a fixed order; empty when none. */
export function hostCloudServicesToAdd(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = present(env, "HOME") ? (env.HOME ?? "").trim() : homedir();
  return [
    ...(hasAwsHostCredentials(env, home) ? ["Amazon Bedrock"] : []),
    ...(hasGoogleHostCredentials(env, home) ? ["Google Vertex"] : []),
  ];
}

/** The sentence that names the fix, or undefined when the host has no cloud credentials. */
export function hostCloudAccountHint(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const services = hostCloudServicesToAdd(env);
  return services.length > 0 ? `Add ${services.join(" or ")} as an account on the Accounts page.` : undefined;
}

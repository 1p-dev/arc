import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AWS_ENVIRONMENT_KEYS } from "../src/agents/aws-credentials.js";
import { genericCuratedGateEnvKeys } from "./test-env.js";

/**
 * Guards the isolation the test harness is supposed to provide.
 *
 * These are not style checks. Each assertion here corresponds to a real defect
 * where a suite measured the developer's machine instead of the code, and so
 * passed or failed depending on who ran it:
 *
 * - provider credential env vars gate curated model registration, so a shell
 *   exporting GEMINI_API_KEY silently changed which providers registered;
 * - a leaked $HOME let auth suites read and write the developer's real
 *   ~/.1p store.
 */

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Kept in sync with resolveCuratedProviderGates (src/agents/pi-model-discovery.ts),
// which reads these straight off process.env.
const PROVIDER_API_KEY_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "ZAI_API_KEY",
  "Z_AI_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "KIMICODE_API_KEY",
] as const;

describe("test environment isolation", () => {
  it("clears every provider credential the curated gates read", () => {
    const leaked = PROVIDER_API_KEY_ENV_KEYS.filter((key) => (process.env[key] ?? "").trim().length > 0);
    expect(leaked).toEqual([]);
  });

  it("clears every env var the generic curated gate reads", () => {
    // The generic gate reads the manifest env vars of each curated
    // KNOWN_PROVIDERS entry, so a shell exporting one would change which
    // providers register in a suite.
    const keys = genericCuratedGateEnvKeys();
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((key) => (process.env[key] ?? "").trim().length > 0)).toEqual([]);
  });

  it("clears every AWS credential, region and Bedrock switch", () => {
    // The implicit Amazon Bedrock provider registers on any AWS credential in
    // the environment, so a shell exporting one would hand a suite Bedrock rows.
    expect(AWS_ENVIRONMENT_KEYS.filter((key) => (process.env[key] ?? "").trim().length > 0)).toEqual([]);
    expect(AWS_ENVIRONMENT_KEYS).toEqual(
      expect.arrayContaining([
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_PROFILE",
        "AWS_REGION",
        "AWS_DEFAULT_REGION",
        "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
        "AWS_CONTAINER_CREDENTIALS_FULL_URI",
        "AWS_WEB_IDENTITY_TOKEN_FILE",
        "AWS_ROLE_ARN",
        "AWS_BEARER_TOKEN_BEDROCK",
        "AWS_BEDROCK_SKIP_AUTH",
        "AWS_BEDROCK_FORCE_CACHE",
        "AWS_BEDROCK_FORCE_HTTP1",
      ]),
    );
  });

  it("keeps the gate list in step with the discovery source", () => {
    // If a new provider gate starts reading an env var, it has to be cleared
    // too, or the auth-gate suites silently start measuring the shell again.
    const discovery = fs.readFileSync(path.join(repoRoot, "src", "agents", "pi-model-discovery.ts"), "utf8");
    const gateSection = discovery.slice(
      discovery.indexOf("registerMoonshot: boolean"),
      discovery.indexOf("const credentials = resolvePiCredentials"),
    );
    expect(gateSection.length).toBeGreaterThan(0);
    const referenced = [...gateSection.matchAll(/process\.env\[?["']?([A-Z][A-Z0-9_]+)["']?\]?/g)]
      .map((match) => match[1])
      .filter((name): name is string => Boolean(name));
    const uncleared = [...new Set(referenced)].filter(
      (name) => !(PROVIDER_API_KEY_ENV_KEYS as readonly string[]).includes(name),
    );
    expect(uncleared).toEqual([]);
  });

  it("points HOME at a temp directory, never the developer's real home", () => {
    const home = process.env.HOME ?? "";
    expect(home).not.toBe("");
    expect(process.env.PLAYER_ONE_TEST_HOME).toBe(home);
    // The harness mkdtemps under the OS temp dir; a real home would not be there.
    expect(path.resolve(home).startsWith(path.resolve(os.tmpdir()))).toBe(true);
  });

  it("leaves the config and state paths unset so they derive from the temp HOME", () => {
    expect(process.env.PLAYER_ONE_CONFIG_PATH).toBeUndefined();
    if (process.platform !== "win32") {
      expect(process.env.PLAYER_ONE_STATE_DIR).toBeUndefined();
    }
  });
});

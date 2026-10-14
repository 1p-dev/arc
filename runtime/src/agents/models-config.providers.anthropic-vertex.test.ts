// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { captureEnv } from "../test-utils/env.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";
import { mergeProviders } from "./models-config.merge.js";
import { resolveImplicitProviders } from "./models-config.providers.js";

/** The catalogue's dispatchable anthropic-vertex rows, as the provider lists them. */
function vertexRows(): Array<{ id: string; maxTokens?: number; contextWindow?: number }> {
  const rows = curatedRowsForProvider("anthropic-vertex").filter((row) => row.api && row.cost);
  expect(rows.length).toBeGreaterThan(0);
  return rows.map((row) => ({ id: row.id, maxTokens: row.maxTokens, contextWindow: row.contextWindow }));
}

describe("anthropic-vertex implicit provider", () => {
  it("offers Claude models when GOOGLE_CLOUD_PROJECT_ID is set", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["GOOGLE_CLOUD_PROJECT_ID"]);
    process.env.GOOGLE_CLOUD_PROJECT_ID = "vertex-project";

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["anthropic-vertex"]).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("accepts ADC credentials when the file includes a project_id", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_LOCATION"]);
    const adcDir = mkdtempSync(join(tmpdir(), "player-one-adc-"));
    const credentialsPath = join(adcDir, "application_default_credentials.json");
    writeFileSync(credentialsPath, JSON.stringify({ project_id: "vertex-project" }), "utf8");
    process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
    process.env.GOOGLE_CLOUD_LOCATION = "us-east1";

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["anthropic-vertex"]?.baseUrl).toBe("https://us-east1-aiplatform.googleapis.com");
      // The catalogue's anthropic-vertex rows, with each row's own window and
      // output cap: the catalogue is Vertex's only model source.
      expect(providers?.["anthropic-vertex"]?.models).toMatchObject(vertexRows());
    } finally {
      rmSync(adcDir, { recursive: true, force: true });
      envSnapshot.restore();
    }
  });

  it("accepts ADC credentials when the file only includes a quota_project_id", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_LOCATION"]);
    const adcDir = mkdtempSync(join(tmpdir(), "player-one-adc-"));
    const credentialsPath = join(adcDir, "application_default_credentials.json");
    writeFileSync(credentialsPath, JSON.stringify({ quota_project_id: "vertex-quota" }), "utf8");
    process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
    process.env.GOOGLE_CLOUD_LOCATION = "us-east5";

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["anthropic-vertex"]?.baseUrl).toBe("https://us-east5-aiplatform.googleapis.com");
    } finally {
      rmSync(adcDir, { recursive: true, force: true });
      envSnapshot.restore();
    }
  });

  it("accepts ADC credentials when project_id is resolved at runtime", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_LOCATION"]);
    const adcDir = mkdtempSync(join(tmpdir(), "player-one-adc-"));
    const credentialsPath = join(adcDir, "application_default_credentials.json");
    writeFileSync(credentialsPath, "{}", "utf8");
    process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
    process.env.GOOGLE_CLOUD_LOCATION = "europe-west4";

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["anthropic-vertex"]?.baseUrl).toBe("https://europe-west4-aiplatform.googleapis.com");
    } finally {
      rmSync(adcDir, { recursive: true, force: true });
      envSnapshot.restore();
    }
  });

  it("falls back to the default region when GOOGLE_CLOUD_LOCATION is invalid", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_LOCATION"]);
    const adcDir = mkdtempSync(join(tmpdir(), "player-one-adc-"));
    const credentialsPath = join(adcDir, "application_default_credentials.json");
    writeFileSync(credentialsPath, JSON.stringify({ project_id: "vertex-project" }), "utf8");
    process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
    process.env.GOOGLE_CLOUD_LOCATION = "us-central1.attacker.example";

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["anthropic-vertex"]?.baseUrl).toBe("https://aiplatform.googleapis.com");
    } finally {
      rmSync(adcDir, { recursive: true, force: true });
      envSnapshot.restore();
    }
  });

  it("uses the Vertex global endpoint when GOOGLE_CLOUD_LOCATION=global", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_LOCATION"]);
    const adcDir = mkdtempSync(join(tmpdir(), "player-one-adc-"));
    const credentialsPath = join(adcDir, "application_default_credentials.json");
    writeFileSync(credentialsPath, JSON.stringify({ project_id: "vertex-project" }), "utf8");
    process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
    process.env.GOOGLE_CLOUD_LOCATION = "global";

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["anthropic-vertex"]?.baseUrl).toBe("https://aiplatform.googleapis.com");
    } finally {
      rmSync(adcDir, { recursive: true, force: true });
      envSnapshot.restore();
    }
  });

  it("accepts explicit metadata auth opt-in without local credential files", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));

    // ANTHROPIC_VERTEX_USE_GCP_METADATA is not on the harness's implicit env
    // allowlist (MODELS_CONFIG_IMPLICIT_ENV_VARS), so the snapshot inside
    // resolveImplicitProvidersForTest would silently drop it. Call the
    // resolver with an explicit env instead; that also keeps the ambient
    // environment out of the assertion entirely.
    const providers = await resolveImplicitProviders({
      agentDir,
      env: {
        ANTHROPIC_VERTEX_USE_GCP_METADATA: "true",
        GOOGLE_CLOUD_LOCATION: "us-east5",
      },
    });
    expect(providers?.["anthropic-vertex"]?.baseUrl).toBe("https://us-east5-aiplatform.googleapis.com");
  });

  it("merges the bundled catalog into explicit anthropic-vertex provider overrides", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_LOCATION"]);
    const adcDir = mkdtempSync(join(tmpdir(), "player-one-adc-"));
    const credentialsPath = join(adcDir, "application_default_credentials.json");
    writeFileSync(credentialsPath, JSON.stringify({ project_id: "vertex-project" }), "utf8");
    process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
    process.env.GOOGLE_CLOUD_LOCATION = "us-east5";

    try {
      // Explicit provider overrides are applied by mergeProviders at the
      // models.json planning stage (models-config.plan.ts), not inside
      // implicit resolution, so the test mirrors that pipeline: resolve the
      // implicit set, then merge the explicit overrides on top.
      // Annotated so the literal widens to the config's SecretInput-valued
      // header map instead of inferring a narrow string record.
      const explicitProviders: Record<string, ModelProviderConfig> = {
        "anthropic-vertex": {
          baseUrl: "https://europe-west4-aiplatform.googleapis.com",
          headers: { "x-test-header": "1" },
          // Required by ModelProviderConfig; the merge under test only reads
          // baseUrl and headers, so an empty list keeps the case unchanged.
          models: [],
        },
      };
      const implicit = await resolveImplicitProvidersForTest({
        agentDir,
        config: {
          models: { providers: explicitProviders },
        } as unknown as PlayerOneConfig,
        explicitProviders,
      });
      const providers = mergeProviders({ implicit, explicit: explicitProviders });

      expect(providers?.["anthropic-vertex"]?.baseUrl).toBe("https://europe-west4-aiplatform.googleapis.com");
      expect(providers?.["anthropic-vertex"]?.headers).toEqual({ "x-test-header": "1" });
      expect(providers?.["anthropic-vertex"]?.models?.map((model) => model.id)).toEqual(
        vertexRows().map((row) => row.id),
      );
    } finally {
      rmSync(adcDir, { recursive: true, force: true });
      envSnapshot.restore();
    }
  });

  it("does not accept generic Kubernetes env without a GCP ADC signal", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["KUBERNETES_SERVICE_HOST", "GOOGLE_CLOUD_LOCATION"]);
    process.env.KUBERNETES_SERVICE_HOST = "10.0.0.1";
    process.env.GOOGLE_CLOUD_LOCATION = "us-east5";

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["anthropic-vertex"]).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });
});

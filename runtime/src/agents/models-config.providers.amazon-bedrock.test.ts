// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { curatedBedrockRegions, curatedRowsForProvider } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { curatedModelDefinitionsForProvider } from "../plugins/provider-curated-models.js";
import {
  bedrockRegionFromBaseUrl,
  bedrockRuntimeBaseUrl,
  resolveAmazonBedrockRegion,
} from "./amazon-bedrock-region.js";
import { AWS_SDK_CREDENTIALS_MARKER } from "./model-auth-markers.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";
import { mergeProviders, mergeWithExistingProviderSecrets } from "./models-config.merge.js";
import { resolveImplicitBedrockProvider } from "./models-config.providers.js";

const BEDROCK = "amazon-bedrock";

/** The regions Kimi K3's Bedrock card lists Global as served from (read 2026-10-18). */
const KIMI_K3_CARD_REGIONS = [
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "ca-central-1",
  "ca-west-1",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-south-1",
  "eu-south-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "ap-east-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-south-1",
  "ap-south-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-4",
  "ap-southeast-5",
  "ap-southeast-6",
  "ap-southeast-7",
  "il-central-1",
  "me-central-1",
  "me-south-1",
  "af-south-1",
  "sa-east-1",
];

/** The source regions Kimi K3's Bedrock card lists for its US Geo profile, us.moonshotai.kimi-k3 (read 2026-10-19). */
const KIMI_K3_US_GEO_REGIONS = ["us-east-1", "us-east-2", "us-west-1", "us-west-2", "ca-central-1", "ca-west-1"];

function catalogueIds(): string[] {
  const ids = curatedModelDefinitionsForProvider(BEDROCK).map((model) => model.id);
  expect(ids.length).toBeGreaterThan(0);
  return ids;
}

function tempAgentDir(): string {
  return mkdtempSync(join(tmpdir(), "player-one-bedrock-"));
}

describe("the implicit Amazon Bedrock provider", () => {
  it("registers nothing on a host with no AWS credential, connection, profile or opt-in", async () => {
    const providers = await resolveImplicitProvidersForTest({ agentDir: tempAgentDir(), env: {} });
    expect(providers?.[BEDROCK]).toBeUndefined();
    // A region alone is not a credential.
    expect(resolveImplicitBedrockProvider({ env: { AWS_REGION: "us-west-2" } })).toBeNull();
  });

  it("registers no rows on a Bedrock API key in the environment alone, which is only importable", async () => {
    const env = { AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key" }; // secret-scan-ok: fake fixture
    expect(resolveImplicitBedrockProvider({ env })).toBeNull();
    const providers = await resolveImplicitProvidersForTest({ agentDir: tempAgentDir(), env });
    expect(providers?.[BEDROCK]).toBeUndefined();
  });

  it("registers the catalogue's rows on each host credential the detector finds, and on the opt-in", async () => {
    for (const env of [
      { AWS_ACCESS_KEY_ID: "AKIDFIXTURE", AWS_SECRET_ACCESS_KEY: "fixture-secret" }, // secret-scan-ok: fake fixture
      { AWS_PROFILE: "fixture" },
      { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/fixture" },
      { AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/fixture-token", AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/fixture" },
    ]) {
      const providers = await resolveImplicitProvidersForTest({ agentDir: tempAgentDir(), env });
      const bedrock = providers?.[BEDROCK];
      expect(bedrock, JSON.stringify(Object.keys(env))).toBeDefined();
      expect(bedrock?.api).toBe("bedrock-converse-stream");
      expect(bedrock?.models?.map((model) => model.id)).toEqual(catalogueIds());
    }
    const optedIn = resolveImplicitBedrockProvider({
      config: { models: { bedrockDiscovery: { enabled: true } } } as PlayerOneConfig,
      env: {},
    });
    expect(optedIn?.models?.map((model) => model.id)).toEqual(catalogueIds());
  });

  it("registers on a stored connection or an amazon-bedrock auth profile alone", async () => {
    const connection: Record<string, ModelProviderConfig> = {
      [BEDROCK]: { baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com", models: [] },
    };
    expect(resolveImplicitBedrockProvider({ env: {}, explicitProviders: connection })).not.toBeNull();

    const agentDir = tempAgentDir();
    writeFileSync(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "amazon-bedrock:work": {
            type: "api_key",
            provider: BEDROCK,
            key: "fixture-bedrock-profile-key", // secret-scan-ok: fake fixture
          },
        },
      }),
    );
    const providers = await resolveImplicitProvidersForTest({ agentDir, env: {} });
    expect(providers?.[BEDROCK]?.models?.map((model) => model.id)).toEqual(catalogueIds());
  });

  it("turns the host's credentials off when the operator disabled them, and keeps a stored connection", () => {
    const disabled = { models: { bedrockDiscovery: { enabled: false } } } as PlayerOneConfig;
    expect(
      resolveImplicitBedrockProvider({
        config: disabled,
        env: { AWS_PROFILE: "fixture", AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key" }, // secret-scan-ok: fake fixture
      }),
    ).toBeNull();
    const connection: Record<string, ModelProviderConfig> = {
      [BEDROCK]: { baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com", models: [] },
    };
    const connected = resolveImplicitBedrockProvider({ config: disabled, env: {}, explicitProviders: connection });
    expect(connected?.models?.map((model) => model.id)).toEqual(catalogueIds());
  });

  it("lists only the rows served at their stated price in the host's region", () => {
    const ids = (env: NodeJS.ProcessEnv) =>
      resolveImplicitBedrockProvider({ env: { AWS_PROFILE: "fixture", ...env } })?.models?.map((model) => model.id) ??
      [];
    for (const region of ["us-east-1", "us-east-2", "us-west-2"]) {
      expect(ids({ AWS_REGION: region }), region).toEqual(catalogueIds());
    }
    // Elsewhere, a row that names its regions is left out: the In-Region rows
    // (refused or priced differently there) and the Global rows whose price
    // depends on the source region.
    const regionsOf = new Map(
      curatedRowsForProvider(BEDROCK).map((row) => [
        row.id,
        (row.params as { bedrockRegions?: string[] } | undefined)?.bedrockRegions,
      ]),
    );
    const usOnly = [
      "mistral.mistral-large-3-675b-instruct",
      "deepseek.v3.2",
      "global.amazon.nova-2-lite-v1:0",
      "global.zai.glm-5.3",
    ];
    for (const id of usOnly) {
      expect(regionsOf.get(id), id).toEqual(["us-east-1", "us-east-2", "us-west-2"]);
    }
    // Kimi K3: the Global source regions its card lists
    // (model-card-moonshot-ai-kimi-k3.html, read 2026-10-18), which leave out
    // Mexico (Central), where the Claude Global rows are listed.
    const kimi = "global.moonshotai.kimi-k3";
    expect(regionsOf.get(kimi)).toEqual(KIMI_K3_CARD_REGIONS);
    for (const region of ["eu-west-1", "eu-central-1", "ap-southeast-2", "ap-northeast-1", "ap-northeast-3"]) {
      const listed = ids({ AWS_REGION: region });
      expect(listed.length, region).toBeGreaterThan(0);
      // A Claude Global row, or another Global row that names this region; never a US-only row.
      expect(
        listed.filter((id) => !id.startsWith("global.anthropic.") && !regionsOf.get(id)?.includes(region)),
        region,
      ).toEqual([]);
      expect(
        listed.filter((id) => usOnly.includes(id)),
        region,
      ).toEqual([]);
      expect(listed, region).toContain(kimi);
      expect(listed, region).not.toContain("us.moonshotai.kimi-k3");
      // Every listed row holds in this region: it names no regions, or names this one.
      expect(
        listed.filter((id) => regionsOf.get(id) && !regionsOf.get(id)?.includes(region)),
        region,
      ).toEqual([]);
    }
    const mexico = ids({ AWS_REGION: "mx-central-1" });
    expect(mexico.length).toBeGreaterThan(0);
    expect(mexico).not.toContain(kimi);
    // Sonnet 5.5 has no Global price from Tokyo or Osaka in AWS's price data.
    for (const region of ["ap-northeast-1", "ap-northeast-3"]) {
      expect(ids({ AWS_REGION: region }), region).not.toContain("global.anthropic.claude-sonnet-5-5");
    }
    expect(ids({ AWS_REGION: "eu-west-1" })).toContain("global.anthropic.claude-sonnet-5-5");
    // No Global profile is served in GovCloud or China, so nothing is listed there.
    for (const region of ["us-gov-west-1", "cn-north-1"]) {
      expect(
        resolveImplicitBedrockProvider({ env: { AWS_PROFILE: "fixture", AWS_REGION: region } }),
        region,
      ).toBeNull();
    }
  });

  it("lists Kimi K3 twice, Global and US, in the US Geo profile's source regions, and the Global row only elsewhere", () => {
    const ids = (region: string) =>
      resolveImplicitBedrockProvider({ env: { AWS_PROFILE: "fixture", AWS_REGION: region } })?.models?.map(
        (model) => model.id,
      ) ?? [];
    const kimiRows = (region: string) => ids(region).filter((id) => id.endsWith(".moonshotai.kimi-k3"));
    // The US Geo profile's source regions (model-card-moonshot-ai-kimi-k3.html,
    // Geo: US, read 2026-10-19), all priced at the US CRIS rate in AWS's price data.
    expect(curatedBedrockRegions(BEDROCK, "us.moonshotai.kimi-k3")).toEqual(KIMI_K3_US_GEO_REGIONS);
    for (const region of KIMI_K3_US_GEO_REGIONS) {
      expect(kimiRows(region), region).toEqual(["global.moonshotai.kimi-k3", "us.moonshotai.kimi-k3"]);
    }
    // Everywhere else the card serves Global from, Global only; the India Geo
    // profile has no row, so Mumbai and Hyderabad list Global only too.
    for (const region of KIMI_K3_CARD_REGIONS.filter((region) => !KIMI_K3_US_GEO_REGIONS.includes(region))) {
      expect(kimiRows(region), region).toEqual(["global.moonshotai.kimi-k3"]);
    }
    expect(kimiRows("mx-central-1")).toEqual([]);
    // The two rows are told apart by name, and the US row bills at the Geo
    // rate, 1.1 times the Global one (the card's Pricing table).
    const usRow = curatedRowsForProvider(BEDROCK).find((row) => row.id === "us.moonshotai.kimi-k3");
    const globalRow = curatedRowsForProvider(BEDROCK).find((row) => row.id === "global.moonshotai.kimi-k3");
    expect(usRow?.name).not.toBe(globalRow?.name);
    for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      expect(usRow?.cost?.[field], field).toBeCloseTo((globalRow?.cost?.[field] ?? Number.NaN) * 1.1, 6);
    }
  });

  it("lists a stored connection's rows for the connection's region, not the host's", () => {
    const connection: Record<string, ModelProviderConfig> = {
      [BEDROCK]: { baseUrl: "https://bedrock-runtime.us-east-2.amazonaws.com", models: [] },
    };
    const provider = resolveImplicitBedrockProvider({
      env: { AWS_PROFILE: "fixture", AWS_REGION: "eu-west-1" },
      explicitProviders: connection,
    });
    expect(provider?.models?.map((model) => model.id)).toEqual(catalogueIds());
  });

  it("never preserves a stale endpoint from an earlier models.json, so the region follows the host", () => {
    const next = {
      [BEDROCK]: {
        baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
        api: "bedrock-converse-stream",
        models: [],
      },
    };
    const merged = mergeWithExistingProviderSecrets({
      nextProviders: next as never,
      existingProviders: {
        [BEDROCK]: { baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", api: "bedrock-converse-stream" },
      } as never,
      secretRefManagedProviders: new Set(),
      explicitBaseUrlProviders: new Set(),
    });
    expect(merged[BEDROCK]?.baseUrl).toBe("https://bedrock-runtime.us-west-2.amazonaws.com");
  });

  it("carries a non-secret marker as its key and no auth stamp, so a vault key is resolved first", () => {
    const provider = resolveImplicitBedrockProvider({ env: { AWS_PROFILE: "fixture" } });
    expect(provider?.apiKey).toBe(AWS_SDK_CREDENTIALS_MARKER);
    expect(provider && "auth" in provider).toBe(false);
  });

  it("lists an AWS_PROFILE host's rows for the profile's own region, the one the SDK sends to", () => {
    const home = mkdtempSync(join(tmpdir(), "player-one-bedrock-home-"));
    mkdirSync(join(home, ".aws"));
    writeFileSync(
      join(home, ".aws", "config"),
      [
        "[default]",
        "region = us-west-2",
        "",
        "# a comment",
        "[profile prod]",
        "output = json",
        "region = eu-west-1 ; trailing",
        "[profile other]",
        "region = ap-southeast-2",
        "[sso-session prod]",
        "region = us-east-2",
      ].join("\n"),
    );
    const provider = (env: NodeJS.ProcessEnv, cfg?: PlayerOneConfig) =>
      resolveImplicitBedrockProvider({ config: cfg, env: { HOME: home, ...env } });
    // pi-ai leaves an AWS_PROFILE host's region to the SDK, which reads the
    // profile's: the rows are listed there, so Nova, GLM, Mistral and DeepSeek
    // (US regions only) are not offered to a host whose requests go to eu-west-1,
    // and a row that names its regions is offered only where it names eu-west-1.
    const prod = provider({ AWS_PROFILE: "prod" });
    expect(bedrockRegionFromBaseUrl(prod?.baseUrl)).toBe("eu-west-1");
    expect(prod?.models?.length).toBeGreaterThan(0);
    expect(
      prod?.models?.every((model) => curatedBedrockRegions(BEDROCK, model.id)?.includes("eu-west-1") ?? true),
    ).toBe(true);
    expect(prod?.models?.map((model) => model.id)).not.toContain("global.zai.glm-5.3");
    expect(bedrockRegionFromBaseUrl(provider({ AWS_PROFILE: "default" })?.baseUrl)).toBe("us-west-2");
    // An explicit region wins over the profile's, as it does in pi-ai.
    expect(bedrockRegionFromBaseUrl(provider({ AWS_PROFILE: "prod", AWS_REGION: "us-east-2" })?.baseUrl)).toBe(
      "us-east-2",
    );
    const configured = { models: { bedrockDiscovery: { region: "us-east-1" } } } as PlayerOneConfig;
    expect(bedrockRegionFromBaseUrl(provider({ AWS_PROFILE: "prod" }, configured)?.baseUrl)).toBe("us-east-1");
    // AWS_CONFIG_FILE names the file, as the SDK reads it.
    const elsewhere = join(home, "elsewhere");
    writeFileSync(elsewhere, "[profile prod]\nregion = ca-central-1\n");
    expect(resolveAmazonBedrockRegion(undefined, { AWS_PROFILE: "prod", AWS_CONFIG_FILE: elsewhere })).toBe(
      "ca-central-1",
    );
    // A profile with no region, a missing file, junk, or no profile at all: us-east-1.
    expect(resolveAmazonBedrockRegion(undefined, { HOME: home, AWS_PROFILE: "missing" })).toBe("us-east-1");
    expect(resolveAmazonBedrockRegion(undefined, { HOME: join(home, "nowhere"), AWS_PROFILE: "prod" })).toBe(
      "us-east-1",
    );
    writeFileSync(elsewhere, "[profile prod]\nregion = evil.com/x\n");
    expect(resolveAmazonBedrockRegion(undefined, { AWS_PROFILE: "prod", AWS_CONFIG_FILE: elsewhere })).toBe(
      "us-east-1",
    );
    expect(resolveAmazonBedrockRegion(undefined, { HOME: home })).toBe("us-east-1");
  });

  it("takes the host's region in order: config, AWS_REGION, AWS_DEFAULT_REGION, the profile's, then us-east-1", () => {
    const region = (cfg: PlayerOneConfig | undefined, env: NodeJS.ProcessEnv) =>
      bedrockRegionFromBaseUrl(
        resolveImplicitBedrockProvider({ config: cfg, env: { AWS_PROFILE: "x", ...env } })?.baseUrl,
      );
    const configured = { models: { bedrockDiscovery: { region: "eu-central-1" } } } as PlayerOneConfig;
    expect(region(configured, { AWS_REGION: "us-west-2", AWS_DEFAULT_REGION: "us-east-2" })).toBe("eu-central-1");
    expect(region(undefined, { AWS_REGION: "us-west-2", AWS_DEFAULT_REGION: "us-east-2" })).toBe("us-west-2");
    expect(region(undefined, { AWS_DEFAULT_REGION: "us-east-2" })).toBe("us-east-2");
    expect(region(undefined, {})).toBe("us-east-1");
    expect(resolveAmazonBedrockRegion(undefined, { AWS_DEFAULT_REGION: "us-west-2" })).toBe("us-west-2");
    // A value that is not a region name never becomes part of the hostname.
    expect(resolveAmazonBedrockRegion(undefined, { AWS_REGION: "evil.com/x" })).toBe("us-east-1");
    expect(resolveAmazonBedrockRegion(undefined, { AWS_REGION: "us-east-1.evil.com" })).toBe("us-east-1");
  });

  it("lets a stored connection's endpoint win over the host's region, and keeps the catalogue's rows", async () => {
    const explicit: Record<string, ModelProviderConfig> = {
      [BEDROCK]: { baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com", models: [] },
    };
    const implicit = await resolveImplicitProvidersForTest({
      agentDir: tempAgentDir(),
      config: { models: { providers: explicit } } as unknown as PlayerOneConfig,
      env: { AWS_REGION: "us-east-1" },
      explicitProviders: explicit,
    });
    const merged = mergeProviders({ implicit, explicit });
    expect(merged?.[BEDROCK]?.baseUrl).toBe("https://bedrock-runtime.us-west-2.amazonaws.com");
    expect(merged?.[BEDROCK]?.models?.map((model) => model.id)).toEqual(catalogueIds());
  });
});

describe("bedrockRegionFromBaseUrl", () => {
  it("reads the region of a standard Bedrock runtime endpoint only", () => {
    expect(bedrockRegionFromBaseUrl("https://bedrock-runtime.us-east-1.amazonaws.com")).toBe("us-east-1");
    expect(bedrockRegionFromBaseUrl("https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com/")).toBe("us-gov-west-1");
    expect(bedrockRegionFromBaseUrl("https://bedrock-runtime.cn-north-1.amazonaws.com.cn")).toBe("cn-north-1");
  });

  it("builds China's endpoints on amazonaws.com.cn", () => {
    expect(bedrockRuntimeBaseUrl("cn-north-1")).toBe("https://bedrock-runtime.cn-north-1.amazonaws.com.cn");
    expect(bedrockRuntimeBaseUrl("us-east-1")).toBe("https://bedrock-runtime.us-east-1.amazonaws.com");
  });

  it("refuses anything else: other hosts, look-alikes, plain http, credentials, ports", () => {
    for (const url of [
      undefined,
      "",
      "not a url",
      "http://bedrock-runtime.us-east-1.amazonaws.com",
      "https://bedrock-runtime.us-east-1.amazonaws.com.evil.com",
      "https://evil.com/bedrock-runtime.us-east-1.amazonaws.com",
      "https://bedrock-runtime.us-east-1.evil.com",
      "https://user:pass@bedrock-runtime.us-east-1.amazonaws.com", // secret-scan-ok: hostile fixture, no credential
      "https://bedrock-runtime.us-east-1.amazonaws.com:8443",
      "https://vpce-0123.bedrock-runtime.us-east-1.vpce.amazonaws.com",
      "https://bedrock-runtime.not_a_region.amazonaws.com",
    ]) {
      expect(bedrockRegionFromBaseUrl(url), String(url)).toBeUndefined();
    }
  });
});

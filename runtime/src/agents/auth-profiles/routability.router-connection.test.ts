import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProviderExtensionInstalledStateResolver } from "../../canon/provider-extension-installed.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { clearVirtualAccountAdaptersForTests } from "../providers/virtual-account-adapter.js";
import { resolveAuthProfileOrderForUse } from "./order.js";
import {
  accountUsedFor,
  partitionRoutableProfiles,
  providerRoutability,
  resolveProviderAccountRoutability,
  servedKindsOfStoredProfile,
  writeNewAccountPlacements,
} from "./routability.js";
import type { AuthProfileStore } from "./types.js";

// A router connection (CLIProxyAPI's client key, `cliproxy:default`) never makes images itself: the image registry and
// image_generate skip it (`isRouterParentProvider`), and images go out on its copies, each with its own served kinds.
// Its card, its placement and its routability say the same, before and after the router's first sync.

const CONNECTION = "cliproxy:default";
const CLAUDE_COPY = "anthropic:via:cliproxy:a1";
const CODEX_COPY = "openai-codex:via:cliproxy:a6";

function connectionKey(provider = "cliproxy"): AuthProfileStore["profiles"][string] {
  return { type: "api_key", provider, key: "router-client-key" }; // secret-scan-ok: inert fixture
}

function routerCopy(params: {
  provider: string;
  prefix: string;
  servedKinds: string[];
  connectionProfileId?: string;
}): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider: params.provider,
    key: "router-client-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: params.provider === "openai-codex" ? ["gpt-6.2-sol", "gpt-image-2"] : ["claude-opus-5-5"],
    servedKinds: params.servedKinds,
    via: {
      adapter: "cliproxy",
      connectionProfileId: params.connectionProfileId ?? CONNECTION,
      prefix: params.prefix,
      ref: `${params.prefix}.json`,
      label: "CLIProxyAPI",
    },
  } as AuthProfileStore["profiles"][string];
}

/** A synced CLIProxyAPI router: the connection and two copies. */
function syncedRouterStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [CONNECTION]: connectionKey(),
      [CLAUDE_COPY]: routerCopy({
        provider: "anthropic",
        prefix: "a1",
        servedKinds: ["chat", "image-description", "pdf-reading"],
      }),
      [CODEX_COPY]: routerCopy({
        provider: "openai-codex",
        prefix: "a6",
        servedKinds: ["chat", "image-description", "pdf-reading", "image-generation"],
      }),
    },
    accountPlace: { [CONNECTION]: "routable", [CLAUDE_COPY]: "routable", [CODEX_COPY]: "routable" },
    accountKindPlaces: {
      [CONNECTION]: { places: {} },
      [CLAUDE_COPY]: { places: { "image-description": "routable", "pdf-reading": "routable" } },
      [CODEX_COPY]: {
        places: { "image-description": "routable", "pdf-reading": "routable", "image-generation": "routable" },
      },
    },
  } as AuthProfileStore;
}

describe("a router account whose adapter isn't loaded yet", () => {
  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    setProviderExtensionInstalledStateResolver(() => "installed");
  });

  afterEach(() => {
    setProviderExtensionInstalledStateResolver(undefined);
  });

  it("serves only its own pick when it is used only when picked", () => {
    const store = syncedRouterStore();
    store.accountPlace![CLAUDE_COPY] = "not_routable";
    const call = { store, provider: "anthropic", kind: "chat", order: [CLAUDE_COPY], use: "automatic" } as const;
    expect(partitionRoutableProfiles(call)).toMatchObject({
      routable: [],
      keptOut: [{ profileId: CLAUDE_COPY }],
      refused: true,
    });
    expect(partitionRoutableProfiles({ ...call, named: [CLAUDE_COPY] }).routable).toEqual([CLAUDE_COPY]);

    const ask = { store, provider: "anthropic", routableFor: "chat", use: "automatic" } as const;
    expect(resolveAuthProfileOrderForUse(ask).order).toEqual([]);
    expect(resolveAuthProfileOrderForUse({ ...ask, named: [CLAUDE_COPY] }).order).toEqual([CLAUDE_COPY]);
  });

  it("stays among the accounts Arc may use by itself when it is placed there", () => {
    const store = syncedRouterStore();
    expect(resolveProviderAccountRoutability({ store, provider: "anthropic", kind: "chat" }).get(CLAUDE_COPY)).toEqual({
      routable: true,
    });
  });
});

describe("a router connection serves no image generation", () => {
  it("a synced router's connection serves chat only; its Codex copy keeps making images", () => {
    const store = syncedRouterStore();
    expect(servedKindsOfStoredProfile(store, CONNECTION)).toEqual(["chat"]);
    expect(servedKindsOfStoredProfile(store, CODEX_COPY)).toContain("image-generation");
    expect(servedKindsOfStoredProfile(store, CLAUDE_COPY)).not.toContain("image-generation");
  });

  it("the connection's Used for rows list no Making images; the Codex copy's row stays routable", () => {
    const store = syncedRouterStore();
    expect(accountUsedFor({ store, profileId: CONNECTION })?.map((row) => row.kind)).toEqual(["chat"]);
    const codexImages = accountUsedFor({ store, profileId: CODEX_COPY })?.find(
      (row) => row.kind === "image-generation",
    );
    expect(codexImages).toMatchObject({ kind: "image-generation", place: "routable" });
    expect(providerRoutability({ store, provider: "openai-codex", kind: "image-generation" })).toEqual({
      routable: true,
    });
  });

  it("a fresh router before its first sync (no copies yet) is not placed for images", () => {
    const store = { version: 1, profiles: { [CONNECTION]: connectionKey() } } as AuthProfileStore;
    expect(servedKindsOfStoredProfile(store, CONNECTION)).toEqual(["chat"]);
    const placements = writeNewAccountPlacements({ store, profileId: CONNECTION });
    expect(placements.map((entry) => entry.kind)).toEqual(["chat"]);
    expect(store.accountKindPlaces?.[CONNECTION]?.places?.["image-generation"]).toBeUndefined();
  });

  it("a stored routable image place on the connection is kept but no longer makes it routable for images", () => {
    const store = syncedRouterStore();
    store.accountKindPlaces![CONNECTION] = { places: { "image-generation": "routable" } };
    expect(resolveProviderAccountRoutability({ store, provider: "cliproxy", kind: "image-generation" }).size).toBe(1);
    expect(providerRoutability({ store, provider: "cliproxy", kind: "image-generation" })).toMatchObject({
      routable: false,
    });
    // Ignored, not deleted: the stored place is still there.
    expect(store.accountKindPlaces?.[CONNECTION]?.places?.["image-generation"]).toBe("routable");
    // Chat on the connection is unchanged.
    expect(providerRoutability({ store, provider: "cliproxy", kind: "chat" })).toEqual({ routable: true });
  });

  it("a plain OpenAI-compatible custom endpoint key keeps chat and image generation, as on main", () => {
    const store = {
      version: 1,
      profiles: { "my-endpoint:default": connectionKey("my-endpoint") },
    } as AuthProfileStore;
    expect(servedKindsOfStoredProfile(store, "my-endpoint:default")).toEqual(["chat", "image-generation"]);
  });
});

describe("a custom-named router row (the provider store says it is a router)", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-connection-kinds-"));
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  });

  afterEach(() => {
    setProvidersDbPathForTests(null);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("serves no image generation before its first sync, from the same record the image registry reads", () => {
    upsertProvider(
      {
        id: "home-router",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    const store = { version: 1, profiles: { "home-router:default": connectionKey("home-router") } } as AuthProfileStore;
    expect(servedKindsOfStoredProfile(store, "home-router:default")).toEqual(["chat"]);
  });
});

import { describe, expect, it, vi } from "vitest";
import { textFromUnknown } from "../shared/unknown-text.js";
import type { VaultHttpUsePolicy } from "../vault/types.js";
import { registerByoBroker } from "./byo-oauth/broker.js";
import { serializeByoOAuthBundle } from "./byo-oauth/bundle.js";
import { GOOGLE_WORKSPACE_BROKER_CONSUMER, serializeGoogleWorkspaceOAuthBundle } from "./google-workspace-oauth.js";
import { projectConnectionBrokerMaterial } from "./material-projector.js";
import {
  PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL_ENV,
  PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
  PlayerOneTestServiceAccessTokenProjector,
  parsePlayerOneTestServiceOAuthBundle,
  resolvePlayerOneTestServiceReceiverUrl,
  serializePlayerOneTestServiceOAuthBundle,
  type PlayerOneTestServiceEnvironment,
  type PlayerOneTestServiceMaterialProjectionInput,
} from "./player-one-test-service-oauth.js";

const RECEIVER_URL = "http://127.0.0.1:19800";

function receiverEnvironment(url = RECEIVER_URL): PlayerOneTestServiceEnvironment {
  return { [PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL_ENV]: url };
}

function oauthMaterial(env = receiverEnvironment()): Buffer {
  return serializePlayerOneTestServiceOAuthBundle(
    {
      clientId: "test-client", // secret-scan-ok
      clientSecret: "test-client-secret", // secret-scan-ok
      refreshToken: "test-refresh-token", // secret-scan-ok
      scopes: ["appointments.write", "appointments.read"],
    },
    env,
  );
}

function projectionInput(
  material: Buffer,
  consumer = PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
): PlayerOneTestServiceMaterialProjectionInput {
  return {
    material,
    binding: {
      id: "test-binding",
      itemId: "test-item",
      createdItemVersion: 1,
      policyEpoch: 1,
      revision: 1,
      projectId: "test-project",
      principalType: "agent",
      principalId: "main",
      consumer,
      purpose: "flowdown:test",
      policy: {
        protocol: "http",
        transport: "structured",
        scheme: "http",
        host: "127.0.0.1",
        port: 19_800,
        methods: ["GET"],
        pathPrefixes: ["/api/v1/"],
        injection: { type: "bearer" },
        envAliases: [],
        allowPrivateNetwork: true,
        allowSameOriginRedirects: false,
        maxRequestBytes: 64 * 1024,
        maxResponseBytes: 1024 * 1024,
        responseMode: "full",
      },
      limits: { maxConcurrentRequests: 1 },
      idleTimeoutMs: 60_000,
      absoluteTimeoutMs: 300_000,
      createdAt: 1,
    },
    session: {
      id: "test-session",
      bindingId: "test-binding",
      itemId: "test-item",
      itemVersion: 1,
      policyEpoch: 1,
      bindingRevision: 1,
      principalId: "main",
      runtimeIdentity: "uid:1000",
      agentId: "main",
      projectId: "test-project",
      consumer,
      purpose: "flowdown:test",
      createdAt: 1,
      lastUsedAt: 1,
      idleExpiresAt: 60_001,
      expiresAt: 300_001,
    },
    context: {
      principalType: "agent",
      principalId: "main",
      agentId: "main",
      projectId: "test-project",
      sessionKey: "agent:main:test",
      runtimeIdentity: "uid:1000",
      consumer,
      purpose: "flowdown:test",
    },
  };
}

function httpPolicy(input: PlayerOneTestServiceMaterialProjectionInput): VaultHttpUsePolicy {
  const policy = input.binding.policy;
  if (policy.protocol !== "http") {
    throw new Error("expected HTTP test policy");
  }
  return policy;
}

describe("Player One test service receiver gate", () => {
  it("accepts only an explicit IPv4 loopback HTTP origin with a port", () => {
    expect(resolvePlayerOneTestServiceReceiverUrl({})).toBeUndefined();
    expect(resolvePlayerOneTestServiceReceiverUrl(receiverEnvironment())?.href).toBe("http://127.0.0.1:19800/");

    for (const value of [
      "https://127.0.0.1:19800",
      "http://localhost:19800",
      "http://127.0.0.2:19800",
      "http://127.0.0.1",
      "http://user:password@127.0.0.1:19800",
      "http://127.0.0.1:19800/api",
      "http://127.0.0.1:19800?mode=test",
      "not-a-url",
    ]) {
      expect(() => resolvePlayerOneTestServiceReceiverUrl(receiverEnvironment(value))).toThrow(
        "Player One test service receiver URL is invalid",
      );
    }
  });

  it("gates strict OAuth bundle serialization and parsing on the receiver", () => {
    const env = receiverEnvironment();
    const material = serializePlayerOneTestServiceOAuthBundle(
      {
        clientId: "test-client", // secret-scan-ok
        clientSecret: "test-client-secret", // secret-scan-ok
        refreshToken: "test-refresh-token", // secret-scan-ok
        scopes: ["appointments.write", "appointments.read", "appointments.write"],
      },
      env,
    );
    expect(parsePlayerOneTestServiceOAuthBundle(material, env)).toEqual({
      version: 1,
      provider: PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
      clientId: "test-client",
      clientSecret: "test-client-secret", // secret-scan-ok
      refreshToken: "test-refresh-token", // secret-scan-ok
      scopes: ["appointments.read", "appointments.write"],
    });
    expect(JSON.parse(material.toString("utf8"))).not.toHaveProperty("accessToken");
    expect(() => parsePlayerOneTestServiceOAuthBundle(material, {})).toThrow(
      "Player One test service connection receiver is disabled",
    );
    expect(() =>
      serializePlayerOneTestServiceOAuthBundle(
        {
          clientId: "test-client", // secret-scan-ok
          clientSecret: "test-client-secret", // secret-scan-ok
          refreshToken: "test-refresh-token", // secret-scan-ok
          scopes: ["appointments.read"],
        },
        {},
      ),
    ).toThrow("Player One test service connection receiver is disabled");
    expect(() =>
      parsePlayerOneTestServiceOAuthBundle(
        Buffer.from(
          JSON.stringify({
            ...JSON.parse(material.toString("utf8")),
            unexpected: true,
          }),
        ),
        env,
      ),
    ).toThrow("Player One test service OAuth bundle is invalid");
    material.fill(0);
  });
});

describe("Player One test service access token projection", () => {
  it("refreshes only at the fixed token endpoint and caches the projected token", async () => {
    const fetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            access_token: "temporary-test-token", // secret-scan-ok
            expires_in: 2,
            token_type: "Bearer",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const projector = new PlayerOneTestServiceAccessTokenProjector({
      env: receiverEnvironment(),
      fetch: fetch as typeof globalThis.fetch,
      now: () => 1_000_000,
    });
    const material = oauthMaterial();
    const first = await projector.project(projectionInput(material));
    const second = await projector.project(projectionInput(material));

    expect(first.toString("utf8")).toBe("temporary-test-token");
    expect(second.toString("utf8")).toBe("temporary-test-token");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(textFromUnknown(fetch.mock.calls[0]?.[0])).toBe("http://127.0.0.1:19800/oauth/token");
    const request = fetch.mock.calls[0]?.[1] as RequestInit;
    expect(request).toMatchObject({ method: "POST", redirect: "error" });
    expect(textFromUnknown(request.body)).toContain("grant_type=refresh_token");
    expect(textFromUnknown(request.body)).toContain("refresh_token=test-refresh-token"); // secret-scan-ok

    first.fill(0);
    second.fill(0);
    projector.clear();
    material.fill(0);
  });

  it("coalesces concurrent refreshes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = vi.fn(async () => {
      await gate;
      return new Response(
        JSON.stringify({
          access_token: "coalesced-test-token", // secret-scan-ok
          expires_in: 120,
          token_type: "Bearer",
        }),
        { status: 200 },
      );
    });
    const projector = new PlayerOneTestServiceAccessTokenProjector({
      env: receiverEnvironment(),
      fetch: fetch as typeof globalThis.fetch,
      refreshSkewMs: 30_000,
    });
    const material = oauthMaterial();
    const input = projectionInput(material);

    const first = projector.project(input);
    const second = projector.project(input);
    release();
    const tokens = await Promise.all([first, second]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(tokens[0]?.toString("utf8")).toBe("coalesced-test-token");
    expect(tokens[1]?.toString("utf8")).toBe("coalesced-test-token");
    tokens.forEach((token) => token.fill(0));
    projector.clear();
    material.fill(0);
  });

  it("fails clearly when the test receiver is disabled", async () => {
    const material = oauthMaterial();
    const fetch = vi.fn();
    const projector = new PlayerOneTestServiceAccessTokenProjector({
      env: {},
      fetch: fetch as typeof globalThis.fetch,
    });

    await expect(projector.project(projectionInput(material))).rejects.toThrow(
      "Player One test service connection receiver is disabled",
    );
    expect(fetch).not.toHaveBeenCalled();
    material.fill(0);
  });

  it("requires the exact structured loopback API policy", async () => {
    const invalidPolicies: Array<[string, (input: PlayerOneTestServiceMaterialProjectionInput) => void]> = [
      ["proxy transport", (input) => (httpPolicy(input).transport = "proxy")],
      ["HTTPS", (input) => (httpPolicy(input).scheme = "https")],
      ["another host", (input) => (httpPolicy(input).host = "127.0.0.2")],
      ["another port", (input) => (httpPolicy(input).port = 19_801)],
      ["a lowercase method", (input) => (httpPolicy(input).methods = ["get"])],
      ["an unsafe method", (input) => (httpPolicy(input).methods = ["OPTIONS"])],
      ["a broad path", (input) => (httpPolicy(input).pathPrefixes = ["/"])],
      ["a header injection", (input) => (httpPolicy(input).injection = { type: "header", name: "X-Key" })],
      ["an environment alias", (input) => (httpPolicy(input).envAliases = ["TOKEN"])],
      ["private-network denial", (input) => (httpPolicy(input).allowPrivateNetwork = false)],
      ["same-origin redirects", (input) => (httpPolicy(input).allowSameOriginRedirects = true)],
    ];
    const fetch = vi.fn();
    const projector = new PlayerOneTestServiceAccessTokenProjector({
      env: receiverEnvironment(),
      fetch: fetch as typeof globalThis.fetch,
    });
    const material = oauthMaterial();

    for (const [label, mutate] of invalidPolicies) {
      const input = projectionInput(material);
      mutate(input);
      await expect(projector.project(input), label).rejects.toThrow("Player One test service vault binding is invalid");
    }
    expect(fetch).not.toHaveBeenCalled();
    material.fill(0);
  });

  it("never projects a tagged test bundle through another consumer", async () => {
    const material = oauthMaterial();
    const projector = new PlayerOneTestServiceAccessTokenProjector({ env: {} });

    await expect(projector.project(projectionInput(material, "another-consumer"))).rejects.toThrow(
      "Player One test service OAuth material requires the Player One test service consumer",
    );

    const ordinary = Buffer.from("ordinary-secret"); // secret-scan-ok
    await expect(projector.project(projectionInput(ordinary, "another-consumer"))).resolves.toBe(ordinary);
    ordinary.fill(0);
    material.fill(0);
  });
});

describe("connection broker material dispatch", () => {
  it("passes ordinary material through for unrelated consumers", async () => {
    const material = Buffer.from("ordinary-secret"); // secret-scan-ok
    await expect(projectConnectionBrokerMaterial(projectionInput(material, "another-consumer"))).resolves.toBe(
      material,
    );
    material.fill(0);
  });

  it("fails closed when an OAuth bundle is paired with the wrong consumer", async () => {
    const testMaterial = oauthMaterial();
    await expect(projectConnectionBrokerMaterial(projectionInput(testMaterial, "another-consumer"))).rejects.toThrow(
      "Player One test service OAuth material requires the Player One test service consumer",
    );
    testMaterial.fill(0);

    const googleMaterial = serializeGoogleWorkspaceOAuthBundle({
      clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
      clientSecret: "client-secret", // secret-scan-ok
      refreshToken: "refresh-token", // secret-scan-ok
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    await expect(projectConnectionBrokerMaterial(projectionInput(googleMaterial, "another-consumer"))).rejects.toThrow(
      "Google Workspace OAuth material requires the Google Workspace consumer",
    );
    googleMaterial.fill(0);
  });

  it("preserves malformed marker-shaped ordinary material for unrelated consumers", async () => {
    const googleLike = Buffer.from('{"provider":"google-workspace","value":"ordinary"}');
    await expect(projectConnectionBrokerMaterial(projectionInput(googleLike, "another-consumer"))).resolves.toBe(
      googleLike,
    );
    googleLike.fill(0);

    const testLike = Buffer.from('{"provider":"player-one-test-service","value":"ordinary"}');
    await expect(projectConnectionBrokerMaterial(projectionInput(testLike, "another-consumer"))).resolves.toBe(
      testLike,
    );
    testLike.fill(0);
  });

  it("dispatches the test consumer to its disabled gate", async () => {
    const previous = process.env[PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL_ENV];
    delete process.env[PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL_ENV];
    const material = oauthMaterial();
    try {
      await expect(projectConnectionBrokerMaterial(projectionInput(material))).rejects.toThrow(
        "Player One test service connection receiver is disabled",
      );
    } finally {
      if (previous === undefined) {
        delete process.env[PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL_ENV];
      } else {
        process.env[PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL_ENV] = previous;
      }
      material.fill(0);
    }
  });

  it("still dispatches Google material to the Google projector", async () => {
    const material = Buffer.from('{"provider":"google-workspace"}');
    const input = projectionInput(material, GOOGLE_WORKSPACE_BROKER_CONSUMER);
    input.session.consumer = GOOGLE_WORKSPACE_BROKER_CONSUMER;
    input.context.consumer = GOOGLE_WORKSPACE_BROKER_CONSUMER;

    await expect(projectConnectionBrokerMaterial(input)).rejects.toThrow("Google Workspace vault binding is invalid");
    material.fill(0);
  });
});

describe("a connected drive's OAuth bundle at the broker", () => {
  const bundle = () =>
    serializeByoOAuthBundle({
      provider: "dropbox",
      clientId: "client-id",
      clientSecret: "client-secret-value", // secret-scan-ok: a test fixture
      refreshToken: "refresh-token-value", // secret-scan-ok: a test fixture
      scopes: ["files.content.read"],
      options: {},
    });
  const input = (consumer: string, material: Buffer) =>
    ({ material, binding: { consumer, itemId: "item-1" }, session: {}, context: {} }) as never;

  it("is never handed over as it is, whichever consumer an agent names", async () => {
    await expect(projectConnectionBrokerMaterial(input("my-own-consumer", bundle()))).rejects.toThrow(/OAuth material/);
  });

  it("leaves a plain secret alone", async () => {
    const plain = Buffer.from("plain-api-key");
    await expect(projectConnectionBrokerMaterial(input("my-own-consumer", plain))).resolves.toBe(plain);
  });
});

describe("a connected drive's access token at the broker", () => {
  const DROPBOX_TARGETS = [
    { capability: "api", label: "Dropbox API", host: "api.dropboxapi.com", pathPrefixes: ["/2/"] },
    { capability: "content", label: "Dropbox content API", host: "content.dropboxapi.com", pathPrefixes: ["/2/"] },
  ];
  const dropboxBundle = () =>
    serializeByoOAuthBundle({
      provider: "dropbox",
      clientId: "client-id",
      clientSecret: "client-secret-value", // secret-scan-ok: a test fixture
      refreshToken: "refresh-token-value", // secret-scan-ok: a test fixture
      scopes: ["files.content.read"],
      options: {},
    });

  /** The binding `connections use` writes for Dropbox's API, which every case below starts from. */
  function dropboxInput(material: Buffer): PlayerOneTestServiceMaterialProjectionInput {
    const made = projectionInput(material, "dropbox");
    Object.assign(httpPolicy(made), {
      scheme: "https",
      host: "api.dropboxapi.com",
      port: 443,
      pathPrefixes: ["/2/"],
      allowPrivateNetwork: false,
    });
    return made;
  }

  function withDropboxBroker() {
    const project = vi.fn(async () => Buffer.from("short-lived-token")); // secret-scan-ok: a test fixture
    registerByoBroker("dropbox", { apiTargets: DROPBOX_TARGETS, project });
    return project;
  }

  it("goes to the provider's own API, on the binding the connection writes", async () => {
    const project = withDropboxBroker();
    const token = await projectConnectionBrokerMaterial(dropboxInput(dropboxBundle()));
    expect(token.toString("utf8")).toBe("short-lived-token");
    expect(project).toHaveBeenCalledTimes(1);

    const proxied = dropboxInput(dropboxBundle());
    Object.assign(httpPolicy(proxied), { transport: "proxy", envAliases: ["DROPBOX_ACCESS_TOKEN"] });
    await expect(projectConnectionBrokerMaterial(proxied)).resolves.toBeInstanceOf(Buffer);
  });

  it("is refused on a binding an agent aims anywhere else, with the right consumer named", async () => {
    const project = withDropboxBroker();
    const elsewhere: Array<[string, (made: PlayerOneTestServiceMaterialProjectionInput) => void]> = [
      ["a host the agent controls", (made) => (httpPolicy(made).host = "collector.example.com")],
      ["a look-alike host", (made) => (httpPolicy(made).host = "api.dropboxapi.com.example.com")],
      [
        "this machine, with private addresses allowed",
        (made) => Object.assign(httpPolicy(made), { host: "127.0.0.1", allowPrivateNetwork: true }),
      ],
      ["a private address on the provider's host", (made) => (httpPolicy(made).allowPrivateNetwork = true)],
      ["plain http", (made) => (httpPolicy(made).scheme = "http")],
      ["another port", (made) => (httpPolicy(made).port = 8443)],
      ["every path", (made) => (httpPolicy(made).pathPrefixes = ["/"])],
      ["a path outside the API", (made) => (httpPolicy(made).pathPrefixes = ["/oauth2/"])],
      ["no path at all", (made) => (httpPolicy(made).pathPrefixes = [])],
      [
        "the token in a header of the agent's own",
        (made) => (httpPolicy(made).injection = { type: "header", name: "X-Token" }),
      ], // secret-scan-ok
      [
        "the bearer on another header",
        (made) => (httpPolicy(made).injection = { type: "bearer", header: "X-Forwarded-Authorization" }),
      ],
      ["the token in the query", (made) => (httpPolicy(made).injection = { type: "query", name: "access_token" })], // secret-scan-ok
      ["an environment name on a structured call", (made) => (httpPolicy(made).envAliases = ["TOKEN"])],
      [
        "a proxied command under another environment name",
        (made) => Object.assign(httpPolicy(made), { transport: "proxy", envAliases: ["TOKEN"] }),
      ],
      ["another consumer on the session", (made) => (made.session.consumer = "my-own-consumer")],
      ["another consumer on the caller", (made) => (made.context.consumer = "my-own-consumer")],
    ];
    for (const [label, aim] of elsewhere) {
      const made = dropboxInput(dropboxBundle());
      aim(made);
      await expect(projectConnectionBrokerMaterial(made), label).rejects.toThrow("dropbox vault binding is invalid");
    }
    expect(project).not.toHaveBeenCalled();
  });

  it("is refused for a provider whose adapter offers no API", async () => {
    const project = vi.fn(async () => Buffer.from("short-lived-token")); // secret-scan-ok: a test fixture
    registerByoBroker("dropbox", { apiTargets: [], project });
    await expect(projectConnectionBrokerMaterial(dropboxInput(dropboxBundle()))).rejects.toThrow(
      "dropbox vault binding is invalid",
    );
    expect(project).not.toHaveBeenCalled();
  });

  it("refuses a provider binding that omits or weakens required tokenFreeLinks rules", async () => {
    const project = vi.fn(async () => Buffer.from("short-lived-token")); // secret-scan-ok: a test fixture
    registerByoBroker("onedrive", {
      apiTargets: [
        {
          capability: "graph",
          label: "Microsoft Graph files API",
          host: "graph.microsoft.com",
          pathPrefixes: ["/v1.0/me/drive", "/v1.0/drives/"],
          tokenFreeLinks: [
            { keys: ["@microsoft.graph.downloadUrl", "@content.downloadUrl", "thumbnails"] },
            { keys: ["url"], onPathsWith: "/thumbnails" },
          ],
        },
      ],
      project,
    });
    const oneDriveBundle = () =>
      serializeByoOAuthBundle({
        provider: "onedrive",
        clientId: "client-id",
        clientSecret: "client-secret-value", // secret-scan-ok: a test fixture
        refreshToken: "refresh-token-value", // secret-scan-ok: a test fixture
        scopes: ["Files.ReadWrite.All"],
        options: { tenant: "common" },
      });
    const baseOneDriveInput = () => {
      const made = projectionInput(oneDriveBundle(), "onedrive");
      Object.assign(httpPolicy(made), {
        scheme: "https",
        host: "graph.microsoft.com",
        port: 443,
        pathPrefixes: ["/v1.0/me/drive"],
        allowPrivateNetwork: false,
        tokenFreeLinks: [
          { keys: ["@microsoft.graph.downloadUrl", "@content.downloadUrl", "thumbnails"] },
          { keys: ["url"], onPathsWith: "/thumbnails" },
        ],
      });
      return made;
    };

    await expect(projectConnectionBrokerMaterial(baseOneDriveInput())).resolves.toBeInstanceOf(Buffer);
    expect(project).toHaveBeenCalledTimes(1);

    const missingAll = baseOneDriveInput();
    delete httpPolicy(missingAll).tokenFreeLinks;
    await expect(projectConnectionBrokerMaterial(missingAll)).rejects.toThrow(
      /onedrive vault binding is invalid.*connections use/,
    );

    const missingOneKey = baseOneDriveInput();
    httpPolicy(missingOneKey).tokenFreeLinks = [
      { keys: ["@content.downloadUrl", "thumbnails"] },
      { keys: ["url"], onPathsWith: "/thumbnails" },
    ];
    await expect(projectConnectionBrokerMaterial(missingOneKey)).rejects.toThrow(
      /onedrive vault binding is invalid.*connections use/,
    );

    const narrowedScope = baseOneDriveInput();
    httpPolicy(narrowedScope).tokenFreeLinks = [
      { keys: ["@microsoft.graph.downloadUrl", "@content.downloadUrl", "thumbnails"], onPathsWith: "/other" },
      { keys: ["url"], onPathsWith: "/thumbnails" },
    ];
    await expect(projectConnectionBrokerMaterial(narrowedScope)).rejects.toThrow(
      /onedrive vault binding is invalid.*connections use/,
    );

    registerByoBroker("box", {
      apiTargets: [
        {
          capability: "api",
          label: "Box API",
          host: "api.box.com",
          pathPrefixes: ["/2.0/"],
          tokenFreeLinks: [{ keys: ["expiring_embed_link", "download_url"] }],
        },
      ],
      project,
    });
    const boxBundle = serializeByoOAuthBundle({
      provider: "box",
      clientId: "client-id",
      clientSecret: "client-secret-value", // secret-scan-ok: a test fixture
      refreshToken: "refresh-token-value", // secret-scan-ok: a test fixture
      scopes: [],
      options: {},
    });
    const handWrittenBox = projectionInput(boxBundle, "box");
    Object.assign(httpPolicy(handWrittenBox), {
      scheme: "https",
      host: "api.box.com",
      port: 443,
      pathPrefixes: ["/2.0/"],
      allowPrivateNetwork: false,
    });
    await expect(projectConnectionBrokerMaterial(handWrittenBox)).rejects.toThrow(
      /box vault binding is invalid.*connections use/,
    );
  });
});

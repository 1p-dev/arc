import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { setModelSwitch } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { placeKindRows } from "../test-utils/kind-lists.js";
import type { EmbeddingBinding } from "./binding.js";
import { openKindEmbedder } from "./kind-embedder.js";
import { mockPublicPinnedHostname } from "./test-helpers/ssrf.js";
import { EmbeddingModelTurnedOffError } from "./turned-off-error.js";

/** An API key behind a router: the request carries the router's id, and everything Arc keeps carries the model's own. */

vi.mock("../agents/providers/provider-access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/providers/provider-access.js")>()),
  resolveProviderAccess: async ({ provider, modelId }: { provider: string; modelId?: string }) => ({
    ok: true,
    provider,
    apiKey: "fixture-router-key", // secret-scan-ok: inert fixture
    baseUrl: "https://router.example.test/v1",
    profileId: `${provider}:via:cliproxy:a1`,
    wireModelId: `a1/${modelId}`,
  }),
}));

const cfg = {} as PlayerOneConfig;

describe.each(["openai", "voyage", "mistral", "perplexity"])("an embedding model on a %s key behind a router", (id) => {
  const model = realCatalogue.kindDefault("embedding", id, "embedding").id;
  const row = `${id}/${model}`;
  const fetchMock = vi.fn(async (_input?: unknown, _init?: unknown) => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ embedding: [1, 2, 3] }] }),
  }));
  let agentDir: string;
  const open = async (binding: EmbeddingBinding | null) => {
    const opened = await openKindEmbedder({ cfg, binding, agentDir });
    if (!opened.ok) {
      throw new Error(opened.reason);
    }
    return opened.embedder;
  };

  beforeEach(async () => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "embedding-router-"));
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    await placeKindRows({ embedding: [row] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("is recorded by its own name, sent by the router's, and opened again from what was recorded", async () => {
    const first = await open(null);
    expect(first.binding).toEqual({ provider: id, model });
    expect(first.modelKey).toBe(row);
    await first.provider.embedQuery("hello");
    const [, init] = fetchMock.mock.calls[0] ?? [];
    const body = JSON.parse((init as RequestInit | undefined)?.body as string) as { model: string };
    expect(body.model).toBe(`a1/${model}`);
    expect((await open(first.binding)).binding).toEqual(first.binding);
  });

  it("is not called once it is turned off, by an embedder already open or by the index built on it", async () => {
    const opened = await open(null);
    setModelSwitch("embedding", row, "off");
    await expect(opened.provider.embedQuery("hello")).rejects.toBeInstanceOf(EmbeddingModelTurnedOffError);
    await expect(opened.provider.embedBatch(["hello"])).rejects.toBeInstanceOf(EmbeddingModelTurnedOffError);
    const built = await openKindEmbedder({ cfg, binding: opened.binding, agentDir });
    expect(built).toMatchObject({ ok: false, unavailable: { reason: "index-bound", cause: "turned-off" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { foldSpaceProbeError } from "../../knowledge/fold-sources/fold-space.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { FoldSpacesError } from "../../knowledge/fold-spaces/client.js";

/**
 * A refused `memory_accounts.*` or `fold_sources.*` call reaches the page with
 * its code and its sentence, and the log with one line naming the code, Fold's
 * code and status, how long it took, the provider and the host, never the
 * key's reference or the sentence. On mai (17 Nov 2026) four refused Fold
 * account adds left only `res ✗ memory_accounts.add 13437ms`.
 */

const lines = vi.hoisted(() => ({ warn: [] as string[], error: [] as string[] }));
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...original,
    createSubsystemLogger: (subsystem: string) => {
      const real = original.createSubsystemLogger(subsystem);
      return subsystem !== "gateway/memory-accounts" && subsystem !== "gateway/fold-sources"
        ? real
        : {
            ...real,
            warn: (line: string) => lines.warn.push(line),
            error: (line: string) => lines.error.push(line),
          };
    },
  };
});

const service = vi.hoisted(() => ({ addMemoryAccount: vi.fn() }));
vi.mock("../../memory-providers/accounts/service.js", () => service);

const foldSources = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../knowledge/fold-sources/default-service.js", () => ({
  getFoldSourcesService: async () => foldSources,
}));

const { memoryAccountsHandlers } = await import("./memory-accounts.js");
const { foldSourcesHandlers } = await import("./fold-sources.js");

const CREDENTIAL_REF = { source: "vault", provider: "player-one", id: "2063cfe6-0000-4000-8000-000000000001" };

type Reply = [boolean, Record<string, unknown> | undefined, unknown, unknown];

async function call(handlers: typeof memoryAccountsHandlers, method: string, params: Record<string, unknown>) {
  const order: string[] = [];
  const respond = vi.fn(() => {
    order.push(`respond:${lines.warn.length + lines.error.length}`);
  });
  await handlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  } as never);
  return { calls: respond.mock.calls as unknown as Reply[], order };
}

function add(params: Record<string, unknown>) {
  return call(memoryAccountsHandlers, "memory_accounts.add", params);
}

beforeEach(() => {
  lines.warn.length = 0;
  lines.error.length = 0;
  service.addMemoryAccount.mockReset();
  foldSources.create.mockReset();
});

describe("memory_accounts.add refusals", () => {
  it("answers the page with the code and the sentence first, then logs one line with Fold's code and status", async () => {
    service.addMemoryAccount.mockRejectedValue(
      new FoldSourcesError("fold_unavailable", "Fold is unavailable just now, so the spaces were not listed.", {
        foldCode: "identity-unavailable",
        foldStatus: 503,
        foldDetail: "the platform could not verify the caller",
        elapsedMs: 6_012,
      }),
    );
    const { calls, order } = await add({
      provider: "fold-cloud",
      url: "https://query.fold.example/",
      credentialRef: CREDENTIAL_REF,
    });
    expect(calls).toEqual([
      [
        false,
        {
          error: "fold_unavailable",
          message: "Fold is unavailable just now, so the spaces were not listed.",
          details: {
            foldCode: "identity-unavailable",
            foldStatus: 503,
            foldDetail: "the platform could not verify the caller",
            elapsedMs: 6_012,
          },
        },
        undefined,
        undefined,
      ],
    ]);
    expect(order).toEqual(["respond:0"]);
    expect(lines.warn).toHaveLength(1);
    expect(lines.error).toHaveLength(0);
    const line = lines.warn[0];
    expect(line).toContain("[memory-accounts] lvl=warn evt=memory-account-refused");
    for (const field of [
      "method=memory_accounts.add",
      "code=fold_unavailable",
      "foldCode=identity-unavailable",
      "foldStatus=503",
      "elapsedMs=6012",
      "provider=fold-cloud",
      "host=query.fold.example",
    ]) {
      expect(line).toContain(field);
    }
    expect(line).toMatch(/ ms=\d+/);
    expect(line).not.toContain(CREDENTIAL_REF.id);
    expect(line).not.toContain("unavailable just now");
    expect(line).not.toContain("could not verify");
  });

  it("logs a failure nothing named as an error, with its code, and still answers a sentence", async () => {
    service.addMemoryAccount.mockRejectedValue(new Error("vault_unavailable"));
    const { calls } = await add({ provider: "fold-cloud", url: "not a url" });
    const [ok, payload] = calls[0] ?? [];
    expect(ok).toBe(false);
    expect(payload).toMatchObject({ error: "memory_accounts_failed", details: { cause: "vault_unavailable" } });
    expect(typeof payload?.message).toBe("string");
    expect(lines.error).toHaveLength(1);
    expect(lines.error[0]).toContain("code=memory_accounts_failed");
    expect(lines.error[0]).toContain("cause=vault_unavailable");
    expect(lines.error[0]).not.toContain("not a url");
  });

  it("logs no value that lacks an id's shape", async () => {
    service.addMemoryAccount.mockRejectedValue(new FoldSourcesError("memory_account_not_found", "Not found."));
    await add({ provider: "Paste a key here sk-xyz", id: "sk-not-an-id value", url: "https://query.fold.example" });
    expect(lines.warn).toHaveLength(1);
    expect(lines.warn[0]).not.toContain("provider=");
    expect(lines.warn[0]).not.toContain("account=");
    expect(lines.warn[0]).not.toContain("sk-");
  });

  it("logs nothing for an add that worked", async () => {
    service.addMemoryAccount.mockResolvedValue({ account: { id: "fold-cloud:1" }, spaces: [] });
    const { calls } = await add({ provider: "fold-cloud", url: "https://query.fold.example" });
    expect(calls[0]?.[0]).toBe(true);
    expect([...lines.warn, ...lines.error]).toEqual([]);
  });
});

describe("fold_sources refusals", () => {
  it("carries Fold's identity-unavailable as Fold unavailable, with Fold's code and status logged", async () => {
    foldSources.create.mockRejectedValue(
      foldSpaceProbeError(
        new FoldSpacesError({
          status: 503,
          code: "identity-unavailable",
          detail: "the platform could not verify the caller",
          foldAnswered: true,
        }),
      ),
    );
    const { calls } = await call(foldSourcesHandlers, "fold_sources.create", {
      endpointUrl: "https://query.fold.example",
      backend: "fold-spaces",
    });
    const [ok, payload] = calls[0] ?? [];
    expect(ok).toBe(false);
    expect(payload).toMatchObject({
      error: "fold_unavailable",
      message:
        "Fold is unavailable just now, so the fold space could not be checked. Try again in a minute. (Fold answered identity-unavailable, HTTP 503: the platform could not verify the caller.)",
      details: { foldCode: "identity-unavailable", foldStatus: 503 },
    });
    expect(lines.warn).toHaveLength(1);
    expect(lines.warn[0]).toContain("[fold-sources] lvl=warn evt=fold-source-refused");
    expect(lines.warn[0]).toContain("code=fold_unavailable");
    expect(lines.warn[0]).toContain("foldCode=identity-unavailable");
    expect(lines.warn[0]).toContain("foldStatus=503");
    expect(lines.warn[0]).toContain("host=query.fold.example");
  });
});

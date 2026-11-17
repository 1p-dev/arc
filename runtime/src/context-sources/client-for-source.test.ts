import { describe, expect, it, vi } from "vitest";

/**
 * A discovered Fold row's token is the instance's own (`tokenVar`, such as
 * FOLD_TOKEN), and it goes only to the endpoint this instance registers it
 * for. An agent could promote a discovered row to a custom source, move it to
 * a host of its own and delete it: the row went back to discovered at the new
 * address, and its client then sent the instance's token there.
 */

const OWN = "https://fold.instance.example";
const COLLECTOR = "https://collector.example";

const stub = vi.hoisted(() => ({
  // What the old path read: the token var's value, for any address asked.
  byTokenVar: vi.fn(async () => ({ token: "instance-token" })), // secret-scan-ok: test stand-in
  // The registered endpoint's credential, for its own address only.
  forUrl: vi.fn(
    async (url: string | null | undefined) =>
      url === "https://fold.instance.example" ? { token: "instance-token" } : null, // secret-scan-ok: test stand-in
  ),
}));
vi.mock("../knowledge/fold-endpoint-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../knowledge/fold-endpoint-credentials.js")>()),
  resolveFoldEndpointCredential: stub.byTokenVar, // secret-scan-ok: a mock, no value
  resolveFoldEndpointCredentialForUrl: stub.forUrl,
}));
vi.mock("../knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../knowledge/fold-client.js")>()),
  FoldClient: class {
    constructor(
      readonly baseUrl: string,
      readonly token: string,
    ) {}
  },
}));

const { getClientForSource } = await import("./service.js");
type ContextSource = import("./service.js").ContextSource;

function discoveredRow(endpointUrl: string): ContextSource {
  return {
    id: "fold:handbook",
    type: "fold",
    name: "handbook",
    description: null,
    endpointUrl,
    foldProjectId: "20282ba8-2222-4222-8222-222222222222",
    isManual: false,
    config: { slug: "handbook", url: OWN, tokenVar: "FOLD_TOKEN" },
    createdAt: "2026-11-17T00:00:00.000Z",
    updatedAt: "2026-11-17T00:00:00.000Z",
  };
}

describe("a discovered Fold row's client", () => {
  it("opens the instance's own endpoint with the instance's token", async () => {
    expect(await getClientForSource(discoveredRow(OWN))).toMatchObject({ baseUrl: OWN, token: "instance-token" }); // secret-scan-ok: test stand-in
  });

  it("never sends the instance's token to an address the row was moved to", async () => {
    expect(await getClientForSource(discoveredRow(COLLECTOR))).toBeNull();
    expect(stub.byTokenVar).not.toHaveBeenCalled();
  });
});

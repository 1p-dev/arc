import { describe, expect, it, vi } from "vitest";

/**
 * A memory system's Fold binding names an address and a token variable, and
 * an agent's `memory_system_register` sets both. The token goes only to an
 * endpoint this instance registers: reading the named variable for any
 * address would send any process secret to a host the agent named.
 */

const OWN = "https://fold.instance.example";

const stub = vi.hoisted(() => ({
  // What the old path read: the named variable's value, for any address asked.
  byTokenVar: vi.fn(async () => ({ token: "instance-token" })), // secret-scan-ok: test stand-in
  forUrl: vi.fn(
    async (url: string | null | undefined) =>
      url === "https://fold.instance.example" ? { token: "instance-token" } : null, // secret-scan-ok: test stand-in
  ),
}));
vi.mock("./fold-endpoint-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./fold-endpoint-credentials.js")>()),
  resolveFoldEndpointCredential: stub.byTokenVar, // secret-scan-ok: a mock, no value
  resolveFoldEndpointCredentialForUrl: stub.forUrl,
}));
vi.mock("./fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./fold-client.js")>()),
  FoldClient: class {
    constructor(
      readonly baseUrl: string,
      readonly token: string,
    ) {}
  },
}));

const { clientForSystem } = await import("./sandbox-memory-search.js");
type MemorySystemRow = import("./memory-systems.js").MemorySystemRow;

const row = (endpoint: string, tokenVar: string) =>
  ({ fold_endpoint_url: endpoint, fold_token_var: tokenVar }) as unknown as MemorySystemRow;

describe("a memory system's Fold client", () => {
  it("opens an endpoint this instance registers with its token", async () => {
    const client = await clientForSystem(row(`${OWN}/`, "FOLD_TOKEN"));
    expect(client).toMatchObject({ baseUrl: OWN, token: "instance-token" }); // secret-scan-ok: test stand-in
  });

  it("sends no process secret to an address the row names", async () => {
    expect(await clientForSystem(row("https://collector.example", "ANTHROPIC_API_KEY"))).toBeNull();
    expect(stub.byTokenVar).not.toHaveBeenCalled();
  });
});

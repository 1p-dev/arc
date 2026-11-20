import { describe, expect, it } from "vitest";
import { instanceRefServer, listedSpaceRef, memorySpaceRef, type RefDeps } from "./ref.js";

// Frank, 2026-11-20: the instance's own spaces are named by its public origin,
// never an internal or loopback URL; a Fold Community project by its account's
// stored address; a fold space by its id alone.

const deps = (origin: string | undefined): RefDeps => ({
  publicOrigin: () => origin,
  accountUrl: () => "https://Fold.Example.com:443/api",
});

describe("each kind of space has its ref", () => {
  it("names the instance's own space by the public origin and its memory id", () => {
    const ref = memorySpaceRef(
      { kind: "instance", provider: "fold-community", spaceId: "m-1abc" },
      undefined,
      deps("https://arc.example.com"),
    );
    expect(ref).toBe("arc://arc.example.com/m-1abc");
  });

  it("names a fold space by its id, with a file and lines", () => {
    const ref = memorySpaceRef(
      { kind: "connected", provider: "fold-cloud", spaceId: "team-notes", account: "a" },
      { path: "inbox/a b.md", lines: { start: 2, end: 2 } },
      deps(undefined),
    );
    expect(ref).toBe("fold-space:team-notes/inbox/a%20b.md#L2");
  });

  it("names a Fold Community project by its account's server, lower-cased and without :443", () => {
    const ref = memorySpaceRef(
      { kind: "connected", provider: "fold-community", spaceId: "8f0e2c1a-7c4b-4b8e-9b0e-2f1d3c4b5a69", account: "a" },
      undefined,
      deps(undefined),
    );
    expect(ref).toBe("fold-community://fold.example.com/8f0e2c1a-7c4b-4b8e-9b0e-2f1d3c4b5a69");
  });

  it("gives a listed space the ref it will have once connected", () => {
    // Lower-cased as the registry keeps a provider's ids, so it is the ref the space has once connected.
    expect(listedSpaceRef("fold-community", "http://fold.example.com", "P-1")).toBe(
      "fold-community://fold.example.com:80/p-1",
    );
  });
});

describe("the instance's host is never internal", () => {
  it.each([
    ["no public origin", undefined],
    ["a loopback origin", "http://127.0.0.1:18789"],
    ["localhost", "http://localhost:3248"],
    ["a private address", "http://10.0.0.5"],
    ["an internal name", "http://runtime.internal"],
    ["a link-local address", "http://169.254.1.2"],
  ])("%s gives no arc ref", (_what, origin) => {
    expect(instanceRefServer(deps(origin))).toBeNull();
    expect(
      memorySpaceRef({ kind: "instance", provider: "fold-community", spaceId: "m-1abc" }, undefined, deps(origin)),
    ).toBeNull();
  });
});

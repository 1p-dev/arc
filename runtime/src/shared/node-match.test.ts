import { describe, expect, it } from "vitest";
import { resolveNodeIdFromCandidates, resolveNodeMatches } from "./node-match.js";

describe("shared/node-match", () => {
  it("matches candidates by node id, remote ip, normalized name, and long prefix", () => {
    const nodes = [
      { nodeId: "mac-abcdef", displayName: "Mac Studio", remoteIp: "100.0.0.1" },
      { nodeId: "pi-456789", displayName: "Raspberry Pi", remoteIp: "100.0.0.2" },
    ];

    expect(resolveNodeMatches(nodes, "mac-abcdef")).toEqual([nodes[0]]);
    expect(resolveNodeMatches(nodes, "100.0.0.2")).toEqual([nodes[1]]);
    expect(resolveNodeMatches(nodes, "mac studio")).toEqual([nodes[0]]);
    expect(resolveNodeMatches(nodes, "  Mac---Studio!! ")).toEqual([nodes[0]]);
    expect(resolveNodeMatches(nodes, "pi-456")).toEqual([nodes[1]]);
    expect(resolveNodeMatches(nodes, "pi")).toEqual([]);
    expect(resolveNodeMatches(nodes, "   ")).toEqual([]);
  });

  // The name on the standing line, in `nodes devices` and on the Devices page
  // is the label where there is one, so that is the name `node` takes
  // (operator ruling 2026-11-17). The machine's own name behind a label does
  // not resolve: a second "Brave on Windows" is shown as "Brave on Windows (2)",
  // and the name it still reports must not reach it under the first one's name.
  it("matches the name every surface shows, and not the machine name behind a label", () => {
    const first = { nodeId: "browser-aaaaaa", displayName: "Brave on Windows" };
    const second = { nodeId: "browser-bbbbbb", displayName: "Brave on Windows", label: "Brave on Windows (2)" };

    expect(resolveNodeMatches([first, second], "Brave on Windows")).toEqual([first]);
    expect(resolveNodeMatches([first, second], "brave on windows (2)")).toEqual([second]);
    expect(
      resolveNodeIdFromCandidates(
        [
          { ...first, connected: false },
          { ...second, connected: true },
        ],
        "Brave on Windows",
      ),
    ).toBe("browser-aaaaaa");
  });

  it("matches a name written in any script, not only ASCII", () => {
    const nodes = [
      { nodeId: "browser-cccccc", displayName: "Браузер на Windows" },
      { nodeId: "browser-dddddd", displayName: "ブラウザ" },
    ];

    expect(resolveNodeMatches(nodes, "браузер на windows")).toEqual([nodes[0]]);
    expect(resolveNodeMatches(nodes, "ブラウザ")).toEqual([nodes[1]]);
  });

  it("resolves unique matches and prefers a unique connected node", () => {
    expect(
      resolveNodeIdFromCandidates(
        [
          { nodeId: "ios-old", displayName: "iPhone", connected: false },
          { nodeId: "ios-live", displayName: "iPhone", connected: true },
        ],
        "iphone",
      ),
    ).toBe("ios-live");
  });

  it("falls back to raw ambiguous matches when none of them are connected", () => {
    expect(() =>
      resolveNodeIdFromCandidates(
        [
          { nodeId: "ios-a", displayName: "iPhone", connected: false },
          { nodeId: "ios-b", displayName: "iPhone", connected: false },
        ],
        "iphone",
      ),
    ).toThrow(/ambiguous node: iphone.*matches: iPhone, iPhone/);
  });

  it("throws clear unknown and ambiguous node errors", () => {
    expect(() =>
      resolveNodeIdFromCandidates(
        [{ nodeId: "mac-123", displayName: "Mac Studio", remoteIp: "100.0.0.1" }, { nodeId: "pi-456" }],
        "nope",
      ),
    ).toThrow(/unknown node: nope.*known: Mac Studio, pi-456/);

    expect(() =>
      resolveNodeIdFromCandidates(
        [
          { nodeId: "ios-a", displayName: "iPhone", connected: true },
          { nodeId: "ios-b", displayName: "iPhone", connected: true },
        ],
        "iphone",
      ),
    ).toThrow(/ambiguous node: iphone.*matches: iPhone, iPhone/);

    expect(() => resolveNodeIdFromCandidates([], "")).toThrow(/node required/);
  });

  it("lists remote ips in unknown-node errors when display names are missing", () => {
    expect(() =>
      resolveNodeIdFromCandidates([{ nodeId: "mac-123", remoteIp: "100.0.0.1" }, { nodeId: "pi-456" }], "nope"),
    ).toThrow(/unknown node: nope.*known: 100.0.0.1, pi-456/);
  });
});

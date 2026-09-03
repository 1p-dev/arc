import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { displayProcessName } from "../monitors/system-resources";

/**
 * R2 lane C: the Control UI emits `easy-control-ui`.
 *
 * Read out of the source rather than by standing a client up, because the
 * claim is about a literal in two places that must agree: the id in the connect
 * frame and the id signed into the device auth payload. They are signed and
 * verified as the same string, so a change to one and not the other fails
 * authentication for every browser at once -- a thing a mocked connect would
 * not notice.
 *
 * The gateway keeps accepting `openclaw-control-ui`, so a tab still running an
 * older bundle connects unchanged; that half is pinned on the gateway side in
 * `runtime/src/gateway/protocol/client-info.dual-name.test.ts`.
 */
describe("control UI client id", () => {
  // Read by path from the package root rather than through import.meta.url:
  // this suite runs under the UI's jsdom environment, where import.meta.url is
  // not a file: URL.
  const clientPath = path.join(process.cwd(), "src/gateway/client.ts");
  const source = readFileSync(clientPath, "utf8");

  it("is reading the file it means to", () => {
    // Guard against the assertions below passing on an empty or wrong read.
    expect(existsSync(clientPath)).toBe(true);
    expect(source).toContain("buildDeviceAuthPayload");
  });

  it("sends the Easy spelling in the connect frame and in the signed payload", () => {
    const emitted = [...source.matchAll(/(?:clientId|id):\s*"(easy|openclaw)-control-ui"/g)].map(
      (match) => match[0],
    );
    expect(emitted).toHaveLength(2);
    for (const line of emitted) {
      expect(line).toContain("easy-control-ui");
    }
  });

  it("never sends the legacy spelling", () => {
    expect(source).not.toContain('"openclaw-control-ui"');
  });
});

/**
 * The process-name mapper is display only -- the wire keeps the kernel's comm
 * name. It has always folded the legacy comm names onto product names; what is
 * pinned here is that it stays correct AFTER the unit rename, when the comm
 * name itself arrives as the Easy spelling and must pass through untouched
 * rather than be folded a second time.
 */
describe("displayProcessName across the rename", () => {
  it("maps the legacy comm names and passes the Easy ones through", () => {
    expect(displayProcessName("openclaw-gatewa")).toBe("easy-gateway");
    expect(displayProcessName("openclaw")).toBe("easy");
    expect(displayProcessName("easy-gateway")).toBe("easy-gateway");
    expect(displayProcessName("easy")).toBe("easy");
    // Control: an unrelated process keeps its own name.
    expect(displayProcessName("node")).toBe("node");
  });
});

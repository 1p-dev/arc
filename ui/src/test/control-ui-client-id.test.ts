import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The Control UI emits `player-one-control-ui`.
 *
 * Read out of the source rather than by standing a client up, because the
 * claim is about a literal in two places that must agree: the id in the connect
 * frame and the id signed into the device auth payload. They are signed and
 * verified as the same string, so a change to one and not the other fails
 * authentication for every browser at once -- a thing a mocked connect would
 * not notice.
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

  it("sends the same id in the connect frame and in the signed payload", () => {
    const emitted = [...source.matchAll(/(?:clientId|id):\s*"([a-z-]+-control-ui)"/g)].map(
      (match) => match[1],
    );
    expect(emitted).toEqual(["player-one-control-ui", "player-one-control-ui"]);
  });
});

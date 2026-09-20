import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { PERSON_CLIENT_MODES_FOR_TESTS } from "./a2a.js";

/**
 * The mode the browser declares, and the modes the A2A human-only gate admits.
 *
 * TWO IMPLEMENTATIONS, NO IMPORT PATH. The gate is in this package; the value
 * it is judging is a literal in `ui/src/gateway/client.ts`, which the runtime's
 * type-check must not follow an import into (TS6059). So this reads the UI
 * source as text, the way `contract.ui-parity.test.ts` and
 * `canon/agent-execution-kind.ui-parity.test.ts` read theirs.
 *
 * WHAT IT COST TO NOT HAVE THIS. The gate was a deny-list of `cli` and
 * `backend`, and the control UI declares its mode as a bare literal. That
 * literal was `backend`. So `a2a.pair.code` and `a2a.pair.approve` -- the two
 * calls that exist precisely so a PERSON does them -- were refused to the real
 * Connections page, and the only thing that would have said so was somebody
 * opening the page. The independent review read the gate and listed `ui` among
 * the modes that walk past it, which assumes the browser sends `ui`; it did
 * not. A drift a reviewer could not see is exactly what a parity pin is for.
 *
 * The second case is the one that keeps the page signing in at all: the mode
 * goes into the connect frame AND into the device-auth payload the browser
 * signs, the runtime rebuilds that payload from the frame's mode and verifies
 * the signature against it, so two literals that drifted apart would fail every
 * handshake rather than fail quietly.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const uiGatewayClient = path.resolve(here, "..", "..", "..", "..", "ui", "src", "gateway", "client.ts");

function uiSource(): string {
  const source = fs.readFileSync(uiGatewayClient, "utf-8");
  // A by-path reader that silently read a moved or empty file would assert
  // agreement with nothing at all.
  expect(source.length, `${uiGatewayClient} is empty or missing`).toBeGreaterThan(1000);
  return source;
}

/** The single constant the page uses for both the frame and the signature. */
function declaredControlUiMode(source: string): string {
  const declaration = /const\s+CONTROL_UI_CLIENT_MODE\s*=\s*"([a-z]+)"/.exec(source);
  expect(
    declaration,
    "ui/src/gateway/client.ts no longer declares CONTROL_UI_CLIENT_MODE; the gate has nothing to be pinned against",
  ).toBeTruthy();
  return declaration?.[1] ?? "";
}

describe("the A2A human-only gate and the mode the browser declares", () => {
  it("admits the mode the control UI actually sends", () => {
    const mode = declaredControlUiMode(uiSource());
    expect(
      PERSON_CLIENT_MODES_FOR_TESTS.has(mode),
      `the Connections page connects as "${mode}", which the human-only gate refuses: ` +
        `a2a.pair.code, a2a.pair.approve and a2a.pair.claim would all be refused to the person`,
    ).toBe(true);
  });

  it("uses that one constant for the frame and for the signed payload", () => {
    const source = uiSource();
    // The runtime verifies the device signature over a payload it rebuilds from
    // the connect frame's mode. A literal in one place and the constant in the
    // other is a handshake that fails for every browser at once.
    expect(source).toMatch(/clientMode:\s*CONTROL_UI_CLIENT_MODE/);
    expect(source).toMatch(/mode:\s*CONTROL_UI_CLIENT_MODE/);
    expect(source, "a stray hardcoded client mode is back in the connect path").not.toMatch(
      /(clientMode|\bmode):\s*"backend"/,
    );
  });

  it("admits only modes a person is actually sitting in front of", () => {
    // The set is the point: `cli`, `backend`, `node`, `probe` and `test` are
    // automation, and an allow-list is what keeps a mode added later from
    // joining the human side by default.
    expect([...PERSON_CLIENT_MODES_FOR_TESTS].toSorted()).toEqual([
      GATEWAY_CLIENT_MODES.UI,
      GATEWAY_CLIENT_MODES.WEBCHAT,
    ]);
    for (const automated of [
      GATEWAY_CLIENT_MODES.CLI,
      GATEWAY_CLIENT_MODES.BACKEND,
      GATEWAY_CLIENT_MODES.NODE,
      GATEWAY_CLIENT_MODES.PROBE,
      GATEWAY_CLIENT_MODES.TEST,
    ]) {
      expect(PERSON_CLIENT_MODES_FOR_TESTS.has(automated), `${automated} is not a person`).toBe(false);
    }
  });
});

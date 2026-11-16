/**
 * What this computer's Sidekick takes beyond the verbs it lists, read from the feature caps it advertises on
 * connect (Sidekick 1.1.0, `src/infra/sidekick-contract.ts`), and the "update Sidekick" answer for a call that
 * needs one it lacks.
 *
 * A Sidekick from before 1.1.0 advertises none of them, and it does not refuse an input param it does not know:
 *
 * - `replace` on `input.type`: it types the text into the field after what is there, and on Windows reads the
 *   joined value back and answers `confirmed`.
 * - `path` on `input.drag`: it refuses the drag for want of `from`.
 *
 * So a call that needs either is answered "update Sidekick" before anything is sent, unless the computer
 * advertises it, and a list of steps is refused before its first step. `batched` is pacing only, so a computer
 * that does not advertise it is simply not sent it. And a window listing's `enabled` and `owner` are read only
 * from a computer that advertises them; otherwise the same-app rule holds (`nodes-steps.windows.ts`).
 *
 * Sidekick 1.1.1 adds two more: `sidekick.capture:shape`, the capture params (`nodes-capture-shape.ts`), which an
 * older one ignores, so they are simply not sent to it; and `sidekick.input:capture`, points in a capture's image
 * pixels, which an older one would read as window pixels, so a call carrying `capture` is answered "update
 * Sidekick" like `replace` and `dragPath`.
 *
 * The caps replaced a probe the tool sent before the first replace on a connection (Player One 4.0.29), whose
 * refusal told the two companions apart.
 *
 * This compatibility path stays while companions from before 1.1.0 can still connect.
 */

import {
  SIDEKICK_CAPTURE_SHAPE_CAP,
  SIDEKICK_INPUT_BATCHED_CAP,
  SIDEKICK_INPUT_CAPTURE_CAP,
  SIDEKICK_INPUT_PATH_CAP,
  SIDEKICK_INPUT_REPLACE_CAP,
  SIDEKICK_WINDOWS_OWNER_CAP,
} from "../../infra/sidekick-contract.js";
import { INPUT_CLICK_COMMAND, INPUT_DRAG_COMMAND, INPUT_TYPE_COMMAND } from "./nodes-control.js";

/** What a computer's Sidekick advertised it takes, for its connection. */
export type SidekickFeatures = {
  /** `input.drag` takes `path`. */
  path: boolean;
  /** `input.type` takes `replace`. */
  replace: boolean;
  /** The input verbs take `batched`. */
  batched: boolean;
  /** `windows.list` rows carry `enabled` and `owner` (Windows only). */
  windowOwners: boolean;
  /** `screen.capture` takes `maxLongEdge`, `format`, `quality` and `region`, and answers with the geometry. */
  captureShape: boolean;
  /** `input.click` and `input.drag` take `capture`: points in that capture's image pixels. */
  captureInput: boolean;
};

/** The features a connection's caps advertise: none for a Sidekick from before 1.1.0. */
export function readSidekickFeatures(caps: readonly string[] | undefined): SidekickFeatures {
  const has = (cap: string) => caps?.includes(cap) === true;
  return {
    path: has(SIDEKICK_INPUT_PATH_CAP),
    replace: has(SIDEKICK_INPUT_REPLACE_CAP),
    batched: has(SIDEKICK_INPUT_BATCHED_CAP),
    windowOwners: has(SIDEKICK_WINDOWS_OWNER_CAP),
    captureShape: has(SIDEKICK_CAPTURE_SHAPE_CAP),
    captureInput: has(SIDEKICK_INPUT_CAPTURE_CAP),
  };
}

/** The params an older Sidekick does not take, by the name the model gives them. */
const NEWER_PARAMS = {
  dragPath: {
    cap: SIDEKICK_INPUT_PATH_CAP,
    version: "1.1.0",
    to: "drag along a path",
    meanwhile: "draw the stroke as straight drags, point to point",
  },
  replace: {
    cap: SIDEKICK_INPUT_REPLACE_CAP,
    version: "1.1.0",
    to: "set a field's value",
    meanwhile: "select the old text with a foreground ctrl+a (cmd+a on a Mac) and type over it",
  },
  capture: {
    cap: SIDEKICK_INPUT_CAPTURE_CAP,
    version: "1.1.1",
    to: "act on a capture's image pixels",
    meanwhile:
      "turn the image's points into window pixels with the capture's own line (window x = left + image x times the scale across) and send those without capture",
  },
} as const;

export type NewerSidekickParam = keyof typeof NEWER_PARAMS;

/** A call this computer's Sidekick is too old for: the param, the cap it lacks, and the answer. */
export type OlderSidekick = { param: NewerSidekickParam; cap: string; text: string };

/** The answer for an older Sidekick: update it, what for, the cap it lacks, and what to do meanwhile. */
export function olderSidekickText(param: NewerSidekickParam): string {
  const { cap, version, to, meanwhile } = NEWER_PARAMS[param];
  return `update Sidekick (${version} or later) to ${to}: the Sidekick on this computer does not take ${param} (it does not advertise ${cap}), so nothing was sent. Ask the user to update Sidekick on this computer; until then, ${meanwhile}.`;
}

/**
 * The newer param a call to the companion carries and this computer does not take, or null. `path` is what is
 * sent for `dragPath`, and an empty one is no path.
 */
export function olderSidekickFor(
  features: SidekickFeatures,
  command: string,
  params: Record<string, unknown>,
): OlderSidekick | null {
  const older = (param: NewerSidekickParam): OlderSidekick => ({
    param,
    cap: NEWER_PARAMS[param].cap,
    text: olderSidekickText(param),
  });
  const path = params.path;
  if (command === INPUT_DRAG_COMMAND && Array.isArray(path) && path.length > 0 && !features.path) {
    return older("dragPath");
  }
  if (command === INPUT_TYPE_COMMAND && params.replace === true && !features.replace) {
    return older("replace");
  }
  const pointsInCapture = command === INPUT_CLICK_COMMAND || command === INPUT_DRAG_COMMAND;
  if (pointsInCapture && typeof params.capture === "string" && !features.captureInput) {
    return older("capture");
  }
  return null;
}

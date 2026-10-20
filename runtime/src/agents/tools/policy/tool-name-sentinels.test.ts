/**
 * Every allow-list sentinel carries the reserved prefix, so the registration
 * guard that refuses the prefix covers all of them.
 */
import { describe, expect, it } from "vitest";
import { isReservedToolName } from "./tool-name-sentinels.js";
import {
  JAIL_STATUS_UNREADABLE_ALLOW,
  JAILED_TURN_NOTHING_ALLOWED,
  OPEN_TURN_NOT_SANDBOXED_ALLOW,
} from "./turn-allow-list.js";

describe("the allow-list sentinels", () => {
  it("are all reserved names", () => {
    for (const name of [
      ...OPEN_TURN_NOT_SANDBOXED_ALLOW,
      ...JAILED_TURN_NOTHING_ALLOWED,
      ...JAIL_STATUS_UNREADABLE_ALLOW,
    ]) {
      expect(isReservedToolName(name), name).toBe(true);
    }
    // THE CONTROL: an ordinary tool name is not.
    expect(isReservedToolName("read")).toBe(false);
  });
});

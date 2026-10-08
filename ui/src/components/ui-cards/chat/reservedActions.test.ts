// The chat's eager copy of the canon's reserved action names is the canon's,
// and it is the only place under ui-cards that spells either name: everything
// else imports one of the two owners.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as canon from "../host/canon";
import { DISMISS_ACTION, REOPEN_ACTION } from "./reservedActions";

const uiCards = path.resolve(__dirname, "..");

/** Every source file under ui-cards, tests and the gate samples (cards as data, not code that reads actions) left out. */
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "gates" ? [] : sources(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe("the reserved action names", () => {
  it("are the canon's", () => {
    expect(DISMISS_ACTION).toBe(canon.DISMISS_ACTION);
    expect(REOPEN_ACTION).toBe(canon.REOPEN_ACTION);
  });

  it("are spelt nowhere else under ui-cards", () => {
    const spelt = new RegExp(`["'](?:${canon.DISMISS_ACTION}|${canon.REOPEN_ACTION})["']`);
    const offenders = sources(uiCards)
      .filter((file) => spelt.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(uiCards, file));
    expect(offenders).toEqual(["chat/reservedActions.ts"]);
  });
});

// The page reads a failed turn's card with a parser of its own (ui/src/lib/llm-error-classifier.ts), which drops a card
// whose action path it doesn't know. It once lacked "/", so three failures lost the runtime's words and were shown as
// the provider's fault. This runs the page's parser over every reason the runtime has. The UI module is loaded by a
// computed path so the runtime's type-check never follows it out of the package (TS6059).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { REASON_POLICY, type FailoverReason } from "../canon/reason-policy.js";
import { presentTerminalModelFailure } from "./model-fallback-failure.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "llm-error-classifier.ts");

type Card = { title: string; message: string; action: { label: string; path: string } };
type UiModule = {
  parseTerminalModelFailure: (value: unknown) => Card | null;
  isFixedAtTheProviders: (failure: Card) => boolean;
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

const REASONS = Object.keys(REASON_POLICY) as FailoverReason[];
const present = (reason: FailoverReason) =>
  presentTerminalModelFailure({
    attempts: [{ provider: "anthropic", model: "claude-opus-5", error: "boom", reason }],
  });

describe("the page draws every failure card the runtime sends", () => {
  it.each(REASONS)("%s", (reason) => {
    const { title, message, action } = present(reason);
    expect(ui.parseTerminalModelFailure(present(reason))).toMatchObject({ title, message, action });
  });

  it("knows every action path the runtime's type allows", () => {
    const source = readFileSync(path.join(here, "model-fallback-failure.ts"), "utf8");
    const union = /export type TerminalModelFailureAction = \{[\s\S]*?\n {2}path: ([^;]+);/.exec(source)?.[1] ?? "";
    const paths = [...union.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(paths).toContain("/");
    for (const actionPath of paths) {
      const card = { ...present("timeout"), action: { label: "Go", path: actionPath } };
      expect(ui.parseTerminalModelFailure(card)?.action.path, actionPath).toBe(actionPath);
    }
  });

  it("leaves the providers out of exactly the failures no account or model can fix", () => {
    const own = REASONS.filter((reason) => {
      const card = ui.parseTerminalModelFailure(present(reason));
      return card !== null && !ui.isFixedAtTheProviders(card);
    });
    expect(own.toSorted()).toEqual(["format", "gateway_restarting", "invalid_config", "own_fault"]);
  });
});

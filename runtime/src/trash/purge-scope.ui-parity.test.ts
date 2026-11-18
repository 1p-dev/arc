// What the Trash page leaves out of its list has two copies with no import path between them: the UI's
// CHAT_TRASH_VISIBILITY_PARAMS (ui/src/lib/chat-trash.ts, built from the sidebar's fragments in
// ui/src/lib/sidebarSessions.ts, less the passthrough hide) and this package's TRASH_PAGE_VISIBILITY, which the
// trash tool lists and counts by. If they drift, an agent's "the Trash holds 12 chats" is not the page's 12, and a
// purge of what the page shows deletes runs the page never showed.
//
// Shaped after sharing-vocabulary.ui-parity.test.ts, including the computed path: the runtime's type-check must not
// follow an import out of the package. chat-trash.ts itself imports through the UI's `@/` alias, so the fragments are
// read from sidebarSessions.ts and the page's rule (every structural hide, not the passthrough one) is applied here.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { TRASH_PAGE_VISIBILITY } from "./purge-scope.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiLib = path.resolve(here, "..", "..", "..", "ui", "src", "lib");

type UiSidebar = {
  PASSTHROUGH_HIDDEN_KEY_FRAGMENT: string;
  SIDEBAR_HIDDEN_KEY_FRAGMENTS: readonly string[];
  SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS: readonly string[];
};

let ui: UiSidebar;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ path.join(uiLib, "sidebarSessions.ts"))) as UiSidebar;
});

describe("the Trash page's hidden runs, runtime and UI", () => {
  it("leaves out the sidebar's structural hides and keeps its carve-outs, as the page does", () => {
    expect([...TRASH_PAGE_VISIBILITY.excludeSessionKeyContains]).toEqual(
      ui.SIDEBAR_HIDDEN_KEY_FRAGMENTS.filter((fragment) => fragment !== ui.PASSTHROUGH_HIDDEN_KEY_FRAGMENT),
    );
    expect([...TRASH_PAGE_VISIBILITY.allowSessionKeyContains]).toEqual([...ui.SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS]);
  });
});

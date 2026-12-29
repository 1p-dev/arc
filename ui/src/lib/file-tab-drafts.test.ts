/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_STORED_CHARS,
  clearFileDrafts,
  discardFileDraft,
  draftHolder,
  fileDraftNotSaved,
  fileDraftSaved,
  fileDraftState,
  forgetFileDraftMemoryForTests,
  hasFileDraft,
  keepFileDraft,
  leaveFileDraft,
  openFileDraft,
  type DraftHolder,
} from "./file-tab-drafts";

// Unsaved edits of a file tab outlast the tab and a reload. What must hold: nothing typed goes without the person
// saving or discarding it, no key reaches the browser's storage, and nothing is left for whoever signs in next.

const FILE = { workspaceId: "ws1", path: "notes/order.md" };
/** Looks like a key to Arc (32 or more letters and digits), and is none. */
const KEY_LIKE = "k7".repeat(20);

function reload(): void {
  window.dispatchEvent(new Event("pagehide"));
  forgetFileDraftMemoryForTests();
}

function typed(text: string, fileText = "file") {
  const pane = draftHolder(FILE);
  keepFileDraft(pane, text, fileText);
  return pane;
}

const stored = () => Object.keys(window.sessionStorage).map((key) => window.sessionStorage.getItem(key)).join("\n");

afterEach(() => {
  vi.restoreAllMocks();
  clearFileDrafts();
});

describe("a kept draft", () => {
  it("is there after a reload, with the last words typed before it", () => {
    typed("file, and more");
    reload();
    expect(openFileDraft(draftHolder(FILE), "file")).toEqual({ text: "file, and more", fileChanged: false });
  });

  it("is offered for its own file only", () => {
    leaveFileDraft(typed("edited"));
    expect(openFileDraft(draftHolder({ ...FILE, path: "notes/other.md" }), "file")).toBeNull();
    expect(openFileDraft(draftHolder({ ...FILE, workspaceId: "ws2" }), "file")).toBeNull();
  });

  it("says when the file changed since the edits began", () => {
    leaveFileDraft(typed("edited"));
    expect(openFileDraft(draftHolder(FILE), "the agent's file")?.fileChanged).toBe(true);
  });

  it("goes when it is discarded, and when its text is the file's again", () => {
    const pane = typed("edited");
    discardFileDraft(pane);
    expect(hasFileDraft(pane)).toBe(false);
    keepFileDraft(pane, "edited", "file");
    keepFileDraft(pane, "file", "file");
    reload();
    expect(fileDraftState(FILE)).toBeNull();
    expect(stored()).toBe("");
  });

  it("goes when the file came to hold the same text meanwhile", () => {
    leaveFileDraft(typed("edited"));
    expect(openFileDraft(draftHolder(FILE), "edited")).toBeNull();
    expect(fileDraftState(FILE)).toBeNull();
  });
});

describe("a save", () => {
  it("clears the draft", () => {
    const pane = typed("edited");
    expect(fileDraftSaved(pane, "edited")).toBe(false);
    expect(fileDraftState(FILE)).toBeNull();
  });

  it("keeps what was typed while it was running, on top of the saved text", () => {
    const pane = typed("edited");
    keepFileDraft(pane, "edited, and more", "edited");
    expect(fileDraftSaved(pane, "edited")).toBe(true);
    leaveFileDraft(pane);
    expect(openFileDraft(draftHolder(FILE), "edited")).toEqual({ text: "edited, and more", fileChanged: false });
  });

  it("that fails leaves the draft, also after its text was typed back meanwhile", () => {
    const pane = typed("edited");
    // While the save runs, "edited" counts as the file's text.
    keepFileDraft(pane, "edited", "edited");
    expect(fileDraftState(FILE)).toBeNull();
    fileDraftNotSaved(pane, "file");
    leaveFileDraft(pane);
    expect(openFileDraft(draftHolder(FILE), "file")).toEqual({ text: "edited", fileChanged: false });
  });

  it("that ends after its pane has gone clears the draft the pane left", () => {
    const pane = typed("edited");
    leaveFileDraft(pane);
    fileDraftSaved(pane, "edited");
    expect(fileDraftState(FILE)).toBeNull();
  });
});

describe("a save that outlives its pane, with the file opened again meanwhile", () => {
  function openedAgain(text = "edited") {
    const saving = typed(text);
    leaveFileDraft(saving);
    const next = draftHolder(FILE);
    expect(openFileDraft(next, "file")?.text).toBe(text);
    return { saving, next };
  }

  it.each([
    ["succeeds", (saving: DraftHolder) => void fileDraftSaved(saving, "edited")],
    ["fails", (saving: DraftHolder) => fileDraftNotSaved(saving, "file")],
  ])("leaves the words typed since when it %s, also once they were left", (_name, end) => {
    const { saving, next } = openedAgain();
    keepFileDraft(next, "edited, and more", "file");
    leaveFileDraft(next);
    end(saving);
    expect(openFileDraft(draftHolder(FILE), "file")?.text).toBe("edited, and more");
  });

  it.each([
    ["discarded", (next: DraftHolder) => discardFileDraft(next)],
    ["saved", (next: DraftHolder) => void fileDraftSaved(next, "edited")],
  ])("brings nothing back that was %s since, when it fails", (_name, settle) => {
    const { saving, next } = openedAgain();
    settle(next);
    fileDraftNotSaved(saving, "file");
    expect(fileDraftState(FILE)).toBeNull();
  });

  it("brings nothing back that was discarded since, when more was typed before the pane went", () => {
    const { saving, next } = openedAgain("edited, and more");
    discardFileDraft(next);
    fileDraftSaved(saving, "edited");
    expect(fileDraftState(FILE)).toBeNull();
  });
});

describe("the same file in two panes", () => {
  it("keeps both texts, and offers one after the other", () => {
    const first = typed("typed in the first");
    const second = typed("typed in the second");
    keepFileDraft(first, "typed in the first, later", "file");
    leaveFileDraft(first);
    leaveFileDraft(second);
    reload();

    const next = draftHolder(FILE);
    const texts = [openFileDraft(next, "file")?.text];
    fileDraftSaved(next, texts[0]!);
    const other = openFileDraft(next, texts[0]!);
    texts.push(other?.text);
    expect(texts.sort()).toEqual(["typed in the first, later", "typed in the second"]);
    // The file holds the first one now, so saving the second asks.
    expect(other?.fileChanged).toBe(true);
  });

  it("does not offer a pane the draft another one is typing in", () => {
    typed("edited");
    expect(openFileDraft(draftHolder(FILE), "file")).toBeNull();
  });
});

describe("text that can't be stored", () => {
  it("stays in memory when it may hold a key, and takes the text stored before it out of the browser", () => {
    const pane = typed("edited");
    window.dispatchEvent(new Event("pagehide"));
    expect(stored()).toContain("edited");

    keepFileDraft(pane, `edited ${KEY_LIKE}`, "file");
    expect(leaveFileDraft(pane)).toEqual({ stored: false });
    expect(fileDraftState(FILE)).toBe("key");
    expect(stored()).toBe("");
    expect(openFileDraft(draftHolder(FILE), "file")?.text).toBe(`edited ${KEY_LIKE}`);
  });

  it("never stores the file's own text, which may hold a key the edits took out", () => {
    expect(leaveFileDraft(typed("edited", `file ${KEY_LIKE}`))).toEqual({ stored: true });
    expect(stored()).toContain("edited");
    expect(stored()).not.toContain(KEY_LIKE);
  });

  it("is stored again once the key is gone", () => {
    const pane = typed(KEY_LIKE);
    window.dispatchEvent(new Event("pagehide"));
    expect(fileDraftState(FILE)).toBe("key");
    keepFileDraft(pane, "edited", "file");
    expect(leaveFileDraft(pane)).toEqual({ stored: true });
    expect(fileDraftState(FILE)).toBe("stored");
  });

  it("says when it is too big", () => {
    expect(leaveFileDraft(typed("a ".repeat(MAX_STORED_CHARS)))).toEqual({ stored: false });
    expect(fileDraftState(FILE)).toBe("size");
  });

  it.each([
    ["QuotaExceededError", "size"],
    ["SecurityError", "refused"],
  ])("says why when the browser answers %s", (name, why) => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("no", name);
    });
    expect(leaveFileDraft(typed("edited"))).toEqual({ stored: false });
    expect(fileDraftState(FILE)).toBe(why);
    expect(openFileDraft(draftHolder(FILE), "file")?.text).toBe("edited");
  });
});

it("puts nothing back when a save fails after everything was cleared", () => {
  const pane = typed("edited");
  leaveFileDraft(pane);
  clearFileDrafts();
  fileDraftNotSaved(pane, "file");
  window.dispatchEvent(new Event("pagehide"));
  expect(fileDraftState(FILE)).toBeNull();
  expect(stored()).toBe("");
});

it("clears every draft, stored by an earlier page or not", () => {
  leaveFileDraft(typed("edited"));
  reload();
  clearFileDrafts();
  expect(stored()).toBe("");
  expect(openFileDraft(draftHolder(FILE), "file")).toBeNull();
});

// The Pinned items tab's boundary and words (ui/src/components/chat-settings/pinned/): reading the runtime's
// `pins.*` answers (runtime/src/agents/pins/pins-rpc.ts), what the workspace is asked for the file picker, and how
// sizes and who added an item are said. The tab itself is chat-settings-pinned-items.test.tsx.

import { describe, expect, it } from "vitest";
import { readPinsChangeAnswer, readPinsListAnswer } from "@/components/chat-settings/pinned/pins-answer";
import {
  addedByText,
  itemName,
  limitText,
  totalText,
  triggerUpdatedStatus,
  unreadableText,
} from "@/components/chat-settings/pinned/pinned-words";
import { pathFromRoot, suggestionQuery } from "@/components/chat-settings/pinned/useWorkspaceFileSuggestions";

const KEY = "agent:main:thread-1";

describe("reading pins.list", () => {
  it("keeps the runtime's order, the sizes, the limits and the workspace folder", () => {
    const answer = readPinsListAnswer({
      ok: true,
      pins: [
        {
          id: "file:1",
          kind: "file",
          value: "a.md",
          triggers: ["pre-compaction", "post-compaction", "unknown"],
          bytes: 10,
          pinnedBy: "you",
          pinnedAt: "2026-11-13T10:00:00.000Z",
        },
        { id: "tool:x", kind: "tool", value: "x", triggers: ["pre-compaction"], pinnedBy: "loaded", pinnedAt: null },
      ],
      totalBytes: 10,
      limits: { pins: 20, bytes: 153_600, warningBytes: 65_536, textBytes: 65_536 },
      filesRoot: { workspaceId: "ws-1", path: "/teams/writer/" },
    });
    expect(answer).toEqual({
      ok: true,
      list: {
        items: [
          {
            id: "file:1",
            kind: "file",
            value: "a.md",
            triggers: ["pre-compaction", "post-compaction"],
            bytes: 10,
            unreadable: null,
            pinnedBy: { by: "you" },
            pinnedAt: "2026-11-13T10:00:00.000Z",
          },
          {
            id: "tool:x",
            kind: "tool",
            value: "x",
            triggers: [],
            bytes: null,
            unreadable: null,
            pinnedBy: { by: "loaded" },
            pinnedAt: null,
          },
        ],
        totalBytes: 10,
        limits: { pins: 20, bytes: 153_600, warningBytes: 65_536, textBytes: 65_536 },
        refused: null,
        filesRefused: null,
        filesRoot: { workspaceId: "ws-1", path: "teams/writer" },
      },
    });
  });

  it("leaves out a row it cannot read rather than drawing it wrong", () => {
    const answer = readPinsListAnswer({
      ok: true,
      pins: [
        { id: "file:1", kind: "folder", value: "a", pinnedBy: "you" },
        { id: "", kind: "file", value: "a", pinnedBy: "you" },
        { id: "file:2", kind: "file", value: "b.md", pinnedBy: { label: "no key" } },
        { id: "file:3", kind: "file", value: "c.md", bytes: -4, pinnedBy: { sessionKey: "agent:main:arc", label: "Arc" } },
      ],
      totalBytes: "lots",
    });
    expect(answer?.ok && answer.list.items).toEqual([
      {
        id: "file:3",
        kind: "file",
        value: "c.md",
        triggers: [],
        bytes: 0,
        unreadable: null,
        pinnedBy: { by: "session", sessionKey: "agent:main:arc", label: "Arc" },
        pinnedAt: null,
      },
    ]);
    expect(answer?.ok && answer.list.totalBytes).toBe(0);
    expect(answer?.ok && answer.list.limits).toBeNull();
  });

  it("a refusal is an answer with its code and words; anything else is not an answer", () => {
    expect(readPinsListAnswer({ ok: false, code: "unknown_session", message: "No session has that key." })).toEqual({
      ok: false,
      code: "unknown_session",
      message: "No session has that key.",
    });
    expect(readPinsListAnswer(null)).toBeNull();
    expect(readPinsListAnswer({ ok: true })).toBeNull();
    expect(readPinsListAnswer([])).toBeNull();
  });
});

describe("reading pins.add and pins.remove", () => {
  it("gives the items as they now stand and whether it was there already, never the runtime's words for an agent", () => {
    expect(readPinsChangeAnswer({ ok: true, alreadyPinned: true, warning: "pin one short index file", pins: [], totalBytes: 0, note: "" })).toEqual({
      ok: true,
      state: { items: [], totalBytes: 0 },
      alreadyPinned: true,
    });
    expect(readPinsChangeAnswer({ ok: false, code: "refused", message: "No." })).toEqual({ ok: false, code: "refused", message: "No." });
    expect(readPinsChangeAnswer({ ok: false })).toEqual({ ok: false, code: "refused", message: "The change was refused." });
  });
});

describe("what the picker asks the workspace", () => {
  const root = { workspaceId: "ws-1", path: "teams/writer" };

  it("matches the last part of what is typed against names only, under the chat's folder and the folder typed", () => {
    expect(suggestionQuery(root, "brief")).toEqual({ path: "teams/writer", query: "*brief*" });
    expect(suggestionQuery(root, "  notes/br ")).toEqual({ path: "teams/writer/notes", query: "*br*" });
    expect(suggestionQuery(root, "./notes//br")).toEqual({ path: "teams/writer/notes", query: "*br*" });
    expect(suggestionQuery({ workspaceId: "ws-1", path: "" }, "notes/br")).toEqual({ path: "notes", query: "*br*" });
  });

  it("asks nothing for under two characters of a name, or a folder with no name after it", () => {
    expect(suggestionQuery(root, "")).toBeNull();
    expect(suggestionQuery(root, "b")).toBeNull();
    expect(suggestionQuery(root, "notes/")).toBeNull();
    expect(suggestionQuery(root, "notes/b")).toBeNull();
  });

  it("never searches above the chat's folder or from the root", () => {
    expect(suggestionQuery(root, "../secrets")).toBeNull();
    expect(suggestionQuery(root, "notes/../../secrets")).toBeNull();
    expect(suggestionQuery(root, "notes/./brief")).toBeNull();
    expect(suggestionQuery(root, "/etc/passwd")).toBeNull();
  });

  it("offers a hit as a path from the chat's folder, and nothing outside it", () => {
    expect(pathFromRoot(root, "teams/writer/notes/brief.md")).toBe("notes/brief.md");
    expect(pathFromRoot(root, "teams/writer-old/brief.md")).toBeNull();
    expect(pathFromRoot(root, "elsewhere/brief.md")).toBeNull();
    expect(pathFromRoot({ workspaceId: "ws-1", path: "" }, "notes/brief.md")).toBe("notes/brief.md");
  });
});

describe("the words", () => {
  it("says sizes in KB as the runtime counts them, and the total against the limit", () => {
    expect(limitText(150 * 1024)).toBe("150 KB");
    expect(totalText(12_700, 150 * 1024)).toBe("12.4 KB of 150 KB");
    expect(totalText(12_700, null)).toBe("12.4 KB");
  });

  it("names who added an item from the operator's side", () => {
    expect(addedByText({ by: "you" }, KEY)).toBe("Added by you");
    expect(addedByText({ by: "loaded" }, KEY)).toBe("Loaded by the agent");
    expect(addedByText({ by: "session", sessionKey: KEY, label: "writer" }, KEY)).toBe("Added by the agent");
    expect(addedByText({ by: "session", sessionKey: "agent:main:arc", label: "Arc coordinator" }, KEY)).toBe("Added by Arc coordinator");
    expect(addedByText({ by: "session", sessionKey: "agent:main:arc", label: null }, KEY)).toBe("Added by another chat");
  });

  it("names a text by its first words and a file by its path", () => {
    const base = { id: "x", triggers: [], bytes: 1, unreadable: null, pinnedBy: { by: "you" as const }, pinnedAt: null };
    expect(itemName({ ...base, kind: "file", value: "notes/brief.md" })).toBe("notes/brief.md");
    expect(itemName({ ...base, kind: "text", value: "Short\nnote" })).toBe("“Short note”");
    expect(itemName({ ...base, kind: "text", value: "A".repeat(60) })).toBe(`“${"A".repeat(40)}…”`);
    expect(triggerUpdatedStatus({ ...base, kind: "file", value: "notes/brief.md" }, true)).toBe(
      "Pre-compaction reminder turned on for notes/brief.md.",
    );
    expect(triggerUpdatedStatus({ ...base, kind: "file", value: "notes/brief.md" }, false)).toBe(
      "Pre-compaction reminder turned off for notes/brief.md.",
    );
  });

  // A file a writer was replacing as the runtime read it is not a link or a protected file.
  it("says a file that was being written as it was read is not a link", () => {
    expect(unreadableText("changing")).toContain("it was being written as it was read");
    expect(unreadableText("changing")).not.toContain("link");
    expect(unreadableText("refused")).toContain("link or a protected file");
  });
});

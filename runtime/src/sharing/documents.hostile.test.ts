import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentProtectedPathError } from "../infra/agent-protected-path.js";
import type { PanelsState } from "../panels/types.js";
import { admitShareDocument, admitShareDocuments, fileTabSource, type DocumentAdmissionDeps } from "./documents.js";
import { SHARE_DOCUMENT_MAX_BYTES } from "./types.js";

let root: string;
let outside: string;
let deps: DocumentAdmissionDeps;
const caller = { agentId: "general", sessionKey: "agent:general:dashboard:chat" };

function write(relative: string, content = "text"): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "share-docs-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "share-docs-out-"));
  const storePath = path.join(root, "stores", "sessions.db");
  deps = {
    resolveWorkspace: async (workspaceId) => {
      if (workspaceId !== "ws-own" && workspaceId !== "own-slug") {
        throw new Error("workspace_not_found_or_inaccessible");
      }
      return {
        id: "ws-own",
        localPath: root,
        protection: {
          protectedPaths: ["AGENTS.md", "engram", "ROLE.md", "USER.md"],
          protectedExact: [],
          immutablePaths: ["AGENTS.md", "engram"],
        },
      };
    },
    assertReadable: async (realPath) => {
      if (realPath === fs.realpathSync.native(storePath)) {
        throw new AgentProtectedPathError("read");
      }
    },
  };
  write("agreement.md");
  write("stores/sessions.db", "sqlite");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

async function admit(relative: string, workspaceId = "ws-own") {
  return admitShareDocument({ workspaceId, path: relative, caller }, deps);
}

describe("a document is a plain file inside the workspace", () => {
  it("admits a plain file and keys it by its basename", async () => {
    expect(await admit("agreement.md")).toMatchObject({
      ok: true,
      document: { workspaceId: "ws-own", path: "agreement.md", filename: "agreement.md", nameKey: "agreement.md" },
    });
  });

  it.each([
    ["a parent traversal", "../x"],
    ["an absolute path", "/etc/passwd"],
    ["percent-encoded dots", "%2e%2e/x"],
    ["double-encoded dots", "%252e%252e/x"],
    ["a backslash traversal", "a\\..\\b"],
    ["a NUL", "agree\u0000ment.md"],
    ["a dot segment", "./agreement.md"],
    ["a member's incoming send", "shared/0123456789abcdef/incoming/aaaa/bbbb/x.md"],
    ["the transfer inbox", "inbox/0123/x.md"],
  ])("refuses %s as unsafe_path", async (_label, relative) => {
    expect(await admit(relative)).toMatchObject({ ok: false, code: "unsafe_path" });
  });

  it("refuses a directory and a missing file as not_a_file", async () => {
    fs.mkdirSync(path.join(root, "folder"));
    expect(await admit("folder")).toMatchObject({ ok: false, code: "not_a_file" });
    expect(await admit("missing.md")).toMatchObject({ ok: false, code: "not_a_file" });
  });
});

describe("protected and secret files are never shared", () => {
  it.each([
    [".env", "secret_path"],
    [".env.local", "secret_path"],
    ["x/.git/config", "secret_path"],
    [".ssh/id_rsa", "secret_path"],
    [".npmrc", "secret_path"],
    ["AGENTS.md", "protected_path"],
    ["engram/x.md", "protected_path"],
    ["ROLE.md", "protected_path"],
    ["notes/SUGGESTIONS.md", "protected_path"],
    ["stores/sessions.db", "protected_path"],
  ])("refuses %s as %s", async (relative, code) => {
    write(relative);
    expect(await admit(relative)).toMatchObject({ ok: false, code });
  });
});

describe("links out are refused", () => {
  it("refuses the tab's file swapped for a symlink out", async () => {
    fs.writeFileSync(path.join(outside, "secret.md"), "outside");
    fs.rmSync(path.join(root, "agreement.md"));
    fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "agreement.md"));
    expect(await admit("agreement.md")).toMatchObject({ ok: false, code: "outside_workspace" });
  });

  it("refuses a file whose parent folder links out", async () => {
    fs.writeFileSync(path.join(outside, "secret.md"), "outside");
    fs.symlinkSync(outside, path.join(root, "linked"));
    expect(await admit("linked/secret.md")).toMatchObject({ ok: false, code: "outside_workspace" });
  });

  it("refuses a hard link to a file outside", async () => {
    fs.writeFileSync(path.join(outside, "secret.md"), "outside");
    fs.linkSync(path.join(outside, "secret.md"), path.join(root, "linked.md"));
    expect(await admit("linked.md")).toMatchObject({ ok: false, code: "hard_link" });
  });

  it("refuses a folder link inside the workspace to the incoming tree as unsafe_path, on the real path", async () => {
    write("shared/0123456789abcdef/incoming/aaaa/bbbb/agreement.md");
    fs.mkdirSync(path.join(root, "docs"));
    fs.symlinkSync(path.join(root, "shared/0123456789abcdef/incoming/aaaa/bbbb"), path.join(root, "docs", "in"));
    expect(await admit("docs/in/agreement.md")).toMatchObject({ ok: false, code: "unsafe_path" });
  });

  it("refuses a folder link inside the workspace to engram as protected_path, on the real path", async () => {
    write("engram/concepts/decisions/ruling.md"); // identity-scan-ok: synthetic protected workspace path
    fs.mkdirSync(path.join(root, "docs"));
    fs.symlinkSync(path.join(root, "engram"), path.join(root, "docs", "e"));
    expect(await admit("docs/e/concepts/decisions/ruling.md")).toMatchObject({ ok: false, code: "protected_path" });
  });

  it("refuses another agent's workspace file", async () => {
    expect(await admit("agreement.md", "ws-other")).toMatchObject({ ok: false, code: "no_access" });
  });
});

describe("one name per document", () => {
  it("refuses two files sharing a basename, an NFC and NFD pair, and names differing by case", async () => {
    write("a/agreement.md");
    write("Café.md");
    write("Café.md");
    write("Agreement.md");
    const set = (paths: string[]) =>
      admitShareDocuments(
        paths.map((p) => ({ workspaceId: "ws-own", path: p })),
        caller,
        new Set(),
        deps,
      );
    expect(await set(["agreement.md", "a/agreement.md"])).toMatchObject({ ok: false, code: "name_taken" });
    expect(await set(["Café.md", "Café.md"])).toMatchObject({ ok: false, code: "name_taken" });
    expect(await set(["Agreement.md", "agreement.md"])).toMatchObject({ ok: false, code: "name_taken" });
    expect(await set(["agreement.md"])).toMatchObject({ ok: true });
  });

  it("refuses a file of 64 MiB plus one byte", async () => {
    const big = path.join(root, "big.bin");
    const handle = fs.openSync(big, "w");
    fs.ftruncateSync(handle, SHARE_DOCUMENT_MAX_BYTES + 1);
    fs.closeSync(handle);
    expect(await admit("big.bin")).toMatchObject({ ok: false, code: "too_large" });
  });
});

describe("only a file tab's source counts", () => {
  const state = {
    v: 1,
    tabs: [
      {
        id: "t1",
        kind: "file",
        title: "Agreement",
        source: { workspaceId: "ws-own", path: "agreement.md" },
        view: { selected: "other.md" },
        openedBy: "operator",
        openedAt: 1,
      },
      {
        id: "t2",
        kind: "folder",
        title: "Files",
        source: { workspaceId: "ws-own", path: "" },
        view: { selected: "agreement.md" },
        openedBy: "operator",
        openedAt: 1,
      },
    ],
    activeTabId: "t1",
    nextId: 3,
    rev: 1,
  } as PanelsState;

  it("takes a file tab's source.path, never the sibling it was stepped to, and refuses an unknown tab", () => {
    expect(fileTabSource(state, "t1")).toEqual({ ok: true, workspaceId: "ws-own", path: "agreement.md" });
    expect(fileTabSource(state, "t9")).toMatchObject({ ok: false, code: "tab_not_found" });
  });

  it("takes the file open in a Files tab, and refuses a Files tab with none open and a tab of another kind", () => {
    const more = {
      ...state,
      tabs: [
        ...state.tabs,
        {
          id: "t3",
          kind: "folder",
          title: "Files",
          source: { workspaceId: "ws-own", path: "" },
          openedBy: "operator",
          openedAt: 1,
        },
        {
          id: "t4",
          kind: "url",
          title: "Site",
          source: { url: "https://example.com" },
          openedBy: "agent",
          openedAt: 1,
        },
      ],
    } as PanelsState;
    expect(fileTabSource(more, "t2")).toEqual({ ok: true, workspaceId: "ws-own", path: "agreement.md" });
    expect(fileTabSource(more, "t3")).toMatchObject({ ok: false, code: "not_a_file" });
    expect(fileTabSource(more, "t4")).toMatchObject({ ok: false, code: "not_a_file" });
  });
});

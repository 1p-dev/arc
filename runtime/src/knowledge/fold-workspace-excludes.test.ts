import path from "node:path";
import { describe, expect, it } from "vitest";
import { A2A_TRANSFER_INBOX_FOLDER } from "../a2a/files/transfer-inbox-folder.js";
import {
  SHARE_FOLDER,
  SHARE_INCOMING_FOLDER,
  isCrossedContentPath,
  shareCopyPath,
  shareIncomingFolder,
} from "../sharing/paths.js";
import {
  FOLD_CAPTURE_EXCLUDE_VERSION,
  FOLD_WORKSPACE_ROOT_EXCLUDES,
  mergeWorkspaceRootExcludes,
  workspaceRootExcludesMissing,
} from "./fold-workspace-excludes.js";

const SHARE_ID = "11111111-1111-4111-8111-111111111111";
const SENDER = "22222222-2222-4222-8222-222222222222";
const SEND_ID = "33333333-3333-4333-8333-333333333333";

function excluded(relativePath: string): boolean {
  return FOLD_WORKSPACE_ROOT_EXCLUDES.some((pattern) => path.matchesGlob(relativePath, pattern));
}

describe("Fold root excludes and shares (finding 27)", () => {
  it("a root attachment leaves out every share's incoming folder and keeps the copies", () => {
    const incoming = `${shareIncomingFolder("owner-key", SHARE_ID, SENDER, SEND_ID)}/agreement.md`;
    expect(incoming.startsWith(`${SHARE_FOLDER}/`)).toBe(true);
    expect(incoming.split("/")[2]).toBe(SHARE_INCOMING_FOLDER);
    expect(excluded(incoming)).toBe(true);
    expect(excluded(shareCopyPath("owner-key", SHARE_ID, "agreement.md"))).toBe(false);
    expect(excluded("notes/shared/incoming.md")).toBe(false);
  });

  it("an attachment patched by the version-1 pass is missing the incoming pattern, so a later pass patches it again", () => {
    expect(FOLD_CAPTURE_EXCLUDE_VERSION).toBeGreaterThanOrEqual(2);
    expect(workspaceRootExcludesMissing(["captures/**", ".prompt-capture.json"])).toBe(true);
    expect(workspaceRootExcludesMissing(mergeWorkspaceRootExcludes(["captures/**", ".prompt-capture.json"]))).toBe(
      false,
    );
  });
});

describe("Fold root excludes and the A2A transfer inbox (FB-A6)", () => {
  it("every root attachment, jailed or not, leaves out the transfer inbox, which is crossed content everywhere else", () => {
    const received = `${A2A_TRANSFER_INBOX_FOLDER}/ab12cd34/notes.md`;
    expect(isCrossedContentPath(received)).toBe(true);
    expect(excluded(received)).toBe(true);
    expect(mergeWorkspaceRootExcludes([])).toContain(`${A2A_TRANSFER_INBOX_FOLDER}/**`);
    expect(excluded("notes/inbox/x.md")).toBe(false);
  });

  it("an attachment patched by the version-2 pass is missing the inbox pattern, so the version-3 pass patches it again", () => {
    expect(FOLD_CAPTURE_EXCLUDE_VERSION).toBe(3);
    const version2 = ["captures/**", ".prompt-capture.json", `${SHARE_FOLDER}/*/${SHARE_INCOMING_FOLDER}/**`];
    expect(workspaceRootExcludesMissing(version2)).toBe(true);
    expect(workspaceRootExcludesMissing(mergeWorkspaceRootExcludes(version2))).toBe(false);
  });
});

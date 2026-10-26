import path from "node:path";
import { describe, expect, it } from "vitest";
import { SHARE_FOLDER, SHARE_INCOMING_FOLDER, shareCopyPath, shareIncomingFolder } from "../sharing/paths.js";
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

  it("an attachment patched by the version-1 pass is missing the incoming pattern, so the version-2 pass patches it again", () => {
    expect(FOLD_CAPTURE_EXCLUDE_VERSION).toBe(2);
    expect(workspaceRootExcludesMissing(["captures/**", ".prompt-capture.json"])).toBe(true);
    expect(workspaceRootExcludesMissing(mergeWorkspaceRootExcludes(["captures/**", ".prompt-capture.json"]))).toBe(
      false,
    );
  });
});

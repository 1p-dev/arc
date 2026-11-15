/**
 * A share may start with no files (Frank, 2026-11-15: "i should be able to
 * start a share even if there are no files yet"): the other agents join and
 * work in the chat, and files are added later from the dialog.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexEnsureRow } from "../../chat-catalog/session-index.js";
import { writePanels } from "../../panels/store.js";
import { createShare, updateShareSettings } from "../service.js";
import { listShareDocuments } from "../store-documents.js";
import { listShareRoster } from "../store-roster.js";
import { getShareByLocalId } from "../store.js";
import type { ShareAuthority } from "../types.js";
import { setupShareFilesWorld, T0, type ShareFilesWorld } from "./share-files.test-helpers.js";

const PERSON: ShareAuthority = { kind: "operator", connection: { personDriven: true } };

let world: ShareFilesWorld;
let previousUrl: string | undefined;

beforeEach(async () => {
  previousUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://owner.example";
  world = await setupShareFilesWorld();
});

afterEach(() => {
  world.dispose();
  if (previousUrl === undefined) {
    delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  } else {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = previousUrl;
  }
});

describe("a share with no files yet", () => {
  it("is made with its link and its owner on the roster, and holds no documents", async () => {
    const made = await createShare(PERSON, { kind: "files", sessionKey: world.sessionKey, documents: [] }, T0);
    if (!made.ok) {
      throw new Error(made.message);
    }
    expect(made.link).toMatch(/^https:\/\/owner\.example\/__a2a__\/join\//);
    expect(made.share).toMatchObject({ kind: "files", state: "active", role: "owner" });
    expect(made.share.name.length).toBeGreaterThan(0);
    expect(listShareDocuments(made.share.localId)).toEqual([]);
    expect(listShareRoster(made.share.localId).map((member) => member.isOwner)).toEqual([true]);
  });

  it("takes files later, from a tab in the chat, as any share does", async () => {
    const made = await createShare(PERSON, { kind: "files", sessionKey: world.sessionKey, documents: [] }, T0);
    if (!made.ok) {
      throw new Error(made.message);
    }
    sessionIndexEnsureRow(world.sessionKey);
    writePanels(world.sessionKey, {
      v: 1,
      tabs: [
        {
          id: "t1",
          kind: "file",
          title: "agreement.md",
          source: { workspaceId: world.workspaceId, path: "docs/agreement.md" },
          openedBy: "operator",
          openedAt: T0,
        },
      ],
      activeTabId: "t1",
      nextId: 2,
      rev: 1,
    } as never);
    const before = getShareByLocalId(made.share.localId)?.rosterNumber ?? 0;
    const added = await updateShareSettings(
      PERSON,
      { shareId: made.share.shareId, patch: { addTabs: [{ tabId: "t1" }] } },
      T0 + 1,
    );
    expect(added.ok).toBe(true);
    expect(listShareDocuments(made.share.localId)).toEqual([
      expect.objectContaining({ filename: "agreement.md", state: "on", path: "docs/agreement.md" }),
    ]);
    expect(getShareByLocalId(made.share.localId)?.rosterNumber).toBeGreaterThan(before);
  });

  it("is never made by an agent on its own say", async () => {
    const agent: ShareAuthority = { kind: "agent", agentId: "share-files-agent", sessionKey: world.sessionKey };
    expect(await createShare(agent, { kind: "files", sessionKey: world.sessionKey, documents: [] }, T0)).toMatchObject({
      ok: false,
      code: "authority_refused",
    });
  });
});

/**
 * In a chat filed in a project, a received send lands in the chat's own
 * agent's workspace (`destination.ts`, by design) while the copy is the tab's
 * file in the project's workspace. Both texts the model reads gave the two as
 * bare paths, so on mai the owner agent read the incoming in the project's
 * workspace and got ENOENT (the third live journey, F8,
 * engram/inbox/2026-10-27-sharing-live-journey-3.md). The announcement and the
 * `[Shared]` block now name each path's workspace when the two differ; a chat
 * whose copy is in the agent's own workspace reads as before.
 *
 * The project's workspace here is a second workspace holding the copy, which
 * is all the texts read: the document row's workspace against the landing.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { buildShareContext } from "../context.js";
import { SHARE_FOLDER, SHARE_INCOMING_FOLDER, shareTag } from "../paths.js";
import { getShareSend } from "../sends.js";
import { getShareRosterMember } from "../store-roster.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import {
  MEMBER_ID,
  landAcceptedSet,
  memberAnnouncement,
  setupShareFilesWorld,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";

let world: ShareFilesWorld;

afterEach(() => {
  world?.dispose();
});

/** Move the world's copy into a project's workspace, as a file tab of a chat filed in that project shows it. */
async function copyInProjectWorkspace(): Promise<string> {
  const root = path.join(world.env.directory, "workspaces", "agreements-project");
  const project = await workspaceCreate({ name: "Agreements project", localPath: root });
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "agreement.md"), "clause one\n");
  getPlayerOneDb()
    .prepare("UPDATE share_documents SET workspace_id = ? WHERE share_local_id = ?")
    .run(project.id, world.share().localId);
  return project.id;
}

/** A member's send arrives, lands and settles; answers where it landed. */
async function sendArrives(): Promise<string> {
  const sender = getShareRosterMember(world.share().localId, MEMBER_ID);
  if (!sender) {
    throw new Error("no member");
  }
  const announced = memberAnnouncement(world);
  const answer = await receiveShareSend({ share: world.share(), sender, body: announced.body });
  if (!answer.ok) {
    throw new Error(`refused: ${answer.reason}`);
  }
  landAcceptedSet(world, announced.setId, announced.content);
  await settleInboundShareSet(announced.setId);
  const row = getShareSend(world.share().localId, MEMBER_ID, announced.body.sendId as string);
  if (!row?.incomingPath) {
    throw new Error("the send did not land");
  }
  return row.incomingPath;
}

function arrivedText(): string {
  const entry = world.effects.entries.find((candidate) => (candidate.data as { event?: string }).event === "arrived");
  return typeof entry?.text === "string" ? entry.text : "";
}

function incomingFolder(): string {
  const share = world.share();
  return `${SHARE_FOLDER}/${shareTag(share.ownerKeyId, share.shareId)}/${SHARE_INCOMING_FOLDER}/`;
}

describe("in a chat filed in a project, the incoming and the copy name their workspaces (the third live journey, F8)", () => {
  it("the announcement and the [Shared] block name the agent's workspace for the incoming and the project's for the copy", async () => {
    world = await setupShareFilesWorld();
    const projectWorkspaceId = await copyInProjectWorkspace();
    const incomingPath = await sendArrives();

    const text = arrivedText();
    expect(text).toContain(
      `It is at ${JSON.stringify(incomingPath)} in workspace ${JSON.stringify(world.workspaceId)};`,
    );
    expect(text).toContain(`your copy is "docs/agreement.md" in workspace ${JSON.stringify(projectWorkspaceId)}.`);

    expect(buildShareContext(world.sessionKey)).toContain(
      `your copy is "docs/agreement.md" in workspace ${JSON.stringify(projectWorkspaceId)}; sends arrive under ${JSON.stringify(incomingFolder())} in workspace ${JSON.stringify(world.workspaceId)}`,
    );
  });

  it("a chat whose copy is in the agent's own workspace names no workspace in the announcement, and the block names the copy's alone", async () => {
    world = await setupShareFilesWorld();
    const incomingPath = await sendArrives();

    const text = arrivedText();
    expect(text).toContain(`It is at ${JSON.stringify(incomingPath)}; your copy is "docs/agreement.md".`);
    expect(text).not.toContain("in workspace");

    // The copy's workspace is always named, so the agent can open it in a tab (operator, 2026-10-27);
    // where sends land only when it is another one.
    const block = buildShareContext(world.sessionKey);
    expect(block).toContain(
      `your copy is "docs/agreement.md" in workspace ${JSON.stringify(world.workspaceId)}; sends arrive under ${JSON.stringify(incomingFolder())}`,
    );
    expect(block.match(/in workspace/g)).toHaveLength(1);
  });
});

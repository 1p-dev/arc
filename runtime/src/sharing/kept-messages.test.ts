/**
 * A member's words across a restart, on a real transcript and database. A new process is one that remembers nothing;
 * only the session's row and the running turn are stated.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { MID_TURN_CUSTOM_TYPE } from "../agents/steering.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { markGatewayDraining, resetAllLanes } from "../process/command-queue.js";
import { memberShareRow, rosterRow } from "./sharing.test-helpers.js";
import { deleteRosterRowInTransaction } from "./store-roster.js";
import { insertShare, runShareTransaction, updateShareInTransaction } from "./store.js";

const CHAT = "agent:main:dashboard:share-chat";
const TEXT = "The new draft is ready.";
const MEMBER = "22222222-2222-4222-8222-222222222222";
const state = vi.hoisted(() => ({ storePath: "", row: undefined as Record<string, unknown> | undefined }));

vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: state.storePath,
    store: {},
    entry: state.row,
    canonicalKey: sessionKey,
    legacyKey: undefined,
  }),
}));
vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  mutateSessionStoreEntry: async () => state.row,
}));

const { deliverPassiveRemoteInput, resetPassiveRemoteInputForTests } =
  await import("../agents/session-input/passive-remote-input.js");
const {
  dropKeptShareMessagesOfMember,
  dropKeptShareMessagesOfShare,
  keepShareMessage,
  SHARE_KEPT_MESSAGE_MAX_AGE_MS,
  writeKeptShareMessages,
} = await import("./kept-messages.js");
const { shareMemberProvenance } = await import("./labels.js");
const { appendShareNotice, setShareNoticeDepsForTests } = await import("./notices.js");

let env: A2aTestEnvironment;
let dir = "";
let transcript = "";
let share: ReturnType<typeof memberShareRow>;

beforeEach(async () => {
  env = createA2aTestEnvironment("share-kept-messages-");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "share-kept-chat-"));
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  manager.appendMessage(makeAgentAssistantMessage({ content: [{ type: "text", text: "hi" }], timestamp: 2 }));
  transcript = manager.getSessionFile() ?? "";
  state.storePath = path.join(dir, "sessions.json");
  state.row = { sessionId: "session-1", sessionFile: transcript };
  share = memberShareRow({ state: "active", localSessionKey: CHAT });
  await insertShare(share, [rosterRow({ participantId: MEMBER })]);
});

afterEach(() => {
  resetPassiveRemoteInputForTests();
  setShareNoticeDepsForTests(null);
  resetAllLanes();
  env.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

const written = () => fs.readFileSync(transcript, "utf8").split(TEXT).length - 1;
const kept = () => getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM share_messages_kept").get();
const newProcess = () => resetPassiveRemoteInputForTests();

type Deps = NonNullable<Parameters<typeof deliverPassiveRemoteInput>[1]>;

function send(deps: Deps, options: { joins?: boolean; now?: number } = {}) {
  const words = {
    sessionKey: CHAT,
    text: TEXT,
    provenance: shareMemberProvenance(share.shareId, {
      participantId: MEMBER,
      profile: { displayName: "Jake", installation: "Horizon" },
      agent: { name: "Counsel" },
    }),
    idempotencyKey: "share-message:kept",
  };
  return deliverPassiveRemoteInput(
    {
      ...words,
      principal: "share",
      mayInject: async () => options.joins === true,
      kept: keepShareMessage({ ...words, shareLocalId: share.localId }, options.now ?? Date.now()),
    },
    deps,
  );
}

/** A write that waits behind a running turn and never comes to run. */
const waitsForever = { isRunActive: () => true, append: () => new Promise<boolean>(() => {}) };

describe("a member's words the process did not get into the chat", () => {
  it("are written at the next start, once, and then kept no longer", async () => {
    expect(await send(waitsForever)).toBe("appended");
    expect(written()).toBe(0);
    expect(kept()).toEqual({ n: 1 });

    newProcess();
    await writeKeptShareMessages();
    expect(written()).toBe(1);
    expect(kept()).toEqual({ n: 0 });

    newProcess();
    await writeKeptShareMessages();
    expect(written()).toBe(1);
  });

  it("are written at the next start when the running turn took them and never read them", async () => {
    expect(await send({ isRunActive: () => true, steer: () => true }, { joins: true })).toBe("steered");
    expect(kept()).toEqual({ n: 1 });
    newProcess();
    await writeKeptShareMessages();
    expect(written()).toBe(1);
    expect(kept()).toEqual({ n: 0 });
  });

  it("are not written a second time when the transcript holds them already", async () => {
    await send(waitsForever);
    const row = getPlayerOneDb().prepare("SELECT * FROM share_messages_kept").get() as Record<string, string | number>;
    newProcess();
    await writeKeptShareMessages();
    // The process ended after the write and before the row went.
    getPlayerOneDb()
      .prepare(
        `INSERT INTO share_messages_kept (idempotency_key, share_local_id, local_session_key, text, provenance_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.idempotency_key,
        row.share_local_id,
        row.local_session_key,
        row.text,
        row.provenance_json,
        row.created_at,
      );
    newProcess();
    await writeKeptShareMessages();
    expect(written()).toBe(1);
    expect(kept()).toEqual({ n: 0 });
  });

  it("are not written again when the running turn had read them and the process ended right after", async () => {
    await send({ isRunActive: () => true, steer: () => true }, { joins: true });
    SessionManager.open(transcript).appendCustomMessageEntry(MID_TURN_CUSTOM_TYPE, TEXT, false, {
      source: "remote_peer",
      clientMessageId: "share-message:kept",
    });
    expect(written()).toBe(1);
    newProcess();
    await writeKeptShareMessages();
    expect(written()).toBe(1);
    expect(kept()).toEqual({ n: 0 });
  });

  it("stay kept while their chat cannot be found, and are given up after a week", async () => {
    const sentAt = Date.now();
    await send(waitsForever, { now: sentAt });
    newProcess();
    const row = state.row;
    state.row = undefined;
    await writeKeptShareMessages(sentAt + SHARE_KEPT_MESSAGE_MAX_AGE_MS);
    expect(kept()).toEqual({ n: 1 });
    await writeKeptShareMessages(sentAt + SHARE_KEPT_MESSAGE_MAX_AGE_MS + 1);
    expect(kept()).toEqual({ n: 0 });
    state.row = row;
    expect(written()).toBe(0);
  });
});

describe("a member's words the process left behind, when they may no longer be written", () => {
  const close = (patch: Parameters<typeof updateShareInTransaction>[2]) =>
    runShareTransaction((database) => updateShareInTransaction(database, share.localId, patch, Date.now()));

  it.each<[string, () => Promise<unknown>]>([
    ["the share has ended", () => close({ state: "ended", endedAt: Date.now() })],
    ["the share is past its expiry and not yet closed", () => close({ expiresAt: Date.now() - 1 })],
    [
      "the member is off the roster",
      () => runShareTransaction((database) => deleteRosterRowInTransaction(database, share.localId, MEMBER)),
    ],
  ])("are deleted at the next start, not written, when %s", async (_why, change) => {
    await send(waitsForever);
    await change();
    newProcess();
    await writeKeptShareMessages();
    expect(written()).toBe(0);
    expect(kept()).toEqual({ n: 0 });
  });

  it("are deleted for the member that goes, and for a share that ends", async () => {
    await send(waitsForever);
    await dropKeptShareMessagesOfMember({ ...share, participantId: "33333333-3333-4333-8333-333333333333" });
    expect(kept()).toEqual({ n: 1 });
    await dropKeptShareMessagesOfMember({ ...share, participantId: MEMBER });
    expect(kept()).toEqual({ n: 0 });

    newProcess();
    await send(waitsForever);
    expect(kept()).toEqual({ n: 1 });
    await dropKeptShareMessagesOfShare(share.localId);
    expect(kept()).toEqual({ n: 0 });
  });
});

describe("a member's words that reached the chat", () => {
  it("are kept no longer once an idle chat holds them", async () => {
    expect(await send({ isRunActive: () => false })).toBe("appended");
    expect(written()).toBe(1);
    expect(kept()).toEqual({ n: 0 });
  });

  it("are kept no longer once the running turn read them", async () => {
    let drained: (() => unknown) | undefined;
    const steer: Deps["steer"] = (_sessionId, _text, opts) => {
      drained = opts?.onDrained;
      return true;
    };
    await send({ isRunActive: () => true, steer }, { joins: true });
    expect(kept()).toEqual({ n: 1 });
    await drained?.();
    expect(kept()).toEqual({ n: 0 });
  });

  it("are not kept when the sender hears that the write failed", async () => {
    const append = async () => {
      throw new Error("disk full");
    };
    await expect(send({ isRunActive: () => false, append })).rejects.toThrow("disk full");
    expect(kept()).toEqual({ n: 0 });
  });
});

describe("a share's own line the process did not get into the chat", () => {
  const LINE = "A member left the share";
  const lines = () => fs.readFileSync(transcript, "utf8").split(LINE).length - 1;
  const line = (event: "member-left" | "share-ended" = "member-left") =>
    appendShareNotice({
      sessionKey: CHAT,
      event,
      shareId: share.shareId,
      shareName: "Agreement",
      by: "owner",
      idempotencyKey: `share-notice:${event}:kept`,
    });

  it("is written at the next start, once, when the running turn took it and never read it", async () => {
    setShareNoticeDepsForTests({ steer: () => true });
    expect(await line()).toBe("steered");
    expect(lines()).toBe(0);
    expect(kept()).toEqual({ n: 1 });

    setShareNoticeDepsForTests(null);
    await writeKeptShareMessages();
    await vi.waitFor(() => expect(kept()).toEqual({ n: 0 }));
    expect(lines()).toBe(1);

    await writeKeptShareMessages();
    expect(lines()).toBe(1);
  });

  it("is written at the next start when the stopping gateway refused the write", async () => {
    markGatewayDraining("restart");
    await line();
    expect(lines()).toBe(0);
    expect(kept()).toEqual({ n: 1 });

    resetAllLanes();
    await writeKeptShareMessages();
    await vi.waitFor(() => expect(kept()).toEqual({ n: 0 }));
    expect(lines()).toBe(1);
  });

  it("is not written a second time when the chat holds it already", async () => {
    await line();
    await vi.waitFor(() => expect(kept()).toEqual({ n: 0 }));
    expect(lines()).toBe(1);
    // The process ended after the write and before the row went.
    setShareNoticeDepsForTests({ steer: () => true });
    await line();
    expect(kept()).toEqual({ n: 1 });
    await writeKeptShareMessages();
    await vi.waitFor(() => expect(kept()).toEqual({ n: 0 }));
    expect(lines()).toBe(1);
  });

  it("is kept no longer once the running turn read it", async () => {
    let drained: (() => unknown) | undefined;
    setShareNoticeDepsForTests({
      steer: (_sessionId, _input, opts) => {
        drained = opts?.onDrained;
        return true;
      },
    });
    await line();
    expect(kept()).toEqual({ n: 1 });
    drained?.();
    await vi.waitFor(() => expect(kept()).toEqual({ n: 0 }));
  });

  it("is written after the share has ended only when it says so", async () => {
    setShareNoticeDepsForTests({ steer: () => true });
    await line();
    await line("share-ended");
    await send(waitsForever);
    expect(kept()).toEqual({ n: 3 });
    await runShareTransaction((database) =>
      updateShareInTransaction(database, share.localId, { state: "ended", endedAt: Date.now() }, Date.now()),
    );
    await dropKeptShareMessagesOfShare(share.localId);
    expect(kept()).toEqual({ n: 2 });

    newProcess();
    setShareNoticeDepsForTests(null);
    await writeKeptShareMessages();
    await vi.waitFor(() => expect(kept()).toEqual({ n: 0 }));
    expect(fs.readFileSync(transcript, "utf8").split("The share ended").length - 1).toBe(1);
    expect(lines()).toBe(0);
    expect(written()).toBe(0);
  });

  it("is written while an ask to join still waits for its owner", async () => {
    setShareNoticeDepsForTests({ steer: () => true });
    await line();
    await runShareTransaction((database) =>
      updateShareInTransaction(database, share.localId, { state: "asked" }, Date.now()),
    );
    setShareNoticeDepsForTests(null);
    await writeKeptShareMessages();
    await vi.waitFor(() => expect(kept()).toEqual({ n: 0 }));
    expect(lines()).toBe(1);
  });
});

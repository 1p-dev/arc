/**
 * A trusted contact's chat, and the helpers started from it, are given none of the agent's memory notes: the Trusted
 * switch opens two message paths (`agents/team-chat/trusted-contact.ts`) and changes nothing else about their chat.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { findLiveContactTrust, grantContactTrust } from "../../flowdown/runtime/contact-trust.js";
import { addChannel, createContact, OPERATOR_VERIFIER } from "../../flowdown/runtime/contacts.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { externalDirectChatOf } from "../../sessions/external-direct-chat.js";
import { type MessageOrigin, originToRecord } from "../../sessions/message-origin.js";
import { forgetRootSessionKeys } from "../../sessions/root-session-key.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { PROMPT_CONFIG_FILENAME } from "../prompt-config/config.js";
import { registerChannelChatOwnerCheck } from "../tools/policy/inside-session.js";
import { installAgentBootstrapHook } from "./bootstrap-hook.js";
import { withholdsMemoryNotes } from "./operator-section.js";

const OPERATORS_CHAT = "agent:main:aa:operators-chat";
const PERSONS_CHAT = "agent:main:telegram:bot:direct:4155550100";

let snapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir = "";
let bootstrap: (event: { context: Record<string, unknown> }) => Promise<void>;

async function seed(sessionKey: string, entry: Partial<SessionEntry> = {}): Promise<string> {
  await SessionStore.upsert(resolveStorePath(undefined, { agentId: "main" }), sessionKey, {
    sessionId: sessionKey,
    updatedAt: 1,
    ...entry,
  } as SessionEntry);
  return sessionKey;
}

/** A helper as a start writes it: under its starter, with the origin of the turn that started it. */
function helper(name: string, spawnedBy: string, origin: MessageOrigin): Promise<string> {
  return seed(`agent:main:subagent:${name}`, {
    spawnedBy,
    messageOrigin: originToRecord({ origin, passedOn: false }),
  });
}

/** The memory files a turn in this chat is given, by the real bootstrap hook. */
async function memoryFilesIn(sessionKey: string): Promise<string[]> {
  const files = ["MEMORY.md", "memory.md"].map((name) => ({
    name,
    path: path.join(stateDir, name),
    content: "The operator's private notes.",
    missing: false,
  }));
  const context = { workspaceDir: stateDir, agentId: "main", sessionKey, bootstrapFiles: files };
  await bootstrap({ context });
  return context.bootstrapFiles.map((file) => file.name);
}

beforeEach(async () => {
  snapshot = snapshotStateDirEnv();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "trusted-contact-notes-"));
  setStateDirEnv(stateDir);
  fs.writeFileSync(
    path.join(stateDir, PROMPT_CONFIG_FILENAME),
    JSON.stringify({
      version: 2,
      bootstrap: { standard: { "ROLE.md": false, "MEMORY.md": true, "memory.md": true }, custom: [] },
    }),
  );
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setOrchestrationDbPathForTests(":memory:");
  forgetRootSessionKeys();
  // Nobody on the channel is its owner: the person is a contact there, trusted or not.
  registerChannelChatOwnerCheck(() => false);
  installAgentBootstrapHook({
    registerHook: (_name: string, handler: typeof bootstrap) => {
      bootstrap = handler;
    },
  } as unknown as PlayerOnePluginApi);

  await seed(OPERATORS_CHAT);
  await seed(PERSONS_CHAT);
  const contactId = createContact({ displayName: "Robin Example", kind: "external" }).id;
  addChannel({
    contactId,
    channel: "telegram",
    address: "4155550100",
    verified: true,
    verifiedBy: OPERATOR_VERIFIER,
  });
  expect(grantContactTrust({ contactId, messageSessionKey: OPERATORS_CHAT }).ok).toBe(true);
  expect(findLiveContactTrust(externalDirectChatOf(PERSONS_CHAT)!)).toBeDefined();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  forgetRootSessionKeys();
  restoreStateDirEnv(snapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the memory notes and a trusted contact", () => {
  it("are left out of the person's chat, whoever's turn runs there", async () => {
    expect(await memoryFilesIn(PERSONS_CHAT)).toEqual([]);
    // A question from the operator's chat runs a turn here too, and its reply goes to the person.
    for (const senderIsOwner of [true, false, undefined]) {
      expect(withholdsMemoryNotes({ agentId: "main", sessionKey: PERSONS_CHAT, senderIsOwner })).toBe(true);
    }
  });

  it("are left out of the helpers started from it, and of theirs", async () => {
    const first = await helper("from-the-person", PERSONS_CHAT, "direct");
    const second = await helper("from-the-helper", first, "direct");
    // A question's turn there is the operator's by origin; the chat it starts a helper from is still the person's.
    const asked = await helper("from-a-question", PERSONS_CHAT, "operator");
    for (const key of [first, second, asked]) {
      expect(await memoryFilesIn(key), key).toEqual([]);
      expect(withholdsMemoryNotes({ agentId: "main", sessionKey: key }), key).toBe(true);
    }
  });

  it("are left out of a helper that a trusted contact's message started", async () => {
    const key = await helper("from-their-message", OPERATORS_CHAT, "trusted");
    expect(await memoryFilesIn(key)).toEqual([]);
  });

  it("stay in the operator's own chat and the helpers started from it", async () => {
    const own = await helper("from-the-operator", OPERATORS_CHAT, "operator");
    for (const key of [OPERATORS_CHAT, own]) {
      expect(await memoryFilesIn(key), key).toEqual(["MEMORY.md", "memory.md"]);
    }
  });
});

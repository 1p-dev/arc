import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A chat moved to the Trash gives up its label (`trash/chat-trash-label.ts`).
 * Roll 51 met the case this is for: a trashed harness kept `lc-harness`, and
 * the next harness started under it was refused with a bare `label already in
 * use`. Real here: the session store, the chat catalogue and Trash, each in a
 * temp state directory, and the `trash.move` and `trash.restore` handlers.
 */

vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: vi.fn(),
}));
vi.mock("../../sessions/session-title-authority.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  refreshAuthoritativeSessionTitleCache: vi.fn(),
}));

import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../../chat-catalog/store.js";
import { clearConfigCache } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { CURRENT_PLAYER_ONE_SESSION_VERSION } from "../../config/sessions/types.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";
import { movedLabel } from "../../sessions/session-label.js";
import { trashHandlers } from "./trash.js";

const HARNESS = "agent:codex:acp:2b1e87f3-0000-4000-8000-000000000051";
const SESSION_ID = "51e2d3c4-0000-4000-8000-000000000051";
const NEXT_HARNESS = "agent:codex:acp:3c2f98a4-0000-4000-8000-000000000052";
const LABEL = "lc-harness";

let tempRoot = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-trash-label-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  clearConfigCache();
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function storePath(): string {
  return resolveStorePath(undefined, { agentId: "codex" });
}

async function invokeTrash(method: "trash.move" | "trash.restore", params: Record<string, unknown>) {
  let response: { ok: boolean; payload?: unknown } | undefined;
  await trashHandlers[method]({
    params,
    respond(ok: boolean, payload?: unknown) {
      response = { ok, payload };
    },
  } as never);
  return response;
}

/** A harness chat with its label, as a `teammate` start leaves it, and its transcript. */
async function seedHarness(): Promise<void> {
  await SessionStore.upsert(storePath(), HARNESS, {
    sessionId: SESSION_ID,
    playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
    updatedAt: Date.now(),
    label: LABEL,
    acp: {
      backend: "acpx",
      agent: "codex",
      runtimeSessionName: "codex-51",
      mode: "persistent",
      state: "idle",
      lastActivityAt: Date.now(),
    },
  } as SessionEntry);
  await ensureAppendableSession(HARNESS);
}

async function trashHarness(): Promise<void> {
  const moved = await invokeTrash("trash.move", { type: "chat", key: HARNESS, sessionId: SESSION_ID });
  expect(moved).toMatchObject({ ok: true, payload: { moved: true } });
}

describe("a chat in the Trash and its label", () => {
  it("gives its label up when it is moved, so a new harness can take it, and keeps a suffix on restore", async () => {
    await seedHarness();
    await trashHarness();

    expect(SessionStore.isLabelTaken(storePath(), LABEL)).toBe(false);
    expect(SessionStore.get(storePath(), HARNESS)).toMatchObject({
      label: movedLabel(LABEL, HARNESS, SESSION_ID),
      trashedLabel: LABEL,
    });

    // The manager's next harness takes the label.
    await SessionStore.upsert(storePath(), NEXT_HARNESS, {
      sessionId: "52e2d3c4-0000-4000-8000-000000000052",
      updatedAt: Date.now(),
      label: LABEL,
    } as SessionEntry);

    const restored = await invokeTrash("trash.restore", { type: "chat", key: HARNESS });
    expect(restored).toMatchObject({ ok: true, payload: { restored: true } });
    const back = SessionStore.get(storePath(), HARNESS);
    expect(back?.label).toBe(movedLabel(LABEL, HARNESS, SESSION_ID));
    expect(back?.trashedLabel).toBeUndefined();
    expect(SessionStore.get(storePath(), NEXT_HARNESS)?.label).toBe(LABEL);
  });

  // Roll 52: a chat restored with its suffix and trashed again became
  // `lc-harness-52~02e93c21~02e93c21`.
  it("keeps its suffixed label, with no second suffix, when trashed again after a restore that kept it", async () => {
    await seedHarness();
    await trashHarness();
    await SessionStore.upsert(storePath(), NEXT_HARNESS, {
      sessionId: "52e2d3c4-0000-4000-8000-000000000052",
      updatedAt: Date.now(),
      label: LABEL,
    } as SessionEntry);
    const suffixed = movedLabel(LABEL, HARNESS, SESSION_ID);
    expect(await invokeTrash("trash.restore", { type: "chat", key: HARNESS })).toMatchObject({ ok: true });
    expect(SessionStore.get(storePath(), HARNESS)?.label).toBe(suffixed);

    await trashHarness();
    const trashed = SessionStore.get(storePath(), HARNESS);
    expect(trashed?.label).toBe(suffixed);
    expect(trashed?.trashedLabel).toBeUndefined();

    expect(await invokeTrash("trash.restore", { type: "chat", key: HARNESS })).toMatchObject({ ok: true });
    expect(SessionStore.get(storePath(), HARNESS)?.label).toBe(suffixed);
    expect(SessionStore.get(storePath(), NEXT_HARNESS)?.label).toBe(LABEL);
  });

  it("takes its own label back on restore when nobody took it meanwhile", async () => {
    await seedHarness();
    await trashHarness();

    const restored = await invokeTrash("trash.restore", { type: "chat", key: HARNESS });
    expect(restored).toMatchObject({ ok: true, payload: { restored: true } });
    const back = SessionStore.get(storePath(), HARNESS);
    expect(back?.label).toBe(LABEL);
    expect(back?.trashedLabel).toBeUndefined();
  });
});

/**
 * `sessions.modelCopy.list` / `.read`: reading back what the model was handed
 * for one session, without touching the filesystem.
 *
 * The point of the pair is that a reading lane on a live install can answer
 * "what did the model receive" over the ordinary RPC surface. So the pins are
 * the surface: an unknown session refuses, a session with the capture off
 * answers with `capturing: false` and an empty list rather than an error, a
 * captured request lists and reads back whole, and a file name that is a path
 * is refused rather than opened.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_STATE_DIR_ENV } from "../../canon/env-names.js";
import { resolveModelCopyDir } from "../../sessions/model-copy-capture.js";
import type { GatewayRequestContext, GatewayRequestHandler, RespondFn } from "./types.js";

const AGENT = "main";
const SESSION_ID = "7c1f0aa2-0000-4000-8000-0000000000aa";
const KEY = "agent:main:dashboard:7c1f0aa2";
const MISSING_KEY = "agent:main:dashboard:nothing-here";

const mocks = vi.hoisted(() => ({
  entry: undefined as Record<string, unknown> | undefined,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...actual,
    // The store lookup is not what these pins are about: the RPCs are handed a
    // session row and must address the capture directory from it.
    loadSessionEntry: (sessionKey: string) => ({
      cfg: {},
      storePath: "",
      store: {},
      canonicalKey: sessionKey,
      entry: sessionKey === MISSING_KEY ? undefined : mocks.entry,
    }),
  };
});

import { sessionsHandlers } from "./sessions.js";

async function invoke(handler: GatewayRequestHandler, params: Record<string, unknown>) {
  const respond = vi.fn();
  await handler({
    req: { id: "sessions-model-copy-test" } as never,
    params,
    respond: respond as unknown as RespondFn,
    context: {} as GatewayRequestContext,
    client: null,
    isWebchatConnect: () => false,
  });
  return respond;
}

let root: string;
const previousEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-model-copy-rpc-"));
  for (const name of [PLAYER_ONE_STATE_DIR_ENV.easy, PLAYER_ONE_STATE_DIR_ENV.legacy]) {
    previousEnv[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  delete process.env[PLAYER_ONE_STATE_DIR_ENV.legacy];
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  mocks.entry = { sessionId: SESSION_ID, updatedAt: Date.now() };
});

afterAll(() => {
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function seedCapture(file: string, body: unknown): string {
  const dir = resolveModelCopyDir({ agentId: AGENT, sessionId: SESSION_ID });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), `${JSON.stringify(body, null, 2)}\n`, "utf8");
  return dir;
}

describe("sessions.modelCopy.list", () => {
  it("refuses a session that does not exist", async () => {
    const respond = await invoke(sessionsHandlers["sessions.modelCopy.list"], { key: MISSING_KEY });
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST", message: `session not found: ${MISSING_KEY}` }),
    );
  });

  it("answers for a session with the capture off: not capturing, nothing captured", async () => {
    mocks.entry = { sessionId: `${SESSION_ID}-off`, updatedAt: Date.now() };
    const respond = await invoke(sessionsHandlers["sessions.modelCopy.list"], { key: KEY });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ ok: true, key: KEY, capturing: false, entries: [] }),
      undefined,
    );
  });

  it("lists the captured requests and reports the session as capturing", async () => {
    mocks.entry = { sessionId: SESSION_ID, updatedAt: Date.now(), captureModelCopy: true };
    seedCapture("run-a-1.json", {
      runId: "run-a",
      request: 1,
      messageCount: 3,
      capturedAt: "2026-09-06T00:00:00.000Z",
    });
    seedCapture("run-a-2.json", {
      runId: "run-a",
      request: 2,
      messageCount: 4,
      capturedAt: "2026-09-06T00:00:01.000Z",
    });
    const respond = await invoke(sessionsHandlers["sessions.modelCopy.list"], { key: KEY });
    expect(respond).toHaveBeenCalledTimes(1);
    const payload = respond.mock.calls[0][1] as {
      capturing: boolean;
      sessionId: string;
      entries: Array<{ file: string; runId?: string; request?: number; messageCount?: number }>;
    };
    expect(payload.capturing).toBe(true);
    expect(payload.sessionId).toBe(SESSION_ID);
    expect(payload.entries.map((row) => row.file).toSorted()).toEqual(["run-a-1.json", "run-a-2.json"]);
    expect(payload.entries.find((row) => row.file === "run-a-2.json")).toMatchObject({
      runId: "run-a",
      request: 2,
      messageCount: 4,
    });
  });
});

describe("sessions.modelCopy.read", () => {
  it("reads one capture back whole", async () => {
    mocks.entry = { sessionId: SESSION_ID, updatedAt: Date.now(), captureModelCopy: true };
    seedCapture("run-b-1.json", {
      runId: "run-b",
      request: 1,
      messageCount: 1,
      messages: [{ index: 0, role: "user", text: "what the model was handed" }],
    });
    const respond = await invoke(sessionsHandlers["sessions.modelCopy.read"], { key: KEY, file: "run-b-1.json" });
    expect(respond).toHaveBeenCalledTimes(1);
    const payload = respond.mock.calls[0][1] as { file: string; capture: { messages: Array<{ text: string }> } };
    expect(payload.file).toBe("run-b-1.json");
    expect(payload.capture.messages[0].text).toBe("what the model was handed");
  });

  it("refuses a file name that is a path, and one that is simply absent", async () => {
    mocks.entry = { sessionId: SESSION_ID, updatedAt: Date.now(), captureModelCopy: true };
    for (const file of ["../../../1p.json", "run-nope-1.json"]) {
      const respond = await invoke(sessionsHandlers["sessions.modelCopy.read"], { key: KEY, file });
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "INVALID_REQUEST", message: `no such capture: ${file}` }),
      );
    }
  });
});

/**
 * An add-on's notice, from the call the add-on makes (`plugin-sdk/host-apps`) through the bridge the gateway installs
 * to the Inbox reads a signed-in person's page makes: who gets it, in which project's list, and who does not.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildInboxViewQuery } from "../../channels/operator/inbox-query.js";
import {
  askOperator,
  cancelOperatorRequest,
  claimOperatorRequestAction,
  dismissOperatorRequest,
  finaliseOperatorRequestAction,
  getOperatorRequest,
  markOperatorNoticesRead,
} from "../../channels/operator/registry.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { notifyHostAppOperator } from "../../plugin-sdk/host-apps.js";
import { clearCoreHttpRoutesForTest } from "../../plugins/core-registrations.js";
import { registerHostAppsBridge } from "../../plugins/host-apps-bridge.js";
import { createProject, DEFAULT_PROJECT_ID, setSessionProjectId } from "../../projects/store.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { operatorHandlers } from "../server-methods/operator.js";
import type { GatewayClient } from "../server-methods/types.js";

const pretend = vi.hoisted(() => ({ ids: new Set<string>() }));

vi.mock("../../arc-live/pretend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../arc-live/pretend.js")>()),
  isPretendProject: (projectId: string) => pretend.ids.has(projectId),
}));

const ENV_KEYS = ["HOME", "USERPROFILE", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR"] as const;
const savedEnv = new Map<string, string | undefined>();
let root: string;

function client(overrides: Partial<GatewayClient> = {}): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
    },
    ...overrides,
  } as GatewayClient;
}

const PERSON = client();
const AGENT_TOOL = client({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
      mode: "backend",
      version: "1.0.0",
      platform: "linux",
    },
  },
} as Partial<GatewayClient>);
const SOFTWARE = client({
  internal: {
    platformCaller: { actor: "software", expiresAtMs: Date.now() + 60_000, checkMethod: () => true, end: () => {} },
  },
} as unknown as Partial<GatewayClient>);

type Row = { id: string; question: string; projectId?: string; tags?: string[]; sender?: { label: string } };
type Answer = {
  ok: boolean;
  payload: { requestId?: string; requests?: Row[]; counts?: { total: number }; error?: string; request?: Row };
};

async function call(method: string, params: Record<string, unknown>, from: GatewayClient = PERSON): Promise<Answer> {
  let answer: Answer = { ok: false, payload: {} };
  await operatorHandlers[method]({
    params,
    client: from,
    respond: (ok: boolean, payload?: unknown) => {
      answer = { ok, payload: (payload ?? {}) as Answer["payload"] };
    },
  } as never);
  return answer;
}

async function idsIn(projectId: string, params: Record<string, unknown> = {}): Promise<string[]> {
  const answer = await call("operator.inboxList", { projectId, ...params });
  expect(answer.ok).toBe(true);
  return (answer.payload.requests ?? []).map((row) => row.id);
}

async function askIn(projectId: string, name: string, tags?: string[]): Promise<string> {
  const sessionKey = `agent:main:aa:${name}`;
  setSessionProjectId(sessionKey, projectId);
  const asked = await askOperator({
    question: `${name}?`,
    source: { kind: "agent", agentId: "main", sessionKey },
    ...(tags ? { tags } : {}),
  });
  return asked.requestId;
}

/** The add-on's own call, and the entry it left. */
async function addOnNotice(): Promise<string> {
  await notifyHostAppOperator({
    message: "The add-on was switched off.",
    prompt: "Show me what still uses it.",
    buttonLabel: "Help me",
    dedupeKey: "add-on:off",
  });
  const all = await call("operator.inboxListAll", {});
  const row = all.payload.requests?.find((entry) => entry.question === "The add-on was switched off.");
  expect(row).toBeDefined();
  return row!.id;
}

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  root = mkdtempSync(join(tmpdir(), "player-one-add-on-notice-"));
  mkdirSync(join(root, "state"), { recursive: true });
  const configPath = join(root, "state", "1p.json");
  writeFileSync(configPath, JSON.stringify({ agents: { list: [] } }), "utf-8");
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = join(root, "state");
  // This test wants the bridge the registrar installs, not the hosted apps' autostart.
  (globalThis as Record<string, unknown>).__hostAppReconcilerStarted = true;
  clearCoreHttpRoutesForTest();
  const { installPlayerOneHttpRoutes } = await import("./routes.js");
  installPlayerOneHttpRoutes();
});

afterAll(() => {
  registerHostAppsBridge(null);
  clearCoreHttpRoutesForTest();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  pretend.ids.clear();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(":memory:");
  closePlayerOneDb();
  setPlayerOneDbPathForTests(":memory:");
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("an add-on's notice in the Inbox", () => {
  it("is in every project's Inbox, counted, and opens from each", async () => {
    const alpha = createProject({ name: "Alpha" });
    const id = await addOnNotice();

    for (const projectId of [DEFAULT_PROJECT_ID, alpha.id]) {
      const list = await call("operator.inboxList", { projectId, includeCounts: true });
      expect(list.payload.requests?.map((row) => row.id)).toEqual([id]);
      expect(list.payload.requests?.[0]).toMatchObject({ sender: { label: "System" } });
      expect(list.payload.requests?.[0].tags).toContain("scope:installation");
      expect(list.payload.counts?.total).toBe(1);

      const thread = await call("operator.inboxThread", { id, projectId });
      expect(thread.ok).toBe(true);
      expect(thread.payload.request?.id).toBe(id);
      expect(thread.payload.request?.projectId).toBeUndefined();
    }
  });

  it("moves to every project's History once dismissed", async () => {
    const alpha = createProject({ name: "Alpha" });
    const id = await addOnNotice();
    await dismissOperatorRequest({ requestId: id, via: "in-app" });

    for (const projectId of [DEFAULT_PROJECT_ID, alpha.id]) {
      expect(await idsIn(projectId)).toEqual([]);
      expect(await idsIn(projectId, { view: "history" })).toEqual([id]);
    }
  });

  it("brings no other project's entry with it, whatever tags the reader filters by", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    const notice = await addOnNotice();
    const inAlpha = await askIn(alpha.id, "alpha-chat", ["deploy"]);
    const inBeta = await askIn(beta.id, "beta-chat", ["deploy"]);

    expect(new Set(await idsIn(alpha.id))).toEqual(new Set([notice, inAlpha]));
    expect(await idsIn(alpha.id, { tags: { any: ["deploy"] } })).toEqual([inAlpha]);
    expect(await idsIn(alpha.id, { tags: { all: ["deploy"] } })).toEqual([inAlpha]);
    expect(await idsIn(alpha.id, { tags: { any: [`project:${beta.id}`] } })).toEqual([]);

    const foreign = await call("operator.inboxThread", { id: inBeta, projectId: alpha.id });
    expect(foreign).toMatchObject({ ok: false, payload: { error: "not_found" } });
  });

  it("is found through the tag index, never by reading the whole table", () => {
    for (const view of ["waiting", "history"] as const) {
      for (const tags of [undefined, { all: ["deploy"] }, { any: ["deploy"] }]) {
        const query = buildInboxViewQuery({ view, projectId: DEFAULT_PROJECT_ID, ...(tags ? { tags } : {}) });
        const plan = (
          getOrchestrationDb()
            .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
            .all(...(query.params as string[])) as Array<{ detail: string }>
        )
          .map((row) => row.detail)
          .join("\n");
        expect(plan).toMatch(/SEARCH operator_request_tags USING .*\(tag=\?\)/i);
        expect(plan).not.toMatch(/\bSCAN operator_requests\b/i);
      }
    }
  });

  it("takes the installation-wide mark from Arc's own code only, never from a caller's source", async () => {
    const alpha = createProject({ name: "Alpha" });
    const asked = await call("operator.ask", {
      question: "Everywhere?",
      source: { kind: "system", label: "Named by the caller", installationWide: true },
    });
    expect(asked.ok).toBe(true);

    const stored = getOperatorRequest(asked.payload.requestId!);
    expect(stored?.source).toEqual({ kind: "system", label: "Named by the caller" });
    expect(stored?.tags).not.toContain("scope:installation");
    for (const projectId of [DEFAULT_PROJECT_ID, alpha.id]) {
      expect(await idsIn(projectId)).toEqual([]);
    }
  });

  it("stays out of a pretend project", async () => {
    const test = createProject({ name: "Test" });
    pretend.ids.add(test.id);
    const id = await addOnNotice();

    expect(await idsIn(test.id)).toEqual([]);
    const thread = await call("operator.inboxThread", { id, projectId: test.id });
    expect(thread).toMatchObject({ ok: false, payload: { error: "not_found" } });
  });

  it("is refused to agents and to software, in one project and in all", async () => {
    await addOnNotice();
    for (const from of [AGENT_TOOL, SOFTWARE]) {
      for (const method of ["operator.inboxList", "operator.inboxListAll"]) {
        const answer = await call(method, { projectId: DEFAULT_PROJECT_ID }, from);
        expect(answer).toMatchObject({ ok: false, payload: { error: "operator_only" } });
      }
    }
  });

  it("suppresses the same key and two-paragraph message for 24 hours after read (across a restart) while letting another message through", async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const T0 = new Date("2026-12-30T12:00:00.000Z");
    const dbPath = join(root, "addon-cooldown-orch.db");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbPath);
    try {
      const twoPara = "Hosted router kept an older entry.\n\nAgent main still uses it.";
      const different = "Hosted router kept an older entry.\n\nAgent coder still uses it.";
      const send = (message: string) =>
        notifyHostAppOperator({
          message,
          prompt: "Show me what still uses the router.",
          buttonLabel: "Review",
          dedupeKey: "hosted-router:row-kept",
        });

      await send(twoPara);
      const first = (await call("operator.inboxListAll", {})).payload.requests ?? [];
      expect(first).toHaveLength(1);
      markOperatorNoticesRead([first[0].id]);
      expect((await call("operator.inboxListAll", {})).payload.requests ?? []).toEqual([]);

      // Same key + same two-paragraph message right away and after a restart: suppressed.
      await send(twoPara);
      expect((await call("operator.inboxListAll", {})).payload.requests ?? []).toEqual([]);

      closeOrchestrationDb();
      setOrchestrationDbPathForTests(dbPath);
      vi.setSystemTime(new Date(T0.getTime() + DAY_MS - 1_000));
      await send(twoPara);
      expect((await call("operator.inboxListAll", {})).payload.requests ?? []).toEqual([]);

      // Same key + different message comes through at once.
      await send(different);
      const second = (await call("operator.inboxListAll", {})).payload.requests ?? [];
      expect(second).toHaveLength(1);
      expect(second[0].question).toBe(different);
      markOperatorNoticesRead([second[0].id]);

      // Once 24 hours pass, the same message is raised again.
      vi.setSystemTime(new Date(T0.getTime() + 2 * DAY_MS));
      await send(different);
      const third = (await call("operator.inboxListAll", {})).payload.requests ?? [];
      expect(third).toHaveLength(1);
      expect(third[0].id).not.toBe(second[0].id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts cooldown on button press or dismiss, ignores Arc withdrawal, and leaves unkeyed add-on notices unthrottled", async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const T0 = new Date("2026-12-30T12:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    try {
      const sendKeyed = () =>
        notifyHostAppOperator({
          message: "Hosted router setup failed.",
          prompt: "Inspect hosted router setup.",
          buttonLabel: "Fix",
          dedupeKey: "hosted-router:setup-failed",
        });

      // Button press starts 24h cooldown.
      await sendKeyed();
      const firstId = ((await call("operator.inboxListAll", {})).payload.requests ?? [])[0].id;
      const claim = claimOperatorRequestAction({ requestId: firstId });
      expect(claim.ok).toBe(true);
      if (!claim.ok) {
        throw new Error("expected claim to succeed");
      }
      const { claimToken: lease } = claim.claim;
      await finaliseOperatorRequestAction({ requestId: firstId, claimToken: lease });
      await sendKeyed();
      expect((await call("operator.inboxListAll", {})).payload.requests ?? []).toEqual([]);

      // Dismiss starts 24h cooldown.
      vi.setSystemTime(new Date(T0.getTime() + DAY_MS));
      await sendKeyed();
      const secondId = ((await call("operator.inboxListAll", {})).payload.requests ?? [])[0].id;
      await dismissOperatorRequest({ requestId: secondId, via: "in-app", undoWindowMs: 0 });
      await sendKeyed();
      expect((await call("operator.inboxListAll", {})).payload.requests ?? []).toEqual([]);

      // Arc withdrawal does not start cooldown.
      vi.setSystemTime(new Date(T0.getTime() + 2 * DAY_MS));
      await sendKeyed();
      const thirdId = ((await call("operator.inboxListAll", {})).payload.requests ?? [])[0].id;
      await cancelOperatorRequest({ requestId: thirdId, reason: "withdrawn_by_arc", notifyReplyTarget: false });
      await sendKeyed();
      const fourth = (await call("operator.inboxListAll", {})).payload.requests ?? [];
      expect(fourth).toHaveLength(1);
      expect(fourth[0].id).not.toBe(thirdId);
      markOperatorNoticesRead([fourth[0].id]);

      // An add-on notice without a dedupeKey is never suppressed.
      const sendUnkeyed = () =>
        notifyHostAppOperator({
          message: "One-off add-on notice.",
          prompt: "Inspect one-off notice.",
          buttonLabel: "Open",
        });
      await sendUnkeyed();
      const unkeyedFirst = (await call("operator.inboxListAll", {})).payload.requests ?? [];
      expect(unkeyedFirst).toHaveLength(1);
      markOperatorNoticesRead([unkeyedFirst[0].id]);
      await sendUnkeyed();
      const unkeyedSecond = (await call("operator.inboxListAll", {})).payload.requests ?? [];
      expect(unkeyedSecond).toHaveLength(1);
      expect(unkeyedSecond[0].id).not.toBe(unkeyedFirst[0].id);
    } finally {
      vi.useRealTimers();
    }
  });
});

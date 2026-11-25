import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which operator's chat may be asked for a teammate's command, against the
 * facts the decider reads. The team-chat thread store and the team-root walk
 * (`resolveRootSessionKey`) are the real ones, reading the session rows below;
 * the session store, the job registry and the device facts are stubbed at
 * their one owner, as the operator-device decider's own table does, and that
 * decider runs for real: it is what keeps hosted chats and passed-on work away
 * from the operator.
 *
 * The root walk caches what it resolves, so every test starts its own
 * teammate under a fresh key.
 */

const rows = new Map<string, Record<string, unknown>>();
const hostedKeys = new Set<string>();
const principalOf = new Map<string, "local" | "sandboxed" | "none">();
const jobOf = new Map<string, string>();

const UNREADABLE = "agent:mai:aa:unreadable";

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));

vi.mock("../config/sessions/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveStorePath: () => "/sessions",
}));

vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    if (sessionKey === UNREADABLE) {
      throw new Error("session store will not read");
    }
    const entry = rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

vi.mock("../jobs/store/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getJobIdForSession: (sessionKey: string) => jobOf.get(sessionKey) ?? null,
}));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  // No job here records the scheduled jobs of the turn that created it.
  readJobScheduledJobsForSession: () => undefined,
}));

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && hostedKeys.has(sessionKey) ? { context: null } : null,
}));

vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentLocalResourcePrincipal: (agentId: string | null | undefined) =>
    (agentId && principalOf.get(agentId)) || "local",
}));

const { resolveExecApprovalLeadChat } = await import("./exec-approval-lead.js");
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("./turn-origin.js");
const { openTeamChatThread, setTeamChatDbPathForTests } = await import("./team-chat/thread-store.js");

/** The operator's dashboard chat with Mai: the key the browser chat surface mints. */
const LEAD = "agent:mai:aa:6c1f0a52-1d7e-4c47-9f0e-3b2a8d9e5f10";

let serial = 0;

/** `teammate action=start` from `lead`: the thread row and the new session's row. */
function startTeammate(lead = LEAD, agent = "general"): string {
  serial += 1;
  const teammate = `agent:${agent}:subagent:a2a-${serial}`;
  openTeamChatThread({
    kind: "explicit",
    requesterAgentId: lead.split(":")[1] ?? "mai",
    requesterSessionKey: lead,
    targetAgentId: agent,
    targetSessionKey: teammate,
    createdBy: lead,
  });
  rows.set(teammate, { spawnedBy: lead, messageOrigin: "operator" });
  return teammate;
}

/** The facts a teammate's run carries into exec (`pi-tools.ts`). */
function turnOf(sessionKey: string, extra: Record<string, unknown> = {}) {
  return {
    sessionKey,
    agentId: sessionKey.split(":")[1],
    spawnedBy: rows.get(sessionKey)?.spawnedBy as string | undefined,
    ...extra,
  };
}

beforeEach(() => {
  rows.clear();
  hostedKeys.clear();
  principalOf.clear();
  jobOf.clear();
  resetRunTurnOriginsForTest();
  setTeamChatDbPathForTests(null);
  // A brand-new dashboard chat: its first turn has not ended, so it carries no
  // owner stamp yet, and that is the turn that starts the teammate.
  rows.set(LEAD, {});
});

describe("the operator's chat a teammate asks", () => {
  it("is the dashboard chat that started the teammate, from that chat's first turn", () => {
    const teammate = startTeammate();

    expect(resolveExecApprovalLeadChat(turnOf(teammate))).toBe(LEAD);
  });

  it("is the dashboard chat at the top of the team for a teammate of a teammate", () => {
    const general = startTeammate();
    const coder = startTeammate(general, "coder");

    expect(resolveExecApprovalLeadChat(turnOf(coder))).toBe(LEAD);
  });

  it("is nobody for a run with no lead, or a chat that is not a helper", () => {
    const teammate = startTeammate();

    expect(resolveExecApprovalLeadChat(undefined)).toBeUndefined();
    expect(resolveExecApprovalLeadChat({ sessionKey: teammate, agentId: "general" })).toBeUndefined();
    expect(resolveExecApprovalLeadChat({ sessionKey: LEAD, agentId: "mai", spawnedBy: LEAD })).toBeUndefined();
  });

  it("is nobody for a subagent or a job worker: only teammates are asked for", () => {
    const subagent = "agent:general:subagent:helper-1";
    rows.set(subagent, { spawnedBy: LEAD });
    expect(resolveExecApprovalLeadChat(turnOf(subagent))).toBeUndefined();

    const worker = startTeammate(LEAD, "worker");
    jobOf.set(worker, "job-7");
    expect(resolveExecApprovalLeadChat(turnOf(worker))).toBeUndefined();
  });

  // The shared-token HTTP API runs as the owner and stamps `ownerAuthority`
  // on its chats, yet nobody watches one: a card there would wait unseen.
  it.each([
    ["an OpenAI-compatible API chat", "agent:mai:openai:0d4e9b0c-6a51-4d0e-8a43-1b2c3d4e5f60"],
    ["a named API user's chat", "agent:mai:openai-user:billing-bot"],
    ["an Open Responses API chat", "agent:mai:openresponses:7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"],
    ["the main session a heartbeat or cron wake runs in", "agent:mai:main"],
    ["a scheduled run", "agent:mai:cron:nightly-report"],
    ["a webhook's chat", "agent:mai:hook:ingress"],
    ["a channel conversation", "agent:mai:telegram:dm:12345"],
  ])("is nobody when %s started the team, owner stamp and all", (_label, root) => {
    rows.set(root, { ownerAuthority: true });
    const teammate = startTeammate(root);

    expect(resolveExecApprovalLeadChat(turnOf(teammate))).toBeUndefined();
  });

  it("is nobody when a coding harness started the dashboard chat", () => {
    const harnessChat = "agent:mai:aa:2f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f";
    rows.set(harnessChat, { startedBy: "mcp:key-1" });
    const teammate = startTeammate(harnessChat);

    expect(resolveExecApprovalLeadChat(turnOf(teammate))).toBeUndefined();
  });

  it("is nobody for a chat hosted for another instance, the owner's own turns in it included", () => {
    const hosted = "agent:mai:a2a:0123456789abcdef";
    hostedKeys.add(hosted);
    rows.set(hosted, { ownerAuthority: true });
    const teammate = startTeammate(hosted);

    expect(resolveExecApprovalLeadChat(turnOf(teammate))).toBeUndefined();
  });

  it("is nobody for a dashboard chat hosted for somebody else", () => {
    // The key shape alone is not the test: the device decider still has the
    // last word on whose chat this is.
    const hostedWebChat = "agent:mai:aa:hosted-5e6f";
    hostedKeys.add(hostedWebChat);
    rows.set(hostedWebChat, {});
    const teammate = startTeammate(hostedWebChat);

    expect(resolveExecApprovalLeadChat(turnOf(teammate))).toBeUndefined();
  });

  it("is nobody for work a stranger's turn passed on, or a sandboxed teammate", () => {
    // A turn a teammate's message carrying a contact's origin started.
    const relayed = startTeammate();
    holdRunTurnOrigin("run-relayed", { origin: "contact", passedOn: true });
    expect(resolveExecApprovalLeadChat(turnOf(relayed, { runId: "run-relayed" }))).toBeUndefined();
    // The same teammate on a turn of the operator's chain is asked for.
    holdRunTurnOrigin("run-operator", { origin: "operator", passedOn: true });
    expect(resolveExecApprovalLeadChat(turnOf(relayed, { runId: "run-operator" }))).toBe(LEAD);

    // A teammate a contact's turn started: its row records that origin.
    const stamped = startTeammate();
    rows.set(stamped, { spawnedBy: LEAD, messageOrigin: "contact" });
    expect(resolveExecApprovalLeadChat(turnOf(stamped))).toBeUndefined();

    const sandboxed = startTeammate(LEAD, "website");
    principalOf.set("website", "sandboxed");
    expect(resolveExecApprovalLeadChat(turnOf(sandboxed))).toBeUndefined();
  });

  it("is nobody when the top of the team is itself somebody's helper", () => {
    rows.set(LEAD, { spawnedBy: "agent:other:aa:9f8e7d6c" });
    const teammate = startTeammate();

    expect(resolveExecApprovalLeadChat(turnOf(teammate))).toBeUndefined();
  });

  it("is nobody when a store will not read", () => {
    const teammate = startTeammate(UNREADABLE);

    expect(resolveExecApprovalLeadChat(turnOf(teammate))).toBeUndefined();
  });
});

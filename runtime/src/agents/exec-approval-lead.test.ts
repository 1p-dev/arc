import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which operator's chat may be asked for a teammate's command, against the
 * facts the decider reads. The team-chat thread store is the real one (in
 * memory under vitest); every other store is stubbed at its one owner, as the
 * operator-device decider's own table does, and that decider runs for real:
 * it is what keeps hosted chats and passed-on work away from the operator.
 */

const rows = new Map<string, Record<string, unknown>>();
const rootOf = new Map<string, string>();
const hostedKeys = new Set<string>();
const principalOf = new Map<string, "local" | "sandboxed" | "none">();
const stampOf = new Map<string, string>();
const jobOf = new Map<string, string>();

const UNREADABLE = "agent:mai:unreadable";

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

vi.mock("../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string | null | undefined) =>
    sessionKey ? (rootOf.get(sessionKey) ?? sessionKey) : undefined,
}));

vi.mock("../jobs/store/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getJobIdForSession: (sessionKey: string) => jobOf.get(sessionKey) ?? null,
}));

vi.mock("../jobs/store/job-device-mark.js", () => ({
  readJobDeviceMarkForSession: () => undefined,
}));

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && hostedKeys.has(sessionKey) ? { context: null } : null,
}));

vi.mock("../sessions/operator-device-stamp.js", () => ({
  readOperatorDeviceStamp: (sessionKey: string) => stampOf.get(sessionKey),
}));

vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentLocalResourcePrincipal: (agentId: string | null | undefined) =>
    (agentId && principalOf.get(agentId)) || "local",
}));

const { resolveExecApprovalLeadChat } = await import("./exec-approval-lead.js");
const { openTeamChatThread, setTeamChatDbPathForTests } = await import("./team-chat/thread-store.js");

const LEAD = "agent:mai:main";
const TEAMMATE = "agent:general:subagent:a2a-0f1e2d3c";

function startTeammate(target: string, requester = LEAD) {
  openTeamChatThread({
    kind: "explicit",
    requesterAgentId: requester.split(":")[1] ?? "mai",
    requesterSessionKey: requester,
    targetAgentId: target.split(":")[1] ?? "general",
    targetSessionKey: target,
    createdBy: requester,
  });
  rows.set(target, { spawnedBy: requester });
  rootOf.set(target, rootOf.get(requester) ?? requester);
}

function turnOf(sessionKey: string, extra: Record<string, unknown> = {}) {
  return {
    sessionKey,
    agentId: sessionKey.split(":")[1],
    spawnedBy: (rows.get(sessionKey)?.spawnedBy as string | undefined) ?? undefined,
    ...extra,
  };
}

beforeEach(() => {
  rows.clear();
  rootOf.clear();
  hostedKeys.clear();
  principalOf.clear();
  stampOf.clear();
  jobOf.clear();
  setTeamChatDbPathForTests(null);
  // The operator's own dashboard chat: an admin connection has driven a turn.
  rows.set(LEAD, { ownerAuthority: true });
});

describe("the operator's chat a teammate asks", () => {
  it("is the chat that started the teammate, when the operator drives it", () => {
    startTeammate(TEAMMATE);

    expect(resolveExecApprovalLeadChat(turnOf(TEAMMATE))).toBe(LEAD);
  });

  it("is the operator's chat at the top of the team for a teammate of a teammate", () => {
    startTeammate(TEAMMATE);
    const nested = "agent:coder:subagent:a2a-99";
    startTeammate(nested, TEAMMATE);

    expect(resolveExecApprovalLeadChat(turnOf(nested))).toBe(LEAD);
  });

  it("is nobody for a run with no lead, or a chat that is not a helper", () => {
    startTeammate(TEAMMATE);

    expect(resolveExecApprovalLeadChat(undefined)).toBeUndefined();
    expect(resolveExecApprovalLeadChat({ sessionKey: TEAMMATE, agentId: "general" })).toBeUndefined();
    expect(resolveExecApprovalLeadChat({ sessionKey: LEAD, agentId: "mai", spawnedBy: LEAD })).toBeUndefined();
  });

  it("is nobody for a subagent or a job worker: only teammates are asked for", () => {
    const subagent = "agent:general:subagent:helper-1";
    rows.set(subagent, { spawnedBy: LEAD });
    rootOf.set(subagent, LEAD);
    expect(resolveExecApprovalLeadChat(turnOf(subagent))).toBeUndefined();

    const worker = "agent:worker:subagent:job-7";
    startTeammate(worker);
    jobOf.set(worker, "job-7");
    expect(resolveExecApprovalLeadChat(turnOf(worker))).toBeUndefined();
  });

  it("is nobody when a scheduled run started the team", () => {
    const cron = "agent:mai:cron:nightly-report";
    rows.set(cron, { ownerAuthority: true });
    startTeammate(TEAMMATE, cron);

    expect(resolveExecApprovalLeadChat(turnOf(TEAMMATE))).toBeUndefined();
  });

  it("is nobody when a webhook's chat started the team: the operator never drove it", () => {
    const hook = "agent:mai:hook:ingress";
    rows.set(hook, {});
    startTeammate(TEAMMATE, hook);

    expect(resolveExecApprovalLeadChat(turnOf(TEAMMATE))).toBeUndefined();
  });

  it("is nobody for a chat hosted for another instance, the owner's own turns in it included", () => {
    const hosted = "agent:mai:a2a:0123456789abcdef";
    hostedKeys.add(hosted);
    rows.set(hosted, { ownerAuthority: true });
    startTeammate(TEAMMATE, hosted);

    expect(resolveExecApprovalLeadChat(turnOf(TEAMMATE))).toBeUndefined();
  });

  it("is nobody for work a stranger's turn passed on, or a sandboxed teammate", () => {
    startTeammate(TEAMMATE);

    expect(
      resolveExecApprovalLeadChat(
        turnOf(TEAMMATE, { teamChatChain: { id: "c", hop: 2, deviceDenial: "channel-stranger" } }),
      ),
    ).toBeUndefined();

    stampOf.set(TEAMMATE, "passed-on");
    expect(resolveExecApprovalLeadChat(turnOf(TEAMMATE))).toBeUndefined();
    stampOf.clear();

    principalOf.set("general", "sandboxed");
    expect(resolveExecApprovalLeadChat(turnOf(TEAMMATE))).toBeUndefined();
  });

  it("is nobody when the top of the team is itself somebody's helper", () => {
    rows.set(LEAD, { ownerAuthority: true, spawnedBy: "agent:other:main" });
    startTeammate(TEAMMATE);

    expect(resolveExecApprovalLeadChat(turnOf(TEAMMATE))).toBeUndefined();
  });

  it("is nobody when a store will not read", () => {
    startTeammate(TEAMMATE, UNREADABLE);

    expect(resolveExecApprovalLeadChat(turnOf(TEAMMATE))).toBeUndefined();
  });
});

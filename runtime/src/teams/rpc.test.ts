import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAgentProfileFactsCache } from "../agents/agent-profiles/guess.js";
import { recordChosenAgentProfile } from "../agents/agent-profiles/store.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { clearRuntimeConfigSnapshot } from "../config/config.js";
import { resolveRequiredOperatorScopeForMethod, READ_SCOPE, WRITE_SCOPE } from "../gateway/method-scopes.js";
import { ErrorCodes } from "../gateway/protocol/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import { DEFAULT_PROJECT_ID, setSystemAgentIds } from "../projects/store.js";
import { registerTeamProjectEntityPresenceCheck } from "./project-links.js";
import { registerAgentsForTeamsTest } from "./registration.test-helpers.js";
import { createTeamsHandlers } from "./rpc.js";
import { TEAMS_READ_RPC_METHODS, TEAMS_RPC_METHODS } from "./types.js";

let directory = "";
const handlers = createTeamsHandlers();

/** Call one handler the way the gateway does, and capture what it answered. */
async function call(method: string, params: unknown) {
  const respond = vi.fn();
  await handlers[method]?.({ params, respond } as never);
  expect(respond).toHaveBeenCalledOnce();
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  return { ok, result, error };
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "player-one-teams-rpc-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
  registerTeamProjectEntityPresenceCheck();
  await registerAgentsForTeamsTest(directory, [
    { id: "main", default: true },
    { id: "scout" },
    { id: "kiosk", sandbox: { mode: "all" } },
    { id: "helpdesk" },
  ]);
  // Customer-facing without a jail: somebody chose the public profile for it.
  invalidateAgentProfileFactsCache();
  await recordChosenAgentProfile({ agentId: "helpdesk", profile: "public" });
});

afterEach(() => {
  clearProjectEntityPresenceChecks();
  clearRuntimeConfigSnapshot();
  invalidateAgentLocalResourcePrincipalCache();
  invalidateAgentProfileFactsCache();
  vi.unstubAllEnvs();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("the teams.* gateway methods", () => {
  // That they are in the core handler table and the hello frame is pinned by
  // gateway/server-methods-list.test.ts, which derives the frame from the table.
  it("are the seven of the contract", () => {
    expect(Object.keys(handlers).toSorted()).toEqual([
      "teams.create",
      "teams.delete",
      "teams.get",
      "teams.list",
      "teams.member.remove",
      "teams.member.set",
      "teams.update",
    ]);
  });

  it("read with the read scope and change with the write scope, as project.* does", () => {
    expect(resolveRequiredOperatorScopeForMethod("project.list")).toBe(READ_SCOPE);
    expect(resolveRequiredOperatorScopeForMethod("project.link")).toBe(WRITE_SCOPE);
    for (const method of Object.values(TEAMS_RPC_METHODS)) {
      const expected = TEAMS_READ_RPC_METHODS.includes(method) ? READ_SCOPE : WRITE_SCOPE;
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(expected);
    }
  });

  it("answer a write with ok and the team, through the real store and the live registration", async () => {
    const created = await call("teams.create", { name: "Legal", members: [{ agentId: "scout", role: "manager" }] });
    expect(created.ok).toBe(true);
    expect(created.result).toMatchObject({
      ok: true,
      team: { name: "Legal", projectIds: [DEFAULT_PROJECT_ID], members: [{ agentId: "scout", role: "manager" }] },
    });
    const id = (created.result as { team: { id: string } }).team.id;
    expect((await call("teams.get", { id, projectId: DEFAULT_PROJECT_ID })).result).toMatchObject({
      ok: true,
      team: { members: [{ agentId: "scout", inProject: false }] },
    });
    expect((await call("teams.list", {})).result).toMatchObject({ ok: true, teams: [{ id }] });
    expect((await call("teams.member.set", { teamId: id, agentId: "main", reportsTo: "scout" })).result).toMatchObject({
      ok: true,
      team: { members: [{ agentId: "scout" }, { agentId: "main", reportsTo: "scout" }] },
    });
    expect((await call("teams.member.remove", { teamId: id, agentId: "scout" })).result).toMatchObject({
      ok: true,
      team: { members: [{ agentId: "main", reportsTo: null }] },
    });
    expect((await call("teams.update", { id, summary: "Contracts" })).result).toMatchObject({
      ok: true,
      team: { summary: "Contracts" },
    });
    expect((await call("teams.delete", { id })).result).toEqual({ ok: true });
  });

  it.each([
    ["a sandboxed agent", "teams.create", { name: "T", members: [{ agentId: "kiosk" }] }, "team_agent_not_eligible"],
    [
      "a customer-facing agent that is not sandboxed",
      "teams.create",
      { name: "T", members: [{ agentId: "helpdesk" }] },
      "team_agent_not_eligible",
    ],
    [
      "an agent that is not registered",
      "teams.create",
      { name: "T", members: [{ agentId: "ghost" }] },
      "team_agent_not_registered",
    ],
    [
      "an over-long title",
      "teams.create",
      { name: "T", members: [{ agentId: "scout", title: "t".repeat(81) }] },
      "team_text_invalid",
    ],
    ["an unknown team", "teams.get", { id: "no-such-team" }, "team_not_found"],
    ["an unknown project", "teams.list", { projectId: "no-such-project" }, "project_not_found"],
  ])("answer %s with a refusal value: ok false, a code and a sentence", async (_label, method, params, code) => {
    const answer = await call(method, params);
    expect(answer.ok).toBe(true);
    expect(answer.result).toMatchObject({ ok: false, code, message: expect.stringMatching(/\w+ \w+/) });
  });

  it("refuse a customer-facing agent that is not sandboxed on teams.member.set, against the live registration", async () => {
    const created = await call("teams.create", { name: "Legal", members: [{ agentId: "scout" }] });
    const id = (created.result as { team: { id: string } }).team.id;
    expect((await call("teams.member.set", { teamId: id, agentId: "helpdesk" })).result).toMatchObject({
      ok: false,
      code: "team_agent_not_eligible",
      message: expect.stringMatching(/customer-facing/),
    });
    expect((await call("teams.get", { id })).result).toMatchObject({ team: { members: [{ agentId: "scout" }] } });
  });

  it.each([-1, 1.5, 1e9])(
    "answer a position of %s on teams.member.set with the roster's sentence, not a bare INVALID_REQUEST",
    async (position) => {
      const created = await call("teams.create", { name: "Legal", members: [{ agentId: "scout" }] });
      const id = (created.result as { team: { id: string } }).team.id;
      const answer = await call("teams.member.set", { teamId: id, agentId: "main", position });
      expect(answer.ok).toBe(true);
      expect(answer.result).toMatchObject({
        ok: false,
        code: "team_text_invalid",
        field: "position",
        message: expect.stringMatching(/position must be a whole number/),
      });
      expect((await call("teams.get", { id })).result).toMatchObject({ team: { members: [{ agentId: "scout" }] } });
    },
  );

  it("make one team of a teams.create sent twice with the caller's own id", async () => {
    const params = { id: "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d", name: "Legal", members: [{ agentId: "scout" }] };
    const first = await call("teams.create", params);
    const again = await call("teams.create", params);
    expect(first.result).toMatchObject({ ok: true, team: { id: params.id } });
    expect(again.result).toEqual(first.result);
    expect((await call("teams.list", {})).result).toMatchObject({ ok: true, teams: [{ id: params.id }] });
    expect(((await call("teams.list", {})).result as { teams: unknown[] }).teams).toHaveLength(1);
  });

  it.each([
    ["teams.list", { projectId: " " }],
    ["teams.create", { name: "T", projectIds: [" "] }],
  ])("answer a blank project id on %s with a refusal, never as no project", async (method, params) => {
    const answer = await call(method, params);
    expect(answer.ok).toBe(true);
    expect(answer.result).toMatchObject({
      ok: false,
      code: "project_not_found",
      message: expect.stringMatching(/blank/),
    });
    expect((await call("teams.list", {})).result).toEqual({ ok: true, teams: [] });
  });

  it.each([
    ["teams.create", { summary: "no name" }],
    ["teams.create", { name: "T", members: [{ agentId: "scout", reports_to: "main" }] }],
    ["teams.get", { id: "" }],
    ["teams.get", { id: 7 }],
    ["teams.update", { id: "t", colour: "red" }],
    ["teams.member.set", { teamId: "t", agentId: "scout", position: "1" }],
    ["teams.create", { id: "not-a-uuid", name: "T" }],
    ["teams.create", { id: "0B9A3C1E-2F4D-4A5B-8C6D-7E8F9A0B1C2D", name: "T" }],
    ["teams.create", { id: 7, name: "T" }],
    ["teams.member.set", { teamId: "t", agentId: "scout", reportsTo: 3 }],
    ["teams.member.remove", { teamId: "t" }],
    ["teams.list", { projectId: "p".repeat(129) }],
  ])("refuse a malformed %s frame %j with INVALID_REQUEST and write nothing", async (method, params) => {
    const answer = await call(method, params);
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject({ code: ErrorCodes.INVALID_REQUEST });
    expect((await call("teams.list", {})).result).toEqual({ ok: true, teams: [] });
  });
});

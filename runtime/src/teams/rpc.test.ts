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
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import { DEFAULT_PROJECT_ID, setSystemAgentIds } from "../projects/store.js";
import { onTeamsChanged } from "./events.js";
import { registerTeamProjectEntityPresenceCheck } from "./project-links.js";
import { registerAgentsForTeamsTest } from "./registration.test-helpers.js";
import { createTeamsHandlers } from "./rpc.js";

let directory = "";
let announced: string[][] = [];
let stopListening: () => void = () => {};
const handlers = createTeamsHandlers();

/** Every row a teams write could touch, to show a refused one touched none. */
function rows() {
  const db = getPlayerOneDb();
  return {
    teams: db.prepare("SELECT * FROM teams ORDER BY id").all(),
    members: db.prepare("SELECT * FROM team_members ORDER BY team_id, agent_id").all(),
    links: db.prepare("SELECT * FROM project_links WHERE entity_type = 'team' ORDER BY entity_id, project_id").all(),
  };
}

/** A real team to aim a refused write at: Legal, with scout as its manager and main a worker in it. */
async function legal(): Promise<string> {
  const created = await call("teams.create", {
    name: "Legal",
    summary: "Contracts",
    members: [{ agentId: "scout", role: "manager", title: "Lead reviewer" }, { agentId: "main" }],
  });
  announced = [];
  return (created.result as { team: { id: string } }).team.id;
}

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
  announced = [];
  stopListening = onTeamsChanged((change) => announced.push(change.teamIds));
});

afterEach(() => {
  stopListening();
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
  it("are the eight of the contract", () => {
    expect(Object.keys(handlers).toSorted()).toEqual([
      "teams.create",
      "teams.delete",
      "teams.duplicate",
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
    for (const method of ["teams.list", "teams.get"]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(READ_SCOPE);
    }
    for (const method of [
      "teams.create",
      "teams.duplicate",
      "teams.update",
      "teams.delete",
      "teams.member.set",
      "teams.member.remove",
    ]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(WRITE_SCOPE);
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
    expect((await call("teams.member.set", { teamId: id, agentId: "main" })).result).toMatchObject({
      ok: true,
      team: { members: [{ agentId: "scout" }, { agentId: "main", role: "worker" }] },
    });
    expect((await call("teams.member.remove", { teamId: id, agentId: "scout" })).result).toMatchObject({
      ok: true,
      team: { members: [{ agentId: "main" }] },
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

  it("teams.duplicate copies a team with its members into its projects, and announces the copy", async () => {
    const id = await legal();
    const answer = await call("teams.duplicate", { teamId: id, name: "Legal copy" });
    expect(answer.ok).toBe(true);
    const source = (await call("teams.get", { id })).result as { team: { members: unknown[]; projectIds: string[] } };
    const copy = (answer.result as { team: { id: string; members: unknown[]; projectIds: string[] } }).team;
    expect(answer.result).toMatchObject({ ok: true, team: { name: "Legal copy", summary: "Contracts" } });
    expect(copy.id).not.toBe(id);
    expect(copy.members).toEqual(source.team.members);
    expect(copy.projectIds).toEqual(source.team.projectIds);
    expect(announced).toEqual([[copy.id]]);
  });

  it("teams.duplicate refuses a name the source's project already has, naming the field, and writes nothing", async () => {
    const id = await legal();
    const before = rows();
    expect((await call("teams.duplicate", { teamId: id, name: " legal " })).result).toMatchObject({
      ok: false,
      code: "team_name_taken",
      field: "name",
      message: expect.stringContaining("already has a team named Legal"),
    });
    expect(rows()).toEqual(before);
    expect(announced).toEqual([]);
  });

  it("make one copy of a teams.duplicate sent twice with the caller's own id", async () => {
    const teamId = await legal();
    const params = { teamId, id: "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d", name: "Legal copy" };
    const first = await call("teams.duplicate", params);
    expect(first.result).toMatchObject({ ok: true, team: { id: params.id } });
    expect((await call("teams.duplicate", params)).result).toEqual(first.result);
    expect(((await call("teams.list", {})).result as { teams: unknown[] }).teams).toHaveLength(2);
    expect(announced).toEqual([[params.id]]);
  });

  it.each([
    ["teams.get", { id: " " }],
    ["teams.duplicate", { teamId: " ", name: "T" }],
    ["teams.update", { id: "  ", name: "T" }],
    ["teams.delete", { id: " " }],
    ["teams.member.set", { teamId: " ", agentId: "scout" }],
    ["teams.member.remove", { teamId: "\t", agentId: "scout" }],
  ])(
    "answer a blank team id on %s with the unknown team's code and a sentence with no gap in it",
    async (method, params) => {
      await legal();
      const before = rows();
      const answer = await call(method, params);
      expect(answer.ok).toBe(true);
      expect(answer.result).toEqual({
        ok: false,
        code: "team_not_found",
        message: "A team id cannot be blank. List the teams to find its id.",
      });
      expect(rows()).toEqual(before);
      expect(announced).toEqual([]);
    },
  );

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

  // Each frame is aimed at a real team, so "writes nothing" is a claim about rows that are there.
  it.each([
    ["teams.create", (_id: string) => ({ summary: "no name" })],
    ["teams.create", (_id: string) => ({ name: "T", members: [{ agentId: "scout", reports_to: "main" }] })],
    ["teams.create", (_id: string) => ({ id: "not-a-uuid", name: "T" })],
    ["teams.create", (_id: string) => ({ id: "0B9A3C1E-2F4D-4A5B-8C6D-7E8F9A0B1C2D", name: "T" })],
    ["teams.create", (_id: string) => ({ id: 7, name: "T" })],
    ["teams.duplicate", (id: string) => ({ teamId: id })],
    ["teams.duplicate", (id: string) => ({ teamId: id, name: "T", id: "not-a-uuid" })],
    ["teams.duplicate", (id: string) => ({ teamId: id, name: "T", members: [] })],
    ["teams.duplicate", (id: string) => ({ id, name: "T" })],
    ["teams.get", (_id: string) => ({ id: "" })],
    ["teams.get", (_id: string) => ({ id: 7 })],
    ["teams.list", (_id: string) => ({ projectId: "p".repeat(129) })],
    ["teams.update", (id: string) => ({ id, colour: "red" })],
    ["teams.update", (id: string) => ({ id, name: 7 })],
    ["teams.delete", (id: string) => ({ id, force: true })],
    ["teams.member.set", (id: string) => ({ teamId: id, agentId: "scout", position: "1" })],
    ["teams.member.set", (id: string) => ({ teamId: id, agentId: "scout", role: null })],
    ["teams.member.remove", (id: string) => ({ teamId: id })],
    ["teams.member.remove", (id: string) => ({ teamId: id, agentId: "scout", cascade: true })],
  ])("refuse a malformed %s frame with INVALID_REQUEST, and write and announce nothing", async (method, params) => {
    const id = await legal();
    const before = rows();
    const answer = await call(method, params(id));
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject({ code: ErrorCodes.INVALID_REQUEST });
    expect(rows()).toEqual(before);
    expect(announced).toEqual([]);
  });

  it.each([
    ["teams.update", "a blank name", (id: string) => ({ id, name: "   " }), "name"],
    ["teams.update", "an over-long summary", (id: string) => ({ id, summary: "s".repeat(201) }), "summary"],
    ["teams.update", "a bidi override in the name", (id: string) => ({ id, name: "Le\u202egal" }), "name"],
    [
      "teams.update",
      "a C1 control in the description",
      (id: string) => ({ id, description: "a\u0085b" }),
      "description",
    ],
    ["teams.create", "a NUL in the name", (_id: string) => ({ name: "T\u0000" }), "name"],
    [
      "teams.create",
      "an over-long description",
      (_id: string) => ({ name: "T", description: "d".repeat(4001) }),
      "description",
    ],
    [
      "teams.member.set",
      "a line break in a title",
      (id: string) => ({ teamId: id, agentId: "scout", title: "Lead\nreviewer" }),
      "title",
    ],
    [
      "teams.member.set",
      "an over-long role",
      (id: string) => ({ teamId: id, agentId: "scout", role: "r".repeat(41) }),
      "role",
    ],
  ])(
    "answer %s with %s with a sentence naming the field, and write and announce nothing",
    async (method, _label, params, field) => {
      const id = await legal();
      const before = rows();
      const answer = await call(method, params(id));
      expect(answer.ok).toBe(true);
      expect(answer.result).toMatchObject({
        ok: false,
        code: "team_text_invalid",
        field,
        message: expect.stringMatching(/\w+ \w+/),
      });
      expect(rows()).toEqual(before);
      expect(announced).toEqual([]);
    },
  );

  it.each([
    ["an agent that is not registered", "ghost", "team_agent_not_registered"],
    ["a sandboxed agent", "kiosk", "team_agent_not_eligible"],
    ["the memory agent", "engram", "team_agent_not_eligible"],
  ])(
    "refuse %s on teams.member.set against the live registration, and write and announce nothing",
    async (_label, agentId, code) => {
      const id = await legal();
      const before = rows();
      expect((await call("teams.member.set", { teamId: id, agentId })).result).toMatchObject({ ok: false, code });
      expect(rows()).toEqual(before);
      expect(announced).toEqual([]);
    },
  );

  it.each([
    ["teams.member.set", "/reportsTo", (id: string) => ({ teamId: id, agentId: "main", reportsTo: "scout" })],
    ["teams.member.set", "/reportsTo", (id: string) => ({ teamId: id, agentId: "main", reportsTo: null })],
    [
      "teams.create",
      "/members/0/reportsTo",
      (_id: string) => ({ name: "Ops", members: [{ agentId: "main", reportsTo: "scout" }] }),
    ],
  ])(
    "refuse a reportsTo on %s at %s with an error that says a team has no reporting lines, and write nothing",
    async (method, path, params) => {
      const id = await legal();
      const before = rows();
      const answer = await call(method, params(id));
      expect(answer.ok).toBe(false);
      expect(answer.error).toMatchObject({
        code: ErrorCodes.INVALID_REQUEST,
        message: `invalid ${method} params: ${path}: a team has no reporting lines, so reportsTo is no longer taken`,
      });
      expect(rows()).toEqual(before);
      expect(announced).toEqual([]);
    },
  );

  it("name where any other malformed frame is wrong", async () => {
    const id = await legal();
    expect((await call("teams.update", { id, colour: "red" })).error).toMatchObject({
      message: "invalid teams.update params: /colour: unexpected property",
    });
    expect((await call("teams.member.set", { teamId: id, agentId: "scout", position: "1" })).error).toMatchObject({
      message: expect.stringMatching(/^invalid teams\.member\.set params: \/position: /),
    });
  });

  it("echo a hostile key cut short, with no line break or bidi control, into the error and its log line", async () => {
    const id = await legal();
    const key = `a\nb\u202e${"k".repeat(10_000)}`;
    const message = (await call("teams.update", { id, [key]: 1 })).error?.message ?? "";
    expect(message).toMatch(/^invalid teams\.update params: \/a\?b\?k+: unexpected property$/);
    expect(message.length).toBeLessThan(200);
  });
});

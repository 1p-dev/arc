/**
 * `site_admin update_config` on the `arc` section, which names the pretend projects (D-1127). The Ops lead, an agent,
 * must be able to set it after a roll, so it goes through the confirm step: the first call is answered with a token and
 * what it would change and writes nothing; the same call sent again with the token and a reason writes. No other route
 * writes it: not a batch, not a call with no chat, not a token for another call.
 *
 * Real tool, real config file and a real write over a temporary state dir.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureEnv } from "../../test-utils/env.js";
import { createSiteAdminTool } from "./site-admin.js";

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_AGENT_FILES",
];

const SESSION = "agent:ops:aa:1";
const RUN = "run-1";
const TEST_PROJECT = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";
const OTHER_PROJECT = "f3b4c5b3-fd55-4e0c-804c-e7a1d3c3540f";
const DEFAULT_PROJECT = "00000000-0000-0000-0000-000000000000";
/** The project that holds the operator's own chat with Mai. */
const OPERATOR_PROJECT = "00000000-0000-4000-8000-000000000002";
/** A chat filed in a pretend project: a test. */
const PRETEND_CHAT = "agent:main:aa:harness-testing";

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;
let configPath: string;

function persisted(): any {
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}

function json(result: unknown): Record<string, any> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}");
}

/** The stores the tool asks: the projects this instance holds, the one chat that is a test's, and the two that are never pretend. */
const held = {
  projectHeld: (projectId: string) =>
    [TEST_PROJECT, OTHER_PROJECT, DEFAULT_PROJECT, OPERATOR_PROJECT].includes(projectId),
  chatInPretendProject: (sessionKey: string) => sessionKey === PRETEND_CHAT,
  neverPretend: () => new Set([DEFAULT_PROJECT, OPERATOR_PROJECT]),
};

const tool = (sessionKey: string | undefined = SESSION, runId: string | undefined = RUN) =>
  createSiteAdminTool(sessionKey, runId, held);

const setArc = (ids: string[], extra: Record<string, unknown> = {}) => ({
  action: "update_config",
  section: "arc",
  updates: { pretendProjectIds: ids },
  ...extra,
});

function tokenOf(answer: Record<string, any>): string {
  const found = /confirm: "(confirm-[\w-]+)"/u.exec(String(answer.message));
  if (!found?.[1]) {
    throw new Error(`no token in: ${answer.message}`);
  }
  return found[1];
}

beforeEach(() => {
  envSnapshot = captureEnv(envKeys);
  for (const key of envKeys) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "site-admin-arc-"));
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  configPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  fs.writeFileSync(
    configPath,
    `${JSON.stringify({ agents: { list: [{ id: "main", default: true, workspace: path.join(root, "ws-main") }] } }, null, 2)}\n`,
  );
});

afterEach(() => {
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("an agent sets the pretend projects through the confirm step", () => {
  it("is answered confirm_required with a token and the change, and writes nothing", async () => {
    const first = json(await tool().execute("a", setArc([TEST_PROJECT])));
    expect(first.error).toBe("confirm_required");
    expect(first.message).toContain(`make ${TEST_PROJECT} pretend`);
    expect(persisted().arc).toBeUndefined();
  });

  it("writes when the same call is sent again with the token and a reason", async () => {
    const ticket = tokenOf(json(await tool().execute("a", setArc([TEST_PROJECT]))));
    const done = json(
      await tool().execute("b", setArc([TEST_PROJECT], { confirm: ticket, reason: "after the roll, per Frank" })),
    );
    expect(done.error).toBeUndefined();
    expect(persisted().arc).toEqual({ pretendProjectIds: [TEST_PROJECT] });
  });

  it("asks again for any other list than the one the token was shown for, and writes nothing", async () => {
    const ticket = tokenOf(json(await tool().execute("a", setArc([TEST_PROJECT]))));
    const other = json(
      await tool().execute("b", setArc([TEST_PROJECT, OTHER_PROJECT], { confirm: ticket, reason: "why" })),
    );
    expect(other.error).toBe("confirm_required");
    expect(persisted().arc).toBeUndefined();
  });

  it("asks for a reason when the token comes with none, and writes nothing", async () => {
    const ticket = tokenOf(json(await tool().execute("a", setArc([TEST_PROJECT]))));
    const none = json(await tool().execute("b", setArc([TEST_PROJECT], { confirm: ticket })));
    expect(none.error).toBe("confirm_reason_required");
    expect(persisted().arc).toBeUndefined();
  });

  it("asks for a confirm to take a project off the list too", async () => {
    const ticket = tokenOf(json(await tool().execute("a", setArc([TEST_PROJECT]))));
    await tool().execute("b", setArc([TEST_PROJECT], { confirm: ticket, reason: "set it" }));
    const clear = json(await tool().execute("c", setArc([])));
    expect(clear.error).toBe("confirm_required");
    expect(clear.message).toContain(`stop treating ${TEST_PROJECT} as pretend`);
    expect(persisted().arc).toEqual({ pretendProjectIds: [TEST_PROJECT] });
  });

  it("refuses a call with no chat or no run: a token needs both to be bound to", async () => {
    for (const [sessionKey, runId] of [
      [undefined, undefined],
      [undefined, RUN],
      [SESSION, undefined],
    ] as const) {
      const answer = json(await createSiteAdminTool(sessionKey, runId, held).execute("a", setArc([TEST_PROJECT])));
      expect(answer.error, `${sessionKey} ${runId}`).toBe("operator_only");
    }
    expect(persisted().arc).toBeUndefined();
  });

  it("refuses an id no project holds (a typo, a name, another case) before any token is made", async () => {
    for (const id of ["Harness Testing", TEST_PROJECT.toUpperCase(), "8d8dba04", "nope"]) {
      const answer = json(await tool().execute("a", setArc([id])));
      expect(answer.error, id).toBe("invalid_param");
      expect(answer.message).toContain("is not the id of a project on this instance");
    }
    expect(persisted().arc).toBeUndefined();
  });

  it("does not ask the store again about an id already on the list, so a project that has gone can be taken off", async () => {
    const ticket = tokenOf(json(await tool().execute("a", setArc([TEST_PROJECT]))));
    await tool().execute("b", setArc([TEST_PROJECT], { confirm: ticket, reason: "set it" }));
    const gone = { ...held, projectHeld: () => false };
    const clear = json(await createSiteAdminTool(SESSION, RUN, gone).execute("c", setArc([])));
    expect(clear.error).toBe("confirm_required");
  });

  it("refuses a value that is not a list of project ids, before any token is made", async () => {
    for (const updates of [{ pretendProjectIds: "p" }, { pretendProjectIds: [1] }, { other: true }]) {
      const answer = json(await tool().execute("a", { action: "update_config", section: "arc", updates }));
      expect(answer.error, JSON.stringify(updates)).not.toBe("confirm_required");
      expect(persisted().arc).toBeUndefined();
    }
  });
});

describe("a test cannot take its own fence off, and no chat can name a project that is never pretend", () => {
  it("refuses any change from a chat filed in a pretend project, the confirm step included, and writes nothing", async () => {
    const first = json(await tool(PRETEND_CHAT).execute("a", setArc([TEST_PROJECT])));
    expect(first.error).toBe("operator_only");
    expect(first.message).toContain("pretend project");
    expect(first.message).not.toContain("confirm-");
    expect(persisted().arc).toBeUndefined();
  });

  it("refuses a token another chat was given, when presented from a chat in a pretend project", async () => {
    const ticket = tokenOf(json(await tool().execute("a", setArc([TEST_PROJECT]))));
    const stolen = json(
      await tool(PRETEND_CHAT).execute("b", setArc([TEST_PROJECT], { confirm: ticket, reason: "why" })),
    );
    expect(stolen.error).toBe("operator_only");
    expect(persisted().arc).toBeUndefined();
  });

  it("refuses to empty the list from a chat in a pretend project, once the list is set", async () => {
    const ticket = tokenOf(json(await tool().execute("a", setArc([TEST_PROJECT]))));
    await tool().execute("b", setArc([TEST_PROJECT], { confirm: ticket, reason: "set it" }));
    const empty = json(await tool(PRETEND_CHAT).execute("c", setArc([])));
    expect(empty.error).toBe("operator_only");
    expect(persisted().arc).toEqual({ pretendProjectIds: [TEST_PROJECT] });
  });

  it("refuses to name the Default Project, or the project that holds the operator's own chat, before any token", async () => {
    for (const id of [DEFAULT_PROJECT, OPERATOR_PROJECT]) {
      const answer = json(await tool().execute("a", setArc([TEST_PROJECT, id])));
      expect(answer.error, id).toBe("invalid_param");
      expect(answer.message).toContain("cannot be a pretend project");
    }
    expect(persisted().arc).toBeUndefined();
  });

  it("refuses when the stores cannot be read: a chat or a project it cannot place is not trusted", async () => {
    const broken = {
      ...held,
      chatInPretendProject: () => {
        throw new Error("the project store is unavailable");
      },
    };
    const answer = json(await createSiteAdminTool(SESSION, RUN, broken).execute("a", setArc([TEST_PROJECT])));
    expect(answer.error).toBe("operator_only");
    expect(persisted().arc).toBeUndefined();
  });

  it("still lets any other chat set it, through the confirm step (the Ops lead)", async () => {
    const ticket = tokenOf(json(await tool().execute("a", setArc([TEST_PROJECT]))));
    const done = json(await tool().execute("b", setArc([TEST_PROJECT], { confirm: ticket, reason: "after the roll" })));
    expect(done.error).toBeUndefined();
    expect(persisted().arc).toEqual({ pretendProjectIds: [TEST_PROJECT] });
  });
});

describe("no other route writes the arc section for an agent", () => {
  it("refuses it in a batch, token or not", async () => {
    const answer = json(
      await tool().execute("a", {
        action: "batch",
        ops: [{ action: "update_config", section: "arc", updates: { pretendProjectIds: [TEST_PROJECT] } }],
      }),
    );
    expect(answer.error).toBe("operator_only");
    expect(persisted().arc).toBeUndefined();
  });
});

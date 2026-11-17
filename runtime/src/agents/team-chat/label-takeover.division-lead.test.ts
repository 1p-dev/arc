import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { getSessionEntry, updateSessionStoreKeys } from "../../config/sessions/store.js";
import { findArcTeamLeadInTree, writeArcTeam } from "../../sessions/arc-team-store.js";
import { decideArcStartTeam } from "../../sessions/arc-team.js";
import type { LineageEntryFields } from "../../sessions/session-lineage-stamp.js";
import { isSessionAncestor, listEverySessionBelow, MAX_SUBTREE_DEPTH } from "../../sessions/session-subtree.js";
import { claimLabelFromHolder } from "./label-claim.js";
import { type PlannedLabelTakeover, planLabelTakeover } from "./label-takeover.js";

/**
 * A replacement by label takes the division its position led with it, and the
 * session it replaced stops leading it (private-repo, task "A replacement
 * takes over what the position held"). Before, the claim moved only the label,
 * so the replacement was created leading the division and the old row still
 * did: the tree held two leads for one division. The store, the catalogue the
 * tree is read from and the arc writer start uses are real; whether a run is
 * live is a switch.
 */

// The config the lookups read, mocked where it is hoisted above every import.
const configState = vi.hoisted(() => ({ cfg: undefined as unknown }));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => configState.cfg ?? { session: { mainKey: "main", scope: "per-sender" } },
}));

const MAIN = "agent:main:main";
const OLD_LEAD = "agent:worker:subagent:a2a-old-lead";
const NEW_LEAD = "agent:worker:subagent:a2a-new-lead";
const DIVISION = "div-a1b2";
const LABEL = "division-lead";

const links = new Map<string, LineageEntryFields>([
  [MAIN, {}],
  [OLD_LEAD, { spawnedBy: MAIN }],
  [NEW_LEAD, { spawnedBy: MAIN }],
]);

let directory = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;

const storePathOf = (agentId: string) => path.join(directory, "agents", agentId, "sessions", "sessions.json");

function seedStore(agentId: string, rows: Record<string, Partial<SessionEntry>>): void {
  fs.mkdirSync(path.dirname(storePathOf(agentId)), { recursive: true });
  fs.writeFileSync(storePathOf(agentId), JSON.stringify(rows), "utf8");
}

/** The division's lead as the stopped manager left it: ended, and leading the division it founded. */
const OLD_LEAD_ROW: Partial<SessionEntry> = {
  sessionId: "s-old",
  updatedAt: 1,
  label: LABEL,
  status: "killed",
  spawnedBy: MAIN,
  parentSessionKey: MAIN,
  arcTeam: DIVISION,
  role: "manager",
  arcTeamsLed: [DIVISION],
};

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "label-takeover-lead-"));
  process.env.PLAYER_ONE_STATE_DIR = directory;
  setSessionsDbPathForTests(path.join(directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(directory, "1p.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(directory, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
  } as PlayerOneConfig;
  configState.cfg = cfg;
  seedStore("main", { [MAIN]: { sessionId: "s-main", updatedAt: 1 } });
  seedStore("worker", { [OLD_LEAD]: OLD_LEAD_ROW });
  const insert = getChatCatalogDb().prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, 0, '2026-11-10', '2026-11-10')`,
  );
  insert.run(MAIN, "s-main", "main", null, MAIN, 0);
  insert.run(OLD_LEAD, "s-old", "worker", MAIN, MAIN, 1);
  insert.run(NEW_LEAD, "s-new", "worker", MAIN, MAIN, 1);
});

afterEach(() => {
  configState.cfg = undefined;
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

const deps = {
  isBelow: (ancestorKey: string, sessionKey: string) =>
    isSessionAncestor({ ancestorKey, sessionKey, read: (key) => links.get(key) }),
  isRunActive: () => false,
};

const row = (key: string) => getSessionEntry(storePathOf("worker"), key);

/** Every session below the root that leads `team`, as the tree reads them. */
function leadsOf(team: string): string[] {
  const leads: string[] = [];
  for (const page of listEverySessionBelow({ sessionKey: MAIN, maxDepth: MAX_SUBTREE_DEPTH })) {
    leads.push(...page.filter((node) => node.divisionsLed?.includes(team)).map((node) => node.key));
  }
  return leads.toSorted();
}

/** What `teammate start` does to a replacement before the claim: plan, create it under the claiming label, place it. */
async function startedReplacement(): Promise<PlannedLabelTakeover> {
  const planned = await planLabelTakeover({
    cfg,
    label: LABEL,
    newSessionKey: NEW_LEAD,
    callerSessionKey: MAIN,
    reach: "descendants",
    deps,
  });
  expect(planned.kind).toBe("planned");
  const takeover = planned as PlannedLabelTakeover;
  await updateSessionStoreKeys({
    storePath: storePathOf("worker"),
    caller: "test",
    sessionKeys: [NEW_LEAD],
    mutate: (store) => {
      store[NEW_LEAD] = {
        sessionId: "s-new",
        updatedAt: 1,
        label: takeover.claimLabel,
        spawnedBy: MAIN,
        parentSessionKey: MAIN,
      } as SessionEntry;
    },
  });
  const { arcTeam, role, arcTeamsLed } = takeover.position;
  expect(await writeArcTeam({ sessionKey: NEW_LEAD, team: arcTeam, role, teamsLed: arcTeamsLed })).toBe(true);
  return takeover;
}

describe("a replacement by label takes the division the position led", () => {
  it("is created leading it, so until the claim the tree holds two leads", async () => {
    await startedReplacement();

    expect(leadsOf(DIVISION)).toEqual([NEW_LEAD, OLD_LEAD]);
  });

  it("leaves one lead after the claim: the new holder, found in the tree, and not the old row", async () => {
    const takeover = await startedReplacement();

    expect(await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: NEW_LEAD, deps })).toMatchObject({
      ok: true,
    });

    expect(leadsOf(DIVISION)).toEqual([NEW_LEAD]);
    expect(findArcTeamLeadInTree({ sessionKey: MAIN, team: DIVISION })).toBe(NEW_LEAD);
    expect(row(OLD_LEAD)?.arcTeamsLed).toBeUndefined();
    expect(row(NEW_LEAD)?.arcTeamsLed).toEqual([DIVISION]);
  });

  it("leaves the old row a member of the division, under its moved label", async () => {
    const takeover = await startedReplacement();
    await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: NEW_LEAD, deps });

    expect(row(OLD_LEAD)).toMatchObject({ arcTeam: DIVISION, role: "manager", label: takeover.movedTo });
    expect(row(NEW_LEAD)).toMatchObject({ arcTeam: DIVISION, role: "manager", label: LABEL });
  });

  it("is refused, moving nothing, when the new session was not created leading what the old one leads", async () => {
    const takeover = await startedReplacement();
    await updateSessionStoreKeys({
      storePath: storePathOf("worker"),
      caller: "test",
      sessionKeys: [NEW_LEAD],
      mutate: (store) => {
        store[NEW_LEAD] = { ...store[NEW_LEAD], arcTeamsLed: undefined };
      },
    });

    expect(await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: NEW_LEAD, deps })).toMatchObject({
      ok: false,
    });

    expect(leadsOf(DIVISION)).toEqual([OLD_LEAD]);
    expect(row(OLD_LEAD)?.label).toBe(LABEL);
    expect(row(NEW_LEAD)?.label).toBe(takeover.claimLabel);
  });

  it("a claim that is refused leaves the old row leading, as the start's rollback then removes the new one", async () => {
    const takeover = await startedReplacement();
    await updateSessionStoreKeys({
      storePath: storePathOf("worker"),
      caller: "test",
      sessionKeys: [OLD_LEAD],
      mutate: (store) => {
        store[OLD_LEAD] = { ...store[OLD_LEAD], status: "running", abortedLastRun: false };
      },
    });

    expect(await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: NEW_LEAD, deps })).toMatchObject({
      ok: false,
    });

    expect(row(OLD_LEAD)).toMatchObject({ label: LABEL, arcTeamsLed: [DIVISION] });
  });
});

/**
 * A division may have several managers (Frank, 2026-11-17): the replacement of
 * one that leads nothing takes its place, as a manager in the division with no
 * `arcTeamsLed`, and the division keeps its one lead.
 */
describe("a replacement by label of a division's other manager", () => {
  const OLD_CO = "agent:worker:subagent:a2a-old-second";
  const NEW_CO = "agent:worker:subagent:a2a-new-second";
  const CO_LABEL = "second-manager";

  async function seedCoManager(): Promise<void> {
    links.set(OLD_CO, { spawnedBy: MAIN });
    links.set(NEW_CO, { spawnedBy: MAIN });
    await updateSessionStoreKeys({
      storePath: storePathOf("worker"),
      caller: "test",
      sessionKeys: [OLD_CO],
      mutate: (store) => {
        store[OLD_CO] = {
          sessionId: "s-old-co",
          updatedAt: 1,
          label: CO_LABEL,
          status: "killed",
          spawnedBy: MAIN,
          parentSessionKey: MAIN,
          arcTeam: DIVISION,
          role: "manager",
        } as SessionEntry;
      },
    });
    const insert = getChatCatalogDb().prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, 0, '2026-11-10', '2026-11-10')`,
    );
    insert.run(OLD_CO, "s-old-co", "worker", MAIN, MAIN, 1);
    insert.run(NEW_CO, "s-new-co", "worker", MAIN, MAIN, 1);
  }

  it("takes its place in the division as a manager that leads nothing, and the division keeps its lead", async () => {
    await seedCoManager();
    const planned = await planLabelTakeover({
      cfg,
      label: CO_LABEL,
      newSessionKey: NEW_CO,
      callerSessionKey: MAIN,
      reach: "descendants",
      deps,
    });
    expect(planned.kind).toBe("planned");
    const takeover = planned as PlannedLabelTakeover;
    expect(takeover.position).toMatchObject({ arcTeam: DIVISION, role: "manager" });
    expect(takeover.position.arcTeamsLed).toBeUndefined();
    await updateSessionStoreKeys({
      storePath: storePathOf("worker"),
      caller: "test",
      sessionKeys: [NEW_CO],
      mutate: (store) => {
        store[NEW_CO] = {
          sessionId: "s-new-co",
          updatedAt: 1,
          label: takeover.claimLabel,
          spawnedBy: MAIN,
          parentSessionKey: MAIN,
        } as SessionEntry;
      },
    });
    // The start's own placement: the position's, a manager in it, founding nothing.
    const decided = decideArcStartTeam({ position: takeover.position, manager: {} });
    expect(decided).toMatchObject({ ok: true, value: { team: DIVISION, role: "manager", founds: false } });
    const { founds: _founds, ...placed } = decided.ok ? decided.value : { founds: false };
    expect(await writeArcTeam({ sessionKey: NEW_CO, ...placed })).toBe(true);

    expect(await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: NEW_CO, deps })).toMatchObject({
      ok: true,
    });

    expect(row(NEW_CO)).toMatchObject({ arcTeam: DIVISION, role: "manager", label: CO_LABEL });
    expect(row(NEW_CO)?.arcTeamsLed).toBeUndefined();
    expect(row(OLD_CO)).toMatchObject({ arcTeam: DIVISION, label: takeover.movedTo });
    // The division's id is still its first manager's alone.
    expect(leadsOf(DIVISION)).toEqual([OLD_LEAD]);
    expect(findArcTeamLeadInTree({ sessionKey: MAIN, team: DIVISION })).toBe(OLD_LEAD);
  });
});

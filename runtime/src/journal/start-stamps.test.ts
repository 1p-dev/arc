import { describe, expect, it } from "vitest";
import { decideArcStartTeam, parseArcStart, type ArcTeamFields } from "../sessions/arc-team.js";
import { identifyJournalSession } from "./identity.js";
import { memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";

/**
 * An entry carries what its session's start named, with no arc set up first:
 * the role always, and the division when the start named one (protocol test 2,
 * 2026-11-16: a run started with `role` on every `teammate` start and the
 * division only in the title had role null and no division on all 32 entries).
 * The rows are made the way `teammate` start makes them: its arguments parsed
 * and placed by `sessions/arc-team.ts`, then written to the new session's row.
 */

const MAIN = "agent:main:main";
/** A second top chat, for the run whose starts name a division. */
const OTHER = "agent:main:dashboard:other";
const PROJECT = "proj-herbs";

const rows: Record<string, ArcTeamFields> = { [MAIN]: {}, [OTHER]: {} };

/** A `teammate` start by `starter`: the new session's row as the start writes it, and the starter's if it founds a division. */
function start(sessionKey: string, starter: string, args: Record<string, unknown>): void {
  const parsed = parseArcStart(args);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  const placed = decideArcStartTeam({ ...parsed.value, manager: rows[starter], managerInATeam: () => false });
  if (!placed.ok) {
    throw new Error(placed.message);
  }
  const { team, role, founds } = placed.value;
  if (founds && team) {
    rows[starter] = { ...rows[starter], arcTeamsLed: [team] };
  }
  rows[sessionKey] = {
    spawnedBy: starter,
    rootSessionKey: rows[starter]?.rootSessionKey ?? starter,
    label: String(args.label),
    ...(team ? { arcTeam: team } : {}),
    ...(role ? { role } : {}),
  };
}

const LEAFLET = "agent:main:subagent:leaflet-manager";
const VALIDATOR = "agent:main:subagent:leaflet-validator";
const PRICES = "agent:main:subagent:prices-manager";
const SIGNS = "agent:main:subagent:signs-writer";

// The run as protocol test 2 started it: roles named, no division, no arc set up.
start(LEAFLET, MAIN, { label: "leaflet-manager", role: "manager" });
start(VALIDATOR, LEAFLET, { label: "leaflet-validator", role: "validator" });
// The same starts naming a division, in a tree of their own, still with no arc set up.
start(PRICES, OTHER, { label: "prices-manager", role: "manager", arcDivision: "div-b2c3" });
start(SIGNS, PRICES, { label: "signs-writer", role: "worker" });

function deps(): JournalServiceDeps {
  return {
    store: memoryJournal().store,
    now: () => 1_000,
    identify: (sessionKey) =>
      identifyJournalSession(sessionKey, {
        load: (key) => ({ canonicalKey: key, entry: rows[key] }),
        readLead: (key) => rows[key],
        projectOf: () => PROJECT,
      }),
    branch: (sessionKey) => ({ sessionKeys: [sessionKey], truncated: false }),
    findProject: () => null,
  };
}

async function stampsOf(sessionKey: string) {
  const journal = deps();
  const written = await appendJournalEntry(
    {
      sessionKey,
      raw: { kind: "event", scale: "task", urgency: "notable", status: "active", note: "Decision: three parts." },
      idemKey: null,
    },
    journal,
  );
  expect(written.ok).toBe(true);
  const read = queryJournal({ readerSessionKey: null, raw: {}, maxBytes: 10_000 }, journal);
  const [entry] = read.ok ? read.page.entries : [];
  return { role: entry?.role, divisions: entry?.teams, arc: entry?.arc, project: entry?.project };
}

describe("a journal entry from a session a teammate start placed, with no arc set up", () => {
  it("carries the role the start named, read as Arc reads it, and its project", async () => {
    expect(await stampsOf(LEAFLET)).toEqual({ role: "manager", divisions: [], arc: null, project: PROJECT });
    expect(await stampsOf(VALIDATOR)).toEqual({ role: "worker", divisions: [], arc: null, project: PROJECT });
  });

  it("carries the division the start named, and every division above it, with no arc step first", async () => {
    expect(await stampsOf(PRICES)).toEqual({ role: "manager", divisions: ["div-b2c3"], arc: OTHER, project: PROJECT });
    // The writer joins its manager's division without naming it.
    expect(await stampsOf(SIGNS)).toEqual({ role: "worker", divisions: ["div-b2c3"], arc: OTHER, project: PROJECT });
  });

  it("the chat at the top, which no start placed, carries no role", async () => {
    expect((await stampsOf(MAIN)).role).toBeNull();
  });
});

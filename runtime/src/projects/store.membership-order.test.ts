import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The order an entity's projects come back in, pinned against the clock and the
 * dice.
 *
 * `bulkMembership` used to read the link rows `ORDER BY created_at, project_id`.
 * `created_at` is an ISO string at millisecond resolution, so two projects
 * created inside the same millisecond tie; the tie then broke on `project_id`,
 * which is a random UUID. The result was a membership list ordered by luck. It
 * shipped green for weeks and went red in the v0.3.202 battery on a faster
 * runner, where both `general` and `main` came back with their two projects
 * swapped -- an assertion failure in `store.test.ts` that named no commit,
 * because no commit caused it.
 *
 * These cases remove the luck from the reproduction: the clock is frozen so the
 * two links genuinely tie, and `randomUUID` is queued so the ids sort AGAINST
 * the project order. Both were red before `bulkMembership` began ordering by
 * the projects table, and neither can pass by chance.
 */

const uuids = vi.hoisted(() => ({ queue: [] as string[] }));

vi.mock("node:crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:crypto")>();
  return {
    ...original,
    randomUUID: (...args: unknown[]) =>
      uuids.queue.shift() ?? (original.randomUUID as (...a: unknown[]) => string)(...args),
  };
});

const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../player-one-db/database.js");
const {
  DEFAULT_PROJECT_ID,
  bulkMembership,
  createProject,
  linkEntity,
  listProjectIdsForEntities,
  listProjectsForEntity,
  setSystemAgentIds,
} = await import("./store.js");

// "One" is created first and sorts first by name; its id sorts LAST. A reader
// that falls back to the id gets the pair the wrong way round, every time.
const ONE_ID = "dddddddd-1111-4111-8111-111111111111";
const TWO_ID = "bbbbbbbb-2222-4222-8222-222222222222";
const ALPHA_ID = "cccccccc-3333-4333-8333-333333333333";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-membership-order-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
  uuids.queue.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-07T04:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  setSystemAgentIds([]);
  uuids.queue.length = 0;
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("1p.db Projects store: membership order", () => {
  it("orders an entity's projects by the projects table, not by when the link was written", () => {
    uuids.queue.push(ONE_ID, TWO_ID);
    // The clock never moves, so both links carry the identical created_at. This
    // is the tie the battery hit; there it took a fast runner, here it is exact.
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    expect(one.id).toBe(ONE_ID);
    expect(two.id).toBe(TWO_ID);
    expect(two.id < one.id).toBe(true);

    // `general` is linked into every project by createProject, so it carries a
    // real link row per project: exactly the rows the old ORDER BY sorted.
    expect(bulkMembership("agent").general).toEqual([DEFAULT_PROJECT_ID, one.id, two.id]);
    expect(bulkMembership("agent").main).toEqual([DEFAULT_PROJECT_ID, one.id, two.id]);

    // The control that this is the module's ONE order and not a second opinion:
    // the reader that never had the defect answers the same list.
    expect(listProjectsForEntity("agent", "general").map((project) => project.id)).toEqual(
      bulkMembership("agent").general,
    );
  });

  it("puts a later-created project where its NAME belongs, not at the end", () => {
    uuids.queue.push(ONE_ID, TWO_ID, ALPHA_ID);
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    // Created last, sorts first: link age and name disagree, so only one of the
    // two possible rules can produce this list.
    vi.setSystemTime(new Date("2026-09-07T05:00:00.000Z"));
    const alpha = createProject({ name: "Alpha" });

    expect(bulkMembership("agent").general).toEqual([DEFAULT_PROJECT_ID, alpha.id, one.id, two.id]);
    expect(listProjectsForEntity("agent", "general").map((project) => project.id)).toEqual([
      DEFAULT_PROJECT_ID,
      alpha.id,
      one.id,
      two.id,
    ]);
  });

  it("listProjectIdsForEntities returns linked projects, defaults unlinked agents to Default Project, and mirrors derived system agents", () => {
    uuids.queue.push(ONE_ID, TWO_ID);
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    linkEntity("agent", "agy-pc", one.id);
    linkEntity("agent", "agy-local", two.id);
    setSystemAgentIds(["sys-agent"]);

    const links = listProjectIdsForEntities("agent", ["agy-pc", "agy-unlinked", "sys-agent"]);
    expect(links.get("agy-pc")).toEqual([one.id]);
    expect(links.get("agy-unlinked")).toEqual([DEFAULT_PROJECT_ID]);
    expect(links.get("sys-agent")).toEqual([DEFAULT_PROJECT_ID, one.id, two.id]);
    expect(links.has("agy-local")).toBe(false);
    expect(listProjectIdsForEntities("agent", []).size).toBe(0);
  });
});

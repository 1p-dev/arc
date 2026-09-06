/**
 * The workspace crawl runs on the gateway's own event loop, and it must not
 * hold it.
 *
 * WHY THIS FILE EXISTS. The crawl was synchronous once (`readdirSync` /
 * `statSync`) and an unpacked ~1100-file upload on networked PVC storage
 * starved the runtime's WebSocket ping/pong badly enough to drop session RPCs
 * with a 1006 abnormal closure. That was fixed on 2026-05-23 by moving to
 * `fs.promises` with an explicit yield every 256 entries -- and the fix shipped
 * with no guard, so nothing in the repository would notice it being undone.
 *
 * AND WHY IT MATTERS AGAIN. The 0.3.196 shakedown read
 * `search-indexer: rebuilt workspace 6288bb42-... (244 files) crawl 12842ms` on
 * the line after an 8067 ms loop block and named the crawl as the second
 * blocking mechanism. It is not one. `crawlMs` is `Date.now()` measured ACROSS
 * those awaits (`search/search-indexer.ts`), so it is wall time on a congested
 * loop, and the same 244-file workspace read 92-715 ms when the box was quiet.
 * The second case below is that reading, reproduced deliberately: the same
 * crawl over the same tree, beside a blocker it did not cause, reports over a
 * hundred times its quiet wall time while contributing nothing to the block.
 * Measured on the dev box: 28 ms quiet, 3028 ms beside six 500 ms spins.
 *
 * So the crawl is the best congestion GAUGE in the gateway's log, and a release
 * that reads it as the congestion's cause spends itself chasing the thermometer.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

let workspace: {
  id: string;
  localPath: string;
  name?: string;
  slug?: string;
  description?: string;
} | null = null;

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: async () => workspace,
  workspaceList: async () => (workspace ? [workspace] : []),
}));

// One vi.mock per runtime module, as the sibling workspace-scope suites do: the
// four job readers come from four modules, and a double left on a seam none of
// them import would be inert.
vi.mock("../../runtime/src/jobs/store/jobs.js", () => ({ getJob: async () => null }));
vi.mock("../../runtime/src/jobs/store/activities.js", () => ({ listActivities: async () => [] }));
vi.mock("../../runtime/src/jobs/store/runs.js", () => ({ listRuns: async () => [] }));
vi.mock("../../runtime/src/jobs/store/tasks.js", () => ({ listTasks: async () => [] }));

const { buildWorkspaceFileSearchScope } = await import("../../runtime/src/search/search-documents.js");

/**
 * The tenant workspace that was blamed held 244 files, and 244 cannot
 * discriminate: warm, they crawl in about 17 ms either way, which is under one
 * tick of any probe and under any ceiling worth writing. The tree here is sized
 * so a yield-free walk would be plainly over the ceiling below -- large, and
 * still under the 5,000-file cap, so the scope is a whole tree rather than a
 * prefix of one.
 */
const DIRECTORIES = 40;
const FILES_PER_DIRECTORY = 120;
const FILE_COUNT = DIRECTORIES * FILES_PER_DIRECTORY;

/**
 * The worst gap between two timer callbacks: the same quantity the gateway's
 * `[event-loop] blocked for Nms` line reports, since a timer cannot be
 * dispatched at all while the loop is held.
 */
function startLagProbe(intervalMs = 25): { stop: () => { worstMs: number; ticks: number } } {
  let worstMs = 0;
  let ticks = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - intervalMs;
    if (lag > worstMs) {
      worstMs = lag;
    }
    ticks += 1;
    last = now;
  }, intervalMs);
  return {
    stop() {
      clearInterval(handle);
      return { worstMs, ticks };
    },
  };
}

function spin(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // deliberately spinning
  }
}

function buildTree(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-crawl-loop-"));
  for (let dir = 0; dir < DIRECTORIES; dir += 1) {
    const abs = path.join(root, `dir-${dir}`);
    fs.mkdirSync(abs, { recursive: true });
    for (let file = 0; file < FILES_PER_DIRECTORY; file += 1) {
      fs.writeFileSync(path.join(abs, `file-${file}.md`), "x".repeat(2048));
    }
  }
  return root;
}

describe("the workspace file crawl and the event loop", () => {
  it("yields often enough that a few hundred files cost the loop nothing", async () => {
    const root = buildTree();
    workspace = { id: "ws-loop", localPath: root, name: "Loop", slug: "loop", description: "d" };
    try {
      // Warm the page cache: the guard is about the loop, not about cold I/O,
      // and a cold first pass would measure the volume rather than the crawl.
      await buildWorkspaceFileSearchScope("ws-loop");

      const probe = startLagProbe();
      let scope: Awaited<ReturnType<typeof buildWorkspaceFileSearchScope>>;
      let wallMs = 0;
      try {
        const startedAt = Date.now();
        scope = await buildWorkspaceFileSearchScope("ws-loop");
        wallMs = Date.now() - startedAt;
      } finally {
        const { worstMs, ticks } = probe.stop();
        fs.writeSync(
          1,
          `[crawl] ${FILE_COUNT} files quiet: wall=${wallMs}ms worstLoopLag=${worstMs}ms ticks=${ticks}\n`,
        );
        // The probe has to have run, or "no block" is what a dead instrument
        // reports. A crawl this size takes many multiples of the probe's
        // interval, so a handful of ticks is the floor, not the expectation.
        expect(ticks, `probe ticks during a ${FILE_COUNT}-file crawl (wall ${wallMs}ms)`).toBeGreaterThan(3);
        // A synchronous crawl of this tree blocks for as long as it runs. The
        // ceiling is generous on purpose -- this is a guard against a whole
        // walk landing in one macrotask, not a stopwatch on a shared box.
        expect(worstMs, `worst loop block during a ${FILE_COUNT}-file crawl`).toBeLessThan(150);
      }
      expect(scope.fileCount).toBe(FILE_COUNT);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("reports wall time, so a blocker it did not cause inflates its own number", async () => {
    const root = buildTree();
    workspace = { id: "ws-loop", localPath: root, name: "Loop", slug: "loop", description: "d" };
    try {
      await buildWorkspaceFileSearchScope("ws-loop");

      const quietStart = Date.now();
      await buildWorkspaceFileSearchScope("ws-loop");
      const quietMs = Date.now() - quietStart;

      // Somebody else holds the loop in 500 ms bites while the crawl runs: what
      // a congested gateway looks like to anything that awaits.
      let spins = 0;
      const spinner = setInterval(() => {
        if (spins >= 6) {
          return;
        }
        spins += 1;
        spin(500);
      }, 10);
      const busyStart = Date.now();
      try {
        await buildWorkspaceFileSearchScope("ws-loop");
      } finally {
        clearInterval(spinner);
      }
      const busyMs = Date.now() - busyStart;

      fs.writeSync(1, `[crawl] ${FILE_COUNT} files: quiet=${quietMs}ms besideABlocker=${busyMs}ms spins=${spins}\n`);

      // The point of the case, stated as an assertion: the SAME crawl over the
      // SAME tree reports many times its own cost when something else is
      // holding the loop. `crawl 12842ms` in a tenant log is a reading of the
      // gateway's congestion, not of the crawl.
      expect(spins, "the blocker ran").toBeGreaterThan(2);
      expect(busyMs, `the crawl's reported wall time beside a blocker (quiet ${quietMs}ms)`).toBeGreaterThan(
        quietMs + 1_000,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

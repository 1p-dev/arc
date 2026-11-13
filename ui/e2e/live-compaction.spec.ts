/**
 * The chat during a compaction (the live compaction card, ui/src/hooks/useLiveCompaction.ts).
 *
 * What failed (2026-11-13, found by reading, not by a check: no live check of any roll ever looked at the thread): a run
 * that only compacts writes its `requested` and `running` entries after its twenty-second call, and the chat's
 * compaction card is drawn from those entries, so for the whole call the chat showed the generic working state (the cube
 * swarm, an empty reply, the typed `/compact` row hidden) and the card appeared only when it was already finished.
 *
 * This records the thread, frame by frame, through a compaction, and holds it to what the person must see:
 * - the card within about a second of a typed `/compact`, as one node from its running stage to the result;
 * - its stages in order: requested (only for a typed command), then running, then the result pill;
 * - no cube swarm and no "Working on it" line while it compacts, and never two cards;
 * - the card's place when a turn compacts at its seam: after the reply so far, before what follows.
 *
 * It runs the real chat page's own pieces (AgentRuntimeProvider, Thread and the composer) over a stand-in for the runtime
 * that emits the real events in their real order and shapes (ui/dev-cards/gallery-live-compaction-runtime.ts), so it needs
 * no gateway. From ui/, with the dev server up on a free port:
 *
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3431 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=chromium live-compaction.spec.ts
 *
 * With LIVE_COMPACTION_SHOTS set to a folder, each stage is shot there and the recorded frames are written as JSON.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const SHOTS = process.env.LIVE_COMPACTION_SHOTS ? path.resolve(process.env.LIVE_COMPACTION_SHOTS) : null;

/** What one frame of the thread showed, on the page's clock. */
type Frame = {
  t: number;
  cards: number;
  node: number | null;
  episode: string | null;
  stage: string | null;
  pill: boolean;
  strands: number;
  progressLine: boolean;
  /** Where the card stands against the reply's words: after what came before the seam, before what comes after it. */
  afterFirst: boolean | null;
  beforeSecond: boolean | null;
  firstShown: boolean;
  secondShown: boolean;
  /** The composer's disabled "Compacting" Stop is up. */
  stopDisabled: boolean;
};

type RuntimeLog = Array<{ at: number; what: string }>;

const FIRST_WORDS = "Checking the studio timetable";
const SECOND_WORDS = "taster is held for two people";
/** The poll of the orchestration feed (2.5 s) and the hold (0.4 s): the latest a card can follow a start. */
const LATEST_AFTER_START_MS = 3_200;

async function open(page: Page, query: Record<string, string> = {}) {
  await page.goto(`/dev-cards/gallery-live-compaction.html?${new URLSearchParams(query)}`);
  await expect(page.getByText("Wednesday has a taster at 18:00")).toBeVisible({ timeout: 30_000 });
  // The chat's sync, the orchestration feed and the first frame settle.
  await page.waitForTimeout(800);
}

/** Starts reading the thread on every frame; `frames` reads them back. */
async function record(page: Page) {
  await page.evaluate(
    ({ first, second }) => {
      const frames: unknown[] = [];
      const w = window as unknown as { __frames: unknown[]; __recording: boolean; __nodes: WeakMap<Element, number> };
      w.__frames = frames;
      w.__recording = true;
      w.__nodes = new WeakMap();
      let nextNode = 1;
      // The smallest element that holds the words, whether the reply draws them in one node or in many.
      const leaf = (needle: string) => {
        const holders = Array.from(document.querySelectorAll("p, div, span, li")).filter((element) => element.textContent?.includes(needle));
        return holders.find((element) => !Array.from(element.children).some((child) => child.textContent?.includes(needle))) ?? null;
      };
      const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      const tick = () => {
        if (!w.__recording) {
          window.clearInterval(timer);
          return;
        }
        const cards = document.querySelectorAll("[data-compaction-episode]");
        const card = cards[0] ?? null;
        let node: number | null = null;
        if (card) {
          if (!w.__nodes.has(card)) w.__nodes.set(card, nextNode++);
          node = w.__nodes.get(card) ?? null;
        }
        const firstEl = leaf(first);
        const secondEl = leaf(second);
        frames.push({
          t: Math.round(performance.now()),
          cards: cards.length,
          node,
          episode: card?.getAttribute("data-compaction-episode") ?? null,
          stage: card?.querySelector("[data-compaction-row]")?.getAttribute("data-stage") ?? null,
          pill: Boolean(card?.querySelector(".compaction-bar")),
          // The swarm plays while the band says so (its strand count is 1 at rest).
          strands: document.querySelector("[data-thread-ribbon-band]")?.getAttribute("data-playing") === "true" ? 1 : 0,
          progressLine: Boolean(document.querySelector('[data-testid="progress-line"]')),
          afterFirst: card && firstEl ? follows(firstEl, card) : null,
          beforeSecond: card && secondEl ? follows(card, secondEl) : null,
          firstShown: Boolean(firstEl),
          secondShown: Boolean(secondEl),
          stopDisabled: Boolean(document.querySelector('[data-stop-disabled="compacting"]')),
        } satisfies Frame);
      };
      // Every 40 ms: finer than the card's own 200 ms fades, and light enough not to slow the page it watches.
      const timer = window.setInterval(tick, 40);
    },
    { first: FIRST_WORDS, second: SECOND_WORDS },
  );
}

const frames = (page: Page) => page.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames);
const stop = (page: Page) => page.evaluate(() => void ((window as unknown as { __recording: boolean }).__recording = false));
const runtimeLog = (page: Page): Promise<RuntimeLog> =>
  page.evaluate(() => (window as unknown as { __liveCompaction: { log: RuntimeLog } }).__liveCompaction.log.slice());
const at = (log: RuntimeLog, what: string) => log.find((entry) => entry.what.startsWith(what))?.at ?? Number.NaN;

/** The distinct states the card was in, in order, as one word each: `requested`, `running`, `result`. */
function states(all: Frame[]): string[] {
  const out: string[] = [];
  for (const frame of all) {
    if (frame.cards === 0) continue;
    const state = frame.pill ? "result" : (frame.stage ?? "?");
    if (out[out.length - 1] !== state) out.push(state);
  }
  return out;
}

const firstCardAt = (all: Frame[]) => all.find((frame) => frame.cards > 0)?.t ?? Number.NaN;

async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

function save(name: string, all: Frame[], log: RuntimeLog) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(path.join(SHOTS, `${name}.json`), JSON.stringify({ states: states(all), log, frames: all }));
}

/** Types `/compact` into the composer and sends it. */
async function typeCompact(page: Page) {
  await page.getByRole("textbox").last().click();
  await page.keyboard.type("/compact");
  await page.keyboard.press("Enter");
  // A command catalogue can take the first Enter to complete the command: the send is the one that follows.
  await page.waitForTimeout(250);
  if (Number.isNaN(at(await runtimeLog(page), "chat.send"))) await page.keyboard.press("Enter");
}

const waitForStage = (page: Page, stage: string, timeout: number) =>
  page.waitForSelector(`[data-compaction-episode] [data-compaction-row][data-stage="${stage}"]`, { timeout });

/**
 * One node from the time the card is named for the runtime's episode to the result and after: the light does not restart,
 * and the row fades under the pill. Before that the card has no episode to be named for (a typed command's, until the
 * runtime's start is heard, up to one poll of the orchestration feed on), and naming it is the one time its key changes.
 */
function expectOneNodeOnceNamed(all: Frame[]) {
  const drawn = all.filter((frame) => frame.cards > 0);
  const named = drawn.filter((frame) => frame.episode !== "live-compaction");
  expect(named.length, "the card is named for the runtime's episode").toBeGreaterThan(0);
  expect(new Set(named.map((frame) => frame.node)).size, "one node from its naming to the result").toBe(1);
  expect(new Set(drawn.map((frame) => frame.node)).size, "at most the one remount, at its naming").toBeLessThanOrEqual(2);
}

/** What must hold of every compaction, whoever began it: one card, no gap, no working state. */
function expectCalmThread(all: Frame[], over: { from: number; to: number }) {
  const during = all.filter((frame) => frame.t >= over.from && frame.t <= over.to);
  expect(during.every((frame) => frame.cards <= 1), "never two cards").toBe(true);
  const first = during.findIndex((frame) => frame.cards > 0);
  expect(first, "a card is drawn").toBeGreaterThanOrEqual(0);
  const lastCard = during.map((frame) => frame.cards).lastIndexOf(1);
  expect(
    during.slice(first, lastCard + 1).filter((frame) => frame.cards === 0),
    "no frame without the card from its first to its last",
  ).toHaveLength(0);
}

test.describe("the chat during a compaction", () => {
  test.setTimeout(90_000);

  test("a typed /compact: the card within a second, requested then running then the result, with no working state", async ({ page }) => {
    await open(page);
    await record(page);
    await shoot(page, "typed-0-before");

    await typeCompact(page);

    await waitForStage(page, "requested", 5_000);
    await shoot(page, "typed-1-requested");
    await waitForStage(page, "running", 12_000);
    await shoot(page, "typed-2-running");
    await page.waitForSelector("[data-compaction-episode] .compaction-bar", { timeout: 25_000 });
    await page.waitForTimeout(700);
    await shoot(page, "typed-3-result");
    // The end event and the chat's final have come; nothing is left running.
    await page.waitForTimeout(3_000);
    await stop(page);

    const all = await frames(page);
    const log = await runtimeLog(page);
    save("typed", all, log);

    // The card within about a second of the send, and in its first stage before the runtime has said anything.
    const sentAt = at(log, "chat.send");
    expect(firstCardAt(all) - sentAt, "the card follows the send within about a second").toBeLessThan(1_000);
    expect(firstCardAt(all)).toBeLessThan(at(log, "latch"));
    expect(states(all)).toEqual(["requested", "running", "result"]);
    expectCalmThread(all, { from: sentAt, to: Number.POSITIVE_INFINITY });
    // No cube swarm and no progress line at any frame of it, from the send to the result and after.
    const run = all.filter((frame) => frame.t >= sentAt);
    expect(run.filter((frame) => frame.strands > 0), "no cube swarm").toHaveLength(0);
    expect(run.filter((frame) => frame.progressLine), "no progress line").toHaveLength(0);
    expectOneNodeOnceNamed(all);
    // Named for the runtime's episode, and for it alone, once it has landed.
    expect(new Set(all.filter((frame) => frame.pill).map((frame) => frame.episode))).toEqual(new Set(["cmp-live-1"]));
  });

  // The compacting frame at a start reaches the tab by push, before the announced start that is polled (up to 2.5 s later),
  // so what the frame carries decides whether the card is named from its first frame or named later, which remounts it:
  // `id` (the runtime lane is putting the episode on it) draws one node from the first frame, `bare` (the frame names no
  // episode, as it does until then) names the card at the polled start and remounts it once.
  for (const frameKind of ["id", "bare"] as const) {
    test(`a press of Compact now, its frame ${frameKind === "id" ? "naming the episode" : "naming none"}: the card, then the result, with no working state`, async ({
      page,
    }) => {
      await open(page, { frame: frameKind });
      await record(page);
      await shoot(page, `press-${frameKind}-0-before`);

      await page.evaluate(() => (window as unknown as { __liveCompaction: { press(): Promise<void> } }).__liveCompaction.press());
      await waitForStage(page, "running", 8_000);
      await shoot(page, `press-${frameKind}-1-running`);
      await page.waitForSelector("[data-compaction-episode] .compaction-bar", { timeout: 25_000 });
      await page.waitForTimeout(700);
      await shoot(page, `press-${frameKind}-2-result`);
      await page.waitForTimeout(3_000);
      await stop(page);

      const all = await frames(page);
      const log = await runtimeLog(page);
      save(frameKind === "id" ? "press" : `press-${frameKind}`, all, log);

      // No seed here (the press is the modal's call, not the composer's), so the card follows the compacting frame, which is
      // a push, and the announced start behind it: the card waits out its hold.
      const pressedAt = at(log, "chat.compact");
      expect(firstCardAt(all) - pressedAt, "the card follows the runtime's start by one poll and the hold").toBeLessThan(LATEST_AFTER_START_MS);
      expect(states(all)).toEqual(["running", "result"]);
      expectCalmThread(all, { from: pressedAt, to: Number.POSITIVE_INFINITY });
      const run = all.filter((frame) => frame.t >= pressedAt);
      expect(run.filter((frame) => frame.strands > 0), "no cube swarm").toHaveLength(0);
      expect(run.filter((frame) => frame.progressLine), "no progress line").toHaveLength(0);
      const drawn = all.filter((frame) => frame.cards > 0);
      if (frameKind === "id") {
        // Named from its first frame: no remount at all, and the episode's id on it from the start.
        expect(new Set(drawn.map((frame) => frame.node)).size, "one node from its first frame to the result").toBe(1);
        expect(new Set(drawn.map((frame) => frame.episode))).toEqual(new Set(["cmp-live-1"]));
      } else {
        // The one remount, where the polled start names the card.
        expectOneNodeOnceNamed(all);
      }
    });
  }

  test("a press that joins a running turn: the swarm plays for the turn and not for the compaction, and the card stands between the reply's parts", async ({
    page,
  }) => {
    await open(page);
    await record(page);
    await page.evaluate(() => (window as unknown as { __liveCompaction: { joinedTurn(): void } }).__liveCompaction.joinedTurn());
    // The turn is streaming its first words when the press arrives: the runtime answers `joined_turn`.
    await page.getByText(FIRST_WORDS).waitFor({ timeout: 10_000 });
    await page.evaluate(() => (window as unknown as { __liveCompaction: { press(): Promise<void> } }).__liveCompaction.press());
    await shoot(page, "turn-0-streaming");

    await waitForStage(page, "running", 15_000);
    await shoot(page, "turn-1-compacting");
    await page.waitForSelector("[data-compaction-episode] .compaction-bar", { timeout: 25_000 });
    await page.getByText(SECOND_WORDS).waitFor({ timeout: 15_000 });
    await shoot(page, "turn-2-resumed");
    await page.waitForTimeout(3_500);
    await shoot(page, "turn-3-done");
    await stop(page);

    const all = await frames(page);
    const log = await runtimeLog(page);
    save("turn", all, log);

    const seam = at(log, "seam");
    const landed = at(log, "durable entries land");
    expect(states(all)).toEqual(["running", "result"]);
    expectCalmThread(all, { from: seam, to: Number.POSITIVE_INFINITY });
    // The swarm plays while the turn works, and stands down for the compaction (the announced start moves the flag at
    // once: before it, the frame that carries the session key does).
    expect(
      all.filter((frame) => frame.t < seam && frame.strands > 0).length,
      "the swarm plays for the turn before it compacts",
    ).toBeGreaterThan(0);
    const compacting = between(all, seam + 400, landed - 100);
    expect(compacting.length).toBeGreaterThan(0);
    expect(compacting.filter((frame) => frame.strands > 0), "no cube swarm while it compacts").toHaveLength(0);
    expect(compacting.filter((frame) => frame.progressLine), "no progress line while it compacts").toHaveLength(0);
    // The card's place: after the reply so far, and before what follows the compaction. The call's end is a push and
    // the entries are read a moment after it (a reconcile 300 ms on), and until they are the live card stands at the
    // tail, which is below a reply that has already resumed: that moment is allowed, a second of it, and no more.
    const placed = all.filter((frame) => frame.cards > 0 && frame.firstShown);
    expect(placed.filter((frame) => frame.afterFirst === false), "the card never stands above the reply so far").toHaveLength(0);
    const resumed = all.filter((frame) => frame.cards > 0 && frame.secondShown);
    expect(resumed.length, "the reply goes on after the card").toBeGreaterThan(0);
    const misplaced = resumed.filter((frame) => frame.beforeSecond === false);
    const worstMs = misplaced.length ? misplaced[misplaced.length - 1].t - misplaced[0].t : 0;
    expect(worstMs, "the card stands below the resumed reply for no more than a second").toBeLessThan(1_000);
    expect(
      resumed.filter((frame) => frame.t > landed + 1_000 && frame.beforeSecond === false),
      "from a second on, the card stands before what follows it",
    ).toHaveLength(0);
  });

  test("a compaction announced under one id and written under another is still one card, and ends in its entries'", async ({ page }) => {
    // The runtime announces a seam or compact-only episode as the run's `:cache-call` and writes its entries under the
    // diagnostic's own id, until it gives the two one id. The UI must not draw the announcement beside the entries.
    await open(page, { idsDiffer: "1" });
    await record(page);
    await typeCompact(page);

    await waitForStage(page, "running", 12_000);
    await page.waitForSelector("[data-compaction-episode] .compaction-bar", { timeout: 25_000 });
    await page.waitForTimeout(700);
    await shoot(page, "ids-differ-result");
    await page.waitForTimeout(3_000);
    await stop(page);

    const all = await frames(page);
    const log = await runtimeLog(page);
    save("ids-differ", all, log);

    const sentAt = at(log, "chat.send");
    expect(states(all)).toEqual(["requested", "running", "result"]);
    // Never two cards, and no frame without one between the first and the last: the announcement's card gives way to the
    // entries' in the very frame they land.
    expectCalmThread(all, { from: sentAt, to: Number.POSITIVE_INFINITY });
    const run = all.filter((frame) => frame.t >= sentAt);
    expect(run.filter((frame) => frame.strands > 0), "no cube swarm").toHaveLength(0);
    expect(run.filter((frame) => frame.progressLine), "no progress line").toHaveLength(0);
    // The result is the entries' own, under their id; the card is a new node once, where the two ids meet.
    expect(new Set(all.filter((frame) => frame.pill).map((frame) => frame.episode))).toEqual(new Set(["run-1:local-1"]));
    expect(new Set(all.filter((frame) => frame.cards > 0).map((frame) => frame.node)).size).toBeLessThanOrEqual(3);
    // Stop is back once it is over.
    expect(all[all.length - 1].stopDisabled, "no disabled Compacting Stop once it is over").toBe(false);
  });

  for (const mid of ["named", "unnamed", "open"] as const) {
    test(`a page opened in the middle of a compaction no run is in (${mid}): one card from its first frame to the result, and Stop is let go`, async ({
      page,
    }) => {
      // Compact now, idle and end-of-turn compactions run with the chat inactive, so no run ever ends in the tab that
      // loads during one. `named`: the chat's activity says which episode (the runtime today). `unnamed`: it does
      // not (a runtime before 9e3c3dfc61). `open`: it does not, and the entries requested and running are already in the history.
      await open(page, { mid, callMs: "9000" });
      await record(page);
      await page.waitForSelector("[data-compaction-episode]", { timeout: 5_000 });
      await shoot(page, `mid-${mid}-1-running`);
      await page.waitForSelector("[data-compaction-episode] .compaction-bar", { timeout: 25_000 });
      await page.waitForTimeout(700);
      await shoot(page, `mid-${mid}-2-result`);
      await page.waitForTimeout(3_000);
      await stop(page);

      const all = await frames(page);
      const log = await runtimeLog(page);
      save(`mid-${mid}`, all, log);

      const drawn = all.filter((frame) => frame.cards > 0);
      expect(states(all)).toEqual(["running", "result"]);
      expectCalmThread(all, { from: 0, to: Number.POSITIVE_INFINITY });
      expect(all.filter((frame) => frame.strands > 0), "no cube swarm").toHaveLength(0);
      expect(all.filter((frame) => frame.progressLine), "no progress line").toHaveLength(0);
      // The Stop is the disabled "Compacting" one while it compacts, and gone when it is over. It goes when the end is
      // heard, a moment before the entries are read and the card is the result, so it is held to the call's end only.
      const landed = at(log, "durable entries land");
      const compacting = drawn.filter((frame) => !frame.pill && frame.t < landed);
      expect(compacting.length).toBeGreaterThan(0);
      expect(compacting.every((frame) => frame.stopDisabled), "Stop reads Compacting while it compacts").toBe(true);
      expect(all[all.length - 1].stopDisabled, "no disabled Compacting Stop once it is over").toBe(false);
      if (mid === "named" || mid === "open") {
        // The card is the entries' own from its first frame (named by the activity, or drawn from the entries already
        // written), so the one node stands from there to the result.
        expect(new Set(drawn.map((frame) => frame.node)).size, "one node from its first frame to the result").toBe(1);
        expect(new Set(drawn.map((frame) => frame.episode))).toEqual(new Set(["cmp-live-1"]));
      }
    });
  }

  test("a page opened during a compaction that ends with nothing written and no end event lets go of the card and Stop on the chat's own word", async ({
    page,
  }) => {
    // The end is lost and no entry is written, so only the chat's activity says it is over: two quiet readings of it, ten
    // seconds apart, end the record. Before, the flag the activity set had no way to clear and Stop stayed disabled.
    await open(page, { mid: "named", lose: "1", callMs: "4000" });
    await record(page);
    await page.waitForSelector("[data-compaction-episode]", { timeout: 5_000 });
    await page.waitForSelector('[data-stop-disabled="compacting"]', { timeout: 5_000 });
    await shoot(page, "lost-1-compacting");
    await page.waitForSelector("[data-compaction-episode]", { state: "detached", timeout: 40_000 });
    await page.waitForTimeout(600);
    await shoot(page, "lost-2-let-go");
    await stop(page);

    const all = await frames(page);
    save("lost", all, await runtimeLog(page));
    const last = all[all.length - 1];
    expect(last.cards).toBe(0);
    expect(last.stopDisabled, "no disabled Compacting Stop once the chat says it is quiet").toBe(false);
    expect(all.every((frame) => frame.cards <= 1), "never two cards").toBe(true);
    expect(all.filter((frame) => frame.strands > 0), "no cube swarm").toHaveLength(0);
  });
});

/** The frames between two instants of the page's clock. */
function between(all: Frame[], from: number, to: number) {
  return all.filter((frame) => frame.t >= from && frame.t <= to);
}

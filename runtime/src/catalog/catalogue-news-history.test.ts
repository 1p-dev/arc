import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_CATALOGUE_DIR } from "../../test/helpers/models.js";
import { modelsHandlers } from "../gateway/server-methods/models.js";
import {
  buildPublishedCatalogue,
  checkNewsHistoryKept,
  NEWS_HISTORY_CAP,
  NEWS_HISTORY_KEEP,
  type NewsItem,
  readIndexSource,
  readPublishedIndex,
} from "./catalogue-format.js";
import { bundledCatalogue, readCatalogueSources, replaceCatalogue } from "./catalogue-holder.js";
import { curatedCatalogueNewsSince, NEWS_SINCE_CAP } from "./curated-models.js";

// News history: the index keeps the news items published so far (newest
// first, capped), so an instance that jumps several revisions in one update
// still shows every item it skipped, not only the current revision's. A
// runtime older than the field sets it aside instead of refusing the index.

const item = (revision: number, text = `## News of revision ${revision}\n\nA fixture item.`): NewsItem => ({
  revision,
  text,
});
const index = { schemaVersion: 1, revision: 20, news: null, providers: ["player-one-fixture-api"] };
const errorsOf = (raw: unknown) => {
  const read = readIndexSource(raw);
  return read.ok ? [] : read.errors;
};

describe("the index's newsHistory", () => {
  it("is optional, and accepts items newest first at or below the index's revision", () => {
    expect(readIndexSource(index)).toMatchObject({ ok: true });
    expect(readIndexSource({ ...index, newsHistory: [item(19), item(12), item(3)] })).toMatchObject({ ok: true });
    expect(readIndexSource({ ...index, newsHistory: [] })).toMatchObject({ ok: true });
  });

  it(`keeps at most ${NEWS_HISTORY_KEEP} items in the source`, () => {
    const at40 = { ...index, revision: 40 };
    const full = Array.from({ length: NEWS_HISTORY_KEEP }, (_, i) => item(40 - i));
    expect(errorsOf({ ...at40, news: full[0].text, newsHistory: full })).toEqual([]);
    expect(errorsOf({ ...at40, newsHistory: [...full.slice(1), item(1)] })).toEqual([]);
    expect(errorsOf({ ...at40, newsHistory: [...full, item(5)] })).toContain(
      `index: newsHistory keeps at most ${NEWS_HISTORY_KEEP} items, not ${NEWS_HISTORY_KEEP + 1}; trim the oldest (docs/technical/subsystems/models.md)`,
    );
  });

  it(`still reads a published index holding up to ${NEWS_HISTORY_CAP} items, as one published before the keep rule did`, () => {
    expect(NEWS_HISTORY_KEEP).toBeLessThan(NEWS_HISTORY_CAP);
    const sources = readCatalogueSources(FIXTURE_CATALOGUE_DIR);
    const published = JSON.parse(
      buildPublishedCatalogue({ ...sources.index, revision: 40 }, sources.files).indexBytes,
    ) as Record<string, unknown>;
    const full = Array.from({ length: NEWS_HISTORY_CAP }, (_, i) => item(39 - i));
    expect(readPublishedIndex({ ...published, newsHistory: full })).toMatchObject({ ok: true });
    const over = readPublishedIndex({ ...published, newsHistory: [...full, item(5)] });
    expect(over.ok ? [] : over.errors).toContain(
      `index: newsHistory holds at most ${NEWS_HISTORY_CAP} items, not ${NEWS_HISTORY_CAP + 1}`,
    );
  });

  it("refuses items out of order, a revision twice, or one above the index's revision", () => {
    expect(errorsOf({ ...index, newsHistory: [item(3), item(12)] }).join("\n")).toMatch(
      /newsHistory\[1\]\.revision 12 follows 3: newsHistory is newest first, each revision once/,
    );
    expect(
      errorsOf({ ...index, newsHistory: [item(12), item(12, "## Again\n\nThe same revision.")] }).join("\n"),
    ).toMatch(/newsHistory\[1\]\.revision 12 follows 12/);
    expect(errorsOf({ ...index, newsHistory: [item(21)] })).toContain(
      "index.newsHistory[0].revision 21 is above the index's revision 20",
    );
    expect(errorsOf({ ...index, newsHistory: [item(0)] }).join("\n")).toMatch(
      /revision must be a whole number of at least 1/,
    );
  });

  it("refuses an empty text, an unknown field, and a current-revision item that is not the news", () => {
    expect(errorsOf({ ...index, newsHistory: [{ revision: 4, text: "  " }] })).toContain(
      "index.newsHistory[0].text must be a non-empty Markdown string",
    );
    expect(errorsOf({ ...index, newsHistory: [{ ...item(4), title: "x" }] })).toContain(
      'index.newsHistory[0]: unknown field "title"',
    );
    expect(errorsOf({ ...index, newsHistory: "an item" })).toContain(
      "index: newsHistory must be an array of { revision, text } items",
    );
    const current = item(20);
    expect(errorsOf({ ...index, news: "## Something else\n\nNot the item.", newsHistory: [current] })).toContain(
      "index.newsHistory[0] is this revision's item, so its text must be this revision's news",
    );
    expect(errorsOf({ ...index, news: current.text, newsHistory: [current] })).toEqual([]);
  });

  it("is published after news only when present, so an index without it publishes the bytes it always did", () => {
    const read = readCatalogueSources(FIXTURE_CATALOGUE_DIR);
    // The history's own publishing, so without the index's other optional blocks (families, ranking sources).
    const { families: _families, rankingSources: _sources, ...plain } = read.index;
    const sources = { ...read, index: plain };
    const without = buildPublishedCatalogue(sources.index, sources.files);
    expect(without.indexBytes).not.toContain("newsHistory");
    expect(Object.keys(JSON.parse(without.indexBytes))).toEqual(["schemaVersion", "revision", "news", "providers"]);

    // The fixture index is at revision 1; an item below the index's revision needs one above it.
    const withHistory = buildPublishedCatalogue(
      { ...sources.index, revision: 2, newsHistory: [item(1)] },
      sources.files,
    );
    const published = JSON.parse(withHistory.indexBytes) as Record<string, unknown>;
    expect(Object.keys(published)).toEqual(["schemaVersion", "revision", "news", "newsHistory", "providers"]);
    expect(published.newsHistory).toEqual([item(1)]);
    expect(readPublishedIndex(published)).toMatchObject({ ok: true });
  });

  it("is kept by a lenient read, which sets aside only an item's unknown field", () => {
    const published = JSON.parse(
      buildPublishedCatalogue(
        { ...readCatalogueSources(FIXTURE_CATALOGUE_DIR).index, revision: 2, newsHistory: [item(1)] },
        readCatalogueSources(FIXTURE_CATALOGUE_DIR).files,
      ).indexBytes,
    ) as { newsHistory: Array<Record<string, unknown>> };
    const newer = { ...published, newsHistory: [{ ...published.newsHistory[0], futureTitle: "x" }] };
    const read = readPublishedIndex(newer, { lenient: true });
    expect(read).toMatchObject({ ok: true, ignored: ["index.newsHistory[0]: unknown field futureTitle"] });
    expect(read.ok && read.value.newsHistory).toEqual([item(1)]);
    expect(readPublishedIndex(newer).ok).toBe(false);
  });
});

describe("the publish gate keeps every published news item", () => {
  const published = { revision: 20, news: item(20).text, newsHistory: [item(15), item(9)] };

  it("passes a publish that carries the published news and history into its history", () => {
    expect(checkNewsHistoryKept(published, { newsHistory: [item(20), item(15), item(9)] })).toEqual([]);
    expect(checkNewsHistoryKept(published, { newsHistory: [item(22), item(20), item(15), item(9)] })).toEqual([]);
  });

  it("refuses a publish that clears the published revision's news without moving it into history", () => {
    expect(checkNewsHistoryKept(published, { newsHistory: [item(15), item(9)] })).toEqual([
      "newsHistory drops the published news item of revision 20; keep it",
    ]);
    expect(checkNewsHistoryKept(published, {})).toHaveLength(3);
  });

  it("refuses a publish that changes a published item", () => {
    expect(
      checkNewsHistoryKept(published, {
        newsHistory: [item(20), item(15, "## Rewritten\n\nNot as published."), item(9)],
      }),
    ).toEqual(["newsHistory changes the published news item of revision 15; it must stay as published"]);
  });

  it(`lets a full history (${NEWS_HISTORY_KEEP} items) trim the oldest items off its end, and nothing else`, () => {
    const full = Array.from({ length: NEWS_HISTORY_KEEP }, (_, i) => item(40 - i));
    expect(checkNewsHistoryKept(published, { newsHistory: full })).toEqual([]);
    // Not full: nothing may be trimmed.
    expect(checkNewsHistoryKept(published, { newsHistory: full.slice(1) })).toHaveLength(3);
    // Full, but the dropped item is newer than one it keeps: not a trim.
    const withOld = [...full.slice(0, NEWS_HISTORY_KEEP - 1), item(3)];
    expect(checkNewsHistoryKept(published, { newsHistory: withOld })).toHaveLength(3);
  });

  it("asks nothing of a publish after one with no news and no history", () => {
    expect(checkNewsHistoryKept({ revision: 20, news: null }, {})).toEqual([]);
  });
});

describe("the news since the revision an operator last saw", () => {
  afterEach(() => {
    replaceCatalogue(bundledCatalogue());
  });

  /** The catalogue in hand at `revision`, with its news and history. */
  function inHand(revision: number, news: string | null, newsHistory?: NewsItem[]) {
    const bundled = bundledCatalogue();
    const inHandIndex = { ...bundled.index, revision, news };
    delete inHandIndex.newsHistory;
    replaceCatalogue({
      ...bundled,
      revision,
      news,
      index: newsHistory ? { ...inHandIndex, newsHistory } : inHandIndex,
    });
  }

  it("counts the current revision's news as its item when the history does not carry it", () => {
    inHand(30, item(30).text, [item(25), item(21)]);
    expect(curatedCatalogueNewsSince(20)).toEqual({ revision: 30, items: [item(30), item(25), item(21)] });
    // Carried by the history too: counted once.
    inHand(30, item(30).text, [item(30), item(25)]);
    expect(curatedCatalogueNewsSince(20).items).toEqual([item(30), item(25)]);
  });

  it("returns only what came after the revision last seen, newest first", () => {
    inHand(30, null, [item(25), item(21), item(12)]);
    expect(curatedCatalogueNewsSince(21).items).toEqual([item(25)]);
    expect(curatedCatalogueNewsSince(25).items).toEqual([]);
    expect(curatedCatalogueNewsSince(30).items).toEqual([]);
  });

  it("shows an instance that has seen nothing every item since the catalogue's start", () => {
    inHand(30, item(30).text, [item(28), item(25), item(21), item(12)]);
    expect(curatedCatalogueNewsSince(0).items).toEqual([item(30), item(28), item(25), item(21), item(12)]);
  });

  it(`caps the answer at ${NEWS_SINCE_CAP} items: a full history and the current revision's`, () => {
    expect(NEWS_SINCE_CAP).toBe(NEWS_HISTORY_CAP + 1);
    const full = Array.from({ length: NEWS_HISTORY_CAP }, (_, i) => item(40 - i));
    inHand(41, item(41).text, full);
    expect(curatedCatalogueNewsSince(0).items).toEqual([item(41), ...full]);
  });

  it("is nothing for a catalogue with no news and no history", () => {
    inHand(30, null);
    expect(curatedCatalogueNewsSince(0)).toEqual({ revision: 30, items: [] });
  });

  it("reaches the UI through models.news, after the revision it names", async () => {
    inHand(30, item(30).text, [item(25), item(21)]);
    const respond = vi.fn();
    await modelsHandlers["models.news"]({
      params: { since: 21 },
      respond: respond as never,
      context: {} as never,
      client: null,
      req: { type: "req", id: "req-1", method: "models.news" },
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      { revision: 30, news: item(30).text, items: [item(30), item(25)] },
      undefined,
    );
  });
});

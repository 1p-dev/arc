import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extendsAnotherRow, inheritedTargetsInFiles } from "../../test/helpers/catalogue-source.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import {
  CATALOGUE_ETAG_FILE,
  CATALOGUE_INDEX_FILE,
  CATALOGUE_SIGNATURE_FILE,
  catalogueCacheProviderFile,
  confirmCatalogueCache,
  readCatalogueCache,
  reportIgnoredCatalogueParts,
  verifyCatalogueIndexSignature,
  writeCatalogueCacheEtag,
} from "./catalogue-cache.js";
import { buildPublishedCatalogue, canonicalJson, type IndexSource } from "./catalogue-format.js";
import {
  bundledCatalogue,
  catalogueSourceDir,
  currentCatalogue,
  readCatalogueSources,
  replaceCatalogue,
} from "./catalogue-holder.js";
import {
  checkForCatalogueUpdate,
  isModelCatalogueRefreshEnabled,
  MODEL_CATALOGUE_REFRESH_ENV,
  MODEL_CATALOGUE_REFRESH_INTERVAL_MS,
  type ModelCatalogueChange,
  onModelCatalogueChanged,
  type RefreshDeps,
  CATALOGUE_USER_AGENT,
  startCatalogueRefresher,
} from "./catalogue-refresh.js";
import { isCuratedModel } from "./curated-models.js";

const INDEX_URL = "https://catalogue.test/models/index.json";

type Sources = { index: IndexSource; files: Map<string, unknown> };

function sourcesAt(revision: number): Sources {
  const sources = readCatalogueSources(catalogueSourceDir());
  // A catalogue at an older revision cannot carry news published at or after it:
  // the index check reads a history item at its own revision as that revision's news.
  const newsHistory = sources.index.newsHistory?.filter((item) => item.revision < revision);
  return { ...sources, index: { ...sources.index, revision, ...(newsHistory ? { newsHistory } : {}) } };
}

/** Drops one row nothing depends on from `provider` (or the first provider that has one); returns the row id. */
function dropRow(sources: Sources, only?: string): { provider: string; id: string } {
  const inheritedTargets = inheritedTargetsInFiles(sources.files);
  for (const provider of only ? [only] : sources.index.providers) {
    const file = sources.files.get(provider) as {
      models: Array<{ id: string; recommended?: boolean }>;
      superseded: Record<string, string>;
    };
    const successors = new Set(Object.values(file.superseded));
    const row = file.models.find(
      (candidate) =>
        candidate.recommended !== true &&
        !successors.has(candidate.id) &&
        !extendsAnotherRow(candidate.id, file.models) &&
        !inheritedTargets.has(`${provider}/${candidate.id}`),
    );
    if (row) {
      sources.files.set(provider, { ...file, models: file.models.filter((candidate) => candidate !== row) });
      return { provider, id: row.id };
    }
  }
  throw new Error("no droppable row");
}

/** Drops a row from the first provider after `not` that has one to drop. */
function dropRowFromAnotherProvider(sources: Sources, not: string): { provider: string; id: string } {
  for (const provider of sources.index.providers.filter((id) => id !== not)) {
    try {
      return dropRow(sources, provider);
    } catch {
      // This provider has no row nothing depends on; try the next.
    }
  }
  throw new Error("no second droppable row");
}

/** A published site, served by a fake fetch that records every request. */
class FakeSite {
  files = new Map<string, { status: number; body: string; etag?: string }>();
  requests: Array<{ url: string; ifNoneMatch?: string }> = [];
  /** The User-Agent of each request, in order, kept apart so the request log keeps its shape. */
  userAgents: Array<string | undefined> = [];
  /** Like models.1p.dev behind Cloudflare: a generic client user agent is challenged with a 403. */
  challengeGenericAgents = false;
  constructor(private readonly privateKey: KeyObject) {}

  publish(sources: Sources, etag = `"rev-${sources.index.revision}"`): ReturnType<typeof buildPublishedCatalogue> {
    const published = buildPublishedCatalogue(sources.index, sources.files);
    this.files.clear();
    this.files.set(INDEX_URL, { status: 200, body: published.indexBytes, etag });
    this.files.set(`${INDEX_URL}.sig`, {
      status: 200,
      body: `${sign(null, Buffer.from(published.indexBytes, "utf8"), this.privateKey).toString("base64")}\n`,
    });
    for (const provider of published.providers) {
      this.files.set(new URL(provider.url, INDEX_URL).toString(), { status: 200, body: provider.bytes });
    }
    return published;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const ifNoneMatch = headers.get("if-none-match") ?? undefined;
    const userAgent = headers.get("user-agent") ?? undefined;
    this.requests.push({ url, ifNoneMatch });
    this.userAgents.push(userAgent);
    if (this.challengeGenericAgents && (!userAgent || /^(node|curl|python-urllib|undici)\b/i.test(userAgent))) {
      return new Response("challenge", { status: 403 });
    }
    const file = this.files.get(url);
    if (!file) {
      return new Response("not found", { status: 404 });
    }
    if (ifNoneMatch && file.etag === ifNoneMatch) {
      return new Response(null, { status: 304, headers: { etag: file.etag } });
    }
    return new Response(file.body, { status: file.status, headers: file.etag ? { etag: file.etag } : {} });
  };

  providerUrls(): string[] {
    return this.requests.map((request) => request.url).filter((url) => url !== INDEX_URL && !url.endsWith(".sig"));
  }
}

let dir: string;
let keys: { privateKey: KeyObject; publicKey: KeyObject };
let site: FakeSite;
let events: ModelCatalogueChange[];
let unsubscribe: () => void;
const log = { info: vi.fn(), warn: vi.fn() };

function deps(): RefreshDeps {
  return { fetch: site.fetch, indexUrl: INDEX_URL, dir, publicKey: keys.publicKey, bundled: bundledCatalogue() };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalogue-refresh-"));
  keys = generateKeyPairSync("ed25519");
  site = new FakeSite(keys.privateKey);
  events = [];
  unsubscribe = onModelCatalogueChanged((change) => events.push(change));
  log.info.mockClear();
  log.warn.mockClear();
  // Boot: the cache is confirmed (here: seeded from this build), which is a load, not a change.
  confirmCatalogueCache({ dir, publicKey: keys.publicKey });
});

afterEach(() => {
  unsubscribe();
  replaceCatalogue(bundledCatalogue());
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the catalogue refresh", () => {
  it("fires nothing at startup: the confirm and a re-seed are loads, not changes", () => {
    expect(events).toEqual([]);
    confirmCatalogueCache({ dir, publicKey: keys.publicKey });
    expect(events).toEqual([]);
  });

  it("keeps the published signature and ETag of an identical index, then ends the next check on a 304, with no event", async () => {
    site.publish(sourcesAt(bundledCatalogue().revision));
    // The published catalogue is the one in hand: its ETag is kept beside the cached index.
    expect(await checkForCatalogueUpdate(deps(), log)).toEqual({
      outcome: "unchanged",
      revision: bundledCatalogue().revision,
    });
    expect(fs.readFileSync(path.join(dir, CATALOGUE_ETAG_FILE), "utf8")).toBe(`"rev-${bundledCatalogue().revision}"`);
    // ... and so is its published signature: the cache now verifies on its own
    // terms, even for a later build that no longer ships these bytes.
    const laterBuild = { ...bundledCatalogue(), indexBytes: "a later build's index" };
    expect(readCatalogueCache(dir, { bundled: laterBuild, publicKey: keys.publicKey })).toMatchObject({ ok: true });

    site.requests = [];
    expect(await checkForCatalogueUpdate(deps(), log)).toEqual({ outcome: "not-modified" });
    expect(site.requests).toEqual([{ url: INDEX_URL, ifNoneMatch: `"rev-${bundledCatalogue().revision}"` }]);
    expect(events).toEqual([]);
  });

  it("fetches the signature of a cache that kept an ETag but no signature, then ends the next check on a 304", async () => {
    // The cache a build before the signature-keeping check left: the seeded
    // index and the published ETag, with no signature beside them. Sending
    // that ETag would end every check on a 304 and never fetch one.
    const etag = `"rev-${bundledCatalogue().revision}"`;
    site.publish(sourcesAt(bundledCatalogue().revision));
    writeCatalogueCacheEtag(dir, etag);
    const signatureFile = path.join(dir, CATALOGUE_SIGNATURE_FILE);
    expect(fs.existsSync(signatureFile)).toBe(false);

    expect(await checkForCatalogueUpdate(deps(), log)).toEqual({
      outcome: "unchanged",
      revision: bundledCatalogue().revision,
    });
    expect(site.requests).toEqual([
      { url: INDEX_URL, ifNoneMatch: undefined },
      { url: `${INDEX_URL}.sig`, ifNoneMatch: undefined },
    ]);
    const signature = fs.readFileSync(signatureFile, "utf8");
    expect(verifyCatalogueIndexSignature(bundledCatalogue().indexBytes, signature, keys.publicKey)).toBe(true);
    expect(fs.readFileSync(path.join(dir, CATALOGUE_ETAG_FILE), "utf8")).toBe(etag);

    site.requests = [];
    expect(await checkForCatalogueUpdate(deps(), log)).toEqual({ outcome: "not-modified" });
    expect(site.requests).toEqual([{ url: INDEX_URL, ifNoneMatch: etag }]);
    expect(events).toEqual([]);
  });

  it("does not send the ETag beside a signature that does not verify", async () => {
    const etag = `"rev-${bundledCatalogue().revision}"`;
    site.publish(sourcesAt(bundledCatalogue().revision));
    writeCatalogueCacheEtag(dir, etag);
    fs.writeFileSync(path.join(dir, CATALOGUE_SIGNATURE_FILE), "bm90IGEgc2lnbmF0dXJl\n");

    expect(await checkForCatalogueUpdate(deps(), log)).toMatchObject({ outcome: "unchanged" });
    expect(site.requests[0]).toEqual({ url: INDEX_URL, ifNoneMatch: undefined });
    const signature = fs.readFileSync(path.join(dir, CATALOGUE_SIGNATURE_FILE), "utf8");
    expect(verifyCatalogueIndexSignature(bundledCatalogue().indexBytes, signature, keys.publicKey)).toBe(true);
  });

  it("takes a newer revision holding a field this runtime does not know, and logs what it set aside once for that revision", async () => {
    delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("player-one.model-catalogue.ignored-reported")];
    const revision = bundledCatalogue().revision + 1;
    const newer = sourcesAt(revision);
    // The first provider with chat rows: the index's first may carry only a kind block.
    const provider = newer.index.providers.find(
      (id) => ((newer.files.get(id) as { models?: unknown[] } | undefined)?.models ?? []).length > 0,
    )!;
    const file = newer.files.get(provider) as { models: Array<Record<string, unknown> & { id: string }> };
    const [first, ...rest] = file.models;
    newer.files.set(provider, { ...file, models: [{ ...first, futureField: true }, ...rest] });
    site.publish(newer);
    const setAside = () => log.info.mock.calls.filter(([message]) => String(message).includes("set aside"));

    expect(await checkForCatalogueUpdate(deps(), log)).toMatchObject({ outcome: "updated" });
    expect(currentCatalogue().revision).toBe(revision);
    expect(isCuratedModel(provider, first.id)).toBe(true);
    expect(setAside()).toEqual([
      [
        `[model-catalogue] revision ${revision}: this runtime set aside what it does not understand, and uses the rest: ${provider}/${first.id}: unknown field futureField`,
      ],
    ]);

    // Later checks of the same revision say nothing more: a 304, and the cache
    // read a restart's confirm would make in this process.
    expect(await checkForCatalogueUpdate(deps(), log)).toEqual({ outcome: "not-modified" });
    const cached = readCatalogueCache(dir, { bundled: bundledCatalogue(), publicKey: keys.publicKey });
    expect(cached.ok && reportIgnoredCatalogueParts(cached.snapshot, log)).toBe(false);
    expect(setAside()).toHaveLength(1);
  });

  // models.1p.dev challenged Node's default fetch from datacenter addresses, so
  // every cloud-hosted instance failed each refresh with a 403 (server1 since at
  // least 2026-10-15). Every request names Player One instead.
  it("names Player One and its version on every request, so a site that challenges generic agents serves it", async () => {
    site.challengeGenericAgents = true;
    const newer = sourcesAt(bundledCatalogue().revision + 1);
    dropRow(newer);
    site.publish(newer);
    expect((await checkForCatalogueUpdate(deps(), log)).outcome).toBe("updated");
    expect(CATALOGUE_USER_AGENT).toMatch(/^player-one\/\S+ \(\+https:\/\/1p\.dev\)$/);
    expect(site.userAgents.length).toBeGreaterThan(2);
    for (const userAgent of site.userAgents) {
      expect(userAgent).toBe(CATALOGUE_USER_AGENT);
    }
  });

  it("takes a revision above the one in hand and not one below", async () => {
    const revision = bundledCatalogue().revision;
    site.publish(sourcesAt(revision - 1));
    expect(await checkForCatalogueUpdate(deps(), log)).toEqual({
      outcome: "not-newer",
      published: revision - 1,
      inHand: revision,
    });
    expect(currentCatalogue()).toBe(bundledCatalogue());

    const newer = sourcesAt(revision + 1);
    dropRow(newer);
    site.publish(newer);
    const result = await checkForCatalogueUpdate(deps(), log);
    expect(result.outcome).toBe("updated");
    expect(currentCatalogue().revision).toBe(revision + 1);
  });

  it("fetches only the changed provider and fires exactly one event naming only it", async () => {
    const newer = sourcesAt(bundledCatalogue().revision + 1);
    const { provider, id } = dropRow(newer);
    const published = site.publish(newer);

    const result = await checkForCatalogueUpdate(deps(), log);

    expect(result.outcome).toBe("updated");
    const changedUrl = new URL(published.providers.find((entry) => entry.id === provider)!.url, INDEX_URL).toString();
    expect(site.providerUrls()).toEqual([changedUrl]);
    expect(events).toEqual([
      {
        revision: bundledCatalogue().revision + 1,
        previousRevision: bundledCatalogue().revision,
        providers: [provider],
      },
    ]);
    expect(isCuratedModel(provider, id)).toBe(false);
    // The cache now holds exactly what was published, and is what the next start confirms.
    expect(fs.readFileSync(path.join(dir, CATALOGUE_INDEX_FILE), "utf8")).toBe(published.indexBytes);
    replaceCatalogue(bundledCatalogue());
    expect(confirmCatalogueCache({ dir, publicKey: keys.publicKey })).toEqual({
      outcome: "cache",
      revision: bundledCatalogue().revision + 1,
    });
    expect(events).toHaveLength(1);
  });

  it("counts a provider the index dropped as changed, and removes its cache file", async () => {
    const newer = sourcesAt(bundledCatalogue().revision + 1);
    const lost = newer.index.providers.at(-1)!;
    newer.index = { ...newer.index, providers: newer.index.providers.filter((id) => id !== lost) };
    site.publish(newer);

    await checkForCatalogueUpdate(deps(), log);

    expect(events).toEqual([
      { revision: bundledCatalogue().revision + 1, previousRevision: bundledCatalogue().revision, providers: [lost] },
    ]);
    expect(site.providerUrls()).toEqual([]);
    expect(fs.existsSync(path.join(dir, catalogueCacheProviderFile(lost)))).toBe(false);
  });

  it("swaps nothing, writes nothing and keeps no ETag when one provider fails; the next check takes it all", async () => {
    const newer = sourcesAt(bundledCatalogue().revision + 1);
    const first = dropRow(newer);
    const second = dropRowFromAnotherProvider(newer, first.provider);
    const published = site.publish(newer);
    const failing = new URL(
      published.providers.find((entry) => entry.id === second.provider)!.url,
      INDEX_URL,
    ).toString();
    site.files.set(failing, { status: 500, body: "boom" });
    const indexBefore = fs.readFileSync(path.join(dir, CATALOGUE_INDEX_FILE), "utf8");

    const failed = await checkForCatalogueUpdate(deps(), log);

    expect(failed).toMatchObject({ outcome: "failed" });
    expect(failed.outcome === "failed" && failed.reason).toContain(second.provider);
    expect(currentCatalogue()).toBe(bundledCatalogue());
    expect(events).toEqual([]);
    expect(fs.readFileSync(path.join(dir, CATALOGUE_INDEX_FILE), "utf8")).toBe(indexBefore);
    expect(fs.existsSync(path.join(dir, CATALOGUE_ETAG_FILE))).toBe(false);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    site.publish(newer);
    site.requests = [];
    expect((await checkForCatalogueUpdate(deps(), log)).outcome).toBe("updated");
    expect(site.requests[0]?.ifNoneMatch).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]?.providers.toSorted()).toEqual([first.provider, second.provider].toSorted());
  });

  it("refuses a download that does not match its hash, and an index signed by another key", async () => {
    const newer = sourcesAt(bundledCatalogue().revision + 1);
    const { provider } = dropRow(newer);
    const published = site.publish(newer);
    const url = new URL(published.providers.find((entry) => entry.id === provider)!.url, INDEX_URL).toString();
    site.files.set(url, { status: 200, body: `${published.providers.find((entry) => entry.id === provider)!.bytes} ` });
    const tampered = await checkForCatalogueUpdate(deps(), log);
    expect(tampered.outcome === "refused" && tampered.reason).toContain("does not match the index's sha256");

    const other = new FakeSite(generateKeyPairSync("ed25519").privateKey);
    other.publish(newer);
    const forged = await checkForCatalogueUpdate({ ...deps(), fetch: other.fetch }, log);
    expect(forged).toEqual({ outcome: "refused", reason: "the index signature does not verify" });
    expect(currentCatalogue()).toBe(bundledCatalogue());
    expect(events).toEqual([]);
  });

  it("keeps the catalogue in hand on an index it cannot read, and logs that once", async () => {
    const published = site.publish(sourcesAt(bundledCatalogue().revision + 1));
    const indexBytes = canonicalJson({ ...published.index, schemaVersion: 2 });
    site.files.set(INDEX_URL, { status: 200, body: indexBytes, etag: '"v2"' });
    site.files.set(`${INDEX_URL}.sig`, {
      status: 200,
      body: sign(null, Buffer.from(indexBytes, "utf8"), keys.privateKey).toString("base64"),
    });
    const refresher = startCatalogueRefresher(deps(), log, { intervalMs: 60_000 });
    try {
      const first = await refresher.checkNow();
      const second = await refresher.checkNow();
      expect(first.outcome === "refused" && first.reason).toContain("schemaVersion 2");
      expect(second.outcome).toBe("refused");
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(currentCatalogue()).toBe(bundledCatalogue());
    } finally {
      refresher.stop();
    }
  });

  it("swaps a newer revision whose provider files are all unchanged without firing an event", async () => {
    const newer = sourcesAt(bundledCatalogue().revision + 1);
    newer.index = { ...newer.index, news: "Nothing moved; this revision only carries news." };
    site.publish(newer);

    const result = await checkForCatalogueUpdate(deps(), log);

    expect(result).toMatchObject({ outcome: "updated", changedProviders: false });
    expect(site.providerUrls()).toEqual([]);
    expect(events).toEqual([]);
    expect(currentCatalogue().news).toBe("Nothing moved; this revision only carries news.");
  });

  // The catalogue's signing key changed with the rename to Player One, so a
  // mirror still signed with the old key is refused. The refresher must say so
  // once and keep the catalogue in hand, check after check.
  it("logs an index signed by another key once across repeated checks, and keeps the catalogue in hand", async () => {
    const other = new FakeSite(generateKeyPairSync("ed25519").privateKey);
    other.publish(sourcesAt(bundledCatalogue().revision + 1));
    const refresher = startCatalogueRefresher({ ...deps(), fetch: other.fetch }, log, { intervalMs: 60_000 });
    try {
      for (let check = 0; check < 3; check += 1) {
        expect(await refresher.checkNow()).toEqual({
          outcome: "refused",
          reason: "the index signature does not verify",
        });
      }
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn.mock.calls[0]?.[0]).toContain("the index signature does not verify");
      expect(currentCatalogue()).toBe(bundledCatalogue());
    } finally {
      refresher.stop();
    }
  });

  it("logs a failed fetch once, and never throws", async () => {
    const refresher = startCatalogueRefresher(
      { ...deps(), fetch: () => Promise.reject(new Error("network is down")) },
      log,
      { intervalMs: 60_000 },
    );
    try {
      expect(await refresher.checkNow()).toEqual({ outcome: "failed", reason: "network is down" });
      await refresher.checkNow();
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn.mock.calls[0]?.[0]).toContain("network is down");
    } finally {
      refresher.stop();
    }
  });
});

// Its cadence is the gateway's maintenance scheduler's (#13): one job, never in
// the same tick as another maintenance job, taken off again by stop().
describe("the refresh on the maintenance scheduler", () => {
  let gateway: MaintenanceScheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    __resetMaintenanceRegistrationsForTest();
    gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
  });

  afterEach(() => {
    void gateway.stop({ timeoutMs: 0 });
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    vi.useRealTimers();
  });

  const requestUrl = (input: Parameters<typeof fetch>[0]): string =>
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

  /** Answers every index request with a 304, and records it. */
  function notModifiedSite(): { requests: string[]; fetch: typeof fetch } {
    const requests: string[] = [];
    return {
      requests,
      fetch: async (input) => {
        requests.push(requestUrl(input));
        return new Response(null, { status: 304 });
      },
    };
  }

  it("checks at the scheduler's start and then every 30 minutes, until stop takes it off", async () => {
    const quiet = notModifiedSite();
    const refresher = startCatalogueRefresher({ ...deps(), fetch: quiet.fetch }, log);
    expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      ["model-catalogue-refresh", MODEL_CATALOGUE_REFRESH_INTERVAL_MS],
    ]);

    await vi.advanceTimersByTimeAsync(100);
    expect(quiet.requests).toEqual([INDEX_URL]);
    await vi.advanceTimersByTimeAsync(MODEL_CATALOGUE_REFRESH_INTERVAL_MS - 1_000);
    expect(quiet.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(quiet.requests).toHaveLength(2);

    refresher.stop();
    expect(gateway.snapshot().jobs).toEqual([]);
    await vi.advanceTimersByTimeAsync(4 * MODEL_CATALOGUE_REFRESH_INTERVAL_MS);
    expect(quiet.requests).toHaveLength(2);
  });

  it("joins a check already running instead of starting a second, and holds the queue until it ends", async () => {
    site.publish(sourcesAt(bundledCatalogue().revision));
    await expect(checkForCatalogueUpdate(deps(), log)).resolves.toEqual({
      outcome: "unchanged",
      revision: bundledCatalogue().revision,
    });
    const requests: string[] = [];
    let answer = () => {};
    const slow: typeof fetch = async (input) => {
      requests.push(requestUrl(input));
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return new Response(null, { status: 304 });
    };
    const refresher = startCatalogueRefresher({ ...deps(), fetch: slow }, log);
    const manual = refresher.checkNow();

    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toEqual([INDEX_URL]);
    expect(gateway.snapshot().running?.name).toBe("model-catalogue-refresh");

    answer();
    await expect(manual).resolves.toEqual({ outcome: "not-modified" });
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway.snapshot().running).toBeNull();
    expect(gateway.snapshot().jobs[0]).toMatchObject({ name: "model-catalogue-refresh", runs: 1 });
    expect(requests).toHaveLength(1);
    refresher.stop();
  });

  // Background Tasks (#69): a check that fails is a failed run there, not "OK",
  // and the warning the refresher writes is not written a second time.
  it("counts a failed check as a failed run, with its reason, and warns once", async () => {
    const schedulerLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    void gateway.stop({ timeoutMs: 0 });
    __resetMaintenanceRegistrationsForTest();
    gateway = startMaintenanceScheduler({ jobs: [], acceptRegistrations: true, log: schedulerLog });
    const refresher = startCatalogueRefresher(
      { ...deps(), fetch: async () => new Response("unavailable", { status: 500 }) },
      log,
    );
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(gateway.tasks.listTasks().tasks[0]).toMatchObject({
        name: "model-catalogue-refresh",
        lastRun: { result: "failed" },
        lastFailure: { message: "The catalogue check failed: the index answered HTTP 500" },
        sinceStart: { runs: 1, failures: 1 },
      });
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(schedulerLog.error).not.toHaveBeenCalled();
    } finally {
      refresher.stop();
    }
  });
});

describe("the refresh switch", () => {
  it("is off inside a test run unless turned on, and off anywhere it is turned off", () => {
    expect(isModelCatalogueRefreshEnabled({ VITEST: "true" })).toBe(false);
    expect(isModelCatalogueRefreshEnabled({ VITEST: "true", [MODEL_CATALOGUE_REFRESH_ENV]: "on" })).toBe(true);
    expect(isModelCatalogueRefreshEnabled({})).toBe(true);
    expect(isModelCatalogueRefreshEnabled({ [MODEL_CATALOGUE_REFRESH_ENV]: "off" })).toBe(false);
    expect(isModelCatalogueRefreshEnabled({ [MODEL_CATALOGUE_REFRESH_ENV]: "0" })).toBe(false);
  });
});

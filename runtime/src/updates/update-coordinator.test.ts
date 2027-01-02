import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extendsAnotherRow, inheritedTargetsInFiles } from "../../test/helpers/catalogue-source.js";
import {
  CATALOGUE_INDEX_FILE,
  CATALOGUE_SIGNATURE_FILE,
  catalogueCacheProviderFile,
  confirmCatalogueCache,
} from "../catalog/catalogue-cache.js";
import { buildPublishedCatalogue, type IndexSource, sha256Hex } from "../catalog/catalogue-format.js";
import {
  bundledCatalogue,
  catalogueSourceDir,
  currentCatalogue,
  readCatalogueSources,
  replaceCatalogue,
} from "../catalog/catalogue-holder.js";
import {
  CATALOGUE_USER_AGENT,
  MODEL_CATALOGUE_INDEX_URL,
  MODEL_CATALOGUE_REFRESH_ENV,
  MODEL_CATALOGUE_URL_ENV,
  type ModelCatalogueChange,
} from "../catalog/catalogue-refresh.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { UPDATES_STATUS_CHANGED_EVENT } from "./events.js";
import {
  ARC_VERSION_FILE,
  LATEST_ETAG_FILE,
  UPDATES_LATEST_URL,
  UPDATES_STATE_FILE,
  UPDATES_URL_ENV,
  writeUpdatesState,
  writeVerifiedCachedLatest,
} from "./latest-feed.js";
import { diffCatalogueSnapshots } from "./models-preview.js";
import {
  createUpdatesCoordinator,
  detectUpdatesInstallKind,
  isPendingArcUpgradeCandidate,
  UPDATES_MAINTENANCE_JOB_NAME,
  type UpdatesCoordinator,
} from "./update-coordinator.js";
import { CHOICE_PROMPT_SNOOZE_MS } from "./update-policy.js";

const FEED_ORIGIN = "http://127.0.0.1:44110";
const LATEST_URL = `${FEED_ORIGIN}/latest.json`;
const MODELS_INDEX_URL = `${FEED_ORIGIN}/models/index.json`;

type Sources = { index: IndexSource; files: Map<string, unknown> };

function sourcesAt(revision: number): Sources {
  const sources = readCatalogueSources(catalogueSourceDir());
  const newsHistory = sources.index.newsHistory?.filter((item) => item.revision < revision);
  return {
    ...sources,
    index: { ...sources.index, revision, ...(newsHistory ? { newsHistory } : {}) },
  };
}

function writeSignedCatalogueCache(dir: string, sources: Sources, privateKey: KeyObject): void {
  const published = buildPublishedCatalogue(sources.index, sources.files);
  const signature = `${sign(null, Buffer.from(published.indexBytes, "utf8"), privateKey).toString("base64")}\n`;
  fs.mkdirSync(dir, { recursive: true });
  for (const provider of published.providers) {
    fs.writeFileSync(path.join(dir, catalogueCacheProviderFile(provider.id)), provider.bytes);
  }
  fs.writeFileSync(path.join(dir, CATALOGUE_INDEX_FILE), published.indexBytes);
  fs.writeFileSync(path.join(dir, CATALOGUE_SIGNATURE_FILE), signature);
}

function mutateForPreviewTest(sources: Sources): {
  provider: string;
  addedId: string;
  retiredId: string;
  successorId: string;
  successorName: string;
} {
  const inheritedTargets = inheritedTargetsInFiles(sources.files);
  for (const provider of sources.index.providers) {
    const file = sources.files.get(provider) as {
      models: Array<{
        id: string;
        name: string;
        recommended?: boolean;
        cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
        [key: string]: unknown;
      }>;
      superseded: Record<string, string>;
    };
    const successors = new Set(Object.values(file.superseded));
    const droppable = file.models.find(
      (row) =>
        row.recommended !== true &&
        row.cost !== undefined &&
        !successors.has(row.id) &&
        !extendsAnotherRow(row.id, file.models) &&
        !inheritedTargets.has(`${provider}/${row.id}`),
    );
    const successor = file.models.find(
      (row) => row.id !== droppable?.id && row.cost !== undefined && row.recommended === true,
    );
    if (droppable && successor && droppable.cost && successor.cost) {
      // Make successor strictly pricier than the retired row so `costsMore` is exercised.
      const pricierSuccessor = {
        ...successor,
        cost: {
          input: Math.max(successor.cost.input, droppable.cost.input * 2 + 1),
          output: Math.max(successor.cost.output, droppable.cost.output * 2 + 1),
          cacheRead: Math.max(successor.cost.cacheRead, droppable.cost.cacheRead * 2 + 1),
          cacheWrite: Math.max(successor.cost.cacheWrite, droppable.cost.cacheWrite * 2 + 1),
        },
      };
      const addedId = "test-preview-new-model";
      const addedRow = {
        ...droppable,
        id: addedId,
        name: "Test Preview New Model",
        recommended: undefined,
        alias: undefined,
        defaultFor: undefined,
        harnessNames: undefined,
        otherIds: undefined,
        releasedAt: "2026-12-25",
        tagline: "Added in test preview revision.",
      };
      const nextModels = file.models
        .filter((row) => row.id !== droppable.id)
        .map((row) => (row.id === successor.id ? pricierSuccessor : row));
      nextModels.push(addedRow);
      sources.files.set(provider, {
        ...file,
        models: nextModels,
        superseded: { ...file.superseded, [droppable.id]: successor.id },
      });
      sources.index = {
        ...sources.index,
        news: `Added Test Preview New Model and retired ${droppable.name}.`,
      };
      return {
        provider,
        addedId,
        retiredId: droppable.id,
        successorId: successor.id,
        successorName: successor.name,
      };
    }
  }
  throw new Error("no suitable provider found for preview mutation");
}

class FakeUpdatesSite {
  files = new Map<string, { status: number; body: string; etag?: string; location?: string }>();
  requests: Array<{ url: string; headers: Record<string, string> }> = [];
  constructor(private readonly privateKey: KeyObject) {}

  sign(bytes: string): string {
    return `${sign(null, Buffer.from(bytes, "utf8"), this.privateKey).toString("base64")}\n`;
  }

  publish(params: {
    feedRevision: number;
    publishedAt?: string;
    arcVersion: string;
    arcSummary?: string;
    modelsSources: Sources;
    modelsSummary?: string;
    etag?: string;
    overrideLatestBody?: string;
    overrideLatestSig?: string;
    overrideArcBytes?: string;
    overrideModelsIndexSha?: string;
    noticesBody?: string;
  }) {
    const publishedAt = params.publishedAt ?? "2026-12-25T10:00:00Z";
    const publishedModels = buildPublishedCatalogue(params.modelsSources.index, params.modelsSources.files);
    const arcBodyObj = {
      schemaVersion: 1,
      version: params.arcVersion,
      releasedAt: publishedAt.slice(0, 10),
      summary: params.arcSummary ?? `Arc ${params.arcVersion} is available.`,
      releaseNotesUrl: `https://github.com/1p-dev/arc/releases/tag/v${params.arcVersion}`,
      minDockerEngine: "26.0.0",
      minDockerCompose: "2.26.0",
      requiresManualUpgrade: false,
      manualReason: null,
      deploy: null,
    };
    const arcBytes = params.overrideArcBytes ?? JSON.stringify(arcBodyObj);
    const arcSha = sha256Hex(JSON.stringify(arcBodyObj));
    const arcUrl = `${FEED_ORIGIN}/arc/${params.arcVersion}.${arcSha.slice(0, 16)}.json`;
    const modelsSha = params.overrideModelsIndexSha ?? sha256Hex(publishedModels.indexBytes);
    const noticesSha = params.noticesBody ? sha256Hex(params.noticesBody) : undefined;
    const noticesUrl = noticesSha ? `${FEED_ORIGIN}/notices/${noticesSha.slice(0, 16)}.json` : undefined;

    const latestObj = {
      schemaVersion: 1,
      revision: params.feedRevision,
      publishedAt,
      arc: {
        version: params.arcVersion,
        url: arcUrl,
        sha256: arcSha,
      },
      models: {
        revision: params.modelsSources.index.revision,
        publishedAt,
        url: MODELS_INDEX_URL,
        sha256: modelsSha,
        summary: params.modelsSummary ?? "1 model added, 1 retired",
      },
      ...(noticesUrl && noticesSha ? { notices: { url: noticesUrl, sha256: noticesSha } } : {}),
    };
    const latestBytes = params.overrideLatestBody ?? JSON.stringify(latestObj);
    const latestSig = params.overrideLatestSig ?? this.sign(latestBytes);
    const etag = params.etag ?? `"feed-rev-${params.feedRevision}"`;

    this.files.clear();
    this.files.set(LATEST_URL, { status: 200, body: latestBytes, etag });
    this.files.set(`${LATEST_URL}.sig`, { status: 200, body: latestSig });
    this.files.set(arcUrl, { status: 200, body: arcBytes });
    if (noticesUrl && params.noticesBody) {
      this.files.set(noticesUrl, { status: 200, body: params.noticesBody });
    }
    this.files.set(MODELS_INDEX_URL, {
      status: 200,
      body: publishedModels.indexBytes,
      etag: `"m-${params.modelsSources.index.revision}"`,
    });
    this.files.set(`${MODELS_INDEX_URL}.sig`, { status: 200, body: this.sign(publishedModels.indexBytes) });
    for (const provider of publishedModels.providers) {
      this.files.set(new URL(provider.url, MODELS_INDEX_URL).toString(), { status: 200, body: provider.bytes });
    }
    return { latestObj, arcUrl, noticesUrl, publishedModels };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    this.requests.push({ url, headers });
    const entry = this.files.get(url);
    if (!entry) {
      return new Response("not found", { status: 404 });
    }
    if (entry.location) {
      return new Response(null, { status: entry.status, headers: { location: entry.location } });
    }
    if (headers["if-none-match"] && entry.etag === headers["if-none-match"]) {
      return new Response(null, { status: 304, headers: { etag: entry.etag } });
    }
    return new Response(entry.body, { status: entry.status, headers: entry.etag ? { etag: entry.etag } : {} });
  };
}

let tempRoot: string;
let updatesDir: string;
let catalogueDir: string;
let scheduler: MaintenanceScheduler | null = null;
let coordinator: UpdatesCoordinator | null = null;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "updates-coordinator-"));
  updatesDir = path.join(tempRoot, "updates");
  catalogueDir = path.join(tempRoot, "catalog", "models");
  replaceCatalogue(bundledCatalogue());
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
});

afterEach(async () => {
  coordinator?.stop();
  coordinator = null;
  if (scheduler) {
    await scheduler.stop();
    scheduler = null;
  }
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  replaceCatalogue(bundledCatalogue());
  vi.useRealTimers();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("UpdatesCoordinator end-to-end (real fetch, Ed25519 keys, maintenance scheduler, catalogue cache)", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");

  it("auto-updates models on a fresh unasked self-hosted install while never fetching Arc or notices, and respects × snooze and Turn both off", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 25, 14, 0, 0);
    vi.setSystemTime(startMs);

    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    const sources = sourcesAt(nextRev);
    const mutated = mutateForPreviewTest(sources);
    const noticesBody = JSON.stringify({
      schemaVersion: 1,
      notices: [
        {
          id: "2026-12-unasked-test",
          publishedAt: "2026-12-25T10:00:00Z",
          lastDay: "2027-01-10",
          audience: "all",
          title: "Unasked notice",
          line: "Must not be fetched before choice.",
          text: "Must wait for owner choice.",
          links: [],
        },
      ],
    });
    const { arcUrl, noticesUrl, publishedModels } = site.publish({
      feedRevision: 1,
      arcVersion: "9.9.1",
      modelsSources: sources,
      noticesBody,
    });
    const changedProviderUrl = new URL(
      publishedModels.providers.find((p) => p.id === mutated.provider)!.url,
      MODELS_INDEX_URL,
    ).toString();

    let cfg: PlayerOneConfig = {};
    const broadcast = vi.fn();
    const onNotices = vi.fn();
    const reloaded: ModelCatalogueChange[] = [];
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => cfg,
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      now: () => Date.now(),
      broadcast,
      onNotices,
      onCatalogueUpdated: (change) => reloaded.push(change),
      allowInVitest: true,
      initialDelayMs: 1_000,
      intervalMs: 60_000,
    });
    scheduler = startMaintenanceScheduler({ jobs: [], acceptRegistrations: true });
    coordinator.start();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(currentCatalogue().revision).toBe(nextRev);
    expect(reloaded).toHaveLength(1);
    const fetchedUrls = site.requests.map((r) => r.url);
    expect(fetchedUrls).toEqual([
      LATEST_URL,
      `${LATEST_URL}.sig`,
      MODELS_INDEX_URL,
      `${MODELS_INDEX_URL}.sig`,
      changedProviderUrl,
    ]);
    expect(fetchedUrls).not.toContain(arcUrl);
    expect(fetchedUrls).not.toContain(noticesUrl);
    expect(onNotices).not.toHaveBeenCalled();

    const status = coordinator.getStatus();
    expect(status.needsChoice).toBe(true);
    expect(status.showChoiceNotice).toBe(true);
    expect(status.policy.models).toBe("auto");
    expect(status.policy.arc).toBe("off");
    expect(status.policy.pollingEnabled).toBe(true);
    expect(status.pendingArc).toBeNull();
    expect(status.pendingModels).toBeNull();

    // Dismiss with ×: hides notice for 7 days, returns once, then hides again while needsChoice stays true.
    const dismissedAt = Date.now();
    const afterFirstX = coordinator.dismissChoicePrompt();
    expect(afterFirstX.needsChoice).toBe(true);
    expect(afterFirstX.showChoiceNotice).toBe(false);
    expect(afterFirstX.choicePromptDismissedCount).toBe(1);
    expect(broadcast).toHaveBeenCalledWith(UPDATES_STATUS_CHANGED_EVENT, expect.anything(), { dropIfSlow: true });

    vi.setSystemTime(dismissedAt + CHOICE_PROMPT_SNOOZE_MS - 1_000);
    expect(coordinator.getStatus().showChoiceNotice).toBe(false);

    vi.setSystemTime(dismissedAt + CHOICE_PROMPT_SNOOZE_MS);
    expect(coordinator.getStatus().showChoiceNotice).toBe(true);
    expect(coordinator.getStatus().needsChoice).toBe(true);

    const afterSecondX = coordinator.dismissChoicePrompt();
    expect(afterSecondX.needsChoice).toBe(true);
    expect(afterSecondX.showChoiceNotice).toBe(false);
    expect(afterSecondX.choicePromptDismissedCount).toBe(2);

    // Manual checkNow before a choice still never fetches arc-version.json or notices.json.
    site.requests = [];
    const manualPreChoice = await coordinator.checkNow({ manual: true });
    expect(manualPreChoice.pendingArc).toBeNull();
    expect(manualPreChoice.pendingModels).toBeNull();
    expect(site.requests.map((r) => r.url)).toEqual([LATEST_URL]);
    expect(site.requests.map((r) => r.url)).not.toContain(arcUrl);
    expect(site.requests.map((r) => r.url)).not.toContain(noticesUrl);
    expect(onNotices).not.toHaveBeenCalled();

    // Now owner chooses Turn both off: needsChoice clears, polling stops, zero further fetches.
    site.requests = [];
    cfg = { update: { arc: "off", models: "off", choiceSetAt: new Date(Date.now()).toISOString() } };
    const afterOff = coordinator.reloadPolicy({ triggerCheckIfEnabled: true, clearSnooze: true });
    expect(afterOff.needsChoice).toBe(false);
    expect(afterOff.policy.pollingEnabled).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(site.requests).toHaveLength(0);
  });

  it("continues updating models automatically on upgraded self-hosted installs with older, equal, or newer signed caches and no saved choice", async () => {
    const bundledRev = bundledCatalogue().revision;
    const cases: Array<{ label: string; cachedRev: number }> = [
      { label: "older", cachedRev: bundledRev - 1 },
      { label: "equal", cachedRev: bundledRev },
      { label: "newer", cachedRev: bundledRev + 1 },
    ];

    for (const testCase of cases) {
      const caseRoot = path.join(tempRoot, `upgrade-${testCase.label}`);
      const caseCatDir = path.join(caseRoot, "catalog", "models");
      const caseUpdatesDir = path.join(caseRoot, "updates");
      writeSignedCatalogueCache(caseCatDir, sourcesAt(testCase.cachedRev), privateKey);

      const site = new FakeUpdatesSite(privateKey);
      const targetRev = bundledRev + 2;
      const noticesBody = JSON.stringify({ schemaVersion: 1, notices: [] });
      const { arcUrl, noticesUrl } = site.publish({
        feedRevision: 3,
        arcVersion: "9.9.1",
        modelsSources: sourcesAt(targetRev),
        noticesBody,
      });

      replaceCatalogue(bundledCatalogue());
      confirmCatalogueCache({ dir: caseCatDir, publicKey });

      coordinator = createUpdatesCoordinator({
        fetch: site.fetch,
        env: { [UPDATES_URL_ENV]: LATEST_URL },
        loadConfig: () => ({}),
        isHosted: () => false,
        currentVersion: () => "4.1.0",
        publicKey: () => publicKey,
        updatesDir: () => caseUpdatesDir,
        catalogueDir: () => caseCatDir,
        allowInVitest: true,
      });
      coordinator.start();
      const afterCheck = await coordinator.checkNow({ manual: false });

      expect(afterCheck.needsChoice, testCase.label).toBe(true);
      expect(afterCheck.policy.models, testCase.label).toBe("auto");
      expect(afterCheck.pendingArc, testCase.label).toBeNull();
      expect(afterCheck.pendingModels, testCase.label).toBeNull();
      expect(currentCatalogue().revision, testCase.label).toBe(targetRev);
      expect(
        site.requests.map((r) => r.url),
        testCase.label,
      ).not.toContain(arcUrl);
      expect(
        site.requests.map((r) => r.url),
        testCase.label,
      ).not.toContain(noticesUrl);
      coordinator.stop();
      coordinator = null;
    }
  });

  it("keeps models updating automatically when an owner answers only the Arc versions setting", async () => {
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    const { arcUrl } = site.publish({
      feedRevision: 4,
      arcVersion: "9.9.1",
      modelsSources: sourcesAt(nextRev),
    });

    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({ update: { arc: "off" } }),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const status = await coordinator.checkNow({ manual: false });
    expect(status.needsChoice).toBe(false);
    expect(status.policy.arc).toBe("off");
    expect(status.policy.models).toBe("auto");
    expect(status.pendingArc).toBeNull();
    expect(currentCatalogue().revision).toBe(nextRev);
    expect(site.requests.map((r) => r.url)).not.toContain(arcUrl);
  });

  it("keeps hosted installs automatic without prompting", async () => {
    const bundledRev = bundledCatalogue().revision;
    writeSignedCatalogueCache(catalogueDir, sourcesAt(bundledRev - 1), privateKey);
    confirmCatalogueCache({ dir: catalogueDir, publicKey });

    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledRev + 1;
    site.publish({ feedRevision: 5, arcVersion: "9.9.1", modelsSources: sourcesAt(nextRev) });

    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({}),
      isHosted: () => true,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    coordinator.start();

    const beforeCheck = coordinator.getStatus();
    expect(beforeCheck.isHosted).toBe(true);
    expect(beforeCheck.needsChoice).toBe(false);
    expect(beforeCheck.policy.arc).toBe("platform");
    expect(beforeCheck.policy.models).toBe("auto");

    const afterCheck = await coordinator.checkNow({ manual: false });
    expect(afterCheck.lastError).toBeNull();
    expect(currentCatalogue().revision).toBe(nextRev);
  });

  it("checks latest.json under notify mode with strict privacy headers, 304 caching, zero background model downloads, then previews in memory and applies live", async () => {
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    const sources = sourcesAt(nextRev);
    const mutated = mutateForPreviewTest(sources);
    site.publish({
      feedRevision: 10,
      publishedAt: "2026-12-25T11:30:00Z",
      arcVersion: "9.9.2",
      arcSummary: "Arc 9.9.2 brings signed update checks.",
      modelsSources: sources,
      modelsSummary: "1 model added, 1 retired",
    });

    const reloaded: ModelCatalogueChange[] = [];
    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-25T11:00:00Z" },
    };
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => cfg,
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      onCatalogueUpdated: (change) => reloaded.push(change),
      getConnectedProviders: () => new Set([mutated.provider]),
      allowInVitest: true,
    });

    const first = await coordinator.checkNow({ manual: false });
    expect(first.lastError).toBeNull();
    expect(first.pendingArc).toMatchObject({
      version: "9.9.2",
      summary: "Arc 9.9.2 brings signed update checks.",
      requiresManualUpgrade: false,
    });
    expect(first.pendingModels).toMatchObject({
      revision: nextRev,
      publishedAt: "2026-12-25T11:30:00Z",
      summary: "1 model added, 1 retired",
    });

    // Zero model index or provider downloads in background under notify mode!
    expect(site.requests.some((r) => r.url.includes("/models/"))).toBe(false);
    // Strict privacy: every outbound request sent ONLY User-Agent (no query string, no install ID).
    for (const req of site.requests) {
      expect(req.url).not.toContain("?");
      expect(Object.keys(req.headers).toSorted()).toEqual(["user-agent"]);
      expect(req.headers["user-agent"]).toBe(CATALOGUE_USER_AGENT);
    }

    // Second check sends If-None-Match and finishes cleanly on 304 Not Modified.
    site.requests = [];
    const second = await coordinator.checkNow({ manual: false });
    expect(second.lastError).toBeNull();
    expect(site.requests).toHaveLength(1);
    expect(site.requests[0].url).toBe(LATEST_URL);
    expect(site.requests[0].headers["if-none-match"]).toBe('"feed-rev-10"');

    // Preview loads diff strictly in memory: writes zero files to catalogueDir and leaves currentCatalogue untouched.
    const revBeforePreview = currentCatalogue().revision;
    const previewOutcome = await coordinator.previewModels();
    expect(previewOutcome.ok).toBe(true);
    expect(fs.existsSync(catalogueDir)).toBe(false);
    expect(currentCatalogue().revision).toBe(revBeforePreview);
    if (previewOutcome.ok) {
      const { preview } = previewOutcome;
      expect(preview.upToDate).toBe(false);
      expect(preview.availableModelsDate).toBe("2026-12-25T11:30:00Z");
      expect(preview.added).toContainEqual(
        expect.objectContaining({ provider: mutated.provider, id: mutated.addedId, hasAccount: true }),
      );
      expect(preview.retired).toContainEqual(
        expect.objectContaining({
          provider: mutated.provider,
          id: mutated.retiredId,
          hasAccount: true,
          successorId: mutated.successorId,
          successorName: mutated.successorName,
          sameAccountOnly: true,
          costsMore: true,
          stopsIfUnavailableOnAccount: true,
        }),
      );
      expect(preview.news[0]?.revision).toBe(nextRev);
    }

    // Apply verifies, writes cache, swaps catalogue live, triggers reload, and clears pendingModels.
    const applyOutcome = await coordinator.applyModels();
    expect(applyOutcome.ok).toBe(true);
    if (applyOutcome.ok) {
      expect(applyOutcome.applied).toBe(true);
      expect(applyOutcome.revision).toBe(nextRev);
      expect(applyOutcome.changedProviders).toContain(mutated.provider);
      expect(applyOutcome.status.pendingModels).toBeNull();
      expect(applyOutcome.status.currentModelsDate).toBe("2026-12-25T11:30:00Z");
    }
    expect(currentCatalogue().revision).toBe(nextRev);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].revision).toBe(nextRev);
  });

  it("refuses tampered signatures, rollbacks, wrong SHA-256 hashes, unknown schemas, and cross-host redirects while preserving last good state", async () => {
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    const sources = sourcesAt(nextRev);
    site.publish({ feedRevision: 20, arcVersion: "9.9.1", modelsSources: sources });

    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-25T11:00:00Z" },
    };
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => cfg,
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });

    const baseline = await coordinator.checkNow({ manual: false });
    expect(baseline.pendingArc?.version).toBe("9.9.1");
    expect(baseline.pendingModels?.revision).toBe(nextRev);

    // 1. Tampered latest.json signature
    const badSigPublish = site.publish({
      feedRevision: 21,
      arcVersion: "9.9.9",
      modelsSources: sourcesAt(nextRev + 1),
      overrideLatestSig: "AAAA\n",
      etag: '"feed-rev-21-bad-sig"',
    });
    expect(badSigPublish).toBeDefined();
    let res = await coordinator.checkNow({ manual: true });
    expect(res.lastErrorKind).toBe("signature");
    expect(res.pendingArc?.version).toBe("9.9.1");
    expect(res.pendingModels?.revision).toBe(nextRev);

    // 2. Signed rollback to older revision 19
    site.publish({
      feedRevision: 19,
      arcVersion: "9.9.0",
      modelsSources: sourcesAt(nextRev),
      etag: '"feed-rev-19-rollback"',
    });
    res = await coordinator.checkNow({ manual: true });
    expect(res.lastErrorKind).toBe("signature");
    expect(res.pendingArc?.version).toBe("9.9.1");

    // 3. Unknown schemaVersion: 2 (properly signed!)
    const badSchemaBody = JSON.stringify({ schemaVersion: 2, revision: 22 });
    site.files.set(LATEST_URL, { status: 200, body: badSchemaBody, etag: '"feed-rev-22-schema"' });
    site.files.set(`${LATEST_URL}.sig`, { status: 200, body: site.sign(badSchemaBody) });
    res = await coordinator.checkNow({ manual: true });
    expect(res.lastErrorKind).toBe("invalid");
    expect(res.pendingArc?.version).toBe("9.9.1");

    // 4. Cross-host 302 redirect on latest.json
    site.files.set(LATEST_URL, { status: 302, body: "", location: "https://evil.example/latest.json" });
    res = await coordinator.checkNow({ manual: true });
    expect(res.lastErrorKind).toBe("invalid");
    expect(res.pendingArc?.version).toBe("9.9.1");

    // 5. Valid signed latest.json pointing to arc-version.json with mismatched SHA-256
    site.publish({
      feedRevision: 23,
      arcVersion: "9.9.3",
      modelsSources: sources,
      overrideArcBytes: JSON.stringify({
        schemaVersion: 1,
        version: "9.9.3",
        releasedAt: "2026-12-25",
        summary: "Tampered!",
      }),
      etag: '"feed-rev-23-arc-sha"',
    });
    res = await coordinator.checkNow({ manual: true });
    expect(res.lastErrorKind).toBe("signature");
    expect(res.pendingArc?.version).toBe("9.9.1");

    // 6. Valid signed latest.json whose models.sha256 disagrees with served models/index.json
    site.publish({
      feedRevision: 24,
      arcVersion: "9.9.1",
      modelsSources: sourcesAt(nextRev + 2),
      overrideModelsIndexSha: "f".repeat(64),
      etag: '"feed-rev-24-models-sha"',
    });
    await coordinator.checkNow({ manual: true });
    const badPreview = await coordinator.previewModels();
    expect(badPreview).toMatchObject({ ok: false, kind: "signature" });
    const badApply = await coordinator.applyModels();
    expect(badApply).toMatchObject({ ok: false, code: "signature" });
    expect(currentCatalogue().revision).toBe(bundledCatalogue().revision);
  });

  it("keeps hosted installations automatic for models and completely silent on self-hosted Arc updates", async () => {
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    const sources = sourcesAt(nextRev);
    mutateForPreviewTest(sources);
    const { arcUrl } = site.publish({
      feedRevision: 30,
      arcVersion: "9.9.5",
      modelsSources: sources,
    });

    const reloaded: ModelCatalogueChange[] = [];
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({}),
      isHosted: () => true,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      onCatalogueUpdated: (change) => reloaded.push(change),
      allowInVitest: true,
    });

    const status = await coordinator.checkNow({ manual: false });
    expect(status.isHosted).toBe(true);
    expect(status.needsChoice).toBe(false);
    expect(status.showChoiceNotice).toBe(false);
    expect(status.policy.arc).toBe("platform");
    expect(status.policy.models).toBe("auto");
    expect(status.pendingArc).toBeNull();
    expect(status.pendingModels).toBeNull();
    expect(currentCatalogue().revision).toBe(nextRev);
    expect(reloaded).toHaveLength(1);
    // Hosted never downloads self-hosted arc-version.json.
    expect(site.requests.some((r) => r.url === arcUrl)).toBe(false);
  });

  it("honours PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off on apply while allowing on-demand manual checkNow when choices are off", async () => {
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({ feedRevision: 40, arcVersion: "9.9.4", modelsSources: sourcesAt(nextRev) });

    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL, [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      loadConfig: () => ({ update: { arc: "off", models: "off", choiceSetAt: "2026-12-25T10:00:00Z" } }),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });

    await coordinator.checkNow({ manual: false });
    expect(site.requests).toHaveLength(0);

    const manual = await coordinator.checkNow({ manual: true });
    expect(manual.pendingArc?.version).toBe("9.9.4");
    expect(manual.pendingModels).toBeNull();
    expect(manual.policy.modelsLockedByEnv).toBe(true);

    const applyRefused = await coordinator.applyModels();
    expect(applyRefused).toMatchObject({ ok: false, code: "env_disabled" });
    const previewRefused = await coordinator.previewModels();
    expect(previewRefused).toMatchObject({ ok: false, code: "env_disabled" });
  });

  it("refuses previewModels/applyModels before choice, never fetches Arc or notices on manual checkNow before choice, and makes zero fetches under env off", async () => {
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    const { arcUrl, noticesUrl } = site.publish({
      feedRevision: 50,
      arcVersion: "9.9.6",
      modelsSources: sourcesAt(nextRev),
      noticesBody: JSON.stringify({ schemaVersion: 1, notices: [] }),
    });
    const signedBody = site.files.get(LATEST_URL)!.body;
    const signedSig = site.files.get(`${LATEST_URL}.sig`)!.body;
    writeVerifiedCachedLatest(updatesDir, { rawBytes: signedBody, signature: signedSig, etag: '"rev-50"' });
    // Also inject forged pendingArc into state.json to verify it is ignored before choice.
    fs.writeFileSync(
      path.join(updatesDir, UPDATES_STATE_FILE),
      JSON.stringify({ version: 1, pendingArc: { version: "99.0.0", releaseNotesUrl: "https://evil.example" } }),
      "utf8",
    );

    // 1. Under PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off with no choice: zero fetches, manual check included.
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL, [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      loadConfig: () => ({}),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });

    const envOffManual = await coordinator.checkNow({ manual: true });
    expect(envOffManual.needsChoice).toBe(true);
    expect(envOffManual.policy.models).toBe("off");
    expect(envOffManual.pendingArc).toBeNull();
    expect(envOffManual.pendingModels).toBeNull();
    expect(site.requests).toHaveLength(0);
    coordinator.stop();

    // 2. Without env off, before choice: manual checkNow updates models only, never fetches Arc or notices, and preview/apply still refuse.
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({}),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });

    const manualRes = await coordinator.checkNow({ manual: true });
    expect(manualRes.needsChoice).toBe(true);
    expect(manualRes.pendingArc).toBeNull();
    expect(manualRes.pendingModels).toBeNull();
    expect(currentCatalogue().revision).toBe(nextRev);
    expect(site.requests.map((r) => r.url)).not.toContain(arcUrl);
    expect(site.requests.map((r) => r.url)).not.toContain(noticesUrl);

    const previewRes = await coordinator.previewModels();
    expect(previewRes).toMatchObject({ ok: false, code: "choice_required" });

    const applyRes = await coordinator.applyModels();
    expect(applyRes).toMatchObject({ ok: false, code: "choice_required" });
  });

  it("refuses previewModels/applyModels with zero fetches when models mode is off without a post-choice manual check, and never escalates maintenance runNow to manual", async () => {
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    const { arcUrl } = site.publish({ feedRevision: 55, arcVersion: "9.9.7", modelsSources: sourcesAt(nextRev) });

    // Case 1: arc=notify, models=off -> background check fetches arc only; previewModels & applyModels refuse with 0 fetches.
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({ update: { arc: "notify", models: "off", choiceSetAt: "2026-12-25T10:00:00Z" } }),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const afterScheduled = await coordinator.checkNow({ manual: false });
    expect(afterScheduled.pendingArc?.version).toBe("9.9.7");
    expect(afterScheduled.pendingModels).toBeNull();

    site.requests = [];
    expect(await coordinator.previewModels()).toMatchObject({ ok: false, code: "models_disabled" });
    expect(await coordinator.applyModels()).toMatchObject({ ok: false, code: "models_disabled" });
    expect(site.requests).toHaveLength(0);
    coordinator.stop();

    // Case 2: arc=off, models=notify -> maintenance scheduler runNow (requested=true) must NOT escalate to manual:true and fetch arc-version.json.
    fs.rmSync(updatesDir, { recursive: true, force: true });
    site.requests = [];
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({ update: { arc: "off", models: "notify", choiceSetAt: "2026-12-25T10:00:00Z" } }),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
      initialDelayMs: 60_000,
      intervalMs: 60_000,
    });
    scheduler = startMaintenanceScheduler({ jobs: [], acceptRegistrations: true });
    coordinator.start();
    const runNowResult = scheduler.tasks.runNow(UPDATES_MAINTENANCE_JOB_NAME);
    expect(runNowResult.ok).toBe(true);
    await vi.waitFor(() => {
      expect(coordinator?.getStatus().pendingModels?.revision).toBe(nextRev);
    });
    expect(coordinator.getStatus().pendingArc).toBeNull();
    expect(site.requests.some((r) => r.url === arcUrl)).toBe(false);
  });

  it("rejects rolled-back cached latest.json on 304/preview/apply, re-verifies tampered arc-version.json, and rejects unsolicited 304 on models/index.json", async () => {
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({ feedRevision: 60, arcVersion: "9.9.8", modelsSources: sourcesAt(nextRev) });
    const olderBody = site.files.get(LATEST_URL)!.body;
    const olderSig = site.files.get(`${LATEST_URL}.sig`)!.body;

    // Seed an older genuinely-signed manifest (rev 60) on disk while state records high-water rev 65.
    writeVerifiedCachedLatest(updatesDir, { rawBytes: olderBody, signature: olderSig, etag: '"feed-rev-60"' });
    writeUpdatesState(updatesDir, {
      version: 1,
      lastCheckedAt: "2026-12-25T12:00:00Z",
      lastError: null,
      lastErrorKind: null,
      currentModelsPublishedAt: null,
      currentModelsRevision: null,
      choicePromptDismissedCount: 0,
      choicePromptHiddenUntil: null,
      manualNoticeFeedRevision: null,
      lastVerifiedFeedRevision: 65,
    });

    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({ update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-25T10:00:00Z" } }),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });

    // Cached rev 60 is below persisted floor 65: status drops it, preview & apply refuse it, checkNow does NOT send its ETag.
    expect(coordinator.getStatus().pendingModels).toBeNull();
    expect(await coordinator.previewModels()).toMatchObject({ ok: false, code: "no_pending_update" });
    expect(await coordinator.applyModels()).toMatchObject({ ok: false, code: "no_pending_update" });

    const checkRes = await coordinator.checkNow({ manual: true });
    expect(checkRes.lastErrorKind).toBe("signature");
    expect(site.requests[0]?.headers["if-none-match"]).toBeUndefined();

    // Publish valid rev 66 and check: caches both latest.json and arc-version.json.
    site.publish({ feedRevision: 66, arcVersion: "9.9.8", modelsSources: sourcesAt(nextRev) });
    const okCheck = await coordinator.checkNow({ manual: true });
    expect(okCheck.pendingArc?.version).toBe("9.9.8");

    // Tamper cached arc-version.json on disk: getStatus immediately drops pendingArc instead of serving tampered text.
    fs.writeFileSync(
      path.join(updatesDir, ARC_VERSION_FILE),
      JSON.stringify({ schemaVersion: 1, version: "9.9.8", releasedAt: "2026-12-25", summary: "Forged!" }),
      "utf8",
    );
    expect(coordinator.getStatus().pendingArc).toBeNull();

    // Unsolicited HTTP 304 on models/index.json without If-None-Match must fail applyModels cleanly without clearing pendingModels.
    const unsolicited304Fetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === MODELS_INDEX_URL) {
        return new Response(null, { status: 304 });
      }
      return await site.fetch(input, init);
    };
    coordinator.stop();
    coordinator = createUpdatesCoordinator({
      fetch: unsolicited304Fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({ update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-25T10:00:00Z" } }),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const failed304 = await coordinator.applyModels();
    expect(failed304.ok).toBe(false);
    expect(coordinator.getStatus().pendingModels?.revision).toBe(nextRev);

    // Unsolicited HTTP 304 on latest.json when latest.etag is absent must fail cleanly.
    fs.rmSync(path.join(updatesDir, LATEST_ETAG_FILE), { force: true });
    const unsolicitedLatest304Fetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === LATEST_URL) {
        return new Response(null, { status: 304 });
      }
      return await site.fetch(input, init);
    };
    coordinator.stop();
    coordinator = createUpdatesCoordinator({
      fetch: unsolicitedLatest304Fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => ({ update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-25T10:00:00Z" } }),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const badLatest304 = await coordinator.checkNow({ manual: true });
    expect(badLatest304.lastErrorKind).toBe("invalid");
  });

  it("reads latest.json without fetching models or falling back to models.1p.dev on hosted when PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off", async () => {
    const requests: string[] = [];
    const spyFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push(url);
      return new Response("upstream down", { status: 500 });
    };
    coordinator = createUpdatesCoordinator({
      fetch: spyFetch,
      env: { [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      loadConfig: () => ({}),
      isHosted: () => true,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const res = await coordinator.checkNow({ manual: true });
    expect(res.isHosted).toBe(true);
    expect(res.policy.modelsLockedByEnv).toBe(true);
    expect(res.policy.models).toBe("off");
    expect(requests).toEqual([UPDATES_LATEST_URL]);
    expect(currentCatalogue().revision).toBe(bundledCatalogue().revision);
  });

  it("detects installKind accurately and suppresses false pending Arc updates on unstamped 0.0.0 and -dev source builds", async () => {
    expect(detectUpdatesInstallKind({ isHosted: true, env: { PLAYER_ONE_DEPLOY: "compose" } })).toBe("hosted");
    expect(detectUpdatesInstallKind({ isHosted: false, env: { PLAYER_ONE_DEPLOY: "compose" } })).toBe("compose");
    expect(detectUpdatesInstallKind({ isHosted: false, env: { PLAYER_ONE_DEPLOY: "source" } })).toBe("source");
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "updates-pkg-kind-"));
    try {
      expect(detectUpdatesInstallKind({ isHosted: false, env: {}, packageRoot: nonGitDir })).toBe("package");
      fs.mkdirSync(path.join(nonGitDir, ".git"));
      expect(detectUpdatesInstallKind({ isHosted: false, env: {}, packageRoot: nonGitDir })).toBe("source");
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }

    expect(isPendingArcUpgradeCandidate("0.0.0", "4.1.1", "source")).toBe(false);
    expect(isPendingArcUpgradeCandidate("4.1.1-dev.20261225.abc1234", "4.1.1", "source")).toBe(false);
    expect(isPendingArcUpgradeCandidate("4.1.0", "4.1.1", "compose")).toBe(true);
    expect(isPendingArcUpgradeCandidate("4.1.0", "4.1.1", "hosted")).toBe(false);
  });

  it("keeps hosted installs working via PLAYER_ONE_MODEL_CATALOGUE_URL and via fallback to signed models.1p.dev when updates.1p.dev is unreachable (while self-hosted never falls back)", async () => {
    const nextRev = bundledCatalogue().revision + 1;
    const sources = sourcesAt(nextRev);
    mutateForPreviewTest(sources);
    const published = buildPublishedCatalogue(sources.index, sources.files);
    const signBytes = (bytes: string) => `${sign(null, Buffer.from(bytes, "utf8"), privateKey).toString("base64")}\n`;

    const modelFiles = new Map<string, string>();
    const setHostedModelRoute = (indexUrl: string) => {
      modelFiles.clear();
      modelFiles.set(indexUrl, published.indexBytes);
      modelFiles.set(`${indexUrl}.sig`, signBytes(published.indexBytes));
      for (const provider of published.providers) {
        modelFiles.set(new URL(provider.url, indexUrl).toString(), provider.bytes);
      }
    };

    // 1. Hosted with PLAYER_ONE_MODEL_CATALOGUE_URL set directly.
    setHostedModelRoute(MODELS_INDEX_URL);
    const directRequests: string[] = [];
    const directFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      directRequests.push(url);
      const body = modelFiles.get(url);
      return body ? new Response(body, { status: 200 }) : new Response("not found", { status: 404 });
    };
    coordinator = createUpdatesCoordinator({
      fetch: directFetch,
      env: { [MODEL_CATALOGUE_URL_ENV]: MODELS_INDEX_URL },
      loadConfig: () => ({}),
      isHosted: () => true,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const directStatus = await coordinator.checkNow({ manual: false });
    expect(directStatus.lastError).toBeNull();
    expect(currentCatalogue().revision).toBe(nextRev);
    expect(directRequests.some((u) => u === MODELS_INDEX_URL)).toBe(true);
    coordinator.stop();

    // 2. Hosted fallback to signed https://models.1p.dev/models/index.json when updates.1p.dev fails DNS/network.
    replaceCatalogue(bundledCatalogue());
    fs.rmSync(catalogueDir, { recursive: true, force: true });
    setHostedModelRoute(MODEL_CATALOGUE_INDEX_URL);
    const fallbackRequests: string[] = [];
    const fallbackFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fallbackRequests.push(url);
      if (url === UPDATES_LATEST_URL) {
        throw new Error("ENOTFOUND updates.1p.dev");
      }
      const body = modelFiles.get(url);
      return body ? new Response(body, { status: 200 }) : new Response("not found", { status: 404 });
    };
    coordinator = createUpdatesCoordinator({
      fetch: fallbackFetch,
      env: {},
      loadConfig: () => ({}),
      isHosted: () => true,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const fbStatus = await coordinator.checkNow({ manual: false });
    expect(fbStatus.lastError).toBeNull();
    expect(currentCatalogue().revision).toBe(nextRev);
    expect(fallbackRequests).toContain(UPDATES_LATEST_URL);
    expect(fallbackRequests).toContain(MODEL_CATALOGUE_INDEX_URL);
    coordinator.stop();

    // 3. Self-hosted NEVER falls back to models.1p.dev when updates.1p.dev is unreachable.
    replaceCatalogue(bundledCatalogue());
    fs.rmSync(catalogueDir, { recursive: true, force: true });
    const selfHostedRequests: string[] = [];
    const selfHostedFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      selfHostedRequests.push(url);
      throw new Error("ENOTFOUND updates.1p.dev");
    };
    coordinator = createUpdatesCoordinator({
      fetch: selfHostedFetch,
      env: {},
      loadConfig: () => ({ update: { arc: "notify", models: "auto", choiceSetAt: "2026-12-25T10:00:00Z" } }),
      isHosted: () => false,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const shStatus = await coordinator.checkNow({ manual: false });
    expect(shStatus.lastErrorKind).toBe("network");
    expect(selfHostedRequests).toEqual([UPDATES_LATEST_URL]);
  });

  it("falls back to signed models.1p.dev on hosted 5xx and .sig fetch errors", async () => {
    const nextRev = bundledCatalogue().revision + 1;
    const sources = sourcesAt(nextRev);
    mutateForPreviewTest(sources);
    const published = buildPublishedCatalogue(sources.index, sources.files);
    const signBytes = (bytes: string) => `${sign(null, Buffer.from(bytes, "utf8"), privateKey).toString("base64")}\n`;

    const modelFiles = new Map<string, string>();
    modelFiles.set(MODEL_CATALOGUE_INDEX_URL, published.indexBytes);
    modelFiles.set(`${MODEL_CATALOGUE_INDEX_URL}.sig`, signBytes(published.indexBytes));
    for (const provider of published.providers) {
      modelFiles.set(new URL(provider.url, MODEL_CATALOGUE_INDEX_URL).toString(), provider.bytes);
    }

    const hostedFallbackCases: Array<{
      label: string;
      handleUpdatesUrl: (url: string) => Response;
      expectSigRequest: boolean;
    }> = [
      {
        label: "latest.json HTTP 503",
        handleUpdatesUrl: () => new Response("service unavailable", { status: 503 }),
        expectSigRequest: false,
      },
      {
        label: "latest.json HTTP 530",
        handleUpdatesUrl: () => new Response("origin dns error", { status: 530 }),
        expectSigRequest: false,
      },
      {
        label: "latest.json 200 with .sig HTTP 404",
        handleUpdatesUrl: (url) =>
          url === UPDATES_LATEST_URL
            ? new Response("<html>proxy page</html>", { status: 200 })
            : new Response("not found", { status: 404 }),
        expectSigRequest: true,
      },
      {
        label: "latest.json 200 with .sig HTTP 502",
        handleUpdatesUrl: (url) =>
          url === UPDATES_LATEST_URL
            ? new Response("<html>proxy page</html>", { status: 200 })
            : new Response("bad gateway", { status: 502 }),
        expectSigRequest: true,
      },
      {
        label: "latest.json 200 with .sig network error",
        handleUpdatesUrl: (url) => {
          if (url === UPDATES_LATEST_URL) {
            return new Response("<html>proxy page</html>", { status: 200 });
          }
          throw new Error("ECONNRESET updates.1p.dev");
        },
        expectSigRequest: true,
      },
    ];

    for (const testCase of hostedFallbackCases) {
      replaceCatalogue(bundledCatalogue());
      fs.rmSync(catalogueDir, { recursive: true, force: true });
      fs.rmSync(updatesDir, { recursive: true, force: true });
      const requests: string[] = [];
      const fallbackFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requests.push(url);
        if (url === UPDATES_LATEST_URL || url === `${UPDATES_LATEST_URL}.sig`) {
          return testCase.handleUpdatesUrl(url);
        }
        const body = modelFiles.get(url);
        return body ? new Response(body, { status: 200 }) : new Response("not found", { status: 404 });
      };
      coordinator = createUpdatesCoordinator({
        fetch: fallbackFetch,
        env: {},
        loadConfig: () => ({}),
        isHosted: () => true,
        currentVersion: () => "4.1.0",
        publicKey: () => publicKey,
        updatesDir: () => updatesDir,
        catalogueDir: () => catalogueDir,
        allowInVitest: true,
      });
      const status = await coordinator.checkNow({ manual: false });
      expect(status.lastError, testCase.label).toBeNull();
      expect(currentCatalogue().revision, testCase.label).toBe(nextRev);
      expect(requests, testCase.label).toContain(UPDATES_LATEST_URL);
      expect(requests, testCase.label).toContain(MODEL_CATALOGUE_INDEX_URL);
      if (testCase.expectSigRequest) {
        expect(requests, testCase.label).toContain(`${UPDATES_LATEST_URL}.sig`);
      }
      coordinator.stop();
    }

    // Hosted still fails closed on a 200 .sig response with an invalid signature (never falls back).
    replaceCatalogue(bundledCatalogue());
    fs.rmSync(catalogueDir, { recursive: true, force: true });
    fs.rmSync(updatesDir, { recursive: true, force: true });
    const badSigRequests: string[] = [];
    const badSigFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      badSigRequests.push(url);
      if (url === UPDATES_LATEST_URL) {
        return new Response("{}", { status: 200 });
      }
      if (url === `${UPDATES_LATEST_URL}.sig`) {
        return new Response("not-a-valid-signature\n", { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    };
    coordinator = createUpdatesCoordinator({
      fetch: badSigFetch,
      env: {},
      loadConfig: () => ({}),
      isHosted: () => true,
      currentVersion: () => "4.1.0",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
    });
    const badSigStatus = await coordinator.checkNow({ manual: false });
    expect(badSigStatus.lastErrorKind).toBe("signature");
    expect(currentCatalogue().revision).toBe(bundledCatalogue().revision);
    expect(badSigRequests).toEqual([UPDATES_LATEST_URL, `${UPDATES_LATEST_URL}.sig`]);
    coordinator.stop();

    // Self-hosted never falls back on HTTP 503 or .sig HTTP 503.
    const selfHostedCases: Array<{
      label: string;
      handleUpdatesUrl: (url: string) => Response;
      expectedRequests: string[];
    }> = [
      {
        label: "self-hosted latest.json HTTP 503",
        handleUpdatesUrl: () => new Response("service unavailable", { status: 503 }),
        expectedRequests: [UPDATES_LATEST_URL],
      },
      {
        label: "self-hosted .sig HTTP 503",
        handleUpdatesUrl: (url) =>
          url === UPDATES_LATEST_URL
            ? new Response("{}", { status: 200 })
            : new Response("service unavailable", { status: 503 }),
        expectedRequests: [UPDATES_LATEST_URL, `${UPDATES_LATEST_URL}.sig`],
      },
    ];
    for (const testCase of selfHostedCases) {
      replaceCatalogue(bundledCatalogue());
      fs.rmSync(catalogueDir, { recursive: true, force: true });
      fs.rmSync(updatesDir, { recursive: true, force: true });
      const selfHostedRequests: string[] = [];
      const selfHostedFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        selfHostedRequests.push(url);
        if (url === UPDATES_LATEST_URL || url === `${UPDATES_LATEST_URL}.sig`) {
          return testCase.handleUpdatesUrl(url);
        }
        return new Response("unexpected", { status: 500 });
      };
      coordinator = createUpdatesCoordinator({
        fetch: selfHostedFetch,
        env: {},
        loadConfig: () => ({ update: { arc: "notify", models: "auto", choiceSetAt: "2026-12-25T10:00:00Z" } }),
        isHosted: () => false,
        currentVersion: () => "4.1.0",
        publicKey: () => publicKey,
        updatesDir: () => updatesDir,
        catalogueDir: () => catalogueDir,
        allowInVitest: true,
      });
      const shStatus = await coordinator.checkNow({ manual: false });
      expect(shStatus.lastErrorKind, testCase.label).toBe("network");
      expect(currentCatalogue().revision, testCase.label).toBe(bundledCatalogue().revision);
      expect(selfHostedRequests, testCase.label).toEqual(testCase.expectedRequests);
      coordinator.stop();
    }
  });

  it("accounts for tokenizer density in successorCostsMore (Opus 4.6 -> Opus 5.5 costs more; Haiku 4.5 -> Haiku 5.5 does not)", () => {
    const baseProvider = bundledCatalogue().providers[0];
    const baseModel = baseProvider.models[0];
    const makeSnapshot = (revision: number, models: (typeof baseModel)[], superseded: Record<string, string>) => ({
      ...bundledCatalogue(),
      revision,
      providers: [
        {
          ...baseProvider,
          id: "anthropic",
          sha256: "a".repeat(64),
          bytes: "{}",
          models,
          disabled: [],
          superseded,
          removed: [],
          removedPatterns: [],
        },
      ],
    });

    const opus46 = {
      ...baseModel,
      id: "claude-opus-4-6",
      name: "Claude Opus 4.6",
      tokenizerFamily: "anthropic-pre-4.7",
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 10 },
    };
    const opus55 = {
      ...baseModel,
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      tokenizerFamily: "anthropic-4.7+",
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
    };
    const haiku45 = {
      ...baseModel,
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      tokenizerFamily: "anthropic-pre-4.7",
      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 2 },
    };
    const haiku55 = {
      ...baseModel,
      id: "claude-haiku-5-5",
      name: "Claude Haiku 5.5",
      tokenizerFamily: "anthropic-4.7+",
      cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.2 },
    };

    const openrouterOpus46 = {
      ...opus46,
      id: "anthropic/claude-opus-4-6",
      name: "OpenRouter Opus 4.6",
      tokenizerFamily: "openrouter-anthropic-pre-4.7",
    };
    const openrouterOpus55 = {
      ...opus55,
      id: "anthropic/claude-opus-5-5",
      name: "OpenRouter Opus 5.5",
      tokenizerFamily: "openrouter-anthropic-4.7+",
    };

    const preview = diffCatalogueSnapshots({
      current: makeSnapshot(100, [opus46, haiku45, openrouterOpus46], {}),
      next: makeSnapshot(101, [opus55, haiku55, openrouterOpus55], {
        "claude-opus-4-6": "claude-opus-5-5",
        "claude-haiku-4-5": "claude-haiku-5-5",
        "anthropic/claude-opus-4-6": "anthropic/claude-opus-5-5",
      }),
      connectedProviders: new Set(["anthropic"]),
      currentModelsDate: "2026-12-20",
      availableModelsDate: "2026-12-25",
      summary: null,
    });

    expect(preview.retired).toContainEqual(
      expect.objectContaining({
        id: "claude-opus-4-6",
        successorId: "claude-opus-5-5",
        costsMore: true,
      }),
    );
    expect(preview.retired).toContainEqual(
      expect.objectContaining({
        id: "anthropic/claude-opus-4-6",
        successorId: "anthropic/claude-opus-5-5",
        costsMore: true,
      }),
    );
    expect(preview.retired).toContainEqual(
      expect.objectContaining({
        id: "claude-haiku-4-5",
        successorId: "claude-haiku-5-5",
        costsMore: false,
      }),
    );
  });
});

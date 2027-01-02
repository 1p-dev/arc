/**
 * Owner Inbox entries for pending self-hosted Arc versions and model lists:
 * exact wording and shape, deduplication across restarts, replacement and
 * clearing after apply/install or policy switches, dismissal permanence,
 * hosted silence, and no Inbox entries before the owner chooses.
 */

import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPublishedCatalogue, type IndexSource, sha256Hex } from "../catalog/catalogue-format.js";
import {
  bundledCatalogue,
  catalogueSourceDir,
  currentCatalogue,
  readCatalogueSources,
  replaceCatalogue,
} from "../catalog/catalogue-holder.js";
import { MODEL_CATALOGUE_REFRESH_ENV } from "../catalog/catalogue-refresh.js";
import { queryInboxView } from "../channels/operator/inbox-query.js";
import {
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
  markOperatorNoticesRead,
  type OperatorOutboundSender,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { addChannel } from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { __resetMaintenanceRegistrationsForTest } from "../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import {
  clearNotificationChannelsForTests,
  createContactMode,
  createPhoneNotificationChannel,
  createWebUiNotificationChannel,
  PHONE_NOTIFICATION_CHANNEL_ID,
  type PhoneNotificationPort,
  registerNotificationChannel,
  switchContactMode,
  type WebUiAlertPayload,
} from "../notifications/index.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  ARC_VERSION_ANNOUNCED_META_KEY,
  ARC_VERSION_INBOX_SOURCE_ID,
  buildArcVersionInboxEntry,
  buildModelsInboxEntry,
  cleanSummarySentence,
  createUpdateInboxEntriesSync,
  MODELS_ANNOUNCED_META_KEY,
  MODELS_INBOX_SOURCE_ID,
  syncUpdateInboxEntries,
} from "./inbox-entries.js";
import { LATEST_MANIFEST_FILE, UPDATES_URL_ENV } from "./latest-feed.js";
import {
  createUpdatesCoordinator,
  type UpdatesCoordinator,
  type UpdatesInstallKind,
  type UpdatesStatusSnapshot,
} from "./update-coordinator.js";

const FEED_ORIGIN = "http://127.0.0.1:44120";
const LATEST_URL = `${FEED_ORIGIN}/latest.json`;
const MODELS_INDEX_URL = `${FEED_ORIGIN}/models/index.json`;

type PhoneNotified = Parameters<PhoneNotificationPort["notify"]>[0];
type Sources = { index: IndexSource; files: Map<string, unknown> };

function sourcesAt(revision: number): Sources {
  const sources = readCatalogueSources(catalogueSourceDir());
  const newsHistory = sources.index.newsHistory?.filter((item) => item.revision < revision);
  return {
    ...sources,
    index: { ...sources.index, revision, ...(newsHistory ? { newsHistory } : {}) },
  };
}

class FakeUpdatesSite {
  files = new Map<string, { status: number; body: string; etag?: string }>();
  requests: Array<{ url: string }> = [];

  constructor(private readonly privateKey: KeyObject) {}

  sign(bytes: string): string {
    return `${sign(null, Buffer.from(bytes, "utf8"), this.privateKey).toString("base64")}\n`;
  }

  publish(params: {
    feedRevision: number;
    arcVersion: string;
    arcSummary?: string;
    modelsSources: Sources;
    modelsSummary?: string | null;
    publishedAt?: string;
  }): void {
    const publishedAt = params.publishedAt ?? "2026-12-28T10:00:00Z";
    const publishedModels = buildPublishedCatalogue(params.modelsSources.index, params.modelsSources.files);
    const arcBodyObj = {
      schemaVersion: 1,
      version: params.arcVersion,
      releasedAt: publishedAt.slice(0, 10),
      summary: params.arcSummary ?? "Faster startup.",
      releaseNotesUrl: `https://github.com/1p-dev/arc/releases/tag/v${params.arcVersion}`,
      minDockerEngine: "26.0.0",
      minDockerCompose: "2.26.0",
      requiresManualUpgrade: false,
      manualReason: null,
      deploy: null,
    };
    const arcBytes = JSON.stringify(arcBodyObj);
    const arcSha = sha256Hex(arcBytes);
    const arcUrl = `${FEED_ORIGIN}/arc/${params.arcVersion}.${arcSha.slice(0, 16)}.json`;
    const modelsSha = sha256Hex(publishedModels.indexBytes);
    const latestObj = {
      schemaVersion: 1,
      revision: params.feedRevision,
      publishedAt,
      arc: { version: params.arcVersion, url: arcUrl, sha256: arcSha },
      models: {
        revision: params.modelsSources.index.revision,
        publishedAt,
        url: MODELS_INDEX_URL,
        sha256: modelsSha,
        summary: params.modelsSummary === undefined ? "4 models added, 1 retired" : params.modelsSummary,
      },
    };
    const latestBytes = JSON.stringify(latestObj);
    this.files.clear();
    this.files.set(LATEST_URL, { status: 200, body: latestBytes, etag: `"feed-${params.feedRevision}"` });
    this.files.set(`${LATEST_URL}.sig`, { status: 200, body: this.sign(latestBytes) });
    this.files.set(arcUrl, { status: 200, body: arcBytes });
    this.files.set(MODELS_INDEX_URL, {
      status: 200,
      body: publishedModels.indexBytes,
      etag: `"m-${params.modelsSources.index.revision}"`,
    });
    this.files.set(`${MODELS_INDEX_URL}.sig`, { status: 200, body: this.sign(publishedModels.indexBytes) });
    for (const provider of publishedModels.providers) {
      this.files.set(new URL(provider.url, MODELS_INDEX_URL).toString(), { status: 200, body: provider.bytes });
    }
  }

  fetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    this.requests.push({ url });
    const entry = this.files.get(url);
    if (!entry) {
      return Promise.resolve(new Response("not found", { status: 404 }));
    }
    if (headers.get("if-none-match") && entry.etag === headers.get("if-none-match")) {
      return Promise.resolve(new Response(null, { status: 304, headers: { etag: entry.etag } }));
    }
    return Promise.resolve(
      new Response(entry.body, { status: entry.status, headers: entry.etag ? { etag: entry.etag } : {} }),
    );
  };
}

describe("update Inbox entries", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  let root = "";
  let updatesDir = "";
  let catalogueDir = "";
  let dbFile = "";
  let orchFile = "";
  let webUiAlerts: WebUiAlertPayload[] = [];
  let phoneNotified: PhoneNotified[] = [];
  let telegramSends: Array<Parameters<OperatorOutboundSender>[0]> = [];
  let coordinator: UpdatesCoordinator | null = null;

  function seedOwnerWithLoudChannels(): string {
    const card = ensureOperatorCard();
    addChannel({
      contactId: card.id,
      channel: "telegram",
      address: "c-1",
      verified: true,
      verifiedBy: "operator",
    });
    const allChannels = {
      channels: ["telegram", PHONE_NOTIFICATION_CHANNEL_ID, "in-app"],
      strategy: "all-at-once" as const,
    };
    const { mode } = createContactMode({
      contactId: card.id,
      name: "Loud",
      routing: { urgent: allChannels, normal: allChannels, low: allChannels },
    });
    switchContactMode({ contactId: card.id, modeId: mode.id });
    return card.id;
  }

  function makeCoordinator(params: {
    site: FakeUpdatesSite;
    getConfig: () => PlayerOneConfig;
    env?: NodeJS.ProcessEnv;
    isHosted?: boolean;
    installKind?: UpdatesInstallKind;
    helperInstalled?: boolean;
    currentVersion?: string;
    fetch?: typeof fetch;
    log?: { info: (m: string) => void; warn: (m: string) => void };
  }) {
    const syncInbox = createUpdateInboxEntriesSync({ log: params.log });
    const next = createUpdatesCoordinator({
      fetch: params.fetch ?? params.site.fetch,
      env: params.env ?? { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: params.getConfig,
      isHosted: () => params.isHosted === true,
      installKind: () => params.installKind ?? (params.isHosted ? "hosted" : "compose"),
      helperInstalled: () => params.helperInstalled === true,
      currentVersion: () => params.currentVersion ?? "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      log: params.log,
      allowInVitest: true,
      onStatusUpdated: syncInbox,
    });
    coordinator = next;
    return { coordinator: next, syncInbox };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "update-inbox-entries-"));
    updatesDir = path.join(root, "updates");
    catalogueDir = path.join(root, "catalog", "models");
    dbFile = path.join(root, "1p.db");
    orchFile = path.join(root, "orchestration.db");
    webUiAlerts = [];
    phoneNotified = [];
    telegramSends = [];

    replaceCatalogue(bundledCatalogue());
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    setOrchestrationDbPathForTests(orchFile);
    setPlayerOneDbPathForTests(dbFile);
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    setOperatorOutboundSender((params) => {
      telegramSends.push(params);
      return Promise.resolve({ ok: true, messageId: `m-${telegramSends.length}`, conversationId: "c-1" });
    });
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: (payload) => {
          webUiAlerts.push(payload);
        },
      }),
    );
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => true,
        notify: (params) => {
          phoneNotified.push(params);
          return Promise.resolve(true);
        },
      }),
    );
  });

  afterEach(() => {
    coordinator?.stop();
    coordinator = null;
    stopOperatorDeadlineTimer();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    replaceCatalogue(bundledCatalogue());
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("formats summaries and exact entry copy for compose, source, package, and model list notices", () => {
    expect(cleanSummarySentence("4 models added — 1 retired.")).toBe("4 models added: 1 retired.");
    expect(cleanSummarySentence("4 models added, 1 retired..")).toBe("4 models added, 1 retired.");
    expect(cleanSummarySentence("4 models added, 1 retired")).toBe("4 models added, 1 retired.");
    expect(cleanSummarySentence("   ")).toBeNull();
    expect(cleanSummarySentence(null)).toBeNull();

    expect(
      buildArcVersionInboxEntry({
        currentVersion: "4.1.2",
        pendingArc: { version: "4.2.0", summary: "Faster startup — smaller image." },
        installKind: "compose",
      }),
    ).toEqual({
      question: "Arc 4.2.0 is out",
      context:
        "You're running 4.1.2. Faster startup: smaller image. " +
        "The command to update is under [Admin, Runtime, Updates](/admin/gateway#updates).",
    });

    expect(
      buildArcVersionInboxEntry({
        currentVersion: "4.1.2",
        pendingArc: { version: "4.2.0", summary: "" },
        installKind: "compose",
      }),
    ).toEqual({
      question: "Arc 4.2.0 is out",
      context:
        "You're running 4.1.2. The command to update is under [Admin, Runtime, Updates](/admin/gateway#updates).",
    });

    for (const installKind of ["source", "package"] as const) {
      expect(
        buildArcVersionInboxEntry({
          currentVersion: "4.1.2",
          pendingArc: { version: "4.2.0", summary: "Faster startup." },
          installKind,
        }),
      ).toEqual({
        question: "Arc 4.2.0 is out",
        context:
          "You're running 4.1.2. Faster startup. Update this installation the way you installed it. " +
          "Details are under [Admin, Runtime, Updates](/admin/gateway#updates).",
      });
    }

    expect(buildModelsInboxEntry({ summary: "4 models added — 1 retired." })).toEqual({
      question: "A new model list is ready",
      context:
        "4 models added: 1 retired. Nothing changes until you apply it. " +
        "Review it under [Admin, Runtime, Updates](/admin/gateway#updates).",
    });

    expect(buildModelsInboxEntry({ summary: null })).toEqual({
      question: "A new model list is ready",
      context: "Nothing changes until you apply it. Review it under [Admin, Runtime, Updates](/admin/gateway#updates).",
    });
  });

  it("writes owner-only unread info entries with no phone push for both kinds when set to notify", async () => {
    const ownerCardId = seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({
      feedRevision: 1,
      arcVersion: "4.2.0",
      arcSummary: "Faster startup.",
      modelsSources: sourcesAt(nextRev),
      modelsSummary: "4 models added — 1 retired.",
    });

    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };
    const { coordinator: coord, syncInbox } = makeCoordinator({ site, getConfig: () => cfg, installKind: "compose" });
    await coord.checkNow();
    await syncInbox.flush();

    expect(phoneNotified).toEqual([]);
    expect(telegramSends).toEqual([]);
    expect(webUiAlerts).toHaveLength(2);

    const waiting = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(waiting).toHaveLength(2);

    const arcEntry = waiting.find(
      (item) => item.source.kind === "system" && item.source.id === ARC_VERSION_INBOX_SOURCE_ID,
    );
    const modelsEntry = waiting.find(
      (item) => item.source.kind === "system" && item.source.id === MODELS_INBOX_SOURCE_ID,
    );

    expect(arcEntry).toMatchObject({
      question: "Arc 4.2.0 is out",
      context:
        "You're running 4.1.2. Faster startup. " +
        "The command to update is under [Admin, Runtime, Updates](/admin/gateway#updates).",
      expectReply: false,
      unread: true,
      status: "pending",
      inboxKind: "notice",
      recipientContactId: ownerCardId,
      source: { kind: "system", id: ARC_VERSION_INBOX_SOURCE_ID, label: "Arc", installationWide: true },
    });
    expect(arcEntry?.options).toBeUndefined();
    expect(arcEntry?.action).toBeUndefined();
    expect(arcEntry?.replyTo).toBeUndefined();
    expect(arcEntry?.context).not.toContain("upgrade.sh");
    expect(arcEntry?.tags).toContain("recipient:operator");
    expect(arcEntry?.tags).toContain("kind:notice");
    expect(arcEntry?.tags).toContain("scope:installation");
    expect(arcEntry?.tags).not.toContain("recipient:other");
    expect(arcEntry?.tags).not.toContain("channel:push");

    expect(modelsEntry).toMatchObject({
      question: "A new model list is ready",
      context:
        "4 models added: 1 retired. Nothing changes until you apply it. " +
        "Review it under [Admin, Runtime, Updates](/admin/gateway#updates).",
      expectReply: false,
      unread: true,
      status: "pending",
      inboxKind: "notice",
      recipientContactId: ownerCardId,
      source: { kind: "system", id: MODELS_INBOX_SOURCE_ID, label: "Arc", installationWide: true },
    });
    expect(modelsEntry?.options).toBeUndefined();
    expect(modelsEntry?.action).toBeUndefined();
    expect(modelsEntry?.replyTo).toBeUndefined();

    // Visible in any real project's Inbox, absent from other recipients and pretend projects.
    expect(queryInboxView({ view: "waiting", recipient: "mine", projectId: "project-1" }).requests).toHaveLength(2);
    expect(queryInboxView({ view: "waiting", recipient: "others" }).requests).toHaveLength(0);
    expect(
      queryInboxView({ view: "waiting", recipient: "mine", projectId: "pretend-1", includePretend: true }).requests,
    ).toHaveLength(0);
  });

  it("never announces the same version or model list twice, including after reading or restarting", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({
      feedRevision: 1,
      arcVersion: "4.2.0",
      modelsSources: sourcesAt(nextRev),
      modelsSummary: "2 models added",
    });
    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };

    const first = makeCoordinator({ site, getConfig: () => cfg });
    await first.coordinator.checkNow();
    await first.syncInbox.flush();
    await first.coordinator.checkNow();
    await first.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);

    // Owner reads both entries: show-once notices leave Waiting for History, and another check must not bring them back.
    const ids = queryInboxView({ view: "waiting", recipient: "mine" }).requests.map((r) => r.id);
    markOperatorNoticesRead(ids);
    await first.coordinator.checkNow();
    await first.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
    const inHistory = queryInboxView({ view: "history", recipient: "mine" }).requests;
    expect(inHistory).toHaveLength(2);
    expect(inHistory.every((item) => item.unread !== true)).toBe(true);

    // Full restart: close DBs, build fresh sync + coordinator, start and check again.
    first.coordinator.stop();
    closeOrchestrationDb();
    closePlayerOneDb();

    const restarted = makeCoordinator({ site, getConfig: () => cfg });
    restarted.coordinator.start();
    await restarted.syncInbox.flush();
    await restarted.coordinator.checkNow();
    await restarted.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
    expect(queryInboxView({ view: "history", recipient: "mine" }).requests).toHaveLength(2);
  });

  it("replaces older entries with newer ones and clears entries after applying models or installing Arc", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const rev1 = bundledCatalogue().revision + 1;
    const rev2 = rev1 + 1;
    site.publish({
      feedRevision: 1,
      arcVersion: "4.2.0",
      arcSummary: "First release.",
      modelsSources: sourcesAt(rev1),
      modelsSummary: "1 model added",
    });
    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };

    const first = makeCoordinator({ site, getConfig: () => cfg });
    await first.coordinator.checkNow();
    await first.syncInbox.flush();
    const initial = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(initial).toHaveLength(2);

    // Mark the Arc entry read while leaving the models entry unread: both must be replaced cleanly.
    const oldArc = initial.find((r) => r.source.kind === "system" && r.source.id === ARC_VERSION_INBOX_SOURCE_ID);
    if (!oldArc) {
      throw new Error("expected initial Arc update entry");
    }
    markOperatorNoticesRead([oldArc.id]);

    // Newer version and newer model list arrive: never two of a kind.
    site.publish({
      feedRevision: 2,
      arcVersion: "4.2.1",
      arcSummary: "Second release.",
      modelsSources: sourcesAt(rev2),
      modelsSummary: "3 models added",
    });
    await first.coordinator.checkNow();
    await first.syncInbox.flush();

    const replaced = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(replaced).toHaveLength(2);
    expect(replaced.map((r) => r.question).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "A new model list is ready",
      "Arc 4.2.1 is out",
    ]);
    expect(replaced.every((r) => r.unread === true)).toBe(true);
    expect(replaced.find((r) => r.question === "A new model list is ready")?.context).toContain("3 models added.");

    // Applying the model list clears the models entry immediately while keeping the Arc entry.
    const applied = await first.coordinator.applyModels();
    await first.syncInbox.flush();
    expect(applied.ok).toBe(true);
    expect(currentCatalogue().revision).toBe(rev2);
    const afterApply = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(afterApply).toHaveLength(1);
    expect(afterApply[0]?.question).toBe("Arc 4.2.1 is out");

    // Upgrading Arc to 4.2.1 and restarting clears the Arc entry at boot with zero fetches.
    first.coordinator.stop();
    closeOrchestrationDb();
    closePlayerOneDb();
    const noFetch: typeof fetch = () => Promise.reject(new Error("unexpected network fetch during boot sync"));
    const upgraded = makeCoordinator({
      site,
      getConfig: () => cfg,
      currentVersion: "4.2.1",
      fetch: noFetch,
    });
    upgraded.coordinator.start();
    await upgraded.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
  });

  it("never brings back a dismissed entry, even across restarts, while still announcing newer ones", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const rev1 = bundledCatalogue().revision + 1;
    const rev2 = rev1 + 1;
    site.publish({
      feedRevision: 1,
      arcVersion: "4.2.0",
      modelsSources: sourcesAt(rev1),
      modelsSummary: "1 model added",
    });
    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };

    const first = makeCoordinator({ site, getConfig: () => cfg });
    await first.coordinator.checkNow();
    await first.syncInbox.flush();
    const open = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(open).toHaveLength(2);

    // Dismiss one with immediate finalization and the other inside its Undo window.
    const arcEntry = open.find((r) => r.source.kind === "system" && r.source.id === ARC_VERSION_INBOX_SOURCE_ID);
    const modelsEntry = open.find((r) => r.source.kind === "system" && r.source.id === MODELS_INBOX_SOURCE_ID);
    if (!arcEntry || !modelsEntry) {
      throw new Error("expected both update entries");
    }
    expect((await dismissOperatorRequest({ requestId: arcEntry.id, via: "web-ui", undoWindowMs: 0 })).ok).toBe(true);
    expect((await dismissOperatorRequest({ requestId: modelsEntry.id, via: "web-ui", undoWindowMs: 10_000 })).ok).toBe(
      true,
    );
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Same session check does not bring either back.
    await first.coordinator.checkNow();
    await first.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Restart still does not bring either back.
    first.coordinator.stop();
    closeOrchestrationDb();
    closePlayerOneDb();
    const restarted = makeCoordinator({ site, getConfig: () => cfg });
    restarted.coordinator.start();
    await restarted.syncInbox.flush();
    await restarted.coordinator.checkNow();
    await restarted.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // A genuinely newer version and newer model list ARE announced.
    site.publish({
      feedRevision: 2,
      arcVersion: "4.2.1",
      modelsSources: sourcesAt(rev2),
      modelsSummary: "2 models added",
    });
    await restarted.coordinator.checkNow();
    await restarted.syncInbox.flush();
    const renewed = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(renewed).toHaveLength(2);
    expect(renewed.map((r) => r.question).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "A new model list is ready",
      "Arc 4.2.1 is out",
    ]);
  });

  it("writes no entries on a hosted installation", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({
      feedRevision: 1,
      arcVersion: "4.2.0",
      modelsSources: sourcesAt(nextRev),
      modelsSummary: "2 models added",
    });
    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };

    const hosted = makeCoordinator({ site, getConfig: () => cfg, isHosted: true, installKind: "hosted" });
    hosted.coordinator.start();
    await hosted.syncInbox.flush();
    await hosted.coordinator.checkNow();
    await hosted.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Direct guard: even a synthetic hosted status carrying pending entries writes nothing.
    const syntheticHosted: UpdatesStatusSnapshot = {
      ...hosted.coordinator.getStatus(),
      isHosted: true,
      installKind: "hosted",
      policy: {
        ...hosted.coordinator.getStatus().policy,
        arc: "notify",
        models: "notify",
      },
      pendingArc: {
        version: "4.2.0",
        releasedAt: "2026-12-28",
        summary: "Faster startup.",
        releaseNotesUrl: null,
        minDockerEngine: null,
        minDockerCompose: null,
        requiresManualUpgrade: false,
        manualReason: null,
        url: `${FEED_ORIGIN}/arc/4.2.0.json`,
        sha256: "a".repeat(64),
      },
      pendingModels: {
        revision: nextRev,
        publishedAt: "2026-12-28T10:00:00Z",
        url: MODELS_INDEX_URL,
        sha256: "b".repeat(64),
        summary: "2 models added",
      },
    };
    await syncUpdateInboxEntries(syntheticHosted);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
  });

  it("auto-updates models without writing Inbox entries before the owner has made a choice, and fetches nothing under env off", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({
      feedRevision: 1,
      arcVersion: "4.2.0",
      modelsSources: sourcesAt(nextRev),
    });
    const cfg: PlayerOneConfig = {};

    const unasked = makeCoordinator({ site, getConfig: () => cfg });
    unasked.coordinator.start();
    await unasked.syncInbox.flush();
    await unasked.coordinator.checkNow();
    await unasked.coordinator.checkNow({ manual: true });
    unasked.coordinator.dismissChoicePrompt();
    await unasked.syncInbox.flush();

    expect(site.requests.some((r) => r.url.includes("/arc/"))).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
    expect(queryInboxView({ view: "history", recipient: "mine" }).requests).toHaveLength(0);
    expect(currentCatalogue().revision).toBe(nextRev);
    unasked.coordinator.stop();

    // Under PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off with no choice: zero fetches and zero Inbox entries.
    replaceCatalogue(bundledCatalogue());
    site.requests = [];
    const envOff = makeCoordinator({
      site,
      getConfig: () => cfg,
      env: { [UPDATES_URL_ENV]: LATEST_URL, [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
    });
    await envOff.coordinator.checkNow();
    await envOff.coordinator.checkNow({ manual: true });
    await envOff.syncInbox.flush();
    expect(site.requests).toHaveLength(0);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
    expect(currentCatalogue().revision).toBe(bundledCatalogue().revision);
  });

  it("cancels open entries when choices leave notify and ignores manual checkNow while off", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const rev1 = bundledCatalogue().revision + 1;
    const rev2 = rev1 + 1;
    site.publish({
      feedRevision: 1,
      arcVersion: "4.2.0",
      modelsSources: sourcesAt(rev1),
      modelsSummary: "1 model added",
    });

    let cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };
    const run = makeCoordinator({ site, getConfig: () => cfg, helperInstalled: true });
    await run.coordinator.checkNow();
    await run.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);

    // Switching models to "off" clears only the models entry; manual checkNow while models is off does not re-add it.
    cfg = { update: { arc: "notify", models: "off", choiceSetAt: "2026-12-28T09:00:00Z" } };
    run.coordinator.reloadPolicy();
    await run.syncInbox.flush();
    const afterModelsOff = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(afterModelsOff).toHaveLength(1);
    expect(afterModelsOff[0]?.question).toBe("Arc 4.2.0 is out");

    site.publish({
      feedRevision: 2,
      arcVersion: "4.2.0",
      modelsSources: sourcesAt(rev2),
      modelsSummary: "2 models added",
    });
    const manualStatus = await run.coordinator.checkNow({ manual: true });
    await run.syncInbox.flush();
    expect(manualStatus.pendingModels?.revision).toBe(rev2);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);

    // Switching Arc to "auto" (with helper installed) clears the open Arc entry immediately.
    cfg = { update: { arc: "auto", models: "off", choiceSetAt: "2026-12-28T09:00:00Z" } };
    run.coordinator.reloadPolicy();
    await run.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Switching models back to "notify" announces rev2 (never announced before), then switching to "auto" clears it.
    cfg = { update: { arc: "off", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" } };
    run.coordinator.reloadPolicy();
    await run.syncInbox.flush();
    const modelsOnly = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(modelsOnly).toHaveLength(1);
    expect(modelsOnly[0]?.question).toBe("A new model list is ready");

    cfg = { update: { arc: "off", models: "auto", choiceSetAt: "2026-12-28T09:00:00Z" } };
    run.coordinator.reloadPolicy();
    await run.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Toggling Arc back to "notify" does not announce the already-announced 4.2.0 a second time.
    cfg = { update: { arc: "notify", models: "auto", choiceSetAt: "2026-12-28T09:00:00Z" } };
    run.coordinator.reloadPolicy();
    await run.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
  });

  it("isolates Inbox sync errors so update checks still succeed", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({ feedRevision: 1, arcVersion: "4.2.0", modelsSources: sourcesAt(nextRev) });
    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };
    const warnings: string[] = [];
    let resolveWarn!: () => void;
    const warnLogged = new Promise<void>((resolve) => {
      resolveWarn = resolve;
    });
    const coord = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => cfg,
      isHosted: () => false,
      installKind: () => "compose",
      currentVersion: () => "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      log: {
        info: () => {},
        warn: (msg) => {
          warnings.push(msg);
          if (msg.includes("inbox store unavailable")) {
            resolveWarn();
          }
        },
      },
      allowInVitest: true,
      onStatusUpdated: () => Promise.reject(new Error("inbox store unavailable")),
    });
    coordinator = coord;
    const status = await coord.checkNow();
    await warnLogged;
    expect(status.pendingArc?.version).toBe("4.2.0");
    expect(warnings.some((msg) => msg.includes("inbox store unavailable"))).toBe(true);
  });

  it("keeps the open Arc entry when arc is set to auto without a host helper installed", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({
      feedRevision: 1,
      arcVersion: "4.2.0",
      modelsSources: sourcesAt(nextRev),
    });

    let cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "off", choiceSetAt: "2026-12-28T09:00:00Z" },
    };
    const run = makeCoordinator({ site, getConfig: () => cfg, helperInstalled: false });
    await run.coordinator.checkNow();
    await run.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);

    // Without the host helper, update.arc = "auto" degrades to "notify", so the open notice stays.
    cfg = { update: { arc: "auto", models: "off", choiceSetAt: "2026-12-28T09:00:00Z" } };
    run.coordinator.reloadPolicy();
    await run.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);
  });

  it("keeps open entries across failed checks, unreadable cache, startup, and transient needsChoice", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({ feedRevision: 1, arcVersion: "4.2.0", modelsSources: sourcesAt(nextRev) });
    let cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };

    const first = makeCoordinator({ site, getConfig: () => cfg });
    await first.coordinator.checkNow();
    await first.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);

    // Half-written / unreadable cached latest.json + failed check: snapshot has no pending items, entries stay open.
    first.coordinator.stop();
    fs.writeFileSync(path.join(updatesDir, LATEST_MANIFEST_FILE), "{truncated", "utf8");
    const failingFetch: typeof fetch = () => Promise.reject(new Error("offline"));
    const afterRestart = makeCoordinator({ site, getConfig: () => cfg, fetch: failingFetch });
    afterRestart.coordinator.start();
    await afterRestart.syncInbox.flush();
    await afterRestart.coordinator.checkNow();
    await afterRestart.syncInbox.flush();
    expect(afterRestart.coordinator.getStatus().pendingArc).toBeNull();
    expect(afterRestart.coordinator.getStatus().pendingModels).toBeNull();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);

    // Transient config read problem (needsChoice becomes true while entries are open): entries stay open.
    cfg = {};
    afterRestart.coordinator.reloadPolicy();
    await afterRestart.syncInbox.flush();
    expect(afterRestart.coordinator.getStatus().needsChoice).toBe(true);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);

    // Positive evidence: models locked off by host env withdraws only the models entry.
    afterRestart.coordinator.stop();
    cfg = { update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" } };
    const envLocked = makeCoordinator({
      site,
      getConfig: () => cfg,
      env: { [UPDATES_URL_ENV]: LATEST_URL, [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      fetch: failingFetch,
    });
    envLocked.coordinator.start();
    await envLocked.syncInbox.flush();
    const remaining = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.question).toBe("Arc 4.2.0 is out");
  });

  it("never blocks checkNow, later checks, or applyModels when the Inbox write hangs", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    site.publish({ feedRevision: 1, arcVersion: "4.2.0", modelsSources: sourcesAt(nextRev) });
    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };

    const stuckCalls: UpdatesStatusSnapshot[] = [];
    const coord = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: () => cfg,
      isHosted: () => false,
      installKind: () => "compose",
      currentVersion: () => "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      allowInVitest: true,
      onStatusUpdated: (status) => {
        stuckCalls.push(status);
        return new Promise<void>(() => {});
      },
    });
    coordinator = coord;

    const first = await coord.checkNow();
    expect(first.pendingArc?.version).toBe("4.2.0");
    expect(first.pendingModels?.revision).toBe(nextRev);

    // Subsequent check is not blocked behind the hanging Inbox listener.
    const second = await coord.checkNow();
    expect(second.pendingArc?.version).toBe("4.2.0");

    // applyModels also completes without waiting on the hanging Inbox listener.
    const applied = await coord.applyModels();
    expect(applied.ok).toBe(true);
    expect(currentCatalogue().revision).toBe(nextRev);
    expect(stuckCalls.length).toBeGreaterThanOrEqual(3);
  });

  it("records durable announced marks in player_one_meta after posting without scanning Inbox rows", async () => {
    seedOwnerWithLoudChannels();
    const site = new FakeUpdatesSite(privateKey);
    const rev1 = bundledCatalogue().revision + 1;
    const rev2 = rev1 + 1;
    site.publish({ feedRevision: 1, arcVersion: "4.2.0", modelsSources: sourcesAt(rev1) });
    const cfg: PlayerOneConfig = {
      update: { arc: "notify", models: "notify", choiceSetAt: "2026-12-28T09:00:00Z" },
    };

    const readMeta = (key: string): string | undefined =>
      (
        getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as
          | { value?: string }
          | undefined
      )?.value;

    const first = makeCoordinator({ site, getConfig: () => cfg });
    await first.coordinator.checkNow();
    await first.syncInbox.flush();
    expect(readMeta(ARC_VERSION_ANNOUNCED_META_KEY)).toBe("4.2.0");
    expect(readMeta(MODELS_ANNOUNCED_META_KEY)).toBe(String(rev1));

    // Delete all Inbox rows to prove deduplication relies on player_one_meta, not scanning operator_requests.
    getOrchestrationDb().prepare("DELETE FROM operator_requests").run();
    first.coordinator.stop();
    closeOrchestrationDb();
    closePlayerOneDb();

    const restarted = makeCoordinator({ site, getConfig: () => cfg });
    restarted.coordinator.start();
    await restarted.syncInbox.flush();
    await restarted.coordinator.checkNow();
    await restarted.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // A newer version and model list revision still post and advance both durable marks.
    site.publish({ feedRevision: 2, arcVersion: "4.2.1", modelsSources: sourcesAt(rev2) });
    await restarted.coordinator.checkNow();
    await restarted.syncInbox.flush();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
    expect(readMeta(ARC_VERSION_ANNOUNCED_META_KEY)).toBe("4.2.1");
    expect(readMeta(MODELS_ANNOUNCED_META_KEY)).toBe(String(rev2));
  });
});

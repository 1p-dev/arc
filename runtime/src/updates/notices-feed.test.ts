/**
 * Signed-hash notices file reader, validator, plain-text escaping, Inbox
 * delivery rules, and updates coordinator integration.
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
import { MODEL_CATALOGUE_REFRESH_ENV, MODEL_CATALOGUE_URL_ENV } from "../catalog/catalogue-refresh.js";
import { queryInboxView } from "../channels/operator/inbox-query.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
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
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  createInboxNoticesDelivery,
  deliverInboxNotices,
  escapePlainTextForInboxMarkdown,
  formatNoticeContext,
  INBOX_NOTICE_DELIVERED_META_PREFIX,
  INBOX_NOTICE_SOURCE_ID,
  readInstallationCreatedAtMs,
} from "./inbox-entries.js";
import { readLatestManifest, UPDATES_LATEST_URL, UPDATES_URL_ENV } from "./latest-feed.js";
import {
  type InboxNotice,
  loadVerifiedNotices,
  MAX_NOTICES_FILE_BYTES,
  NOTICES_FILE,
  readNoticesFile,
  validateNoticeLinkUrl,
  verifyNoticesFileBytes,
} from "./notices-feed.js";
import { createUpdatesCoordinator, type UpdatesCoordinator } from "./update-coordinator.js";

const FEED_ORIGIN = "http://127.0.0.1:44129";
const LATEST_URL = `${FEED_ORIGIN}/latest.json`;
const MODELS_INDEX_URL = `${FEED_ORIGIN}/models/index.json`;
const SAMPLE_SHA = "a".repeat(64);
const INSTALLED_AT = "2027-01-01T00:00:00.000Z";
const NOW_MS = Date.parse("2027-01-10T12:00:00.000Z");

type PhoneNotified = Parameters<PhoneNotificationPort["notify"]>[0];
type Sources = { index: IndexSource; files: Map<string, unknown> };

function makeNotice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "2027-01-example",
    publishedAt: "2027-01-05T10:00:00Z",
    lastDay: "2027-02-05",
    audience: "all",
    title: "Maintenance window on Sunday",
    line: "Brief pause between 02:00 and 02:15 UTC.",
    text: "Nothing is lost during the window. Your chats resume automatically.",
    links: [{ label: "Status page", url: "https://1p.dev/status" }],
    ...overrides,
  };
}

function sampleLatestRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    revision: 12,
    publishedAt: "2027-01-05T10:00:00Z",
    arc: { version: "4.2.0", url: "https://updates.1p.dev/arc/4.2.0.aaaaaaaaaaaaaaaa.json", sha256: SAMPLE_SHA },
    models: {
      revision: 250,
      publishedAt: "2027-01-05T10:00:00Z",
      url: "https://models.1p.dev/models/index.json",
      sha256: "b".repeat(64),
      summary: "2 models added",
    },
    ...overrides,
  };
}

function sourcesAt(revision: number): Sources {
  const sources = readCatalogueSources(catalogueSourceDir());
  const newsHistory = sources.index.newsHistory?.filter((item) => item.revision < revision);
  return { ...sources, index: { ...sources.index, revision, ...(newsHistory ? { newsHistory } : {}) } };
}

class FakeNoticesSite {
  files = new Map<string, { status: number; body: string; etag?: string }>();
  requests: string[] = [];

  constructor(private readonly privateKey: KeyObject) {}

  sign(bytes: string): string {
    return `${sign(null, Buffer.from(bytes, "utf8"), this.privateKey).toString("base64")}\n`;
  }

  publish(params: {
    feedRevision: number;
    arcVersion?: string;
    modelsSources?: Sources;
    noticesPointer?: unknown;
    noticesFile?: { url?: string; body: string; status?: number };
  }): { noticesUrl?: string } {
    const publishedAt = "2027-01-05T10:00:00Z";
    const arcVersion = params.arcVersion ?? "4.2.0";
    const sources = params.modelsSources ?? sourcesAt(bundledCatalogue().revision + 1);
    const publishedModels = buildPublishedCatalogue(sources.index, sources.files);
    const arcBytes = JSON.stringify({
      schemaVersion: 1,
      version: arcVersion,
      releasedAt: "2027-01-05",
      summary: "Faster startup.",
      releaseNotesUrl: `https://github.com/1p-dev/arc/releases/tag/v${arcVersion}`,
      minDockerEngine: "26.0.0",
      minDockerCompose: "2.26.0",
      requiresManualUpgrade: false,
      manualReason: null,
      deploy: null,
    });
    const arcSha = sha256Hex(arcBytes);
    const arcUrl = `${FEED_ORIGIN}/arc/${arcVersion}.${arcSha.slice(0, 16)}.json`;
    const modelsSha = sha256Hex(publishedModels.indexBytes);

    let noticesPointer = params.noticesPointer;
    let noticesUrl: string | undefined;
    if (params.noticesFile) {
      const hash = sha256Hex(params.noticesFile.body);
      noticesUrl = params.noticesFile.url ?? `${FEED_ORIGIN}/notices/${hash.slice(0, 16)}.json`;
      if (noticesPointer === undefined) {
        noticesPointer = { url: noticesUrl, sha256: hash };
      }
    }

    const latestObj: Record<string, unknown> = {
      schemaVersion: 1,
      revision: params.feedRevision,
      publishedAt,
      arc: { version: arcVersion, url: arcUrl, sha256: arcSha },
      models: {
        revision: sources.index.revision,
        publishedAt,
        url: MODELS_INDEX_URL,
        sha256: modelsSha,
        summary: "2 models added",
      },
      ...(noticesPointer !== undefined ? { notices: noticesPointer } : {}),
    };
    const latestBytes = JSON.stringify(latestObj);

    this.files.clear();
    this.files.set(LATEST_URL, { status: 200, body: latestBytes, etag: `"feed-${params.feedRevision}"` });
    this.files.set(`${LATEST_URL}.sig`, { status: 200, body: this.sign(latestBytes) });
    this.files.set(arcUrl, { status: 200, body: arcBytes });
    this.files.set(MODELS_INDEX_URL, {
      status: 200,
      body: publishedModels.indexBytes,
      etag: `"m-${sources.index.revision}"`,
    });
    this.files.set(`${MODELS_INDEX_URL}.sig`, { status: 200, body: this.sign(publishedModels.indexBytes) });
    for (const provider of publishedModels.providers) {
      this.files.set(new URL(provider.url, MODELS_INDEX_URL).toString(), { status: 200, body: provider.bytes });
    }
    if (params.noticesFile && noticesUrl) {
      this.files.set(noticesUrl, { status: params.noticesFile.status ?? 200, body: params.noticesFile.body });
    }
    return { noticesUrl };
  }

  fetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    this.requests.push(url);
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

describe("latest.json notices pointer parsing", () => {
  it("accepts missing, valid, and unknown-extra-key notices pointers while keeping bad pointers non-fatal on lenient read", () => {
    const withoutNotices = readLatestManifest(sampleLatestRaw());
    expect(withoutNotices.ok).toBe(true);
    if (withoutNotices.ok) {
      expect(withoutNotices.value.notices).toBeUndefined();
    }

    const withValid = readLatestManifest(
      sampleLatestRaw({
        notices: {
          url: "https://updates.1p.dev/notices/0123456789abcdef.json",
          sha256: SAMPLE_SHA,
          futureField: "ignored",
        },
      }),
    );
    expect(withValid.ok).toBe(true);
    if (withValid.ok) {
      expect(withValid.value.notices).toEqual({
        url: "https://updates.1p.dev/notices/0123456789abcdef.json",
        sha256: SAMPLE_SHA,
      });
    }

    for (const bad of [
      null,
      "bad",
      {},
      { url: "https://evil.example/notices/a.json", sha256: SAMPLE_SHA },
      { url: "http://updates.1p.dev/notices/a.json", sha256: SAMPLE_SHA },
      { url: "https://updates.1p.dev/notices/a.json?x=1", sha256: SAMPLE_SHA },
      { url: "https://updates.1p.dev/notices/a.json", sha256: "short" },
    ]) {
      const lenient = readLatestManifest(sampleLatestRaw({ notices: bad }));
      expect(lenient.ok, JSON.stringify(bad)).toBe(true);
      if (lenient.ok) {
        expect(lenient.value.notices).toBeUndefined();
      }
      expect(readLatestManifest(sampleLatestRaw({ notices: bad }), { strict: true }).ok, JSON.stringify(bad)).toBe(
        false,
      );
    }

    // Strict manifest validation requires /notices/<16hex>.json path; lenient read accepts allowlisted paths.
    const nonCanonicalPath = { url: "https://updates.1p.dev/notices/custom.json", sha256: SAMPLE_SHA };
    expect(readLatestManifest(sampleLatestRaw({ notices: nonCanonicalPath })).ok).toBe(true);
    expect(readLatestManifest(sampleLatestRaw({ notices: nonCanonicalPath }), { strict: true }).ok).toBe(false);
  });
});

describe("notices file validation and hash verification", () => {
  it("enforces 65,536 byte cap, signed SHA-256, schemaVersion 1, empty list, and 20-notice limit", () => {
    const emptyBytes = JSON.stringify({ schemaVersion: 1, notices: [] });
    expect(verifyNoticesFileBytes(emptyBytes, sha256Hex(emptyBytes))).toEqual([]);

    const validBytes = JSON.stringify({ schemaVersion: 1, extraRoot: true, notices: [makeNotice({ extraField: 1 })] });
    expect(verifyNoticesFileBytes(validBytes, sha256Hex(validBytes))?.map((n) => n.id)).toEqual(["2027-01-example"]);
    expect(verifyNoticesFileBytes(validBytes, "0".repeat(64))).toBeNull();
    expect(verifyNoticesFileBytes("not json", sha256Hex("not json"))).toBeNull();

    const wrongSchema = JSON.stringify({ schemaVersion: 2, notices: [] });
    expect(verifyNoticesFileBytes(wrongSchema, sha256Hex(wrongSchema))).toBeNull();

    const exact20 = Array.from({ length: 20 }, (_, i) => makeNotice({ id: `2027-01-n-${i}` }));
    expect(readNoticesFile({ schemaVersion: 1, notices: exact20 })?.length).toBe(20);
    const over20 = [...exact20, makeNotice({ id: "2027-01-n-20" })];
    expect(readNoticesFile({ schemaVersion: 1, notices: over20 })).toBeNull();

    const prefix = '{"schemaVersion":1,"notices":[],"pad":"';
    const suffix = '"}';
    const exact64k = `${prefix}${"x".repeat(MAX_NOTICES_FILE_BYTES - prefix.length - suffix.length)}${suffix}`;
    expect(Buffer.byteLength(exact64k, "utf8")).toBe(65_536);
    expect(verifyNoticesFileBytes(exact64k, sha256Hex(exact64k))).toEqual([]);

    const over64k = `${prefix}${"x".repeat(MAX_NOTICES_FILE_BYTES - prefix.length - suffix.length + 1)}${suffix}`;
    expect(Buffer.byteLength(over64k, "utf8")).toBe(65_537);
    expect(verifyNoticesFileBytes(over64k, sha256Hex(over64k))).toBeNull();
  });

  it("skips unreadable notices and keeps valid ones, enforcing every field limit and link rule", () => {
    const valid = makeNotice({
      id: "a".repeat(64),
      title: "T".repeat(80),
      line: "L".repeat(160),
      text: "B".repeat(1500),
      lastDay: "2027-01-05",
      links: [
        { label: "A".repeat(40), url: "https://1p.dev/docs?a=1#top" },
        { label: "Updates", url: "/admin/gateway#updates" },
        { label: "Harnesses", url: "/admin/harnesses?tab=harnesses" },
      ],
    });
    const badEntries = [
      null,
      makeNotice({ id: "2027-01-UPPER" }),
      makeNotice({ id: "a".repeat(65) }),
      makeNotice({ publishedAt: "2027-01-05T10:00:00+02:00" }),
      makeNotice({ publishedAt: "2027-02-30T10:00:00Z" }),
      makeNotice({ lastDay: "2027-02-29" }),
      makeNotice({ lastDay: "2027-01-04" }),
      makeNotice({ audience: "beta" }),
      makeNotice({ title: "T".repeat(81) }),
      makeNotice({ title: "Line 1\nLine 2" }),
      makeNotice({ line: "L".repeat(161) }),
      makeNotice({ text: "B".repeat(1501) }),
      makeNotice({ text: "bad\u0000byte" }),
      makeNotice({ links: undefined }),
      makeNotice({
        links: [
          { label: "1", url: "https://1p.dev/1" },
          { label: "2", url: "https://1p.dev/2" },
          { label: "3", url: "https://1p.dev/3" },
          { label: "4", url: "https://1p.dev/4" },
        ],
      }),
      makeNotice({ links: [{ label: "A".repeat(41), url: "https://1p.dev" }] }),
      makeNotice({ links: [{ label: "One\nTwo", url: "https://1p.dev" }] }),
      makeNotice({ links: [{ label: "Bad", url: "http://1p.dev" }] }),
      makeNotice({ links: [{ label: "Bad", url: "javascript:alert(1)" }] }),
      makeNotice({ links: [{ label: "Bad", url: "//evil.example/path" }] }),
      makeNotice({ links: [{ label: "Bad", url: "/\\evil.example/path" }] }),
      makeNotice({ links: [{ label: "Bad", url: "/admin/..//evil.example" }] }),
      makeNotice({ links: [{ label: "Bad", url: "workspace://ws/a.md" }] }),
      makeNotice({ links: [{ label: "Bad", url: "https://user:pass@1p.dev/x" }] }), // secret-scan-ok: test URL fixture
      makeNotice({ id: "-leading-hyphen" }),
      makeNotice({ publishedAt: " 2027-01-05T10:00:00Z " }),
      makeNotice({ publishedAt: "2027-01-05T24:00:00Z" }),
      makeNotice({ publishedAt: "2027-01-05T10:00:00.1234Z" }),
      makeNotice({ title: " leading space" }),
      makeNotice({ line: "trailing space " }),
      makeNotice({ line: "😀".repeat(141) }),
      makeNotice({ text: "line one\r\nline two" }),
      makeNotice({ links: [{ label: "Bad", url: "https://1p.dev/status?a=b\\nc" }] }),
      makeNotice({ links: [{ label: "Bad", url: "HTTPS://1p.dev/status" }] }),
      makeNotice({ links: [{ label: "Bad", url: "https:1p.dev/status" }] }),
      makeNotice({ links: [{ label: "Bad", url: "/admin/../settings" }] }),
      makeNotice({ links: [{ label: "Bad", url: "/admin/café" }] }),
    ];
    for (let i = 0; i < badEntries.length; i += 12) {
      const batch = badEntries.slice(i, i + 12);
      const parsed = readNoticesFile({
        schemaVersion: 1,
        notices: [...batch, valid, makeNotice({ id: "a".repeat(64) })],
      });
      expect(parsed?.map((n) => n.id)).toEqual(["a".repeat(64)]);
    }
    expect(validateNoticeLinkUrl("https://1p.dev/help")).toBe("https://1p.dev/help");
    expect(validateNoticeLinkUrl("/admin/devices")).toBe("/admin/devices");
    expect(validateNoticeLinkUrl("/admin/gateway?q=café")).toBe("/admin/gateway?q=caf%C3%A9");
    expect(validateNoticeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(validateNoticeLinkUrl("https://1p.dev/help?x=1\\n2")).toBeNull();
    expect(validateNoticeLinkUrl("HTTPS://1p.dev/help")).toBeNull();
    expect(validateNoticeLinkUrl("https:1p.dev/help")).toBeNull();
    expect(validateNoticeLinkUrl("/admin/../devices")).toBeNull();
    expect(validateNoticeLinkUrl("/admin/%2e%2e/settings")).toBeNull();
    expect(validateNoticeLinkUrl("/admin/<x>")).toBeNull();
    expect(validateNoticeLinkUrl("/admin/café")).toBeNull();
  });

  it("escapes markdown, HTML, autolinks, workspace links, and SmartText markers while rendering only allowed links", () => {
    const rawText = [
      "    indented code",
      "# Heading **bold** _italic_ `code`",
      "<script>alert(1)</script><video src=x> &amp;",
      "[fake](https://evil.example) ![img](https://evil.example/p.png)",
      "https://evil.example www.evil.example workspace://ws/file.md",
      '[[e:say]]spoken[[/e:say]] [hangup] [pin] [Subagent Context] {"fromEntryId":"a","toEntryId":"b"}',
    ].join("\n");

    const escaped = escapePlainTextForInboxMarkdown(rawText);
    expect(escaped).not.toContain("<script>");
    expect(escaped).not.toContain("<video");
    expect(escaped).toContain("&lt;script&gt;");
    expect(escaped).toContain("&amp;amp;");
    expect(escaped).not.toMatch(/^ {4}/m);
    expect(escaped).not.toContain("https://");
    expect(escaped).not.toContain("workspace://");
    expect(escaped).not.toContain("[[e:say]]");
    expect(escaped).not.toContain("[hangup]");
    expect(escaped).not.toContain('"fromEntryId"');

    const ctx = formatNoticeContext({
      text: "Check **settings** <now>",
      links: [
        { label: "See [details] <b>", url: "https://1p.dev/a(b)" },
        { label: "Open Updates", url: "/admin/gateway#updates" },
      ],
    });
    expect(ctx).toContain("Check \\*\\*settings\\*\\* &lt;now&gt;");
    expect(ctx).toContain("[See \\[details\\] &lt;b&gt;](https://1p.dev/a%28b%29)");
    expect(ctx).toContain("[Open Updates](/admin/gateway#updates)");
  });
});

describe("notices Inbox delivery and updates coordinator integration", () => {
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

  function seedOwnerWithLoudChannels(): void {
    const card = ensureOperatorCard();
    addChannel({ contactId: card.id, channel: "telegram", address: "c-1", verified: true, verifiedBy: "operator" });
    const all = { channels: ["telegram", PHONE_NOTIFICATION_CHANNEL_ID, "in-app"], strategy: "all-at-once" as const };
    const { mode } = createContactMode({
      contactId: card.id,
      name: "Loud",
      routing: { urgent: all, normal: all, low: all },
    });
    switchContactMode({ contactId: card.id, modeId: mode.id });
  }

  function setInstalledAt(iso: string): void {
    getPlayerOneDb().prepare("UPDATE projects SET created_at = ? WHERE id = ?").run(iso, DEFAULT_PROJECT_ID);
  }

  function makeCoordinator(params: {
    site: FakeNoticesSite;
    getConfig: () => PlayerOneConfig;
    isHosted?: boolean;
    nowMs?: () => number;
    raise?: typeof askOperator;
    log?: { info: (m: string) => void; warn: (m: string) => void };
  }) {
    const deliverNotices = createInboxNoticesDelivery({ log: params.log, raise: params.raise });
    const next = createUpdatesCoordinator({
      fetch: params.site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL },
      loadConfig: params.getConfig,
      isHosted: () => params.isHosted === true,
      installKind: () => (params.isHosted ? "hosted" : "compose"),
      currentVersion: () => "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      now: params.nowMs ?? (() => NOW_MS),
      log: params.log,
      allowInVitest: true,
      onNotices: deliverNotices,
    });
    coordinator = next;
    return { coordinator: next, deliverNotices };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "update-inbox-notices-"));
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
    getPlayerOneDb();
    setInstalledAt(INSTALLED_AT);

    clearNotificationChannelsForTests();
    clearOperatorChannelAdapters();
    setOperatorOutboundSender((p) => {
      telegramSends.push(p);
      return Promise.resolve({ ok: true, messageId: `tg-${telegramSends.length}`, conversationId: "c-1" });
    });
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: (a) => {
          webUiAlerts.push(a);
        },
      }),
    );
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => true,
        notify: (n) => {
          phoneNotified.push(n);
          return Promise.resolve(true);
        },
      }),
    );
    seedOwnerWithLoudChannels();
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
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const listWaiting = () => queryInboxView({ view: "waiting", recipient: "mine" }).requests;

  it("self-hosted unasked or arc=off makes no notices request and posts no notice entry; arc=notify delivers", async () => {
    const site = new FakeNoticesSite(privateKey);
    const noticesBody = JSON.stringify({
      schemaVersion: 1,
      notices: [
        makeNotice({ id: "2027-01-sh", audience: "self-hosted" }),
        makeNotice({ id: "2027-01-host", audience: "hosted" }),
      ],
    });
    const { noticesUrl } = site.publish({ feedRevision: 10, noticesFile: { body: noticesBody } });

    let cfg: PlayerOneConfig = {};
    const { coordinator: c, deliverNotices } = makeCoordinator({ site, getConfig: () => cfg });

    // Unasked: auto-updates models, MUST NOT fetch notices or arc-version.json, and posts no notice entry.
    await c.checkNow({ manual: true });
    await deliverNotices.flush();
    expect(site.requests).toContain(LATEST_URL);
    expect(site.requests).toContain(MODELS_INDEX_URL);
    expect(site.requests).not.toContain(noticesUrl);
    expect(site.requests.some((u) => u.includes("/arc/"))).toBe(false);
    expect(listWaiting()).toHaveLength(0);

    // Self-hosted arc=off, models=notify: fetches latest.json for models, MUST NOT fetch notices or post entries.
    cfg = { update: { arc: "off", models: "notify", choiceSetAt: "2027-01-02T00:00:00Z" } };
    await c.checkNow({ manual: false });
    await c.checkNow({ manual: true });
    await deliverNotices.flush();
    expect(site.requests).toContain(LATEST_URL);
    expect(site.requests).not.toContain(noticesUrl);
    expect(listWaiting()).toHaveLength(0);

    // Self-hosted arc=notify: fetches notices, delivers self-hosted notice (not hosted), unread, info-only, silent on phone/telegram.
    cfg = { update: { arc: "notify", models: "off", choiceSetAt: "2027-01-02T00:00:00Z" } };
    await c.checkNow({ manual: false });
    await deliverNotices.flush();
    expect(site.requests).toContain(noticesUrl);
    const waiting = listWaiting();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      question: "Maintenance window on Sunday",
      tagline: "Brief pause between 02:00 and 02:15 UTC.",
      expectReply: false,
      unread: true,
      source: { kind: "system", id: INBOX_NOTICE_SOURCE_ID, label: "Arc", installationWide: true },
    });
    expect(phoneNotified).toHaveLength(0);
    expect(telegramSends).toHaveLength(0);
    expect(webUiAlerts.length).toBeGreaterThan(0);
  });

  it("hosted reads notices by itself without an owner choice and filters by audience", async () => {
    const site = new FakeNoticesSite(privateKey);
    const noticesBody = JSON.stringify({
      schemaVersion: 1,
      notices: [
        makeNotice({ id: "2027-01-all", audience: "all", title: "For everyone" }),
        makeNotice({ id: "2027-01-hosted", audience: "hosted", title: "Hosted only" }),
        makeNotice({ id: "2027-01-sh-only", audience: "self-hosted", title: "Self-hosted only" }),
      ],
    });
    site.publish({ feedRevision: 11, noticesFile: { body: noticesBody } });

    const { coordinator: c, deliverNotices } = makeCoordinator({ site, getConfig: () => ({}), isHosted: true });
    await c.checkNow({ manual: false });
    await deliverNotices.flush();

    expect(
      listWaiting()
        .map((r) => r.question)
        .toSorted(),
    ).toEqual(["For everyone", "Hosted only"]);
  });

  it("missing, unreadable, HTTP-failing, or hash-mismatched notices never stop version or model reading", async () => {
    const site = new FakeNoticesSite(privateKey);
    const cfg: PlayerOneConfig = { update: { arc: "notify", models: "notify", choiceSetAt: "2027-01-02T00:00:00Z" } };
    const warnings: string[] = [];
    const { coordinator: c, deliverNotices } = makeCoordinator({
      site,
      getConfig: () => cfg,
      log: { info: () => {}, warn: (m) => warnings.push(m) },
    });

    // 1. Bad notices pointer in latest.json -> version and models still populate.
    site.publish({ feedRevision: 20, noticesPointer: { url: "https://evil.example/n.json", sha256: SAMPLE_SHA } });
    let status = await c.checkNow({ manual: false });
    await deliverNotices.flush();
    expect(status.lastError).toBeNull();
    expect(status.pendingArc?.version).toBe("4.2.0");
    expect(status.pendingModels).not.toBeNull();
    expect(listWaiting()).toHaveLength(0);

    // 2. Notices HTTP 500 -> version and models still green.
    site.publish({ feedRevision: 21, noticesFile: { body: "err", status: 500 } });
    status = await c.checkNow({ manual: false });
    await deliverNotices.flush();
    expect(status.lastError).toBeNull();
    expect(status.pendingArc?.version).toBe("4.2.0");
    expect(listWaiting()).toHaveLength(0);

    // 3. Notices hash mismatch -> refused, not cached, version and models still green.
    const body = JSON.stringify({ schemaVersion: 1, notices: [makeNotice({ id: "2027-01-tampered" })] });
    const url = `${FEED_ORIGIN}/notices/tampered.json`;
    site.publish({
      feedRevision: 22,
      noticesPointer: { url, sha256: "f".repeat(64) },
      noticesFile: { url, body },
    });
    status = await c.checkNow({ manual: false });
    await deliverNotices.flush();
    expect(status.lastError).toBeNull();
    expect(status.pendingArc?.version).toBe("4.2.0");
    expect(fs.existsSync(path.join(updatesDir, NOTICES_FILE))).toBe(false);
    expect(listWaiting()).toHaveLength(0);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("enforces setup date cutoff, UTC lastDay boundary, once-per-id across dismiss/restart, recall [], and retry on failed write", async () => {
    expect(readInstallationCreatedAtMs()).toBe(Date.parse(INSTALLED_AT));
    const notices: InboxNotice[] = [
      makeNotice({ id: "2026-12-before-setup", publishedAt: "2026-12-31T23:59:59Z", lastDay: "2027-02-01" }),
      makeNotice({ id: "2027-01-on-last-day", publishedAt: "2027-01-01T00:00:00Z", lastDay: "2027-01-10" }),
      makeNotice({ id: "2027-01-expired", publishedAt: "2027-01-02T00:00:00Z", lastDay: "2027-01-09" }),
    ] as InboxNotice[];

    // Exact lastDay UTC (23:59:59.999Z) delivers; before-setup and expired do not.
    const onLastDayEnd = Date.parse("2027-01-10T23:59:59.999Z");
    const deliverWarnings: string[] = [];
    const first = await deliverInboxNotices({
      notices,
      isHosted: false,
      nowMs: onLastDayEnd,
      log: { info: () => {}, warn: (m) => deliverWarnings.push(m) },
    });
    expect(deliverWarnings).toEqual([]);
    expect(first).toEqual(["2027-01-on-last-day"]);
    const waiting = listWaiting();
    expect(waiting).toHaveLength(1);

    // 1 ms past lastDay UTC does not deliver an undelivered notice.
    const pastLastDay = await deliverInboxNotices({
      notices: [
        makeNotice({
          id: "2027-01-just-missed",
          publishedAt: "2027-01-02T00:00:00Z",
          lastDay: "2027-01-10",
        }) as InboxNotice,
      ],
      isHosted: false,
      nowMs: Date.parse("2027-01-11T00:00:00.000Z"),
    });
    expect(pastLastDay).toEqual([]);

    // Dismiss stays gone across repeated checks and restarts.
    expect((await dismissOperatorRequest({ requestId: waiting[0].id, via: "web-ui", undoWindowMs: 0 })).ok).toBe(true);
    expect(listWaiting()).toHaveLength(0);
    const afterDismiss = await deliverInboxNotices({ notices, isHosted: false, nowMs: onLastDayEnd });
    expect(afterDismiss).toEqual([]);
    expect(listWaiting()).toHaveLength(0);

    // Unavailable setup timestamp fails closed.
    const noTimestamp = await deliverInboxNotices({
      notices: [makeNotice({ id: "2027-01-no-ts" }) as InboxNotice],
      isHosted: false,
      nowMs: NOW_MS,
      installedAtMs: () => null,
    });
    expect(noTimestamp).toEqual([]);

    // Failed Inbox write is NOT marked done and succeeds on retry (including via 304 cached notices).
    const site = new FakeNoticesSite(privateKey);
    const retryBody = JSON.stringify({
      schemaVersion: 1,
      notices: [makeNotice({ id: "2027-01-retry", title: "Retry notice" })],
    });
    const { noticesUrl } = site.publish({ feedRevision: 30, noticesFile: { body: retryBody } });
    let failOnce = true;
    const cfg: PlayerOneConfig = { update: { arc: "notify", models: "off", choiceSetAt: "2027-01-02T00:00:00Z" } };
    const { coordinator: c, deliverNotices } = makeCoordinator({
      site,
      getConfig: () => cfg,
      raise: async (p) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("simulated inbox write failure");
        }
        return await askOperator(p);
      },
    });
    await c.checkNow({ manual: false });
    await deliverNotices.flush();
    expect(listWaiting()).toHaveLength(0);
    const metaRow = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(`${INBOX_NOTICE_DELIVERED_META_PREFIX}2027-01-retry`);
    expect(metaRow).toBeUndefined();

    // Second check gets 304 on latest.json, reuses cached notices.json without refetching, and retries Inbox write.
    const reqCountBefore = site.requests.filter((u) => u === noticesUrl).length;
    await c.checkNow({ manual: false });
    await deliverNotices.flush();
    expect(site.requests.filter((u) => u === noticesUrl).length).toBe(reqCountBefore);
    expect(listWaiting().map((r) => r.question)).toEqual(["Retry notice"]);

    // Recalling all notices (`"notices": []`) keeps already-delivered entries intact and posts nothing new.
    site.publish({ feedRevision: 31, noticesFile: { body: JSON.stringify({ schemaVersion: 1, notices: [] }) } });
    await c.checkNow({ manual: false });
    await deliverNotices.flush();
    expect(listWaiting().map((r) => r.question)).toEqual(["Retry notice"]);
  });

  it("delivers hosted notices when model refresh is off or catalogue URL is overridden without altering model refresh behaviour", async () => {
    // 1. Hosted with PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off: delivers notices and fetches zero model files.
    const site = new FakeNoticesSite(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    const noticesBody = JSON.stringify({
      schemaVersion: 1,
      notices: [makeNotice({ id: "2027-01-hosted-env-off", audience: "hosted", title: "Hosted env off notice" })],
    });
    site.publish({ feedRevision: 40, modelsSources: sourcesAt(nextRev), noticesFile: { body: noticesBody } });

    const deliverA = createInboxNoticesDelivery();
    coordinator = createUpdatesCoordinator({
      fetch: site.fetch,
      env: { [UPDATES_URL_ENV]: LATEST_URL, [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      loadConfig: () => ({}),
      isHosted: () => true,
      installKind: () => "hosted",
      currentVersion: () => "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      now: () => NOW_MS,
      allowInVitest: true,
      onNotices: deliverA,
    });
    const statusA = await coordinator.checkNow({ manual: false });
    await deliverA.flush();
    expect(statusA.lastError).toBeNull();
    expect(statusA.policy.models).toBe("off");
    expect(currentCatalogue().revision).toBe(bundledCatalogue().revision);
    expect(site.requests.some((u) => u.startsWith(MODELS_INDEX_URL))).toBe(false);
    expect(listWaiting().map((r) => r.question)).toEqual(["Hosted env off notice"]);
    coordinator.stop();

    // 2. Hosted with PLAYER_ONE_MODEL_CATALOGUE_URL set (no PLAYER_ONE_UPDATES_URL): refreshes models from override
    //    AND reads notices from updates.1p.dev/latest.json without applying latest.json's model revision.
    const overrideSources = sourcesAt(bundledCatalogue().revision + 1);
    const overridePublished = buildPublishedCatalogue(overrideSources.index, overrideSources.files);
    const higherFeedSources = sourcesAt(bundledCatalogue().revision + 2);
    const higherPublished = buildPublishedCatalogue(higherFeedSources.index, higherFeedSources.files);
    const overrideNoticeBody = JSON.stringify({
      schemaVersion: 1,
      notices: [makeNotice({ id: "2027-01-hosted-override", audience: "all", title: "Hosted override notice" })],
    });
    const overrideNoticeSha = sha256Hex(overrideNoticeBody);
    const prodNoticeUrl = `https://updates.1p.dev/notices/${overrideNoticeSha.slice(0, 16)}.json`;
    const prodLatestBytes = JSON.stringify({
      schemaVersion: 1,
      revision: 41,
      publishedAt: "2027-01-05T10:00:00Z",
      arc: { version: "4.2.0", url: "https://updates.1p.dev/arc/4.2.0.aaaaaaaaaaaaaaaa.json", sha256: SAMPLE_SHA },
      models: {
        revision: higherFeedSources.index.revision,
        publishedAt: "2027-01-05T10:00:00Z",
        url: "https://models.1p.dev/models/index.json",
        sha256: sha256Hex(higherPublished.indexBytes),
        summary: "Higher feed models",
      },
      notices: { url: prodNoticeUrl, sha256: overrideNoticeSha },
    });
    const routes = new Map<string, string>([
      [MODELS_INDEX_URL, overridePublished.indexBytes],
      [`${MODELS_INDEX_URL}.sig`, site.sign(overridePublished.indexBytes)],
      [UPDATES_LATEST_URL, prodLatestBytes],
      [`${UPDATES_LATEST_URL}.sig`, site.sign(prodLatestBytes)],
      [prodNoticeUrl, overrideNoticeBody],
    ]);
    for (const p of overridePublished.providers) {
      routes.set(new URL(p.url, MODELS_INDEX_URL).toString(), p.bytes);
    }
    const overrideReqs: string[] = [];
    const overrideFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      overrideReqs.push(url);
      const body = routes.get(url);
      return Promise.resolve(
        body !== undefined ? new Response(body, { status: 200 }) : new Response("404", { status: 404 }),
      );
    };

    const deliverB = createInboxNoticesDelivery();
    coordinator = createUpdatesCoordinator({
      fetch: overrideFetch,
      env: { [MODEL_CATALOGUE_URL_ENV]: MODELS_INDEX_URL },
      loadConfig: () => ({}),
      isHosted: () => true,
      installKind: () => "hosted",
      currentVersion: () => "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      now: () => NOW_MS,
      allowInVitest: true,
      onNotices: deliverB,
    });
    const statusB = await coordinator.checkNow({ manual: true });
    await deliverB.flush();
    expect(statusB.lastError).toBeNull();
    expect(statusB.pendingModels).toBeNull();
    expect(currentCatalogue().revision).toBe(overrideSources.index.revision);
    expect(overrideReqs).toContain(MODELS_INDEX_URL);
    expect(overrideReqs).toContain(UPDATES_LATEST_URL);
    expect(overrideReqs.some((u) => u.startsWith("https://models.1p.dev/"))).toBe(false);
    expect(listWaiting().map((r) => r.question)).toContain("Hosted override notice");

    // Hosted previewModels and applyModels never pull models.1p.dev over the overridden catalogue.
    const hostedPreview = await coordinator.previewModels();
    expect(hostedPreview).toMatchObject({ ok: false, code: "no_pending_update" });
    const hostedApply = await coordinator.applyModels();
    expect(hostedApply).toMatchObject({ ok: false, code: "no_pending_update" });
    expect(overrideReqs.some((u) => u.startsWith("https://models.1p.dev/"))).toBe(false);
    expect(currentCatalogue().revision).toBe(overrideSources.index.revision);
    coordinator.stop();

    // 2b. When the overridden model catalogue fails, notices still deliver and lastError is preserved.
    const failingRoutes = new Map(routes);
    failingRoutes.delete(MODELS_INDEX_URL);
    const failOverrideNoticeBody = JSON.stringify({
      schemaVersion: 1,
      notices: [
        makeNotice({ id: "2027-01-hosted-override-err", audience: "hosted", title: "Notice despite override error" }),
      ],
    });
    const failOverrideSha = sha256Hex(failOverrideNoticeBody);
    const failOverrideUrl = `https://updates.1p.dev/notices/${failOverrideSha.slice(0, 16)}.json`;
    const failOverrideLatest = JSON.stringify({
      ...JSON.parse(prodLatestBytes),
      revision: 43,
      notices: { url: failOverrideUrl, sha256: failOverrideSha },
    });
    failingRoutes.set(UPDATES_LATEST_URL, failOverrideLatest);
    failingRoutes.set(`${UPDATES_LATEST_URL}.sig`, site.sign(failOverrideLatest));
    failingRoutes.set(failOverrideUrl, failOverrideNoticeBody);
    const deliverErr = createInboxNoticesDelivery();
    coordinator = createUpdatesCoordinator({
      fetch: (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = failingRoutes.get(url);
        return Promise.resolve(
          body !== undefined ? new Response(body, { status: 200 }) : new Response("err", { status: 500 }),
        );
      },
      env: { [MODEL_CATALOGUE_URL_ENV]: MODELS_INDEX_URL },
      loadConfig: () => ({}),
      isHosted: () => true,
      installKind: () => "hosted",
      currentVersion: () => "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      now: () => NOW_MS,
      allowInVitest: true,
      onNotices: deliverErr,
    });
    const statusErr = await coordinator.checkNow({ manual: false });
    await deliverErr.flush();
    expect(statusErr.lastError).not.toBeNull();
    expect(listWaiting().map((r) => r.question)).toContain("Notice despite override error");
    coordinator.stop();

    // 2c. When PLAYER_ONE_MODEL_CATALOGUE_URL is invalid, lastErrorKind is recorded AND notices still deliver.
    const invalidOverrideNoticeBody = JSON.stringify({
      schemaVersion: 1,
      notices: [
        makeNotice({ id: "2027-01-hosted-invalid-url", audience: "hosted", title: "Notice despite invalid override" }),
      ],
    });
    const invalidOverrideSha = sha256Hex(invalidOverrideNoticeBody);
    const invalidOverrideUrl = `https://updates.1p.dev/notices/${invalidOverrideSha.slice(0, 16)}.json`;
    const invalidOverrideLatest = JSON.stringify({
      ...JSON.parse(prodLatestBytes),
      revision: 44,
      notices: { url: invalidOverrideUrl, sha256: invalidOverrideSha },
    });
    failingRoutes.set(UPDATES_LATEST_URL, invalidOverrideLatest);
    failingRoutes.set(`${UPDATES_LATEST_URL}.sig`, site.sign(invalidOverrideLatest));
    failingRoutes.set(invalidOverrideUrl, invalidOverrideNoticeBody);
    const deliverInv = createInboxNoticesDelivery();
    coordinator = createUpdatesCoordinator({
      fetch: (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = failingRoutes.get(url);
        return Promise.resolve(
          body !== undefined ? new Response(body, { status: 200 }) : new Response("404", { status: 404 }),
        );
      },
      env: { [MODEL_CATALOGUE_URL_ENV]: "not-a-valid-url" },
      loadConfig: () => ({}),
      isHosted: () => true,
      installKind: () => "hosted",
      currentVersion: () => "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      now: () => NOW_MS,
      allowInVitest: true,
      onNotices: deliverInv,
    });
    const statusInv = await coordinator.checkNow({ manual: false });
    await deliverInv.flush();
    expect(statusInv.lastErrorKind).toBe("invalid");
    expect(listWaiting().map((r) => r.question)).toContain("Notice despite invalid override");
    coordinator.stop();

    // 3. Hosted with BOTH PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off and PLAYER_ONE_MODEL_CATALOGUE_URL set:
    //    zero model requests, still reads notices from updates.1p.dev.
    replaceCatalogue(bundledCatalogue());
    fs.rmSync(catalogueDir, { recursive: true, force: true });
    const bothReqs: string[] = [];
    const bothFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      bothReqs.push(url);
      const body = routes.get(url);
      return Promise.resolve(
        body !== undefined ? new Response(body, { status: 200 }) : new Response("404", { status: 404 }),
      );
    };
    const bothNoticeBody = JSON.stringify({
      schemaVersion: 1,
      notices: [makeNotice({ id: "2027-01-hosted-both-env", audience: "hosted", title: "Hosted both env notice" })],
    });
    const bothNoticeSha = sha256Hex(bothNoticeBody);
    const bothNoticeUrl = `https://updates.1p.dev/notices/${bothNoticeSha.slice(0, 16)}.json`;
    const bothLatest = JSON.stringify({
      ...JSON.parse(prodLatestBytes),
      revision: 45,
      notices: { url: bothNoticeUrl, sha256: bothNoticeSha },
    });
    routes.set(UPDATES_LATEST_URL, bothLatest);
    routes.set(`${UPDATES_LATEST_URL}.sig`, site.sign(bothLatest));
    routes.set(bothNoticeUrl, bothNoticeBody);

    const deliverC = createInboxNoticesDelivery();
    coordinator = createUpdatesCoordinator({
      fetch: bothFetch,
      env: { [MODEL_CATALOGUE_REFRESH_ENV]: "off", [MODEL_CATALOGUE_URL_ENV]: MODELS_INDEX_URL },
      loadConfig: () => ({}),
      isHosted: () => true,
      installKind: () => "hosted",
      currentVersion: () => "4.1.2",
      publicKey: () => publicKey,
      updatesDir: () => updatesDir,
      catalogueDir: () => catalogueDir,
      now: () => NOW_MS,
      allowInVitest: true,
      onNotices: deliverC,
    });
    await coordinator.checkNow({ manual: false });
    await deliverC.flush();
    expect(bothReqs.some((u) => u.startsWith(MODELS_INDEX_URL) || u.startsWith("https://models.1p.dev/"))).toBe(false);
    expect(currentCatalogue().revision).toBe(bundledCatalogue().revision);
    expect(listWaiting().map((r) => r.question)).toContain("Hosted both env notice");
  });

  it("delivers verified notices even when models auto-apply or arc-version.json fails", async () => {
    // 1. Hosted models auto-apply fails (models index HTTP 500) -> valid notices still delivered.
    const siteA = new FakeNoticesSite(privateKey);
    const noticesBodyA = JSON.stringify({
      schemaVersion: 1,
      notices: [makeNotice({ id: "2027-01-models-fail", audience: "hosted", title: "Notice despite models error" })],
    });
    siteA.publish({ feedRevision: 50, noticesFile: { body: noticesBodyA } });
    siteA.files.set(MODELS_INDEX_URL, { status: 500, body: "models down" });

    const { coordinator: cA, deliverNotices: dA } = makeCoordinator({
      site: siteA,
      getConfig: () => ({}),
      isHosted: true,
    });
    const stA = await cA.checkNow({ manual: false });
    await dA.flush();
    expect(stA.lastError).not.toBeNull();
    expect(listWaiting().map((r) => r.question)).toContain("Notice despite models error");
    cA.stop();

    // 2. Self-hosted arc-version.json fetch fails (HTTP 500) -> valid notices still delivered.
    const siteB = new FakeNoticesSite(privateKey);
    const noticesBodyB = JSON.stringify({
      schemaVersion: 1,
      notices: [makeNotice({ id: "2027-01-arc-fail", audience: "self-hosted", title: "Notice despite arc error" })],
    });
    siteB.publish({ feedRevision: 51, arcVersion: "4.3.0", noticesFile: { body: noticesBodyB } });
    for (const key of siteB.files.keys()) {
      if (key.includes("/arc/4.3.0.")) {
        siteB.files.set(key, { status: 500, body: "arc metadata down" });
      }
    }
    const cfg: PlayerOneConfig = { update: { arc: "notify", models: "off", choiceSetAt: "2027-01-02T00:00:00Z" } };
    const { coordinator: cB, deliverNotices: dB } = makeCoordinator({ site: siteB, getConfig: () => cfg });
    const stB = await cB.checkNow({ manual: false });
    await dB.flush();
    expect(stB.lastError).not.toBeNull();
    expect(listWaiting().map((r) => r.question)).toContain("Notice despite arc error");
  });

  it("preserves literal backslash sequences in stored Inbox question, tagline, and context through askOperator", async () => {
    const notice = makeNotice({
      id: "2027-01-literal-escapes",
      title: "Path C:\\new\\tab",
      line: "Keep C:\\new\\tab literal",
      text: "Literal \\n    indented and \\t tab stays text",
      links: [{ label: "Docs", url: "https://1p.dev/docs" }],
    }) as InboxNotice;

    const delivered = await deliverInboxNotices({ notices: [notice], isHosted: false, nowMs: NOW_MS });
    expect(delivered).toEqual(["2027-01-literal-escapes"]);
    const stored = listWaiting()[0];
    expect(stored.question).toBe("Path C:\\new\\tab");
    expect(stored.tagline).toBe("Keep C:\\new\\tab literal");
    expect(stored.context).toContain("\\\\n    indented");
    expect(stored.context).toContain("\\\\t tab");
    expect(stored.context).not.toContain("\n    indented");
  });

  it("enforces HTTP maxBytes, refuses off-allowlist redirects, honours arc notify->off after caching, and keeps dismissals across full DB reopen", async () => {
    // 1. Streaming HTTP maxBytes rejects oversize notices.json at fetch time.
    const oversize = "x".repeat(MAX_NOTICES_FILE_BYTES + 1024);
    const oversizeUrl = `${FEED_ORIGIN}/notices/oversize.json`;
    const oversizeWarnings: string[] = [];
    const oversizeRes = await loadVerifiedNotices({
      pointer: { url: oversizeUrl, sha256: sha256Hex(oversize) },
      dir: updatesDir,
      allowOrigin: FEED_ORIGIN,
      fetch: () => Promise.resolve(new Response(oversize, { status: 200 })),
      warn: (m) => oversizeWarnings.push(m),
    });
    expect(oversizeRes).toBeNull();
    expect(oversizeWarnings.some((w) => w.includes(`exceeds maximum allowed size of ${MAX_NOTICES_FILE_BYTES}`))).toBe(
      true,
    );

    // 2. Off-allowlist HTTP redirect on notices.json is refused.
    const redirectWarnings: string[] = [];
    const redirectRes = await loadVerifiedNotices({
      pointer: { url: `${FEED_ORIGIN}/notices/redir.json`, sha256: SAMPLE_SHA },
      dir: updatesDir,
      allowOrigin: FEED_ORIGIN,
      fetch: () =>
        Promise.resolve(new Response(null, { status: 302, headers: { location: "https://evil.example/n.json" } })),
      warn: (m) => redirectWarnings.push(m),
    });
    expect(redirectRes).toBeNull();
    expect(redirectWarnings.some((w) => w.includes("Refused redirect:"))).toBe(true);

    // 3. Switching self-hosted arc from notify back to off after caching stops new notices while keeping delivered ones.
    const site = new FakeNoticesSite(privateKey);
    const bodyOne = JSON.stringify({
      schemaVersion: 1,
      notices: [makeNotice({ id: "2027-01-before-off", title: "Before turning off" })],
    });
    site.publish({ feedRevision: 60, noticesFile: { body: bodyOne } });
    let cfg: PlayerOneConfig = { update: { arc: "notify", models: "notify", choiceSetAt: "2027-01-02T00:00:00Z" } };
    const { coordinator: c1, deliverNotices: d1 } = makeCoordinator({ site, getConfig: () => cfg });
    await c1.checkNow({ manual: false });
    await d1.flush();
    expect(listWaiting().map((r) => r.question)).toEqual(["Before turning off"]);

    cfg = { update: { arc: "off", models: "notify", choiceSetAt: "2027-01-02T00:00:00Z" } };
    const bodyTwo = JSON.stringify({
      schemaVersion: 1,
      notices: [
        makeNotice({ id: "2027-01-before-off", title: "Before turning off" }),
        makeNotice({ id: "2027-01-after-off", title: "After turning off" }),
      ],
    });
    const { noticesUrl: urlTwo } = site.publish({ feedRevision: 61, noticesFile: { body: bodyTwo } });
    await c1.checkNow({ manual: false });
    await d1.flush();
    expect(site.requests.includes(urlTwo!)).toBe(false);
    expect(listWaiting().map((r) => r.question)).toEqual(["Before turning off"]);

    // 4. Dismiss, then close and reopen both DBs with a fresh coordinator and delivery queue: stays gone.
    const waitingId = listWaiting()[0].id;
    expect((await dismissOperatorRequest({ requestId: waitingId, via: "web-ui", undoWindowMs: 0 })).ok).toBe(true);
    c1.stop();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(orchFile);
    setPlayerOneDbPathForTests(dbFile);
    getPlayerOneDb();

    cfg = { update: { arc: "notify", models: "off", choiceSetAt: "2027-01-02T00:00:00Z" } };
    const { coordinator: c2, deliverNotices: d2 } = makeCoordinator({ site, getConfig: () => cfg });
    await c2.checkNow({ manual: false });
    await d2.flush();
    expect(listWaiting().map((r) => r.question)).toEqual(["After turning off"]);
  });
});

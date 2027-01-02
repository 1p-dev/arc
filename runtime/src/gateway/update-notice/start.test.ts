/** Owner Inbox update notice: upgraded installs only, silent on new installs, no phone push, non-fatal. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryInboxView } from "../../channels/operator/inbox-query.js";
import {
  cancelOperatorRequest,
  clearOperatorChannelAdapters,
  markOperatorNoticesRead,
  type OperatorOutboundSender,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../channels/operator/registry.js";
import { addChannel } from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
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
} from "../../notifications/index.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  ORCHESTRATION_STORE_VERSION,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  migratePlayerOneDb,
  PLAYER_ONE_DB_SCHEMA_VERSION,
  RELEASE_421_UPDATE_NOTICE_META_KEY,
  RELEASE_426_UPDATE_NOTICE_META_KEY,
  RELEASE_UPDATE_NOTICE_META_KEY,
  RIBBON_UPDATE_NOTICE_META_KEY,
} from "../../player-one-db/schema.js";
import {
  buildUpdateNoticeEntry,
  postUpdateNoticeOnce,
  raiseUpdateNoticeEntry,
  RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY,
  RELEASE_421_UPDATE_NOTICE_ENTRY,
  RELEASE_421_UPDATE_NOTICE_INTRODUCED_IN,
  RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY,
  RELEASE_426_UPDATE_NOTICE_ENTRY,
  RELEASE_426_UPDATE_NOTICE_INTRODUCED_IN,
  startUpdateNotice,
  UPDATE_NOTICE_DEDUPE_KEY,
} from "./start.js";

type PhoneNotified = Parameters<PhoneNotificationPort["notify"]>[0];

describe("owner Inbox update notice", () => {
  let root = "";
  let dbFile = "";
  let orchFile = "";
  let browserConnected = false;
  let webUiAlerts: WebUiAlertPayload[] = [];
  let phoneNotified: PhoneNotified[] = [];
  let telegramSends: Array<Parameters<OperatorOutboundSender>[0]> = [];

  function seedOperatorWithPhoneAndTelegram(): string {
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
      routing: {
        urgent: allChannels,
        normal: allChannels,
        low: allChannels,
      },
    });
    switchContactMode({ contactId: card.id, modeId: mode.id });
    return card.id;
  }

  /**
   * Simulate an install that ran 4.0.81 before updating: `1p.db` already holds
   * `schema_version` (identical to this build) and does not hold this notice's
   * `player_one_meta` marker yet.
   */
  function seedUpgradedFrom4081(): void {
    const db = getPlayerOneDb();
    db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(RELEASE_UPDATE_NOTICE_META_KEY);
    closePlayerOneDb();
    // Re-open under this build: previousSchemaVersion > 0, so the marker stays absent.
    getPlayerOneDb();
  }

  function readMeta(key: string): string | undefined {
    const row = getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as
      | { value?: string }
      | undefined;
    return row?.value;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "update-notice-"));
    dbFile = path.join(root, "1p.db");
    orchFile = path.join(root, "orchestration.db");
    browserConnected = false;
    webUiAlerts = [];
    phoneNotified = [];
    telegramSends = [];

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
        hasConnectedBrowser: () => browserConnected,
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
    stopOperatorDeadlineTimer();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("posts one owner-only unread info entry with links and no phone notification on an upgrade from 4.0.81", async () => {
    const ownerCardId = seedOperatorWithPhoneAndTelegram();
    seedUpgradedFrom4081();
    browserConnected = true;

    const posted = await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry });
    expect(posted).toBe(true);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();

    // No phone push and no external channel delivery, even when the active mode routes every level there.
    expect(phoneNotified).toEqual([]);
    expect(telegramSends).toEqual([]);
    expect(webUiAlerts).toHaveLength(1);

    const mine = queryInboxView({ view: "waiting", recipient: "mine" });
    expect(mine.requests).toHaveLength(1);
    const entry = mine.requests[0];
    expect(entry).toMatchObject({
      question: "Arc was updated to 4.1.2: please check two pages",
      expectReply: false,
      unread: true,
      status: "pending",
      inboxKind: "notice",
      recipientContactId: ownerCardId,
      source: { kind: "system", id: "arc-update", label: "Arc", installationWide: true },
    });
    expect(entry?.context).toBe(
      [
        "This is also a security update. Two things only you can check:",
        "- [Admin, Security, Devices](/admin/devices): remove any device you don't recognise.",
        "- [Admin, AI Providers, Harnesses](/admin/harnesses?tab=harnesses): " +
          "reporting and claude.ai connectors should be off, unless you turned them on.",
        "",
        "New: the Fast switch in a chat now works, on models that have a fast mode " +
          "(Claude needs an API key for it). It costs more, or uses up your plan faster.",
      ].join("\n"),
    );
    expect(entry?.tags).toContain("recipient:operator");
    expect(entry?.tags).toContain("kind:notice");
    expect(entry?.tags).toContain("scope:installation");
    expect(entry?.tags).not.toContain("recipient:other");
    expect(entry?.tags).not.toContain("channel:push");

    // Visible in any real project's Inbox, absent from other recipients and pretend projects.
    expect(queryInboxView({ view: "waiting", recipient: "mine", projectId: "project-1" }).requests).toHaveLength(1);
    expect(queryInboxView({ view: "waiting", recipient: "others" }).requests).toHaveLength(0);
    expect(
      queryInboxView({ view: "waiting", recipient: "mine", projectId: "pretend-1", includePretend: true }).requests,
    ).toHaveLength(0);
  });

  it("does not post again after a restart, even after the owner reads or dismisses the entry", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedUpgradedFrom4081();

    expect(await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry })).toBe(true);
    const [first] = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    if (!first) {
      throw new Error("expected first update notice entry");
    }

    // Simulate a restart right away.
    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);

    // Owner reads and settles the entry, then restarts again: still never re-posted.
    markOperatorNoticesRead([first.id]);
    await cancelOperatorRequest({
      requestId: first.id,
      reason: "cancelled_by_operator",
      notifyReplyTarget: false,
    });
    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
    expect(queryInboxView({ view: "history", recipient: "mine" }).requests).toHaveLength(1);
  });

  it("posts nothing on a brand-new install, including after a restart", async () => {
    seedOperatorWithPhoneAndTelegram();
    // Fresh 1p.db creation stamps the marker immediately.
    getPlayerOneDb();
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();

    expect(await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Restart of the new install still posts nothing.
    closePlayerOneDb();
    getPlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
  });

  it("reads the running version from the runtime environment and handles unstamped dev versions", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedUpgradedFrom4081();
    vi.stubEnv("PLAYER_ONE_VERSION", "4.1.2-beta.1");

    expect(await postUpdateNoticeOnce({ raise: raiseUpdateNoticeEntry })).toBe(true);
    const [entry] = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(entry?.question).toBe("Arc was updated to 4.1.2-beta.1: please check two pages");

    expect(buildUpdateNoticeEntry("0.0.0").question).toBe("Arc was updated: please check two pages");
    expect(buildUpdateNoticeEntry("unknown").question).toBe("Arc was updated: please check two pages");
  });

  it("keeps 1p.db schema_version and orchestration.db store_version unchanged for rollback to 4.0.81", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedUpgradedFrom4081();

    await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry });

    expect(readMeta("schema_version")).toBe(String(PLAYER_ONE_DB_SCHEMA_VERSION));
    const storeVersionRow = getOrchestrationDb().prepare("SELECT value FROM meta WHERE key = 'store_version'").get() as
      | { value: string }
      | undefined;
    if (!storeVersionRow) {
      throw new Error("expected orchestration.db store_version");
    }
    expect(JSON.parse(storeVersionRow.value)).toMatchObject({ version: ORCHESTRATION_STORE_VERSION });

    // Re-running migration on the same DB after rollback stays clean and leaves the entry in place.
    migratePlayerOneDb(getPlayerOneDb());
    const stored = getOrchestrationDb()
      .prepare(
        "SELECT question, status, expectsReply, noticeUnread, dedupeKey FROM operator_requests WHERE dedupeKey = ?",
      )
      .get(UPDATE_NOTICE_DEDUPE_KEY) as
      | { question: string; status: string; expectsReply: number; noticeUnread: number; dedupeKey: string }
      | undefined;
    expect(stored).toEqual({
      question: "Arc was updated to 4.1.2: please check two pages",
      status: "pending",
      expectsReply: 0,
      noticeUnread: 1,
      dedupeKey: UPDATE_NOTICE_DEDUPE_KEY,
    });
  });

  it("deduplicates cleanly if the entry was written before the player_one_meta mark landed", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedUpgradedFrom4081();

    await raiseUpdateNoticeEntry(buildUpdateNoticeEntry("4.1.2"), UPDATE_NOTICE_DEDUPE_KEY);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeUndefined();

    expect(await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);
    expect(phoneNotified).toEqual([]);
  });

  it("never throws or stops startup when writing the entry fails, and retries on the next start", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedUpgradedFrom4081();

    const errors: unknown[] = [];
    let resolveError: (() => void) | undefined;
    const errorSeen = new Promise<void>((resolve) => {
      resolveError = resolve;
    });

    const stopFailed = startUpdateNotice({
      delayMs: 0,
      deps: {
        version: "4.1.2",
        raise: () => Promise.reject(new Error("orchestration.db locked")),
      },
      onError: (err) => {
        errors.push(err);
        resolveError?.();
      },
    });
    await errorSeen;
    stopFailed();

    expect(errors).toHaveLength(1);
    expect(errors[0] instanceof Error ? errors[0].message : String(errors[0])).toContain("orchestration.db locked");
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Next boot succeeds and writes the entry once.
    expect(await postUpdateNoticeOnce({ version: "4.1.2", raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);
  });

  it("does not write if stopped before its timer fires", async () => {
    seedUpgradedFrom4081();
    const raise = vi.fn(() => Promise.resolve());
    const stop = startUpdateNotice({ delayMs: 50, deps: { version: "4.1.2", raise } });
    stop();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(raise).not.toHaveBeenCalled();
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeUndefined();
  });

  function seedInstallMissingKeys(keys: readonly string[]): void {
    const db = getPlayerOneDb();
    for (const key of keys) {
      db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(key);
    }
    closePlayerOneDb();
    // Re-open under this build: previousSchemaVersion > 0, so deleted markers stay absent.
    getPlayerOneDb();
  }

  const EXPECTED_426_QUESTION = "Arc 4.2.6: what changes for you";
  const EXPECTED_426_CONTEXT = [
    "**The bar on the left** now has two parts. At the top: your project, Chats, Inbox and whatever you add with +. At the bottom: Dashboard, Settings and your picture. Drag an entry to move it, also from one part to the other. On a phone, hold it to see its menu.",
    "",
    "**Manage has moved into Settings,** the cog on the bar, together with Flows, Jobs and Admin. Your picture opens your account, with usage, devices, theme and Log out. If you use Compact Sidebar, Manage is still there too.",
    "",
    '**Names and pictures:** right-click a chat or project on the bar, or hold it on a phone, and choose "Name and picture".',
    "",
    "**Dictation** gets words around a pause right more often. What you dictate is now sent by itself after a short pause, unless you had switched that off. To change it, open Voice options and use Auto send. With your own OpenAI, xAI or Deepgram key, dictation costs about twice as much as before.",
  ].join("\n");

  it("posts the 4.2.1 notice once on an install upgraded from 4.2.0", async () => {
    const ownerCardId = seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_421_UPDATE_NOTICE_META_KEY]);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RIBBON_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(RELEASE_421_UPDATE_NOTICE_INTRODUCED_IN).toBe("4.2.1");
    expect(RELEASE_421_UPDATE_NOTICE_ENTRY.question.trim().length).toBeGreaterThan(0);
    expect(RELEASE_421_UPDATE_NOTICE_ENTRY.context.trim().length).toBeGreaterThan(0);
    browserConnected = true;

    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();

    expect(phoneNotified).toEqual([]);
    expect(telegramSends).toEqual([]);
    expect(webUiAlerts).toHaveLength(1);

    const mine = queryInboxView({ view: "waiting", recipient: "mine" });
    expect(mine.requests).toHaveLength(1);
    const entry = mine.requests[0];
    expect(entry).toMatchObject({
      question: RELEASE_421_UPDATE_NOTICE_ENTRY.question,
      context: RELEASE_421_UPDATE_NOTICE_ENTRY.context,
      expectReply: false,
      unread: true,
      status: "pending",
      inboxKind: "notice",
      recipientContactId: ownerCardId,
      source: { kind: "system", id: "arc-update", label: "Arc", installationWide: true },
    });
    expect(entry?.tags).toContain("recipient:operator");
    expect(entry?.tags).toContain("kind:notice");
    expect(entry?.tags).toContain("scope:installation");
    expect(entry?.tags).not.toContain("recipient:other");
    expect(entry?.tags).not.toContain("channel:push");

    expect(queryInboxView({ view: "waiting", recipient: "mine", projectId: "project-1" }).requests).toHaveLength(1);
    expect(queryInboxView({ view: "waiting", recipient: "others" }).requests).toHaveLength(0);
    expect(
      queryInboxView({ view: "waiting", recipient: "mine", projectId: "pretend-1", includePretend: true }).requests,
    ).toHaveLength(0);

    // Second start posts nothing, including after restart and after dismissal.
    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);

    if (!entry) {
      throw new Error("expected 4.2.1 notice entry");
    }
    markOperatorNoticesRead([entry.id]);
    await cancelOperatorRequest({
      requestId: entry.id,
      reason: "cancelled_by_operator",
      notifyReplyTarget: false,
    });
    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
    expect(queryInboxView({ view: "history", recipient: "mine" }).requests).toHaveLength(1);
  });

  it("never posts the 4.2.1 notice on a brand-new install, including after a restart", async () => {
    seedOperatorWithPhoneAndTelegram();
    getPlayerOneDb();
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RIBBON_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();

    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    closePlayerOneDb();
    getPlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
  });

  it("posts both the release notice and the 4.2.1 notice once each when an install skips 4.1", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_UPDATE_NOTICE_META_KEY, RELEASE_421_UPDATE_NOTICE_META_KEY]);

    const raisedKeys: string[] = [];
    const raisedQuestions: string[] = [];
    const posted = await postUpdateNoticeOnce({
      version: "4.2.1",
      raise: async (entry, dedupeKey) => {
        raisedKeys.push(dedupeKey);
        raisedQuestions.push(entry.question);
        await raiseUpdateNoticeEntry(entry, dedupeKey);
      },
    });
    expect(posted).toBe(true);
    expect(raisedKeys).toEqual([UPDATE_NOTICE_DEDUPE_KEY, RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY]);
    expect(raisedQuestions).toEqual([
      "Arc was updated to 4.2.1: please check two pages",
      RELEASE_421_UPDATE_NOTICE_ENTRY.question,
    ]);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();

    const orderedInDb = getOrchestrationDb()
      .prepare("SELECT dedupeKey, question FROM operator_requests ORDER BY rowid ASC")
      .all() as Array<{ dedupeKey: string; question: string }>;
    expect(orderedInDb).toEqual([
      { dedupeKey: UPDATE_NOTICE_DEDUPE_KEY, question: "Arc was updated to 4.2.1: please check two pages" },
      { dedupeKey: RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY, question: RELEASE_421_UPDATE_NOTICE_ENTRY.question },
    ]);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
    expect(phoneNotified).toEqual([]);

    // A second start posts nothing.
    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
  });

  it("gates the 4.2.1 notice by introducedIn and reads the running version from the runtime environment", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_421_UPDATE_NOTICE_META_KEY]);

    // Older release stamps (both explicit and from PLAYER_ONE_VERSION) never post or mark the 4.2.1 notice.
    expect(await postUpdateNoticeOnce({ version: "4.1.4", raise: raiseUpdateNoticeEntry })).toBe(false);
    vi.stubEnv("PLAYER_ONE_VERSION", "4.2.0");
    expect(await postUpdateNoticeOnce({ raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Updating to 4.2.1 (read via resolveRuntimeServiceVersion from PLAYER_ONE_VERSION) triggers it once.
    vi.stubEnv("PLAYER_ONE_VERSION", "4.2.1");
    expect(await postUpdateNoticeOnce({ raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);
    vi.unstubAllEnvs();

    // Release tags, prereleases, newer releases, and unstamped/dev builds satisfy introducedIn 4.2.1.
    for (const candidate of [
      "v4.2.1",
      "4.2.1-beta.1",
      "4.2.2",
      "4.2.3",
      "",
      "unknown",
      "0.0.0",
      "0.0.0-dev.202612290800+abcdef0",
      "4.2.0-dev.202612290800.abcdef0",
    ]) {
      seedInstallMissingKeys([RELEASE_421_UPDATE_NOTICE_META_KEY]);
      const raised: string[] = [];
      expect(
        await postUpdateNoticeOnce({
          version: candidate,
          raise: (_entry, dedupeKey) => {
            raised.push(dedupeKey);
            return Promise.resolve();
          },
        }),
      ).toBe(true);
      expect(raised).toEqual([RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY]);
    }
  });

  it("posts only the release notice on a 4.2.0 boot, leaving the 4.2.1 mark unset so 4.2.1 posts later", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_UPDATE_NOTICE_META_KEY, RELEASE_421_UPDATE_NOTICE_META_KEY]);

    const raisedOn420: string[] = [];
    expect(
      await postUpdateNoticeOnce({
        version: "4.2.0",
        raise: async (entry, dedupeKey) => {
          raisedOn420.push(dedupeKey);
          await raiseUpdateNoticeEntry(entry, dedupeKey);
        },
      }),
    ).toBe(true);
    expect(raisedOn420).toEqual([UPDATE_NOTICE_DEDUPE_KEY]);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);

    // Updating later to 4.2.1 posts only the 4.2.1 notice once, without re-posting the release notice.
    closePlayerOneDb();
    const raisedOn421: string[] = [];
    expect(
      await postUpdateNoticeOnce({
        version: "4.2.1",
        raise: async (entry, dedupeKey) => {
          raisedOn421.push(dedupeKey);
          await raiseUpdateNoticeEntry(entry, dedupeKey);
        },
      }),
    ).toBe(true);
    expect(raisedOn421).toEqual([RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY]);
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
    expect(phoneNotified).toEqual([]);

    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
  });

  it("retries a failed 4.2.1 notice on the next boot without re-posting notices that already succeeded", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_UPDATE_NOTICE_META_KEY, RELEASE_421_UPDATE_NOTICE_META_KEY]);

    const errors: unknown[] = [];
    let resolveError: (() => void) | undefined;
    const errorSeen = new Promise<void>((resolve) => {
      resolveError = resolve;
    });
    const stop = startUpdateNotice({
      delayMs: 0,
      deps: {
        version: "4.2.1",
        raise: async (entry, dedupeKey) => {
          if (dedupeKey === RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY) {
            throw new Error("4.2.1 notice failed");
          }
          await raiseUpdateNoticeEntry(entry, dedupeKey);
        },
      },
      onError: (err) => {
        errors.push(err);
        resolveError?.();
      },
    });
    await errorSeen;
    stop();

    expect(errors).toHaveLength(1);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    const afterFirst = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]?.question).toBe("Arc was updated to 4.2.1: please check two pages");

    // Next boot retries only the 4.2.1 notice and does not re-post the release notice.
    closePlayerOneDb();
    const retriedKeys: string[] = [];
    expect(
      await postUpdateNoticeOnce({
        version: "4.2.1",
        raise: async (entry, dedupeKey) => {
          retriedKeys.push(dedupeKey);
          await raiseUpdateNoticeEntry(entry, dedupeKey);
        },
      }),
    ).toBe(true);
    expect(retriedKeys).toEqual([RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY]);
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
    expect(phoneNotified).toEqual([]);
  });

  it("deduplicates the 4.2.1 notice across a restart between posting and marking and stays silent after rollback", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_421_UPDATE_NOTICE_META_KEY]);

    await raiseUpdateNoticeEntry(RELEASE_421_UPDATE_NOTICE_ENTRY, RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY);
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeUndefined();

    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);

    // Rollback keeps schema_version unchanged and leaves unknown meta keys intact; upgrading again posts nothing.
    expect(readMeta("schema_version")).toBe(String(PLAYER_ONE_DB_SCHEMA_VERSION));
    closePlayerOneDb();
    migratePlayerOneDb(getPlayerOneDb());
    expect(await postUpdateNoticeOnce({ version: "4.2.1", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);
    expect(phoneNotified).toEqual([]);
  });

  it("posts the 4.2.6 notice once with exact words on an install upgraded from 4.2.5 and never repeats it", async () => {
    const ownerCardId = seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_426_UPDATE_NOTICE_META_KEY]);
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RIBBON_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    expect(RELEASE_426_UPDATE_NOTICE_INTRODUCED_IN).toBe("4.2.6");
    browserConnected = true;

    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();

    expect(phoneNotified).toEqual([]);
    expect(telegramSends).toEqual([]);
    expect(webUiAlerts).toHaveLength(1);

    const mine = queryInboxView({ view: "waiting", recipient: "mine" });
    expect(mine.requests).toHaveLength(1);
    const entry = mine.requests[0];
    expect(entry).toMatchObject({
      question: EXPECTED_426_QUESTION,
      context: EXPECTED_426_CONTEXT,
      expectReply: false,
      unread: true,
      status: "pending",
      inboxKind: "notice",
      recipientContactId: ownerCardId,
      source: { kind: "system", id: "arc-update", label: "Arc", installationWide: true },
    });
    expect(entry?.tags).toContain("recipient:operator");
    expect(entry?.tags).toContain("kind:notice");
    expect(entry?.tags).toContain("scope:installation");
    expect(entry?.tags).not.toContain("recipient:other");
    expect(entry?.tags).not.toContain("channel:push");

    expect(queryInboxView({ view: "waiting", recipient: "mine", projectId: "project-1" }).requests).toHaveLength(1);
    expect(queryInboxView({ view: "waiting", recipient: "others" }).requests).toHaveLength(0);
    expect(
      queryInboxView({ view: "waiting", recipient: "mine", projectId: "pretend-1", includePretend: true }).requests,
    ).toHaveLength(0);

    // Starting 4.2.6 again does not post a second time, including after restart and after dismissal.
    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);

    if (!entry) {
      throw new Error("expected 4.2.6 notice entry");
    }
    markOperatorNoticesRead([entry.id]);
    await cancelOperatorRequest({
      requestId: entry.id,
      reason: "cancelled_by_operator",
      notifyReplyTarget: false,
    });
    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
    expect(queryInboxView({ view: "history", recipient: "mine" }).requests).toHaveLength(1);
  });

  it("never posts the 4.2.6 notice on a fresh installation of 4.2.6, including after a restart", async () => {
    seedOperatorWithPhoneAndTelegram();
    getPlayerOneDb();
    expect(readMeta(RELEASE_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RIBBON_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();

    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    closePlayerOneDb();
    getPlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);
  });

  it("raises 4.2.6 and older active notices on an upgrade from 4.1 straight to 4.2.6, without raising the retired ribbon notice", async () => {
    seedOperatorWithPhoneAndTelegram();
    // An install running 4.1 already marked the 4.1 release notice and has none of the later marks.
    seedInstallMissingKeys([
      RIBBON_UPDATE_NOTICE_META_KEY,
      RELEASE_421_UPDATE_NOTICE_META_KEY,
      RELEASE_426_UPDATE_NOTICE_META_KEY,
    ]);

    const raisedKeys: string[] = [];
    const raisedQuestions: string[] = [];
    expect(
      await postUpdateNoticeOnce({
        version: "4.2.6",
        raise: async (entry, dedupeKey) => {
          raisedKeys.push(dedupeKey);
          raisedQuestions.push(entry.question);
          await raiseUpdateNoticeEntry(entry, dedupeKey);
        },
      }),
    ).toBe(true);
    expect(raisedKeys).toEqual([RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY, RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY]);
    expect(raisedQuestions).toEqual([RELEASE_421_UPDATE_NOTICE_ENTRY.question, EXPECTED_426_QUESTION]);
    expect(raisedQuestions).not.toContain("Arc has a new look");
    expect(readMeta(RIBBON_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();

    const orderedInDb = getOrchestrationDb()
      .prepare("SELECT dedupeKey, question FROM operator_requests ORDER BY rowid ASC")
      .all() as Array<{ dedupeKey: string; question: string }>;
    expect(orderedInDb).toEqual([
      { dedupeKey: RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY, question: RELEASE_421_UPDATE_NOTICE_ENTRY.question },
      { dedupeKey: RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY, question: EXPECTED_426_QUESTION },
    ]);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
    expect(phoneNotified).toEqual([]);

    // Second start posts nothing.
    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
  });

  it("raises the 4.0, 4.2.1, and 4.2.6 notices without the retired ribbon notice on an install missing all marks", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([
      RELEASE_UPDATE_NOTICE_META_KEY,
      RIBBON_UPDATE_NOTICE_META_KEY,
      RELEASE_421_UPDATE_NOTICE_META_KEY,
      RELEASE_426_UPDATE_NOTICE_META_KEY,
    ]);

    const raisedKeys: string[] = [];
    const raisedQuestions: string[] = [];
    expect(
      await postUpdateNoticeOnce({
        version: "4.2.6",
        raise: async (entry, dedupeKey) => {
          raisedKeys.push(dedupeKey);
          raisedQuestions.push(entry.question);
          await raiseUpdateNoticeEntry(entry, dedupeKey);
        },
      }),
    ).toBe(true);
    expect(raisedKeys).toEqual([
      UPDATE_NOTICE_DEDUPE_KEY,
      RELEASE_421_UPDATE_NOTICE_DEDUPE_KEY,
      RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY,
    ]);
    expect(raisedQuestions).toEqual([
      "Arc was updated to 4.2.6: please check two pages",
      RELEASE_421_UPDATE_NOTICE_ENTRY.question,
      EXPECTED_426_QUESTION,
    ]);
    expect(readMeta(RIBBON_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(3);
  });

  it("keeps an existing retired ribbon notice entry and meta key intact when upgrading to 4.2.6", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_426_UPDATE_NOTICE_META_KEY]);
    const existingRibbonMark = readMeta(RIBBON_UPDATE_NOTICE_META_KEY);
    expect(existingRibbonMark).toBeDefined();

    await raiseUpdateNoticeEntry(
      { question: "Arc has a new look", context: "Existing notice text." },
      RIBBON_UPDATE_NOTICE_META_KEY,
    );

    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RIBBON_UPDATE_NOTICE_META_KEY)).toBe(existingRibbonMark);
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();

    const stored = getOrchestrationDb()
      .prepare("SELECT dedupeKey, question FROM operator_requests ORDER BY rowid ASC")
      .all() as Array<{ dedupeKey: string; question: string }>;
    expect(stored).toEqual([
      { dedupeKey: RIBBON_UPDATE_NOTICE_META_KEY, question: "Arc has a new look" },
      { dedupeKey: RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY, question: EXPECTED_426_QUESTION },
    ]);
  });

  it("does not raise the 4.2.6 notice on version 4.2.5 and gates by introducedIn", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_426_UPDATE_NOTICE_META_KEY]);

    expect(await postUpdateNoticeOnce({ version: "4.2.5", raise: raiseUpdateNoticeEntry })).toBe(false);
    vi.stubEnv("PLAYER_ONE_VERSION", "4.2.5");
    expect(await postUpdateNoticeOnce({ raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeUndefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(0);

    // Updating to 4.2.6 via PLAYER_ONE_VERSION triggers it once.
    vi.stubEnv("PLAYER_ONE_VERSION", "4.2.6");
    expect(await postUpdateNoticeOnce({ raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);
    vi.unstubAllEnvs();

    for (const candidate of [
      "v4.2.6",
      "4.2.6-beta.1",
      "4.2.7",
      "",
      "unknown",
      "0.0.0",
      "0.0.0-dev.202701011200+abcdef0",
      "4.2.5-dev.202701011200.abcdef0",
    ]) {
      seedInstallMissingKeys([RELEASE_426_UPDATE_NOTICE_META_KEY]);
      const raised: string[] = [];
      expect(
        await postUpdateNoticeOnce({
          version: candidate,
          raise: (_entry, dedupeKey) => {
            raised.push(dedupeKey);
            return Promise.resolve();
          },
        }),
      ).toBe(true);
      expect(raised).toEqual([RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY]);
    }
  });

  it("retries a failed 4.2.6 notice on the next boot without re-posting earlier notices", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_421_UPDATE_NOTICE_META_KEY, RELEASE_426_UPDATE_NOTICE_META_KEY]);

    const errors: unknown[] = [];
    let resolveError: (() => void) | undefined;
    const errorSeen = new Promise<void>((resolve) => {
      resolveError = resolve;
    });
    const stop = startUpdateNotice({
      delayMs: 0,
      deps: {
        version: "4.2.6",
        raise: async (entry, dedupeKey) => {
          if (dedupeKey === RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY) {
            throw new Error("4.2.6 notice failed");
          }
          await raiseUpdateNoticeEntry(entry, dedupeKey);
        },
      },
      onError: (err) => {
        errors.push(err);
        resolveError?.();
      },
    });
    await errorSeen;
    stop();

    expect(errors).toHaveLength(1);
    expect(readMeta(RELEASE_421_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeUndefined();

    // Next boot retries only the 4.2.6 notice.
    closePlayerOneDb();
    const retriedKeys: string[] = [];
    expect(
      await postUpdateNoticeOnce({
        version: "4.2.6",
        raise: async (entry, dedupeKey) => {
          retriedKeys.push(dedupeKey);
          await raiseUpdateNoticeEntry(entry, dedupeKey);
        },
      }),
    ).toBe(true);
    expect(retriedKeys).toEqual([RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY]);
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(2);
    expect(phoneNotified).toEqual([]);
  });

  it("deduplicates the 4.2.6 notice across a restart between posting and marking and stays silent after rollback", async () => {
    seedOperatorWithPhoneAndTelegram();
    seedInstallMissingKeys([RELEASE_426_UPDATE_NOTICE_META_KEY]);

    await raiseUpdateNoticeEntry(RELEASE_426_UPDATE_NOTICE_ENTRY, RELEASE_426_UPDATE_NOTICE_DEDUPE_KEY);
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeUndefined();

    closePlayerOneDb();
    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(true);
    expect(readMeta(RELEASE_426_UPDATE_NOTICE_META_KEY)).toBeDefined();
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);

    // Rollback keeps schema_version unchanged and leaves unknown meta keys intact; upgrading again posts nothing.
    expect(readMeta("schema_version")).toBe(String(PLAYER_ONE_DB_SCHEMA_VERSION));
    closePlayerOneDb();
    migratePlayerOneDb(getPlayerOneDb());
    expect(await postUpdateNoticeOnce({ version: "4.2.6", raise: raiseUpdateNoticeEntry })).toBe(false);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toHaveLength(1);
    expect(phoneNotified).toEqual([]);
  });

  it("links only to routes defined in the web UI", () => {
    const release421Links = Array.from(
      RELEASE_421_UPDATE_NOTICE_ENTRY.context.matchAll(/\[[^\]]+\]\(([^)]+)\)/g),
      (m) => m[1],
    );
    const release426Links = Array.from(
      RELEASE_426_UPDATE_NOTICE_ENTRY.context.matchAll(/\[[^\]]+\]\(([^)]+)\)/g),
      (m) => m[1],
    );
    const appTsx = fs.readFileSync(path.resolve(import.meta.dirname, "../../../../ui/src/App.tsx"), "utf8");
    for (const target of [...release421Links, ...release426Links]) {
      expect(appTsx).toContain(`<Route path="${target}"`);
    }
  });
});

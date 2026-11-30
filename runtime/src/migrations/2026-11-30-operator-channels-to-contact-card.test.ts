/**
 * Migration and day-one routing parity tests for N-05
 * (`2026-11-30-operator-channels-to-contact-card.ts`).
 *
 * Includes a masked fixture mirroring mai's real `~/.1p/operator.json` and
 * primary operator contact (`frank` in `list_main` with 4 pre-existing
 * `contact_channels` rows: WhatsApp, primary email, secondary email, Telegram),
 * proving:
 *   1. Migration merges matching targets into existing rows (preserving
 *      account when omitted, upgrading verified=1/verifiedBy="operator" ONLY
 *      on matching rows, leaving non-matching rows untouched).
 *   2. Migration is idempotent (safe to run twice, zero duplicates).
 *   3. `operator.json` is strictly untouched on disk (never written/moved/deleted)
 *      and never read again after migration.
 *   4. Every send at critical, normal, fyi, and default routes identically
 *      before and after migration, and pre-existing non-routed rows (WhatsApp
 *      and secondary email) receive nothing.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  askOperator,
  normaliseChannelTargets,
  notifyOperator,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  type OperatorConfig,
} from "../channels/operator/registry.js";
import {
  ensureOperatorChannelConfigMigrated,
  hasMigratedOperatorRouting,
  migrateOperatorJsonToContactCard,
  readLegacyOperatorJsonDocument,
  readMigratedOperatorRouting,
  readOperatorChannelConfig,
  type OperatorChannelConfigPaths,
} from "../channels/operator/store.js";
import {
  createContact,
  getContact,
  listContactCardChannelRows,
  MAIN_LIST_ID,
  reorderChannels,
} from "../flowdown/runtime/contacts.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import {
  clearNotificationChannelsForTests,
  createPhoneNotificationChannel,
  registerNotificationChannel,
  type NotificationChannel,
} from "../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  createOperatorChannelsToContactCardMigration,
  OPERATOR_CHANNELS_TO_CONTACT_CARD_ID,
} from "./2026-11-30-operator-channels-to-contact-card.js";
import { runPlayerOneMigrations } from "./index.js";

/** Masked fixture matching the exact shape of mai's `~/.1p/operator.json`. */
const MASKED_MAI_OPERATOR_JSON = {
  channels: {
    telegram: [
      {
        chat_id: "100000001",
      },
    ],
    email: [
      {
        to: "operator-primary@example.com",
        label: "primary",
        account: "acct_mail_primary",
      },
    ],
  },
  routing: {
    fyi: ["telegram"],
    critical: ["telegram", "in-app"],
    normal: ["telegram", "in-app"],
    default: [] as string[],
  },
};

function makeConfiguredStub(id: string, primaryKey: string): NotificationChannel {
  return {
    id,
    declare: () => ({
      id,
      label: id,
      addressing: {
        kind: "configured",
        fields: [{ key: primaryKey, label: primaryKey }],
        multiple: true,
      },
      payload: { content: "full", markdown: true },
      answering: { modes: ["text-reply"] },
      canUpdate: false,
      navigation: { openItem: false, openChat: false, openFreshChat: false },
      testable: true,
    }),
    canDeliverNow: () => ({ ok: true }),
    deliver: async () => ({ ok: true }),
    normalizeAddress: (addr) => (id === "email" ? addr.trim().toLowerCase() : addr.trim()),
  };
}

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let root: string;
let paths: OperatorChannelConfigPaths;

beforeEach(() => {
  (globalThis as Record<symbol, unknown>)[ownershipKey] = undefined;
  claimGatewayProcessOwnership();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "n05-migration-parity-"));
  paths = {
    canonical: path.join(root, "state", "operator.json"),
    legacy: path.join(root, "home", "operator.json"),
  };
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  clearNotificationChannelsForTests();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
});

afterEach(() => {
  (globalThis as Record<symbol, unknown>)[ownershipKey] = undefined;
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearNotificationChannelsForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function writeOperatorJson(file: string, doc: unknown): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = `${JSON.stringify(doc, null, 2)}\n`;
  fs.writeFileSync(file, raw, "utf8");
  return raw;
}

/** Seed the exact 4 pre-existing rows seen on mai's primary operator card (`frank`), masked. */
function seedMaskedMaiOperatorCard(): void {
  createContact({
    id: "frank",
    listId: MAIN_LIST_ID,
    displayName: "Operator",
    kind: "operator",
    isPrimary: true,
  });
  const db = getOrchestrationDb();
  db.prepare(
    `INSERT INTO contact_channels
       (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
       VALUES (?, 'frank', 'list_main', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, NULL, ?, ?)`,
  ).run(
    "cch_mai_whatsapp",
    "whatsapp",
    null,
    "+15550100001",
    JSON.stringify(["normal", "critical"]),
    4,
    0,
    0,
    "2026-08-01T11:00:46.387Z",
    "2026-08-01T11:00:46.387Z",
  );
  db.prepare(
    `INSERT INTO contact_channels
       (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
       VALUES (?, 'frank', 'list_main', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, NULL, ?, ?)`,
  ).run(
    "cch_mai_email_primary",
    "email",
    "acct_mail_primary",
    "operator-primary@example.com",
    JSON.stringify(["normal", "critical"]),
    3,
    1,
    1,
    "2026-05-15T13:10:44.988Z",
    "2026-05-15T13:10:44.988Z",
  );
  db.prepare(
    `INSERT INTO contact_channels
       (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
       VALUES (?, 'frank', 'list_main', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, NULL, ?, ?)`,
  ).run(
    "cch_mai_email_secondary",
    "email",
    "acct_mail_primary",
    "operator-secondary@example.com",
    JSON.stringify(["normal"]),
    2,
    1,
    2,
    "2026-05-20T11:45:04.762Z",
    "2026-05-20T11:45:04.762Z",
  );
  db.prepare(
    `INSERT INTO contact_channels
       (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
       VALUES (?, 'frank', 'list_main', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, NULL, ?, ?)`,
  ).run(
    "cch_mai_telegram",
    "telegram",
    "acct_tg_main",
    "100000001",
    "[]",
    1,
    0,
    3,
    "2026-05-14T16:01:56.539Z",
    "2026-05-14T16:01:56.539Z",
  );
}

describe("2026-11-30-operator-channels-to-contact-card migration & mai parity", () => {
  it("runs once through the migration runner, merges matching mai rows, preserves non-matching rows, and leaves operator.json untouched", () => {
    registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
    // Match real email plugin from #674: declares primary key `address`, while mai's operator.json stores `to` (P3-3).
    registerNotificationChannel(makeConfiguredStub("email", "address"));

    seedMaskedMaiOperatorCard();
    const rawBefore = writeOperatorJson(paths.canonical, MASKED_MAI_OPERATOR_JSON);

    const migration = createOperatorChannelsToContactCardMigration({ paths });
    expect(migration.id).toBe(OPERATOR_CHANNELS_TO_CONTACT_CARD_ID);
    const report1 = runPlayerOneMigrations({ migrations: [migration] });
    expect(report1.skippedReason).toBeNull();
    expect(report1.results).toEqual([
      expect.objectContaining({ id: OPERATOR_CHANNELS_TO_CONTACT_CARD_ID, outcome: "ran", verified: true }),
    ]);

    // Second run via runner is skipped (already marked); direct re-invocation is also a no-op.
    const report2 = runPlayerOneMigrations({ migrations: [migration] });
    expect(report2.results).toEqual([
      expect.objectContaining({ id: OPERATOR_CHANNELS_TO_CONTACT_CARD_ID, outcome: "already-marked" }),
    ]);
    const directSecond = migrateOperatorJsonToContactCard(paths);
    expect(directSecond.alreadyMigrated).toBe(true);
    expect(directSecond.addedChannels).toBe(0);
    expect(directSecond.updatedChannels).toBe(0);

    // operator.json on disk is never written, moved, or deleted (rollback safety).
    expect(fs.readFileSync(paths.canonical, "utf8")).toBe(rawBefore);

    // Inspect all 4 rows on frank: zero duplicates, exact verification and account preservation.
    const card = getContact("frank")!;
    expect(card.channels).toHaveLength(4);
    const byId = new Map(card.channels.map((ch) => [ch.id, ch]));

    // Matching telegram row: verified upgraded to operator, existing account preserved!
    expect(byId.get("cch_mai_telegram")).toMatchObject({
      channel: "telegram",
      address: "100000001",
      account: "acct_tg_main",
      verified: true,
      verifiedBy: "operator",
      label: null,
    });

    // Matching primary email row: label applied, verified upgraded to operator, account kept, stored `to` preserved in targetMetadata (P3-3).
    expect(byId.get("cch_mai_email_primary")).toMatchObject({
      channel: "email",
      address: "operator-primary@example.com",
      account: "acct_mail_primary",
      label: "primary",
      targetMetadata: { to: "operator-primary@example.com" },
      verified: true,
      verifiedBy: "operator",
    });

    // Non-matching secondary email row: untouched (keeps verified=true, verifiedBy=null, label=null).
    expect(byId.get("cch_mai_email_secondary")).toMatchObject({
      channel: "email",
      address: "operator-secondary@example.com",
      account: "acct_mail_primary",
      label: null,
      verified: true,
      verifiedBy: null,
    });

    // Non-matching WhatsApp row: untouched (stays verified=false, verifiedBy=null).
    expect(byId.get("cch_mai_whatsapp")).toMatchObject({
      channel: "whatsapp",
      address: "+15550100001",
      account: null,
      label: null,
      verified: false,
      verifiedBy: null,
    });

    // Routing stored in operator_channel_routing matches mai's operator.json.
    expect(readMigratedOperatorRouting(paths)).toEqual(MASKED_MAI_OPERATOR_JSON.routing);

    // Deleting operator.json after migration proves nothing reads it anymore.
    fs.rmSync(paths.canonical);
    const postDelete = readOperatorChannelConfig(paths);
    expect(postDelete.routing).toEqual(MASKED_MAI_OPERATOR_JSON.routing);
    expect(postDelete.channels).toMatchObject({
      telegram: [{ chat_id: "100000001", account: "acct_tg_main" }],
      email: [
        {
          to: "operator-primary@example.com",
          address: "operator-primary@example.com",
          account: "acct_mail_primary",
          label: "primary",
        },
        {
          address: "operator-secondary@example.com",
          account: "acct_mail_primary",
        },
      ],
    });
  });

  it("proves exact day-one routing parity on mai's fixture at critical, normal, fyi, and default — with no new recipients", async () => {
    seedMaskedMaiOperatorCard();
    writeOperatorJson(paths.canonical, MASKED_MAI_OPERATOR_JSON);

    // Capture outbound deliveries via the real operator registry sender seam (no messaging stubs overriding deliver).
    const delivered: Array<{ channel: string; target: Record<string, string> }> = [];
    const pushed: Array<{ level: string; kind: string }> = [];
    let phoneRegistered = true;

    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => phoneRegistered,
        notify: async (input) => {
          pushed.push({ level: input.level, kind: input.kind });
          return true;
        },
      }),
    );

    setOperatorOutboundSender(async ({ channel, target }) => {
      delivered.push({ channel, target });
      return { ok: true, messageId: `msg_${delivered.length}`, conversationId: target.chat_id ?? target.address };
    });

    async function runMatrix(): Promise<
      Record<string, { notified: string[]; outbound: Array<{ channel: string; address?: string }>; pushed: number }>
    > {
      const results: Record<
        string,
        { notified: string[]; outbound: Array<{ channel: string; address?: string }>; pushed: number }
      > = {};

      const cases: Array<{
        key: string;
        fn: () => Promise<{ notifiedChannels: string[] }>;
      }> = [
        {
          key: "ask:critical",
          fn: () =>
            askOperator({
              question: "Urgent question",
              urgency: "critical",
              source: { kind: "agent", agentId: "main" },
            }),
        },
        {
          key: "ask:normal",
          fn: () =>
            askOperator({
              question: "Normal question",
              urgency: "normal",
              source: { kind: "agent", agentId: "main" },
            }),
        },
        {
          key: "ask:fyi",
          fn: () =>
            askOperator({
              question: "FYI question",
              urgency: "fyi",
              source: { kind: "agent", agentId: "main" },
            }),
        },
        {
          key: "notify:critical",
          fn: () =>
            notifyOperator({
              message: "Urgent notice",
              urgency: "critical",
              source: { kind: "agent", agentId: "main" },
            }),
        },
        {
          key: "notify:normal",
          fn: () =>
            notifyOperator({
              message: "Normal notice",
              urgency: "normal",
              source: { kind: "agent", agentId: "main" },
            }),
        },
        {
          key: "notify:fyi",
          fn: () =>
            notifyOperator({
              message: "FYI notice",
              urgency: "fyi",
              source: { kind: "agent", agentId: "main" },
            }),
        },
        {
          key: "ask:default_fallback",
          fn: () =>
            askOperator({
              question: "Default fallback",
              // Exercise fallback to `routing.default` when an unknown tier has no explicit list.
              urgency: "unknown_tier" as never,
              source: { kind: "agent", agentId: "main" },
            }),
        },
      ];

      for (const testCase of cases) {
        delivered.length = 0;
        pushed.length = 0;
        const res = await testCase.fn();
        results[testCase.key] = {
          notified: [...res.notifiedChannels],
          outbound: delivered.map((d) => ({
            channel: d.channel,
            address: d.target.chat_id ?? d.target.to ?? d.target.address,
          })),
          pushed: pushed.length,
        };
      }
      return results;
    }

    // 1. BEFORE migration: read directly from operator.json.
    setOperatorConfigReader((): OperatorConfig => {
      const legacy = readLegacyOperatorJsonDocument(paths);
      return {
        channels: normaliseChannelTargets(legacy.channels),
        routing: (legacy.routing ?? {}) as OperatorConfig["routing"],
      };
    });
    const beforeWithPhone = await runMatrix();
    phoneRegistered = false;
    const beforeWithoutPhone = await runMatrix();

    // 2. Migrate and switch config reader to the contact-card store (and remove operator.json from disk).
    const migrated = migrateOperatorJsonToContactCard(paths);
    expect(migrated.alreadyMigrated).toBe(false);
    fs.rmSync(paths.canonical);

    setOperatorConfigReader((): OperatorConfig => {
      const cardConfig = readOperatorChannelConfig(paths);
      return {
        channels: normaliseChannelTargets(cardConfig.channels),
        routing: (cardConfig.routing ?? {}) as OperatorConfig["routing"],
      };
    });

    phoneRegistered = true;
    const afterWithPhone = await runMatrix();
    phoneRegistered = false;
    const afterWithoutPhone = await runMatrix();

    // Exact parity before vs after migration across every level and kind!
    expect(afterWithPhone).toEqual(beforeWithPhone);
    expect(afterWithoutPhone).toEqual(beforeWithoutPhone);

    // Explicit check: Telegram + in-app match, and neither WhatsApp nor either email receives anything!
    for (const matrix of [afterWithPhone, afterWithoutPhone]) {
      for (const [key, entry] of Object.entries(matrix)) {
        const channelsSent = entry.outbound.map((o) => o.channel);
        expect(channelsSent, `${key} must not send to whatsapp`).not.toContain("whatsapp");
        expect(channelsSent, `${key} must not send to email`).not.toContain("email");
        expect(entry.notified, `${key} must not notify whatsapp`).not.toContain("whatsapp");
        expect(entry.notified, `${key} must not notify email`).not.toContain("email");
      }
    }
    expect(afterWithoutPhone["ask:critical"]).toEqual({
      notified: ["telegram", "in-app"],
      outbound: [{ channel: "telegram", address: "100000001" }],
      pushed: 0,
    });
    expect(afterWithoutPhone["ask:normal"]).toEqual({
      notified: ["telegram", "in-app"],
      outbound: [{ channel: "telegram", address: "100000001" }],
      pushed: 0,
    });
    expect(afterWithoutPhone["ask:fyi"]).toEqual({
      notified: ["telegram", "in-app"],
      outbound: [{ channel: "telegram", address: "100000001" }],
      pushed: 0,
    });
    expect(afterWithoutPhone["ask:default_fallback"]).toEqual({
      notified: ["in-app"],
      outbound: [],
      pushed: 0,
    });
  });

  it("migrates fresh installs cleanly with no operator.json and inserts brand-new targets from operator.json", () => {
    registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
    registerNotificationChannel(makeConfiguredStub("discord", "user_id"));

    // Fresh install with no operator.json -> records empty routing and never fails.
    const fresh = migrateOperatorJsonToContactCard(paths);
    expect(fresh.alreadyMigrated).toBe(false);
    expect(fresh.addedChannels).toBe(0);
    expect(readOperatorChannelConfig(paths)).toEqual({ channels: {}, routing: {} });

    // Reset DB and test migrating brand-new targets including targetMetadata (e.g. Discord guild_id).
    closeOrchestrationDb();
    fs.rmSync(path.join(root, "orchestration.db"), { force: true });
    setOrchestrationDbPathForTests(path.join(root, "orchestration-2.db"));
    writeOperatorJson(paths.canonical, {
      channels: {
        telegram: [{ chat_id: "200000001", label: "work", account: "bot-main" }],
        discord: [{ user_id: "300000001", guild_id: "g-77", label: "dm" }],
      },
      routing: { critical: ["telegram", "discord"], normal: ["telegram"] },
    });

    const res = migrateOperatorJsonToContactCard(paths);
    expect(res.addedChannels).toBe(2);
    expect(res.routingTiers).toBe(2);
    expect(readOperatorChannelConfig(paths)).toEqual({
      channels: {
        telegram: [{ chat_id: "200000001", account: "bot-main", label: "work" }],
        discord: [{ guild_id: "g-77", user_id: "300000001", label: "dm" }],
      },
      routing: { critical: ["telegram", "discord"], normal: ["telegram"] },
    });
  });

  it("fails closed on unreadable/corrupt operator.json or corrupt stored routing so Current is never frozen empty (P2-2)", () => {
    seedMaskedMaiOperatorCard();
    fs.mkdirSync(path.dirname(paths.canonical), { recursive: true });
    fs.writeFileSync(paths.canonical, "{not-valid-json", "utf8");

    // Corrupt operator.json with no valid legacy fallback MUST throw and write NO row in operator_channel_routing.
    expect(() => readMigratedOperatorRouting(paths)).toThrow(/failed to read legacy operator config/);
    expect(hasMigratedOperatorRouting()).toBe(false);

    // Once the file is repaired, ensureOperatorChannelConfigMigrated + readMigratedOperatorRouting succeeds and keeps Telegram.
    writeOperatorJson(paths.canonical, MASKED_MAI_OPERATOR_JSON);
    expect(ensureOperatorChannelConfigMigrated(paths).alreadyMigrated).toBe(false);
    expect(ensureOperatorChannelConfigMigrated(paths).alreadyMigrated).toBe(true);
    expect(readMigratedOperatorRouting(paths)).toEqual(MASKED_MAI_OPERATOR_JSON.routing);

    // Corrupt stored routing JSON in SQLite MUST throw rather than returning empty routing.
    getOrchestrationDb()
      .prepare("UPDATE operator_channel_routing SET routing = ? WHERE contactId = 'frank'")
      .run("{corrupt");
    expect(() => readMigratedOperatorRouting(paths)).toThrow();
  });

  it("reads channel declarations once per listContactCardChannelRows call and preserves offline availability on persisted push markers", () => {
    let declareCalls = 0;
    let availabilityCalls = 0;
    let phoneRegistered = true;

    registerNotificationChannel({
      ...makeConfiguredStub("telegram", "chat_id"),
      declare: () => {
        declareCalls += 1;
        return makeConfiguredStub("telegram", "chat_id").declare();
      },
      canDeliverNow: () => {
        availabilityCalls += 1;
        return { ok: true };
      },
    });
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => phoneRegistered,
        notify: async () => true,
      }),
    );

    seedMaskedMaiOperatorCard();
    // Reorder push while phone is registered so a persisted marker row exists, then disconnect the phone.
    const reordered = reorderChannels("frank", ["self:push", "cch_mai_telegram"])!;
    expect(reordered[0]).toMatchObject({ channel: "push", selfRegistered: true });

    phoneRegistered = false;
    declareCalls = 0;
    availabilityCalls = 0;

    const rows = listContactCardChannelRows("frank");
    // Even across 5 persisted rows (push marker + 4 mai rows), telegram's declaration/availability was evaluated ONCE.
    expect(declareCalls).toBe(1);
    expect(availabilityCalls).toBe(1);
    // Persisted push marker carries live capabilities.availability { ok: false } so N-06 warnings fire accurately.
    const pushRow = rows.find((r) => r.channel === "push");
    expect(pushRow?.selfRegistered).toBe(true);
    expect(pushRow?.capabilities?.availability).toEqual({ ok: false, reason: "no_phone_registered" });
  });
});

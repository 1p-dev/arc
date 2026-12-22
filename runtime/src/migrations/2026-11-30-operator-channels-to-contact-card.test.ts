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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const canonOverride = vi.hoisted(() => ({
  canonical: null as string | null,
  legacy: null as string | null,
}));

vi.mock("../canon/paths.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../canon/paths.js")>();
  return {
    ...orig,
    playerOneStatePath: (...parts: string[]) =>
      parts.length === 1 && parts[0] === "operator.json" && canonOverride.canonical
        ? canonOverride.canonical
        : orig.playerOneStatePath(...parts),
    playerOneConfigHomePath: (...parts: string[]) =>
      parts.length === 1 && parts[0] === "operator.json" && canonOverride.legacy
        ? canonOverride.legacy
        : orig.playerOneConfigHomePath(...parts),
  };
});

import { createOperatorChannelConfigTool } from "../agents/tools/operator/channel-config.js";
import { contactListApplier } from "../backup/apply-knowledge.js";
import type { ManifestEntity } from "../backup/manifest.js";
import { flowArchiveSegment } from "../backup/pack-flows.js";
import {
  askOperator,
  getOperatorRequest,
  isConfiguredOperatorChannelTarget,
  normaliseChannelTargets,
  notifyOperator,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  type OperatorConfig,
} from "../channels/operator/registry.js";
import { setupOperatorChannel, stopOperatorTimeoutSweep } from "../channels/operator/setup.js";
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
  addChannel,
  createContact,
  getContact,
  listContactCardChannelRows,
  listContacts,
  MAIN_LIST_ID,
  reorderChannels,
} from "../flowdown/runtime/contacts.js";
import { operatorHandlers } from "../gateway/server-methods/operator.js";
import { isOperatorChannelConfigSender } from "../infra/exec-approval-chat-approver.js";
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
  canonOverride.canonical = paths.canonical;
  canonOverride.legacy = paths.legacy;
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  clearNotificationChannelsForTests();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
});

afterEach(() => {
  stopOperatorTimeoutSweep();
  canonOverride.canonical = null;
  canonOverride.legacy = null;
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
      expect.objectContaining({
        id: OPERATOR_CHANNELS_TO_CONTACT_CARD_ID,
        outcome: "ran",
        verified: true,
      }),
    ]);

    // Second run via runner is skipped (already marked); direct re-invocation is also a no-op.
    const report2 = runPlayerOneMigrations({ migrations: [migration] });
    expect(report2.results).toEqual([
      expect.objectContaining({
        id: OPERATOR_CHANNELS_TO_CONTACT_CARD_ID,
        outcome: "already-marked",
      }),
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
    // Only operator-owned rows (`verified=1, verifiedBy="operator"`) appear in
    // readOperatorChannelConfig (P1-1: never WhatsApp or secondary email).
    fs.rmSync(paths.canonical);
    const postDelete = readOperatorChannelConfig(paths);
    expect(postDelete.routing).toEqual(MASKED_MAI_OPERATOR_JSON.routing);
    expect(postDelete.channels).toEqual({
      telegram: [{ chat_id: "100000001", account: "acct_tg_main" }],
      email: [
        {
          to: "operator-primary@example.com",
          address: "operator-primary@example.com",
          account: "acct_mail_primary",
          label: "primary",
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
      return {
        ok: true,
        messageId: `msg_${delivered.length}`,
        conversationId: target.chat_id ?? target.address,
      };
    });

    async function runMatrix(): Promise<
      Record<
        string,
        {
          notified: string[];
          outbound: Array<{ channel: string; address?: string }>;
          pushed: number;
        }
      >
    > {
      const results: Record<
        string,
        {
          notified: string[];
          outbound: Array<{ channel: string; address?: string }>;
          pushed: number;
        }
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
              reason: "Immediate decision required for parity check.",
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
              reason: "Immediate outage alert for parity check.",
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
              // Unknown urgency strings normalize onto `normal` under N-08; verify parity before and after migration.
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
    // Under N-07 + N-08, unknown urgency strings normalize to `"normal"`, so
    // `unknown_tier` routes identically to `normal` (Telegram + in-app on mai).
    expect(afterWithoutPhone["ask:default_fallback"]).toEqual({
      notified: ["telegram", "in-app"],
      outbound: [{ channel: "telegram", address: "100000001" }],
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
    expect(readOperatorChannelConfig(paths)).toEqual({
      channels: {},
      routing: {},
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
    });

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
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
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
    expect(pushRow?.capabilities?.availability).toEqual({
      ok: false,
      reason: "no_phone_registered",
    });
  });

  it("treats only verifiedBy='operator' card rows as operator identities for exec approval and reply settlement (P1-1)", () => {
    registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
    registerNotificationChannel(makeConfiguredStub("email", "address"));
    registerNotificationChannel(makeConfiguredStub("whatsapp", "phone"));

    seedMaskedMaiOperatorCard();
    writeOperatorJson(paths.canonical, MASKED_MAI_OPERATOR_JSON);
    migrateOperatorJsonToContactCard(paths);

    // Wire the registry config reader to the migrated card-backed store.
    setOperatorConfigReader(() => {
      const parsed = readOperatorChannelConfig(paths);
      return {
        channels: normaliseChannelTargets(parsed.channels),
        routing: (parsed.routing ?? {}) as OperatorConfig["routing"],
      };
    });

    // Unverified WhatsApp row (verified=0, verifiedBy=null) is NEITHER an exec approver NOR a reply target.
    expect(
      isOperatorChannelConfigSender({
        channel: "whatsapp",
        senderId: "+15550100001",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(false);
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "whatsapp",
        conversationId: "+15550100001",
      }),
    ).toBe(false);

    // Second email row (verified=1, verifiedBy=null — never an alert target) is NEITHER an exec approver NOR a reply target.
    expect(
      isOperatorChannelConfigSender({
        channel: "email",
        accountId: "acct_mail_primary",
        senderId: "operator-secondary@example.com",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(false);
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "email",
        accountId: "acct_mail_primary",
        conversationId: "operator-secondary@example.com",
      }),
    ).toBe(false);

    // Operator-verified primary email still routes outbound alerts (`readOperatorChannelConfig`),
    // but inbound email never counts as the operator (D-1211), so BOTH inbound gates return false.
    expect(normaliseChannelTargets(readOperatorChannelConfig(paths).channels).email).toEqual(
      expect.arrayContaining([expect.objectContaining({ address: "operator-primary@example.com" })]),
    );
    expect(
      isOperatorChannelConfigSender({
        channel: "email",
        accountId: "acct_mail_primary",
        senderId: "operator-primary@example.com",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(false);
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "email",
        accountId: "acct_mail_primary",
        conversationId: "operator-primary@example.com",
      }),
    ).toBe(false);
    // Operator-verified Telegram (acct_tg_main) still passes BOTH checks.
    expect(
      isOperatorChannelConfigSender({
        channel: "telegram",
        accountId: "acct_tg_main",
        senderId: "100000001",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(true);
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "telegram",
        accountId: "acct_tg_main",
        conversationId: "100000001",
      }),
    ).toBe(true);
    // Telegram on a different bot account does not match account-scoped operator row (P3-2).
    expect(
      isOperatorChannelConfigSender({
        channel: "telegram",
        accountId: "other_bot",
        senderId: "100000001",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(false);
  });

  it("preserves non-owned contact card rows on operator_channel_config set/clear and operator.setConfig (P2-1)", async () => {
    registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
    registerNotificationChannel(makeConfiguredStub("email", "address"));
    registerNotificationChannel(makeConfiguredStub("whatsapp", "phone"));

    seedMaskedMaiOperatorCard();
    writeOperatorJson(paths.canonical, MASKED_MAI_OPERATOR_JSON);
    migrateOperatorJsonToContactCard(paths);

    // Changing a target the operator verified waits for their yes on a card: this card says yes at once.
    const tool = createOperatorChannelConfigTool("main", "sess:test", {
      card: {
        askOperator: async () => true,
        askingOrigin: () => ({ origin: "operator", passedOn: false }),
        deliverNote: async () => undefined,
        recordNote: async () => undefined,
      },
    });

    // 1. operator_channel_config set email -> must NOT delete second email or WhatsApp.
    await tool.execute("call-1", {
      action: "set",
      channels: {
        email: {
          to: "operator-primary@example.com",
          label: "work-primary",
          account: "acct_mail_primary",
        },
      },
    });
    await vi.waitFor(() =>
      expect(getContact("frank")!.channels.find((c) => c.id === "cch_mai_email_primary")?.label).toBe("work-primary"),
    );
    let card = getContact("frank")!;
    expect(card.channels.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        "cch_mai_whatsapp",
        "cch_mai_email_primary",
        "cch_mai_email_secondary",
        "cch_mai_telegram",
      ]),
    );

    // 2. operator_channel_config clear whatsapp -> must NOT delete Frank's WhatsApp card row.
    await tool.execute("call-2", {
      action: "clear",
      channel: "whatsapp",
    });
    card = getContact("frank")!;
    expect(card.channels.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        "cch_mai_whatsapp",
        "cch_mai_email_primary",
        "cch_mai_email_secondary",
        "cch_mai_telegram",
      ]),
    );

    // 3. Alerts page operator.setConfig -> saving email / clearing whatsapp must NOT delete non-owned rows.
    const respond = vi.fn();
    await operatorHandlers["operator.setConfig"]({
      client: {
        connect: {
          minProtocol: 1,
          maxProtocol: 1,
          role: "operator",
          scopes: ["operator.read", "operator.write", "operator.admin"],
          client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
        },
      },
      params: {
        channels: {
          email: [
            {
              to: "operator-primary@example.com",
              label: "alerts-primary",
              account: "acct_mail_primary",
            },
          ],
          whatsapp: null,
        },
        routing: {
          critical: ["telegram", "in-app"],
          normal: ["telegram", "in-app"],
          fyi: ["telegram"],
        },
      },
      respond,
    } as never);
    expect(respond).toHaveBeenCalledWith(true, expect.anything());
    card = getContact("frank")!;
    expect(card.channels.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        "cch_mai_whatsapp",
        "cch_mai_email_primary",
        "cch_mai_email_secondary",
        "cch_mai_telegram",
      ]),
    );
    expect(card.channels.find((c) => c.id === "cch_mai_email_secondary")).toMatchObject({
      address: "operator-secondary@example.com",
      verified: true,
      verifiedBy: null,
    });
    expect(card.channels.find((c) => c.id === "cch_mai_whatsapp")).toMatchObject({
      address: "+15550100001",
      verified: false,
      verifiedBy: null,
    });
  });

  it("still records requests and delivers in-app (logging loudly) when operator.json is corrupt before migration (P2-2)", async () => {
    seedMaskedMaiOperatorCard();
    fs.mkdirSync(path.dirname(paths.canonical), { recursive: true });
    fs.writeFileSync(paths.canonical, "{corrupt-before-migration", "utf8");

    // N-06 seeding seam STILL throws and writes NO routing row.
    expect(() => readMigratedOperatorRouting(paths)).toThrow(/failed to read legacy operator config/);
    expect(hasMigratedOperatorRouting()).toBe(false);

    const errorLogs: string[] = [];
    const stubApi = {
      id: "test-operator-channel",
      logger: {
        info: () => {},
        warn: () => {},
        error: (msg: string) => errorLogs.push(msg),
        debug: () => {},
      },
      on: () => {},
    } as never;
    setupOperatorChannel(stubApi);

    // notifyOperator and askOperator must NOT throw; they record the request, deliver in-app, and leave routing unmigrated.
    const notified = await notifyOperator({
      message: "Critical alert during corrupt operator.json",
      source: { kind: "agent", agentId: "main" },
      urgency: "critical",
      reason: "Config file unreadable during urgent alert.",
    });
    expect(notified.notifiedChannels).toContain("in-app");
    expect(getOperatorRequest(notified.requestId)).not.toBeNull();

    const asked = await askOperator({
      question: "Should we proceed?",
      source: { kind: "agent", agentId: "main" },
      urgency: "critical",
      reason: "Operator decision required despite corrupt config.",
      expectReply: true,
    });
    expect(asked.notifiedChannels).toContain("in-app");
    expect(getOperatorRequest(asked.requestId)).not.toBeNull();

    expect(errorLogs.some((line) => /failed to read operator channel config/i.test(line))).toBe(true);
    expect(hasMigratedOperatorRouting()).toBe(false);
  });

  it("does not run live availability checks or attach capabilities on listContacts (P3-3)", () => {
    let availabilityCalls = 0;
    registerNotificationChannel({
      ...makeConfiguredStub("telegram", "chat_id"),
      canDeliverNow: () => {
        availabilityCalls += 1;
        return { ok: true };
      },
    });

    for (let i = 0; i < 50; i += 1) {
      const c = createContact({
        listId: MAIN_LIST_ID,
        displayName: `Contact ${i}`,
        kind: "customer",
      });
      addChannel({ contactId: c.id, channel: "telegram", address: String(500000 + i) });
    }

    availabilityCalls = 0;
    const contacts = listContacts({ listId: MAIN_LIST_ID, limit: 100 });
    expect(contacts).toHaveLength(50);
    // Zero availability probes during directory listing, and no ~690 B capabilities blob on ContactChannel.
    expect(availabilityCalls).toBe(0);
    for (const c of contacts) {
      for (const ch of c.channels) {
        expect("capabilities" in ch).toBe(false);
      }
    }

    // Card-row reads evaluate availability ONCE per call and attach capabilities only there.
    const cardRows = listContactCardChannelRows(contacts[0].id);
    expect(availabilityCalls).toBe(1);
    expect(cardRows[0]?.capabilities?.id).toBe("telegram");
  });

  it("preserves operator_channel_routing across a selective Main-list import (P3-4)", () => {
    seedMaskedMaiOperatorCard();
    writeOperatorJson(paths.canonical, MASKED_MAI_OPERATOR_JSON);
    migrateOperatorJsonToContactCard(paths);
    expect(hasMigratedOperatorRouting()).toBe(true);

    // Mutate operator.json to stale values after migration, then simulate a selective Main-list import
    // (`DELETE FROM contacts` + `INSERT OR REPLACE INTO contacts`) on `frank`.
    writeOperatorJson(paths.canonical, { channels: {}, routing: { critical: ["email"] } });
    const db = getOrchestrationDb();
    const frankRow = db.prepare("SELECT * FROM contacts WHERE id = 'frank'").get() as Record<string, unknown>;
    db.prepare("DELETE FROM contact_channels WHERE listId = ?").run(MAIN_LIST_ID);
    db.prepare("DELETE FROM contacts WHERE listId = ?").run(MAIN_LIST_ID);
    const cols = Object.keys(frankRow);
    db.prepare(`INSERT OR REPLACE INTO contacts (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(
      ...(cols.map((k) => frankRow[k]) as never[]),
    );

    // Migration marker and routing survive intact; stale operator.json is NOT re-migrated.
    expect(hasMigratedOperatorRouting()).toBe(true);
    expect(readMigratedOperatorRouting(paths)).toEqual(MASKED_MAI_OPERATOR_JSON.routing);
  });

  it("skips self-registered in-app/push channels in operator.json during migration (M12)", () => {
    registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
    writeOperatorJson(paths.canonical, {
      channels: {
        "in-app": [{ address: "browser" }],
        push: [{ device: "phone-1" }],
        telegram: [{ chat_id: "777001" }],
      },
      routing: { critical: ["telegram", "in-app", "push"] },
    });

    const result = migrateOperatorJsonToContactCard(paths);
    expect(result.addedChannels).toBe(1);

    const db = getOrchestrationDb();
    const storedChannels = db
      .prepare("SELECT channel FROM contact_channels WHERE contactId = ?")
      .all(result.contactId) as Array<{ channel: string }>;
    expect(storedChannels.map((r) => r.channel)).toEqual(["telegram"]);
    expect(readMigratedOperatorRouting(paths)).toEqual({
      critical: ["telegram", "in-app", "push"],
    });
  });

  it("skips operator.json addresses already held by another contact without aborting migration (M13)", () => {
    registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
    registerNotificationChannel(makeConfiguredStub("email", "address"));

    const other = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Other Person",
      kind: "team",
    });
    addChannel({ contactId: other.id, channel: "telegram", address: "888002" });

    writeOperatorJson(paths.canonical, {
      channels: {
        telegram: [{ chat_id: "888002" }],
        email: [{ to: "ops-non-colliding@example.com" }],
      },
      routing: { critical: ["telegram", "email"] },
    });

    const result = migrateOperatorJsonToContactCard(paths);
    expect(result.skippedCollisions).toBe(1);
    expect(result.addedChannels).toBe(1);
    expect(hasMigratedOperatorRouting()).toBe(true);

    // Other contact still owns telegram:888002; operator got the non-colliding email row.
    expect(getContact(other.id)?.channels.map((c) => c.address)).toEqual(["888002"]);
    expect(readOperatorChannelConfig(paths).channels).toEqual({
      email: [
        {
          to: "ops-non-colliding@example.com",
          address: "ops-non-colliding@example.com",
        },
      ],
    });
  });

  it("re-keys operator_channel_routing when a selective Main-list import restores a primary operator with a new id (N6)", async () => {
    seedMaskedMaiOperatorCard();
    writeOperatorJson(paths.canonical, MASKED_MAI_OPERATOR_JSON);
    migrateOperatorJsonToContactCard(paths);
    expect(hasMigratedOperatorRouting()).toBe(true);

    // Mutate operator.json to stale values so any accidental re-migration is caught immediately.
    writeOperatorJson(paths.canonical, { channels: {}, routing: { critical: ["email"] } });

    const db = getOrchestrationDb();
    const listRow = db.prepare("SELECT * FROM contact_lists WHERE id = ?").get(MAIN_LIST_ID) as Record<string, unknown>;
    const frankRow = db.prepare("SELECT * FROM contacts WHERE id = 'frank'").get() as Record<string, unknown>;
    const restoredOperatorId = "contact_restored_operator";

    const stagingDir = path.join(root, "staging");
    const bundleDir = path.join(stagingDir, "contactLists", flowArchiveSegment(MAIN_LIST_ID));
    fs.mkdirSync(bundleDir, { recursive: true });
    const bundleRelPath = `contactLists/${flowArchiveSegment(MAIN_LIST_ID)}/bundle.json`;
    const bundleBody = JSON.stringify({
      list: listRow,
      contacts: [
        {
          ...frankRow,
          id: restoredOperatorId,
          handle: null,
        },
      ],
      channels: [],
    });
    fs.writeFileSync(path.join(stagingDir, bundleRelPath), bundleBody, "utf8");

    const entity: ManifestEntity = {
      type: "contactList",
      id: MAIN_LIST_ID,
      name: "Main",
      path: bundleRelPath,
      sha256: "0".repeat(64),
      bytes: Buffer.byteLength(bundleBody),
      deps: [],
      partNumber: 1,
    };
    await contactListApplier.apply(entity, {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: false,
    });

    // operator_channel_routing was re-keyed from 'frank' to the restored primary operator's id.
    const routingRows = db.prepare("SELECT contactId FROM operator_channel_routing").all() as Array<{
      contactId: string;
    }>;
    expect(routingRows).toEqual([{ contactId: restoredOperatorId }]);
    expect(hasMigratedOperatorRouting()).toBe(true);
    expect(readMigratedOperatorRouting(paths)).toEqual(MASKED_MAI_OPERATOR_JSON.routing);
  });

  it("promotes an existing non-owned card row to verifiedBy='operator' only on operator UI setConfig, not via the agent tool (N7, T-2fc70f194207)", async () => {
    registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
    registerNotificationChannel(makeConfiguredStub("email", "address"));

    seedMaskedMaiOperatorCard();
    writeOperatorJson(paths.canonical, MASKED_MAI_OPERATOR_JSON);
    migrateOperatorJsonToContactCard(paths);

    // Secondary email starts with verified=true, verifiedBy=null, account='acct_mail_primary', label=null, targetMetadata=null.
    // It is NOT owned by operator config yet, so readOperatorChannelConfig / operator_channel_config get omits it.
    const beforeChannels = normaliseChannelTargets(readOperatorChannelConfig(paths).channels);
    expect(beforeChannels.email?.some((t) => t.address === "operator-secondary@example.com")).toBe(false);

    // Calling the agent tool operator_channel_config set stamps verifiedBy="agent:main" (never "operator"),
    // so the row stays unverified for operator routing until the operator verifies it via the UI.
    // The operator's own email targets are sent back as they are, so the set only adds one.
    const tool = createOperatorChannelConfigTool("main", "sess:test");
    const operatorEmails = normaliseChannelTargets(readOperatorChannelConfig(paths).channels).email ?? [];
    const setRes = await tool.execute("call-agent-set", {
      action: "set",
      channels: {
        email: [...operatorEmails, { address: "operator-secondary@example.com", account: "acct_mail_primary" }],
      },
    });
    expect(JSON.parse(setRes.content[0].text)).toMatchObject({ message: "Operator channel config updated." });

    let card = getContact("frank")!;
    expect(card.channels.find((c) => c.id === "cch_mai_email_secondary")).toMatchObject({
      address: "operator-secondary@example.com",
      account: "acct_mail_primary",
      verified: true,
      verifiedBy: "agent:main",
    });
    expect(
      Boolean(
        normaliseChannelTargets(readOperatorChannelConfig(paths).channels).email?.some(
          (t) => t.address === "operator-secondary@example.com",
        ),
      ),
    ).toBe(false);

    // Calling operator.setConfig from an operator-authenticated UI connection promotes that existing row
    // to verifiedBy="operator" instead of treating it as unchanged.
    const respond = vi.fn();
    await operatorHandlers["operator.setConfig"]({
      client: {
        connect: {
          minProtocol: 1,
          maxProtocol: 1,
          role: "operator",
          scopes: ["operator.read", "operator.write", "operator.admin"],
          client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
        },
      },
      params: {
        channels: {
          email: [{ address: "operator-secondary@example.com", account: "acct_mail_primary" }],
        },
      },
      respond,
    } as never);
    expect(respond).toHaveBeenCalledWith(true, expect.anything());

    card = getContact("frank")!;
    expect(card.channels.find((c) => c.id === "cch_mai_email_secondary")).toMatchObject({
      address: "operator-secondary@example.com",
      account: "acct_mail_primary",
      verified: true,
      verifiedBy: "operator",
    });

    const got = JSON.parse((await tool.execute("call-get", { action: "get" })).content[0].text) as {
      channels: Record<string, Array<Record<string, string>>>;
    };
    expect(got.channels.email).toEqual([
      {
        address: "operator-secondary@example.com",
        account: "acct_mail_primary",
      },
    ]);
    // Even once promoted to verifiedBy='operator' for outbound alerts, inbound email never approves actions (D-1211).
    expect(
      isOperatorChannelConfigSender({
        channel: "email",
        accountId: "acct_mail_primary",
        senderId: "operator-secondary@example.com",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(false);
  });
});

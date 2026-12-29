import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contactListApplier } from "../backup/apply-knowledge.js";
import { flowArchiveSegment } from "../backup/pack.js";
import {
  ensureOperatorChannelConfigMigrated,
  OperatorConfigMigrationReadError,
  writeMigratedOperatorRouting,
  writeOperatorChannelConfig,
} from "../channels/operator/store.js";
import { onContactsChanged } from "../flowdown/runtime/contact-events.js";
import {
  addChannel,
  createContact,
  MAIN_LIST_ID,
  OPERATOR_VERIFIER,
  reorderChannels,
} from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { resolveModeChannelRefs, type ContactModesChangedPayload, type ModeRoutingTable } from "./modes-contract.js";
import { onContactModesChanged } from "./modes-events.js";
import {
  ContactModeError,
  createContactMode,
  deleteContactMode,
  endContactMode,
  ensureOperatorModesSeeded,
  expireDueContactModes,
  findContactModeByIdOrName,
  getActiveContactMode,
  getContactMode,
  listContactModes,
  listModeCardRowsForContact,
  nextContactModeExpiryAt,
  startContactModeExpiryScheduler,
  stopContactModeExpiryScheduler,
  switchContactMode,
  updateContactMode,
} from "./modes-store.js";
import { clearNotificationChannelsForTests, registerNotificationChannel } from "./registry.js";

/**
 * Masked fixture captured read-only from a real operator.json (30 Nov 2026).
 * All addresses, chat ids, and accounts are replaced with synthetic placeholders.
 */
const OPERATOR_JSON_FIXTURE = {
  channels: {
    telegram: [{ chat_id: "masked-telegram-chat-1" }],
    email: [
      {
        to: "masked-operator@example.test", // pii-ok: synthetic masked test fixture
        label: "primary",
        account: "masked-email-account",
      },
    ],
  },
  routing: {
    fyi: ["telegram"],
    critical: ["telegram", "in-app"],
    normal: ["telegram", "in-app"],
    default: [],
  },
};

function makeRouting(
  urgentChannels: string[],
  normalChannels: string[] = [],
  lowChannels: string[] = [],
): ModeRoutingTable {
  return {
    urgent: { channels: urgentChannels, strategy: "all-at-once" },
    normal: { channels: normalChannels, strategy: "best-one" },
    low: { channels: lowChannels, strategy: "all-at-once" },
  };
}

function registerFakeSelfRegisteredChannels(opts: { phoneAvailable: boolean }) {
  registerNotificationChannel({
    id: "in-app",
    declare: () => ({
      id: "in-app",
      label: "Web UI",
      addressing: { kind: "self-registered", unit: "browser" },
      payload: { content: "full", markdown: true },
      answering: { modes: ["open-item"] },
      canUpdate: true,
      navigation: { openItem: true, openChat: true, openFreshChat: true },
      testable: true,
    }),
    canDeliverNow: () => ({ ok: true }),
    deliver: async () => ({ ok: true }),
  });
  registerNotificationChannel({
    id: "push",
    declare: () => ({
      id: "push",
      label: "Phone push",
      addressing: { kind: "self-registered", unit: "device" },
      payload: { content: "pointer-or-preview", markdown: false },
      answering: { modes: ["open-item"] },
      canUpdate: false,
      navigation: { openItem: true, openChat: true, openFreshChat: false },
      testable: true,
    }),
    canDeliverNow: () => (opts.phoneAvailable ? { ok: true } : { ok: false, reason: "no_registered_phone" }),
    deliver: async () => ({ ok: true }),
  });
}

describe("contact modes store (N-06)", () => {
  let tmpDir: string;
  let prevStateDir: string | undefined;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-modes-store-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevHome = process.env.PLAYER_ONE_HOME;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_HOME = tmpDir;
    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    clearNotificationChannelsForTests();
    stopContactModeExpiryScheduler();
  });

  afterEach(() => {
    stopContactModeExpiryScheduler();
    clearNotificationChannelsForTests();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevHome === undefined) {
      delete process.env.PLAYER_ONE_HOME;
    } else {
      process.env.PLAYER_ONE_HOME = prevHome;
    }
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("migrates a real masked operator.json through N-05 and reproduces its routing in Current mode on day one", () => {
    fs.writeFileSync(path.join(tmpDir, "operator.json"), JSON.stringify(OPERATOR_JSON_FIXTURE), "utf8");
    registerFakeSelfRegisteredChannels({ phoneAvailable: true });

    const operator = ensureOperatorCard();

    // No manual addChannel calls: ensureOperatorModesSeeded runs N-05's migration first
    // (populating contact_channels + operator_channel_routing) and seeds Current from it.
    const first = listContactModes();
    expect(first.contactId).toBe(operator.id);
    expect(first.modes.map((m) => m.id)).toEqual(["current", "work", "home", "travelling", "away", "sleep"]);
    expect(first.active?.modeId).toBe("current");
    expect(first.active?.modeName).toBe("Current");
    expect(first.active?.setBy).toEqual({
      kind: "system",
      id: "migration",
      label: "Existing routing",
    });

    const currentMode = first.modes.find((m) => m.id === "current")!;
    expect(currentMode.routing).toEqual({
      urgent: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
    });

    // N-05's listContactCardChannelRows returns migrated telegram + email rows plus self-registered in-app & push.
    const cardRows = listModeCardRowsForContact(operator.id);
    expect(cardRows.map((row) => row.channel)).toEqual(["telegram", "email", "in-app", "push"]);
    expect(resolveModeChannelRefs(currentMode.routing.urgent.channels, cardRows).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
      "push",
    ]);
    expect(resolveModeChannelRefs(currentMode.routing.normal.channels, cardRows).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
      "push",
    ]);
    expect(resolveModeChannelRefs(currentMode.routing.low.channels, cardRows).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
    ]);

    // Reordering channels on the contact card (N-05) immediately controls "*" resolution order.
    const emailRow = cardRows.find((row) => row.channel === "email")!;
    const telegramRow = cardRows.find((row) => row.channel === "telegram")!;
    reorderChannels(operator.id, [emailRow.id, telegramRow.id]);
    const reorderedRows = listModeCardRowsForContact(operator.id);
    expect(resolveModeChannelRefs(["*"], reorderedRows).map((s) => s.channel)).toEqual([
      "email",
      "telegram",
      "in-app",
      "push",
    ]);

    // Without a registered phone, push is omitted from card rows and Current resolves to telegram + in-app on all levels.
    clearNotificationChannelsForTests();
    registerFakeSelfRegisteredChannels({ phoneAvailable: false });
    const rowsWithoutPhone = listModeCardRowsForContact(operator.id);
    expect(resolveModeChannelRefs(currentMode.routing.urgent.channels, rowsWithoutPhone).map((s) => s.channel)).toEqual(
      ["telegram", "in-app"],
    );
    expect(resolveModeChannelRefs(currentMode.routing.normal.channels, rowsWithoutPhone).map((s) => s.channel)).toEqual(
      ["telegram", "in-app"],
    );
    expect(resolveModeChannelRefs(currentMode.routing.low.channels, rowsWithoutPhone).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
    ]);

    // Seeding is idempotent and does not resurrect deleted or edited built-in modes.
    deleteContactMode({ modeId: "travelling" });
    updateContactMode({ modeId: "work", instructions: "Keep it brief." });
    expect(ensureOperatorModesSeeded(operator.id)).toBe(false);
    const after = listContactModes();
    expect(after.modes.map((m) => m.id)).toEqual(["current", "work", "home", "away", "sleep"]);
    expect(after.modes.find((m) => m.id === "work")?.instructions).toBe("Keep it brief.");
  });

  it("seeds Current from migrated DB routing even after operator.json is absent, and handles canonical keys through migration", () => {
    const operatorJsonPath = path.join(tmpDir, "operator.json");
    fs.writeFileSync(
      operatorJsonPath,
      JSON.stringify({
        channels: OPERATOR_JSON_FIXTURE.channels,
        routing: {
          urgent: ["telegram", "in-app"],
          normal: ["telegram", "in-app"],
          low: ["telegram"],
          default: [],
        },
      }),
      "utf8",
    );
    registerFakeSelfRegisteredChannels({ phoneAvailable: true });

    // Run N-05 migration first, then remove operator.json to prove seeding reads operator_channel_routing, not disk.
    const migration = ensureOperatorChannelConfigMigrated();
    expect(migration.alreadyMigrated).toBe(false);
    fs.unlinkSync(operatorJsonPath);

    const seeded = listContactModes();
    const current = seeded.modes.find((m) => m.id === "current")!;
    expect(current.routing).toEqual({
      urgent: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
    });
  });

  it("throws and leaves modes unseeded when operator.json or migrated routing fails to read (P2-2)", () => {
    const operatorJsonPath = path.join(tmpDir, "operator.json");
    fs.writeFileSync(operatorJsonPath, "{corrupt json", "utf8");
    const operator = ensureOperatorCard();
    const db = getOrchestrationDb();

    // Corrupt operator.json before migration must throw rather than seeding Current with empty routing.
    expect(() => ensureOperatorModesSeeded(operator.id)).toThrow(OperatorConfigMigrationReadError);
    expect(db.prepare("SELECT COUNT(*) AS n FROM contact_modes WHERE contactId = ?").get(operator.id)).toEqual({
      n: 0,
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM contact_active_modes WHERE contactId = ?").get(operator.id)).toEqual({
      n: 0,
    });

    // Once operator.json is repaired, migration and seeding succeed with the operator's real channels.
    fs.writeFileSync(operatorJsonPath, JSON.stringify(OPERATOR_JSON_FIXTURE), "utf8");
    expect(ensureOperatorModesSeeded(operator.id)).toBe(true);
    expect(listContactModes(operator.id).modes.find((m) => m.id === "current")?.routing).toEqual({
      urgent: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
    });

    // Clear modes and corrupt the migrated DB row: readMigratedOperatorRouting must throw and leave modes unseeded.
    db.prepare("DELETE FROM contact_active_modes WHERE contactId = ?").run(operator.id);
    db.prepare("DELETE FROM contact_modes WHERE contactId = ?").run(operator.id);
    db.prepare("UPDATE operator_channel_routing SET routing = ? WHERE contactId = ?").run(
      "{not-valid-json",
      operator.id,
    );

    expect(() => ensureOperatorModesSeeded(operator.id)).toThrow(OperatorConfigMigrationReadError);
    expect(db.prepare("SELECT COUNT(*) AS n FROM contact_modes WHERE contactId = ?").get(operator.id)).toEqual({
      n: 0,
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM contact_active_modes WHERE contactId = ?").get(operator.id)).toEqual({
      n: 0,
    });
  });

  it("leaves non-operator contacts without modes by default (A6)", () => {
    const teammate = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Teammate",
      kind: "team",
    });
    expect(ensureOperatorModesSeeded(teammate.id)).toBe(false);
    const listed = listContactModes(teammate.id);
    expect(listed.modes).toEqual([]);
    expect(listed.active).toBeNull();
    expect(getActiveContactMode(teammate.id)).toBeNull();
  });

  it("supports create, update, findByIdOrName, delete, urgent_goes_nowhere warnings, and active-mode delete refusal", () => {
    registerFakeSelfRegisteredChannels({ phoneAvailable: false });
    const operator = ensureOperatorCard();
    addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "masked-chat-2",
      urgencies: [],
      priority: 0,
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });

    const modeEvents: ContactModesChangedPayload[] = [];
    const contactEvents: string[][] = [];
    const unsubModes = onContactModesChanged((payload) => modeEvents.push(payload));
    const unsubContacts = onContactsChanged(({ ids }) => contactEvents.push([...ids]));

    try {
      // Saving a mode whose Urgent goes nowhere warns (A8) AND still succeeds.
      const quietSave = createContactMode({
        name: "Deep Focus",
        routing: makeRouting(["slack"], ["in-app"], []),
        instructions: "Secret prompt instructions that must never leak into events.",
      });
      expect(quietSave.mode.id).toMatch(/^mode_/);
      expect(quietSave.mode.builtIn).toBe(false);
      expect(quietSave.warnings).toHaveLength(1);
      expect(quietSave.warnings[0]?.code).toBe("urgent_goes_nowhere");

      // Duplicate case-insensitive name is rejected.
      expect(() =>
        createContactMode({
          name: "deep focus",
          routing: makeRouting(["telegram"]),
        }),
      ).toThrowError(ContactModeError);

      // Invalid ref grammar is rejected with invalid_mode_channel_ref.
      try {
        createContactMode({
          name: "Bad Ref",
          routing: makeRouting(["row:invalid space"]),
        });
        expect.unreachable("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(ContactModeError);
        expect((error as ContactModeError).code).toBe("invalid_mode_channel_ref");
      }

      // Case-insensitive lookup by name and exact lookup by id both work.
      expect(findContactModeByIdOrName(operator.id, "deep focus")?.id).toBe(quietSave.mode.id);
      expect(findContactModeByIdOrName(operator.id, "sleep")?.name).toBe("Sleep");

      // Switch to the custom mode, rename it, and verify active.modeName updates in place.
      switchContactMode({
        modeId: quietSave.mode.id,
        setBy: { kind: "agent", id: "main", label: "Mai" },
      });
      const renamed = updateContactMode({
        modeId: quietSave.mode.id,
        name: "Focus Sprint",
        routing: makeRouting(["telegram"], ["in-app"]),
      });
      expect(renamed.warnings).toEqual([]);
      expect(getActiveContactMode()?.modeName).toBe("Focus Sprint");
      expect(getContactMode().mode?.name).toBe("Focus Sprint");

      // Deleting the currently active mode is refused with mode_is_active.
      try {
        deleteContactMode({ modeId: quietSave.mode.id });
        expect.unreachable("should have refused active mode delete");
      } catch (error) {
        expect(error).toBeInstanceOf(ContactModeError);
        expect((error as ContactModeError).code).toBe("mode_is_active");
      }

      // Switch away and delete succeeds.
      switchContactMode({ modeId: "work" });
      expect(deleteContactMode({ modeId: quietSave.mode.id })).toEqual({ deleted: true });
      expect(getContactMode(undefined, quietSave.mode.id).mode).toBeNull();

      // Metadata-only event payloads never include instructions.
      expect(modeEvents.length).toBeGreaterThan(0);
      for (const payload of modeEvents) {
        expect(payload).not.toHaveProperty("instructions");
        expect(payload).not.toHaveProperty("overrideInstructions");
        expect(payload.contactId).toBe(operator.id);
      }
      expect(contactEvents.some((ids) => ids.includes(operator.id))).toBe(true);
    } finally {
      unsubModes();
      unsubContacts();
    }
  });

  it("handles timed expiry on read and via scheduler, reverting to previousModeId with no inbox replay (A4)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-11-30T22:00:00.000Z");
    vi.setSystemTime(t0);

    registerFakeSelfRegisteredChannels({ phoneAvailable: true });
    const operator = ensureOperatorCard();

    // Start on Work, then switch to Sleep until 23:00.
    switchContactMode({ modeId: "work", now: t0 });
    const endsAt = "2026-11-30T23:00:00.000Z";
    const switched = switchContactMode({
      modeId: "sleep",
      endsAt,
      setBy: { kind: "agent", id: "main", label: "Mai" },
      now: t0,
    });
    expect(switched.active.modeId).toBe("sleep");
    expect(switched.active.previousModeId).toBe("work");
    expect(switched.active.endsAt).toBe(endsAt);
    expect(switched.previous?.modeId).toBe("work");
    expect(nextContactModeExpiryAt()).toBe(endsAt);

    // Extending Sleep's endsAt keeps previousModeId = "work" (not "sleep").
    const extendedEndsAt = "2026-11-30T23:30:00.000Z";
    const extended = switchContactMode({
      modeId: "sleep",
      endsAt: extendedEndsAt,
      now: t0 + 60_000,
    });
    expect(extended.active.previousModeId).toBe("work");
    expect(extended.active.endsAt).toBe(extendedEndsAt);

    // Note (P3-5): N-06 has no delivery path yet, so this count assertion cannot fail until N-07 wires
    // the router. The real no-replay-on-expiry proof belongs to N-07.
    const deliveryCountBefore = (
      getOrchestrationDb().prepare("SELECT COUNT(*) AS cnt FROM operator_request_deliveries").get() as { cnt: number }
    ).cnt;

    const events: ContactModesChangedPayload[] = [];
    const unsub = onContactModesChanged((payload) => events.push(payload));
    startContactModeExpiryScheduler();

    try {
      // Advance past extendedEndsAt; the scheduler fires and reverts Sleep -> Work.
      await vi.advanceTimersByTimeAsync(90 * 60_000 + 1_000);

      const afterExpiry = getActiveContactMode(operator.id, Date.now());
      expect(afterExpiry?.modeId).toBe("work");
      expect(afterExpiry?.modeName).toBe("Work");
      expect(afterExpiry?.endsAt).toBeUndefined();
      expect(afterExpiry?.previousModeId).toBeUndefined();
      expect(afterExpiry?.setBy).toEqual({
        kind: "system",
        id: "mode-expiry",
        label: "Mode ended",
      });
      expect(nextContactModeExpiryAt()).toBeNull();
      expect(events.some((e) => e.activeModeId === "work" && e.endsAt === undefined)).toBe(true);

      const deliveryCountAfter = (
        getOrchestrationDb().prepare("SELECT COUNT(*) AS cnt FROM operator_request_deliveries").get() as { cnt: number }
      ).cnt;
      expect(deliveryCountAfter).toBe(deliveryCountBefore);
    } finally {
      unsub();
      stopContactModeExpiryScheduler();
    }
  });

  it("supports one-off overrides, manual end, and read-time expiry fallback when previousModeId was deleted", () => {
    const t0 = Date.parse("2026-11-30T18:00:00.000Z");
    registerFakeSelfRegisteredChannels({ phoneAvailable: true });
    ensureOperatorCard();

    // Create custom mode, switch to it, switch to a timed one-off override, then delete the custom mode.
    const custom = createContactMode({
      name: "Temporary Base",
      routing: makeRouting(["push"]),
      now: t0,
    });
    switchContactMode({ modeId: custom.mode.id, now: t0 + 1_000 });
    const overrideResult = switchContactMode({
      override: {
        name: "Email Only Hour",
        routing: makeRouting(["email"], ["email"]),
        instructions: "Only email for an hour",
      },
      endsAt: new Date(t0 + 3_600_000).toISOString(),
      now: t0 + 2_000,
    });
    expect(overrideResult.active.modeId).toBeNull();
    expect(overrideResult.active.modeName).toBe("Email Only Hour");
    expect(overrideResult.active.overrideRouting?.urgent.channels).toEqual(["email"]);
    expect(overrideResult.active.previousModeId).toBe(custom.mode.id);

    // Deleting the previous mode clears previousModeId and previousEndsAt.
    deleteContactMode({ modeId: custom.mode.id, now: t0 + 3_000 });

    // Read-time expiry after endsAt falls back to "current".
    const reverted = getActiveContactMode(undefined, t0 + 3_600_001);
    expect(reverted?.modeId).toBe("current");
    expect(reverted?.overrideRouting).toBeUndefined();
    expect(reverted?.endsAt).toBeUndefined();

    // Ending an already-permanent Current mode is a clean no-op.
    const noOp = endContactMode({ now: t0 + 3_600_002 });
    expect(noOp.ended).toBe(false);
    expect(noOp.active?.modeId).toBe("current");

    // Switching to Sleep then calling endContactMode manually restores Current.
    switchContactMode({ modeId: "sleep", now: t0 + 3_600_003 });
    const ended = endContactMode({ now: t0 + 3_600_004 });
    expect(ended.ended).toBe(true);
    expect(ended.active?.modeId).toBe("current");
  });

  it("preserves the outer end time for a timed mode inside a timed mode (P2-1)", () => {
    const t21 = Date.parse("2026-11-30T21:00:00.000Z");
    const t22 = Date.parse("2026-11-30T22:00:00.000Z");
    const t23 = Date.parse("2026-11-30T23:00:00.000Z");
    const t2301 = Date.parse("2026-11-30T23:01:00.000Z");
    const t07 = Date.parse("2026-12-01T07:00:00.000Z");
    const t0701 = Date.parse("2026-12-01T07:01:00.000Z");
    ensureOperatorCard();

    // 1. Work -> Sleep until 07:00.
    switchContactMode({ modeId: "work", now: t21 });
    switchContactMode({ modeId: "sleep", endsAt: new Date(t07).toISOString(), now: t21 + 1_000 });

    // 2. At 22:00, inner one-hour override until 23:00.
    const inner = switchContactMode({
      override: { name: "Email hour", routing: makeRouting(["email"], ["email"]) },
      endsAt: new Date(t23).toISOString(),
      now: t22,
    });
    expect(inner.active.previousModeId).toBe("sleep");
    expect(inner.active.previousEndsAt).toBe(new Date(t07).toISOString());

    // 3. At 23:01, override expires: Sleep comes back WITH its 07:00 end intact.
    const afterInner = getActiveContactMode(undefined, t2301);
    expect(afterInner?.modeId).toBe("sleep");
    expect(afterInner?.endsAt).toBe(new Date(t07).toISOString());
    expect(afterInner?.previousEndsAt).toBeUndefined();

    // 4. At 07:01, Sleep expires and falls back to Current (never stuck on Sleep).
    const afterOuter = getActiveContactMode(undefined, t0701);
    expect(afterOuter?.modeId).toBe("current");
    expect(afterOuter?.endsAt).toBeUndefined();

    // 5. If the inner timed mode outlives the outer timed mode, reverting falls straight back to Current.
    const t10 = Date.parse("2026-12-01T10:00:00.000Z");
    const t11 = Date.parse("2026-12-01T11:00:00.000Z");
    const t12 = Date.parse("2026-12-01T12:00:00.000Z");
    switchContactMode({ modeId: "sleep", endsAt: new Date(t11).toISOString(), now: t10 });
    switchContactMode({
      override: { name: "Longer override", routing: makeRouting(["email"]) },
      endsAt: new Date(t12).toISOString(),
      now: t10 + 1_000,
    });
    const afterLonger = getActiveContactMode(undefined, t12 + 1_000);
    expect(afterLonger?.modeId).toBe("current");
    expect(afterLonger?.endsAt).toBeUndefined();
  });

  it("ends a permanent mode to Current rather than a stale previous mode (P3-4)", () => {
    const t0 = Date.parse("2026-11-30T21:00:00.000Z");
    ensureOperatorCard();

    switchContactMode({ modeId: "work", now: t0 });
    switchContactMode({ modeId: "sleep", endsAt: new Date(t0 + 8 * 3_600_000).toISOString(), now: t0 + 1_000 });
    // Permanent switch to Home clears any stale previousModeId/previousEndsAt.
    const home = switchContactMode({ modeId: "home", now: t0 + 2_000 });
    expect(home.active.modeId).toBe("home");
    expect(home.active.endsAt).toBeUndefined();
    expect(home.active.previousModeId).toBeUndefined();
    expect(home.active.previousEndsAt).toBeUndefined();

    // Ending permanent Home goes to Current (never back to Sleep).
    const ended = endContactMode({ now: t0 + 3_000 });
    expect(ended.ended).toBe(true);
    expect(ended.active?.modeId).toBe("current");
  });

  it("scopes built-in mode ids per contact via composite primary key (P3-2)", () => {
    const operator = ensureOperatorCard();
    const teammate = createContact({ listId: MAIN_LIST_ID, displayName: "Teammate", kind: "team" });
    listContactModes(operator.id);

    const nowIso = new Date().toISOString();
    getOrchestrationDb()
      .prepare(`
        INSERT INTO contact_modes (id, contactId, name, builtIn, routing, instructions, createdAt, updatedAt)
        VALUES (?, ?, ?, 1, ?, '', ?, ?)
      `)
      .run("current", teammate.id, "Current", JSON.stringify(makeRouting(["email"])), nowIso, nowIso);

    expect(getContactMode(operator.id, "current").mode?.contactId).toBe(operator.id);
    expect(getContactMode(teammate.id, "current").mode?.contactId).toBe(teammate.id);
    expect(getContactMode(teammate.id, "current").mode?.routing.urgent.channels).toEqual(["email"]);
  });

  it("preserves operator modes across selective import of the Main contact list (P3-1)", async () => {
    const operator = ensureOperatorCard();
    const removed = createContact({ listId: MAIN_LIST_ID, displayName: "Old Contact", kind: "external" });
    const custom = createContactMode({
      contactId: operator.id,
      name: "Flight Mode",
      routing: makeRouting(["telegram"]),
      instructions: "Keep messages short.",
    });
    updateContactMode({ contactId: operator.id, modeId: "work", instructions: "Edited work instructions." });
    switchContactMode({ contactId: operator.id, modeId: custom.mode.id });
    createContactMode({
      contactId: removed.id,
      name: "Removed Mode",
      routing: makeRouting(["email"]),
    });

    const db = getOrchestrationDb();
    const listRow = db.prepare("SELECT * FROM contact_lists WHERE id = ?").get(MAIN_LIST_ID) as Record<string, unknown>;
    const opRow = db.prepare("SELECT * FROM contacts WHERE id = ?").get(operator.id) as Record<string, unknown>;
    const stagingDir = path.join(tmpDir, "staging");
    const bundleDir = path.join(stagingDir, "contactLists", flowArchiveSegment(MAIN_LIST_ID));
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.writeFileSync(
      path.join(bundleDir, "bundle.json"),
      JSON.stringify({
        list: listRow,
        contacts: [{ ...opRow, displayName: "Updated Operator Name" }],
        channels: [],
      }),
      "utf8",
    );

    const applied = await contactListApplier.apply(
      {
        id: MAIN_LIST_ID,
        type: "contactList",
        name: "Main",
        path: `contactLists/${MAIN_LIST_ID}/bundle.json`,
        sha256: "0".repeat(64),
        bytes: 0,
        deps: [],
        partNumber: 1,
      },
      { stagingDir, resolution: "overwrite", includeSecrets: false },
    );
    expect(applied).toBe(true);

    // Operator's modes, edits, and active mode survive intact.
    const after = listContactModes(operator.id);
    expect(after.active?.modeId).toBe(custom.mode.id);
    expect(after.modes.find((m) => m.id === custom.mode.id)?.instructions).toBe("Keep messages short.");
    expect(after.modes.find((m) => m.id === "work")?.instructions).toBe("Edited work instructions.");

    // Removed contact (not in imported bundle) and its modes were cleaned up by cascade.
    const removedModes = db
      .prepare("SELECT COUNT(*) AS cnt FROM contact_modes WHERE contactId = ?")
      .get(removed.id) as {
      cnt: number;
    };
    expect(removedModes.cnt).toBe(0);
  });

  it("resets absent columns on older-format contact rows while preserving modes (P2-3)", async () => {
    const operator = ensureOperatorCard();
    const db = getOrchestrationDb();
    db.prepare(
      `UPDATE contacts
          SET description = 'target desc',
              agentNotes = 'target notes',
              timezone = 'Europe/Malta',
              language = 'mt',
              tags = '["old-tag"]'
        WHERE id = ?`,
    ).run(operator.id);

    const custom = createContactMode({
      contactId: operator.id,
      name: "Silent Flight",
      routing: makeRouting(["telegram"]),
      instructions: "Keep brief.",
    });
    switchContactMode({ contactId: operator.id, modeId: custom.mode.id });

    const listRow = db.prepare("SELECT * FROM contact_lists WHERE id = ?").get(MAIN_LIST_ID) as Record<string, unknown>;
    const opRow = db.prepare("SELECT * FROM contacts WHERE id = ?").get(operator.id) as Record<string, unknown>;
    // Simulate a backup from an older build that predates description/agentNotes/timezone/language/tags.
    const olderRow: Record<string, unknown> = { ...opRow, displayName: "Older Backup Name" };
    delete olderRow.description;
    delete olderRow.agentNotes;
    delete olderRow.timezone;
    delete olderRow.language;
    delete olderRow.tags;

    const stagingDir = path.join(tmpDir, "staging-older");
    const bundleDir = path.join(stagingDir, "contactLists", flowArchiveSegment(MAIN_LIST_ID));
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.writeFileSync(
      path.join(bundleDir, "bundle.json"),
      JSON.stringify({ list: listRow, contacts: [olderRow], channels: [] }),
      "utf8",
    );

    const applied = await contactListApplier.apply(
      {
        id: MAIN_LIST_ID,
        type: "contactList",
        name: "Main",
        path: `contactLists/${MAIN_LIST_ID}/bundle.json`,
        sha256: "0".repeat(64),
        bytes: 0,
        deps: [],
        partNumber: 1,
      },
      { stagingDir, resolution: "overwrite", includeSecrets: false },
    );
    expect(applied).toBe(true);

    // Absent columns are reset to NULL or their declared defaults — nothing old survives.
    const restoredRow = db.prepare("SELECT * FROM contacts WHERE id = ?").get(operator.id) as Record<string, unknown>;
    expect(restoredRow.displayName).toBe("Older Backup Name");
    expect(restoredRow.description).toBeNull();
    expect(restoredRow.agentNotes).toBeNull();
    expect(restoredRow.timezone).toBeNull();
    expect(restoredRow.language).toBeNull();
    expect(restoredRow.tags).toBe("[]");

    // Modes and active mode on the surviving operator row stay intact.
    const after = listContactModes(operator.id);
    expect(after.active?.modeId).toBe(custom.mode.id);
    expect(after.modes.find((m) => m.id === custom.mode.id)?.instructions).toBe("Keep brief.");
  });

  it("clears isPrimary and handle before upserting surviving contacts during Main restore (N10)", async () => {
    const primaryOp = ensureOperatorCard();
    const secondaryOp = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Second Operator",
      kind: "operator",
      isPrimary: false,
    });
    const db = getOrchestrationDb();
    const listRow = db.prepare("SELECT * FROM contact_lists WHERE id = ?").get(MAIN_LIST_ID) as Record<string, unknown>;
    const rowA = db.prepare("SELECT * FROM contacts WHERE id = ?").get(primaryOp.id) as Record<string, unknown>;
    const rowB = db.prepare("SELECT * FROM contacts WHERE id = ?").get(secondaryOp.id) as Record<string, unknown>;

    // Swap both isPrimary and handle between two surviving contacts, placing the newly primary row first.
    // Without clearing isPrimary and handle on surviving rows first, upserting rowB would collide on
    // idx_contacts_primary_per_list_kind and idx_contacts_handle.
    const stagingDir = path.join(tmpDir, "staging-swap");
    const bundleDir = path.join(stagingDir, "contactLists", flowArchiveSegment(MAIN_LIST_ID));
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.writeFileSync(
      path.join(bundleDir, "bundle.json"),
      JSON.stringify({
        list: listRow,
        contacts: [
          { ...rowB, isPrimary: 1, handle: rowA.handle },
          { ...rowA, isPrimary: 0, handle: rowB.handle },
        ],
        channels: [],
      }),
      "utf8",
    );

    const applied = await contactListApplier.apply(
      {
        id: MAIN_LIST_ID,
        type: "contactList",
        name: "Main",
        path: `contactLists/${MAIN_LIST_ID}/bundle.json`,
        sha256: "0".repeat(64),
        bytes: 0,
        deps: [],
        partNumber: 1,
      },
      { stagingDir, resolution: "overwrite", includeSecrets: false },
    );
    expect(applied).toBe(true);

    const afterA = db.prepare("SELECT isPrimary, handle FROM contacts WHERE id = ?").get(primaryOp.id) as {
      isPrimary: number;
      handle: string | null;
    };
    const afterB = db.prepare("SELECT isPrimary, handle FROM contacts WHERE id = ?").get(secondaryOp.id) as {
      isPrimary: number;
      handle: string | null;
    };
    expect(afterB.isPrimary).toBe(1);
    expect(afterA.isPrimary).toBe(0);
    expect(afterB.handle).toBe(rowA.handle);
    expect(afterA.handle).toBe(rowB.handle);
  });

  it("expires due offset endsAt timestamps cleanly without spinning the deadline timer", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-30T19:05:00.000Z");
    vi.setSystemTime(now);

    const operator = ensureOperatorCard();
    switchContactMode({ modeId: "work", now: now - 600_000 });
    switchContactMode({
      modeId: "sleep",
      endsAt: "2026-11-30T22:00:00.000Z",
      now: now - 300_000,
    });
    // Hand-edited offset endsAt (21:00+02:00 == 19:00Z, already due at 19:05Z, even though lexicographically > 19:05Z).
    getOrchestrationDb()
      .prepare("UPDATE contact_active_modes SET endsAt = ? WHERE contactId = ?")
      .run("2026-11-30T21:00:00+02:00", operator.id);

    expect(nextContactModeExpiryAt()).toBe("2026-11-30T19:00:00.000Z");

    startContactModeExpiryScheduler();
    try {
      await vi.advanceTimersByTimeAsync(200);
      expect(getActiveContactMode(operator.id, Date.now())?.modeId).toBe("work");
      expect(nextContactModeExpiryAt()).toBeNull();
    } finally {
      stopContactModeExpiryScheduler();
    }
  });

  it("logs and skips corrupt due active mode rows without spinning the deadline timer (P3-7)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-11-30T20:00:00.000Z");
    vi.setSystemTime(t0);

    const operator = ensureOperatorCard();
    const teammate = createContact({ listId: MAIN_LIST_ID, displayName: "Valid Teammate", kind: "team" });
    listContactModes(operator.id, { now: t0 });

    const dueIso = new Date(t0 + 1_000).toISOString();
    // Corrupt operator's active row with invalid JSON in setBy and a due endsAt.
    getOrchestrationDb()
      .prepare("UPDATE contact_active_modes SET setBy = '{corrupt', endsAt = ?, updatedAt = ? WHERE contactId = ?")
      .run(dueIso, new Date(t0).toISOString(), operator.id);

    // Give teammate a valid due override at the same timestamp.
    switchContactMode({
      contactId: teammate.id,
      override: { routing: makeRouting(["email"]) },
      endsAt: dueIso,
      now: t0,
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    startContactModeExpiryScheduler();
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      // Corrupt row was logged once and skipped; timer stopped scheduling it instead of spinning.
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(nextContactModeExpiryAt()).toBeNull();
      // Valid teammate's due override still expired cleanly.
      expect(getActiveContactMode(teammate.id, Date.now())).toBeNull();
    } finally {
      warnSpy.mockRestore();
      stopContactModeExpiryScheduler();
    }
  });

  it("clears active override cleanly on expiry for a non-operator contact with no saved modes", () => {
    const t0 = Date.parse("2026-11-30T19:00:00.000Z");
    const guest = createContact({ listId: MAIN_LIST_ID, displayName: "Guest", kind: "external" });
    switchContactMode({
      contactId: guest.id,
      override: { routing: makeRouting(["email"]) },
      endsAt: new Date(t0 + 60_000).toISOString(),
      now: t0,
    });
    expect(getActiveContactMode(guest.id, t0 + 1_000)?.modeName).toBe("Custom");

    const reverted = expireDueContactModes(t0 + 60_001);
    expect(reverted).toEqual([guest.id]);
    expect(getActiveContactMode(guest.id, t0 + 60_002)).toBeNull();
  });

  it("warns urgent_goes_nowhere for disabled plugins and evaluates channel availability once per channel id", () => {
    const canDeliverNowSpy = vi.fn(() => ({ ok: false as const, reason: "account_disabled" }));
    registerNotificationChannel({
      id: "slack",
      declare: () => ({
        id: "slack",
        label: "Slack",
        addressing: {
          kind: "configured",
          fields: [{ key: "user_id", label: "User ID" }],
          multiple: true,
        },
        payload: { content: "full", markdown: true },
        answering: { modes: ["buttons", "text-reply"] },
        canUpdate: true,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: canDeliverNowSpy,
      deliver: async () => ({ ok: true }),
    });

    const operator = ensureOperatorCard();
    addChannel({
      contactId: operator.id,
      channel: "slack",
      address: "U_ONE",
      urgencies: [],
      priority: 0,
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    addChannel({
      contactId: operator.id,
      channel: "slack",
      address: "U_TWO",
      urgencies: [],
      priority: 0,
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });

    const saved = createContactMode({
      name: "Slack Only",
      routing: makeRouting(["slack"]),
    });
    expect(saved.warnings).toHaveLength(1);
    expect(saved.warnings[0]?.code).toBe("urgent_goes_nowhere");
    // Availability was queried once for "slack", not once per contact_channels row.
    expect(canDeliverNowSpy).toHaveBeenCalledTimes(1);
  });

  it("rewrites seeded Current mode atomically when writeOperatorChannelConfig or writeMigratedOperatorRouting updates routing (P2-4, Probe B)", async () => {
    fs.writeFileSync(path.join(tmpDir, "operator.json"), JSON.stringify(OPERATOR_JSON_FIXTURE), "utf8");
    registerFakeSelfRegisteredChannels({ phoneAvailable: true });

    const operator = ensureOperatorCard();

    // Step 1: Seed Current from operator.json (telegram + in-app + push at Urgent/Normal; telegram + in-app at Low).
    const initial = listContactModes(operator.id);
    expect(initial.modes.find((m) => m.id === "current")?.routing).toEqual({
      urgent: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
    });

    const modeEvents: ContactModesChangedPayload[] = [];
    const contactEvents: string[][] = [];
    const unsubModes = onContactModesChanged((payload) => modeEvents.push(payload));
    const unsubContacts = onContactsChanged(({ ids }) => contactEvents.push([...ids]));

    try {
      // Step 2: Update routing through writeOperatorChannelConfig (used by set_routing and Alerts page).
      await writeOperatorChannelConfig({
        routing: {
          critical: ["email", "in-app"],
          normal: ["in-app"],
          fyi: [],
        },
      });

      // Step 3: Current immediately follows the new routing.
      expect(getContactMode(operator.id, "current").mode?.routing).toEqual({
        urgent: { channels: ["email", "in-app", "push"], strategy: "all-at-once" },
        normal: { channels: ["in-app", "push"], strategy: "all-at-once" },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      });
      expect(modeEvents).toHaveLength(1);
      expect(modeEvents[0]?.contactId).toBe(operator.id);
      expect(modeEvents[0]?.activeModeId).toBe("current");
      expect(contactEvents.some((ids) => ids.includes(operator.id))).toBe(true);

      // Direct writeMigratedOperatorRouting with canonical keys also rewrites Current in the same transaction.
      writeMigratedOperatorRouting({
        urgent: ["telegram"],
        normal: ["email"],
        low: ["telegram"],
      });
      expect(getContactMode(operator.id, "current").mode?.routing).toEqual({
        urgent: { channels: ["telegram", "push", "in-app"], strategy: "all-at-once" },
        normal: { channels: ["email", "push", "in-app"], strategy: "all-at-once" },
        low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
      });

      // Channel-only write (routing omitted) leaves Current untouched.
      await writeOperatorChannelConfig({
        channels: OPERATOR_JSON_FIXTURE.channels,
      });
      expect(getContactMode(operator.id, "current").mode?.routing).toEqual({
        urgent: { channels: ["telegram", "push", "in-app"], strategy: "all-at-once" },
        normal: { channels: ["email", "push", "in-app"], strategy: "all-at-once" },
        low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
      });
    } finally {
      unsubModes();
      unsubContacts();
    }
  });

  it("restricts primary operator card mode resolution to operator-vouched and self-registered rows while non-operator contacts keep all rows (P2-5, Probe A)", () => {
    registerFakeSelfRegisteredChannels({ phoneAvailable: true });

    const operator = ensureOperatorCard();
    const unverifiedWhatsapp = addChannel({
      contactId: operator.id,
      channel: "whatsapp",
      address: "+15550100001",
      urgencies: [],
      priority: 0,
      verified: false,
    });
    const primaryEmail = addChannel({
      contactId: operator.id,
      channel: "email",
      account: "masked-email-account",
      address: "primary-operator@example.test", // pii-ok: synthetic masked test fixture
      urgencies: [],
      priority: 0,
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });
    const secondEmail = addChannel({
      contactId: operator.id,
      channel: "email",
      address: "secondary-unvouched@example.test", // pii-ok: synthetic masked test fixture
      urgencies: [],
      priority: 0,
      verified: true,
    });
    const agentEmail = addChannel({
      contactId: operator.id,
      channel: "email",
      address: "agent-vouched@example.test", // pii-ok: synthetic masked test fixture
      urgencies: [],
      priority: 0,
      verified: true,
      verifiedBy: "agent",
    });
    const primaryTelegram = addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "masked-telegram-chat-1",
      urgencies: [],
      priority: 0,
      verified: true,
      verifiedBy: OPERATOR_VERIFIER,
    });

    const listed = listContactModes(operator.id);
    const workMode = listed.modes.find((m) => m.id === "work")!;

    // Probe A: Work's Urgent rule ("*") resolves ONLY to operator-vouched email (primary),
    // operator-vouched telegram, and self-registered in-app & push.
    const operatorRows = listModeCardRowsForContact(operator.id);
    expect(operatorRows.map((row) => row.id)).toEqual([
      primaryEmail.id,
      primaryTelegram.id,
      "self:in-app",
      "self:push",
    ]);
    expect(operatorRows.find((row) => row.id === primaryEmail.id)?.verifiedBy).toBe(OPERATOR_VERIFIER);

    const workUrgentSteps = resolveModeChannelRefs(workMode.routing.urgent.channels, operatorRows);
    expect(workUrgentSteps.map((step) => ({ channel: step.channel, rowIds: step.rows.map((r) => r.id) }))).toEqual([
      { channel: "email", rowIds: [primaryEmail.id] },
      { channel: "telegram", rowIds: [primaryTelegram.id] },
      { channel: "in-app", rowIds: ["self:in-app"] },
      { channel: "push", rowIds: ["self:push"] },
    ]);

    // Channel refs and row:<id> refs never reach unverified or non-operator-vouched rows on the operator card.
    expect(resolveModeChannelRefs(["email"], operatorRows).flatMap((s) => s.rows.map((r) => r.id))).toEqual([
      primaryEmail.id,
    ]);
    expect(resolveModeChannelRefs(["whatsapp", `row:${unverifiedWhatsapp.id}`], operatorRows)).toEqual([]);
    expect(resolveModeChannelRefs([`row:${secondEmail.id}`, `row:${agentEmail.id}`], operatorRows)).toEqual([]);

    // Unverified operator rows never silence urgent_goes_nowhere warnings.
    const whatsappOnly = createContactMode({
      contactId: operator.id,
      name: "WhatsApp Only",
      routing: makeRouting(["whatsapp"]),
    });
    expect(whatsappOnly.warnings).toHaveLength(1);
    expect(whatsappOnly.warnings[0]?.code).toBe("urgent_goes_nowhere");

    // Non-operator contacts have no operator vouching and keep all their card rows.
    const teammate = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Teammate",
      kind: "team",
    });
    const teammateWhatsapp = addChannel({
      contactId: teammate.id,
      channel: "whatsapp",
      address: "+15550100002",
      urgencies: [],
      priority: 0,
      verified: false,
    });
    const teammateEmail = addChannel({
      contactId: teammate.id,
      channel: "email",
      address: "teammate@example.test", // pii-ok: synthetic masked test fixture
      urgencies: [],
      priority: 0,
      verified: true,
    });
    const teammateRows = listModeCardRowsForContact(teammate.id);
    expect(teammateRows.map((row) => row.id)).toEqual([teammateWhatsapp.id, teammateEmail.id]);
    expect(resolveModeChannelRefs(["*"], teammateRows).map((s) => s.channel)).toEqual(["whatsapp", "email"]);
  });
});

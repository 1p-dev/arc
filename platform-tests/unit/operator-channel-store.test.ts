import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const canon = vi.hoisted(() => ({ statePath: vi.fn(), configHomePath: vi.fn() }));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  playerOneStatePath: canon.statePath,
  playerOneConfigHomePath: canon.configHomePath,
}));

import {
  migrateOperatorJsonToContactCard,
  readLegacyOperatorJsonDocument,
  readMigratedOperatorRouting,
  readOperatorChannelConfig,
  resolveOperatorChannelConfigPaths,
  writeOperatorChannelConfig,
  type OperatorChannelConfigPaths,
} from "../../runtime/src/channels/operator/store.js";
import { reorderChannels } from "../../runtime/src/flowdown/runtime/contacts.js";
import { ensureOperatorCard, listOperatorCardChannelRows } from "../../runtime/src/flowdown/runtime/operator-card.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
  type NotificationChannel,
} from "../../runtime/src/notifications/index.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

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
  };
}

let root: string;
let paths: OperatorChannelConfigPaths;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-config-store-"));
  paths = {
    canonical: path.join(root, "state", "operator.json"),
    legacy: path.join(root, "home", ".1p", "operator.json"),
  };
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  clearNotificationChannelsForTests();
  registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
  registerNotificationChannel(makeConfiguredStub("slack", "user_id"));
});

afterEach(() => {
  clearNotificationChannelsForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`, "utf8");
}

describe("operator channel config store (contact-card backed, N-05)", () => {
  it("reads legacy operator.json strictly read-only, preferring canonical over historical and falling back on malformed JSON", () => {
    const legacy = { channels: { telegram: [{ chat_id: "example" }] }, routing: { fyi: ["in-app"] } };
    writeJson(paths.legacy, legacy);

    // Fallback to historical copy does NOT write canonical on disk.
    expect(readLegacyOperatorJsonDocument(paths)).toEqual(legacy);
    expect(fs.existsSync(paths.canonical)).toBe(false);

    // Malformed canonical falls back to historical without touching either file.
    fs.mkdirSync(path.dirname(paths.canonical), { recursive: true });
    fs.writeFileSync(paths.canonical, "{", "utf8");
    expect(readLegacyOperatorJsonDocument(paths)).toEqual(legacy);
    expect(fs.readFileSync(paths.canonical, "utf8")).toBe("{");

    // Array canonical is rejected and falls back to historical.
    writeJson(paths.canonical, []);
    expect(readLegacyOperatorJsonDocument(paths)).toEqual(legacy);

    // Valid canonical takes precedence over historical.
    const canonical = { channels: { slack: [{ user_id: "u1" }] }, routing: {} };
    writeJson(paths.canonical, canonical);
    expect(readLegacyOperatorJsonDocument(paths)).toEqual(canonical);
  });

  it("migrates operator.json once onto the operator contact card and never reads or writes operator.json afterwards", () => {
    const legacy = {
      channels: { telegram: [{ chat_id: "12345", label: "personal" }] },
      routing: { critical: ["telegram", "in-app"], normal: ["telegram"] },
    };
    writeJson(paths.legacy, legacy);
    const rawBefore = fs.readFileSync(paths.legacy, "utf8");

    expect(readOperatorChannelConfig(paths)).toEqual({
      ...legacy,
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
    });
    // Neither canonical nor legacy operator.json was created or modified.
    expect(fs.existsSync(paths.canonical)).toBe(false);
    expect(fs.readFileSync(paths.legacy, "utf8")).toBe(rawBefore);

    // Second migration call is a no-op; mutating operator.json afterwards has no effect.
    expect(migrateOperatorJsonToContactCard(paths).alreadyMigrated).toBe(true);
    writeJson(paths.legacy, { channels: { slack: [{ user_id: "ignored" }] }, routing: { fyi: ["slack"] } });
    expect(readOperatorChannelConfig(paths)).toEqual({
      ...legacy,
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
    });
  });

  it("writes channel targets and routing to the operator contact card without touching operator.json, preserving row ids and self-registered markers", async () => {
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => false,
        emitAlert: () => {},
      }),
    );

    const legacyBefore = { channels: { telegram: [{ chat_id: "1" }] }, routing: {} };
    writeJson(paths.legacy, legacyBefore);
    const rawLegacyBefore = fs.readFileSync(paths.legacy, "utf8");

    // Trigger migration, then reorder to persist a self-registered marker for in-app.
    readOperatorChannelConfig(paths);
    const card = ensureOperatorCard();
    const initialRows = listOperatorCardChannelRows();
    const tgRowId = initialRows.find((r) => r.channel === "telegram")!.id;
    reorderChannels(card.id, ["self:in-app", tgRowId]);

    // Write updated config via writeOperatorChannelConfig: keep telegram unchanged, add slack.
    const next = {
      channels: {
        telegram: [{ chat_id: "1" }],
        slack: [{ user_id: "u-9", label: "work" }],
      },
      routing: { critical: ["telegram", "slack"] },
    };
    await writeOperatorChannelConfig(next, paths);

    // operator.json stays untouched on disk for rollback safety.
    expect(fs.existsSync(paths.canonical)).toBe(false);
    expect(fs.readFileSync(paths.legacy, "utf8")).toBe(rawLegacyBefore);

    // Read-back matches what was written, existing telegram row id is preserved, and self-registered marker survived.
    expect(readOperatorChannelConfig(paths)).toEqual({
      ...next,
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
    });
    expect(readMigratedOperatorRouting(paths)).toEqual(next.routing);
    const afterRows = listOperatorCardChannelRows();
    expect(afterRows.find((r) => r.channel === "telegram")?.id).toBe(tgRowId);
    expect(afterRows.some((r) => r.channel === "in-app" && r.selfRegistered)).toBe(true);
  });
});

describe("operator channel config paths (D2)", () => {
  it("resolves both copies through the canon resolvers, never a literal path", () => {
    canon.statePath.mockReturnValue("/resolved/state/operator.json");
    canon.configHomePath.mockReturnValue("/resolved/config/operator.json");

    expect(resolveOperatorChannelConfigPaths()).toEqual({
      canonical: "/resolved/state/operator.json",
      legacy: "/resolved/config/operator.json",
    });
    expect(canon.statePath).toHaveBeenCalledWith("operator.json");
    expect(canon.configHomePath).toHaveBeenCalledWith("operator.json");
  });

  it("writes to the operator contact card through default resolvers without creating operator.json on disk", async () => {
    const canonical = path.join(root, "resolved-state", "operator.json");
    const legacy = path.join(root, "resolved-home", "operator.json");
    canon.statePath.mockReturnValue(canonical);
    canon.configHomePath.mockReturnValue(legacy);

    await writeOperatorChannelConfig({ channels: { telegram: [{ chat_id: "1" }] }, routing: {} });

    expect(fs.existsSync(canonical)).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(readOperatorChannelConfig()).toEqual({
      channels: { telegram: [{ chat_id: "1" }] },
      routing: {},
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
    });
  });
});

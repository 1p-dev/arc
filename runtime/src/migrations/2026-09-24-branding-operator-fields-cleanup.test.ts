import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { brandingFile } from "../branding/paths.js";
import { LEGACY_USER_AVATAR_FILE } from "../branding/spec.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { readLegacyOperatorSiteSettings, writeSiteSettings } from "../platform/site-settings.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import {
  migration as cardMigration,
  OPERATOR_CARD_FROM_BRANDING_ID,
} from "./2026-09-23-operator-card-from-branding.js";
import {
  BRANDING_OPERATOR_FIELDS_CLEANUP_ID,
  BRANDING_OPERATOR_FIELDS_KEPT_DAYS,
  createBrandingOperatorFieldsCleanupMigration,
} from "./2026-09-24-branding-operator-fields-cleanup.js";
import {
  PLAYER_ONE_MIGRATIONS,
  playerOneMigrationMarkerKey,
  preparePlayerOneMigrations,
  runPlayerOneMigrations,
} from "./index.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

/**
 * The operator's old Branding fields go, once the move onto their card has
 * read them: driven through the common runner exactly as boot drives it.
 *
 * The cases that bite are the ORDER and the WAIT: a cleanup that ran before
 * the move (or after a move that failed) would lose the operator's name and
 * picture for good, and one that ran within fourteen days of the move would
 * leave a rollback to the build before it with nothing to read ({a80}'s
 * ruling, 2026-09-24). The clock is the cleanup's own `now`, and the move's
 * `completedAt` is set on its marker, so the day boundary is exact.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The cleanup, reading the given clock. */
let clock = Date.now();
const cleanup = createBrandingOperatorFieldsCleanupMigration({ now: () => clock });

/** Say the move completed `days` ago by the cleanup's clock. */
function moveCompleted(daysAgo: number): void {
  const key = playerOneMigrationMarkerKey(OPERATOR_CARD_FROM_BRANDING_ID);
  const row = getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as { value: string };
  const value = {
    ...(JSON.parse(row.value) as Record<string, unknown>),
    completedAt: new Date(clock - daysAgo * DAY_MS).toISOString(),
  };
  getPlayerOneDb().prepare("UPDATE player_one_meta SET value = ? WHERE key = ?").run(JSON.stringify(value), key);
}

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PICTURE = `data:image/png;base64,${ONE_PIXEL_PNG.toString("base64")}`;

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let stateDir: string;
let previousStateDir: string | undefined;
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

function settingsFile(): string {
  return path.join(stateDir, "site-settings.json");
}

// `brandingCompletedAt` stands for a live setting. `accentColor` is one of
// Branding's colours, retired on 2026-10-13 (private-repo/1p/plans/ui-shell/ B66) with no
// migration of its own: it stays inert in the file until the next settings
// write, so this cleanup must leave it exactly as it found it.
const OTHER_SETTINGS = { brandingCompletedAt: "2026-09-01T00:00:00.000Z", accentColor: "#5354D8" };

function writeBranding(settings: Record<string, unknown>): void {
  fs.writeFileSync(
    settingsFile(),
    JSON.stringify({ siteName: "Acme", siteDescription: "Example", ...OTHER_SETTINGS, ...settings }, null, 2),
  );
}

function storedSettings(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as Record<string, unknown>;
}

function writeOldAvatar(): string {
  const file = brandingFile(stateDir, LEGACY_USER_AVATAR_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ONE_PIXEL_PNG);
  return file;
}

async function boot(migrations: readonly PlayerOneMigration[]) {
  const prepared = await preparePlayerOneMigrations({ migrations, log });
  return runPlayerOneMigrations({ migrations, log, prepared });
}

function marked(id: string): boolean {
  return Boolean(
    getPlayerOneDb().prepare("SELECT 1 FROM player_one_meta WHERE key = ?").get(playerOneMigrationMarkerKey(id)),
  );
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "branding-operator-cleanup-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  claimGatewayProcessOwnership();
  lines = [];
  clock = Date.now();
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the Branding operator fields cleanup", () => {
  it("is registered with the common runner, after the move it waits for", () => {
    const ids = PLAYER_ONE_MIGRATIONS.map((entry) => entry.id);
    expect(ids).toContain(BRANDING_OPERATOR_FIELDS_CLEANUP_ID);
    expect(BRANDING_OPERATOR_FIELDS_CLEANUP_ID > OPERATOR_CARD_FROM_BRANDING_ID).toBe(true);
    expect(BRANDING_OPERATOR_FIELDS_KEPT_DAYS).toBe(14);
  });

  it("keeps the fields on the boot of the move, and removes them once the move is fourteen days old", async () => {
    writeBranding({ userName: "Ada Example", userRole: "Head of AI", userAvatarDataUrl: PICTURE });
    const oldAvatar = writeOldAvatar();
    const before = fs.readFileSync(settingsFile(), "utf8");

    const summary = await boot([cleanup, cardMigration]);
    expect(summary.results).toEqual([
      expect.objectContaining({ id: OPERATOR_CARD_FROM_BRANDING_ID, outcome: "ran", verified: true }),
      expect.objectContaining({ id: BRANDING_OPERATOR_FIELDS_CLEANUP_ID, outcome: "deferred" }),
    ]);
    // The card has what Branding said, and Branding still has it for a rollback.
    expect(ensureOperatorCard()).toMatchObject({ displayName: "Ada Example", description: "Head of AI" });
    expect(ensureOperatorCard().avatarRef).toMatch(/^\/__avatars__\/shared\/contact-/);
    expect(fs.readFileSync(settingsFile(), "utf8")).toBe(before);
    expect(fs.existsSync(oldAvatar)).toBe(true);
    expect(marked(BRANDING_OPERATOR_FIELDS_CLEANUP_ID)).toBe(false);
    expect(
      lines.some((line) =>
        line.startsWith(`${BRANDING_OPERATOR_FIELDS_CLEANUP_ID}: deferred to a later boot: keeps Branding's copy`),
      ),
    ).toBe(true);

    // A boot fourteen days on removes them, keeping every other setting.
    moveCompleted(0);
    clock += BRANDING_OPERATOR_FIELDS_KEPT_DAYS * DAY_MS;
    lines = [];
    const later = await boot([cardMigration, cleanup]);
    expect(later.results.map((result) => result.outcome)).toEqual(["already-marked", "ran"]);
    const stored = storedSettings();
    for (const key of ["userName", "userRole", "userAvatarDataUrl"]) {
      expect(stored, key).not.toHaveProperty(key);
    }
    expect(stored).toMatchObject({ siteName: "Acme", siteDescription: "Example", ...OTHER_SETTINGS });
    expect(fs.existsSync(oldAvatar)).toBe(false);
    expect(await readLegacyOperatorSiteSettings(stateDir)).toEqual({});
    expect(lines.filter((line) => line.startsWith(`${BRANDING_OPERATOR_FIELDS_CLEANUP_ID}: removed`))).toEqual([
      `${BRANDING_OPERATOR_FIELDS_CLEANUP_ID}: removed site-settings.json:userName, site-settings.json:userRole, site-settings.json:userAvatarDataUrl and ${LEGACY_USER_AVATAR_FILE}; the operator's name, line and picture are on their card`,
    ]);

    // Once marked, never again.
    const again = await boot([cardMigration, cleanup]);
    expect(again.results.map((result) => result.outcome)).toEqual(["already-marked", "already-marked"]);
  });

  it("does not run when the move is 13 days old, and does when it is 14", async () => {
    writeBranding({ userName: "Ada Example" });
    await boot([cardMigration]);

    moveCompleted(13);
    expect((await boot([cleanup])).results[0]).toMatchObject({ outcome: "deferred" });
    expect(storedSettings()).toMatchObject({ userName: "Ada Example" });

    // One millisecond short of the fourteenth day is still inside the window.
    moveCompleted(BRANDING_OPERATOR_FIELDS_KEPT_DAYS);
    clock -= 1;
    expect((await boot([cleanup])).results[0]).toMatchObject({ outcome: "deferred" });
    clock += 1;
    expect((await boot([cleanup])).results[0]).toMatchObject({ outcome: "ran", verified: true });
    expect(storedSettings()).not.toHaveProperty("userName");
  });

  it("waits, and removes nothing, while the move has not run", async () => {
    writeBranding({ userName: "Ada Example", userAvatarDataUrl: PICTURE });
    const oldAvatar = writeOldAvatar();
    const before = fs.readFileSync(settingsFile(), "utf8");

    const summary = await boot([cleanup]);
    expect(summary.results[0]).toMatchObject({ outcome: "deferred" });
    expect(summary.results[0]?.deferredBecause).toContain(`waits for ${OPERATOR_CARD_FROM_BRANDING_ID}`);
    expect(marked(BRANDING_OPERATOR_FIELDS_CLEANUP_ID)).toBe(false);
    expect(fs.readFileSync(settingsFile(), "utf8")).toBe(before);
    expect(fs.existsSync(oldAvatar)).toBe(true);
    expect(lines.some((line) => line.startsWith("warn:"))).toBe(false);
  });

  it("keeps the fields for a move whose marker says no readable completedAt", async () => {
    writeBranding({ userName: "Ada Example" });
    await boot([cardMigration]);
    getPlayerOneDb()
      .prepare("UPDATE player_one_meta SET value = ? WHERE key = ?")
      .run(JSON.stringify({ outcome: "ran" }), playerOneMigrationMarkerKey(OPERATOR_CARD_FROM_BRANDING_ID));
    clock += 365 * DAY_MS;
    expect((await boot([cleanup])).results[0]).toMatchObject({ outcome: "deferred" });
    expect(storedSettings()).toMatchObject({ userName: "Ada Example" });
  });

  it("clears the copy an older install kept in the shared plugin state, and leaves the rest of that state", async () => {
    fs.writeFileSync(
      path.join(stateDir, "plugin-state.json"),
      JSON.stringify({
        other: { keep: true },
        siteSettings: { siteName: "Acme", siteDescription: "d", userName: "Ada" },
      }),
    );
    await boot([cardMigration]);
    expect(ensureOperatorCard().displayName).toBe("Ada");
    moveCompleted(BRANDING_OPERATOR_FIELDS_KEPT_DAYS);
    await boot([cleanup]);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "plugin-state.json"), "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    expect(state.other).toEqual({ keep: true });
    expect(state.siteSettings).toEqual({ siteName: "Acme", siteDescription: "d" });
  });

  it("marks a fresh install without running or waiting", async () => {
    const summary = await boot([cardMigration, cleanup]);
    expect(summary.results.map((result) => result.outcome)).toEqual(["adopted", "adopted"]);
  });

  it("a settings write before the move carries the fields through untouched, so the move still finds them", async () => {
    writeBranding({ userName: "Ada Example", userRole: "Head of AI" });
    const saved = await writeSiteSettings(stateDir, { siteName: "Acme Ltd" });
    // Branding itself says nothing about the operator any more...
    expect(saved).not.toHaveProperty("userName");
    // ...but the file still holds what the move has to read.
    expect(storedSettings()).toMatchObject({ siteName: "Acme Ltd", userName: "Ada Example", userRole: "Head of AI" });

    await boot([cardMigration]);
    expect(ensureOperatorCard()).toMatchObject({ displayName: "Ada Example", description: "Head of AI" });
    moveCompleted(BRANDING_OPERATOR_FIELDS_KEPT_DAYS);
    await boot([cleanup]);
    expect(storedSettings()).toMatchObject({ siteName: "Acme Ltd" });
    expect(storedSettings()).not.toHaveProperty("userName");
  });
});

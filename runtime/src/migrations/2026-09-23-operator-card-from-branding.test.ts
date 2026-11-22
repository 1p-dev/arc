import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { contactAvatarKey, createContact, MAIN_LIST_ID, updateContact } from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard, OPERATOR_CARD_PLACEHOLDER_NAME } from "../flowdown/runtime/operator-card.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { migration, OPERATOR_CARD_FROM_BRANDING_ID } from "./2026-09-23-operator-card-from-branding.js";
import {
  PLAYER_ONE_MIGRATIONS,
  playerOneMigrationMarkerKey,
  preparePlayerOneMigrations,
  runPlayerOneMigrations,
} from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time move of the operator's name, role line and picture from
 * Branding (`site-settings.json`) onto their contact card, driven through the
 * common runner exactly as boot drives it: `preparePlayerOneMigrations()` then
 * `runPlayerOneMigrations({ prepared })`.
 */

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
/** `RIFF`, a size, then `WEBP`: what every picture the store keeps starts with now (`agents/avatar-sizes.ts`). */
function isWebp(bytes: Buffer | null | undefined): boolean {
  return Boolean(bytes) && bytes!.toString("latin1", 0, 4) === "RIFF" && bytes!.toString("latin1", 8, 12) === "WEBP";
}

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let stateDir: string;
let previousStateDir: string | undefined;
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

function writeBranding(settings: Record<string, unknown>): string {
  const file = path.join(stateDir, "site-settings.json");
  fs.writeFileSync(file, JSON.stringify({ siteName: "Acme", siteDescription: "Example", ...settings }, null, 2));
  return file;
}

async function boot() {
  const prepared = await preparePlayerOneMigrations({ migrations: [migration], log });
  return runPlayerOneMigrations({ migrations: [migration], log, prepared });
}

function marker(): Record<string, unknown> | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(OPERATOR_CARD_FROM_BRANDING_ID)) as { value?: string } | undefined;
  return row?.value ? (JSON.parse(row.value) as Record<string, unknown>) : undefined;
}

function operatorCards(): number {
  const row = getOrchestrationDb()
    .prepare("SELECT COUNT(*) AS n FROM contacts WHERE listId = ? AND kind = 'operator' AND isPrimary = 1")
    .get(MAIN_LIST_ID) as { n: number };
  return Number(row.n);
}

function journal(): string[] {
  return lines.filter((line) => line.includes("filled from Branding"));
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-card-migration-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  claimGatewayProcessOwnership();
  lines = [];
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

describe("the operator card migration", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(OPERATOR_CARD_FROM_BRANDING_ID);
    expect(typeof migration.prepare).toBe("function");
  });

  it("moves name, role line and picture onto the card once, records it in player_one_meta and logs one line", async () => {
    const brandingFile = writeBranding({
      userName: "Ada Example",
      userRole: "Head of AI",
      userAvatarDataUrl: `data:image/png;base64,${ONE_PIXEL_PNG.toString("base64")}`,
    });
    const before = fs.readFileSync(brandingFile, "utf8");

    const summary = await boot();
    expect(summary.results).toEqual([
      expect.objectContaining({ id: OPERATOR_CARD_FROM_BRANDING_ID, outcome: "ran", verified: true }),
    ]);
    expect(marker()).toMatchObject({ outcome: "ran", kind: "boot-once" });

    const card = ensureOperatorCard();
    expect(card).toMatchObject({ displayName: "Ada Example", description: "Head of AI", avatarSource: "operator" });
    const key = contactAvatarKey(card.id);
    expect(card.avatarRef).toMatch(new RegExp(`^/__avatars__/shared/${key}\\?v=`));
    // Re-encoded through the contact picture pipeline, never the bytes as stored.
    const stored = findA2aSharedAvatar(key);
    expect(stored?.filePath.startsWith(stateDir)).toBe(true);
    const bytes = fs.readFileSync(stored?.filePath ?? "");
    expect(isWebp(bytes)).toBe(true);
    expect(bytes).not.toEqual(ONE_PIXEL_PNG);

    expect(journal()).toHaveLength(1);
    expect(journal()[0]).toContain("name moved, description moved, picture moved");
    // The Branding data is left readable, byte for byte.
    expect(fs.readFileSync(brandingFile, "utf8")).toBe(before);
    expect(operatorCards()).toBe(1);
  });

  it("never runs again once marked, even after the operator changed the card", async () => {
    writeBranding({ userName: "Ada Example", userRole: "Head of AI" });
    await boot();
    const card = ensureOperatorCard();
    updateContact(card.id, { displayName: "Ada E.", description: "Chief of staff" });

    lines = [];
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log });
    expect(prepared.has(OPERATOR_CARD_FROM_BRANDING_ID)).toBe(false);
    const second = runPlayerOneMigrations({ migrations: [migration], log, prepared });
    expect(second.results[0]?.outcome).toBe("already-marked");
    expect(ensureOperatorCard()).toMatchObject({ displayName: "Ada E.", description: "Chief of staff" });
    expect(journal()).toHaveLength(0);
  });

  it("is idempotent after an interrupted run: the writes landed, the marker did not", async () => {
    writeBranding({
      userName: "Ada Example",
      userRole: "Head of AI",
      userAvatarDataUrl: `data:image/png;base64,${ONE_PIXEL_PNG.toString("base64")}`,
    });
    // The first boot's run completes its writes and dies before the marker commits.
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log });
    migration.run({ db: getPlayerOneDb(), log, prepared: prepared.get(OPERATOR_CARD_FROM_BRANDING_ID) });
    const firstRef = ensureOperatorCard().avatarRef;
    expect(marker()).toBeUndefined();

    const summary = await boot();
    // The data already says done, so the runner marks it without writing again.
    expect(summary.results[0]).toMatchObject({ outcome: "adopted", verified: true });
    const card = ensureOperatorCard();
    expect(card).toMatchObject({ displayName: "Ada Example", description: "Head of AI", avatarRef: firstRef });
    expect(operatorCards()).toBe(1);
    expect(marker()).toMatchObject({ outcome: "adopted" });
  });

  it("keeps a picture the card already had, and adopts an operator contact that already existed", async () => {
    const existing = createContact({ id: "me", displayName: "Ada", kind: "operator" });
    writeBranding({
      userName: "Ada Example",
      userAvatarDataUrl: `data:image/png;base64,${ONE_PIXEL_PNG.toString("base64")}`,
    });
    const own = "/__avatars__/shared/contact-0123456789abcdef0123456789abcdef01234567?v=1";
    ensureOperatorCard();
    getOrchestrationDb()
      .prepare("UPDATE contacts SET avatarRef = ?, avatarSource = 'operator' WHERE id = ?")
      .run(own, existing.id);

    const summary = await boot();
    expect(summary.results[0]?.outcome).toBe("ran");
    expect(ensureOperatorCard()).toMatchObject({ id: "me", displayName: "Ada Example", avatarRef: own });
    expect(journal()[0]).toContain("picture kept the card's own");
  });

  it("leaves the placeholder for Branding's default name, and marks a fresh install without running", async () => {
    const summary = await boot();
    expect(summary.results[0]).toMatchObject({ outcome: "adopted", verified: true });
    expect(journal()).toHaveLength(0);

    writeBranding({ userName: "User" });
    closePlayerOneDb();
    const again = await boot();
    expect(again.results[0]?.outcome).toBe("adopted");
    expect(ensureOperatorCard().displayName).toBe(OPERATOR_CARD_PLACEHOLDER_NAME);
  });

  it("defers to the next boot when it was not prepared, writing nothing and no marker", () => {
    writeBranding({ userName: "Ada Example" });
    const summary = runPlayerOneMigrations({ migrations: [migration], log });
    expect(summary.results[0]).toMatchObject({ outcome: "failed" });
    expect(marker()).toBeUndefined();
    expect(operatorCards()).toBe(0);
  });
});

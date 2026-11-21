import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { harnessLogoAsset } from "../agents/agent-harness/picture.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { resolveAvatarAssetsDir } from "../canon/avatar-assets.js";
import type { HarnessId } from "../canon/harnesses/index.js";
import {
  agentCardPictureDigestOf,
  agentPictureDigest,
  readAgentCardName,
} from "../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { clearAgentCardAvatarRef, getContact } from "../flowdown/runtime/contacts.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { HARNESS_AGENT_PICTURES_ID, migration } from "./2026-11-21-harness-agent-pictures.js";
import { PLAYER_ONE_MIGRATIONS, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time picture for the harness agents an instance had before this
 * build, made from their harness's logo, driven through the common runner as
 * boot drives it (prepare, then run): each harness agent with no picture gets
 * its harness's, a picture anybody chose is left as it is, an ordinary agent
 * is left alone, and once, so a picture removed afterwards stays removed.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let stateDir = "";
let savedStateDir: string | undefined;
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

async function boot() {
  const migrations = [migration];
  const prepared = await preparePlayerOneMigrations({ migrations, log });
  return runPlayerOneMigrations({ migrations, log, prepared }).results;
}

async function harnessAgent(agentId: string, harness: HarnessId): Promise<string> {
  await setAgentHarness(defaultAgentHarnessRow(agentId, harness));
  return ensureAgentCard({ agentId, name: agentId }).id;
}

function card(agentId: string) {
  return getContact(readAgentCardName(agentId)?.contactId ?? "");
}

function markDigest(harness: HarnessId): string {
  return agentPictureDigest(fs.readFileSync(path.join(resolveAvatarAssetsDir(), harnessLogoAsset(harness) ?? "")));
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-agent-pictures-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the one-time harness agent pictures", () => {
  it("is registered with the common runner, which every install runs at boot, and prepares first", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(HARNESS_AGENT_PICTURES_ID);
    expect(typeof migration.prepare).toBe("function");
  });

  it("gives each harness agent with no picture its harness's logo, as the platform's, and leaves an ordinary agent alone", async () => {
    await harnessAgent("robin", "codex");
    await harnessAgent("kite", "kimi");
    await harnessAgent("pip", "pi");
    ensureAgentCard({ agentId: "scout", name: "Scout" });

    expect(await boot()).toEqual([
      expect.objectContaining({ id: HARNESS_AGENT_PICTURES_ID, outcome: "ran", verified: true }),
    ]);

    for (const [agentId, harness] of [
      ["robin", "codex"],
      ["kite", "kimi"],
    ] as const) {
      const held = card(agentId);
      expect(held?.avatarSource, agentId).toBe("platform");
      expect(agentCardPictureDigestOf(held?.metadata), agentId).toBe(markDigest(harness));
      expect(findA2aSharedAvatar(contactAvatarKey(held?.id ?? "")), agentId).toBeTruthy();
    }
    // Pi has no mark: it keeps the face it has. Scout is no harness agent.
    expect(card("pip")?.avatarRef).toBeFalsy();
    expect(card("scout")?.avatarRef).toBeFalsy();
    expect(lines).toContainEqual(expect.stringContaining("evt=harness_agent_pictures given=2"));
  });

  it("leaves a picture the operator set as it is", async () => {
    await harnessAgent("robin", "claude");
    const chosen = await setAgentCardPicture({ agentId: "robin", bytes: ONE_PIXEL_PNG, source: "operator" });
    expect(chosen.ok).toBe(true);
    const before = card("robin");

    await harnessAgent("wren", "codex");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "ran", verified: true })]);
    expect(lines).toContainEqual(expect.stringContaining("evt=harness_agent_pictures given=1"));
    expect(card("wren")?.avatarSource).toBe("platform");

    const after = card("robin");
    expect(after?.avatarSource).toBe("operator");
    expect(after?.avatarRef).toBe(before?.avatarRef);
    expect(agentCardPictureDigestOf(after?.metadata)).toBe(agentPictureDigest(ONE_PIXEL_PNG));
  });

  it("is marked without running where there are no harness agents", async () => {
    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);
  });

  it("runs once: a picture removed afterwards is not given back", async () => {
    const contactId = await harnessAgent("robin", "codex");
    await boot();
    expect(clearAgentCardAvatarRef(contactId, "platform")).toBe(true);

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "already-marked" })]);
    expect(card("robin")?.avatarRef).toBeFalsy();
  });

  it("is not ready, and writes nothing, on a boot that did not prepare", async () => {
    await harnessAgent("robin", "codex");
    expect(() => migration.run({ db: undefined as never, log })).toThrow(/not prepared/);
    expect(migration.verify({ db: undefined as never, log })).toBe(false);
    expect(card("robin")?.avatarRef).toBeFalsy();
  });
});

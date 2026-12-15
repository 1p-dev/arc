import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  A2A_SHARED_AVATAR_TYPES,
  findA2aSharedAvatar,
  readA2aSharedAvatarVersion,
  writeA2aSharedAvatar,
} from "../a2a/profile/avatar-store.js";
import { resolveAgentEmoji } from "../agents/agent-emoji.js";
import { resolveAgentName } from "../agents/agent-name.js";
import { resolveAgentAvatarFile } from "../agents/identity-avatar.js";
import type { PlayerOneConfig } from "../config/config.js";
import { readAgentCardName, readAgentCardNames } from "../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { AGENT_CARD_FACES_ID, createAgentCardFacesMigration } from "./2026-10-27-agent-card-faces.js";
import { createAgentCardsMigration } from "./2026-10-27-agent-cards.js";
import { PLAYER_ONE_MIGRATIONS, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time move of every agent's picture and emoji onto its contact card,
 * and a card for every imported A2A agent (operator rulings, 2026-10-27),
 * driven through the common runner as boot drives it: prepare, then run.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
/** `RIFF`, a size, then `WEBP`: what every picture the store keeps starts with now (`agents/avatar-sizes.ts`). */
function isWebp(bytes: Buffer | null | undefined): boolean {
  return Boolean(bytes) && bytes!.toString("latin1", 0, 4) === "RIFF" && bytes!.toString("latin1", 8, 12) === "WEBP";
}
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const VERSION = "version-one-0123456789";

let stateDir: string;
let assetsDir: string;
let previousStateDir: string | undefined;
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

async function webp(colour: string): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return await sharp({ create: { width: 16, height: 16, channels: 3, background: colour } })
    .webp()
    .toBuffer();
}

function workspaceOf(agentId: string): string {
  const dir = path.join(stateDir, "workspaces", agentId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function migrationFor(config: PlayerOneConfig): PlayerOneMigration {
  return createAgentCardFacesMigration({ loadConfig: () => config, avatarAssetsDir: () => assetsDir });
}

async function boot(migrations: PlayerOneMigration[]) {
  const prepared = await preparePlayerOneMigrations({ migrations, log });
  return runPlayerOneMigrations({ migrations, log, prepared });
}

function card(agentId: string) {
  return getContact(readAgentCardName(agentId)?.contactId ?? "");
}

function storedBytes(agentId: string): Buffer | null {
  const file = resolveAgentAvatarFile(agentId);
  return file ? fs.readFileSync(file) : null;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-card-faces-"));
  assetsDir = path.join(stateDir, "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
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

describe("the agent card faces migration", () => {
  it("is registered with the common runner, prepares asynchronously, and sorts before layer one", () => {
    const ids = PLAYER_ONE_MIGRATIONS.map((entry) => entry.id);
    expect(ids).toContain(AGENT_CARD_FACES_ID);
    expect(typeof createAgentCardFacesMigration().prepare).toBe("function");
    // So it must make a local agent's card itself on an instance with neither.
    expect(AGENT_CARD_FACES_ID < "2026-10-27-agent-cards").toBe(true);
  });

  it("an instance like mai: every local agent's workspace picture and emoji move onto its card, re-encoded", async () => {
    const config = {
      agents: {
        list: [
          { id: "main", default: true, workspace: workspaceOf("main"), identity: { emoji: "✨" } },
          {
            id: "writer",
            workspace: workspaceOf("writer"),
            identity: { emoji: "✍️", avatar: "avatar.webp" },
          },
          { id: "coder", workspace: workspaceOf("coder"), identity: { emoji: "💻", avatar: "face.webp" } },
        ],
      },
    } as unknown as PlayerOneConfig;
    // Layer one already gave them cards, named; no picture, no emoji.
    for (const [agentId, name] of [
      ["main", "Mai"],
      ["writer", "Wren"],
      ["coder", "Cody"],
    ]) {
      ensureAgentCard({ agentId, name });
    }
    fs.writeFileSync(path.join(stateDir, "workspaces", "main", "avatar.webp"), await webp("#111111"));
    fs.writeFileSync(path.join(stateDir, "workspaces", "writer", "avatar.webp"), await webp("#222222"));
    fs.writeFileSync(path.join(stateDir, "workspaces", "coder", "face.webp"), await webp("#333333"));

    const summary = await boot([migrationFor(config)]);

    expect(summary.results).toEqual([
      expect.objectContaining({ id: AGENT_CARD_FACES_ID, outcome: "ran", verified: true }),
    ]);
    for (const [agentId, emoji] of [
      ["main", "✨"],
      ["writer", "✍️"],
      ["coder", "💻"],
    ]) {
      expect(resolveAgentEmoji(agentId), agentId).toBe(emoji);
      expect(card(agentId)?.avatarSource, agentId).toBe("operator");
      const bytes = storedBytes(agentId);
      expect(isWebp(bytes), agentId).toBe(true);
    }
    // The names layer one gave stay; the old files stay on disk, unread.
    expect(resolveAgentName(config, "writer")).toBe("Wren");
    expect(fs.existsSync(path.join(stateDir, "workspaces", "writer", "avatar.webp"))).toBe(true);
    const journal = lines.filter((line) => line.includes("picture(s) moved"));
    expect(journal).toHaveLength(1);
    expect(journal[0]).toContain("0 card(s) made, 3 picture(s) moved (main, writer, coder), 3 emoji moved");
    // Ids and handles only, never a name.
    expect(journal[0]).not.toMatch(/Mai|Wren|Cody/);
  });

  it("a core agent still wearing its shipped asset follows the asset from here on", async () => {
    const asset = await webp("#0f766e");
    // Engram's shipped asset (`builtin-profiles.ts`).
    fs.writeFileSync(path.join(assetsDir, "engram.png"), asset);
    const config = { agents: { list: [{ id: "engram", workspace: workspaceOf("engram") }] } } as PlayerOneConfig;
    ensureAgentCard({ agentId: "engram", name: "Engram" });
    fs.writeFileSync(path.join(stateDir, "workspaces", "engram", "avatar.webp"), asset);

    await boot([createAgentCardFacesMigration({ loadConfig: () => config, avatarAssetsDir: () => assetsDir })]);

    expect(card("engram")).toMatchObject({ avatarSource: "platform" });
    expect(card("engram")?.metadata).toHaveProperty("pictureDigest");
  });

  it("an instance like instance.example.com: main keeps its card and gains its picture; each import gets an external card", async () => {
    const config = {
      agents: {
        list: [
          { id: "main", default: true, name: "Tester", workspace: workspaceOf("main"), identity: { name: "Easy" } },
          { id: "test-mai", name: "Mai", runtime: { type: "a2a" } },
          { id: "test-testy", name: "Testy", runtime: { type: "a2a" }, identity: { emoji: "🧪" } },
        ],
      },
    } as unknown as PlayerOneConfig;
    ensureAgentCard({ agentId: "main", name: "Tester" });
    fs.writeFileSync(path.join(stateDir, "workspaces", "main", "avatar.webp"), await webp("#4f46e5"));
    // The imports' pictures, kept in the shared store under their LOCAL ids.
    for (const agentId of ["test-mai", "test-testy"]) {
      await writeA2aSharedAvatar({
        key: agentId,
        bytes: ONE_PIXEL_PNG,
        type: A2A_SHARED_AVATAR_TYPES[0],
        version: VERSION,
      });
    }

    await boot([migrationFor(config)]);

    expect(readAgentCardName("main")?.name).toBe("Tester");
    expect(card("main")?.avatarRef).toBeTruthy();
    for (const [agentId, name] of [
      ["test-mai", "Mai"],
      ["test-testy", "Testy"],
    ]) {
      expect(card(agentId), agentId).toMatchObject({
        displayName: name,
        kind: "external",
        isAgent: true,
        agentId,
        avatarSource: "peer",
      });
      expect(resolveAgentName(config, agentId)).toBe(name);
      // On the card's key now, with the version its sender gave it, so the
      // next exchange fetches nothing; the old copy stays for a rollback.
      const key = contactAvatarKey(card(agentId)?.id ?? "");
      expect(findA2aSharedAvatar(key)).not.toBeNull();
      expect(readA2aSharedAvatarVersion(key)).toBe(VERSION);
      expect(findA2aSharedAvatar(agentId)).not.toBeNull();
    }
    expect(resolveAgentEmoji("test-testy")).toBe("🧪");
    expect(lines.find((line) => line.includes("picture(s) moved"))).toContain("2 card(s) made");
  });

  it("on an instance with neither migration, makes the local cards layer one would have, and layer one then has nothing to do", async () => {
    const config = {
      agents: { list: [{ id: "main", default: true, name: "Tester", identity: { emoji: "✨" } }, { id: "helper" }] },
    } as unknown as PlayerOneConfig;

    const summary = await boot([migrationFor(config), createAgentCardsMigration({ loadConfig: () => config })]);

    expect(Object.fromEntries([...readAgentCardNames()].map(([id, held]) => [id, held.name]))).toEqual({
      main: "Tester",
      helper: "helper",
    });
    expect(card("main")?.kind).toBe("team");
    expect(resolveAgentEmoji("main")).toBe("✨");
    expect(summary.results.find((result) => result.id === "2026-10-27-agent-cards")).toMatchObject({ verified: true });
  });

  it("never lets a polyglot, a decompression bomb, an SVG or a link out of the workspace reach a card", async () => {
    const outside = path.join(stateDir, "outside.webp");
    fs.writeFileSync(outside, await webp("#ff0000"));
    const bomb = Buffer.from(ONE_PIXEL_PNG);
    bomb.writeUInt32BE(0xffff, 16);
    bomb.writeUInt32BE(0xffff, 20);
    const files: Record<string, Buffer | "link"> = {
      polyglot: Buffer.concat([ONE_PIXEL_PNG, Buffer.from("<script>alert(1)</script>".repeat(4000))]),
      bomb,
      svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
      linked: "link",
    };
    const list = Object.keys(files).map((id) => ({ id, workspace: workspaceOf(id) }));
    for (const [agentId, bytes] of Object.entries(files)) {
      ensureAgentCard({ agentId, name: agentId });
      const target = path.join(stateDir, "workspaces", agentId, "avatar.webp");
      if (bytes === "link") {
        fs.symlinkSync(outside, target);
      } else {
        fs.writeFileSync(target, bytes);
      }
    }

    const summary = await boot([migrationFor({ agents: { list } } as PlayerOneConfig)]);

    // The polyglot is cleaned by the re-encode: a WebP, without the payload.
    const cleaned = storedBytes("polyglot");
    expect(isWebp(cleaned)).toBe(true);
    expect(cleaned?.includes(Buffer.from("<script>"))).toBe(false);
    // The others never reach their cards.
    for (const agentId of ["bomb", "svg", "linked"]) {
      expect(card(agentId)?.avatarRef, agentId).toBeUndefined();
    }
    // A refused picture is reported, and does not make the move retry for ever.
    expect(summary.results[0]).toMatchObject({ outcome: "ran", verified: true });
    expect(lines.find((line) => line.includes("picture(s) moved"))).toMatch(/picture\(s\) left behind \(.*bomb.*svg/);
  });

  it("keeps what a card already has, so a second pass writes nothing new", async () => {
    const config = {
      agents: { list: [{ id: "main", default: true, workspace: workspaceOf("main"), identity: { emoji: "✨" } }] },
    } as unknown as PlayerOneConfig;
    ensureAgentCard({ agentId: "main", name: "Tester", emoji: "🦊" });
    fs.writeFileSync(path.join(stateDir, "workspaces", "main", "avatar.webp"), await webp("#111111"));
    const migration = migrationFor(config);

    await boot([migration]);
    const first = card("main");
    const prepared = await migration.prepare?.({ log });
    migration.run({ db: undefined as never, log, prepared });

    expect(resolveAgentEmoji("main")).toBe("🦊");
    expect(card("main")?.avatarRef).toBe(first?.avatarRef);
  });

  it("is verified false before it runs and true after, read from the data", async () => {
    const config = {
      agents: { list: [{ id: "main", default: true, workspace: workspaceOf("main"), identity: { emoji: "✨" } }] },
    } as unknown as PlayerOneConfig;
    ensureAgentCard({ agentId: "main", name: "Tester" });
    const migration = migrationFor(config);
    const prepared = await migration.prepare?.({ log });

    expect(migration.verify({ db: undefined as never, log, prepared })).toBe(false);
    expect(migration.verify({ db: undefined as never, log })).toBe(false);
    migration.run({ db: undefined as never, log, prepared });
    expect(migration.verify({ db: undefined as never, log, prepared })).toBe(true);
    expect(() => migration.run({ db: undefined as never, log })).toThrow(/not prepared/);
  });
});

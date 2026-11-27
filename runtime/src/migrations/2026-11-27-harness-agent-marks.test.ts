import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHarnessPictureSource } from "../agents/agent-harness/picture.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { domainFaceAsset } from "../agents/registry/domain-faces.js";
import { resolveAvatarAssetsDir } from "../canon/avatar-assets.js";
import type { HarnessId } from "../canon/harnesses/index.js";
import {
  agentCardPictureDigestOf,
  agentPictureDigest,
  readAgentCardName,
} from "../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { HARNESS_AGENT_MARKS_ID, migration } from "./2026-11-27-harness-agent-marks.js";
import { PLAYER_ONE_MIGRATIONS, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * Frank, 27 Nov 2026: "make sure we get the antigravity agent avatar right, it's on the default one now". An agent made
 * on a harness with no mark wore its domain's face; once its harness has a mark, it gets that mark's picture once,
 * and any other picture is left as it is.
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

async function harnessAgent(agentId: string, harness: HarnessId): Promise<void> {
  await setAgentHarness(defaultAgentHarnessRow(agentId, harness));
  ensureAgentCard({ agentId, name: agentId });
}

/** The face `create.ts` gives an agent of `domain` whose harness has no mark. */
async function domainFace(agentId: string, domain: string): Promise<void> {
  const bytes = fs.readFileSync(path.join(resolveAvatarAssetsDir(), domainFaceAsset(domain)));
  expect((await setAgentCardPicture({ agentId, bytes, source: "platform", unlessOperator: true })).ok).toBe(true);
}

function card(agentId: string) {
  return getContact(readAgentCardName(agentId)?.contactId ?? "");
}

async function markDigest(harness: HarnessId): Promise<string> {
  const source = await readHarnessPictureSource(harness);
  return source.ok ? source.digest : "";
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-agent-marks-"));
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

describe("the one-time harness marks for agents on a domain face", () => {
  it("is registered with the common runner and prepares first", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(HARNESS_AGENT_MARKS_ID);
    expect(typeof migration.prepare).toBe("function");
  });

  it("gives an Antigravity agent on its domain face, or none, Antigravity's picture", async () => {
    await harnessAgent("agy-pc", "antigravity");
    await domainFace("agy-pc", "code");
    await harnessAgent("agy-two", "antigravity");

    expect(await boot()).toEqual([
      expect.objectContaining({ id: HARNESS_AGENT_MARKS_ID, outcome: "ran", verified: true }),
    ]);
    for (const agentId of ["agy-pc", "agy-two"]) {
      expect(card(agentId)?.avatarSource, agentId).toBe("platform");
      expect(agentCardPictureDigestOf(card(agentId)?.metadata), agentId).toBe(await markDigest("antigravity"));
    }
    expect(lines).toContainEqual(expect.stringContaining("evt=harness_agent_pictures given=2"));
  });

  it("leaves the operator's picture, a picture already drawn from a mark, and a harness with no mark as they are", async () => {
    await harnessAgent("agy-own", "antigravity");
    expect((await setAgentCardPicture({ agentId: "agy-own", bytes: ONE_PIXEL_PNG, source: "operator" })).ok).toBe(true);
    await harnessAgent("otto", "opencode");
    await domainFace("otto", "code");
    const ottoFace = agentCardPictureDigestOf(card("otto")?.metadata);
    await harnessAgent("robin", "claude");
    await domainFace("robin", "writing");

    await boot();

    expect(card("agy-own")?.avatarSource).toBe("operator");
    expect(agentCardPictureDigestOf(card("agy-own")?.metadata)).toBe(agentPictureDigest(ONE_PIXEL_PNG));
    // OpenCode has no mark: its agent keeps its face.
    expect(agentCardPictureDigestOf(card("otto")?.metadata)).toBe(ottoFace);
    // A Claude Code agent on a face gets Claude Code's mark, the same picture creation gives it.
    expect(agentCardPictureDigestOf(card("robin")?.metadata)).toBe(await markDigest("claude"));
  });

  it("does not take an agent on a domain face as done before it runs", async () => {
    await harnessAgent("agy-pc", "antigravity");
    await domainFace("agy-pc", "code");
    expect(await boot()).toEqual([expect.objectContaining({ outcome: "ran" })]);
  });

  it("is marked without running where no harness agent is on a face", async () => {
    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);
  });
});

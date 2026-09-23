import { createHash } from "node:crypto";
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "./a2a.test-helpers.js";
import { loadA2aInstanceIdentity, resolveA2aIdentityPath, rotateA2aInstanceIdentity } from "./identity.js";
import { deriveA2aSubjectId } from "./subject-id.js";
import { readA2aWireSubjectId } from "./wire/envelope.js";

/**
 * The id the other side keys a speaker by: stable, opaque, and this
 * instance's alone.
 *
 * The case that BITES is the guessable one. A bare hash of an agent id is a
 * lookup table away from the id, so a peer could learn which agents an
 * instance runs by hashing likely names; the digest is keyed by a secret the
 * peer never sees.
 */

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-subject-");
});

afterEach(() => {
  env.dispose();
});

describe("a speaker's subject id", () => {
  it("is stable for a speaker, different between speakers, and a key the wire reader accepts", () => {
    expect(loadA2aInstanceIdentity().ok).toBe(true);
    const wanda = deriveA2aSubjectId({ kind: "agent", agentId: "wanda" });
    const operator = deriveA2aSubjectId({ kind: "human" });

    expect(wanda).toBeDefined();
    expect(deriveA2aSubjectId({ kind: "agent", agentId: "wanda" })).toBe(wanda);
    expect(deriveA2aSubjectId({ kind: "agent", agentId: "rae" })).not.toBe(wanda);
    // The operator and an agent that happens to be called "operator" are two
    // speakers.
    expect(operator).not.toBe(deriveA2aSubjectId({ kind: "agent", agentId: "operator" }));
    expect(readA2aWireSubjectId(wanda)).toBe(wanda);
    expect(readA2aWireSubjectId(operator)).toBe(operator);
  });

  // THE ONE THAT BITES.
  it("is not a hash anybody could compute from the id", () => {
    loadA2aInstanceIdentity();
    const wanda = deriveA2aSubjectId({ kind: "agent", agentId: "wanda" });
    for (const guess of ["wanda", "agent:wanda"]) {
      expect(wanda).not.toBe(createHash("sha256").update(guess).digest("base64url"));
      expect(wanda).not.toBe(createHash("sha256").update(guess).digest("hex"));
    }
    // And it follows the instance's key: another key, another digest.
    rotateA2aInstanceIdentity();
    expect(deriveA2aSubjectId({ kind: "agent", agentId: "wanda" })).not.toBe(wanda);
  });

  it("is absent, and mints no identity, on an instance that has none", () => {
    expect(fs.existsSync(resolveA2aIdentityPath())).toBe(false);
    expect(deriveA2aSubjectId({ kind: "agent", agentId: "wanda" })).toBeUndefined();
    expect(deriveA2aSubjectId({ kind: "human" })).toBeUndefined();
    expect(fs.existsSync(resolveA2aIdentityPath())).toBe(false);
  });

  it("is absent for an agent with no id", () => {
    loadA2aInstanceIdentity();
    expect(deriveA2aSubjectId({ kind: "agent", agentId: "  " })).toBeUndefined();
  });
});

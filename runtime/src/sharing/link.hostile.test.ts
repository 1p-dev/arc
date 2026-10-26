import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity, resolveA2aIdentityPath } from "../a2a/identity.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import {
  deriveShareLink,
  deriveShareToken,
  ensureShareLinkSecret,
  findShareByToken,
  mintShareLinkDigest,
  parseShareLink,
  resolveShareLinkSecretPath,
  shareLinkDigest,
} from "./link.js";
import { ownerShareRow } from "./sharing.test-helpers.js";
import { insertShare } from "./store.js";
import type { ShareAuthority } from "./types.js";

const PERSON: ShareAuthority = { kind: "operator", connection: { personDriven: true } };
const ORIGIN = "https://owner.example";
let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-link-");
});

afterEach(() => {
  env.dispose();
});

describe("the link secret", () => {
  it("is created 0600 once and every later call reads the same secret", () => {
    const first = ensureShareLinkSecret();
    const second = ensureShareLinkSecret();
    expect(first?.length).toBe(32);
    expect(second?.equals(first ?? Buffer.alloc(0))).toBe(true);
    const mode = fs.statSync(resolveShareLinkSecretPath()).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(fs.readdirSync(env.directory + "/sharing")).toEqual(["link-secret"]);
  });

  it("keeps the winner's secret when another process wrote it first", () => {
    const file = resolveShareLinkSecretPath();
    fs.mkdirSync(env.directory + "/sharing", { recursive: true });
    const winner = Buffer.alloc(32, 7);
    fs.writeFileSync(file, `${winner.toString("base64url")}\n`, { mode: 0o600 });
    expect(ensureShareLinkSecret()?.equals(winner)).toBe(true);
  });

  it("never replaces a file that is there and unreadable", () => {
    const file = resolveShareLinkSecretPath();
    fs.mkdirSync(env.directory + "/sharing", { recursive: true });
    fs.writeFileSync(file, "not a secret");
    expect(ensureShareLinkSecret()).toBeNull();
    expect(fs.readFileSync(file, "utf8")).toBe("not a secret");
  });
});

describe("the link secret's protected row (finding 15)", () => {
  it("lies where an agent's file tools refuse to read or write it, even for an agent granted the whole state dir", async () => {
    const secret = ensureShareLinkSecret(); // secret-scan-ok: minted in the test and compared, not a literal
    // Read through link.ts's own resolver, so the pin breaks if the secret
    // ever moves out of the protected sharing tree.
    const file = resolveShareLinkSecretPath();
    const policy = createAgentProtectedPathPolicy({
      capabilityRoots: [env.directory],
      env: process.env,
      homedir: () => env.directory,
    });
    await expect(policy.assertPath({ path: file, operation: "read" })).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(policy.writeFile({ path: file, operation: "write", data: "swapped" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    expect(ensureShareLinkSecret()?.equals(secret ?? Buffer.alloc(0))).toBe(true);
  });
});

describe("the A2A identity key's protected row (security code review S1)", () => {
  it("lies where an agent's file tools refuse to read or write it, even for an agent granted the whole state dir", async () => {
    expect(loadA2aInstanceIdentity().ok).toBe(true);
    // Resolved through identity.ts's own resolver, so the pin follows the
    // key if it ever moves.
    const file = resolveA2aIdentityPath();
    const before = fs.readFileSync(file, "utf8");
    const policy = createAgentProtectedPathPolicy({
      capabilityRoots: [env.directory],
      env: process.env,
      homedir: () => env.directory,
    });
    await expect(policy.assertPath({ path: file, operation: "read" })).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(policy.writeFile({ path: file, operation: "write", data: "swapped" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    // The rest of state/a2a (the peers' pictures) stays readable.
    await expect(
      policy.assertPath({ path: `${env.directory}/a2a/peer-pictures/x.png`, operation: "read" }),
    ).resolves.not.toThrow();
  });
});

describe("a derived token", () => {
  it("survives a restart and dies with a rotation", async () => {
    const row = ownerShareRow({ linkDigest: mintShareLinkDigest("s-x", 0) });
    const before = deriveShareToken(row.shareId, 0);
    env.restart();
    expect(deriveShareToken(row.shareId, 0)).toBe(before);
    expect(deriveShareToken(row.shareId, 1)).not.toBe(before);
    expect(before).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("finds its files share by digest and nothing for another kind or an unknown token", async () => {
    const files = ownerShareRow();
    const token = deriveShareToken(files.shareId, 0) ?? ""; // secret-scan-ok: derived in the test, not a literal
    await insertShare({ ...files, linkDigest: shareLinkDigest(token) });
    const agent = ownerShareRow({ kind: "agent" });
    const agentToken = deriveShareToken(agent.shareId, 0) ?? ""; // secret-scan-ok: derived in the test, not a literal
    await insertShare({ ...agent, linkDigest: shareLinkDigest(agentToken) });
    expect(findShareByToken(token)?.shareId).toBe(files.shareId);
    expect(findShareByToken(agentToken)).toBeNull();
    expect(findShareByToken("x".repeat(43))).toBeNull();
  });

  it("is never returned when its digest is not the row's", async () => {
    const row = ownerShareRow({ linkDigest: "0".repeat(64) });
    await insertShare(row);
    expect(deriveShareLink({ ...row, linkGeneration: 0 }, PERSON, ORIGIN)).toMatchObject({
      ok: false,
      code: "link_unavailable",
    });
    const digest = mintShareLinkDigest(row.shareId, 0);
    const good = deriveShareLink({ ...row, linkDigest: digest, linkGeneration: 0 }, PERSON, ORIGIN);
    expect(good).toMatchObject({ ok: true });
    expect(good.ok && good.link.startsWith(`${ORIGIN}/__a2a__/join/`)).toBe(true);
  });

  it("is never derived for an agent or a non-person connection", () => {
    const row = { shareId: "s", role: "owner" as const, linkDigest: mintShareLinkDigest("s", 0), linkGeneration: 0 };
    expect(deriveShareLink(row, { kind: "agent", agentId: "a", sessionKey: "k" }, ORIGIN)).toMatchObject({
      code: "authority_refused",
    });
    expect(deriveShareLink(row, { kind: "operator", connection: { personDriven: false } }, ORIGIN)).toMatchObject({
      code: "authority_refused",
    });
  });
});

describe("a pasted link", () => {
  const token = "A".repeat(43);

  it("reads an https link with an optional agent parameter", () => {
    expect(parseShareLink(`https://Owner.Example/__a2a__/join/${token}`, { allowPlainHttp: false })).toEqual({
      ok: true,
      link: { origin: "https://owner.example", token },
    });
    expect(
      parseShareLink(`https://owner.example/__a2a__/join/${token}?agent=general`, { allowPlainHttp: false }),
    ).toEqual({ ok: true, link: { origin: "https://owner.example", token, hostAgentId: "general" } });
  });

  it.each([
    ["an http link outside the test mode", `http://owner.example/__a2a__/join/${token}`],
    ["credentials", `https://user:pass@owner.example/__a2a__/join/${token}`], // secret-scan-ok: a hostile fixture, no real credential
    ["a fragment", `https://owner.example/__a2a__/join/${token}#x`],
    ["another parameter", `https://owner.example/__a2a__/join/${token}?x=1`],
    ["two segments", `https://owner.example/__a2a__/join/${token}/ask`],
    ["the pairing card", `https://owner.example/__a2a__/share/${token}`],
    ["the open link", `https://owner.example/__a2a__/open/${token}`],
    ["javascript", `javascript:alert(1)`],
    ["a file URL", `file:///etc/passwd`],
    ["two lines", `https://owner.example/__a2a__/join/${token}\nhttps://x.example`],
  ])("refuses %s as link_unreadable", (_label, text) => {
    expect(parseShareLink(text, { allowPlainHttp: false })).toMatchObject({ ok: false, code: "link_unreadable" });
  });

  it("takes an http link in the test mode", () => {
    expect(parseShareLink(`http://127.0.0.1:4000/__a2a__/join/${token}`, { allowPlainHttp: true })).toMatchObject({
      ok: true,
      link: { origin: "http://127.0.0.1:4000" },
    });
  });
});

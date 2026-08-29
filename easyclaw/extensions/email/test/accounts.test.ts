import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listAccountIds,
  normaliseAddress,
  parseEmailChannelConfig,
  resolveAccount,
  resolveDefaultAccountId,
  resolveSecret,
  SecretResolutionError,
} from "../src/accounts.js";

describe("normaliseAddress", () => {
  it("lowercases and strips +subaddress", () => {
    expect(normaliseAddress("Alice+work@Example.COM")).toBe("alice@example.com");
  });

  it("preserves subaddress when opted in", () => {
    expect(normaliseAddress("alice+work@example.com", { preserveSubaddress: true })).toBe(
      "alice+work@example.com",
    );
  });

  it("passes through malformed input", () => {
    expect(normaliseAddress("not-an-email")).toBe("not-an-email");
  });
});

describe("resolveSecret", () => {
  const originalEnv = process.env;
  afterEach(() => {
    process.env = originalEnv;
  });

  it("resolves env refs", async () => {
    process.env = { ...originalEnv, TEST_EMAIL_PASS: "s3cret" };
    await expect(resolveSecret({ type: "env", name: "TEST_EMAIL_PASS" })).resolves.toBe("s3cret");
  });

  it("throws SecretResolutionError for missing env", async () => {
    process.env = { ...originalEnv };
    delete process.env.TOTALLY_UNSET_VAR;
    await expect(resolveSecret({ type: "env", name: "TOTALLY_UNSET_VAR" })).rejects.toBeInstanceOf(
      SecretResolutionError,
    );
  });

  it("does not expose secret reference metadata in resolution errors", async () => {
    const canary = "PRIVATE_EMAIL_SECRET_PATH";
    await expect(
      resolveSecret({ type: "file", path: `/missing/${canary}` }),
    ).rejects.toMatchObject({
      name: "SecretResolutionError",
      source: "file",
      message: expect.not.stringContaining(canary),
    });
  });

  it("resolves file refs and trims trailing newline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "email-secret-"));
    const path = join(dir, "pass");
    writeFileSync(path, "filePass\n", "utf8");
    await expect(resolveSecret({ type: "file", path })).resolves.toBe("filePass");
  });

  it("throws for empty file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "email-secret-empty-"));
    const path = join(dir, "empty");
    writeFileSync(path, "", "utf8");
    await expect(resolveSecret({ type: "file", path })).rejects.toBeInstanceOf(
      SecretResolutionError,
    );
  });
});

describe("config parsing + account resolution", () => {
  const originalEnv = process.env;
  afterEach(() => {
    process.env = originalEnv;
  });

  const cfg = {
    defaultAccount: "support",
    accounts: {
      support: {
        address: "support@example.com",
        inbound: {
          mode: "imap",
          imap: {
            host: "imap.example.com",
            user: "support@example.com",
            pass: { type: "env", name: "EMAIL_SUPPORT_PASS" },
          },
        },
        outbound: {
          smtp: {
            host: "smtp.example.com",
            user: "support@example.com",
            pass: { type: "env", name: "EMAIL_SUPPORT_PASS" },
          },
          from: "Support <support@example.com>",
        },
      },
    },
  };

  it("parses and fills defaults", () => {
    const parsed = parseEmailChannelConfig(cfg);
    expect(parsed.accounts.support.quoteStrip).toBe(true);
    expect(parsed.accounts.support.filters.rejectAutoSubmitted).toBe(true);
    expect(parsed.accounts.support.outbound.replyToMode).toBe("thread");
    expect(parsed.accounts.support.inbound?.mode).toBe("imap");
  });

  it("discards unsupported enabled flags", () => {
    const parsed = parseEmailChannelConfig({
      ...cfg,
      enabled: true,
      accounts: {
        support: {
          ...cfg.accounts.support,
          enabled: true,
        },
      },
    });
    expect(parsed).not.toHaveProperty("enabled");
    expect(parsed.accounts.support).not.toHaveProperty("enabled");
  });

  it("lists account ids and resolves default", () => {
    const parsed = parseEmailChannelConfig(cfg);
    expect(listAccountIds(parsed)).toEqual(["support"]);
    expect(resolveDefaultAccountId(parsed)).toBe("support");
  });

  it("resolves secrets for an account", async () => {
    process.env = { ...originalEnv, EMAIL_SUPPORT_PASS: "topsecret" };
    const parsed = parseEmailChannelConfig(cfg);
    const resolved = await resolveAccount(parsed, "support");
    expect(resolved.resolvedSecrets.inboundPass).toBe("topsecret");
    expect(resolved.resolvedSecrets.outboundPass).toBe("topsecret");
    expect(resolved.address).toBe("support@example.com");
  });

  it("rejects unknown account id", async () => {
    const parsed = parseEmailChannelConfig(cfg);
    await expect(resolveAccount(parsed, "unknown")).rejects.toThrow(/not found/);
  });

  it("rejects invalid email address at parse time", () => {
    expect(() =>
      parseEmailChannelConfig({
        accounts: {
          bad: {
            ...cfg.accounts.support,
            address: "not-an-email",
          },
        },
      }),
    ).toThrow();
  });
});

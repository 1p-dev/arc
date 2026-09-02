// Regression tests for #501 (and its duplicate #369): a native email account
// whose password is a gateway canonical SecretRef — the Easy Vault shape the
// config writer stores — must parse, and a broken account must degrade alone
// instead of taking the whole channel down.
import { describe, expect, it } from "vitest";
import {
  parseEmailChannelConfig,
  parseEmailChannelConfigLenient,
  resolveAccount,
  resolveSecret,
  SecretResolutionError,
} from "../src/accounts.js";
import { emailChannelPlugin } from "../src/channel.js";

const SAFE_RESOLUTION_MESSAGE =
  "Email credentials could not be resolved. Check the configured secret, then save the account to retry.";
const INVALID_ACCOUNT_MESSAGE =
  "Email account configuration is invalid. Check the account settings, then save again.";

const vaultRef = { source: "vault", provider: "easy", id: "itm_mailbox_password" } as const;

const account = (pass: unknown) => ({
  address: "betsy@example.com",
  inbound: {
    mode: "imap",
    imap: { host: "mail.example.com", user: "betsy@example.com", pass },
  },
  outbound: {
    from: "betsy@example.com",
    smtp: { host: "mail.example.com", user: "betsy@example.com", pass },
  },
});

describe("password field accepts every credential shape (#501)", () => {
  it("parses a gateway canonical vault ref", () => {
    const parsed = parseEmailChannelConfig({ accounts: { main: account(vaultRef) } });
    const inbound = parsed.accounts.main!.inbound;
    expect(inbound?.mode === "imap" && inbound.imap.pass).toEqual(vaultRef);
  });

  it("parses canonical env/file/exec refs and a legacy-shaped ref without provider", () => {
    for (const pass of [
      { source: "env", provider: "default", id: "MAIL_PASS" },
      { source: "file", provider: "default", id: "/secrets/mail" },
      { source: "exec", provider: "default", id: "op read mail" },
      { source: "vault", id: "itm_no_provider" },
    ]) {
      expect(() => parseEmailChannelConfig({ accounts: { main: account(pass) } })).not.toThrow();
    }
  });

  it("parses a resolved plaintext string, including the empty disabled-credential placeholder", () => {
    expect(() => parseEmailChannelConfig({ accounts: { main: account("plain-pass") } })).not.toThrow();
    expect(() => parseEmailChannelConfig({ accounts: { main: account("") } })).not.toThrow();
  });

  it("still parses the plugin's legacy {type} refs", () => {
    for (const pass of [
      { type: "env", name: "MAIL_PASS" },
      { type: "file", path: "/secrets/mail" },
      { type: "exec", cmd: "op read mail" },
    ]) {
      expect(() => parseEmailChannelConfig({ accounts: { main: account(pass) } })).not.toThrow();
    }
  });
});

describe("resolveSecret over the new shapes", () => {
  it("passes a plaintext string through", async () => {
    await expect(resolveSecret("plain-pass")).resolves.toBe("plain-pass");
  });

  it("fails the disabled-credential placeholder with the safe message", async () => {
    await expect(resolveSecret("")).rejects.toThrow(SAFE_RESOLUTION_MESSAGE);
  });

  it("fails an unresolved canonical ref with the safe message and no item id", async () => {
    const err = await resolveSecret(vaultRef).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecretResolutionError);
    expect((err as Error).message).toBe(SAFE_RESOLUTION_MESSAGE);
    expect((err as Error).message).not.toContain("itm_mailbox_password");
  });
});

describe("resolveAccount over the gateway seam (#501)", () => {
  const cfgWith = (inboundPass: unknown, outboundPass: unknown) =>
    parseEmailChannelConfig({
      accounts: {
        main: {
          address: "betsy@example.com",
          inbound: {
            mode: "imap",
            imap: { host: "mail.example.com", user: "betsy@example.com", pass: inboundPass },
          },
          outbound: {
            from: "betsy@example.com",
            smtp: { host: "mail.example.com", user: "betsy@example.com", pass: outboundPass },
          },
        },
      },
    });

  it("carries gateway-resolved plaintext through to resolvedSecrets", async () => {
    const resolved = await resolveAccount(cfgWith("inbound-pass", "outbound-pass"), "main");
    expect(resolved.resolvedSecrets).toEqual({
      inboundPass: "inbound-pass",
      outboundPass: "outbound-pass",
    });
  });

  it("fails instead of dialling IMAP with a blank password when the gateway disabled the credential", async () => {
    // The gateway blanks an unresolvable credential to "". Empty string is
    // falsy, so a truthiness guard here would skip resolution and hand IMAP an
    // empty password, which reads to the operator as a wrong-password failure
    // against the mail server rather than a missing credential.
    await expect(resolveAccount(cfgWith("", "outbound-pass"), "main")).rejects.toThrow(
      SAFE_RESOLUTION_MESSAGE,
    );
  });

  it("fails the account when the outbound credential is the disabled one", async () => {
    await expect(resolveAccount(cfgWith("inbound-pass", ""), "main")).rejects.toThrow(
      SAFE_RESOLUTION_MESSAGE,
    );
  });
});

describe("a broken account degrades alone (#501 isolation)", () => {
  const mixedCfg = {
    channels: {
      email: {
        accounts: {
          good: account({ type: "env", name: "MAIL_PASS" }),
          bad: { ...account({ bogus: true }), address: "broken@example.com" },
        },
      },
    },
  };

  it("lenient parse keeps the valid account and reports the invalid one", () => {
    const parsed = parseEmailChannelConfigLenient(mixedCfg.channels.email);
    expect(Object.keys(parsed.config.accounts)).toEqual(["good"]);
    expect(parsed.invalidAccounts).toEqual({ bad: { address: "broken@example.com" } });
  });

  it("lists both accounts so the invalid one keeps a visible status", () => {
    expect(emailChannelPlugin.config.listAccountIds(mixedCfg).sort()).toEqual(["bad", "good"]);
  });

  it("resolves the invalid account to a stub that reports the precise reason", () => {
    const bad = emailChannelPlugin.config.resolveAccount(mixedCfg, "bad");
    expect(bad.configInvalid).toBe(true);
    expect(bad.address).toBe("broken@example.com");
    expect(emailChannelPlugin.config.isEnabled(bad)).toBe(true);
    expect(emailChannelPlugin.config.isConfigured(bad)).toBe(false);
    expect(emailChannelPlugin.config.unconfiguredReason?.(bad)).toBe(INVALID_ACCOUNT_MESSAGE);
  });

  it("resolves the valid account untouched", () => {
    const good = emailChannelPlugin.config.resolveAccount(mixedCfg, "good");
    expect(good.configInvalid).toBeUndefined();
    expect(good.address).toBe("betsy@example.com");
    expect(emailChannelPlugin.config.isConfigured(good)).toBe(true);
  });

  it("keeps an account binding reachable when every account is invalid", () => {
    // With no valid account, resolveDefaultAccountId throws. Propagating that
    // would leave the gateway unable to resolve any account and so unable to
    // show the operator why their only inbox is broken.
    const allBad = { channels: { email: { accounts: { bad: { address: "x@example.com" } } } } };
    expect(emailChannelPlugin.config.defaultAccountId!(allBad)).toBe("bad");
    const stub = emailChannelPlugin.config.resolveAccount(allBad);
    expect(stub.accountId).toBe("bad");
    expect(stub.configInvalid).toBe(true);
  });

  it("keeps the old whole-channel error only for a broken channel-level shape", () => {
    expect(() => emailChannelPlugin.config.listAccountIds({ channels: { email: { accounts: 7 } } })).toThrow(
      "Email channel configuration is invalid. Check the account settings, then save again.",
    );
  });
});

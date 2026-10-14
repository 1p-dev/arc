/**
 * Characterisation pins for the session-aware outbound channel send
 * (plugin-migration chunk 16, section H of the chunk's TESTS.md).
 *
 * This is the single path every operator alert and every flow outbound takes
 * to a real channel. It had no test. Three of its behaviours are silent when
 * they go wrong: the acceptance-smoke short-circuit (a live send in a smoke
 * run), the email fallback (a real send that quietly does nothing when the
 * error text stops matching), and the metadata extraction that feeds native
 * Reply correlation (a lost `messageId` means every later reply is guessed by
 * the sole-pending rule instead of matched exactly).
 *
 * Written against the plugin implementation before the move.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolvePlayerOneConfigPath: vi.fn() }));

// The double follows the code: the module under test reaches the canon
// resolver directly now, not through the `player-one-paths` seam, and a `vi.mock` of
// the seam would be inert -- the real resolver would answer this machine's
// config path and the fixtures would read whatever is on it.
// `importOriginal` keeps the rest of the canon real for anything else in the
// graph; only the one resolver is replaced.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneConfigPath: mocks.resolvePlayerOneConfigPath,
}));

import {
  deriveEmailSubject,
  resolveDefaultEmailAccountId,
  sendRuntimeChannelMessage,
} from "../../runtime/src/channels/runtime-channel-send.js";

type Api = Parameters<typeof sendRuntimeChannelMessage>[0];

let tmpDir: string;
let configPath: string;

const EMAIL_GLOBAL_KEY = "__playerOneEmailChannelGlobals__";

function apiWithSender(sendMessage: unknown): Api {
  return { runtime: { channel: { outbound: { sendMessage } } } } as unknown as Api;
}

function writeConfig(value: unknown): void {
  nodeFs.writeFileSync(configPath, JSON.stringify(value), "utf8");
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "channel-send-"));
  configPath = nodePath.join(tmpDir, "1p.json");
  mocks.resolvePlayerOneConfigPath.mockReturnValue(configPath);
  delete (globalThis as Record<string, unknown>)[EMAIL_GLOBAL_KEY];
  delete process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS;
  delete process.env.FLOWDOWN_ACCEPTANCE_SMOKE;
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[EMAIL_GLOBAL_KEY];
  delete process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS;
  delete process.env.FLOWDOWN_ACCEPTANCE_SMOKE;
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("sendRuntimeChannelMessage: the gateway runtime path (H1)", () => {
  it("sends through api.runtime.channel.outbound.sendMessage with the caller's fields", async () => {
    const sendMessage = vi.fn().mockResolvedValue({});

    const result = await sendRuntimeChannelMessage(apiWithSender(sendMessage), {
      channel: "  TeleGram ",
      to: "  4321 ",
      text: "hello",
      accountId: " acct-1 ",
      idempotencyKey: "op_1_telegram",
      sessionKeyPrefix: "operator",
    });

    expect(sendMessage).toHaveBeenCalledWith({
      channel: "telegram",
      to: "4321",
      content: "hello",
      accountId: "acct-1",
      subject: undefined,
      idempotencyKey: "op_1_telegram",
    });
    expect(result).toEqual({
      ok: true,
      channel: "telegram",
      to: "4321",
      accountId: "acct-1",
      conversationId: "4321",
      messageId: undefined,
      sessionKey: undefined,
    });
  });

  it("reads messageId from the envelope or from its nested result, and accountId only from the top", async () => {
    const flat = await sendRuntimeChannelMessage(
      apiWithSender(
        vi.fn().mockResolvedValue({ messageId: 4242, accountId: "acct-live", sessionKey: "sk" }),
      ),
      { channel: "telegram", to: "1", text: "x", idempotencyKey: "k" },
    );
    expect(flat).toMatchObject({ messageId: "4242", accountId: "acct-live", sessionKey: "sk" });

    const nested = await sendRuntimeChannelMessage(
      apiWithSender(vi.fn().mockResolvedValue({ result: { messageId: "m-9", accountId: "ignored" } })),
      { channel: "telegram", to: "1", text: "x", accountId: "acct-req", idempotencyKey: "k" },
    );
    expect(nested).toMatchObject({ messageId: "m-9", accountId: "acct-req" });
  });

  it("ignores blank and non-finite metadata values", async () => {
    const result = await sendRuntimeChannelMessage(
      apiWithSender(vi.fn().mockResolvedValue({ messageId: "   ", sessionKey: Number.NaN })),
      { channel: "telegram", to: "1", text: "x", idempotencyKey: "k" },
    );
    expect(result).toMatchObject({ messageId: undefined, sessionKey: undefined });
  });

  it("returns the thrown message as a failure for a non-email channel", async () => {
    const result = await sendRuntimeChannelMessage(
      apiWithSender(vi.fn().mockRejectedValue(new Error("Outbound not configured for channel: telegram"))),
      { channel: "telegram", to: "1", text: "x", idempotencyKey: "k" },
    );
    expect(result).toEqual({ ok: false, error: "Outbound not configured for channel: telegram" });
  });

  it("refuses a channel with no gateway sender at all (H6)", async () => {
    const result = await sendRuntimeChannelMessage({} as Api, {
      channel: "signal",
      to: "1",
      text: "x",
      idempotencyKey: "k",
    });
    expect(result).toEqual({
      ok: false,
      error: "session-aware outbound runtime unavailable for channel 'signal'",
    });
  });
});

describe("sendRuntimeChannelMessage: the side-effect short circuit (H2)", () => {
  it.each([
    ["FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS"],
    ["FLOWDOWN_ACCEPTANCE_SMOKE"],
  ])("answers a synthetic success and never sends when %s=1", async (flag) => {
    process.env[flag] = "1";
    const sendMessage = vi.fn().mockResolvedValue({ messageId: "m-1" });

    const result = await sendRuntimeChannelMessage(apiWithSender(sendMessage), {
      channel: "Telegram",
      to: " 4321 ",
      text: "x",
      accountId: "acct-1",
      idempotencyKey: "k",
    });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      channel: "telegram",
      to: "4321",
      accountId: "acct-1",
      conversationId: "4321",
    });
    // Control: the same fixture DOES send when the flag is absent, so the
    // "never sends" assertion above is measuring the flag and not a broken stub.
    delete process.env[flag];
    await sendRuntimeChannelMessage(apiWithSender(sendMessage), {
      channel: "Telegram",
      to: " 4321 ",
      text: "x",
      accountId: "acct-1",
      idempotencyKey: "k",
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("sendRuntimeChannelMessage: email (H3)", () => {
  it("derives a subject for email when the caller supplies none", async () => {
    const sendMessage = vi.fn().mockResolvedValue({});
    await sendRuntimeChannelMessage(apiWithSender(sendMessage), {
      channel: "email",
      to: "her@example.com",
      text: "# Quarterly report\n\nbody",
      accountId: "acct-1",
      idempotencyKey: "k",
    });
    expect(sendMessage.mock.calls[0][0].subject).toBe("Quarterly report");
  });

  it("keeps a caller-supplied subject", async () => {
    const sendMessage = vi.fn().mockResolvedValue({});
    await sendRuntimeChannelMessage(apiWithSender(sendMessage), {
      channel: "email",
      to: "her@example.com",
      text: "body",
      subject: "  Explicit  ",
      accountId: "acct-1",
      idempotencyKey: "k",
    });
    expect(sendMessage.mock.calls[0][0].subject).toBe("Explicit");
  });

  it.each([
    "Outbound not configured for channel: email",
    'Channel "email" is not loaded',
    "email channel runtime not initialised",
  ])("falls back to the legacy email runtime on %s", async (message) => {
    const send = vi.fn().mockResolvedValue({ ok: true });
    (globalThis as Record<string, unknown>)[EMAIL_GLOBAL_KEY] = { runtimeSingleton: { send } };

    const result = await sendRuntimeChannelMessage(
      apiWithSender(vi.fn().mockRejectedValue(new Error(message))),
      {
        channel: "email",
        to: "her@example.com",
        text: "line one\nline two",
        accountId: "acct-1",
        idempotencyKey: "k",
        sessionKeyPrefix: "operator",
      },
    );

    expect(send).toHaveBeenCalledWith("acct-1", {
      sessionKey: "operator:k",
      to: [{ address: "her@example.com" }],
      subject: "line one",
      body: "line one\nline two",
    });
    expect(result).toEqual({
      ok: true,
      channel: "email",
      to: "her@example.com",
      accountId: "acct-1",
      conversationId: "her@example.com",
    });
  });

  it("defaults the legacy session-key prefix to `flow`", async () => {
    const send = vi.fn().mockResolvedValue({ ok: true });
    (globalThis as Record<string, unknown>)[EMAIL_GLOBAL_KEY] = { runtimeSingleton: { send } };

    await sendRuntimeChannelMessage(
      apiWithSender(vi.fn().mockRejectedValue(new Error("email channel runtime not initialised"))),
      { channel: "email", to: "her@example.com", text: "x", accountId: "a", idempotencyKey: "k" },
    );
    expect(send.mock.calls[0][1].sessionKey).toBe("flow:k");
  });

  it("does NOT fall back for an unrelated email error", async () => {
    const send = vi.fn();
    (globalThis as Record<string, unknown>)[EMAIL_GLOBAL_KEY] = { runtimeSingleton: { send } };

    const result = await sendRuntimeChannelMessage(
      apiWithSender(vi.fn().mockRejectedValue(new Error("SMTP 535 auth failed"))),
      { channel: "email", to: "her@example.com", text: "x", accountId: "a", idempotencyKey: "k" },
    );

    expect(send).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, error: "SMTP 535 auth failed" });
  });

  it("refuses the legacy path with no resolvable account id", async () => {
    writeConfig({ channels: { email: { accounts: { a: {}, b: {} } } } });
    const result = await sendRuntimeChannelMessage(
      apiWithSender(vi.fn().mockRejectedValue(new Error("email channel runtime not initialised"))),
      { channel: "email", to: "her@example.com", text: "x", idempotencyKey: "k" },
    );
    expect(result).toEqual({
      ok: false,
      error:
        "email send requires accountId (none given and no single default email account is configured)",
    });
  });

  it("reports a missing legacy runtime rather than pretending to send", async () => {
    const result = await sendRuntimeChannelMessage(
      apiWithSender(vi.fn().mockRejectedValue(new Error("email channel runtime not initialised"))),
      { channel: "email", to: "her@example.com", text: "x", accountId: "a", idempotencyKey: "k" },
    );
    expect(result).toEqual({
      ok: false,
      error:
        "email channel runtime not initialised — is the email plugin loaded and an account configured?",
    });
  });

  it("reports a legacy send that answers ok:false, and one that throws", async () => {
    (globalThis as Record<string, unknown>)[EMAIL_GLOBAL_KEY] = {
      runtimeSingleton: { send: vi.fn().mockResolvedValue({ ok: false, error: "quota" }) },
    };
    await expect(
      sendRuntimeChannelMessage(
        apiWithSender(vi.fn().mockRejectedValue(new Error("email channel runtime not initialised"))),
        { channel: "email", to: "a@b.c", text: "x", accountId: "a", idempotencyKey: "k" },
      ),
    ).resolves.toEqual({ ok: false, error: "email send failed: quota" });

    (globalThis as Record<string, unknown>)[EMAIL_GLOBAL_KEY] = {
      runtimeSingleton: { send: vi.fn().mockRejectedValue(new Error("socket closed")) },
    };
    await expect(
      sendRuntimeChannelMessage(
        apiWithSender(vi.fn().mockRejectedValue(new Error("email channel runtime not initialised"))),
        { channel: "email", to: "a@b.c", text: "x", accountId: "a", idempotencyKey: "k" },
      ),
    ).resolves.toEqual({ ok: false, error: "email send threw: socket closed" });
  });
});

describe("resolveDefaultEmailAccountId (H4)", () => {
  it("returns null when the config file does not exist", () => {
    expect(resolveDefaultEmailAccountId()).toBeNull();
  });

  it("prefers defaultAccount when it names a real account", () => {
    writeConfig({ channels: { email: { defaultAccount: "work", accounts: { work: {}, home: {} } } } });
    expect(resolveDefaultEmailAccountId()).toBe("work");
  });

  it("ignores a defaultAccount that names no configured account", () => {
    writeConfig({ channels: { email: { defaultAccount: "gone", accounts: { work: {}, home: {} } } } });
    expect(resolveDefaultEmailAccountId()).toBeNull();
  });

  it("falls back to the sole account, and refuses to guess between two", () => {
    writeConfig({ channels: { email: { accounts: { only: {} } } } });
    expect(resolveDefaultEmailAccountId()).toBe("only");

    writeConfig({ channels: { email: { accounts: { a: {}, b: {} } } } });
    expect(resolveDefaultEmailAccountId()).toBeNull();
  });

  it("returns null for malformed JSON rather than raising", () => {
    nodeFs.writeFileSync(configPath, "{not json", "utf8");
    expect(resolveDefaultEmailAccountId()).toBeNull();
  });

  it("reads the config through the canon resolver, never a literal path", () => {
    writeConfig({ channels: { email: { accounts: { only: {} } } } });
    mocks.resolvePlayerOneConfigPath.mockClear();
    resolveDefaultEmailAccountId();
    expect(mocks.resolvePlayerOneConfigPath).toHaveBeenCalledTimes(1);
  });
});

describe("deriveEmailSubject (H5)", () => {
  it.each([
    ["# Heading\nbody", "Heading"],
    ["> quoted line", "quoted line"],
    ["- bullet point", "bullet point"],
    ["1. numbered item", "numbered item"],
    ["**bold** and `code`", "bold and code"],
    ["   \n\n  first real line  \nsecond", "first real line"],
    ["multi   spaced    words", "multi spaced words"],
  ])("derives %j as %j", (body, expected) => {
    expect(deriveEmailSubject(body)).toBe(expected);
  });

  it("falls back when nothing usable remains", () => {
    expect(deriveEmailSubject("")).toBe("Message from your assistant");
    expect(deriveEmailSubject("   \n\n  ")).toBe("Message from your assistant");
    expect(deriveEmailSubject("***")).toBe("Message from your assistant");
  });

  it("truncates at 78 characters with a trailing ellipsis", () => {
    const subject = deriveEmailSubject("x".repeat(200));
    expect(subject).toHaveLength(78);
    expect(subject.endsWith("…")).toBe(true);
    expect(deriveEmailSubject("y".repeat(78))).toHaveLength(78);
    expect(deriveEmailSubject("y".repeat(78)).endsWith("…")).toBe(false);
  });
});

// End-to-end exercise of the host runtime with fake IMAP client + fake SMTP
// transport + in-memory thread store + in-memory operator alert emitter.
//
// Asserts the SPEC contract: accepted messages dispatch, bounces never
// dispatch (go to operator only), outbound threading works across sends.

import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { describe, expect, it, vi } from "vitest";
import { EmailChannelRuntime, type AcceptedEmailDispatcher } from "../src/host-wiring.js";
import type { ImapClient, ImapClientFactory } from "../src/inbound/imap-monitor.js";
import { InMemoryAlertEmitter } from "../src/operator-alerts.js";
import type { SmtpSendInput, SmtpSendResult, SmtpTransport } from "../src/outbound/smtp-adapter.js";
import { setEmailRuntime } from "../src/runtime.js";
import { InMemoryThreadStore } from "../src/thread-store.js";
import type { EmailChannelConfig } from "../src/types.js";

class FakeImap extends EventEmitter implements ImapClient {
  private messages: Array<{ uid: number; raw: string; internalDate: Date; seq: number }> = [];
  private idleResolver: (() => void) | null = null;

  queue(batch: Array<{ uid: number; raw: string }>) {
    this.messages.push(...batch.map((b, i) => ({ ...b, internalDate: new Date(), seq: i + 1 })));
  }
  async connect() {}
  async close() {
    this.idleResolver?.();
    this.idleResolver = null;
  }
  async mailboxOpen() {
    const highestUid = this.messages.reduce((max, item) => Math.max(max, item.uid), 0);
    return { uidValidity: 1, uidNext: highestUid + 1, exists: this.messages.length };
  }
  async fetchOne() {
    return undefined;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async *fetch(range: string | object): AsyncIterable<any> {
    const match = typeof range === "string" ? range.match(/^(\d+):/) : null;
    const startUid = match ? Number(match[1]) : 1;
    for (const m of this.messages) {
      if (m.uid < startUid) continue;
      yield {
        uid: m.uid,
        seq: m.seq,
        source: Buffer.from(m.raw),
        internalDate: m.internalDate,
      };
    }
  }
  async idle() {
    await new Promise<void>((resolve) => {
      this.idleResolver = resolve;
    });
  }
  async noop() {}
}

function fakeTransport(): SmtpTransport & { sent: SmtpSendInput[] } {
  const sent: SmtpSendInput[] = [];
  return {
    sent,
    async send(input): Promise<SmtpSendResult> {
      sent.push(input);
      return {
        messageId: input.headers["Message-ID"] ?? "",
        accepted: input.to.map((t) => t.address),
        rejected: [],
        response: "250 OK",
      };
    },
    async probe() {},
    async close() {},
  };
}

function baseConfig(): EmailChannelConfig {
  return {
    defaultAccount: "support",
    accounts: {
      support: {
        address: "support@example.com",
        displayName: "Support",
        auth: { mode: "password" },
        inbound: {
          mode: "imap",
          imap: {
            host: "imap.example.com",
            port: 993,
            secure: true,
            user: "support@example.com",
            pass: { type: "env", name: "EMAIL_PASS" },
            pollIntervalMs: 50,
            useIdle: false,
            idleRefreshMs: 120000,
            folder: "INBOX",
            processExisting: true,
          },
        },
        outbound: {
          smtp: {
            host: "smtp.example.com",
            port: 465,
            secure: true,
            user: "support@example.com",
            pass: { type: "env", name: "EMAIL_PASS" },
          },
          replyToMode: "thread",
          from: "Support <support@example.com>",
        },
        quoteStrip: true,
        filters: {
          requireDmarc: "off",
          rejectAutoSubmitted: true,
          rejectListUnsubscribe: false,
          allowFrom: [],
          blockSubject: [],
          blockBody: [],
          attachment: { maxSizeMb: 25, blockExt: [] },
          rateLimit: {},
        },
        bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
        preserveSubaddress: false,
      },
    },
  };
}

async function withEnv(pass: string, fn: () => Promise<void>): Promise<void> {
  const original = process.env.EMAIL_PASS;
  process.env.EMAIL_PASS = pass;
  try {
    await fn();
  } finally {
    if (original === undefined) delete process.env.EMAIL_PASS;
    else process.env.EMAIL_PASS = original;
  }
}

describe("EmailChannelRuntime — end-to-end", () => {
  it("sends outbound and threads a reply in the chain", async () => {
    await withEnv("pw", async () => {
      const transport = fakeTransport();
      const alerts = new InMemoryAlertEmitter();
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts,
        transportFor: () => transport,
        threadStoreFor: () => new InMemoryThreadStore(),
        imapClientFactory: () => new FakeImap(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-outbound-")),
      });
      await rt.start();

      const first = await rt.send("support", {
        sessionKey: "s1",
        to: [{ address: "vip@customer.com" }],
        subject: "Hello",
        body: "one",
      });
      await rt.send("support", {
        sessionKey: "s1",
        to: [{ address: "vip@customer.com" }],
        subject: "Re: Hello",
        body: "two",
      });
      await rt.stop();

      expect(transport.sent).toHaveLength(2);
      expect(transport.sent[1]!.headers["In-Reply-To"]).toBe(first.messageId);
    });
  });

  it("ingests inbound bytes through the pipeline and dispatches accepted messages", async () => {
    await withEnv("pw", async () => {
      const dispatched: Array<{ senderId: string; outcome: string }> = [];
      const dispatch: AcceptedEmailDispatcher = async (o) => {
        dispatched.push({ senderId: o.peer.id, outcome: o.outcome });
      };
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        dispatch,
        imapClientFactory: () => new FakeImap(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-ingest-")),
      });
      await rt.start();

      const raw = `From: alice@customer.com\nTo: support@example.com\nMessage-ID: <m1@h>\nSubject: Q\n\nHello`;
      const outcome = await rt.ingestRaw("support", raw);
      await rt.stop();

      expect(outcome.outcome).toBe("accept");
      if (outcome.outcome === "accept") {
        expect(outcome.peer).toMatchObject({ kind: "dm", id: "alice@customer.com" });
      }
      expect(dispatched).toEqual([{ senderId: "alice@customer.com", outcome: "accept" }]);
    });
  });

  it("uses the central builder for outbound sender continuity and account scope", async () => {
    await withEnv("pw", async () => {
      const buildAgentSessionKey = vi.fn(() => "central-email-key");
      setEmailRuntime({
        channel: { routing: { buildAgentSessionKey } },
      } as unknown as PluginRuntime);
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        dispatch: async () => {},
        imapClientFactory: () => new FakeImap(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-outbound-key-")),
      });
      await rt.start();
      expect(rt.sessionKeyForOutbound("support", "Alice+case@Example.com")).toBe("central-email-key");
      expect(buildAgentSessionKey).toHaveBeenCalledWith({
        agentId: "main",
        channel: "email",
        accountId: "support",
        peer: { kind: "direct", id: "alice@example.com" },
        dmScope: "per-account-channel-peer",
      });
      // An unverified conversation keeps its own key, the address normalised behind the prefix.
      rt.sessionKeyForOutbound("support", "unverified:Alice+case@Example.com");
      expect(buildAgentSessionKey).toHaveBeenLastCalledWith(
        expect.objectContaining({ peer: { kind: "direct", id: "unverified:alice@example.com" } }),
      );
      await rt.stop();
    });
  });

  it("surfaces direct dispatch failures in account health and clears them after retry", async () => {
    await withEnv("pw", async () => {
      let attempts = 0;
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        dispatch: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("agent route unavailable");
        },
        imapClientFactory: () => new FakeImap(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-health-")),
      });
      await rt.start();

      const raw = `From: alice@example.com\nTo: support@example.com\nMessage-ID: <health@h>\nSubject: Q\n\nHello`;
      await expect(rt.ingestRaw("support", raw)).rejects.toThrow("agent route unavailable");
      expect(rt.getAccountStatus("support")).toMatchObject({
        connected: false,
        healthState: "error",
        lastError: "agent route unavailable",
      });

      await expect(rt.ingestRaw("support", raw)).resolves.toMatchObject({ outcome: "accept" });
      expect(rt.getAccountStatus("support")).toMatchObject({
        connected: true,
        healthState: "connected",
        lastError: null,
      });
      expect(rt.getAccountStatus("support").lastInboundAt).not.toBeNull();
      await rt.stop();
    });
  });

  it("routes bounces to operator inbox and does NOT dispatch to agent", async () => {
    await withEnv("pw", async () => {
      const dispatched: Array<unknown> = [];
      const alerts = new InMemoryAlertEmitter();
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts,
        dispatch: async (o) => {
          dispatched.push(o);
        },
        imapClientFactory: () => new FakeImap(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-bounce-")),
      });
      await rt.start();

      const raw = [
        "From: mailer-daemon@relay.example.com",
        "To: support@example.com",
        "Message-ID: <bounce1@h>",
        "Subject: Undeliverable",
        "Content-Type: text/plain",
        "",
        "Your message could not be delivered.",
        "",
        "Original-Message-ID: <orig@example.com>",
        "Diagnostic-Code: smtp; 550 user unknown",
      ].join("\n");
      const outcome = await rt.ingestRaw("support", raw);
      await rt.stop();

      expect(outcome.outcome).toBe("bounce");
      expect(dispatched).toHaveLength(0);
      expect(alerts.alerts).toHaveLength(1);
      expect(alerts.alerts[0]!.kind).toBe("bounce");
      expect(alerts.alerts[0]!.originalOutboundMessageId).toBe("orig@example.com");
    });
  });

  it("monitor path delivers accepted messages through dispatch", async () => {
    await withEnv("pw", async () => {
      const dispatched: Array<{ senderId: string }> = [];
      const fake = new FakeImap();
      fake.queue([
        {
          uid: 1,
          raw: `From: alice@customer.com\nTo: s@x.com\nMessage-ID: <a@h>\nSubject: a\n\nbody a`,
        },
        {
          uid: 2,
          raw: `From: bob@customer.com\nTo: s@x.com\nMessage-ID: <b@h>\nSubject: b\n\nbody b`,
        },
      ]);
      const factory: ImapClientFactory = () => fake;

      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        dispatch: async (o) => {
          dispatched.push({ senderId: o.peer.id });
        },
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        imapClientFactory: factory,
        // Isolate the on-disk UID cursor per run; otherwise the default
        // ./.state path persists lastProcessedUid=2 across runs and the next
        // run's drain starts at 3:* and skips both messages.
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-wiring-")),
      });

      await rt.start();
      // Wait for the poll loop to drain both. A fixed 1 s deadline went red on
      // the NAS battery runners under load (v4.0.15: the drain took 1.9 s and
      // only alice had arrived), so the wait is on the condition, with room.
      await vi.waitFor(() => expect(dispatched).toHaveLength(2), { timeout: 15_000, interval: 10 });
      await rt.stop();

      expect(dispatched.map((d) => d.senderId)).toEqual(["alice@customer.com", "bob@customer.com"]);
    });
  });

  it("logs inbound mail by account, outcome and sender domain, never its subject, body, file names or addresses", async () => {
    const { captureVerboseLogs } = await import("../../../test/helpers/extensions/log-capture.js");
    const SENTINEL = "SENTINEL-email-content";
    await withEnv("pw", async () => {
      const dispatched: string[] = [];
      const fake = new FakeImap();
      fake.queue([
        {
          uid: 1,
          raw: `From: alice@example.org\nTo: support@example.com\nMessage-ID: <ok@h>\nSubject: ${SENTINEL} subject\n\n${SENTINEL} body`,
        },
        {
          uid: 2,
          raw: [
            "From: bob@example.org",
            "To: support@example.com",
            "Message-ID: <att@h>",
            `Subject: ${SENTINEL} attached`,
            "MIME-Version: 1.0",
            'Content-Type: multipart/mixed; boundary="b1"',
            "",
            "--b1",
            "Content-Type: text/plain",
            "",
            `${SENTINEL} see attached`,
            "--b1",
            `Content-Type: application/pdf; name="${SENTINEL}.pdf"`,
            `Content-Disposition: attachment; filename="${SENTINEL}.pdf"`,
            "Content-Transfer-Encoding: base64",
            "",
            "JVBERi0xLjQKJcfsj6IKMSAwIG9iago8PD4+CmVuZG9iagp0cmFpbGVyCjw8Pj4KJSVFT0YK",
            "--b1--",
            "",
          ].join("\n"),
        },
        // A filter's reason names the address it refused; the self-loop names the account's own.
        { uid: 3, raw: "From: eve@example.net\nTo: support@example.com\nMessage-ID: <blocked@h>\nSubject: hi\n\nhi" },
        { uid: 4, raw: "From: support@example.com\nTo: support@example.com\nMessage-ID: <loop@h>\nSubject: hi\n\nhi" },
      ]);
      const config = baseConfig();
      config.accounts.support!.filters!.attachment = { maxSizeMb: 0.00001, blockExt: [] };
      config.accounts.support!.filters!.blockFrom = ["eve@example.net"];
      const capture = captureVerboseLogs();
      try {
        const rt = new EmailChannelRuntime({
          channelConfig: config,
          agentIdFor: () => "main",
          alerts: new InMemoryAlertEmitter(),
          dispatch: async (o) => {
            dispatched.push(o.peer.id);
          },
          transportFor: () => fakeTransport(),
          threadStoreFor: () => new InMemoryThreadStore(),
          imapClientFactory: () => fake,
          stateDir: mkdtempSync(join(tmpdir(), "email-ch-log-privacy-")),
        });

        await rt.start();
        const deadline = Date.now() + 2000;
        while (!capture.text().includes("stage=self-loop reason=") && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        await rt.stop();

        expect(dispatched).toEqual(["alice@example.org"]);
        const logged = capture.text();
        // Controls: the accept and the attachment reject were both logged, so the absence below means something.
        expect(logged).toContain("pipeline outcome=accept");
        expect(logged).toContain("reason=attachment of");
        expect(logged).not.toContain(SENTINEL);
        // Addresses are contact details: the lines name the sender's domain, and a reason keeps which
        // rule fired without who it fired on. Controls first, so the absence below means something.
        expect(logged).toContain("fromDomain=example.org");
        expect(logged).toContain("reason=sender in blockFrom: *@example.net");
        expect(logged).toContain("stage=self-loop");
        expect(logged).not.toMatch(/[a-z]+@example\.(?:org|net|com)/);
      } finally {
        capture.restore();
      }
    });
  });

  it("retries a failed monitor dispatch without rerunning the accepted pipeline", async () => {
    await withEnv("pw", async () => {
      const fake = new FakeImap();
      fake.queue([
        {
          uid: 1,
          raw: `From: alice@example.com\nTo: support@example.com\nMessage-ID: <retry@h>\nSubject: retry\n\nbody`,
        },
      ]);
      const attempts: unknown[] = [];
      const errors: string[] = [];

      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        dispatch: async (outcome) => {
          attempts.push(outcome);
          if (attempts.length === 1) throw new Error("dispatch unavailable");
        },
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        imapClientFactory: () => fake,
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-retry-")),
        onMonitorError: (err) => errors.push(err.message),
      });

      await rt.start();
      const deadline = Date.now() + 1000;
      while (attempts.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await rt.stop();

      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toBe(attempts[0]);
      expect(errors).toContain("dispatch unavailable");
    });
  });

  it("stops inbound on permanent IMAP auth failure while outbound remains usable", async () => {
    await withEnv("bad-pw", async () => {
      const transport = fakeTransport();
      let connectCalls = 0;
      let rejectAuth = true;
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        transportFor: () => transport,
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-auth-stop-")),
        imapClientFactory: () => {
          const fake = new FakeImap();
          fake.connect = async () => {
            connectCalls += 1;
            if (rejectAuth) {
              throw Object.assign(new Error("Command failed"), {
                serverResponseCode: "AUTHENTICATIONFAILED",
                authenticationFailed: true,
              });
            }
          };
          return fake;
        },
      });

      await rt.startAccount("support");
      await rt.waitForAccountCompletion("support");
      expect(rt.getAccountStatus("support")).toMatchObject({
        running: false,
        connected: false,
        healthState: "logged-out",
        reconnectAttempts: 1,
        failureKind: "authentication",
      });
      const inboundError = rt.getAccountStatus("support").lastError;
      expect(connectCalls).toBe(1);

      await expect(
        rt.send("support", {
          sessionKey: "auth-terminal-outbound",
          to: [{ address: "customer@example.com" }],
          subject: "Still sends",
          body: "Outbound is independent.",
        }),
      ).resolves.toMatchObject({ messageId: expect.any(String) });
      expect(transport.sent).toHaveLength(1);
      expect(rt.getAccountStatus("support")).toMatchObject({
        healthState: "logged-out",
        lastError: inboundError,
      });

      rejectAuth = false;
      await rt.startAccount("support");
      await vi.waitFor(() =>
        expect(rt.getAccountStatus("support")).toMatchObject({
          running: true,
          connected: true,
          healthState: "connected",
          reconnectAttempts: 0,
        }),
      );
      expect(connectCalls).toBe(2);
      await rt.stop();
    });
  });

  it("publishes cooldown attempts and the next retry time", async () => {
    await withEnv("pw", async () => {
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-cooldown-")),
        imapClientFactory: () => {
          const fake = new FakeImap();
          fake.connect = async () => {
            throw Object.assign(new Error("provider timeout"), { code: "CONNECT_TIMEOUT" });
          };
          return fake;
        },
        imapMonitorOptions: {
          now: () => 1_000,
          retryPolicy: {
            transientDelaysMs: [30 * 60_000],
            unknownDelaysMs: [60_000],
            cooldownThresholdMs: 30 * 60_000,
            jitterRatio: 0,
            stableAfterMs: 5 * 60_000,
            watchCycleFloorMs: 15_000,
            watchCycleGraceMs: 5_000,
            watchCycleGraceJitterMs: 0,
            resumeWithinMs: 60_000,
          },
        },
      });

      await rt.startAccount("support");
      await vi.waitFor(() =>
        expect(rt.getAccountStatus("support")).toMatchObject({
          running: true,
          connected: false,
          healthState: "cooldown",
          reconnectAttempts: 1,
          nextRetryAt: 1_801_000,
          failureKind: "transient",
        }),
      );
      await rt.stop();
    });
  });

  it("raises one chat notice for a long cooldown, and nothing more for that episode", async () => {
    // mai, 2026-09-11: the account died at 05:31 and nothing reached the
    // operator's chat, on that day or on any of the nine restarts after it.
    await withEnv("pw", async () => {
      const notices: Array<{ text: string; parked: boolean; episodeKey: string }> = [];
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-notice-")),
        imapClientFactory: () => {
          const fake = new FakeImap();
          fake.connect = async () => {
            throw Object.assign(new Error("Command failed"), { serverResponseCode: "OTHER" });
          };
          return fake;
        },
        notifyImapFailure: async (notice) => {
          notices.push({ text: notice.text, parked: notice.parked, episodeKey: notice.episodeKey });
        },
        imapMonitorOptions: {
          retryPolicy: {
            transientDelaysMs: [5],
            // Two hours on the first failure, so the first cooldown is already
            // over the notice threshold.
            unknownDelaysMs: [2 * 60 * 60_000, 3 * 60 * 60_000],
            cooldownThresholdMs: 30 * 60_000,
            jitterRatio: 0,
            stableAfterMs: 5 * 60_000,
            watchCycleFloorMs: 15_000,
            watchCycleGraceMs: 0,
            watchCycleGraceJitterMs: 0,
            resumeWithinMs: 0,
          },
        },
      });

      await rt.startAccount("support");
      await vi.waitFor(() => expect(notices).toHaveLength(1));
      expect(notices[0].parked).toBe(false);
      expect(notices[0].text).toContain("support@example.com");
      expect(notices[0].text).toContain("IMAP connect refused by the server: OTHER");
      expect(notices[0].text).toContain("2 hours");

      // The same episode produces many state changes; it still costs the
      // operator exactly one turn.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(notices).toHaveLength(1);
      await rt.stop();
    });
  });

  it("raises a notice when the account parks, and another for the next episode", async () => {
    await withEnv("pw", async () => {
      const notices: Array<{ text: string; parked: boolean }> = [];
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-notice-park-")),
        imapClientFactory: () => {
          const fake = new FakeImap();
          fake.connect = async () => {
            throw Object.assign(new Error("Command failed"), {
              serverResponseCode: "AUTHENTICATIONFAILED",
              authenticationFailed: true,
            });
          };
          return fake;
        },
        notifyImapFailure: async (notice) => {
          notices.push({ text: notice.text, parked: notice.parked });
        },
      });

      await rt.startAccount("support");
      await vi.waitFor(() => expect(notices).toHaveLength(1));
      expect(notices[0].parked).toBe(true);
      expect(notices[0].text).toContain("IMAP connect sign-in refused: AUTHENTICATIONFAILED");
      expect(notices[0].text).toContain("Automatic retries have stopped.");

      // An explicit restart is a new episode: the operator is told again.
      await rt.startAccount("support");
      await vi.waitFor(() => expect(notices).toHaveLength(2));
      await rt.stop();
    });
  });

  it("says nothing in chat about a failure restored from disk at boot", async () => {
    await withEnv("pw", async () => {
      const notices: string[] = [];
      const stateDir = mkdtempSync(join(tmpdir(), "email-ch-host-notice-restored-"));
      const build = () =>
        new EmailChannelRuntime({
          channelConfig: baseConfig(),
          agentIdFor: () => "main",
          alerts: new InMemoryAlertEmitter(),
          transportFor: () => fakeTransport(),
          threadStoreFor: () => new InMemoryThreadStore(),
          stateDir,
          imapClientFactory: () => {
            const fake = new FakeImap();
            fake.connect = async () => {
              throw Object.assign(new Error("Command failed"), { serverResponseCode: "OTHER" });
            };
            return fake;
          },
          notifyImapFailure: async (notice) => {
            notices.push(notice.text);
          },
          imapMonitorOptions: {
            retryPolicy: {
              transientDelaysMs: [5],
              unknownDelaysMs: [6 * 60 * 60_000],
              cooldownThresholdMs: 30 * 60_000,
              jitterRatio: 0,
              stableAfterMs: 5 * 60_000,
              watchCycleFloorMs: 15_000,
              watchCycleGraceMs: 0,
              watchCycleGraceJitterMs: 0,
              resumeWithinMs: 0,
            },
          },
        });

      const first = build();
      await first.startAccount("support");
      await vi.waitFor(() => expect(notices).toHaveLength(1));
      // A gateway shutdown leaves the state file on disk; only an operator's
      // explicit restart of the same runtime clears it.
      await first.stop();

      const second = build();
      await second.startAccount("support");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(notices).toHaveLength(1);
      await second.stop();
    });
  });

  it("does not let a replaced monitor's late disconnect overwrite the new lifecycle", async () => {
    await withEnv("pw", async () => {
      const clients = [new FakeImap(), new FakeImap()];
      const rt = new EmailChannelRuntime({
        channelConfig: baseConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        imapClientFactory: vi.fn(() => clients.shift() ?? new FakeImap()),
        stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-generation-")),
      });

      await rt.startAccount("support");
      await rt.startAccount("support");
      const deadline = Date.now() + 500;
      while (!rt.getAccountStatus("support").connected && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(rt.getAccountStatus("support")).toMatchObject({
        running: true,
        connected: true,
        healthState: "connected",
      });
      await rt.stop();
    });
  });
});

describe("EmailChannelRuntime with an oauth2 account (#723)", () => {
  it("signs the IMAP monitor in with tokens from the account's provider and never resolves a password", async () => {
    const cfg = baseConfig();
    const support = cfg.accounts.support!;
    const oauthConfig: EmailChannelConfig = {
      ...cfg,
      accounts: {
        support: {
          ...support,
          auth: {
            mode: "oauth2",
            provider: "microsoft-365",
            connectionRef: { source: "connection", provider: "player-one", adapter: "microsoft-365", id: "itm_m365" },
          },
          inbound: {
            mode: "imap",
            imap: { ...(support.inbound as { mode: "imap"; imap: Record<string, unknown> }).imap, pass: undefined },
          } as EmailChannelConfig["accounts"][string]["inbound"],
          outbound: { ...support.outbound, smtp: { ...support.outbound.smtp!, pass: undefined } },
        },
      },
    };
    const seenAuth: unknown[] = [];
    const accessTokenFor = vi.fn(() => async () => ({ accessToken: "tok-host", expiresAt: Date.now() + 3_600_000 })); // secret-scan-ok: fixture
    // No EMAIL_PASS in the environment: a password resolution would fail loudly.
    delete process.env.EMAIL_PASS;
    const rt = new EmailChannelRuntime({
      channelConfig: oauthConfig,
      agentIdFor: () => "main",
      alerts: new InMemoryAlertEmitter(),
      dispatch: async () => {},
      accessTokenFor,
      imapClientFactory: (opts) => {
        seenAuth.push(opts.auth);
        return new FakeImap();
      },
      transportFor: () => fakeTransport(),
      threadStoreFor: () => new InMemoryThreadStore(),
      stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-oauth-")),
    });
    await rt.start();
    const deadline = Date.now() + 5_000;
    while (seenAuth.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await rt.stop();

    expect(accessTokenFor).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "support", auth: expect.objectContaining({ mode: "oauth2" }) }),
    );
    expect(seenAuth[0]).toEqual({ user: "support@example.com", accessToken: "tok-host" });
  });

  it("routes Google Workspace oauth2 sends through the Gmail HTTPS API with no SMTP settings", async () => {
    const googleConfig: EmailChannelConfig = {
      defaultAccount: "gmail",
      accounts: {
        gmail: {
          address: "jane@example.com",
          displayName: "Jane",
          auth: {
            mode: "oauth2",
            provider: "google-workspace",
            connectionRef: {
              source: "connection",
              provider: "player-one",
              adapter: "google-workspace",
              id: "itm_google",
            },
          },
          outbound: {
            replyToMode: "thread",
            from: "Jane <jane@example.com>",
          },
          quoteStrip: true,
          filters: {
            requireDmarc: "off",
            rejectAutoSubmitted: true,
            rejectListUnsubscribe: false,
            allowFrom: [],
            blockSubject: [],
            blockBody: [],
            attachment: { maxSizeMb: 25, blockExt: [] },
            rateLimit: {},
          },
          bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
          preserveSubaddress: false,
        },
      },
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "gmail-1", threadId: "gmail-thr-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const tokenCalls: Array<{ renew: boolean; purpose?: string }> = [];
    const rt = new EmailChannelRuntime({
      channelConfig: googleConfig,
      agentIdFor: () => "main",
      alerts: new InMemoryAlertEmitter(),
      dispatch: async () => {},
      gmailFetch: fetchMock as unknown as typeof globalThis.fetch,
      accessTokenFor: () => async (input) => {
        tokenCalls.push(input);
        return { accessToken: "gmail-send-tok", expiresAt: Date.now() + 3_600_000 }; // secret-scan-ok: fixture
      },
      threadStoreFor: () => new InMemoryThreadStore(),
      stateDir: mkdtempSync(join(tmpdir(), "email-ch-host-gmail-")),
    });
    try {
      await rt.start();
      const outcome = await rt.send("gmail", {
        sessionKey: "agent:main:email:dm:bob@example.com",
        to: [{ address: "bob@example.com" }],
        subject: "Via API",
        body: "Hello over HTTPS",
      });
      expect(outcome.smtp.threadId).toBe("gmail-thr-1");
      expect(tokenCalls).toEqual([{ renew: false, purpose: "send" }]);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        expect.objectContaining({ method: "POST" }),
      );
      expect(rt.getAccountStatus("gmail")).toMatchObject({
        running: true,
        connected: true,
        healthState: "connected",
        lastError: null,
      });
    } finally {
      await rt.stop();
    }
  });
});

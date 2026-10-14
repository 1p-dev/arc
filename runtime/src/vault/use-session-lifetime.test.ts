import { readFileSync } from "node:fs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

/**
 * ── The pin ───────────────────────────────────────────────────────────────────
 *
 * The partial shakedown of 0.3.192 ran the same `player-one-vault env` command twice,
 * ninety seconds apart, against an item the same agent had just imported. The
 * first run was refused by the broker with `registration_denied`; the second
 * succeeded with no grant, no edit and no change of any kind in between.
 *
 * `registration_denied` has one source: `control.go:149` answers it when
 * `sessions.RegisterBroker` returns an error, and every discriminating rule it
 * can fail on is in `contract.BrokerSessionRegistration.Validate`. For a command
 * binding minted moments earlier by `requestUse`, exactly one of those rules can
 * bite -- the session must not outlive the binding it was opened from.
 *
 * It could bite because the gateway measured the binding's remaining life with
 * one `Date.now()` and stamped the session with a second, later one:
 *
 *     absoluteTimeoutMs = binding.expiresAt - t2          (service.ts)
 *     session.expiresAt = t1 + absoluteTimeoutMs          (use-sessions.ts)
 *                       = binding.expiresAt + (t1 - t2)
 *
 * so every millisecond boundary crossed between the two reads produced a
 * registration the broker was right to refuse. A probe over 400 real
 * `requestUse` + `openUseSession` cycles put 3 sessions one millisecond past
 * their binding; a cold first call through the path widens the window, which is
 * why the run that failed was the first one.
 *
 * The clause was unreachable until cfb77ade7 (F13) gave command bindings an
 * `expires_at` of their own: before it `Binding.ExpiresAt` was nil and the
 * broker skipped the check.
 *
 * The clock here advances one millisecond on every read. That is not a
 * contrivance -- it is the same monotone clock production has, sampled where it
 * always could tick -- and it makes the incident deterministic.
 */

const T0 = 1_788_600_708_770;

const IDLE_MS = 5 * 60 * 1000;
const ABSOLUTE_MS = 15 * 60 * 1000;

/** The context `exec` builds for an agent-authored command carrying `vault:{id}`. */
const commandContext = (): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  projectId: "project-a",
  sessionKey: "agent:main:main",
  runtimeIdentity: "uid:22001",
  consumer: "exec",
  purpose: "run agent-authored commands with vault references",
  mainAgent: true,
});

describe("the session the gateway registers with the broker", () => {
  let root: string;
  let store: VaultStore | undefined;
  let service: VaultService;
  let ticks: number;

  /**
   * Every clock read in the flow comes from here. Both stores capture
   * `Date.now` at construction, so the spy has to be installed before they are
   * built or half the run reads the real clock and the pin answers from a
   * timeline that never existed.
   */
  async function bootstrap(step: 0 | 1): Promise<void> {
    ticks = 0;
    vi.spyOn(Date, "now").mockImplementation(() => {
      const value = T0 + ticks * step;
      ticks += 1;
      return value;
    });
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  }

  async function openCommandSession() {
    const context = commandContext();
    const item = await service.createItem(context, {
      metadata: { kind: "api-key", title: "Probe", tags: [], aliases: [] },
      material: Buffer.from("shakedown-192-probe"), // secret-scan-ok
    });
    const requested = await service.requestUse(context, {
      itemId: item.id,
      policy: { protocol: "command" },
      idleTimeoutMs: IDLE_MS,
      absoluteTimeoutMs: ABSOLUTE_MS,
    });
    return service.openUseSession(context, { bindingId: requested.binding.id });
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-use-session-lifetime-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store?.close();
    store = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("never outlives the binding it was opened from, however the clock falls", async () => {
    await bootstrap(1);

    const opened = await openCommandSession();

    expect(opened.binding.expiresAt).toBeDefined();
    expect(opened.session.expiresAt).toBeLessThanOrEqual(opened.binding.expiresAt as number);
    // The session is still a usable one: the clamp shortens it, it does not
    // collapse it to the instant it was opened.
    expect(opened.session.expiresAt).toBeGreaterThan(opened.session.createdAt);
    expect(opened.session.idleExpiresAt).toBeLessThanOrEqual(opened.session.expiresAt);
  });

  it("holds the same invariant when the clock does not tick at all", async () => {
    // The control: a still clock is the case that passed in production, so a pin
    // that only ever sees this one would report the fleet healthy. It must pass
    // both before and after the fix, and it is here to show the clause above
    // fails on the tick rather than on the arithmetic.
    await bootstrap(0);

    const opened = await openCommandSession();

    expect(opened.session.expiresAt).toBe(opened.binding.expiresAt);
  });

  it("is the rule the broker actually enforces", () => {
    // The invariant above is worth pinning only while the Go side still refuses
    // a session that breaks it. This reads the broker's own source rather than
    // restating it, so the pin cannot outlive the rule it was written for.
    const source = readFileSync(
      fileURLToPath(new URL("../../../services/vault/internal/contract/types.go", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("r.Session.ExpiresAt > *r.Binding.ExpiresAt");
    expect(source).toContain("vault use session outlives its binding");
  });
});

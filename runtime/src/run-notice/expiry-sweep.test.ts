import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DeliverSessionInputParams, SessionInputTargetNotFoundError } from "../agents/session-input/types.js";
import {
  createEndpoint,
  getEndpointById,
  listExpiredUnrevokedEndpoints,
  recordEndpointFire,
  revokeEndpoint,
} from "../infra/webhook-endpoints.js";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { RUN_NOTICE_EXPIRY_SWEEP, sweepExpiredRunNotices, type RunNoticeExpiryDeps } from "./expiry-sweep.js";
import { SESSION_NOTICE_KIND } from "./mint.js";

/**
 * A run-notice URL that expires with no result delivered tells its session
 * once, through the session-input queue, and is then revoked as expired. A
 * used, revoked or live URL, and any other kind, is passed over. Driven over
 * the real registry rows, with the queue and the clock faked.
 */

const SESSION = "agent:arc-coder:acp:1";
const MINTED = 1_764_000_000_000;
const EXPIRES = MINTED + 6 * 60 * 60_000;
const AFTER = EXPIRES + RUN_NOTICE_EXPIRY_SWEEP.graceMs + 1;

function mint(
  over: {
    expiresAt?: number;
    kind?: "session_notice" | "notify";
    sessionKey?: string;
    target?: Record<string, unknown>;
  } = {},
) {
  return createEndpoint({
    kind: over.kind ?? SESSION_NOTICE_KIND,
    target: { sessionKey: over.sessionKey ?? SESSION, ...over.target },
    source: "agent",
    owner: "arc-coder",
    creator: "arc-coder",
    auth: { mode: "path" },
    oneShot: true,
    contentTypes: ["application/json"],
    maxBytes: 4096,
    expiresAt: over.expiresAt ?? EXPIRES,
  });
}

function harness(
  now = AFTER,
  deliver?: (d: DeliverSessionInputParams) => Promise<unknown>,
  extra: Partial<RunNoticeExpiryDeps> = {},
) {
  const delivered: DeliverSessionInputParams[] = [];
  const lines: string[] = [];
  const deps: RunNoticeExpiryDeps = {
    now: () => now,
    listExpired: (before, limit) => listExpiredUnrevokedEndpoints(SESSION_NOTICE_KIND, before, limit),
    deliver: vi.fn(async (d: DeliverSessionInputParams) => {
      delivered.push(d);
      return deliver ? await deliver(d) : { status: "queued" };
    }),
    revoke: (id, reason = "expired") => {
      revokeEndpoint(id, reason, now);
    },
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
    ...extra,
  };
  return { deps, delivered, lines };
}

function textOf(d: DeliverSessionInputParams | undefined): string {
  return d?.input.kind === "system" ? d.input.text : "";
}

describe("telling a session its run-notice URL expired with no result", () => {
  beforeEach(() => setOrchestrationDbPathForTests(":memory:"));
  afterEach(() => setOrchestrationDbPathForTests(null));

  it("tells an expired, unposted URL's session once, and revokes it as expired", async () => {
    const endpoint = mint();
    const h = harness();
    expect(await sweepExpiredRunNotices(h.deps)).toEqual({ told: 1, dropped: 0, failed: 0 });
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]).toMatchObject({
      sessionKey: SESSION,
      idempotencyKey: `run-result-expired:${endpoint.id}`,
      input: { kind: "system", type: "run-result", data: { status: "expired" } },
    });
    expect(getEndpointById(endpoint.id)).toMatchObject({ revokedReason: "expired", revokedAt: AFTER });
    expect(h.lines).toEqual([`evt=run-notice-expired endpoint=${endpoint.id} session=${SESSION}`]);

    // The next pass finds it revoked and tells nobody again.
    expect(await sweepExpiredRunNotices(h.deps)).toEqual({ told: 0, dropped: 0, failed: 0 });
    expect(h.delivered).toHaveLength(1);
  });

  it("never reports a URL whose result was delivered: the delivered post revoked it", async () => {
    const viaSpend = mint();
    revokeEndpoint(viaSpend.id, "one_shot_fired", EXPIRES - 1); // the dispatch's spendEndpoint
    const viaFire = mint();
    recordEndpointFire(viaFire.id, { ok: true }, EXPIRES - 1); // the fire record spends a one-use endpoint too
    expect(getEndpointById(viaFire.id)?.revokedReason).toBe("one_shot_fired");
    const h = harness();
    expect(await sweepExpiredRunNotices(h.deps)).toEqual({ told: 0, dropped: 0, failed: 0 });
    expect(h.delivered).toEqual([]);
  });

  it("passes over a URL revoked otherwise, one not yet past its expiry and grace, and other kinds", async () => {
    revokeEndpoint(mint().id, "explicit", MINTED);
    mint({ expiresAt: AFTER + 60_000 });
    mint({ expiresAt: AFTER - RUN_NOTICE_EXPIRY_SWEEP.graceMs + 1 }); // expired, but still inside the grace
    const notify = mint({ kind: "notify" });
    const h = harness();
    expect(await sweepExpiredRunNotices(h.deps)).toEqual({ told: 0, dropped: 0, failed: 0 });
    expect(h.delivered).toEqual([]);
    expect(getEndpointById(notify.id)?.revokedAt).toBeNull();
  });

  it("tells a URL whose only post was refused, and says a post was refused", async () => {
    const endpoint = mint();
    recordEndpointFire(endpoint.id, { ok: false, error: "status must be one of pass, fail, error, stopped" }, MINTED);
    const h = harness();
    expect(await sweepExpiredRunNotices(h.deps)).toMatchObject({ told: 1 });
    expect(textOf(h.delivered[0])).toContain("it was refused");
  });

  it("revokes a URL whose session no longer exists, without a throw", async () => {
    const endpoint = mint();
    const h = harness(AFTER, async () => {
      throw new SessionInputTargetNotFoundError();
    });
    expect(await sweepExpiredRunNotices(h.deps)).toEqual({ told: 0, dropped: 1, failed: 0 });
    expect(getEndpointById(endpoint.id)?.revokedReason).toBe("expired");
    expect(h.lines).toEqual([
      `evt=run-notice-expired-dropped endpoint=${endpoint.id} session=${SESSION} reason=session_missing`,
    ]);
  });

  it("keeps a URL the queue did not take for the next pass, and throws so the run counts as failed", async () => {
    const endpoint = mint();
    const failing = harness(AFTER, async () => {
      throw new Error("queue unavailable");
    });
    await expect(sweepExpiredRunNotices(failing.deps)).rejects.toThrow(/1 of 1 notices were not delivered/);
    expect(getEndpointById(endpoint.id)?.revokedAt).toBeNull();

    const next = harness();
    expect(await sweepExpiredRunNotices(next.deps)).toMatchObject({ told: 1 });
    // The same key both times, so a delivery the first pass did get through lands once.
    expect(next.delivered[0]?.idempotencyKey).toBe(failing.delivered[0]?.idempotencyKey);
  });

  it("drops a notice no queue has taken for a day after the expiry", async () => {
    const endpoint = mint();
    const h = harness(EXPIRES + RUN_NOTICE_EXPIRY_SWEEP.giveUpMs, async () => {
      throw new Error("queue unavailable");
    });
    expect(await sweepExpiredRunNotices(h.deps)).toEqual({ told: 0, dropped: 1, failed: 0 });
    expect(getEndpointById(endpoint.id)?.revokedReason).toBe("expired");
  });

  it("tells at most maxPerPass in one pass, oldest expiry first, and the rest on the next", async () => {
    const total = RUN_NOTICE_EXPIRY_SWEEP.maxPerPass + 2;
    const ids: string[] = [];
    for (let i = 0; i < total; i += 1) {
      ids.push(mint({ expiresAt: EXPIRES - (total - i) }).id);
    }
    const h = harness();
    expect(await sweepExpiredRunNotices(h.deps)).toMatchObject({ told: RUN_NOTICE_EXPIRY_SWEEP.maxPerPass });
    expect(h.delivered[0]?.idempotencyKey).toBe(`run-result-expired:${ids[0]}`);
    expect(await sweepExpiredRunNotices(h.deps)).toMatchObject({ told: 2 });
  });

  it("never puts the URL's name, its credential, in the notice or a log line", async () => {
    const told = mint();
    const gone = mint({ sessionKey: "agent:gone:main" });
    const h = harness(AFTER, async (d) => {
      if (d.sessionKey === "agent:gone:main") {
        throw new SessionInputTargetNotFoundError();
      }
      return { status: "queued" };
    });
    await sweepExpiredRunNotices(h.deps);
    expect(h.delivered).toHaveLength(2);
    for (const name of [told.name, gone.name]) {
      expect(JSON.stringify(h.delivered)).not.toContain(name);
      expect(h.lines.join("\n")).not.toContain(name);
    }
  });

  it("drops and revokes expired URLs quietly without delivering a turn when the session is halted, trashed, or missing", async () => {
    const halted1 = mint({ sessionKey: "agent:halted:subagent:1" });
    const halted2 = mint({ sessionKey: "agent:halted:subagent:1" });
    const halted3 = mint({ sessionKey: "agent:halted:subagent:1" });
    const trashed = mint({ sessionKey: "agent:trashed:subagent:1" });
    const missing = mint({ sessionKey: "agent:missing:subagent:1" });
    const live = mint({ sessionKey: SESSION });

    const h = harness(AFTER, undefined, {
      checkSessionLive: (sessionKey) => {
        if (sessionKey === "agent:halted:subagent:1") {
          return { live: false, reason: "halted" };
        }
        if (sessionKey === "agent:trashed:subagent:1") {
          return { live: false, reason: "trashed" };
        }
        if (sessionKey === "agent:missing:subagent:1") {
          return { live: false, reason: "session_missing" };
        }
        return { live: true };
      },
    });

    expect(await sweepExpiredRunNotices(h.deps)).toEqual({ told: 1, dropped: 5, failed: 0 });
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]?.sessionKey).toBe(SESSION);

    for (const ep of [halted1, halted2, halted3]) {
      expect(getEndpointById(ep.id)).toMatchObject({ revokedReason: "run_terminated", revokedAt: AFTER });
      expect(h.lines).toContain(
        `evt=run-notice-expired-dropped endpoint=${ep.id} session=agent:halted:subagent:1 reason=halted`,
      );
    }
    expect(getEndpointById(trashed.id)).toMatchObject({ revokedReason: "run_terminated", revokedAt: AFTER });
    expect(h.lines).toContain(
      `evt=run-notice-expired-dropped endpoint=${trashed.id} session=agent:trashed:subagent:1 reason=trashed`,
    );
    expect(getEndpointById(missing.id)).toMatchObject({ revokedReason: "expired", revokedAt: AFTER });
    expect(h.lines).toContain(
      `evt=run-notice-expired-dropped endpoint=${missing.id} session=agent:missing:subagent:1 reason=session_missing`,
    );
    expect(getEndpointById(live.id)).toMatchObject({ revokedReason: "expired", revokedAt: AFTER });
  });

  it("forwards ownerAuthorityWithheld on expired run-notice deliveries", async () => {
    const endpoint = mint({
      target: {
        originRecorded: true,
        origin: "operator",
        ownerAuthorityWithheld: true,
      },
    });
    const h = harness(AFTER, undefined, {
      narrowOrigin: ({ origin }) => (origin ? { origin } : {}),
    });
    expect(await sweepExpiredRunNotices(h.deps)).toEqual({ told: 1, dropped: 0, failed: 0 });
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]).toMatchObject({
      sessionKey: SESSION,
      idempotencyKey: `run-result-expired:${endpoint.id}`,
      input: {
        kind: "system",
        type: "run-result",
        origin: "operator",
        ownerAuthorityWithheld: true,
        data: {
          status: "expired",
          originRecorded: true,
          ownerAuthorityWithheld: true,
        },
      },
    });
  });
});

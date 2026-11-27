/**
 * The kind of person outside a turn came from travels with its origin (A-1127-14, Frank 27 Nov 2026 12:15): a contact
 * in their own direct chat (`direct`), a group or channel member (`group`), a caller (`phone`), or one of those of
 * unknown kind (`contact`, every record written before the kind was kept). Before this, a relay turned all three into
 * plain `contact` (`turnProvenanceStamp` copies the origin and nothing else), so nothing later could tell a contact's
 * direct message from a group member's or a caller's. The kind is the origin itself, so every hand-on that copies an
 * origin copies it.
 *
 * Read by the REAL readers (`agents/turn-origin.ts`, `sessions/session-origin.ts`) over a stated store, as
 * `harness-permissions/inside-rule.test.ts` does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { MessageOrigin } from "../sessions/message-origin.js";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  jobs: new Map<string, string>(),
}));

vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: (sessionKey: string) => store.jobs.get(sessionKey),
  readJobScheduledJobsForSession: () => ({}),
}));

const { readTurnOrigin, resetRunTurnOriginsForTest } = await import("./turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("./pi-embedded-runner/run/session-last-turn.js");
const { patchedFlowMakerOrigin } = await import("../flowdown/builds/maker-origin.js");
const {
  heldOutsideOrigin,
  isContactOrigin,
  moreOutsideOrigin,
  narrowStatedOrigin,
  originToRecord,
  resolveEntryOrigin,
  turnProvenanceStamp,
} = await import("../sessions/message-origin.js");
const { harnessTargetRefusal } = await import("./harness-permissions/index.js");

const cfg = { agents: { list: [{ id: "main" }, { id: "arc-manager" }] } } as unknown as PlayerOneConfig;
const MC = "agent:main:main";
const LEAD = "agent:arc-manager:subagent:a2a-lead";
const WORKER = "agent:arc-manager:subagent:a2a-worker";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const DM = "agent:main:telegram:direct:555";
const GROUP = "agent:main:telegram:group:-1001";
const CHANNEL = "agent:main:discord:channel:42";

beforeEach(() => {
  store.rows.set(MC, { sessionId: "s-mc", ownerAuthority: true, messageOrigin: "operator" });
  store.rows.set(LEAD, { sessionId: "s-lead", spawnedBy: MC, messageOrigin: "operator" });
  store.rows.set(WORKER, { sessionId: "s-worker", spawnedBy: LEAD, messageOrigin: "operator" });
  store.rows.set(HARNESS, { sessionId: "s-h", spawnedBy: LEAD, messageOrigin: "operator" });
});

afterEach(() => {
  store.rows.clear();
  store.jobs.clear();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

/** A stranger's message entering a channel chat, as the run describes it. */
function channelMessage(sessionKey: string, extra: Record<string, unknown> = {}) {
  return readTurnOrigin({
    sessionKey,
    inputProvenance: { kind: "external_user" } as InputProvenance,
    messageChannel: "telegram",
    messageProvider: "telegram",
    senderIsOwner: false,
    ownerAuthoritySource: "none",
    ...extra,
  } as Parameters<typeof readTurnOrigin>[0]);
}

/** A teammate message from a turn of `origin`, stamped as the send stamps it, read in `sessionKey`. */
function relayed(sessionKey: string, from: string, origin: MessageOrigin | undefined) {
  return readTurnOrigin({
    sessionKey,
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: from,
      sourceTool: "teammate",
      ...turnProvenanceStamp(origin ? { origin, passedOn: false } : undefined),
    } as InputProvenance,
  } as Parameters<typeof readTurnOrigin>[0]);
}

describe("where a message enters, its origin says what kind of person sent it", () => {
  it("a contact's own direct chat is `direct`, a group or channel chat is `group`", () => {
    expect(channelMessage(DM).origin).toBe("direct");
    expect(channelMessage(GROUP).origin).toBe("group");
    expect(channelMessage(CHANNEL).origin).toBe("group");
  });

  it("a phone call is `phone`, whatever chat it lands in", () => {
    expect(resolveEntryOrigin({ telephonyTurn: true, externalChannel: true, chatType: "direct" })).toBe("phone");
    expect(channelMessage(DM, { telephonyTurn: true }).origin).toBe("phone");
  });

  it("a channel chat whose key does not say its kind is a contact of unknown kind, never `direct`", () => {
    expect(resolveEntryOrigin({ externalChannel: true })).toBe("contact");
    expect(resolveEntryOrigin({ externalChannel: true, chatType: "unknown" })).toBe("contact");
  });

  it("the operator, another instance and an API client keep their origins", () => {
    expect(
      resolveEntryOrigin({
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        externalChannel: true,
        chatType: "direct",
      }),
    ).toBe("operator");
    expect(resolveEntryOrigin({ provenanceKind: "remote_peer" })).toBe("remote");
    expect(resolveEntryOrigin({ httpApi: true })).toBe("api");
  });
});

describe("the kind survives every hand-on", () => {
  for (const kind of ["direct", "group", "phone"] as const) {
    it(`a ${kind} turn relayed through two teammate hops arrives as ${kind}`, () => {
      const lead = relayed(LEAD, DM, kind);
      expect(lead.origin).toBe(kind);
      const worker = relayed(WORKER, LEAD, lead.origin);
      expect(worker.origin).toBe(kind);
      expect(worker.passedOn).toBe(true);
    });

    it(`a session or job a ${kind} turn starts records ${kind}, and its later turns read it`, () => {
      expect(originToRecord({ origin: kind, passedOn: false })).toBe(kind);
      store.rows.set(WORKER, { sessionId: "s-worker", spawnedBy: LEAD, messageOrigin: kind });
      expect(relayed(WORKER, LEAD, "operator").origin).toBe(kind);
    });
  }

  it("a turn a job of some kind runs for reads the job's kind", () => {
    store.jobs.set(WORKER, "group");
    expect(relayed(WORKER, LEAD, "operator").origin).toBe("group");
  });

  it("merging two origins keeps the one further out: a direct contact never hides a group, a caller or an unknown kind", () => {
    for (const other of ["group", "phone", "contact"] as const) {
      expect(moreOutsideOrigin("direct", other)).toBe(other);
      expect(moreOutsideOrigin(other, "direct")).toBe(other);
      expect(narrowStatedOrigin({ origin: "direct", passedOn: true }, { origin: other, passedOn: true }).origin).toBe(
        other,
      );
    }
  });
});

describe("a direct contact merged with work that is not theirs (A-1127-14 review F1)", () => {
  it("is a contact of unknown kind beside a hook, a job, an API client or another instance: outside, never direct", () => {
    for (const other of ["hook", "cron", "api", "remote"] as const) {
      expect(moreOutsideOrigin("direct", other)).toBe("contact");
      expect(moreOutsideOrigin(other, "direct")).toBe("contact");
      expect(narrowStatedOrigin({ origin: "direct", passedOn: true }, { origin: other, passedOn: true }).origin).toBe(
        "contact",
      );
      expect(narrowStatedOrigin({ origin: other, passedOn: true }, { origin: "direct", passedOn: true }).origin).toBe(
        "contact",
      );
    }
  });

  it("stays direct only beside the operator's work or another direct turn", () => {
    expect(moreOutsideOrigin("direct", "operator")).toBe("direct");
    expect(moreOutsideOrigin("operator", "direct")).toBe("direct");
    expect(moreOutsideOrigin("direct", "direct")).toBe("direct");
    expect(moreOutsideOrigin("direct", undefined)).toBeUndefined();
  });

  it("a session a direct turn started stays direct only for its contact's or the operator's messages", () => {
    store.rows.set(WORKER, { sessionId: "s-worker", spawnedBy: LEAD, messageOrigin: "direct" });
    expect(relayed(WORKER, LEAD, "direct").origin).toBe("direct");
    expect(relayed(WORKER, LEAD, "operator").origin).toBe("direct");
    expect(relayed(WORKER, LEAD, "group").origin).toBe("group");
    expect(relayed(WORKER, LEAD, "phone").origin).toBe("phone");
    expect(relayed(WORKER, LEAD, "hook").origin).toBe("contact");
    // A message from another session with no stamp at all.
    expect(relayed(WORKER, LEAD, undefined).origin).toBe("contact");
  });

  it("outside work held keeps its kind, and a direct contact's only beside theirs or the operator's", () => {
    for (const held of ["group", "phone", "contact", "remote", "hook"] as const) {
      expect(heldOutsideOrigin(held, "direct")).toBe(held);
      expect(heldOutsideOrigin(held, undefined)).toBe(held);
    }
    expect(heldOutsideOrigin("direct", "direct")).toBe("direct");
    expect(heldOutsideOrigin("direct", "operator")).toBe("direct");
    expect(heldOutsideOrigin("direct", "group")).toBe("group");
    expect(heldOutsideOrigin("direct", "api")).toBe("contact");
    expect(heldOutsideOrigin("direct", null)).toBe("contact");
    expect(heldOutsideOrigin("direct", undefined)).toBe("contact");
  });

  it("a flow a direct contact's turn made, patched by a group's turn, is the group's", () => {
    expect(patchedFlowMakerOrigin("direct", "group")).toBe("group");
    expect(patchedFlowMakerOrigin("direct", "operator")).toBe("direct");
    expect(patchedFlowMakerOrigin("direct", null)).toBe("contact");
    expect(patchedFlowMakerOrigin("group", "direct")).toBe("group");
  });

  it("a job a webhook made in a contact's direct chat runs as a contact of unknown kind", () => {
    store.rows.set(WORKER, { sessionId: "s-worker", spawnedBy: LEAD, messageOrigin: "direct" });
    store.jobs.set(WORKER, "hook");
    const turn = relayed(WORKER, LEAD, "operator");
    expect(turn.origin).toBe("contact");
  });
});

describe("merging another instance with a person outside (A-1127-14 review F3)", () => {
  it("keeps the person's kind, in either order, never `remote`", () => {
    for (const kind of ["group", "phone", "contact"] as const) {
      expect(moreOutsideOrigin("remote", kind)).toBe(kind);
      expect(moreOutsideOrigin(kind, "remote")).toBe(kind);
      expect(narrowStatedOrigin({ origin: "remote", passedOn: false }, { origin: kind, passedOn: false }).origin).toBe(
        kind,
      );
    }
  });

  it("gives one answer whichever side comes first", () => {
    const all = ["operator", "hook", "cron", "api", "direct", "remote", "group", "contact", "phone"] as const;
    for (const a of all) {
      for (const b of all) {
        const ab = moreOutsideOrigin(a, b);
        const ba = moreOutsideOrigin(b, a);
        // hook, cron and api rank alike and keep the first; every other pair is the same either way.
        if (!(["hook", "cron", "api"].includes(a) && ["hook", "cron", "api"].includes(b))) {
          expect([a, b, ab]).toEqual([a, b, ba]);
        }
      }
    }
  });
});

describe("records written before the kind was kept", () => {
  it("read as a contact of unknown kind, which is never a direct contact", () => {
    store.rows.set(WORKER, { sessionId: "s-worker", spawnedBy: LEAD, messageOrigin: "contact" });
    const turn = relayed(WORKER, LEAD, "operator");
    expect(turn.origin).toBe("contact");
    expect(turn.origin).not.toBe("direct");
    expect(isContactOrigin(turn.origin)).toBe(true);
    // An old stamp relayed on stays unknown too.
    expect(relayed(LEAD, DM, "contact").origin).toBe("contact");
  });
});

describe("a sandboxed agent", () => {
  it("is refused when it tries to relay to a coding harness, whatever its turn's origin", async () => {
    for (const origin of ["operator", "direct"] as const) {
      const refusal = await harnessTargetRefusal({
        cfg,
        targetSessionKey: HARNESS,
        sender: { sessionKey: WORKER, sandboxed: true, origin: { origin, passedOn: true } },
      });
      expect(refusal).toBe(
        "A sandboxed session cannot message a coding harness: a harness runs on the host, outside the sandbox. Nothing was sent.",
      );
    }
  });
});

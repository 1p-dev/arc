import { describe, expect, it, vi } from "vitest";
import { installDiscordRegistryHooks } from "../auto-reply/test-helpers/command-auth-registry-fixture.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  cronFailureTextFor,
  effectiveCronJobOrigin,
  isCronCreatorChannelOwner,
  isSameNormalizedCronTarget,
  scheduledRunOrigin,
} from "./creator-owner.js";
import { cronJobOrigin, cronJobsToStamp } from "./origin-migration.js";
import { createCronServiceState } from "./service/state.js";
import { executeJobCore } from "./service/timer.js";
import type { CronJob } from "./types.js";

// A job's channel creator is the owner exactly when a live message from them
// would be: the same owner list, read by the same check
// (`auto-reply/command-auth.ts`, `resolveCommandAuthorization`). A run asks it
// with the channel plugins loaded; a boot migration, which runs before they
// load, leaves the job for the run.

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionCreatorOrigin: () => undefined,
}));

installDiscordRegistryHooks();

const OWNER = "456";
const cfg = { channels: { discord: { name: "Discord" } }, commands: { ownerAllowFrom: [OWNER] } } as PlayerOneConfig;

const channelJob = (fields: { sessionKey?: string; sessionTarget?: string; senderId: string; provider?: string }) =>
  ({
    id: "job",
    name: "A channel sender's job",
    agentId: "main",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...(fields.sessionKey ? { sessionKey: fields.sessionKey } : {}),
    createdBy: { provider: fields.provider ?? "discord", senderId: fields.senderId },
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: fields.sessionTarget ?? "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "remind me" },
    state: {},
  }) as unknown as CronJob;

describe("a job's channel creator against the channel's owner list", () => {
  it("is the owner when the owner list names the sender, bare or with the channel's prefix", () => {
    expect(isCronCreatorChannelOwner(cfg, { provider: "discord", senderId: OWNER })).toBe(true);
    const prefixed = { channels: { discord: { name: "Discord" } }, commands: { ownerAllowFrom: [`discord:${OWNER}`] } };
    expect(isCronCreatorChannelOwner(prefixed as PlayerOneConfig, { provider: "discord", senderId: OWNER })).toBe(true);
  });

  // Item 21 (T-inside-rule): owner authority comes only from commands.ownerAllowFrom. With none set, a sender the
  // channel's allowFrom names may run commands but is not the owner, for a live message and so for a job they made.
  it("is not the owner when no owner list is set, though the channel's allowFrom names the sender, as a live message is not", () => {
    const allowFromOnly = { channels: { discord: { allowFrom: [OWNER] } } } as PlayerOneConfig;
    expect(isCronCreatorChannelOwner(allowFromOnly, { provider: "discord", senderId: OWNER })).toBe(false);
  });

  it("is not for a sender the list does not name, nor when neither the owner list nor the channel's allowFrom names one", () => {
    expect(isCronCreatorChannelOwner(cfg, { provider: "discord", senderId: "123" })).toBe(false);
    expect(
      isCronCreatorChannelOwner({ channels: { discord: { name: "Discord" } } } as PlayerOneConfig, {
        provider: "discord",
        senderId: OWNER,
      }),
    ).toBe(false);
  });
});

describe("the origin an unstamped job's run acts as, and what a boot migration stamps", () => {
  it("is the operator's for the owner's direct chat and a contact's for anyone else, which the migration leaves to the run", () => {
    const ownerDm = channelJob({ sessionKey: `agent:main:discord:direct:${OWNER}`, senderId: OWNER });
    const otherDm = channelJob({ sessionKey: "agent:main:discord:direct:123", senderId: "123" });

    expect(scheduledRunOrigin(ownerDm, cfg)).toBe("operator");
    expect(scheduledRunOrigin(otherDm, cfg)).toBe("contact");
    expect(cronJobsToStamp([ownerDm, otherDm], () => undefined)).toEqual([]);
  });

  it("is a contact's for the owner's job from a group named only by its callback target, at the run and at the migration", () => {
    const fromGroup = channelJob({ sessionTarget: "session:agent:main:discord:group:-100123", senderId: OWNER });

    expect(scheduledRunOrigin(fromGroup, cfg)).toBe("contact");
    expect(cronJobsToStamp([fromGroup], () => undefined)).toEqual([{ job: fromGroup, origin: "contact" }]);
  });

  it("is a contact's for an email creator, though the owner check says the sender is the owner", () => {
    const fromEmail = channelJob({ provider: "email", senderId: "owner@example.com" });

    expect(cronJobOrigin(fromEmail, { sourceOrigin: () => undefined, isChannelOwner: () => true })).toEqual({
      decided: true,
      origin: "contact",
    });
    expect(cronJobsToStamp([fromEmail], () => undefined)).toEqual([{ job: fromEmail, origin: "contact" }]);
  });

  it("leaves a job from a channel a plugin adds to the run, which asks the owner check", () => {
    const fromMatrix = channelJob({ provider: "matrix", senderId: "@owner:example.org" });

    expect(cronJobOrigin(fromMatrix, { sourceOrigin: () => "operator" })).toEqual({ decided: false });
    expect(cronJobsToStamp([fromMatrix], () => "operator")).toEqual([]);
  });

  it("resolves unstamped channel-created sessionInput timers at fire time via cfg in cron/service/timer.ts (B2/S3)", async () => {
    const ownerTimer = {
      ...channelJob({ sessionKey: `agent:main:discord:direct:${OWNER}`, senderId: OWNER }),
      id: "timer-owner",
      payload: { kind: "sessionInput" as const, systemMessage: "check", uiMessage: "check", maxRuns: 1 },
    } as CronJob;
    const contactTimer = {
      ...channelJob({ sessionKey: "agent:main:discord:direct:123", senderId: "123" }),
      id: "timer-contact",
      payload: { kind: "sessionInput" as const, systemMessage: "check", uiMessage: "check", maxRuns: 1 },
    } as CronJob;

    expect(effectiveCronJobOrigin(ownerTimer, cfg)).toBe("operator");
    expect(effectiveCronJobOrigin(contactTimer, cfg)).toBe("contact");

    const deliveredOrigins: Array<{ idempotencyKey: string; origin?: string }> = [];
    const state = createCronServiceState({
      storePath: "/tmp/unused-cron-store.json",
      cronEnabled: true,
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      loadConfig: () => cfg,
      enqueueSystemEvent: () => {},
      requestSentryNow: () => {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
      deliverSessionInput: async (params) => {
        deliveredOrigins.push({ idempotencyKey: params.idempotencyKey, origin: params.origin });
        return "accepted";
      },
    });

    await executeJobCore(state, ownerTimer);
    await executeJobCore(state, contactTimer);

    expect(deliveredOrigins).toEqual([
      { idempotencyKey: "timer:timer-owner:1", origin: "operator" },
      { idempotencyKey: "timer:timer-contact:1", origin: "contact" },
    ]);
  });
});

describe("a failed job's words for the chat they go to", () => {
  const said = (to: string | undefined, config = cfg) =>
    cronFailureTextFor(config, { channel: "discord", ...(to ? { to } : {}) }, "why it failed");

  it.each([OWNER, `user:${OWNER}`, `discord:${OWNER}`, `discord:user:${OWNER}`])(
    "are the reason in the owner's own chat: %s",
    (to) => {
      expect(said(to)).toBe("why it failed");
    },
  );

  it.each(["123", "user:123", `channel:${OWNER}`, `group:${OWNER}`, undefined])(
    "are one fixed sentence anywhere else: %s",
    (to) => {
      expect(said(to)).toBe(CONTACT_FAILURE_TEXT);
    },
  );

  it("are the fixed sentence when no owner list is set", () => {
    expect(said(OWNER, { channels: { discord: { allowFrom: [OWNER] } } } as PlayerOneConfig)).toBe(
      CONTACT_FAILURE_TEXT,
    );
  });
});

describe("cron target equivalence", () => {
  it("treats distinct Telegram topics of one group as different targets", () => {
    expect(
      isSameNormalizedCronTarget(
        { channel: "telegram", to: "-100123:topic:1" },
        { channel: "telegram", to: "-100123:topic:2" },
      ),
    ).toBe(false);
    expect(
      isSameNormalizedCronTarget(
        { channel: "telegram", to: "-100123", threadId: 1 },
        { channel: "telegram", to: "-100123", threadId: 2 },
      ),
    ).toBe(false);
    expect(
      isSameNormalizedCronTarget(
        { channel: "telegram", to: "telegram:-100123:topic:1" },
        { channel: "telegram", to: "-100123", threadId: "1" },
      ),
    ).toBe(true);
  });
});

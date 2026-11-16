import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CronChatPost, CronChatPostOutcome } from "./chat-delivery.js";
import type { CronOwnerNotice } from "./owner-notice.js";
import { CronService } from "./service.js";
import type { CronEvent } from "./service/state.js";
import { timeoutErrorMessage } from "./service/timeout-policy.js";
import type { CronJobCreate } from "./types.js";

/**
 * A task that posts into its chat (`delivery.mode: "chat"`), through the real
 * scheduler: every run, however it ends, is posted to the chat the task
 * recorded and to no other, and the run says what became of the post.
 */

type CronServiceParams = ConstructorParameters<typeof CronService>[0];

const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/** The chat the task was made in, as its delivery recorded it. */
const ITS_CHAT = "agent:main:aa:chat-it-was-made-in";
/** The chat the agent happens to be talking in now: never a destination (#532). */
const ANOTHER_CHAT = "agent:main:aa:the-last-chat-spoken-in";

function jobSpec(overrides: Partial<CronJobCreate> = {}): CronJobCreate {
  return {
    name: "Morning triage",
    enabled: true,
    schedule: { kind: "every", everyMs: 24 * 60 * 60_000 },
    sessionTarget: "isolated",
    sessionKey: ANOTHER_CHAT,
    wakeMode: "next-sentry",
    payload: { kind: "agentTurn", message: "triage the inbox", timeoutSeconds: 600 },
    delivery: { mode: "chat", sessionKey: ITS_CHAT },
    ...overrides,
  } as CronJobCreate;
}

async function withCron(
  params: {
    runIsolatedAgentJob: NonNullable<CronServiceParams["runIsolatedAgentJob"]>;
    chatAnswers?: () => CronChatPostOutcome;
  },
  body: (ctx: {
    cron: CronService;
    posts: Array<{ sessionKey: string; post: CronChatPost }>;
    notices: CronOwnerNotice[];
    finished: CronEvent[];
  }) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-cron-chat-delivery-"));
  const posts: Array<{ sessionKey: string; post: CronChatPost }> = [];
  const notices: CronOwnerNotice[] = [];
  const finished: CronEvent[] = [];
  const cron = new CronService({
    storePath: path.join(dir, "cron", "jobs.json"),
    cronEnabled: true,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: params.runIsolatedAgentJob,
    postCronResultToChat: (call) => {
      posts.push(call);
      return params.chatAnswers ? params.chatAnswers() : { status: "posted" };
    },
    notifyCronJobOwner: async ({ notice }) => {
      notices.push(notice);
      return "accepted";
    },
    onEvent: (evt) => {
      if (evt.action === "finished") {
        finished.push(evt);
      }
    },
  });
  await cron.start();
  try {
    await body({ cron, posts, notices, finished });
  } finally {
    cron.stop();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

describe("CronService chat delivery", () => {
  it("posts a run's whole answer into the chat the task recorded, and never another (#532)", async () => {
    const answer = `Three things need you today.\n\n${"Detail. ".repeat(500)}`;
    await withCron(
      {
        runIsolatedAgentJob: vi.fn(async () => ({
          status: "ok" as const,
          summary: "Three things",
          outputText: answer,
        })),
      },
      async ({ cron, posts, finished }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");

        expect(posts).toHaveLength(1);
        expect(posts[0].sessionKey).toBe(ITS_CHAT);
        expect(posts[0].post.text).toBe(answer.trim());
        expect(posts[0].post.marker).toMatchObject({ jobId: job.id, jobName: "Morning triage", status: "ok" });
        expect(cron.getJob(job.id)?.state.lastDeliveryStatus).toBe("delivered");
        expect(finished[0]).toMatchObject({ status: "ok", deliveryStatus: "delivered" });
      },
    );
  });

  it("posts one short failure line for a failed run, and for a run stopped at its ceiling", async () => {
    let run = 0;
    await withCron(
      {
        runIsolatedAgentJob: vi.fn(async () => {
          run += 1;
          return run === 1
            ? { status: "error" as const, error: "provider returned 500" }
            : { status: "error" as const, error: timeoutErrorMessage(), errorKind: "timeout" as const };
        }),
      },
      async ({ cron, posts }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");
        await cron.run(job.id, "force");

        expect(posts.map((entry) => entry.post.text)).toEqual([
          '"Morning triage" did not finish: provider returned 500.',
          '"Morning triage" did not finish: it ran out of time at its 600s limit.',
        ]);
        expect(posts.map((entry) => [entry.sessionKey, entry.post.marker.status])).toEqual([
          [ITS_CHAT, "error"],
          [ITS_CHAT, "error"],
        ]);
      },
    );
  });

  it("keeps the answer in the run history, with why, when the chat is in the Trash", async () => {
    await withCron(
      {
        runIsolatedAgentJob: vi.fn(async () => ({
          status: "ok" as const,
          summary: "All clear",
          outputText: "All clear",
        })),
        chatAnswers: () => ({ status: "not-posted", reason: "not posted: the chat it posts into is in the Trash" }),
      },
      async ({ cron, notices, finished }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");

        const state = cron.getJob(job.id)?.state;
        expect(state?.lastRunStatus).toBe("ok");
        expect(state?.lastDeliveryStatus).toBe("not-delivered");
        expect(state?.lastDeliveryError).toBe("not posted: the chat it posts into is in the Trash");
        // The run log row carries the answer and the reason.
        expect(finished[0]).toMatchObject({
          summary: "All clear",
          deliveryStatus: "not-delivered",
          deliveryError: "not posted: the chat it posts into is in the Trash",
        });
        // Deliberate, not a failure: the owner would be told in the chat that went.
        expect(notices).toHaveLength(0);
      },
    );
  });

  it("posts nothing for a task that keeps its answers in its run history", async () => {
    // Existing jobs stored with delivery "none" stay exactly as they were.
    await withCron(
      { runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const, summary: "x", outputText: "x" })) },
      async ({ cron, posts }) => {
        const job = await cron.add(jobSpec({ delivery: { mode: "none" } }));
        await cron.run(job.id, "force");

        expect(posts).toHaveLength(0);
        expect(cron.getJob(job.id)?.state.lastDeliveryStatus).toBe("not-requested");
      },
    );
  });
});

/**
 * `sessions.patch` records the scheduled jobs a helper chat's starting turn
 * descends from, with the maker the runtime stamped on each as it fired
 * (`sessions/turn-scheduled-jobs.ts`). A stamp lets a coding harness take the
 * chat's work, so only the runtime's own connection may state one: any other
 * caller naming the operator as a job's maker is refused before the store is
 * touched.
 */

import { describe, expect, it, vi } from "vitest";
import { SCHEDULED_JOB_MAKERS_NOT_STATED } from "../../sessions/turn-scheduled-jobs.js";
import { sessionsHandlers } from "./sessions.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return { ...actual, loadConfig: () => ({ agents: { list: [{ id: "main", default: true }] } }) };
});

const HELPER = "agent:main:subagent:helper-1";
const FORGED = {
  key: HELPER,
  scheduledJobs: ["timer-45s"],
  scheduledJobMakers: { "timer-45s": { writtenBy: "operator", timer: true } },
};

async function patchAs(client: unknown) {
  const respond = vi.fn();
  await sessionsHandlers["sessions.patch"]({
    req: { id: "maker-stamps" } as never,
    params: FORGED,
    respond: respond as unknown as RespondFn,
    context: {} as GatewayRequestContext,
    client: client as never,
    isWebchatConnect: () => false,
  });
  return respond;
}

describe("sessions.patch and a scheduled job's maker stamp", () => {
  it.each([
    ["no connection", null],
    ["an operator connection that is not the runtime's", { connect: { scopes: ["operator.admin"] } }],
    ["a backend connection without the runtime's grants", { connect: { scopes: ["operator.admin"] }, internal: {} }],
  ])("refuses one stated by %s", async (_name, client) => {
    const respond = await patchAs(client);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: SCHEDULED_JOB_MAKERS_NOT_STATED }),
    );
  });
});

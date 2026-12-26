import "./isolated-agent.mocks.js";
import { beforeEach, describe, expect, it } from "vitest";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import {
  createCliDeps,
  expectDirectTelegramDelivery,
  mockAgentPayloads,
  runTelegramAnnounceTurn,
} from "./isolated-agent.delivery.test-helpers.js";
import { withTempCronHome, writeSessionStore } from "./isolated-agent.test-harness.js";
import { setupIsolatedAgentTurnMocks } from "./isolated-agent.test-setup.js";

const REASON = "HTTP 500: upstream failed";

describe("a job's run that ends in an error reply", () => {
  beforeEach(() => {
    setupIsolatedAgentTurnMocks();
  });

  it.each([
    ["the owner the reason", "cron-owned", ["telegram:123"], REASON],
    ["anyone else one fixed sentence", "cron-owned", ["telegram:999"], CONTACT_FAILURE_TEXT],
    ["one fixed sentence when no owner list is set", "cron-owned", undefined, CONTACT_FAILURE_TEXT],
    ["anyone else one fixed sentence, started by a webhook", "shared", ["telegram:999"], CONTACT_FAILURE_TEXT],
  ] as const)("sends %s, and records the reason", async (_name, deliveryContract, ownerAllowFrom, text) => {
    await withTempCronHome(async (home) => {
      const storePath = await writeSessionStore(home, { lastProvider: "webchat", lastTo: "" });
      const deps = createCliDeps();
      mockAgentPayloads([{ text: REASON, isError: true }]);

      const result = await runTelegramAnnounceTurn({
        home,
        storePath,
        deps,
        delivery: { mode: "announce", channel: "telegram", to: "123" },
        deliveryContract,
        ...(ownerAllowFrom ? { ownerAllowFrom: [...ownerAllowFrom] } : {}),
      });

      expect(result).toMatchObject({ status: "error", error: REASON });
      expectDirectTelegramDelivery(deps, { chatId: "123", text });
    });
  });
});

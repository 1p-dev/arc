import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportCliBackendRefusal, setCliBackendRefusalListener } from "../agents/model-fallback-cli-pools.js";
import { cliBackendRefusalNotice, installCliBackendRefusalNotices } from "./cli-backend-refusal-notice.js";

const DAY = 24 * 60 * 60 * 1000;

describe("the Inbox notice for a refused command-line model", () => {
  let now = 1_800_000_000_000;
  let told: Record<string, number> = {};
  const notify = vi.fn<(message: string) => Promise<void>>(async () => undefined);

  const install = () =>
    installCliBackendRefusalNotices({
      now: () => now,
      readTold: async () => told,
      writeTold: async (next) => {
        told = next;
      },
      notify,
    });
  const refuse = (model: string) =>
    reportCliBackendRefusal({ provider: "claude-cli", model, outside: false, agentId: "reporter" });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    now = 1_800_000_000_000;
    told = {};
    notify.mockReset();
    notify.mockResolvedValue(undefined);
    install();
  });
  afterEach(() => setCliBackendRefusalListener());

  it("names the model, the agent, who would have paid and where to change it", () => {
    const text = cliBackendRefusalNotice({ backend: "claude-cli", model: "opus", agentId: "reporter" });
    expect(text).toContain("Agent reporter was asked to run claude-cli/opus");
    expect(text).toContain("Claude Code's own sign-in would have paid");
    expect(text).toContain("Pick a model on one of the pool's accounts where this one is set");
    expect(cliBackendRefusalNotice({ backend: "codex-cli" })).toContain("a codex-cli model");
  });

  it("comes once a day for each model, also when several are refused at once and after a restart", async () => {
    refuse("opus");
    refuse("opus");
    refuse("sonnet");
    await settled();
    expect(notify).toHaveBeenCalledTimes(2);

    install();
    now += DAY - 1;
    refuse("opus");
    await settled();
    expect(notify).toHaveBeenCalledTimes(2);

    now += 1;
    refuse("opus");
    await settled();
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it("comes with the next refusal when it could not be sent", async () => {
    notify.mockRejectedValueOnce(new Error("no inbox"));
    refuse("opus");
    await settled();
    refuse("opus");
    await settled();
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

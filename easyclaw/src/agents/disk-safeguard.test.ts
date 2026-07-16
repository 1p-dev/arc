import { afterEach, describe, expect, it } from "vitest";
import {
  resetResourceMonitorForTests,
  setDiskSafeguardStatusForTests,
} from "../infra/resource-monitor.js";
import {
  buildDiskSafeguardBlockedRunResult,
  checkDiskSafeguardAdmission,
} from "./disk-safeguard.js";

afterEach(() => resetResourceMonitorForTests());

function setActive(): void {
  setDiskSafeguardStatusForTests({
    active: true,
    episodeId: "disk-episode-1",
    enteredAtMs: 1_000,
    updatedAtMs: 1_000,
    recoverySamples: 0,
    triggerMounts: [],
  });
}

describe("disk safeguard admission", () => {
  it("allows every agent while the latch is inactive", () => {
    expect(checkDiskSafeguardAdmission({ agentId: "worker" }).allowed).toBe(true);
  });

  it("keeps the configured default agent open and blocks another agent", () => {
    setActive();
    const config = {
      agents: { list: [{ id: "owner", default: true }, { id: "worker" }] },
    } as never;

    expect(checkDiskSafeguardAdmission({ config, agentId: "owner" }).allowed).toBe(true);
    const blocked = checkDiskSafeguardAdmission({ config, agentId: "worker" });
    expect(blocked).toMatchObject({
      allowed: false,
      defaultAgentId: "owner",
      sessionAgentId: "worker",
    });
  });

  it("resolves agent ownership from the session key", () => {
    setActive();
    expect(
      checkDiskSafeguardAdmission({ sessionKey: "agent:worker:webchat:session-1" }),
    ).toMatchObject({ allowed: false, sessionAgentId: "worker" });
  });

  it("blocks default-agent background work while keeping its operator turn open", () => {
    setActive();
    const config = {
      agents: { list: [{ id: "owner", default: true }] },
    } as never;

    expect(
      checkDiskSafeguardAdmission({
        config,
        agentId: "owner",
        sessionKey: "agent:owner:webchat:operator",
        trigger: "user",
      }).allowed,
    ).toBe(true);
    expect(
      checkDiskSafeguardAdmission({
        config,
        agentId: "owner",
        sessionKey: "agent:owner:cron:job-1:run:run-1",
        trigger: "cron",
      }).allowed,
    ).toBe(false);
    expect(
      checkDiskSafeguardAdmission({
        config,
        agentId: "owner",
        sessionKey: "agent:owner:main",
        trigger: "heartbeat",
      }).allowed,
    ).toBe(false);
    expect(
      checkDiskSafeguardAdmission({
        config,
        agentId: "owner",
        sessionKey: "agent:owner:aa:team-chat",
        background: true,
      }).allowed,
    ).toBe(false);
  });

  it("builds a silent aborted result with no assistant payload", () => {
    const result = buildDiskSafeguardBlockedRunResult({
      sessionId: "session-1",
      provider: "provider",
      model: "model",
      startedAtMs: Date.now(),
    });
    expect(result.payloads).toBeUndefined();
    expect(result.meta).toMatchObject({
      aborted: true,
      abortReason: "disk_safeguard",
      stopReason: "aborted",
      agentMeta: { sessionId: "session-1", provider: "provider", model: "model" },
    });
  });
});

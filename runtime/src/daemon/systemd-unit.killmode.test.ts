import { describe, expect, it } from "vitest";
import { GATEWAY_SYSTEMD_KILL_MODE, GATEWAY_SYSTEMD_KILL_MODE_DROP_IN_NAME, buildSystemdUnit } from "./systemd-unit.js";

/**
 * A bare-metal gateway unit uses KillMode=mixed so systemd sends SIGTERM only
 * to the main process (letting supervised hosted apps outlive STOP_DRAIN_MS)
 * and still SIGKILLs every remaining cgroup child once MainPID exits or
 * TimeoutStopSec expires.
 *
 * Host-side drop-in migration tests for build-on-host.sh live in the private
 * deploy companion repository.
 */

describe("the gateway unit's KillMode", () => {
  it("renders KillMode=mixed in freshly generated units", () => {
    const unit = buildSystemdUnit({
      description: "Player One Gateway",
      programArguments: ["/usr/bin/node", "/opt/player-one/dist/index.js", "gateway", "--port", "18789"],
      environment: {},
    });
    expect(unit).toContain(`KillMode=${GATEWAY_SYSTEMD_KILL_MODE}`);
    expect(unit).not.toContain("KillMode=control-group");
    expect(GATEWAY_SYSTEMD_KILL_MODE_DROP_IN_NAME).toBe("60-killmode-mixed.conf");
  });
});

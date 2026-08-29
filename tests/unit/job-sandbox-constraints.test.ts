/**
 * The job sandbox: which OS user a task worker's commands run as, and what the
 * worker is told about its own cage.
 *
 * `buildExecWrapper` is a uid decision -- it produces the literal `sudo -u`,
 * `systemd-run` and `chroot --userspec` prefixes the coordinator puts in front
 * of a worker's shell commands -- so every strategy branch and every default is
 * pinned, including the two fallback identities (`agent-sandbox`,
 * `/srv/agent-jail`) that apply when the job config names neither.
 *
 * `buildSandboxConstraints` is prompt text, which the migration treats as a
 * frozen contract, so one full-output case is asserted byte for byte and the
 * rest assert section by section.
 */
import { describe, expect, it } from "vitest";
import type { SandboxConfig, WorkspaceRef } from "../../easyclaw/src/orchestration/types.js";
import {
  buildExecWrapper,
  buildGatewayAgentSandboxConfig,
  buildSandboxConstraints,
  buildSandboxStatusLine,
} from "../../easyclaw/src/orchestration/sandbox-constraints.js";

function sandbox(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
  return { enabled: true, ...overrides } as SandboxConfig;
}

const localWorkspace: WorkspaceRef = { provider: "local", uri: "/srv/work" };
const remoteWorkspace: WorkspaceRef = { provider: "gdrive", uri: "gdrive://team" };

describe("buildExecWrapper: which uid the commands run as", () => {
  it("wraps nothing when the sandbox is disabled, whatever the strategy says", () => {
    expect(buildExecWrapper(sandbox({ enabled: false, strategy: "sudo", runAsUser: "root" }))).toBe(
      "",
    );
  });

  it("defaults to the gateway strategy, which adds no wrapper", () => {
    expect(buildExecWrapper(sandbox())).toBe("");
    expect(buildExecWrapper(sandbox({ strategy: "gateway" }))).toBe("");
  });

  it("runs as the named user under sudo", () => {
    expect(buildExecWrapper(sandbox({ strategy: "sudo", runAsUser: "agent-42" }))).toBe(
      "sudo -u agent-42 --",
    );
  });

  it("falls back to the agent-sandbox user when sudo names none", () => {
    expect(buildExecWrapper(sandbox({ strategy: "sudo" }))).toBe("sudo -u agent-sandbox --");
  });

  it("builds the hardened systemd scope with no optional properties", () => {
    expect(buildExecWrapper(sandbox({ strategy: "systemd-run" }))).toBe(
      "systemd-run --user --scope --quiet -p ProtectHome=yes -p ProtectSystem=strict" +
        " -p PrivateTmp=yes -p NoNewPrivileges=yes --",
    );
  });

  it("adds ReadWritePaths for the allowed paths of a systemd scope", () => {
    expect(
      buildExecWrapper(
        sandbox({ strategy: "systemd-run", allowedPaths: ["/srv/work", "/srv/data"] }),
      ),
    ).toContain("-p ReadWritePaths=/srv/work /srv/data --");
  });

  it("does not add ReadWritePaths for an empty allowed-path list", () => {
    expect(buildExecWrapper(sandbox({ strategy: "systemd-run", allowedPaths: [] }))).not.toContain(
      "ReadWritePaths",
    );
  });

  it("adds PrivateNetwork when the systemd scope denies network", () => {
    const wrapper = buildExecWrapper(sandbox({ strategy: "systemd-run", denyNetwork: true }));

    expect(wrapper).toContain("-p PrivateNetwork=yes");
    expect(wrapper.endsWith(" --")).toBe(true);
  });

  it("does not add PrivateNetwork when network is allowed", () => {
    expect(buildExecWrapper(sandbox({ strategy: "systemd-run" }))).not.toContain("PrivateNetwork");
  });

  it("drops privileges inside a chroot jail in one call", () => {
    expect(
      buildExecWrapper(sandbox({ strategy: "chroot", chrootPath: "/jails/a", runAsUser: "agent-42" })),
    ).toBe("chroot --userspec=agent-42 /jails/a");
  });

  it("enters the chroot jail as the calling user when none is named", () => {
    expect(buildExecWrapper(sandbox({ strategy: "chroot", chrootPath: "/jails/a" }))).toBe(
      "chroot /jails/a",
    );
  });

  it("falls back to the default jail path", () => {
    expect(buildExecWrapper(sandbox({ strategy: "chroot" }))).toBe("chroot /srv/agent-jail");
    expect(buildExecWrapper(sandbox({ strategy: "chroot", runAsUser: "agent-42" }))).toBe(
      "chroot --userspec=agent-42 /srv/agent-jail",
    );
  });

  it("adds no wrapper for an unrecognised strategy rather than guessing one", () => {
    expect(buildExecWrapper(sandbox({ strategy: "kubernetes" as never }))).toBe("");
  });
});

describe("buildSandboxConstraints: what the worker is told", () => {
  it("says nothing when the sandbox is disabled", () => {
    expect(buildSandboxConstraints(sandbox({ enabled: false }), [localWorkspace])).toBe("");
  });

  it("renders the whole gateway-strategy block byte for byte", () => {
    expect(buildSandboxConstraints(sandbox(), [localWorkspace])).toBe(
      [
        "## Sandbox Constraints",
        "",
        "This task runs in a **sandboxed environment**. The following restrictions apply:",
        "",
        "### Filesystem access",
        "",
        "You may ONLY read and write files within these directories:",
        "- `/srv/work`",
        "",
        "Do NOT attempt to access files outside these paths. Any path traversal (../) is forbidden.",
        "",
        "### Execution context",
        "",
        "The gateway sandbox is active. Tool execution is isolated by the gateway's built-in sandbox mechanism.",
        "",
        "IMPORTANT: Respect all sandbox constraints. Do not try to escalate privileges, escape the sandbox, or circumvent any of these restrictions.",
      ].join("\n"),
    );
  });

  it("prefers the configured allowed paths over the job's workspaces", () => {
    const text = buildSandboxConstraints(sandbox({ allowedPaths: ["/srv/only"] }), [localWorkspace]);

    expect(text).toContain("- `/srv/only`");
    expect(text).not.toContain("- `/srv/work`");
  });

  it("derives the allowed paths from local workspaces only", () => {
    const text = buildSandboxConstraints(sandbox(), [localWorkspace, remoteWorkspace]);

    expect(text).toContain("- `/srv/work`");
    expect(text).not.toContain("gdrive://team");
  });

  it("omits the filesystem section when there is nothing to allow", () => {
    const text = buildSandboxConstraints(sandbox(), [remoteWorkspace]);

    expect(text).not.toContain("### Filesystem access");
    expect(text).toContain("### Execution context");
  });

  it("lists denied commands when the job names any", () => {
    const text = buildSandboxConstraints(sandbox({ deniedCommands: ["rm", "curl"] }), []);

    expect(text).toContain("### Denied commands");
    expect(text).toContain("- `rm`");
    expect(text).toContain("- `curl`");
  });

  it("omits the denied-commands section for an empty list", () => {
    expect(buildSandboxConstraints(sandbox({ deniedCommands: [] }), [])).not.toContain(
      "### Denied commands",
    );
  });

  it("states that network access is disabled when it is denied", () => {
    expect(buildSandboxConstraints(sandbox({ denyNetwork: true }), [])).toContain(
      "Network access is **disabled**.",
    );
  });

  it("says nothing about the network when it is allowed", () => {
    expect(buildSandboxConstraints(sandbox(), [])).not.toContain("### Network access");
  });

  it("names the sudo user in the execution context", () => {
    expect(
      buildSandboxConstraints(sandbox({ strategy: "sudo", runAsUser: "agent-42" }), []),
    ).toContain("All commands run as OS user `agent-42` via `sudo -u`.");
  });

  it("names the default sudo user when the job names none", () => {
    expect(buildSandboxConstraints(sandbox({ strategy: "sudo" }), [])).toContain(
      "All commands run as OS user `agent-sandbox` via `sudo -u`.",
    );
  });

  it("describes the systemd scope, including the paths and network it was given", () => {
    const text = buildSandboxConstraints(
      sandbox({ strategy: "systemd-run", allowedPaths: ["/srv/a", "/srv/b"], denyNetwork: true }),
      [],
    );

    expect(text).toContain("- `ProtectHome=yes` (no access to home directories)");
    expect(text).toContain("- `ReadWritePaths=/srv/a /srv/b`");
    expect(text).toContain("- `PrivateNetwork=yes` (no network)");
  });

  it("describes the chroot jail and its user", () => {
    const text = buildSandboxConstraints(
      sandbox({ strategy: "chroot", chrootPath: "/jails/a", runAsUser: "agent-42" }),
      [],
    );

    expect(text).toContain("All commands run inside a chroot jail at `/jails/a`.");
    expect(text).toContain("Commands execute as user `agent-42`.");
  });

  it("describes the default jail and stays silent about the user when there is none", () => {
    const text = buildSandboxConstraints(sandbox({ strategy: "chroot" }), []);

    expect(text).toContain("All commands run inside a chroot jail at `/srv/agent-jail`.");
    expect(text).not.toContain("Commands execute as user");
  });

  it("always closes with the escalation warning", () => {
    for (const strategy of ["gateway", "sudo", "systemd-run", "chroot"] as const) {
      expect(buildSandboxConstraints(sandbox({ strategy }), [])).toContain(
        "IMPORTANT: Respect all sandbox constraints.",
      );
    }
  });
});

describe("buildGatewayAgentSandboxConfig", () => {
  it("produces nothing when the sandbox is disabled", () => {
    expect(buildGatewayAgentSandboxConfig(sandbox({ enabled: false }), [localWorkspace])).toBeUndefined();
  });

  it("produces nothing for a strategy the gateway does not enforce", () => {
    for (const strategy of ["sudo", "systemd-run", "chroot"] as const) {
      expect(buildGatewayAgentSandboxConfig(sandbox({ strategy }), [localWorkspace])).toBeUndefined();
    }
  });

  it("defaults to session-scoped read-write isolation", () => {
    expect(buildGatewayAgentSandboxConfig(sandbox(), [])).toEqual({
      sandbox: { mode: "all", scope: "session", workspaceAccess: "rw" },
    });
  });

  it("lets the job's gateway overrides win over the defaults", () => {
    expect(
      buildGatewayAgentSandboxConfig(sandbox({ gatewayOverrides: { scope: "agent" } }), []),
    ).toEqual({
      sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" },
    });
  });

  it("binds the local workspaces read-write when no paths are configured", () => {
    expect(
      buildGatewayAgentSandboxConfig(sandbox(), [localWorkspace, remoteWorkspace]),
    ).toEqual({
      sandbox: {
        mode: "all",
        scope: "session",
        workspaceAccess: "rw",
        docker: { binds: ["/srv/work:/srv/work:rw"] },
      },
    });
  });

  it("skips a local workspace whose uri is blank", () => {
    expect(
      buildGatewayAgentSandboxConfig(sandbox(), [{ provider: "local", uri: "   " }]),
    ).toEqual({ sandbox: { mode: "all", scope: "session", workspaceAccess: "rw" } });
  });

  it("prefers the configured allowed paths as binds", () => {
    const config = buildGatewayAgentSandboxConfig(
      sandbox({ allowedPaths: ["/srv/only"] }),
      [localWorkspace],
    );

    expect((config?.sandbox as { docker?: { binds?: string[] } }).docker?.binds).toEqual([
      "/srv/only:/srv/only:rw",
    ]);
  });

  it("cuts the container off the network when the job denies it", () => {
    const config = buildGatewayAgentSandboxConfig(sandbox({ denyNetwork: true }), [localWorkspace]);

    expect((config?.sandbox as { docker?: { network?: string } }).docker?.network).toBe("none");
  });

  it("does not name a network when the job allows it", () => {
    const config = buildGatewayAgentSandboxConfig(sandbox(), [localWorkspace]);

    expect((config?.sandbox as { docker?: Record<string, unknown> }).docker).toEqual({
      binds: ["/srv/work:/srv/work:rw"],
    });
  });
});

describe("buildSandboxStatusLine", () => {
  it("says nothing when the sandbox is disabled", () => {
    expect(buildSandboxStatusLine(sandbox({ enabled: false }))).toBe("");
  });

  it("names the default strategy", () => {
    expect(buildSandboxStatusLine(sandbox())).toBe("[sandbox: gateway]");
  });

  it("names the user, the network and the path count in order", () => {
    expect(
      buildSandboxStatusLine(
        sandbox({
          strategy: "sudo",
          runAsUser: "agent-42",
          denyNetwork: true,
          allowedPaths: ["/srv/a", "/srv/b"],
        }),
      ),
    ).toBe("[sandbox: sudo | user: agent-42 | network: denied | paths: 2 allowed]");
  });

  it("omits the path count for an empty allowed-path list", () => {
    expect(buildSandboxStatusLine(sandbox({ allowedPaths: [] }))).toBe("[sandbox: gateway]");
  });
});

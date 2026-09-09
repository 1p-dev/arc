import { describe, expect, it } from "vitest";
import {
  DEFAULT_SANDBOX_BACKEND,
  describeUnusableSandboxBackend,
  isSandboxEnabled,
  resolveSandboxBackendId,
} from "./backend-policy.js";

describe("sandbox backend resolution", () => {
  it("resolves to ssh when nothing names a backend (#715)", () => {
    // The incident's exact config: mode set, backend absent. It used to
    // resolve to "docker" on a pod with no Docker.
    expect(resolveSandboxBackendId({ mode: "all" })).toBe("ssh");
    expect(DEFAULT_SANDBOX_BACKEND).toBe("ssh");
  });

  it("honours an explicitly named backend and trims it", () => {
    expect(resolveSandboxBackendId({ mode: "all", backend: "docker" })).toBe("docker");
    expect(resolveSandboxBackendId({ mode: "all", backend: "  docker  " })).toBe("docker");
    expect(resolveSandboxBackendId({ mode: "all", backend: "   " })).toBe("ssh");
  });

  it("treats an absent or off mode as no sandbox at all", () => {
    expect(isSandboxEnabled(undefined)).toBe(false);
    expect(isSandboxEnabled({ mode: "off" })).toBe(false);
    expect(isSandboxEnabled({ mode: "all" })).toBe(true);
  });
});

describe("sandbox backend refusal", () => {
  it("says nothing about a sandbox that is switched off", () => {
    // Including one that would be unusable if it were on: an off sandbox
    // cannot break a turn, so refusing it would only obstruct.
    expect(describeUnusableSandboxBackend({ sandbox: { mode: "off" }, configPath: "sandbox" })).toBeNull();
    expect(describeUnusableSandboxBackend({ sandbox: undefined, configPath: "sandbox" })).toBeNull();
  });

  it("refuses an implicit sandbox with no ssh target, naming both the cause and the fix", () => {
    // THE incident shape: `{mode: "all"}` and nothing else.
    const message = describeUnusableSandboxBackend({
      sandbox: { mode: "all" },
      configPath: "agents.list.0.sandbox",
    });
    expect(message).toBeTruthy();
    // It says the backend was not chosen, which is the thing the operator
    // could not see before.
    expect(message).toContain("has no sandbox backend");
    expect(message).toContain('resolves to "ssh"');
    // And it names the exact key to set, at the exact path.
    expect(message).toContain("agents.list.0.sandbox.ssh.target");
    expect(message).toContain('agents.list.0.sandbox.mode="off"');
  });

  it("refuses an explicitly named ssh backend with no target, and says it was named", () => {
    const message = describeUnusableSandboxBackend({
      sandbox: { mode: "all", backend: "ssh" },
      configPath: "sandbox",
    });
    expect(message).toContain('names sandbox backend "ssh"');
    expect(message).toContain("requires an explicit ssh.target");
  });

  it("accepts ssh once a target is set", () => {
    expect(
      describeUnusableSandboxBackend({
        sandbox: { mode: "all", ssh: { target: "agent@example.com" } },
        configPath: "sandbox",
      }),
    ).toBeNull();
  });

  it("accepts an explicitly named docker backend", () => {
    // Docker availability is a HOST fact this rule deliberately does not
    // probe. An operator who names docker has made the choice visible, and if
    // the host lacks it the run now fails as `invalid_config` -- one truthful
    // error, no provider blamed (#715 fix 1).
    expect(describeUnusableSandboxBackend({ sandbox: { mode: "all", backend: "docker" }, configPath: "sandbox" })).toBe(
      null,
    );
  });

  it("refuses a backend the caller says is not registered", () => {
    const message = describeUnusableSandboxBackend({
      sandbox: { mode: "all", backend: "podman" },
      configPath: "sandbox",
      isBackendRegistered: (id) => id === "docker" || id === "ssh",
    });
    expect(message).toContain('names sandbox backend "podman"');
    expect(message).toContain("not a backend this instance can run");
  });

  it("skips the registration check when the caller cannot answer it", () => {
    // Config validation runs at boot, before the plugins that register
    // backends have loaded, so it must not refuse a backend it simply cannot
    // see yet.
    expect(
      describeUnusableSandboxBackend({
        sandbox: { mode: "all", backend: "podman" },
        configPath: "sandbox",
      }),
    ).toBeNull();
  });
});

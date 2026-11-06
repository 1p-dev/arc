/** @vitest-environment jsdom */

// A compact Sidekick window reports itself as its own surface and carries the
// host environment with it (private-repo/1p/plans/sidekick/PLAN.md section 6). The
// runtime renders that as one static line under the standing surface fragment,
// so it must arrive with the attach and must not churn: a re-render that
// rebuilds an equal env object cannot re-attach the surface.

import { useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn((_method: string, _params?: Record<string, unknown>) => Promise.resolve({})),
  status: "connected" as string,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request }),
  useGatewayStatus: () => ({ status: state.status }),
}));

const { useSurfacePresence } = await import("@/hooks/useSurfacePresence");

type Params = Record<string, unknown>;

function presenceCalls(): Params[] {
  return state.request.mock.calls
    .filter((call) => call[0] === "surface.presence")
    .map((call) => (call[1] ?? {}) as Params);
}

// The hook's registry is module-level and survives unmounts, so every case
// needs a session key nothing else in the file has used.
let seq = 0;
const nextKey = () => `agent:main:aa:compact-${(seq += 1)}`;

function Window(props: { sessionKey: string; env: Record<string, string> | null }) {
  useSurfacePresence(props.sessionKey, "sidekick-desktop", props.env);
  return null;
}

beforeEach(() => {
  state.request.mockClear();
  state.status = "connected";
});

afterEach(() => {
  cleanup();
});

describe("a compact window's surface presence", () => {
  const env = {
    app: "Sidekick desktop",
    appVersion: "1.2.0",
    os: "Windows",
    osVersion: "11",
    device: "host.example.com",
  };

  it("attaches as sidekick-desktop and carries the environment", () => {
    const sessionKey = nextKey();
    render(<Window sessionKey={sessionKey} env={env} />);
    expect(presenceCalls()).toEqual([
      {
        sessionKey,
        surface: "sidekick-desktop",
        instanceId: expect.any(String),
        event: "attach",
        env,
      },
    ]);
  });

  it("sends no env key at all when the window reported none", () => {
    const sessionKey = nextKey();
    render(<Window sessionKey={sessionKey} env={null} />);
    const [attach] = presenceCalls();
    expect(attach).toBeDefined();
    expect("env" in attach!).toBe(false);
  });

  it("does not re-attach when a re-render rebuilds an equal env object", () => {
    // The env is parsed out of the URL, so it is a fresh object on every
    // render. Re-attaching on identity would write a transition entry per
    // render for an entry-worthy surface.
    const sessionKey = nextKey();
    function Host() {
      const [, bump] = useState(0);
      return (
        <>
          <Window sessionKey={sessionKey} env={{ ...env }} />
          <button type="button" onClick={() => bump((n) => n + 1)}>
            bump
          </button>
        </>
      );
    }
    const { getByText } = render(<Host />);
    expect(presenceCalls()).toHaveLength(1);
    act(() => {
      getByText("bump").click();
      getByText("bump").click();
    });
    expect(presenceCalls()).toHaveLength(1);
  });

  it("stays quiet while the gateway is not connected", () => {
    state.status = "connecting";
    render(<Window sessionKey={nextKey()} env={env} />);
    expect(presenceCalls()).toEqual([]);
  });
});

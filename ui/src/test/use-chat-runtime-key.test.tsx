/** @vitest-environment jsdom */

import { useEffect } from "react";
import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useChatRuntimeKey } from "@/hooks/useChatRuntimeKey";

type Props = Parameters<typeof useChatRuntimeKey>[0];
type Api = ReturnType<typeof useChatRuntimeKey>;

const STARTED = "agent:main:aa:started-1111";
const OTHER = "agent:main:aa:other-2222";

/** Mounts the hook and logs the runtimeKey of every COMMITTED render. The
 *  blink bug class is an intermediate commit holding the stale frozen key
 *  after the route already names the destination, so assertions run against
 *  the committed sequence, not just the final value. */
function renderKeyProbe(initial: Props) {
  const commits: string[] = [];
  let api: Api;
  function Probe(props: Props) {
    api = useChatRuntimeKey(props);
    const { runtimeKey } = api;
    useEffect(() => {
      commits.push(runtimeKey);
    });
    return null;
  }
  const view = render(<Probe {...initial} />);
  return {
    commits,
    api: () => api,
    rerender: (props: Props) => view.rerender(<Probe {...props} />),
  };
}

const newChat: Props = {
  sessionKeyFromPath: null,
  renderSessionKey: undefined,
  baseRuntimeKey: "main:0",
  chatNonce: 0,
};

function startChat(probe: ReturnType<typeof renderKeyProbe>) {
  act(() => probe.api().markChatStarted(STARTED));
  // The chat-start URL flip: path now names the started session.
  probe.rerender({ ...newChat, sessionKeyFromPath: STARTED, renderSessionKey: STARTED });
}

describe("useChatRuntimeKey", () => {
  it("passes through renderSessionKey, then baseRuntimeKey, when unfrozen", () => {
    const probe = renderKeyProbe(newChat);
    expect(probe.api().runtimeKey).toBe("main:0");
    probe.rerender({ ...newChat, sessionKeyFromPath: OTHER, renderSessionKey: OTHER });
    expect(probe.api().runtimeKey).toBe(OTHER);
  });

  it("holds the pre-navigate key through the chat-start URL flip", () => {
    const probe = renderKeyProbe(newChat);
    startChat(probe);
    expect(probe.api().runtimeKey).toBe("main:0");
    expect(probe.api().startedSessionKey).toBe(STARTED);
    // No committed render may have left the frozen key during the flip.
    expect(new Set(probe.commits)).toEqual(new Set(["main:0"]));
  });

  it("releases in the SAME commit when the route names a different session", () => {
    const probe = renderKeyProbe(newChat);
    startChat(probe);
    const before = probe.commits.length;
    probe.rerender({ ...newChat, sessionKeyFromPath: OTHER, renderSessionKey: OTHER });
    expect(probe.api().runtimeKey).toBe(OTHER);
    expect(probe.api().startedSessionKey).toBeNull();
    // Exactly one committed render, already on the destination. Two commits
    // (frozen key first, destination second) is the effect-late release that
    // produced the start-then-switch blink on 2026-08-14.
    expect(probe.commits.slice(before)).toEqual([OTHER]);
  });

  it("releases in the SAME commit when chatNonce bumps (New chat / reset)", () => {
    const probe = renderKeyProbe(newChat);
    startChat(probe);
    const before = probe.commits.length;
    probe.rerender({
      sessionKeyFromPath: null,
      renderSessionKey: undefined,
      baseRuntimeKey: "main:1",
      chatNonce: 1,
    });
    expect(probe.api().runtimeKey).toBe("main:1");
    expect(probe.api().startedSessionKey).toBeNull();
    expect(probe.commits.slice(before)).toEqual(["main:1"]);
  });

  it("clearFreeze drops back to the derived key", () => {
    const probe = renderKeyProbe(newChat);
    startChat(probe);
    act(() => probe.api().clearFreeze());
    expect(probe.api().runtimeKey).toBe(STARTED);
    expect(probe.api().startedSessionKey).toBeNull();
  });
});

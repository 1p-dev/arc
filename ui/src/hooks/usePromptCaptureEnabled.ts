import { useCallback, useEffect, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/**
 * Is prompt capture switched on for this instance?
 *
 * `diagnostics.promptCapture` is off by default (operator, 2026-09-14). While
 * it is off the runtime writes no captures, `observe.*` and
 * `prompt-config.system-prompt` refuse, and this hook is what keeps the
 * Observe page out of the navigation AND out of the route table rather than
 * leaving a page that loads and then says "nothing here".
 *
 * Unknown reads as OFF: a debug surface appearing for a moment on every page
 * load while a request is in flight is worse than one that appears a beat late
 * for the operator who deliberately turned it on.
 *
 * ONE request per change, cached at module scope, because the gates are read
 * by the sidebar, the admin overview, the admin search index and the route
 * table on the same render.
 *
 * The value DOES change under a live page: the Prompt capture toggle on
 * Admin > Installation > Runtime writes it (`PromptCaptureToggle.tsx`), and
 * the runtime answers that write with a `config.changed` broadcast to every
 * connected client, the one that sent it included. So the module cache carries
 * a subscriber list: the first caller to mount installs one gateway listener,
 * a broadcast re-reads once and every caller is told, and the Observe entry
 * appears or disappears without a reload. `publishPromptCaptureEnabled` is the
 * same push from the writer itself, so the surfaces follow the toggle even if
 * the broadcast never arrives.
 */
type CaptureGateway = ReturnType<typeof useGateway>;

type Listener = (enabled: boolean) => void;

let cached: Promise<boolean> | null = null;
const listeners = new Set<Listener>();
let unsubscribeConfigChanged: (() => void) | null = null;

export function clearPromptCaptureCache(): void {
  cached = null;
}

function read(gw: CaptureGateway): Promise<boolean> {
  // One boolean from the gateway, not the whole config file: `config.get`
  // carries the parsed config and its raw text (129 KB on a busy install) and
  // this hook ran it on every app load and every config.changed broadcast.
  cached ??= gw
    .request("observe.enabled", {})
    .then((res) => {
      const payload = res.payload as { enabled?: boolean } | undefined;
      return res.ok && payload?.enabled === true;
    })
    .catch(() => false);
  return cached;
}

function announce(enabled: boolean): void {
  for (const listener of [...listeners]) listener(enabled);
}

/**
 * The switch just moved, and we know where to. Called by the toggle after its
 * own successful `config.patch` so the nav, the route table and the admin
 * overview follow the operator's click immediately, whatever the broadcast
 * does.
 */
export function publishPromptCaptureEnabled(enabled: boolean): void {
  cached = Promise.resolve(enabled);
  announce(enabled);
}

/** One gateway subscription for every caller, dropped with the last of them. */
function subscribe(gw: CaptureGateway, listener: Listener): () => void {
  listeners.add(listener);
  unsubscribeConfigChanged ??= gw.on("config.changed", () => {
    cached = null;
    void read(gw).then(announce);
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeConfigChanged?.();
      unsubscribeConfigChanged = null;
    }
  };
}

export function usePromptCaptureEnabled(): {
  enabled: boolean;
  loading: boolean;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (): Promise<boolean> => read(gw), [gw]);

  useEffect(() => {
    let live = true;
    if (status !== "connected") {
      setLoading(true);
      return () => {
        live = false;
      };
    }
    const drop = subscribe(gw, (value) => {
      if (live) setEnabled(value);
    });
    void load().then((value) => {
      if (!live) return;
      setEnabled(value);
      setLoading(false);
    });
    return () => {
      live = false;
      drop();
    };
  }, [gw, load, status]);

  return { enabled, loading };
}

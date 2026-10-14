import { useEffect, useRef } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/** Surfaces the runtime's `surface.presence` RPC accepts from the UI. The two
 *  Sidekick ids come from the compact presentation (ui/src/lib/presentation.ts):
 *  a native companion window and the extension's side panel. */
export type PresenceSurface = "webchat" | "site-assist" | "forge" | "sidekick-desktop" | "sidekick-browser";

/** Host identifiers a surface may report with itself, rendered by the runtime
 *  as one static line under the standing surface fragment. Identifiers only. */
export type PresenceEnv = Record<string, string>;

const REFRESH_INTERVAL_MS = 60_000;
// Hold a detach briefly so a transient unmount/remount (the provider's render
// gate flickering, a parent re-render that re-keys the subtree) doesn't fire
// detach-then-attach in a tight loop. An immediate re-mount cancels the pending
// detach, collapsing the churn to nothing; only a real close detaches. Without
// this the panel spammed the session with hundreds of attach/detach RPCs.
const DETACH_DEBOUNCE_MS = 1_000;

// Module-level registry so a viewer's identity survives a remount. We refcount
// mounts per (sessionKey, surface) under ONE instanceId: the standing
// [Active surfaces: ...] line only cares whether a surface is present, not how
// many tabs hold it, so coalescing to a single id is correct and immune to the
// remount loop. A real open => one attach; a real close => one debounced detach.
type Reg = {
  instanceId: string;
  refs: number;
  detachTimer: ReturnType<typeof setTimeout> | null;
};
const registry = new Map<string, Reg>();

/**
 * Report this viewer on a session while mounted, so the agent's standing
 * `[Active surfaces: ...]` prompt line stays true (the runtime unions these
 * dynamic viewers with the session's birth channel -- see
 * runtime/src/sessions/surface-presence.ts).
 *
 * Contract with the runtime: attach when the first viewer of this
 * (session, surface) mounts, refresh on a slow timer while open, detach a beat
 * after the last one unmounts. A missed detach (crashed tab) expires
 * server-side five minutes after the last refresh. All calls are
 * fire-and-forget: presence must never break the chat.
 */
export function useSurfacePresence(
  sessionKey: string | undefined,
  surface: PresenceSurface | null,
  env?: PresenceEnv | null,
  /**
   * Which tab the person is looking at, for a browser the extension pairs.
   * Unlike `env` this CHANGES while the surface is attached, so a change sends
   * a refresh of its own rather than waiting out the slow heartbeat: a person
   * who switches tab and asks about it should be answered about the tab they
   * are on. `null` says there is nothing to say and clears what was reported.
   */
  frontTab?: { host: string; title: string } | null,
): void {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  // The env is static for the life of a window, and it arrives as a fresh
  // object on every render (parsed from the URL). Serialising it gives the
  // effect a value dependency instead of an identity one, so a re-render never
  // re-attaches the surface.
  const envJson = env ? JSON.stringify(env) : "";
  // Serialised for the same reason the env is: a fresh object every render
  // would re-run the effect and re-attach the surface.
  const frontTabJson = frontTab === undefined ? "" : JSON.stringify(frontTab);

  useEffect(() => {
    if (!sessionKey || !surface || !connected) return;
    const key = `${sessionKey}|${surface}`;
    const envPayload = envJson ? (JSON.parse(envJson) as PresenceEnv) : undefined;
    const tabPayload = frontTabJson
      ? (JSON.parse(frontTabJson) as { host: string; title: string } | null)
      : undefined;
    const send = (instanceId: string, event: "attach" | "refresh" | "detach") => {
      gateway
        .request("surface.presence", {
          sessionKey,
          surface,
          instanceId,
          event,
          ...(envPayload ? { env: envPayload } : {}),
          // Absent and null mean different things to the runtime: absent
          // leaves what was reported standing, null clears it.
          ...(tabPayload === undefined ? {} : { frontTab: tabPayload }),
        })
        .catch(() => {
          /* disconnected or older runtime without the method -- self-heals on refresh */
        });
    };

    let reg = registry.get(key);
    const fresh = !reg;
    if (!reg) {
      reg = { instanceId: crypto.randomUUID(), refs: 0, detachTimer: null };
      registry.set(key, reg);
    }
    // Cancel a pending detach from a just-unmounted instance -- this re-mount
    // reuses the same identity, so the runtime never sees the blip.
    if (reg.detachTimer) {
      clearTimeout(reg.detachTimer);
      reg.detachTimer = null;
    }
    reg.refs += 1;
    const instanceId = reg.instanceId;
    // Only the first real open announces; a remount just reuses the registration
    // (the cancelled detach above means the runtime still has us attached).
    if (fresh) send(instanceId, "attach");
    const timer = window.setInterval(() => send(instanceId, "refresh"), REFRESH_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
      const r = registry.get(key);
      if (!r) return;
      r.refs -= 1;
      if (r.refs <= 0 && !r.detachTimer) {
        r.detachTimer = setTimeout(() => {
          registry.delete(key);
          send(instanceId, "detach");
        }, DETACH_DEBOUNCE_MS);
      }
    };
  }, [gateway, sessionKey, surface, connected, envJson]);

  /**
   * A tab change, reported at once.
   *
   * It is a separate effect deliberately. Putting `frontTabJson` in the
   * dependencies above would tear the attachment down and build it up again
   * every time the person switched tab -- and because the registry reuses the
   * instance id, the rebuild sends nothing, so the change would go out only
   * on the next slow heartbeat, up to a minute later. This sends a refresh
   * against the registration that already exists, and skips the first run,
   * whose value the attach above has already carried.
   */
  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionKey || !surface || !connected || frontTabJson === "") return;
    const key = `${sessionKey}|${surface}`;
    const reg = registry.get(key);
    if (!reg) return;
    if (reported.current === null) {
      reported.current = frontTabJson;
      return;
    }
    if (reported.current === frontTabJson) return;
    reported.current = frontTabJson;
    gateway
      .request("surface.presence", {
        sessionKey,
        surface,
        instanceId: reg.instanceId,
        event: "refresh",
        frontTab: JSON.parse(frontTabJson) as { host: string; title: string } | null,
      })
      .catch(() => {
        /* presence must never break the chat */
      });
  }, [gateway, sessionKey, surface, connected, frontTabJson]);
}

import { useCallback, useEffect, useState } from "react";
import { ArrowUpCircle, X } from "lucide-react";
import { useFeatures, useGateway } from "@/gateway/hooks";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { readDismissedUpgradeVersion, writeDismissedUpgradeVersion } from "./upgrade-notice-dismissal";

/**
 * A quiet one-line card on the new-chat landing, directly above the "How can
 * <agent> help today?" greeting, while the control plane says a newer version
 * is ready for this instance (private-repo/1p/plans/platform-sign-in/, "Platform link"). It
 * was a band across the top of every page until the operator ruled it belongs
 * here (2026-10-23); nothing else in the shell says an update exists.
 *
 * Self-subscribing, gated on the runtime advertising `platform.upgrade.status`,
 * and nothing otherwise, so mounting it costs nothing on a self-hosted install
 * or an older runtime.
 *
 * The control plane is asynchronous. "Upgrade now" asks it to queue the
 * upgrade; the pod is replaced later, the socket drops, and this page
 * reconnects through its ordinary path. Nothing here reloads the page: after
 * the roll the reconnect toast offers the newer UI, as it always has.
 *
 * Closing it hides it for that exact target version in this browser
 * (upgrade-notice-dismissal.ts); a newer version shows it again.
 */

const PLATFORM_UPGRADE_STATUS_METHOD = "platform.upgrade.status";
const PLATFORM_UPGRADE_START_METHOD = "platform.upgrade.start";
const PLATFORM_UPGRADE_CHANGED_EVENT = "platform.upgrade.changed";

export type PlatformUpgradeStatus = {
  upgradeAvailable: boolean;
  current: { gateway: string; ui: string };
  target: { name: string; gateway: string; ui: string } | null;
  deadline: string | null;
  state: string | null;
  operationId: string | null;
};

/**
 * The `status` inside an RPC reply or an event payload, checked rather than
 * trusted: a payload of the wrong shape reads as "nothing known", never as an
 * upgrade, and only the fields the notice draws are read. Module-private so the
 * file exports the component alone (fast refresh); the test drives it through
 * the change event.
 */
function readPlatformUpgradeStatus(value: unknown): PlatformUpgradeStatus | null {
  if (!value || typeof value !== "object") return null;
  const status = (value as { status?: unknown }).status;
  if (!status || typeof status !== "object") return null;
  const record = status as Record<string, unknown>;
  const target = record.target && typeof record.target === "object" ? (record.target as Record<string, unknown>) : null;
  const text = (field: unknown): string | null => (typeof field === "string" ? field : null);
  return {
    upgradeAvailable: record.upgradeAvailable === true,
    current: { gateway: "", ui: "" },
    target: target && typeof target.name === "string"
      ? { name: target.name, gateway: text(target.gateway) ?? "", ui: text(target.ui) ?? "" }
      : null,
    deadline: text(record.deadline),
    state: text(record.state),
    operationId: text(record.operationId),
  };
}

function formatDeadline(deadline: string): string | null {
  const at = new Date(deadline);
  return Number.isNaN(at.getTime()) ? null : at.toLocaleString();
}

function refusalMessage(reply: { error?: { message?: string }; payload?: unknown }): string {
  const fromFrame = reply.error?.message;
  if (typeof fromFrame === "string" && fromFrame.trim()) return fromFrame;
  const body = reply.payload && typeof reply.payload === "object" ? (reply.payload as { message?: unknown }) : null;
  if (body && typeof body.message === "string" && body.message.trim()) return body.message;
  return "The upgrade could not be started.";
}

export function PlatformUpgradeNotice() {
  const gw = useGateway();
  const features = useFeatures();
  const supported = features?.methods.includes(PLATFORM_UPGRADE_STATUS_METHOD) ?? false;
  const [status, setStatus] = useState<PlatformUpgradeStatus | null>(null);
  const [queued, setQueued] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(readDismissedUpgradeVersion);

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    const load = async () => {
      try {
        const reply = await gw.request(PLATFORM_UPGRADE_STATUS_METHOD);
        // A refused or failed read is "unknown", not an error to show: the
        // notice has nothing to say until the runtime answers.
        if (cancelled || !reply.ok) return;
        setStatus(readPlatformUpgradeStatus(reply.payload));
      } catch {
        /* unknown */
      }
    };
    void load();
    const unsubscribeEvent = gw.on(PLATFORM_UPGRADE_CHANGED_EVENT, (payload) => {
      if (!cancelled) setStatus(readPlatformUpgradeStatus(payload));
    });
    // After the roll this page reconnects to the new pod. Its first answer is
    // the one that clears the notice, so it is asked for rather than waited for.
    const unsubscribeStatus = gw.onStatus((state) => {
      if (state === "connected" && !cancelled) {
        setQueued(false);
        void load();
      }
    });
    return () => {
      cancelled = true;
      unsubscribeEvent();
      unsubscribeStatus();
    };
  }, [gw, supported]);

  const startUpgrade = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      const reply = await gw.request(PLATFORM_UPGRADE_START_METHOD);
      if (reply.ok) {
        setQueued(true);
      } else {
        setError(refusalMessage(reply));
      }
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : "The upgrade could not be started.");
    } finally {
      setStarting(false);
    }
  }, [gw]);

  if (!supported || !status || !status.upgradeAvailable || !status.target) return null;
  if (status.target.name === dismissedVersion) return null;

  const version = status.target.name;
  const inProgress = status.state === "upgrading" || (queued && status.state !== "failed");
  const deadline = status.deadline ? formatDeadline(status.deadline) : null;
  const dismiss = () => {
    writeDismissedUpgradeVersion(version);
    setDismissedVersion(version);
  };

  return (
    // Centred on the buttons' line rather than the notice's top alignment, which is for multi-line notices.
    <Notice
      tone="info"
      compact
      role="status"
      data-platform-upgrade-notice=""
      className="items-center text-left [&>svg:first-child]:mt-0"
    >
      <ArrowUpCircle aria-hidden="true" />
      {inProgress ? (
        <NoticeText>
          Upgrading to {version}. This instance will restart in a moment and reconnect on its own.
        </NoticeText>
      ) : (
        <NoticeText>
          {/* One line on a phone too, where the buttons leave the words about 160 px: the short form there, and the
              restart is said the moment Upgrade now is pressed. */}
          <span className="sm:hidden">Version</span>
          <span className="hidden sm:inline">Player One</span> {version} is ready.
          <span className="hidden sm:inline"> Upgrading restarts this instance briefly.</span>
          {deadline ? ` It upgrades on its own by ${deadline}.` : ""}
          {status.state === "failed" ? " The last upgrade did not complete." : ""}
        </NoticeText>
      )}
      <NoticeEnd className="flex items-center gap-1">
        {inProgress ? null : (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-3 text-xs"
            onClick={() => void startUpgrade()}
            disabled={starting}
          >
            {starting ? "Starting..." : "Upgrade now"}
          </Button>
        )}
        <Button
          size="icon"
          variant="ghost"
          className="h-7 w-7 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
          aria-label="Hide this update notice"
          title="Hide until the next version"
          onClick={dismiss}
        >
          <X aria-hidden="true" />
        </Button>
      </NoticeEnd>
      {error ? <NoticeText role="alert">{error}</NoticeText> : null}
    </Notice>
  );
}

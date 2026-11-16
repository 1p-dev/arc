/**
 * `/read/<token>`: the way in to a read-only copy open only to people signed in
 * to this instance. The copy's own link sends a reader here when they carry no
 * session for it; this page sits behind the app's sign-in like every other, so
 * a signed-out reader signs in first and lands back here. It then asks for a
 * one-time code on the person's own connection (`shares.readonly.signin`) and
 * sends the browser to the copy's signin path, which sets the copy's cookie
 * and shows it. It reads nothing else of the person's.
 */

import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { BookOpen } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { readonlySigninPath, type SharesGateway } from "@/gateway/sharesApi";
import { useDelayedTrue } from "@/hooks/useDelayedTrue";

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export default function ReadonlyCopyOpen() {
  const { token = "" } = useParams();
  const gateway = useGateway() as unknown as SharesGateway;
  const { status } = useGatewayStatus();
  const [failed, setFailed] = useState(!TOKEN_SHAPE.test(token));
  const slow = useDelayedTrue(!failed, 300);

  useEffect(() => {
    if (failed || status !== "connected") return;
    let live = true;
    readonlySigninPath(gateway, token)
      .then((path) => {
        if (!live) return;
        if (path) window.location.replace(path);
        else setFailed(true);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [failed, gateway, status, token]);

  return (
    <main data-readonly-open className="flex min-h-[100dvh] items-center justify-center bg-background px-4 text-foreground">
      {failed ? (
        <EmptyState
          icon={BookOpen}
          title="This share is not available"
          description="It may have ended, or the link may be wrong. Ask whoever sent it to you for a new link."
        />
      ) : slow ? (
        <p className="text-sm text-muted-foreground">Opening the shared chat…</p>
      ) : null}
    </main>
  );
}

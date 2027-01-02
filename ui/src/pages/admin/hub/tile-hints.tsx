import type { ComponentType } from "react";
import { isIncomingRequest } from "@/components/connections/tabs";
import { a2aPairList } from "@/gateway/a2aApi";
import type { GatewayClient } from "@/gateway/client";
import { useProviderHealth } from "@/gateway/jobsApi";
import { providerHealthIndicatesSignedOut } from "@/gateway/providerUsage";
import { listShareRequests } from "@/gateway/sharesApi";
import { useSystemResources } from "@/monitors/hooks";
import { SHARES_CHANGED_EVENT } from "@/lib/sharing-vocabulary";
import { useGatewayCount } from "./use-gateway-count";
import { countHint, plural, PRESSURE_HINT, type TileHint } from "./tile-hint";

/**
 * The live hints on the hub tiles and the Overview's (operator, 2026-11-15):
 * one short state in words, only where the data is real and cheap to read, and
 * nothing at all where there is nothing to say. A count of zero says nothing,
 * so a tile speaks only when something waits on the operator or a state is
 * worth knowing. Never a made-up number.
 *
 * Keyed by the page's key in the Admin tree. A tile mounts its hint, so a hub
 * page reads only its own section's data.
 */
const DOT: Record<TileHint["tone"], string> = {
  ok: "bg-[hsl(var(--tone-success))]",
  warn: "bg-[hsl(var(--tone-warning))]",
  bad: "bg-[hsl(var(--tone-danger))]",
  unknown: "",
};
const TEXT: Record<TileHint["tone"], string> = {
  ok: "text-muted-foreground",
  warn: "text-[hsl(var(--tone-warning-fg))]",
  bad: "text-[hsl(var(--tone-danger-fg))]",
  unknown: "text-muted-foreground",
};

function TileHintLine({ hint, singleLine }: { hint: TileHint | null; singleLine?: boolean }) {
  if (!hint) return null;
  if (singleLine) {
    return (
      <span
        data-tile-hint={hint.tone}
        className={`block max-w-full truncate text-xs font-medium leading-snug ${TEXT[hint.tone]}`}
      >
        {hint.tone === "unknown" ? null : (
          <span
            aria-hidden="true"
            className={`mr-1.5 inline-block h-2 w-2 rounded-full align-middle [corner-shape:round] ${DOT[hint.tone]}`}
          />
        )}
        {hint.text}
      </span>
    );
  }
  return (
    <span data-tile-hint={hint.tone} className={`flex items-center gap-2 text-xs font-medium leading-snug ${TEXT[hint.tone]}`}>
      {hint.tone === "unknown" ? null : (
        <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full [corner-shape:round] ${DOT[hint.tone]}`} />
      )}
      {hint.text}
    </span>
  );
}

/** Both kinds of waiting on Sharing, as its Requests tab counts them: a pairing code to enter and a join request. */
async function readSharingRequests(gateway: GatewayClient): Promise<number> {
  const [pairs, joins] = await Promise.all([a2aPairList(gateway), listShareRequests(gateway)]);
  return (pairs.requests ?? []).filter(isIncomingRequest).length + joins.filter((row) => row.state === "pending").length;
}

/** Devices asking to pair, the `pending` half of the Devices page's own list. */
async function readPairingRequests(gateway: GatewayClient): Promise<number> {
  const res = await gateway.request("device.pair.list");
  if (!res.ok) throw new Error("device.pair.list failed");
  const pending = (res.payload as { pending?: unknown } | undefined)?.pending;
  return Array.isArray(pending) ? pending.length : 0;
}

function SharingHint({ singleLine }: { singleLine?: boolean }) {
  const read = useGatewayCount(readSharingRequests, SHARES_CHANGED_EVENT);
  return (
    <TileHintLine
      singleLine={singleLine}
      hint={countHint(read, (n) => `${plural(n, "request", "requests")} to answer`, "Could not check for requests")}
    />
  );
}

function DevicesHint({ singleLine }: { singleLine?: boolean }) {
  const read = useGatewayCount(readPairingRequests);
  return (
    <TileHintLine
      singleLine={singleLine}
      hint={countHint(read, (n) => plural(n, "pairing request", "pairing requests"), "Could not check for pairing requests")}
    />
  );
}

/** Accounts whose sign-in has run out, from the runtime's own provider health (cheap: a local projection). */
function AccountsHint({ singleLine }: { singleLine?: boolean }) {
  const { data } = useProviderHealth();
  const signedOut = new Set((data?.issues ?? []).filter(providerHealthIndicatesSignedOut).map((issue) => issue.profileId)).size;
  if (signedOut === 0) return null;
  return (
    <TileHintLine
      singleLine={singleLine}
      hint={{ tone: "warn", text: `${plural(signedOut, "account", "accounts")} signed out` }}
    />
  );
}

/** The machine's pressure, the runtime's own verdict on the shared resources monitor; nothing while it is stale. */
function ResourcesHint({ singleLine }: { singleLine?: boolean }) {
  const { data } = useSystemResources();
  const state = data?.available && !data.stale ? data.snapshot?.state : undefined;
  return <TileHintLine singleLine={singleLine} hint={state ? PRESSURE_HINT[state] : null} />;
}

const TILE_HINTS: Readonly<Record<string, ComponentType<{ singleLine?: boolean }>>> = {
  "admin-agent-connections": SharingHint,
  "admin-providers": AccountsHint,
  "admin-devices": DevicesHint,
  "admin-resources": ResourcesHint,
};

/** The hint for the tile of the page keyed `pageKey` in the Admin tree, or nothing when it has none. */
export function TileHintFor({ pageKey, singleLine }: { pageKey: string; singleLine?: boolean }) {
  const Hint = TILE_HINTS[pageKey];
  return Hint ? <Hint singleLine={singleLine} /> : null;
}

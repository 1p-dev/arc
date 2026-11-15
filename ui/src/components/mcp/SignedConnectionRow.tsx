import { Pencil, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { AVAILABILITY_TONE_CLASSES } from "@/lib/modelAvailability";
import type { SignedRequestDestination } from "@/lib/signed-requests";
import { cn } from "@/lib/utils";
import { SIGNED_ACTION_BUTTON_CLASS } from "./signed-connection-classes";

/**
 * One signed connection: its name and state, its origin, the paths signed for
 * it and its MCP server on the left; its switch, Edit and Remove on the right
 * (under it below 1024px). The state is read from what the page already has:
 * off is the operator's choice, and on while the identity cannot be read
 * means nothing is signed.
 */

type ConnectionState = "signing" | "off" | "not-signing";

// An opaque tint of the muted text over the card, so a chip reads in dark too, where --muted is one step from the card.
const PATH_CHIP_CLASS =
  "rounded-md bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] px-1.5 py-0.5 font-mono text-xs text-foreground";

const STATE_PRESENTATION: Record<ConnectionState, { label: string; title: string; className: string }> = {
  signing: {
    label: "Signing",
    title: "Requests to its signed paths carry this installation’s signature.",
    className:
      "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-success))_14%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]",
  },
  // Off is the operator's own choice, so it takes the house's strong tone for that (ui-design).
  off: {
    label: "Off",
    title: "Switched off: no request to it is signed.",
    className: cn("border-transparent", AVAILABILITY_TONE_CLASSES.intent),
  },
  "not-signing": {
    label: "Not signing",
    title: "This installation’s identity could not be read, so nothing is signed.",
    className:
      "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]",
  },
};

function ConnectionStateTag({ state }: { state: ConnectionState }) {
  const presentation = STATE_PRESENTATION[state];
  return (
    <Badge
      variant="outline"
      className={cn("gap-1.5 whitespace-nowrap", presentation.className)}
      title={presentation.title}
      data-signed-state={state}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current [corner-shape:round]" aria-hidden="true" />
      {presentation.label}
    </Badge>
  );
}

export function SignedConnectionRow({
  destination,
  canSign,
  busy,
  onToggle,
  onEdit,
  onRemove,
}: {
  destination: SignedRequestDestination;
  /** False while this installation's identity cannot be read. */
  canSign: boolean;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { id, label, origin, pathPrefixes, mcpServers } = destination;
  const state: ConnectionState = !destination.enabled ? "off" : canSign ? "signing" : "not-signing";
  const nameId = `signed-destination-name-${id}`;
  return (
    <li
      className="grid gap-3 px-4 py-4 sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start lg:gap-6"
      aria-labelledby={nameId}
      data-signed-destination={id}
    >
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 id={nameId} className="min-w-0 break-words text-sm font-semibold text-foreground">
            {label}
          </h3>
          <ConnectionStateTag state={state} />
        </div>
        <p className="break-all font-mono text-xs text-muted-foreground">{origin}</p>
        <dl className="grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[7rem_minmax(0,1fr)]">
          <dt className="text-muted-foreground">Signed paths</dt>
          <dd className="flex min-w-0 flex-wrap gap-1">
            {pathPrefixes.map((prefix) => (
              <code key={prefix} className={PATH_CHIP_CLASS}>
                {prefix}
              </code>
            ))}
          </dd>
          <dt className="text-muted-foreground">MCP server</dt>
          {mcpServers.length > 0 ? (
            <dd className="min-w-0 space-y-0.5">
              {mcpServers.map((server) => (
                <code key={server.name} className="block break-all font-mono text-xs text-foreground" data-signed-mcp-server={server.name}>
                  {server.url}
                </code>
              ))}
            </dd>
          ) : (
            <dd className="text-muted-foreground">None</dd>
          )}
        </dl>
      </div>
      <div className="flex flex-wrap items-center gap-1 lg:justify-end">
        {/* The label is the switch's press: 44px tall on a phone, the toolbar's height from 640px. */}
        <label className="inline-flex h-11 cursor-pointer items-center pr-2 sm:h-8" data-signed-switch-target>
          <Switch
            checked={destination.enabled}
            disabled={busy}
            onCheckedChange={onToggle}
            aria-label={`${label} enabled`}
          />
        </label>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={SIGNED_ACTION_BUTTON_CLASS}
          disabled={busy}
          onClick={onEdit}
          aria-label={`Edit ${label}`}
          data-signed-edit
        >
          <Pencil aria-hidden="true" />
          Edit
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={SIGNED_ACTION_BUTTON_CLASS}
          disabled={busy}
          onClick={onRemove}
          aria-label={`Remove ${label}`}
        >
          <Trash2 aria-hidden="true" />
          Remove
        </Button>
      </div>
    </li>
  );
}

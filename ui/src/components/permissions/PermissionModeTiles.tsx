import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { Link2 } from "lucide-react";
import {
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
  permissionModeLabel,
  type PermissionMode,
  type PermissionModeChoice,
} from "@/lib/permissionModes";
import { cn } from "@/lib/utils";
import { PERMISSION_MODE_TONES, PermissionModeIcon } from "./PermissionModeBadge";

/** The radio value of the Use global default tile, which is not a level. */
const FOLLOW_DEFAULT = "default";

/**
 * The permission level control, the one both of its homes draw: an agent's Permissions section
 * (`/agents/<id>/settings/permissions`) and Chat settings › All chats › Security. A row of large tiles
 * (ui-surfaces; the provider strip's track, ui-shell B61): one recessed track in the sidebar tone holding flat
 * tiles. The chosen tile lifts as a surface card and wears its mode's ring and opaque tint (PERMISSION_MODE_TONES),
 * so how much the agent may do reads at a glance. Following the site default, the chosen tile keeps its colour and
 * greys its label. The track's 12px corners are the 9px tiles' plus the 3px inset.
 *
 * `described` puts each level's one line in its tile (the chat settings modal, where the levels are chosen without
 * the agent page around them); the tiles then stack on a phone, each a row with its icon at the left.
 *
 * `followDefault` adds **Use global default** as a wide tile over the three (Chat settings: Frank, 2026-11-15, the
 * agent's part above the Global settings line), chosen while the agent has no level of its own, so it can go back to
 * following the default. It wears the default's icon and colour and names it in its line, so the level in effect
 * reads on the tile that is chosen; with it, a level's tile is chosen only when it is the agent's own.
 */
export function PermissionModeTiles({
  label,
  choices,
  selected,
  inherited,
  disabled,
  customFrom = null,
  described = false,
  onChoose,
  followDefault,
}: {
  /** The group's accessible name, the words of the heading above it ("What Nova can run"). */
  label: string;
  choices: readonly PermissionModeChoice[];
  selected: PermissionModeChoice | null;
  /** The agent follows the site default: the chosen tile greys its label. */
  inherited: boolean;
  disabled: boolean;
  /** The preset a Custom tile names ("Custom (from Most things)"). */
  customFrom?: PermissionMode | null;
  described?: boolean;
  onChoose: (mode: PermissionModeChoice) => void;
  /** The Use global default tile: chosen while the agent follows `siteMode`, the default for all agents. */
  followDefault?: { chosen: boolean; siteMode: PermissionMode | null; onChoose: () => void };
}) {
  return (
    <RadioGroupPrimitive.Root
      aria-label={label}
      value={followDefault?.chosen ? FOLLOW_DEFAULT : (selected ?? "")}
      disabled={disabled}
      className={cn(
        "grid gap-0.5 rounded-[12px] bg-sidebar p-[3px]",
        described
          ? "grid-cols-1 sm:grid-cols-3"
          : choices.length === 4
            ? "grid-cols-2 sm:grid-cols-4"
            : "grid-cols-3",
      )}
    >
      {followDefault ? <FollowDefaultTile {...followDefault} /> : null}
      {choices.map((mode) => {
        const checked = !followDefault?.chosen && selected === mode;
        return (
          <RadioGroupPrimitive.Item
            key={mode}
            value={mode}
            data-mode={mode}
            data-inherited={checked && inherited ? "true" : "false"}
            onClick={() => onChoose(mode)}
            className={cn(
              "flex rounded-[9px] px-2 py-2.5 text-xs",
              described
                ? "min-h-14 items-start gap-2.5 px-3 text-left sm:min-h-24 sm:flex-col sm:items-center sm:gap-1 sm:text-center"
                : "min-h-16 flex-col items-center justify-center gap-1 text-center",
              "transition-[background-color,box-shadow] duration-150 disabled:cursor-not-allowed",
              checked
                ? cn(PERMISSION_MODE_TONES[mode].selected, inherited ? "font-medium text-muted-foreground" : "font-semibold text-foreground")
                : "bg-transparent text-foreground hover:bg-accent dark:hover:bg-background",
            )}
          >
            <PermissionModeIcon mode={mode} className={cn("h-5 w-5", described && "mt-0.5 sm:mt-0")} />
            {described && mode !== "custom" ? (
              <span className="min-w-0">
                <span className="block">{permissionModeLabel(mode)}</span>
                <span data-mode-description className="mt-0.5 block font-normal leading-[18px] text-muted-foreground">
                  {PERMISSION_MODE_DESCRIPTIONS[mode]}
                </span>
              </span>
            ) : (
              <span>{permissionModeLabel(mode, mode === "custom" ? customFrom : null)}</span>
            )}
          </RadioGroupPrimitive.Item>
        );
      })}
    </RadioGroupPrimitive.Root>
  );
}

/**
 * Use global default: a row across the track on every width (icon at the left, words beside it), over the levels. In
 * the default's icon and colour; with no default set yet, a plain link icon and the surface tier when chosen.
 */
function FollowDefaultTile({ chosen, siteMode, onChoose }: { chosen: boolean; siteMode: PermissionMode | null; onChoose: () => void }) {
  return (
    <RadioGroupPrimitive.Item
      value={FOLLOW_DEFAULT}
      data-mode={FOLLOW_DEFAULT}
      onClick={onChoose}
      className={cn(
        "col-span-full flex min-h-14 items-start gap-2.5 rounded-[9px] px-3 py-2.5 text-left text-xs",
        "transition-[background-color,box-shadow] duration-150 disabled:cursor-not-allowed",
        chosen
          ? cn(siteMode ? PERMISSION_MODE_TONES[siteMode].selected : "bg-card shadow-surface", "font-semibold text-foreground")
          : "bg-transparent text-foreground hover:bg-accent dark:hover:bg-background",
      )}
    >
      {siteMode ? (
        <PermissionModeIcon mode={siteMode} className="mt-0.5 h-5 w-5" />
      ) : (
        <Link2 aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0">
        <span className="block">Use global default</span>
        <span data-mode-description className="mt-0.5 block font-normal leading-[18px] text-muted-foreground">
          {siteMode
            ? `Follows the default for all agents, now ${PERMISSION_MODE_LABELS[siteMode]}.`
            : "Follows the default for all agents, which is not set yet."}
        </span>
      </span>
    </RadioGroupPrimitive.Item>
  );
}

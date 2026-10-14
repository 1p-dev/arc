import { ArrowUpRight, Pin, Plus, Type, X } from "lucide-react";

import { useState } from "react";

import { AgentPicker } from "@/components/AgentPicker";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { usePresentation } from "@/contexts/PresentationContext";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { agentLine } from "@/lib/agentLine";
import { AVATAR_STACK_BUTTON_CLASS, AVATAR_STACK_FACE_CLASS, AVATAR_STACK_ROW_CLASS } from "@/lib/avatarStack";
import { PlayerOneSwoosh } from "@/components/PlayerOneSwoosh";
import { sidekickAgentChips, type SidekickFont } from "@/lib/sidekick-panel";
import { cn } from "@/lib/utils";
import type { AgentUsageMap } from "@/hooks/useAgentUsage";
import type { AgentEntry } from "@/monitors/agents";

function agentName(agent: AgentEntry): string {
  return agent.name || agent.id;
}

/**
 * One recent agent, as a face and nothing else. Hovering it or reaching it with
 * the keyboard opens the house nub popup carrying what the chip used to spell
 * out along the bar: the agent's name and the one line the rest of the site
 * says about it. Clicking switches the panel to that agent.
 *
 * The popup opens BELOW the avatar and Radix shifts it to stay inside the
 * viewport (`collisionPadding` is set on TooltipContent): the panel can be as
 * narrow as 320 px, so a 224 px popup hanging off an avatar near either end
 * would otherwise be cut in half by the window edge.
 */
function SidekickAgentIcon({
  agent,
  current,
  onSelect,
}: {
  agent: AgentEntry;
  current: boolean;
  onSelect: (agentId: string) => void;
}) {
  const name = agentName(agent);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-sidekick-no-drag
          aria-current={current ? "true" : undefined}
          onClick={() => onSelect(agent.id)}
          // The current agent sits a layer above so the overlap cannot eat
          // its ring.
          className={cn(AVATAR_STACK_BUTTON_CLASS, current && "z-10")}
        >
          {/* The current agent wears the panel's navy as a ring rather than a
              fill -- a filled background is invisible behind a face. */}
          <span className={cn(AVATAR_STACK_FACE_CLASS, current && "border-primary")}>
            {/* The button's accessible name, and the only place the name is
                rendered: `alt` names the control without spending bar width. */}
            <img
              src={getAgentAvatarUrl(agent)}
              onError={handleAvatarError(agent)}
              alt={name}
              className="h-full w-full rounded-full object-cover"
            />
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" arrow className="p-3">
        <div className="flex w-56 max-w-[calc(100vw-2rem)] items-start gap-3 py-1 text-left">
          <img
            src={getAgentAvatarUrl(agent)}
            onError={handleAvatarError(agent)}
            alt=""
            className="h-8 w-8 shrink-0 rounded-full object-cover"
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold leading-5 text-popover-foreground">
              {name}
            </div>
            <div className="mt-0.5 line-clamp-3 text-xs leading-4 text-muted-foreground">
              {agentLine(agent)}
            </div>
            {current && (
              <div className="mt-1 text-xs leading-4 text-primary">Open now</div>
            )}
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The panel's one header bar, 52 px (planning/sidekick/SIDEBAR.md): the Player One
 * mark, the most recently used agents as overlapping faces with the current one
 * ringed in navy, a "+" opening the site's agent picker, then the font toggle,
 * the pin and "Open in browser".
 *
 * The names went to the popup on the operator's ask of 2026-09-13 ("trying to
 * put the names is too much"), which is what buys the room for five faces
 * instead of three chips. The maths at the shells' MINIMUM panel width, 320 px
 * (windows/Sidekick/Sidebar/SidePanelWindow.xaml.cs `MinimumWidthDips`,
 * macos/.../SidePanelPanel.swift `minimumWidth`; the default is 460, and the
 * operator's own Windows setting sits between 444 and 509): 24 px of padding,
 * a 34 px mark, the three right-hand controls at 32 px with 2 px between them,
 * and the bar's own two 8 px gaps come to 174 px, which leaves 146 px. Six
 * overlapping 32 px circles -- five faces and the "+" -- measure 6 x 32 - 5 x 8
 * = 152, six pixels over at the absolute minimum, which `overflow-hidden` on
 * the bar absorbs; a seventh would need 176, which is why the count is five
 * and not six. That is arithmetic from the constants, not a browser
 * measurement; at the 460 px default the slack is 134 px.
 *
 * The bar is also the window's title bar (SIDEBAR.md, "Moving it to another
 * display"): a page cannot start a window drag, so the web view is told which
 * part of the page to treat as one. `data-sidekick-drag` marks the bar and
 * `data-sidekick-no-drag` each control in it -- every face and the "+" included,
 * or a click on an avatar starts a window move. index.css turns those into
 * `app-region` and the move cursor. Marked only where a shell owns the window,
 * because in an ordinary browser tab there is nothing to move.
 */
export function SidekickHeader({
  agents,
  usage,
  currentAgentId,
  onSelectAgent,
  onNewChat,
  newChatBlocked,
  onOpenInBrowser,
  font,
  onToggleFont,
  pinned,
  onTogglePin,
  onClose,
}: {
  agents: AgentEntry[];
  usage: AgentUsageMap;
  currentAgentId: string | null;
  onSelectAgent: (agentId: string) => void;
  /** The mark at the left: a new chat with the open agent. */
  onNewChat: () => void;
  /** Why a new chat cannot start right now (the scope is every project):
   *  the mark then says this when pressed instead of navigating, and looks
   *  no different, since it is the brand as much as a button. */
  newChatBlocked?: string;
  onOpenInBrowser: () => void;
  font: SidekickFont;
  onToggleFont: () => void;
  /** Keep the panel on screen when the person clicks away. Supplied only in the
   *  side-panel presentation, where a shell owns the window and reads the pin
   *  off the page URL's fragment; omitted elsewhere, where nothing dismisses
   *  the page and the control would mean nothing. */
  pinned?: boolean;
  onTogglePin?: () => void;
  /** Only where a shell owns the window: the page cannot close a browser tab. */
  onClose?: () => void;
}) {
  const chips = sidekickAgentChips(agents, usage, currentAgentId);
  // Read from context rather than taken as a prop: the window this bar belongs
  // to is a fact about the document, not about the header's caller.
  const { sidebar: shellOwnsTheWindow } = usePresentation();
  const [noticeOpen, setNoticeOpen] = useState(false);
  const mark = (
    <button
      type="button"
      data-sidekick-no-drag
      onClick={() => {
        if (newChatBlocked) setNoticeOpen((open) => !open);
        else onNewChat();
      }}
      title="New chat"
      aria-label="New chat"
      className="flex h-8 shrink-0 items-center rounded-md px-0.5 transition-opacity hover:opacity-80"
    >
      <PlayerOneSwoosh className="h-6 w-auto" />
    </button>
  );
  return (
    <header
      data-sidekick-drag={shellOwnsTheWindow ? "" : undefined}
      className="flex h-[52px] shrink-0 items-center gap-2 overflow-hidden border-b border-border bg-background px-3"
    >
      {/* The three swooshes, not the bracket mark: the brand's own gesture,
          drawn at the faces' scale rather than as a 20 px glyph beside 32 px
          circles (operator, 2026-09-13: "should be the new three-line swoosh
          logo, and it's the wrong size, looks tiny next to the avatars").
          24 px tall and 34 wide by its ratio. A button, as the site's mark
          is: a new chat with the open agent ("clicking the top menu bar's
          logo should go to new chat"), so it is out of the drag region. */}
      {newChatBlocked ? (
        <Popover open={noticeOpen} onOpenChange={setNoticeOpen}>
          <PopoverTrigger asChild>{mark}</PopoverTrigger>
          <PopoverContent side="bottom" align="start" arrow className="w-auto max-w-[260px] px-3 py-2 text-[13px]">
            {newChatBlocked}
          </PopoverContent>
        </Popover>
      ) : mark}
      {/* disableHoverableContent: the popup is read-only, and Radix's hoverable
          grace area is provider-wide -- a 224 px popup over a 32 px avatar puts
          the neighbouring faces inside the previous tooltip's transit polygon,
          so their own hover is refused until the pointer leaves the row
          (dev-skills/ui-design). */}
      <TooltipProvider delayDuration={200} disableHoverableContent>
        <div
          role="group"
          aria-label="Recent agents"
          className={`flex shrink-0 items-center ${AVATAR_STACK_ROW_CLASS}`}
        >
          {chips.map((agent) => (
            <SidekickAgentIcon key={agent.id} agent={agent} current={false} onSelect={onSelectAgent} />
          ))}
          <AgentPicker
            agents={agents}
            value={currentAgentId ?? undefined}
            onChange={onSelectAgent}
            trigger={
              <button
                type="button"
                data-sidekick-no-drag
                title="All agents"
                aria-label="All agents"
                className={AVATAR_STACK_BUTTON_CLASS}
              >
                {/* Empty, with a plain border: an invitation rather than
                    another face. Not dashed: dashes on a squircle read as a
                    ring of dots (operator, 2026-09-13). */}
                <span
                  className={cn(
                    AVATAR_STACK_FACE_CLASS,
                    "border-border bg-background text-muted-foreground group-hover:bg-accent group-hover:text-foreground",
                  )}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                </span>
              </button>
            }
          />
        </div>
      </TooltipProvider>
      {/* `ml-auto` is the spacer the bar used to keep as an element: one child
          fewer is one 8 px gap more for the faces. The gaps inside stay drag
          region, as every gap in this bar does. */}
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          data-sidekick-no-drag
          onClick={onToggleFont}
          title={font === "os" ? "Use the Player One font" : "Use this computer's font"}
          aria-label={font === "os" ? "Use the Player One font" : "Use this computer's font"}
          aria-pressed={font === "inter"}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Type className="h-4 w-4" aria-hidden="true" />
        </button>
        {onTogglePin && (
          <button
            type="button"
            data-sidekick-no-drag
            onClick={onTogglePin}
            title={pinned ? "Let the panel close" : "Keep the panel open"}
            aria-label={pinned ? "Let the panel close" : "Keep the panel open"}
            aria-pressed={pinned ? "true" : "false"}
            className={cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent hover:text-foreground",
              pinned ? "text-foreground" : "text-muted-foreground",
            )}
          >
            <Pin className={cn("h-4 w-4", pinned && "fill-current")} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          data-sidekick-no-drag
          onClick={onOpenInBrowser}
          title="Open in browser"
          aria-label="Open in browser"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
        </button>
      {onClose && (
        <button
          type="button"
          data-sidekick-no-drag
          onClick={onClose}
          title="Close the panel"
          aria-label="Close the panel"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
      </div>
    </header>
  );
}

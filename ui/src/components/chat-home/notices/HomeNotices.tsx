import { useContext, type ComponentType } from "react";
import { createPortal } from "react-dom";

import { HomeNoticesSlotContext } from "@/components/assistant-ui/thread/contexts";
import { PlatformUpgradeNotice } from "@/components/platform/PlatformUpgradeNotice";
import { cn } from "@/lib/utils";
import { DecisionModelNotice } from "./DecisionModelNotice";
import { StarRequestNotice } from "./StarRequestNotice";
import { UpdatesChoiceNotice } from "./UpdatesChoiceNotice";

/**
 * The notices on the new-chat landing, most important first: a newer platform
 * version, the self-hosted updates choice, then what the installation is
 * missing. Waiting self-hosted version and model-list updates go to the
 * owner's Inbox instead. Each notice decides for itself whether it has
 * anything to say and renders nothing otherwise, so adding a notice is adding
 * it here.
 */
const HOME_NOTICES: readonly { id: string; Notice: ComponentType }[] = [
  { id: "platform-upgrade", Notice: PlatformUpgradeNotice },
  { id: "updates-choice", Notice: UpdatesChoiceNotice },
  { id: "decision-model", Notice: DecisionModelNotice },
  { id: "star-request", Notice: StarRequestNotice },
];

/**
 * One notice at a time, the first in the list that has something to say: each
 * notice has a wrapper of its own, empty while it renders nothing, and every
 * wrapper after the first one that is not empty is hidden. The rest stay
 * mounted, so the next one shows as soon as the one before it goes.
 */
const ONE_AT_A_TIME = "[&>*:not(:empty)~*]:hidden";

/**
 * The new-chat page's notice slot. It shows in the empty space above the
 * greeting, midway between the top of the page and the greeting, through the
 * layer Thread draws there (thread/home-notices-slot.tsx), so it never moves
 * the greeting or the composer. Where that space is too short it stays in the
 * greeting's column, above it.
 */
export function HomeNotices({ notices = HOME_NOTICES }: { notices?: readonly { id: string; Notice: ComponentType }[] }) {
  const layer = useContext(HomeNoticesSlotContext);
  const stack = (
    <div
      data-home-notices=""
      className={cn(
        "pointer-events-auto flex w-full max-w-[771px] flex-col items-center",
        ONE_AT_A_TIME,
        // Inline, the shown notice keeps its distance from the greeting below it.
        !layer && "[&>*:not(:empty)]:mb-6",
      )}
    >
      {notices.map(({ id, Notice }) => (
        <div key={id} data-home-notice={id} className="flex w-full justify-center empty:hidden">
          <Notice />
        </div>
      ))}
    </div>
  );
  return layer ? createPortal(stack, layer) : stack;
}

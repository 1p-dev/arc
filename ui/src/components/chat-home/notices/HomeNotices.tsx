import type { ComponentType } from "react";

import { PlatformUpgradeNotice } from "@/components/platform/PlatformUpgradeNotice";
import { DecisionModelNotice } from "./DecisionModelNotice";

/**
 * The notices on the new-chat landing, in the order they stack: a newer
 * platform version first, then what the installation is missing. Each one
 * decides for itself whether it has anything to say and renders nothing
 * otherwise, so adding a notice is adding it here.
 */
const HOME_NOTICES: readonly { id: string; Notice: ComponentType }[] = [
  { id: "platform-upgrade", Notice: PlatformUpgradeNotice },
  { id: "decision-model", Notice: DecisionModelNotice },
];

/**
 * The slot above the "How can <agent> help today?" greeting, in the composer's
 * column. Empty, it takes no space, so the hero does not move for it.
 */
export function HomeNotices({ notices = HOME_NOTICES }: { notices?: readonly { id: string; Notice: ComponentType }[] }) {
  return (
    <div data-home-notices="" className="mb-6 flex flex-col items-center gap-2 empty:hidden">
      {notices.map(({ id, Notice }) => (
        <Notice key={id} />
      ))}
    </div>
  );
}

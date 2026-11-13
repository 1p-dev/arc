import { COMPACTION_TAB } from "./compaction/compaction-tab";
import type { ChatSettingsTab } from "./contract";
import { PINNED_ITEMS_TAB } from "./pinned/pinned-items-tab";

/**
 * The tabs of the chat settings modal, in the order the rail (the strip on a
 * phone) shows them. A tab is added by one entry here: its id, its label, its
 * component (a lazy one, through `lazyWithRetry`, keeps its code out of the
 * chat page) and `appliesTo` (see `contract.ts`). The frame
 * (`ChatSettingsDialog`) reads this list and nothing else about its tabs, and
 * draws each tab's label as the title over its pane.
 */
export const CHAT_SETTINGS_TABS: readonly ChatSettingsTab[] = [COMPACTION_TAB, PINNED_ITEMS_TAB];

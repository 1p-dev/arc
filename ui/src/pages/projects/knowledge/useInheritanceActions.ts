import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  type ContextConnectionInheritedAccess,
  type ContextConnectionSearchMode,
  type ContextConnectionsInheritanceUpdateRequest,
  shownKnowledgeRow,
  useKnowledgeInheritanceMutation,
} from "@/gateway/contextConnectionsApi";
import {
  followAccess,
  type KnowledgeInspectItem,
  type RemovedInheritedGroup,
} from "./inherited-row-options";
import { searchModeNotice } from "./search-mode";

type InheritanceChange = Pick<ContextConnectionsInheritanceUpdateRequest, "passOn" | "access" | "searchMode">;

/** What the page says once the writes have been read back. */
type Notice = { tone: "success" | "info"; message: string };

export type InheritanceActions = {
  /** The rows with a write in flight; their controls wait. */
  updatingIds: ReadonlySet<string>;
  setAccess: (item: KnowledgeInspectItem, access: ContextConnectionInheritedAccess) => void;
  setPassOn: (item: KnowledgeInspectItem, passOn: boolean) => void;
  /** Searched by every search in the project, or only when a search names it. */
  setSearchMode: (item: KnowledgeInspectItem, searchMode: ContextConnectionSearchMode) => void;
  /** Show on the removed line: every row in the group follows the level above again. */
  restore: (group: RemovedInheritedGroup) => void;
};

/**
 * The Knowledge page's writes through `context_connections.inheritance_update`
 * for one project: a row's own access to an item it gets from above, the
 * pass-on switch and the row's search setting. A refusal (asking for more than
 * the level above allows, say) reaches the operator as the runtime's own
 * sentence.
 */
export function useInheritanceActions(projectId: string): InheritanceActions {
  const { mutateAsync } = useKnowledgeInheritanceMutation(projectId);
  const queryClient = useQueryClient();
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(() => new Set());

  const run = useCallback(
    async (
      items: readonly KnowledgeInspectItem[],
      change: (item: KnowledgeInspectItem) => InheritanceChange,
      done: string | (() => Notice),
    ) => {
      const ids = items.map((item) => item.id);
      setUpdatingIds((current) => new Set([...current, ...ids]));
      try {
        // One at a time: each write takes the database's write lock.
        for (const item of items) {
          await mutateAsync({ itemType: item.entityType, itemId: item.id, ...change(item) });
        }
        const notice = typeof done === "string" ? { tone: "success" as const, message: done } : done();
        toast[notice.tone](notice.message);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "The knowledge setting could not be changed.");
      } finally {
        setUpdatingIds((current) => new Set([...current].filter((id) => !ids.includes(id))));
      }
    },
    [mutateAsync],
  );

  const setAccess = useCallback(
    (item: KnowledgeInspectItem, access: ContextConnectionInheritedAccess) =>
      void run([item], () => ({ access }), access === "none" ? `${item.name} removed.` : `${item.name} updated.`),
    [run],
  );

  const setPassOn = useCallback(
    (item: KnowledgeInspectItem, passOn: boolean) =>
      void run(
        [item],
        () => ({ passOn }),
        passOn ? `${item.name} is passed on to sub-projects.` : `${item.name} is no longer passed on.`,
      ),
    [run],
  );

  const setSearchMode = useCallback(
    (item: KnowledgeInspectItem, searchMode: ContextConnectionSearchMode) =>
      void run([item], () => ({ searchMode }), () => {
        // The write settles after the lists on screen have read the project
        // again, so the row shown now is what the runtime reads back.
        const shown = shownKnowledgeRow(queryClient, projectId, item);
        return searchModeNotice(item.name, searchMode, shown && "searchMode" in shown ? shown.searchMode : undefined);
      }),
    [projectId, queryClient, run],
  );

  const restore = useCallback(
    (group: RemovedInheritedGroup) =>
      void run(
        group.items,
        (item) => (item.fromProject ? { access: followAccess(item.fromProject) } : { access: "use" }),
        `${group.items.length === 1 ? "1 item" : `${group.items.length} items`} from ${group.originName} brought back.`,
      ),
    [run],
  );

  return { updatingIds, setAccess, setPassOn, setSearchMode, restore };
}

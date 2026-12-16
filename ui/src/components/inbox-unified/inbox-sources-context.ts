import { createContext, useContext } from "react";
import type { MailboxAlert, OperatorRequest } from "@/gateway/jobsApi";
import type { useExecApprovals } from "@/gateway/execApprovals";
import type { InboxScope } from "@/gateway/inboxApi";
import type { InboxListState } from "@/lib/inbox/useInboxList";
import type { InboxListItem, ReplyAlert } from "./inbox-items";
import type { ModeSwitchModel } from "./inbox-mode";

/** What the Inbox's one provider (`InboxSourcesProvider`) gives every form of it and the corner's tray icon. */
export type InboxSourcesValue = {
  scope: InboxScope;
  list: InboxListState;
  /** The Inbox tab: what needs the operator, then what happened. */
  needsYou: InboxListItem[];
  updates: InboxListItem[];
  /** The History and Waiting on others tabs, as rows. */
  historyItems: InboxListItem[];
  othersItems: InboxListItem[];
  /** The tray's and the sidebar's count: Needs you only. Null while unknown (nothing has been read). */
  needsYouCount: number | null;
  /** A new arrival shakes the tray once; `flashKey` changes with each. */
  flash: boolean;
  flashKey: number;
  sound: boolean;
  setSound: (on: boolean) => void;
  mode: ModeSwitchModel | null;
  switchMode: (modeId: string) => Promise<void>;
  agentNameOf: (agentId: string | null | undefined) => string | undefined;
  approvals: ReturnType<typeof useExecApprovals>;
  refreshShares: () => void;
  /** Runs an entry's action prompt through the server's lease (12A moves it to the entry page). */
  runAction: (raw: OperatorRequest) => Promise<void>;
  openingId: string | null;
  openMail: (message: MailboxAlert) => Promise<void>;
  openReply: (alert: ReplyAlert) => void;
  openChat: (sessionKey: string, projectId?: string) => void;
  goTo: (path: string) => void;
};

export const InboxSourcesContext = createContext<InboxSourcesValue | null>(null);

export function useInboxSources(): InboxSourcesValue {
  const value = useContext(InboxSourcesContext);
  if (!value) throw new Error("useInboxSources needs InboxSourcesProvider");
  return value;
}

/** The same, or null outside the provider (galleries and tests of other parts). */
export function useInboxSourcesOptional(): InboxSourcesValue | null {
  return useContext(InboxSourcesContext);
}


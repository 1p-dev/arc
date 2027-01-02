import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { AgentRuntimeProvider, useChatHistoryState } from "@/components/assistant-ui/AgentRuntimeProvider";
import type { MessageCallbacks } from "@/components/assistant-ui/thread/contexts";
import { chatItemKey, todoListTitle } from "@/components/chat-items/chat-item";
import type { TodoListRead } from "@/components/chat/TodoCard";
import { ItemWindowPlaces } from "@/components/chat-items/ItemWindowPlaces";
import { shareTyping } from "@/components/chat-items/typing-in-window";
import { useHeldItemWindow } from "@/components/chat-items/useHeldItemWindow";
import { CardTabBody } from "@/components/panels/CardTabBody";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
import { TodoTabBody } from "@/components/panels/TodoTabBody";
import { ensureCardRecord, readCardLoad, refreshCardRecord, subscribeCardRecord } from "@/components/ui-cards/chat/cardRecords";
import { Button } from "@/components/ui/button";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useGateway } from "@/gateway/hooks";
import { useReadOnlyTranscript } from "@/hooks/useReadOnlyTranscript";
import { readItemWindowAddress, type ItemWindowAddress } from "@/lib/item-window-routes";
import { workspaceLinkRoute } from "@/lib/workspace-link-kind";

/**
 * A card or a to-do list of a chat in a window of its own, with no shell and no thread. The chat's own runtime is mounted
 * round the one item, as the side assistant mounts it, so the item reads, updates and answers as it does in the chat. The
 * window does not count as the chat being open: it reports no presence, and its subscription says that it shows one item
 * (`itemWindow`), so a reply in the chat still alerts.
 */
export default function ItemWindowPage() {
  const { pathname, search } = useLocation();
  const at = useMemo(() => readItemWindowAddress(pathname, search), [pathname, search]);
  const agentId = at ? parseAgentIdFromKey(at.chat) : null;
  if (!at || !agentId) return <Gone />;
  return <ItemWindow key={`${at.chat} ${chatItemKey(at.item)}`} at={at} agentId={agentId} />;
}

function ItemWindow({ at, agentId }: { at: ItemWindowAddress; agentId: string }) {
  const { held, leave, letGo, holdOpen } = useHeldItemWindow(at);
  const { readOnly } = useReadOnlyTranscript(at.chat);
  if (held === "opening") return <Note>Opening…</Note>;
  if (held === "elsewhere") return <Note>This is already open in another window</Note>;
  if (held === "gone") return <Gone />;
  if (held === "left") return <Note>This has moved. You can close this window.</Note>;
  return (
    <ChatModelProvider agentId={agentId}>
      <AgentRuntimeProvider agentName={agentId} sessionKey={at.chat} readOnly={readOnly} presenceSurface={null} itemWindow>
        <ItemWindowPlaces at={at} leave={leave} holdOpen={holdOpen}>
          <ItemAlone at={at} letGo={letGo} />
        </ItemWindowPlaces>
      </AgentRuntimeProvider>
    </ChatModelProvider>
  );
}

function ItemAlone({ at, letGo }: { at: ItemWindowAddress; letGo: () => void }) {
  const { item, chat } = at;
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [listRead, setListRead] = useState<TodoListRead | null>(null);
  const chatGone = useChatHistoryState().sessionNotFound === true;
  if (chatGone || listRead === "missing") return <LetGo letGo={letGo} />;
  return (
    <div className="flex h-dvh w-full flex-col bg-background" data-item-window={chatItemKey(item)}>
      {/* The bar of an app's own window (AppView), with the item's menu. */}
      <div ref={setSlot} className="flex h-9 shrink-0 items-center justify-end gap-1 px-1.5" />
      <div className="min-h-0 flex-1">
        <PanelControlsSlotProvider slot={slot}>
          {item.kind === "card" ? <CardAlone uiId={item.uiId} chat={chat} letGo={letGo} /> : <ListAlone list={item.list} read={listRead} onRead={setListRead} />}
        </PanelControlsSlotProvider>
      </div>
    </div>
  );
}

function ListAlone({ list, read, onRead }: { list?: string; read: TodoListRead | null; onRead: (read: TodoListRead) => void }) {
  // The address may name a list that is hidden from the person: the window takes its name once the runtime has shown it.
  useWindowTitle(todoListTitle(read === "found" ? list : undefined));
  return <TodoTabBody list={list} onRead={onRead} />;
}

/** What a card links to opens in a tab of Arc: this window has nowhere beside the card to show it. */
const OPENS_IN_ARC: MessageCallbacks = {
  onWorkspaceOpen: (target) => void window.open(workspaceLinkRoute(target), "_blank", "noopener,noreferrer"),
};

function CardAlone({ uiId, chat, letGo }: { uiId: string; chat: string; letGo: () => void }) {
  const gateway = useGateway();
  const load = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeCardRecord(uiId, listener), [uiId]),
    useCallback(() => readCardLoad(uiId), [uiId]),
  );
  // Read at once, and again when the chat's subscription is in: the card may have moved between the two.
  const subscribed = !useChatHistoryState().loading;
  useEffect(() => ensureCardRecord(gateway, uiId, chat), [gateway, uiId, chat]);
  useEffect(() => {
    if (subscribed) refreshCardRecord(gateway, uiId, chat);
  }, [subscribed, gateway, uiId, chat]);
  const record = load.status === "ready" ? load.record : null;
  const ofThisChat = record?.sessionKey === chat;
  // What is typed in a card is for its own chat's pages alone.
  useEffect(() => (ofThisChat ? shareTyping({ chat, key: chatItemKey({ kind: "card", uiId }), uiId }) : undefined), [ofThisChat, chat, uiId]);
  useWindowTitle(ofThisChat && record.title ? record.title : "Card");
  // Read before anything of it is drawn: the address may name a card of another chat.
  if (load.status === "loading") return null;
  if (load.status === "missing" || (record && !ofThisChat)) return <LetGo letGo={letGo} />;
  return <CardTabBody uiId={uiId} callbacks={OPENS_IN_ARC} />;
}

function useWindowTitle(title: string) {
  useEffect(() => {
    document.title = title;
  }, [title]);
}

function Note({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="flex h-dvh w-full flex-col items-center justify-center gap-3 bg-background p-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

/** Releases the window's hold before the first paint so `<Gone />` is drawn once, in its final place. */
function LetGo({ letGo }: { letGo: () => void }) {
  useLayoutEffect(() => letGo(), [letGo]);
  return null;
}

function Gone() {
  return (
    <Note>
      <p className="max-w-sm">This is no longer here</p>
      <Button type="button" variant="outline" size="sm" className="text-foreground" onClick={() => window.close()}>
        Close
      </Button>
    </Note>
  );
}

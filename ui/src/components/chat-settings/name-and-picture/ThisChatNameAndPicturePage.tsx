import { useCallback, useEffect, useRef, useState } from "react";
import { readRailChat, type RailChatRow } from "@/components/app-rail/rail-chat-read";
import { refreshRailChat } from "@/components/app-rail/useRailChats";
import { ChatNameAndPicture } from "@/components/sidebar/recent-chats/ChatPictureDialog";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useAgentList } from "@/monitors/hooks";
import type { ChatSettingsPageProps } from "../contract";
import { LoadingLine } from "../LoadingLine";

type LoadedChat = { key: string; row: RailChatRow | null; failed: boolean };

/**
 * This chat › Name and picture: the same editor as the ribbon window, drawn full-width inside the settings card with
 * Save in place. Switching chats clears any unsaved draft on the same render so fields never save onto another chat.
 */
export default function ThisChatNameAndPicturePage({ sessionKey, readOnly, agentId }: ChatSettingsPageProps) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const roster = useAgentList();
  const [loaded, setLoaded] = useState<LoadedChat | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const reload = useCallback(() => setReloadSeq((n) => n + 1), []);
  const prevStatusRef = useRef(status);
  const current = sessionKey && loaded?.key === sessionKey ? loaded : null;

  useEffect(() => {
    if (!sessionKey) return;
    let cancelled = false;
    void readRailChat(gateway, sessionKey).then(
      (row) => { if (!cancelled) setLoaded({ key: sessionKey, row, failed: false }); },
      () => { if (!cancelled) setLoaded((prev) => ({ key: sessionKey, row: prev?.key === sessionKey ? prev.row : null, failed: true })); },
    );
    return () => { cancelled = true; };
  }, [gateway, sessionKey, reloadSeq]);

  useOrchestrationEvents(useCallback((event) => {
    if (event.type === "session_index.updated" && sessionKey && (event.entityId === "*" || event.entityId.toLowerCase() === sessionKey.toLowerCase())) reload();
  }, [reload, sessionKey]));
  useEffect(() => {
    const reconnected = status === "connected" && prevStatusRef.current !== "connected";
    prevStatusRef.current = status;
    if (reconnected && current?.failed) reload();
  }, [status, current?.failed, reload]);

  if (!sessionKey) return null;
  if (!current) return <LoadingLine>Loading…</LoadingLine>;
  if (!current.row) {
    return <p className="px-1 text-sm text-muted-foreground">This chat&apos;s name and picture could not be loaded.</p>;
  }

  const resolvedAgentId = current.row.agentId ?? agentId;
  const agentName = roster.find((a) => a.id === resolvedAgentId)?.name || resolvedAgentId;

  return (
    <ChatNameAndPicture
      key={sessionKey}
      frame="inline"
      chat={{ key: sessionKey, avatarKind: current.row.avatarKind, avatarValue: current.row.avatarValue }}
      title={current.row.title}
      agentName={agentName}
      readOnly={readOnly}
      onSaved={() => { void refreshRailChat(gateway, sessionKey); reload(); }}
    />
  );
}

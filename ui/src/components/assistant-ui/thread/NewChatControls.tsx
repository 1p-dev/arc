import { createPortal } from "react-dom";
import { ChatSettingsButton } from "@/components/chat-settings/ChatSettingsButton";
import { SEGMENT_ICON_STROKE, ShellTouchReach } from "@/components/shell/corner-segments";
import { cn } from "@/lib/utils";
import { useChatControlsDock } from "./chat-controls-placement";
import { CHAT_CONTROLS_PILL, CHAT_CONTROLS_STRIP, FLOATING_REACH, FLOATING_TRIGGER, STRIP_REACH, STRIP_TRIGGER } from "./chat-controls-look";

/**
 * The new chat page's own control: the Chat settings gear alone, where a chat's gear stands at the same width (Frank,
 * 2026-11-15: "can we put a settings cog (the one in the chat input) somewhere on the new chat page.. maybe in the same
 * place? just a single icon"). There is no chat yet, so there is no Share, and the modal holds All chats alone and opens
 * there; what is changed there applies to every chat, the one about to start included.
 *
 * Thread takes it as its `topLeft`, as it takes a chat's controls (`ChatHeaderControls`), and says where it goes
 * (`ChatControlsDock`): beside the input's right edge, a strip of one 32px button centred on the input, where the
 * thread has room; at the top left on its own pill otherwise (a narrow window, and a phone, where Thread puts its top
 * left in the floating lane's middle). The gear that owns the modal stays mounted in the dock at every width (hidden
 * with the dock where there is no strip), so an open modal stays open when a width crosses the line; the gear on the
 * pill only opens it, through the address. Outside a Thread (no dock) the pill's gear owns it.
 */
export function NewChatControls({ agentId }: { agentId?: string }) {
  const dock = useChatControlsDock();
  const inStrip = dock?.placement === "strip";
  const target = dock?.target ?? null;
  const strip = target
    ? createPortal(
      <div data-chat-controls-strip className={cn(CHAT_CONTROLS_STRIP, !inStrip && "hidden")}>
        <ChatSettingsButton
          sessionKey={null}
          agentId={agentId}
          className={STRIP_TRIGGER}
          iconStroke={SEGMENT_ICON_STROKE}
          reach={<ShellTouchReach className={STRIP_REACH} />}
        />
      </div>,
      target,
    )
    : null;
  // One shape at every width (the pill or nothing, then the strip), so the strip's gear keeps its place in the tree.
  return (
    <>
      {inStrip ? null : (
        <div data-testid="new-chat-controls" className={CHAT_CONTROLS_PILL}>
          <ChatSettingsButton
            sessionKey={null}
            agentId={agentId}
            ownsModal={!dock}
            className={FLOATING_TRIGGER}
            iconStroke={SEGMENT_ICON_STROKE}
            reach={<ShellTouchReach className={FLOATING_REACH} />}
          />
        </div>
      )}
      {strip}
    </>
  );
}

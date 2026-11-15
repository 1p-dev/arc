import { useId, useState } from "react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Switch } from "@/components/ui/switch";
import { useOperatorTeamChatDisplay } from "@/contexts/OperatorIdentityContext";
import { useSubagentInline } from "@/contexts/SubagentInlineContext";
import { useChatTextSize } from "@/hooks/useChatTextSize";
import { CHAT_TEXT_SIZE_LABEL, CHAT_TEXT_SIZES, type ChatTextSize } from "@/lib/chat-text-size";
import {
  readTeamChatDisplayMode,
  TEAM_CHAT_DISPLAY_LABEL,
  TEAM_CHAT_DISPLAY_MODES,
  type TeamChatDisplayMode,
} from "@/lib/team-chat-display";
import { useWorkingAnimationOn } from "@/lib/working-animation";
import type { ChatSettingsPageProps } from "../contract";
import { ChatWideSettingRow } from "./ChatWideSettingRow";

/**
 * A message as the thread draws one, at the size chosen: the same classes as an agent's reply, under the mark the
 * size's rules read on a reply (`data-chat-text-part="reply"`, index.css), so it shows exactly what the chats will.
 */
function TextSizeSample() {
  return (
    <div data-chat-text-sample data-chat-text-part="reply" className="rounded-[10px] bg-background px-4 py-3">
      <div className="prose prose-base max-w-none leading-relaxed text-foreground prose-p:my-0 dark:prose-invert">
        <p>This is how messages read in every chat, and the text you type in the chat input.</p>
      </div>
    </div>
  );
}

/**
 * All chats › Display: how every chat looks. The text's size, new (Frank, 2026-11-13: "a font-size setting for the
 * chat ... small, default, large"); and what a chat shows, gathered from where each was before: how messages between
 * agents show (a chat's own, over this one, is in This chat › Messages and its actions menu), helper chats inline
 * (also in the actions menu), and the working animation (from Admin › User; its pop-up still turns it off). Each change applies at once,
 * where it is kept: the text size and messages between agents on this instance, so in every browser; helper chats
 * and the working animation in this browser.
 */
export default function AllChatsDisplayPage(_props: ChatSettingsPageProps) {
  const textHeading = useId();
  const showsHeading = useId();
  const [size, setSize] = useChatTextSize();
  const team = useOperatorTeamChatDisplay();
  const [teamProblem, setTeamProblem] = useState(false);
  const { showInline, setShowInline } = useSubagentInline();
  const [animationOn, setAnimationOn] = useWorkingAnimationOn();

  return (
    <div data-all-chats-display className="space-y-10">
      <section aria-labelledby={textHeading} className="space-y-3">
        <SubsectionHeader
          headingId={textHeading}
          title="Reading"
          description="What you read and write in every chat: its messages, the text you type and the lines quoted on a call."
        />
        <div className={SECTION_LIST_CLASS}>
          <ChatWideSettingRow
            title="Text size"
            help="Default is the size chats have always had. Kept on this instance, so it follows you to every browser."
            control={() => (
              <SegmentedFilter<ChatTextSize>
                label="Text size"
                value={size}
                options={CHAT_TEXT_SIZES.map((value) => ({ value, label: CHAT_TEXT_SIZE_LABEL[value] }))}
                onChange={setSize}
                onCard
              />
            )}
          >
            <TextSizeSample />
          </ChatWideSettingRow>
        </div>
      </section>

      <section aria-labelledby={showsHeading} className="space-y-3">
        <SubsectionHeader
          headingId={showsHeading}
          title="What a chat shows"
          description="A chat's actions menu has helper chats too, and how messages between agents show in that chat alone."
        />
        <div className={SECTION_LIST_CLASS}>
          <ChatWideSettingRow
            title="Messages between agents"
            help="Every message in full, folded into one line per run, or a small marker. Open either to read them. Your own chats only: a helper's chat, and a chat a coding harness started, always show them. A chat can have its own in This chat › Messages."
            control={() => (
              <SegmentedFilter<TeamChatDisplayMode>
                label="Messages between agents"
                value={team.mode}
                options={TEAM_CHAT_DISPLAY_MODES.map((value) => ({ value, label: TEAM_CHAT_DISPLAY_LABEL[value] }))}
                onChange={(next) => {
                  setTeamProblem(false);
                  void team.setMode(readTeamChatDisplayMode(next)).then((ok) => setTeamProblem(!ok));
                }}
                onCard
              />
            )}
          >
            {teamProblem ? (
              <p role="alert" className="text-xs leading-[18px] text-destructive">
                That could not be changed. Try again.
              </p>
            ) : null}
          </ChatWideSettingRow>
          <ChatWideSettingRow
            title="Helper chats"
            help="Show the chats an agent's helpers had inside its reply, where it started them. In this browser."
            control={(titleId) => (
              <Switch aria-labelledby={titleId} checked={showInline} onCheckedChange={setShowInline} data-all-chats-helpers />
            )}
          />
          <ChatWideSettingRow
            title="Working animation"
            help="The coloured cubes behind the chat input while an agent works. In this browser."
            control={(titleId) => (
              <Switch
                aria-labelledby={titleId}
                checked={animationOn}
                onCheckedChange={setAnimationOn}
                data-testid="working-animation-switch"
              />
            )}
          />
        </div>
      </section>
    </div>
  );
}

import { useId, useState } from "react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Switch } from "@/components/ui/switch";
import { useOperatorTeamChatDisplay } from "@/contexts/OperatorIdentityContext";
import { useSubagentInline } from "@/contexts/SubagentInlineContext";
import { useChatTextSize } from "@/hooks/useChatTextSize";
import { usePanelsSide } from "@/hooks/usePanelsSide";
import { useSurface } from "@/hooks/use-surface";
import { AppPanelViewChoice } from "@/components/apps/AppPanelViewChoice";
import { useFullMapOpens } from "@/components/apps/useFullMapOpens";
import { FULL_MAP_TARGET_LABEL, FULL_MAP_TARGETS, type FullMapTarget } from "@/lib/app-panel-view";
import { CHAT_TEXT_SIZE_LABEL, CHAT_TEXT_SIZES, type ChatTextSize } from "@/lib/chat-text-size";
import { PANELS_SIDE_LABEL, PANELS_SIDES, type PanelsSide } from "@/lib/panels-side";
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
 *
 * Organisation holds where the Organisation pop-up's Open full map shows Live arc (Frank, 2026-11-25: "it should open in
 * preview pane" and "we need a setting for that"), a chat's own over it in This chat › Organisation, and how Live arc
 * sits in the pane, whole or one tab alone (also on the Apps page).
 *
 * Layout holds the side of the chat the tabs open on (Frank, 2026-11-18: "put the preview tabs on the left ... so you
 * can flip sides"), also kept on this instance. It is shown on a desktop and in a wide window only: a phone shows the
 * tabs as a tab of its own beside Chat, and the Sidekick panel has no tabs beside its chat, so there it is left out.
 */
export default function AllChatsDisplayPage(_props: ChatSettingsPageProps) {
  const textHeading = useId();
  const showsHeading = useId();
  const layoutHeading = useId();
  const orgHeading = useId();
  const fullMap = useFullMapOpens();
  const { desktop } = useSurface();
  const [panelsSide, setPanelsSide] = usePanelsSide();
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

      {desktop ? (
        <section aria-labelledby={layoutHeading} className="space-y-3">
          <SubsectionHeader
            headingId={layoutHeading}
            title="Layout"
            description="How a chat and the tabs that open beside it are arranged on a wide screen."
          />
          <div className={SECTION_LIST_CLASS}>
            <ChatWideSettingRow
              title="Tabs beside the chat"
              help="Which side of the chat the tabs open on. Kept on this instance, so it follows you to every browser. A phone shows the tabs as a tab of their own, so it has no side."
              control={() => (
                <SegmentedFilter<PanelsSide>
                  label="Tabs beside the chat"
                  value={panelsSide}
                  options={PANELS_SIDES.map((value) => ({ value, label: PANELS_SIDE_LABEL[value] }))}
                  onChange={setPanelsSide}
                  onCard
                />
              )}
            />
          </div>
        </section>
      ) : null}

      <section aria-labelledby={orgHeading} className="space-y-3">
        <SubsectionHeader
          headingId={orgHeading}
          title="Organisation"
          description="Where the Organisation pop-up's Open full map shows Live arc, and how it sits in the preview pane."
        />
        <div className={SECTION_LIST_CLASS}>
          <ChatWideSettingRow
            title="Open full map in"
            help="The preview pane beside the chat, a pop-out window you can move to any screen, or a browser tab. A chat can choose its own in This chat › Organisation. Kept on this instance."
            control={() => (
              <SegmentedFilter<FullMapTarget>
                label="Open full map in"
                value={fullMap.opens?.all ?? "panel"}
                options={FULL_MAP_TARGETS.map((value) => ({ value, label: FULL_MAP_TARGET_LABEL[value] }))}
                onChange={fullMap.setAll}
                onCard
              />
            )}
          />
          <ChatWideSettingRow
            title="Live arc in the preview pane"
            help="The whole app with its own tabs, or one of its tabs alone. Your agent can set it for you too."
            control={() => <AppPanelViewChoice appName="arc-live" />}
          />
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

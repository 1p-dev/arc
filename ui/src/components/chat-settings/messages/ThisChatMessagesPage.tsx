import { useState } from "react";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { useChatTeamChatDisplay } from "@/hooks/useChatTeamChatDisplay";
import {
  readTeamChatDisplayMode,
  TEAM_CHAT_DISPLAY_LABEL,
  TEAM_CHAT_DISPLAY_MODES,
  teamChatDisplayExemption,
  USE_ALL_CHATS_SETTING,
  USE_ALL_CHATS_SETTING_LABEL,
  type TeamChatDisplayExemption,
  type TeamChatDisplayMode,
} from "@/lib/team-chat-display";
import { ChatWideSettingRow } from "../all-chats/ChatWideSettingRow";
import { SettingNote } from "../compaction/SettingNote";
import type { ChatSettingsPageProps } from "../contract";

type Choice = TeamChatDisplayMode | typeof USE_ALL_CHATS_SETTING;

const CHOICES: ReadonlyArray<{ value: Choice; label: string }> = [
  { value: USE_ALL_CHATS_SETTING, label: USE_ALL_CHATS_SETTING_LABEL },
  ...TEAM_CHAT_DISPLAY_MODES.map((value) => ({ value, label: TEAM_CHAT_DISPLAY_LABEL[value] })),
];

/** Why every message always shows in a chat where the setting does not apply. */
const ALWAYS_SHOWN: Record<TeamChatDisplayExemption, string> = {
  harness:
    "A coding harness started this chat through MCP, so every message shows: the harness and the agent talking is the conversation itself.",
  helper: "This is a helper's chat: every message in it is between agents, so all of them show.",
  "other-installation": "Another installation started this chat, so every message shows: it is the conversation with their side.",
};

/**
 * This chat › Messages: how this chat alone shows its messages between agents. "Use All chats setting" follows All
 * chats › Display; Show, Compact or Hide is the chat's own, kept on its session entry (`useChatTeamChatDisplay`), so it
 * follows the operator to every browser and the open chat redraws at once. The chat's actions menu offers the same
 * choice. Where it does not apply, a note says why every message shows.
 */
export default function ThisChatMessagesPage({ sessionKey, readOnly }: ChatSettingsPageProps) {
  const display = useChatTeamChatDisplay(sessionKey);
  const [problem, setProblem] = useState(false);
  const exemption = teamChatDisplayExemption(sessionKey, { harnessChat: display.harnessChat });
  const allChats = TEAM_CHAT_DISPLAY_LABEL[display.allChats];

  return (
    <div data-this-chat-messages className={SECTION_LIST_CLASS}>
      <ChatWideSettingRow
        title="Messages between agents"
        help={
          exemption
            ? "How this chat shows the messages agents send each other."
            : `${USE_ALL_CHATS_SETTING_LABEL} follows All chats › Display, which is ${allChats} now. Show, Compact or Hide is for this chat alone.`
        }
        control={() =>
          exemption ? null : (
            <div className="max-w-full overflow-x-auto scrollbar-none">
              <SegmentedFilter<Choice>
                label="Messages between agents"
                value={display.own ?? USE_ALL_CHATS_SETTING}
                options={CHOICES}
                disabled={readOnly}
                onChange={(next) => {
                  setProblem(false);
                  const own = next === USE_ALL_CHATS_SETTING ? null : readTeamChatDisplayMode(next);
                  void display.setOwn(own).then((ok) => setProblem(!ok));
                }}
                onCard
              />
            </div>
          )
        }
      >
        {exemption ? (
          <div data-team-chat-always-shown={exemption}>
            <SettingNote tone="info">{ALWAYS_SHOWN[exemption]}</SettingNote>
          </div>
        ) : null}
        {problem ? (
          <p role="alert" className="text-xs leading-[18px] text-destructive">
            That could not be changed. Try again.
          </p>
        ) : null}
      </ChatWideSettingRow>
    </div>
  );
}

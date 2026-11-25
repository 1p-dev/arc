import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { useFullMapOpens } from "@/components/apps/useFullMapOpens";
import { FULL_MAP_TARGET_LABEL, FULL_MAP_TARGETS, type FullMapTarget } from "@/lib/app-panel-view";
import { USE_ALL_CHATS_SETTING, USE_ALL_CHATS_SETTING_LABEL } from "@/lib/team-chat-display";
import { ChatWideSettingRow } from "../all-chats/ChatWideSettingRow";
import type { ChatSettingsPageProps } from "../contract";

type Choice = FullMapTarget | typeof USE_ALL_CHATS_SETTING;

const CHOICES: ReadonlyArray<{ value: Choice; label: string }> = [
  { value: USE_ALL_CHATS_SETTING, label: USE_ALL_CHATS_SETTING_LABEL },
  ...FULL_MAP_TARGETS.map((value) => ({ value, label: FULL_MAP_TARGET_LABEL[value] })),
];

/**
 * This chat › Organisation: where the Organisation pop-up's Open full map shows Live arc from this chat (Frank,
 * 2026-11-25: "we need a setting for that in our session/global settings modal"). "Use All chats setting" follows All
 * chats › Display; the preview pane, a pop-out window or a browser tab is this chat's own. Kept on this instance
 * (`lib/app-panel-view.ts`), and the agent can set it on the operator's word.
 */
export default function ThisChatOrganisationPage({ sessionKey, readOnly }: ChatSettingsPageProps) {
  const fullMap = useFullMapOpens();
  const allChats = FULL_MAP_TARGET_LABEL[fullMap.opens?.all ?? "panel"];
  const own = sessionKey ? fullMap.opens?.chats[sessionKey] : undefined;

  return (
    <div data-this-chat-organisation className={SECTION_LIST_CLASS}>
      <ChatWideSettingRow
        title="Open full map in"
        help={`${USE_ALL_CHATS_SETTING_LABEL} follows All chats › Display, which is ${allChats} now. The others are for this chat alone.`}
        control={() => (
          <div className="max-w-full overflow-x-auto scrollbar-none">
            <SegmentedFilter<Choice>
              label="Open full map in"
              value={own ?? USE_ALL_CHATS_SETTING}
              options={CHOICES}
              disabled={readOnly || !sessionKey || !fullMap.opens}
              onChange={(next) => {
                if (!sessionKey) return;
                fullMap.setChat(sessionKey, next === USE_ALL_CHATS_SETTING ? null : next);
              }}
              onCard
            />
          </div>
        )}
      />
    </div>
  );
}

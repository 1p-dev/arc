import { useId, useState } from "react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Switch } from "@/components/ui/switch";
import { readApiKeyWarningDisabled, writeApiKeyWarningDisabled } from "@/lib/api-key-exposure";
import type { ChatSettingsPageProps } from "../contract";
import { ChatAgentPermissions } from "./ChatAgentPermissions";
import { ChatWideSettingRow } from "./ChatWideSettingRow";

/**
 * All chats › Security, the second of Display, Security and Messages (Frank, 2026-11-15: "put security second in the menu").
 * What the chat's agent may run without asking, then the Global settings line and the default for all agents
 * (`ChatAgentPermissions`, which moved here from the notifications panel's foot: "remove it from notifications
 * panel"), and under the line too the warning before sending something that looks like a key (from Messages, where it
 * stood until Security existed; kept in this browser, turned off from the warning's "Don't warn me again", which
 * still does).
 */
export default function AllChatsSecurityPage({ sessionKey, agentId }: ChatSettingsPageProps) {
  const sendingHeading = useId();
  const [warn, setWarn] = useState(() => !readApiKeyWarningDisabled());

  return (
    <div data-all-chats-security className="space-y-10">
      <ChatAgentPermissions sessionKey={sessionKey} agentId={agentId} />

      <section aria-labelledby={sendingHeading} className="space-y-3">
        <SubsectionHeader headingId={sendingHeading} title="Before you send" />
        <div className={SECTION_LIST_CLASS}>
          <ChatWideSettingRow
            title="Warn about keys"
            help="Ask before sending a message that looks like it holds a password, an API key or a private key. In this browser."
            control={(titleId) => (
              <Switch
                aria-labelledby={titleId}
                checked={warn}
                onCheckedChange={(next) => {
                  writeApiKeyWarningDisabled(!next);
                  setWarn(next);
                }}
                data-all-chats-key-warning
              />
            )}
          />
        </div>
      </section>
    </div>
  );
}

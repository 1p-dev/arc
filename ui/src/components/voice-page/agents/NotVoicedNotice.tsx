import { Notice, NoticeText } from "@/components/ui/notice";
import { NOT_VOICED, voiceIsSetHere, type NotVoiced } from "./not-voiced";

/** Why an agent doesn't speak in a chat, and, where its voice can still be set, what that voice is for. */
export function NotVoicedNotice({ reason }: { reason: NotVoiced }) {
  const { icon: Icon, text } = NOT_VOICED[reason];
  return (
    <Notice data-voice-not-voiced={reason}>
      <Icon aria-hidden="true" />
      <NoticeText>
        {text}
        {voiceIsSetHere(reason) ? " Its voice is for replies spoken elsewhere, such as in a messaging app." : ""}
      </NoticeText>
    </Notice>
  );
}

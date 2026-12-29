// The line under the composer of a shared chat (`BelowComposerRow`, on the
// left): who the owner is talking to, and what the other side sees of it.
//
// A chat another instance started is a team chat. The owner of this instance
// talks to their agent in it and the agent's words stay here; the other side
// sees only what the agent sends them, which the transcript draws as team-chat
// cards. The place to say so is where the owner types, at the moment they type.
// The twin of `ExternalAudienceNotice`, which says the opposite about the
// opposite chat, in the same plain muted line and for the same reasons.
//
// TWO CHATS WHERE THE LINE WOULD BE FALSE. A sandboxed agent's chat still
// crosses by the agent's reply, so nothing is said there. And once the runtime
// has refused the owner's message in this chat, its own sentence stands here
// instead, as written: the refusal is the runtime's to word.
import { Users } from "lucide-react";

import { useHostedChat } from "@/components/chat/hosted-chat-context";
import { sharedChatComposerNotice } from "@/lib/a2a-connections";
import { cn } from "@/lib/utils";

export function SharedChatComposerNotice({ className }: { className?: string }) {
  const hosted = useHostedChat();
  if (!hosted) return null;
  if (hosted.ownerRefusal) {
    return (
      <p
        role="alert"
        className={cn("text-xs text-[hsl(var(--tone-warning-fg))]", className)}
        data-shared-chat-refusal="true"
      >
        {hosted.ownerRefusal}
      </p>
    );
  }
  if (hosted.agentSandboxed) return null;
  return (
    <p
      className={cn("flex items-start gap-1.5 text-xs text-muted-foreground", className)}
      data-shared-chat-composer-notice="true"
    >
      <Users className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{sharedChatComposerNotice(hosted.agentName, hosted.otherSideName, hosted.otherSideCount)}</span>
    </p>
  );
}

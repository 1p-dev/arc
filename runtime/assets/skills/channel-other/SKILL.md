---
name: channel-other
description: "The one rule for replying on a messaging channel that has no channel skill of its own (iMessage, Matrix, Google Chat, Zalo): narrate only in [*] progress notes, which Player One removes before the message is sent. The platform force-loads it on such a chat."
metadata:
  player-one:
    emoji: "💬"
    always: false
disable-model-invocation: true
---

# Other Channels

You are replying through a messaging channel, not the web chat.

- Narrate only in `[*]` progress notes, each a few words on its own line before the call it describes. Player One removes every `[*]` line before a message goes to the channel, and the web chat shows them on its progress line. Any other line lands in the chat.

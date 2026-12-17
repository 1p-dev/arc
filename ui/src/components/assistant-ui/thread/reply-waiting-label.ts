import { createContext } from "react";

/**
 * What the running reply's progress line says while the reply has not started: an Inbox entry's reply that waits
 * behind the agent's other work ("Waiting its turn"). Null in a chat, whose line is unchanged. Its own module, not
 * `contexts.ts`, which the apps' chat-thread bundle compiles in: nothing an app loads reads it.
 */
export const ReplyWaitingLabelContext = createContext<string | null>(null);

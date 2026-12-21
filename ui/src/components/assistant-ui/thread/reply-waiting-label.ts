import { createContext } from "react";

/**
 * What the running reply's progress line says while the reply has not started: an Inbox entry's reply that waits
 * behind the agent's other work ("Waiting its turn"). Null in a chat, whose line is unchanged.
 */
export const ReplyWaitingLabelContext = createContext<string | null>(null);

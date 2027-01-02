import { createContext } from "react";

/**
 * What the running reply's progress line says while the reply has not started: an Inbox entry's reply that waits
 * behind the agent's other work ("Waiting its turn"), or a chat waiting on a command-line model another chat is using
 * ("Waiting for another chat"). Null otherwise, whose line is unchanged.
 */
export const ReplyWaitingLabelContext = createContext<string | null>(null);

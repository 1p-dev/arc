/**
 * What a message steered into a running turn carries in front of its words, in the order its own turn would give it: the
 * time, the sender's details, then the message's typed entries. Each part says whether it holds what the sender wrote or
 * sent, or is the runtime's own, so the steer reads a channel contact's parts as it reads their words
 * (`agents/steering.ts`).
 */

import type { SteerPreamblePart } from "../../agents/steering.js";
import { INBOUND_MEDIA_ENTRY_TYPE } from "../media-note.js";
import type { FollowupRun } from "./queue/types.js";

const RUNTIME_TIME_LINE = /^\[system\] time: [^\r\n]*\[\/system\](?=\n\n|$)/;

export function steerPreamble(
  run: Pick<FollowupRun, "inboundSystemContext" | "inboundSystemEntries">,
): SteerPreamblePart[] {
  const context = run.inboundSystemContext ?? "";
  // The runtime writes the time first (`get-reply-run.ts`); what follows holds names and quotes the sender chose.
  const time = context.match(RUNTIME_TIME_LINE)?.[0] ?? "";
  return [
    { text: time, fromSender: false },
    { text: time ? context.slice(time.length + 2) : context, fromSender: true },
    ...(run.inboundSystemEntries ?? []).map((entry) => ({
      text: entry.text,
      fromSender: entry.type === INBOUND_MEDIA_ENTRY_TYPE,
    })),
  ];
}

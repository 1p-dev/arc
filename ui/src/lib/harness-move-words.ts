/**
 * What another computer does to a harness agent's chats, in the words both places that change it use: Admin > Harnesses
 * > Coders and the agent's own Settings > Computer. The runtime decides it: new chats start on the new computer, a
 * running turn is cut (`harnessChangeTightens`), and a chat keeps the computer it started on, so it is refused while
 * the agent runs elsewhere (`boundHarnessTargetConflict` in `runtime/src/agents/agent-harness/bound-target.ts`).
 */

/** A computer's name inside a sentence; none, or `local`, is the one Arc runs on. */
export function computerInWords(machine: string | null): string {
  const name = machine?.trim();
  return name && name !== "local" ? name : "Arc's own computer";
}

/** `from` is the computer in words, or null for an agent that had none set, so no chat of its can be left on one. */
export function chatsLeftBehindNote(agentName: string, from: string | null): string {
  const reply = `A reply ${agentName} is writing now stops.`;
  return from
    ? `${reply} Chats already started on ${from} can't continue unless you move ${agentName} back.`
    : reply;
}

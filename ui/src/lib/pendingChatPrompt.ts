// One-shot handoff for opening a fresh chat pre-filled with a prompt -- e.g. the
// topbar gateway-clients "Explain this to me" button seeds a prompt, starts a
// new chat (resetChat) and navigates to it; the chat composer pops the prompt on
// mount. Module-scoped because the navigation is immediate and in-SPA, so no
// persistence is needed; the value is consumed exactly once.
let pending: string | null = null;

export function setPendingChatPrompt(text: string): void {
  pending = text;
}

/** Returns the pending prompt (if any) and clears it. */
export function takePendingChatPrompt(): string | null {
  const text = pending;
  pending = null;
  return text;
}

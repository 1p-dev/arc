/**
 * The notes section the sign-up welcome writes (`sign-up-welcome.ts`), kept
 * apart from it so the first-run `onboarding_complete` can recognise it
 * without loading the platform client: notes holding nothing but this section
 * still take the first chat's notes, with the section kept after them.
 */

import { listNoteSections } from "../agents/tools/operator-notes.js";

/** The heading of the notes section the sign-up answers become. */
export const SIGN_UP_WELCOME_SECTION = "From their sign-up";

export function noteSectionKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Do the notes have the sign-up section? */
export function hasSignUpWelcomeSection(notes: string): boolean {
  const wanted = noteSectionKey(SIGN_UP_WELCOME_SECTION);
  return listNoteSections(notes).some((heading) => noteSectionKey(heading) === wanted);
}

/** Are the notes the sign-up section and nothing else, so nobody has written them yet? */
export function isOnlySignUpWelcomeNotes(notes: string): boolean {
  const sections = listNoteSections(notes);
  return (
    sections.length === 1 &&
    hasSignUpWelcomeSection(notes) &&
    notes.trimStart().startsWith("#")
  );
}

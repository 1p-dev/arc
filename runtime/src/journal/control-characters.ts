/** Control characters in journal text (`fields.ts`, `headline-field.ts`): one check, shared. */

/**
 * A C0 control, DEL or C1 control in `text`, other than those `keeps` allows.
 * Wider than `hasControlCharacter` in search/ (which stops at DEL) because a C1
 * control such as U+009B is a terminal escape too.
 */
export function hasJournalControlCharacter(text: string, keeps: ReadonlySet<number> = new Set()): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if ((code < 0x20 || (code >= 0x7f && code <= 0x9f)) && !keeps.has(code)) {
      return true;
    }
  }
  return false;
}

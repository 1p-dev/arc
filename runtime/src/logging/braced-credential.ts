/**
 * A quoted value between braces, as JSX writes a prop: `apiKey={"..."}`. Both redactors read it as they read
 * `apiKey="..."`, but only after a name that says credential: a list key or a page token in braces is ordinary code.
 */

const CREDENTIAL_NAME =
  /(?:token|secret|password|passwd|passphrase|passcode|credentials?|(?:api|secret|access|private|signing|encryption|auth|license|master|ssh|deploy|webhook|vault|password)[_-]?key)$/iu;
const PLAIN_TOKEN_NAME = /(?:page|continuation|cursor|max|min|prompt|input|output|total|context)[_-]?token$/iu;

export function saysCredential(name: string): boolean {
  return CREDENTIAL_NAME.test(name) && !PLAIN_TOKEN_NAME.test(name);
}

/** The whole form, for complete text: name, separator, opening, quote, value. Values are those the plain form takes. */
export const BRACED_VALUE_RE =
  /(?<![A-Za-z0-9_])([A-Za-z0-9_]{1,128})(\s{0,16}=\s{0,16})(\{[ \t]{0,16})(["'])([^\s"'\\]+)\4(?=[ \t]{0,16}\})/gu;

/**
 * The quote that opens a braced value at `start`, and where the value begins. Nothing for an object (`{"type": ...}`)
 * or a longer expression. A value cut off by the end of the text counts, since the rest can still come.
 */
export function readBracedQuote(text: string, start: number): { quote: '"' | "'"; valueStart: number } | null {
  const opening = /^\{[ \t]{0,16}(["'])/u.exec(text.slice(start, start + 18));
  if (!opening) {
    return null;
  }
  const quote = opening[1] === '"' ? '"' : "'";
  const valueStart = start + opening[0].length;
  let index = valueStart;
  while (index < text.length && text[index] !== quote) {
    if (text[index] === "\n" || text[index] === "\r") {
      return null;
    }
    index += text[index] === "\\" ? 2 : 1;
  }
  const after = text.slice(index + 1, index + 18).trimStart();
  return after === "" || after.startsWith("}") ? { quote, valueStart } : null;
}

/**
 * Values that read as ordinary text although the name before them ends in
 * "key": a chat's address (`sessionKey`), a map or list `key`, a model's name
 * (`model_key`), or code that only names a credential (`item.apiKey`).
 *
 * Both redactors use it: `logging/redact.ts` for messages and logs, and
 * `infra/exec-output-redaction.ts` for command output. It only ever says that
 * a value is plain. Anything it does not recognize stays for the caller to mask.
 */

const SESSION_KEY_NAME = /^(?:s|[a-z][A-Za-z0-9]*S)essionKey$/u;
const MODEL_KEY_NAME = /^(?:model_key|modelKey|[a-z][A-Za-z0-9]*ModelKey)$/u;
const MAX_WORD_LENGTH = 12;
const MAX_WORDS = 12;

/** Random letters soon hold five consonants in a row; words almost never do. */
const CONSONANT_RUN = /[bcdfghjklmnpqrstvwxz]{5}/iu;
/** What makes a value with spaces an expression (`params.sessionKey ?? null`) and not a passphrase. */
const CODE_PUNCTUATION = /\?\?|\?\.|[A-Za-z_$]\.[A-Za-z_$]|[(){}[\]]|=>/u;
/** Characters allowed in a quoted or plain word-separated value (no `$`, `/`, `?`, `|`, `&`, `\\`, etc.). */
const PLAIN_WORD_VALUE_RE = /^[A-Za-z0-9._:-]+$/u;
/** Characters allowed in an unquoted code expression matched by `CODE_PUNCTUATION`. */
const CODE_EXPR_VALUE_RE = /^[A-Za-z0-9\s._:()?[\]{},;-]+$/u;
/** A model name's part that mixes letters and digits: `4o`, `qwen3`, `70b`, `8x7b`. */
const MODEL_VERSION_PART = /^(?:[a-z]{0,8}\d{1,3}[a-z]?|\d{1,2}x\d{1,3}b)$/u;

/** Letters that read as words, `resolvedSessionKey` included. */
function isWord(segment: string): boolean {
  if (!/^[A-Za-z]+$/u.test(segment) || CONSONANT_RUN.test(segment)) {
    return false;
  }
  const humps = segment.replace(/([a-z])([A-Z])/gu, "$1 $2").split(" ");
  return (
    humps.every((hump) => hump.length <= MAX_WORD_LENGTH && /^(?:[A-Z]{1,4}|[A-Z]?[a-z]+)$/u.test(hump)) &&
    // Mixed-case random text changes case every letter or two; names do not.
    (humps.length === 1 || humps.length <= segment.length / 3)
  );
}

/** Three groups or more of one length: `abcd-efgh-ijkl`. */
function hasEqualGroups(groups: readonly string[]): boolean {
  return groups.length >= 3 && groups.every((group) => group.length === groups[0]?.length);
}

/** Written like a license key: capitals in two groups or more, or groups of one length. */
function isGroupedCode(value: string): boolean {
  const groups = value.split(/[^A-Za-z0-9]+/u).filter(Boolean);
  const capitals = groups.filter((group) => /^[A-Z0-9]*[A-Z][A-Z0-9]*$/u.test(group) && group.length > 1);
  return capitals.length >= 2 || hasEqualGroups(groups);
}

function isPlainWords(value: string, quoted: boolean): boolean {
  if (isGroupedCode(value)) {
    return false;
  }
  const isCodeExpr = !quoted && CODE_PUNCTUATION.test(value);
  if (isCodeExpr) {
    if (!CODE_EXPR_VALUE_RE.test(value.replace(/=>/gu, " "))) {
      return false;
    }
  } else if (!PLAIN_WORD_VALUE_RE.test(value)) {
    return false;
  }
  const segments = value.split(/[^A-Za-z0-9]+/u).filter(Boolean);
  const words = segments.filter((segment) => !/^\d{1,4}$/u.test(segment));
  // Digits only beside words: groups of digits alone are a code.
  return words.length * 2 > segments.length && segments.length <= MAX_WORDS && words.every(isWord);
}

/** `anthropic/claude-opus-5-6`, `gpt-4o`: words, numbers, and at most two parts that read as a version or a size. */
function isModelName(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9._:/-]{1,80}$/u.test(value) || isGroupedCode(value)) {
    return false;
  }
  const parts = value.split(/[._:/-]+/u).filter(Boolean);
  const mixed = parts.filter((part) => !isWord(part) && !/^\d{1,8}$/u.test(part));
  return parts.some(isWord) && mixed.length <= 2 && mixed.every((part) => MODEL_VERSION_PART.test(part));
}

/** Is this the plain value of a field whose name ends in "key" but does not name a credential? */
export function isPlainKeyFieldValue(name: string, value: string, quoted = false): boolean {
  if (name === "key" || SESSION_KEY_NAME.test(name)) {
    return isPlainWords(value, quoted);
  }
  return MODEL_KEY_NAME.test(name) && isModelName(value);
}

/** Code that names a credential without holding one: `settings.apiKey`, `item?.sessionKey`. */
export function isCredentialReference(value: string): boolean {
  if (!/^[A-Za-z_$]+(?:\??\.[A-Za-z_$]+)+$/u.test(value)) {
    return false;
  }
  const parts = value.split(/\??\./u);
  return (
    /(?:key|token|secret|password|passwd|credentials?)$/iu.test(parts.at(-1) ?? "") &&
    parts.every((part) => part.split(/[_$]+/u).filter(Boolean).every(isWord))
  );
}

/**
 * The props that hold a list key or a counter in UI code. Named one by one: any other name ending in "Key" may be a
 * credential's (`recoveryKey`, `stripeKey`), and no list of those is ever complete.
 */
const LIST_KEY_NAMES: ReadonlySet<string> = new Set([
  "key",
  "locationKey",
  "rowKey",
  "itemKey",
  "listKey",
  "groupKey",
  "columnKey",
  "cellKey",
  "tabKey",
  "pageKey",
  "parentKey",
  "sequenceKey",
  "alertStateKey",
  "reloadKey",
  "refreshKey",
  "resetKey",
  "focusKey",
  "fitKey",
  "flashKey",
  "historyKey",
  "busyKey",
]);

const NAME = String.raw`[A-Za-z_$][A-Za-z0-9_$]*`;
/** `row`, `row.id`, `items[0]?.key`, `code!` */
const REFERENCE = String.raw`${NAME}(?:\??\.${NAME}|\[(?:\d{1,3}|${NAME})\])*!?`;
/** `String(row.id)`, `keyOf(row, index)` */
const OPERAND = String.raw`${REFERENCE}(?:\((?:${REFERENCE}(?:, ?${REFERENCE}){0,3})?\))?`;
/** An operand alone, with a fallback (`a ?? b`), or a choice (`a ? b : c`). */
const LIST_KEY_EXPRESSION = new RegExp(String.raw`^${OPERAND}(?: \?\? ${OPERAND}| \? ${OPERAND} : ${OPERAND})?$`, "u");
/** A template that puts an expression into short lower-case text: `${id}-back`. */
const TEMPLATE = /^`((?:[a-z0-9:_-]{0,24}\$\{[^{}`]{1,60}\}){1,4}[a-z0-9:_-]{0,24})`$/u;
const TEMPLATE_VALUE = /\$\{([^{}`]*)\}/gu;
/** What can stand between the braces. No `/`, `=`, `@` or quote, which values are written with. */
const LIST_KEY_CHAR = /[A-Za-z0-9_$ .?!:()[\]{},`-]/u;
const MAX_LIST_KEY_LENGTH = 120;

export type ListKeyReading = { kind: "plain"; end: number } | { kind: "open" } | { kind: "other" };

/** A name in code: words, `runId`, or capitals joined by underscores. Capitals alone may be a code (`ABCDEFGH`). */
function isCodeName(name: string): boolean {
  const parts = name.split(/[_$]+/u).filter(Boolean);
  if (parts.length > 1 && parts.every((part) => /^[A-Z]{2,12}$/u.test(part))) {
    return !hasEqualGroups(parts) && parts.every((part) => isWord(part.toLowerCase()));
  }
  return parts.every((part) => isWord(part) || /^[a-z]{1,12}Id$/u.test(part)) && !/^[A-Z]{2,}$/u.test(name);
}

function isListKeyExpression(body: string): boolean {
  if (!LIST_KEY_EXPRESSION.test(body)) {
    return false;
  }
  const names = body.match(/[A-Za-z_$][A-Za-z0-9_$]*/gu) ?? [];
  return names.length <= MAX_WORDS && names.every(isCodeName);
}

function isListKeyTemplate(body: string): boolean {
  if (!TEMPLATE.test(body)) {
    return false;
  }
  const text = body.replace(TEMPLATE_VALUE, " ").replaceAll("`", " ");
  return (
    [...body.matchAll(TEMPLATE_VALUE)].every(([, value]) => isListKeyExpression(value ?? "")) &&
    text.split(/[^a-z0-9]+/u).every((part) => part === "" || /^\d{1,2}$/u.test(part) || isWord(part))
  );
}

/**
 * A list key's expression, `key={row.id}`: the code that makes the key, not a value. `start` is its opening brace.
 * `plain` gives the place after the closing brace; `open` is one that the next chunk of output still decides.
 */
export function readListKeyExpression(name: string, text: string, start: number): ListKeyReading {
  if (text[start] !== "{" || !(LIST_KEY_NAMES.has(name) || SESSION_KEY_NAME.test(name))) {
    return { kind: "other" };
  }
  let depth = 0;
  const limit = Math.min(text.length, start + MAX_LIST_KEY_LENGTH);
  for (let index = start; index < limit; index += 1) {
    const ch = text[index];
    if (!LIST_KEY_CHAR.test(ch)) {
      return { kind: "other" };
    }
    depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
    if (depth > 0) {
      continue;
    }
    const end = index + 1;
    const body = text.slice(start + 1, index);
    if (!isListKeyExpression(body) && !isListKeyTemplate(body)) {
      return { kind: "other" };
    }
    const after = text.slice(end, end + 2);
    // A slash alone can still become `/>` or a longer value.
    if (after === "" || after === "/") {
      return { kind: "open" };
    }
    return /^(?:[\s>]|\/>)/u.test(after) ? { kind: "plain", end } : { kind: "other" };
  }
  return limit === text.length ? { kind: "open" } : { kind: "other" };
}

const PRINTF_PLACEHOLDERS: readonly string[] = ["%s", '"%s"', "'%s'", String.raw`\"%s\"`].flatMap((form) =>
  ["", String.raw`\n`, String.raw`\r`, String.raw`\r\n`].map((tail) => `${form}${tail}`),
);
const NO_PASSWORD_FLAG_NAME = /(?:^|[_.-])(?:NO[_.-]?PASSW(?:OR)?D|PASSWORDLESS)$/u;
const NO_PASSWORD_FLAG_VALUES: readonly string[] = ["yes", "no", "true", "false", "0", "1"];

/** Exact `%s` placeholder (optionally quoted / newline-escaped), or a streaming prefix when `partial` is set. */
export function isPrintfPlaceholderValue(value: string, partial = false): boolean {
  return partial
    ? value.length > 0 && value.length <= 10 && PRINTF_PLACEHOLDERS.some((item) => item.startsWith(value))
    : PRINTF_PLACEHOLDERS.includes(value);
}

/** Yes/no/true/false/0/1 under a "no password" setting name, or a streaming prefix when `partial` is set. */
export function isNoPasswordFlagValue(name: string, value: string, partial = false): boolean {
  if (!NO_PASSWORD_FLAG_NAME.test(name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toUpperCase())) {
    return false;
  }
  const lower = value.toLowerCase();
  return partial
    ? lower.length > 0 && lower.length <= 5 && NO_PASSWORD_FLAG_VALUES.some((item) => item.startsWith(lower))
    : NO_PASSWORD_FLAG_VALUES.includes(lower);
}

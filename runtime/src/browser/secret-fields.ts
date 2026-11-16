// Which fields hold a secret: password inputs, one-time codes and card numbers.
//
// The AI snapshot prints a field's value after its line
// (`- textbox "Password" [ref=e5]: hunter2`) and says nothing about what kind of
// field it is, so a word match on the label would miss a one-time-code or card
// field with another name or in another language. The answer comes from the
// page instead: the element's own `type` and `autocomplete`.
//
// This is the pure half of the Sidekick extension's masking by ref, copied from
// its twin: sidekick `browser/chromium/src/agent/masking.ts` (SECRET_AUTOCOMPLETE_TOKENS,
// VALUE_ROLES, parseSnapshotValueLine, findSnapshotValueLines, secretFieldProbeInPage).
// Keep the two in step: a token added there is added here. The open task "the same
// masking for the managed browser" reuses this module; the goal loop is its first
// reader, through `POST /secret-fields` (routes/agent.secret-fields.ts).

/** `autocomplete` tokens that name a secret (HTML living standard, 4.10.18.7). */
export const SECRET_AUTOCOMPLETE_TOKENS = [
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
] as const;

/** Refs one probe may ask about: a page with more value fields than this is pathological. */
export const SECRET_FIELDS_MAX_REFS = 200;

/** What the extension prints in place of a secret field's value. */
export const MASKED_VALUE = "[masked]";

/** The roles whose line can carry what a person entered. */
export const VALUE_ROLES: ReadonlySet<string> = new Set(["textbox", "searchbox", "spinbutton", "combobox", "listbox"]);

export type SnapshotValueLine = {
  /** Index into the snapshot's lines. */
  index: number;
  indent: string;
  /** The key exactly as Playwright rendered it, without the leading "- ". */
  key: string;
  role: string;
  /** The node's own ref: `e13`, or `f1e3` inside a frame. */
  ref: string;
  /** The value as Playwright rendered it, or null for a block whose children carry the value. */
  value: string | null;
};

const REF_PATTERN = /\[ref=((?:f\d+)?e\d+)\]/gi;

/** The node's own ref is the last one in the key: a `[ref=` inside an accessible name comes before it. */
function lastRefIn(key: string): string | null {
  REF_PATTERN.lastIndex = 0;
  let found: string | null = null;
  for (;;) {
    const match = REF_PATTERN.exec(key);
    if (!match) {
      return found;
    }
    found = match[1];
  }
}

/**
 * Split one snapshot line into its key and inline value, or recognise it as a
 * block whose children carry the value. Playwright single-quotes a key that
 * would hold `": "` or end in a colon, so an unquoted key never holds the
 * separator and a quoted key ends at its own closing quote. Only lines of the
 * value roles with a ref are returned.
 */
export function parseSnapshotValueLine(line: string, index = 0): SnapshotValueLine | null {
  const opening = /^(\s*)- (.*)$/.exec(line);
  if (!opening) {
    return null;
  }
  const indent = opening[1];
  const rest = opening[2];

  let key: string;
  let value: string | null;
  if (rest.startsWith("'")) {
    let from = 1;
    for (;;) {
      const close = rest.indexOf("'", from);
      if (close === -1) {
        return null;
      }
      if (rest[close + 1] === "'") {
        from = close + 2;
        continue;
      }
      key = rest.slice(0, close + 1);
      const after = rest.slice(close + 1);
      if (after === ":") {
        value = null;
      } else if (after.startsWith(": ")) {
        value = after.slice(2);
      } else {
        return null;
      }
      break;
    }
  } else {
    const separator = rest.indexOf(": ");
    if (separator !== -1) {
      key = rest.slice(0, separator);
      value = rest.slice(separator + 2);
    } else if (rest.endsWith(":")) {
      key = rest.slice(0, -1);
      value = null;
    } else {
      return null;
    }
  }

  const role = /^'?([A-Za-z]+)/.exec(key)?.[1]?.toLowerCase() ?? "";
  if (!VALUE_ROLES.has(role)) {
    return null;
  }
  const ref = lastRefIn(key);
  if (!ref) {
    return null;
  }
  return { index, indent, key, role, ref, value };
}

/** Every line of a snapshot that could carry an entered value. */
export function findSnapshotValueLines(snapshot: string): SnapshotValueLine[] {
  const out: SnapshotValueLine[] = [];
  const lines = snapshot.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseSnapshotValueLine(lines[i], i);
    if (parsed) {
      out.push(parsed);
    }
  }
  return out;
}

/**
 * Asked inside the page, of the one element a ref resolves to. A standalone
 * function because Playwright sends it to the page as source text: it closes
 * over nothing, and the token list is passed in. `null` means there was no
 * element to ask, which the caller treats as a secret.
 */
export function secretFieldProbeInPage(element: Element | null, tokens: string[]): boolean | null {
  if (!element || typeof element.getAttribute !== "function") {
    return null;
  }
  const tag = element.tagName ? element.tagName.toLowerCase() : "";
  const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
  if (tag === "input" && type === "password") {
    return true;
  }
  const autocomplete = (element.getAttribute("autocomplete") ?? "").trim().toLowerCase();
  if (!autocomplete) {
    return false;
  }
  return autocomplete.split(/\s+/).some((token) => tokens.includes(token));
}

/**
 * Asks which snapshot refs are secret fields. `null` answers where the browser
 * masks its own snapshot (the Sidekick extension prints `[masked]` itself).
 * `targetId` is the tab the snapshot was taken of.
 */
export type SecretFieldProbe = (refs: string[], targetId?: string) => Promise<Record<string, boolean | null> | null>;

/**
 * The snapshot with the value of every secret field (password, one-time code,
 * card) replaced by `[masked]`, as the extension does on the person's browser,
 * so that a snapshot handed to a model, or to the agent that called the tool,
 * carries none. Only fields holding a value are asked about, and what the loop
 * typed itself is masked too: this reads the page, not who wrote the value. A
 * field the page cannot be asked about, and every field past the probe's cap,
 * is masked rather than read, and so is every filled field when the probe
 * itself fails: it cannot be shown to be safe.
 */
export async function maskSecretValues(
  snapshot: string,
  probe: SecretFieldProbe,
  targetId?: string,
): Promise<{ snapshot: string; masked: number }> {
  // The existing-session (Chrome MCP) format prints ` value="..."` after the ref and has no route to ask the
  // page: every value of a value role is masked, because none can be shown to be safe.
  const mcp = maskChromeMcpValues(snapshot);
  const result = await maskPlaywrightValues(mcp.snapshot, probe, targetId);
  return { snapshot: result.snapshot, masked: result.masked + mcp.masked };
}

const MCP_VALUE_LINE = new RegExp(
  `^(\\s*- (?:${[...VALUE_ROLES].join("|")})\\b.*?) value="((?:[^"\\\\]|\\\\.)*)"((?: description="(?:[^"\\\\]|\\\\.)*")?)$`,
);

function maskChromeMcpValues(snapshot: string): { snapshot: string; masked: number } {
  let masked = 0;
  const lines = snapshot.split("\n").map((line) => {
    const match = MCP_VALUE_LINE.exec(line);
    if (!match || match[2] === "" || match[2] === MASKED_VALUE) {
      return line;
    }
    masked += 1;
    return `${match[1]} value="${MASKED_VALUE}"${match[3]}`;
  });
  return masked > 0 ? { snapshot: lines.join("\n"), masked } : { snapshot, masked: 0 };
}

async function maskPlaywrightValues(
  snapshot: string,
  probe: SecretFieldProbe,
  targetId?: string,
): Promise<{ snapshot: string; masked: number }> {
  const filled = findSnapshotValueLines(snapshot).filter(
    (line) => line.value !== null && line.value.trim() !== "" && line.value !== MASKED_VALUE,
  );
  if (filled.length === 0) {
    return { snapshot, masked: 0 };
  }
  const refs = [...new Set(filled.map((line) => line.ref))];
  const asked = refs.slice(0, SECRET_FIELDS_MAX_REFS);
  let toMask: Set<string>;
  try {
    const answers = await probe(asked, targetId);
    if (answers === null) {
      return { snapshot, masked: 0 };
    }
    toMask = new Set([...asked.filter((ref) => answers[ref] !== false), ...refs.slice(SECRET_FIELDS_MAX_REFS)]);
  } catch {
    toMask = new Set(refs);
  }
  const hidden = new Map(filled.filter((line) => toMask.has(line.ref)).map((line) => [line.index, line]));
  if (hidden.size === 0) {
    return { snapshot, masked: 0 };
  }
  const lines = snapshot.split("\n");
  for (const [index, line] of hidden) {
    lines[index] = `${line.indent}- ${line.key}: ${MASKED_VALUE}`;
  }
  return { snapshot: lines.join("\n"), masked: hidden.size };
}

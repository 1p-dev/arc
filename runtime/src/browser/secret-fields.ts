// Which fields hold a secret: password inputs, one-time codes and card numbers.
//
// The AI snapshot prints a field's value inline (`- textbox "Password" [ref=e5]: hunter2`),
// as a YAML block when props such as `/placeholder` are present
// (`- textbox "API key" [ref=e5]:\n  - /placeholder: ...\n  - text: <value>`),
// or — when a page derives the accessible name from the value — inside the quoted name
// itself (`- textbox "<value>" [ref=e5]`). The answer always comes from the page: the
// element's own `type` and `autocomplete`, never label-word matching.
//
// The pure half of the Sidekick extension's masking by ref shares SECRET_AUTOCOMPLETE_TOKENS,
// VALUE_ROLES, parseSnapshotValueLine, findSnapshotValueLines, and secretFieldProbeInPage
// with sidekick `browser/chromium/src/agent/masking.ts`. Keep the token list in step.

import {
  blockTextValue,
  containsValueDerivedText,
  findSnapshotFieldBlocks,
  findSnapshotValueLines,
  MASKED_VALUE,
  parseSnapshotValueLine,
  rewriteKeyName,
  scrubTypedText,
  type SnapshotFieldBlock,
  type SnapshotFieldChild,
  type SnapshotValueLine,
  unquoteYamlValue,
  VALUE_ROLES,
} from "./secret-fields.parse.js";

export {
  blockTextValue,
  containsValueDerivedText,
  findSnapshotFieldBlocks,
  findSnapshotValueLines,
  MASKED_VALUE,
  parseSnapshotValueLine,
  rewriteKeyName,
  scrubTypedText,
  type SnapshotFieldBlock,
  type SnapshotFieldChild,
  type SnapshotValueLine,
  unquoteYamlValue,
  VALUE_ROLES,
};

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

/** Snapshot text associated with a ref, checked inside the page against the element's live value. */
export type SecretFieldTextContext = {
  name?: string;
  description?: string;
  placeholder?: string;
};

/**
 * Verdict returned by the page probe for one ref. Carries booleans/null ONLY —
 * never the element's value.
 */
export type SecretFieldVerdict = {
  /** Whether this element is a secret field (`null` when the element could not be asked). */
  secret: boolean | null;
  /** True when the accessible name carries text derived from the secret field's live value. */
  maskName?: boolean;
  /** True when the accessible description carries text derived from the secret field's live value. */
  maskDescription?: boolean;
  /** True when the placeholder carries text derived from the secret field's live value. */
  maskPlaceholder?: boolean;
};

export type SecretFieldProbeAnswer = boolean | null | SecretFieldVerdict;

export type SecretFieldInPageInput = {
  tokens: string[];
  name?: string;
  description?: string;
  placeholder?: string;
};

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
 * Rich in-page probe for one element. Standalone (closes over nothing) so Playwright
 * and CDP can serialize it directly into the page. Checks whether the element is a secret
 * field and whether its rendered accessible name, description, or placeholder carries text
 * derived from its live value. NEVER returns or logs the element's value.
 */
export function inspectSecretFieldInPage(element: Element | null, input: SecretFieldInPageInput): SecretFieldVerdict {
  if (!element || typeof element.getAttribute !== "function") {
    return { secret: null };
  }
  const tag = element.tagName ? element.tagName.toLowerCase() : "";
  const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
  const autocomplete = (element.getAttribute("autocomplete") ?? "").trim().toLowerCase();
  const isSecret =
    (tag === "input" && type === "password") ||
    (autocomplete !== "" && autocomplete.split(/\s+/).some((token) => input.tokens.includes(token)));
  if (!isSecret) {
    return { secret: false };
  }
  let rawValue =
    "value" in element && typeof (element as { value?: unknown }).value === "string"
      ? (element as { value: string }).value
      : "";
  if (!rawValue && (element as { isContentEditable?: boolean }).isContentEditable) {
    rawValue = element.textContent ?? "";
  }
  const val = rawValue.replace(/\s+/g, " ").trim().toLowerCase();
  if (!val) {
    return { secret: true };
  }
  const compactVal = val.replace(/[\s-]+/g, "");
  const leaksValue = (candidate: string | null | undefined): boolean => {
    if (!candidate) {
      return false;
    }
    const text = candidate.replace(/\s+/g, " ").trim().toLowerCase();
    if (!text) {
      return false;
    }
    if (text === val) {
      return true;
    }
    if (val.length >= 4 && text.includes(val)) {
      return true;
    }
    if (val.length >= 6) {
      if (text.includes(val.slice(0, 6)) || text.includes(val.slice(-6))) {
        return true;
      }
      for (let i = 3; i <= val.length - 6; i += 3) {
        if (text.includes(val.slice(i, i + 6))) {
          return true;
        }
      }
      const compactText = text.replace(/[\s-]+/g, "");
      if (compactVal.length >= 6 && compactText.includes(compactVal.slice(0, 6))) {
        return true;
      }
    }
    return false;
  };
  const maskName =
    leaksValue(input.name) ||
    leaksValue(element.getAttribute("aria-label")) ||
    leaksValue(element.getAttribute("title"));
  const maskDescription = leaksValue(input.description) || leaksValue(element.getAttribute("aria-description"));
  const maskPlaceholder = leaksValue(input.placeholder) || leaksValue(element.getAttribute("placeholder"));
  return {
    secret: true,
    ...(maskName ? { maskName: true } : {}),
    ...(maskDescription ? { maskDescription: true } : {}),
    ...(maskPlaceholder ? { maskPlaceholder: true } : {}),
  };
}

/**
 * Asks which snapshot refs are secret fields. `null` answers where the browser
 * masks its own snapshot (the Sidekick extension prints `[masked]` itself).
 * `targetId` is the tab the snapshot was taken of. `texts`, when supplied, lets
 * the page check whether a secret field's rendered name, description or placeholder
 * carries text derived from its live value.
 */
export type SecretFieldProbe = (
  refs: string[],
  targetId?: string,
  texts?: Record<string, SecretFieldTextContext>,
) => Promise<Record<string, SecretFieldProbeAnswer> | null>;

function normalizeVerdict(answer: SecretFieldProbeAnswer | undefined): SecretFieldVerdict {
  if (answer === undefined || answer === null) {
    return { secret: null };
  }
  if (typeof answer === "boolean") {
    return { secret: answer };
  }
  return answer;
}

/**
 * The snapshot with the value (inline or YAML block children) and any value-derived
 * accessible name, description, or placeholder of every secret field (password,
 * one-time code, card) replaced by `[masked]`. Static labels ("API key", "Passwort")
 * remain readable. Fails closed on `null`, probe errors, and refs past the cap.
 */
export async function maskSecretValues(
  snapshot: string,
  probe: SecretFieldProbe,
  targetId?: string,
): Promise<{ snapshot: string; masked: number }> {
  const mcp = maskChromeMcpValues(snapshot);
  const result = await maskPlaywrightValues(mcp.snapshot, probe, targetId);
  return { snapshot: result.snapshot, masked: result.masked + mcp.masked };
}

const MCP_VALUE_LINE = new RegExp(
  `^(\\s*- (?:${[...VALUE_ROLES].join("|")})\\b)(.*?)( value="((?:[^"\\\\]|\\\\.)*)")((?: description="((?:[^"\\\\]|\\\\.)*)")?)$`,
);

function maskChromeMcpValues(snapshot: string): { snapshot: string; masked: number } {
  let masked = 0;
  const lines = snapshot.split("\n").map((line) => {
    const match = MCP_VALUE_LINE.exec(line);
    if (!match || match[4] === "" || match[4] === MASKED_VALUE) {
      return line;
    }
    const rawValue = unquoteYamlValue(`"${match[4]}"`);
    let head = `${match[1]}${match[2]}`;
    const nameMatch = /^(\s*- [A-Za-z]+ )"((?:[^"\\]|\\.)*)"([\s\S]*)$/.exec(head);
    if (nameMatch) {
      const nameText = unquoteYamlValue(`"${nameMatch[2]}"`);
      if (containsValueDerivedText(nameText, rawValue)) {
        head = `${nameMatch[1]}"${MASKED_VALUE}"${nameMatch[3]}`;
      }
    }
    let descPart = match[5] ?? "";
    if (match[6] !== undefined) {
      const descText = unquoteYamlValue(`"${match[6]}"`);
      if (containsValueDerivedText(descText, rawValue)) {
        descPart = ` description="${MASKED_VALUE}"`;
      }
    }
    masked += 1;
    return `${head} value="${MASKED_VALUE}"${descPart}`;
  });
  return masked > 0 ? { snapshot: lines.join("\n"), masked } : { snapshot, masked: 0 };
}

const TYPING_BLOCK_ROLES = new Set(["textbox", "searchbox", "spinbutton"]);

function hasUnmaskedValue(block: SnapshotFieldBlock): boolean {
  if (!block.isBlock) {
    return block.value !== null && block.value.trim() !== "" && block.value !== MASKED_VALUE;
  }
  const hasTextChild = block.children.some(
    (child) => child.kind === "text" && child.text.trim() !== "" && child.text !== MASKED_VALUE,
  );
  if (hasTextChild) {
    return true;
  }
  if (TYPING_BLOCK_ROLES.has(block.role)) {
    return block.children.some((child) => child.kind === "other" && child.text.trim() !== "");
  }
  return false;
}

function placeholderOf(block: SnapshotFieldBlock): string | undefined {
  const found = block.children.find((child) => child.kind === "prop" && child.propName === "placeholder");
  return found && found.text !== "" && found.text !== MASKED_VALUE ? found.text : undefined;
}

function descriptionOf(block: SnapshotFieldBlock): string | undefined {
  const found = block.children.find((child) => child.kind === "prop" && child.propName === "description");
  return found && found.text !== "" && found.text !== MASKED_VALUE ? found.text : undefined;
}

function rawBlockValue(block: SnapshotFieldBlock): string | undefined {
  if (!block.isBlock) {
    if (block.value === null || block.value.trim() === "" || block.value === MASKED_VALUE) {
      return undefined;
    }
    return unquoteYamlValue(block.value);
  }
  const textVal = blockTextValue(block);
  if (textVal && textVal !== MASKED_VALUE) {
    return textVal;
  }
  return undefined;
}

async function maskPlaywrightValues(
  snapshot: string,
  probe: SecretFieldProbe,
  targetId?: string,
): Promise<{ snapshot: string; masked: number }> {
  const blocks = findSnapshotFieldBlocks(snapshot);
  const candidates = blocks.filter(
    (block) =>
      hasUnmaskedValue(block) ||
      (block.name !== null && block.name.trim() !== "" && block.name !== MASKED_VALUE) ||
      placeholderOf(block) !== undefined ||
      descriptionOf(block) !== undefined,
  );
  if (candidates.length === 0) {
    return { snapshot, masked: 0 };
  }
  // Prioritize value-carrying fields ahead of bare named fields so the cap always covers filled inputs first.
  const ordered = [
    ...candidates.filter((block) => hasUnmaskedValue(block)),
    ...candidates.filter((block) => !hasUnmaskedValue(block)),
  ];
  const refs = [...new Set(ordered.map((block) => block.ref))];
  const asked = refs.slice(0, SECRET_FIELDS_MAX_REFS);
  const beyondCap = new Set(refs.slice(SECRET_FIELDS_MAX_REFS));
  const texts: Record<string, SecretFieldTextContext> = {};
  for (const block of ordered) {
    if (!asked.includes(block.ref) || texts[block.ref]) {
      continue;
    }
    const name = block.name && block.name !== MASKED_VALUE ? block.name : undefined;
    const placeholder = placeholderOf(block);
    const description = descriptionOf(block);
    if (name || placeholder || description) {
      texts[block.ref] = {
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        ...(placeholder ? { placeholder } : {}),
      };
    }
  }

  let verdicts: Map<string, SecretFieldVerdict>;
  try {
    const answers = await probe(asked, targetId, Object.keys(texts).length > 0 ? texts : undefined);
    if (answers === null) {
      return { snapshot, masked: 0 };
    }
    verdicts = new Map<string, SecretFieldVerdict>();
    for (const ref of asked) {
      verdicts.set(ref, normalizeVerdict(answers[ref]));
    }
    for (const ref of beyondCap) {
      verdicts.set(ref, { secret: null });
    }
  } catch {
    verdicts = new Map(refs.map((ref) => [ref, { secret: null }]));
  }

  const lines = snapshot.split("\n");
  let masked = 0;

  for (const block of candidates) {
    const verdict = verdicts.get(block.ref) ?? { secret: null };
    if (verdict.secret === false) {
      continue;
    }
    const rawVal = rawBlockValue(block);
    let fieldMasked = false;
    let key = block.key;

    const shouldMaskName =
      block.name !== null &&
      block.name !== MASKED_VALUE &&
      (verdict.maskName === true || (rawVal !== undefined && containsValueDerivedText(block.name, rawVal)));
    if (shouldMaskName) {
      key = rewriteKeyName(key, MASKED_VALUE);
      fieldMasked = true;
    }

    if (!block.isBlock) {
      if (hasUnmaskedValue(block)) {
        lines[block.index] = `${block.indent}- ${key}: ${MASKED_VALUE}`;
        fieldMasked = true;
      } else if (shouldMaskName) {
        lines[block.index] = `${block.indent}- ${key}`;
      }
    } else {
      if (shouldMaskName) {
        lines[block.index] = `${block.indent}- ${key}:`;
      }
      for (const child of block.children) {
        if (child.kind === "text") {
          if (child.text.trim() !== "" && child.text !== MASKED_VALUE) {
            lines[child.index] = `${child.indent}- text: ${MASKED_VALUE}`;
            fieldMasked = true;
          }
          continue;
        }
        if (child.kind === "prop") {
          const isPlaceholder = child.propName === "placeholder";
          const isDescription = child.propName === "description";
          const maskProp =
            child.text !== "" &&
            child.text !== MASKED_VALUE &&
            ((isPlaceholder && verdict.maskPlaceholder === true) ||
              (isDescription && verdict.maskDescription === true) ||
              (rawVal !== undefined && containsValueDerivedText(child.text, rawVal)));
          if (maskProp && child.propName) {
            lines[child.index] = `${child.indent}- /${child.propName}: ${MASKED_VALUE}`;
            fieldMasked = true;
          }
          continue;
        }
        if (TYPING_BLOCK_ROLES.has(block.role) && child.text.trim() !== "") {
          lines[child.index] = `${child.indent}- text: ${MASKED_VALUE}`;
          fieldMasked = true;
        } else if (child.text.includes("[selected]") && verdict.secret === true) {
          lines[child.index] = `${child.indent}- option "${MASKED_VALUE}" [selected]`;
          fieldMasked = true;
        }
      }
    }

    if (fieldMasked) {
      masked += 1;
    }
  }

  return masked > 0 ? { snapshot: lines.join("\n"), masked } : { snapshot, masked: 0 };
}

import YAML from "yaml";

export type ParsedFrontmatter = Record<string, string>;

type ParsedFrontmatterLineEntry = {
  value: string;
  kind: "inline" | "multiline";
  rawInline: string;
};

type ParsedYamlValue = {
  value: string;
  kind: "scalar" | "structured";
};

function stripQuotes(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function coerceYamlFrontmatterValue(value: unknown): ParsedYamlValue | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return {
      value: value.trim(),
      kind: "scalar",
    };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return {
      value: String(value),
      kind: "scalar",
    };
  }
  if (typeof value === "object") {
    try {
      return {
        value: JSON.stringify(value),
        kind: "structured",
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

type YamlFrontmatterResult = { values: Record<string, ParsedYamlValue>; droppedKeys: string[] } | { error: string };

function parseYamlFrontmatter(block: string): YamlFrontmatterResult {
  let parsed: unknown;
  try {
    parsed = YAML.parse(block, { schema: "core" }) as unknown;
  } catch (err) {
    return { error: err instanceof Error ? err.message.split("\n")[0] : String(err) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "front matter is not a key/value mapping" };
  }
  const values: Record<string, ParsedYamlValue> = {};
  const droppedKeys: string[] = [];
  for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key) {
      continue;
    }
    const coerced = coerceYamlFrontmatterValue(value);
    if (!coerced) {
      droppedKeys.push(key);
      continue;
    }
    values[key] = coerced;
  }
  return { values, droppedKeys };
}

function extractMultiLineValue(
  lines: string[],
  startIndex: number,
): {
  value: string;
  linesConsumed: number;
} {
  const valueLines: string[] = [];
  let i = startIndex + 1;

  while (i < lines.length) {
    const line = lines[i];
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("\t")) {
      break;
    }
    valueLines.push(line);
    i += 1;
  }

  const combined = valueLines.join("\n").trim();
  return { value: combined, linesConsumed: i - startIndex };
}

function parseLineFrontmatter(block: string): Record<string, ParsedFrontmatterLineEntry> {
  const result: Record<string, ParsedFrontmatterLineEntry> = {};
  const lines = block.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const match = line.match(/^([\w-]+):\s*(.*)$/);
    if (!match) {
      i += 1;
      continue;
    }

    const key = match[1];
    const inlineValue = match[2].trim();
    if (!key) {
      i += 1;
      continue;
    }

    if (!inlineValue && i + 1 < lines.length) {
      const nextLine = lines[i + 1];
      if (nextLine.startsWith(" ") || nextLine.startsWith("\t")) {
        const { value, linesConsumed } = extractMultiLineValue(lines, i);
        if (value) {
          result[key] = {
            value,
            kind: "multiline",
            rawInline: inlineValue,
          };
        }
        i += linesConsumed;
        continue;
      }
    }

    const value = stripQuotes(inlineValue);
    if (value) {
      result[key] = {
        value,
        kind: "inline",
        rawInline: inlineValue,
      };
    }
    i += 1;
  }

  return result;
}

function lineFrontmatterToPlain(parsed: Record<string, ParsedFrontmatterLineEntry>): ParsedFrontmatter {
  const result: ParsedFrontmatter = {};
  for (const [key, entry] of Object.entries(parsed)) {
    result[key] = entry.value;
  }
  return result;
}

function isYamlBlockScalarIndicator(value: string): boolean {
  return /^[|>][+-]?(\d+)?[+-]?$/.test(value);
}

function shouldPreferInlineLineValue(params: {
  lineEntry: ParsedFrontmatterLineEntry;
  yamlValue: ParsedYamlValue;
}): boolean {
  const { lineEntry, yamlValue } = params;
  if (yamlValue.kind !== "structured") {
    return false;
  }
  if (lineEntry.kind !== "inline") {
    return false;
  }
  if (isYamlBlockScalarIndicator(lineEntry.rawInline)) {
    return false;
  }
  return lineEntry.value.includes(":");
}

function extractFrontmatterBlock(content: string): string | undefined {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.startsWith("---")) {
    return undefined;
  }
  const endIndex = normalized.indexOf("\n---", 3);
  if (endIndex === -1) {
    return undefined;
  }
  return normalized.slice(4, endIndex);
}

/**
 * What the reader made of a front-matter block, and what it had to give up.
 *
 * The reader never throws: a block that is not valid YAML falls through to the
 * line reader, which hands every value back as raw text. A caller that wanted a
 * scalar gets one either way, so the fallback is invisible -- but a structured
 * read of `metadata:` then answers nothing and the settings inside it silently
 * do not apply. `yamlError` is the only place that difference shows.
 */
export type FrontmatterDiagnostics = {
  /** The text between the `---` fences; absent when the file carries no block. */
  block?: string;
  /** The YAML parser's first complaint, when the line reader had to take over. */
  yamlError?: string;
  /** Keys the mapping holds with no value (`always:` and nothing after it). Dropped. */
  droppedKeys: string[];
  /** What `parseFrontmatterBlock` returns for the same content. */
  frontmatter: ParsedFrontmatter;
};

/** `parseFrontmatterBlock`, plus why the answer is what it is. Guards use this. */
export function diagnoseFrontmatterBlock(content: string): FrontmatterDiagnostics {
  const block = extractFrontmatterBlock(content);
  if (!block) {
    return { droppedKeys: [], frontmatter: {} };
  }
  const yamlParsed = parseYamlFrontmatter(block);
  return {
    block,
    ...("error" in yamlParsed ? { yamlError: yamlParsed.error } : {}),
    droppedKeys: "error" in yamlParsed ? [] : yamlParsed.droppedKeys,
    frontmatter: parseFrontmatterBlock(content),
  };
}

export function parseFrontmatterBlock(content: string): ParsedFrontmatter {
  const block = extractFrontmatterBlock(content);
  if (!block) {
    return {};
  }

  const lineParsed = parseLineFrontmatter(block);
  const yamlParsed = parseYamlFrontmatter(block);
  if ("error" in yamlParsed) {
    return lineFrontmatterToPlain(lineParsed);
  }

  const merged: ParsedFrontmatter = {};
  for (const [key, yamlValue] of Object.entries(yamlParsed.values)) {
    merged[key] = yamlValue.value;
    const lineEntry = lineParsed[key];
    if (!lineEntry) {
      continue;
    }
    if (shouldPreferInlineLineValue({ lineEntry, yamlValue })) {
      merged[key] = lineEntry.value;
    }
  }

  for (const [key, lineEntry] of Object.entries(lineParsed)) {
    if (!(key in merged)) {
      merged[key] = lineEntry.value;
    }
  }

  return merged;
}

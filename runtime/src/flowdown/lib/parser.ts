import type {
  ParsedFlow,
  FlowStep,
  FlowInput,
  FlowRequirement,
  FlowAssumption,
  FlowHealingPolicy,
  StepKeywords,
  BodyLine,
  KeywordEntry,
  TriggerDeclaration,
  FlowShape,
} from "./types.js";
import { DEFAULT_FLOW_SHAPE } from "./types.js";

const KNOWN_FLOW_SHAPES: readonly FlowShape[] = ["state-machine", "agent", "llm-stepped"];

/**
 * Read the flow's declared shape from the optional `## Shape` section. The
 * body declares the shape as a single backticked token, e.g. `agent`. Absent
 * or unrecognised → state-machine (the v5 default), so every pre-v6 flow keeps
 * its shape without edits. v6 reuses ONE FLOW.md format across shapes.
 */
function parseShape(body: string): FlowShape {
  for (const m of body.matchAll(/`([a-z-]+)`/gi)) {
    const token = m[1].toLowerCase() as FlowShape;
    if (KNOWN_FLOW_SHAPES.includes(token)) {
      return token;
    }
  }
  return DEFAULT_FLOW_SHAPE;
}

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------

export function parseFlow(content: string, filename?: string): ParsedFlow {
  const lines = content.replace(/\r\n/g, "\n").split("\n");

  // --- Header: # Flow: name ---
  let name = "";
  let headerLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^#\s+Flow:\s+(.+)/);
    if (m) {
      name = m[1].trim();
      headerLine = i;
      break;
    }
  }

  // --- Description: > one-liner immediately after header ---
  let description = "";
  if (headerLine >= 0) {
    for (let i = headerLine + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) {
        continue;
      }
      if (t.startsWith(">")) {
        description = t.replace(/^>\s*/, "").trim();
      }
      break;
    }
  }

  // --- Collect ## sections (not ###) ---
  const sections: { title: string; start: number; end: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]) && !/^###/.test(lines[i])) {
      sections.push({ title: lines[i].replace(/^##\s+/, "").trim(), start: i, end: -1 });
    }
  }
  for (let i = 0; i < sections.length; i++) {
    sections[i].end = i + 1 < sections.length ? sections[i + 1].start - 1 : lines.length - 1;
  }

  const findSection = (pattern: RegExp) => sections.find((s) => pattern.test(s.title));
  const sectionBody = (sec?: { start: number; end: number }) =>
    sec
      ? lines
          .slice(sec.start + 1, sec.end + 1)
          .join("\n")
          .trim()
      : "";

  // --- Description (long form): body of the `## Description` section ---
  // Multi-paragraph plain-English explanation. Separate from the `>`
  // tagline above. Sub-headings (###) are allowed and preserved verbatim
  // — the plan agent pastes this whole block at the top of plan.md, so
  // any structure the author chose stays intact.
  const descriptionSec = findSection(/^Description$/i);
  const descriptionLong = sectionBody(descriptionSec);

  // --- Shape (v6) ---
  const shape = parseShape(sectionBody(findSection(/^Shape$/i)));

  // --- Trigger ---
  const triggerSec = findSection(/^Trigger$/i);
  const trigger = sectionBody(triggerSec);
  const triggerParsed = triggerSec ? parseTriggerBlock(lines, triggerSec.start + 1, triggerSec.end) : { triggers: [] };
  const triggers = triggerParsed.triggers;
  const triggerParseError = triggerParsed.error;

  // --- Inputs ---
  const inputs: FlowInput[] = [];
  const inputsSec = findSection(/^Inputs$/i);
  if (inputsSec) {
    for (let i = inputsSec.start + 1; i <= inputsSec.end; i++) {
      const m = lines[i].match(/^-\s+`([^`]+)`\s*[-\u2013\u2014]\s*(.*)/);
      if (m) {
        inputs.push({ name: m[1].trim(), description: m[2].trim() });
      }
    }
  }

  // --- Requires (capabilities) ---
  // Format: `- \`kind:name\` - description`
  // kind: skill | tool | channel | api | service | ...
  //
  // The parser accepts entries WITH or WITHOUT a description so they
  // always land in flow.requires (preventing C2/C3 false positives).
  // A missing description is caught by linter rule C6 as a hard error
  // rather than silently dropped by the parser.
  const requires: FlowRequirement[] = [];
  const requiresSec = findSection(/^Requires$/i);
  if (requiresSec) {
    for (let i = requiresSec.start + 1; i <= requiresSec.end; i++) {
      // Try with description first: `- \`kind:name\` - description text`
      const mWithDesc = lines[i].match(/^-\s+`([^`]+)`\s*[-\u2013\u2014]\s+(.*)/);
      if (mWithDesc) {
        const id = mWithDesc[1].trim();
        const colonIdx = id.indexOf(":");
        const kind = colonIdx >= 0 ? id.slice(0, colonIdx).trim() : "";
        const name = colonIdx >= 0 ? id.slice(colonIdx + 1).trim() : id;
        requires.push({ id, kind, name, description: mWithDesc[2].trim(), line: i + 1 });
        continue;
      }
      // Fallback: no description, just the backticked id: `- \`kind:name\``
      const mBare = lines[i].match(/^-\s+`([^`]+)`\s*$/);
      if (mBare) {
        const id = mBare[1].trim();
        const colonIdx = id.indexOf(":");
        const kind = colonIdx >= 0 ? id.slice(0, colonIdx).trim() : "";
        const name = colonIdx >= 0 ? id.slice(colonIdx + 1).trim() : id;
        requires.push({ id, kind, name, description: "", line: i + 1 });
      }
    }
  }

  // --- Assumptions ---
  // Format: `- "term" - meaning` (quoted term) or `- \`term\` - meaning`
  const assumptions: FlowAssumption[] = [];
  const assumptionsSec = findSection(/^Assumptions$/i);
  if (assumptionsSec) {
    for (let i = assumptionsSec.start + 1; i <= assumptionsSec.end; i++) {
      // Try quoted: - "term" - meaning
      let m = lines[i].match(/^-\s+"([^"]+)"\s*[-\u2013\u2014]\s*(.*)/);
      if (!m) {
        // Try backticks: - `term` - meaning
        m = lines[i].match(/^-\s+`([^`]+)`\s*[-\u2013\u2014]\s*(.*)/);
      }
      if (m) {
        assumptions.push({ term: m[1].trim(), meaning: m[2].trim(), line: i + 1 });
      }
    }
  }

  // --- Healing policy ---
  const healing = parseHealingPolicy(sectionBody(findSection(/^Healing$/i)));

  // --- Steps ---
  // Step headers are `### Step Name` (no leading "Step N:" prefix).
  // Steps are identified by unique name; execution order is document order.
  const steps: FlowStep[] = [];
  const stepsSec = findSection(/^Steps$/i);
  if (stepsSec) {
    const headers: { name: string; line: number }[] = [];
    for (let i = stepsSec.start + 1; i <= stepsSec.end; i++) {
      const m = lines[i].match(/^###\s+(.+?)\s*$/);
      if (m) {
        headers.push({ name: m[1].trim(), line: i });
      }
    }

    for (let j = 0; j < headers.length; j++) {
      const bodyStart = headers[j].line + 1;
      const bodyEnd = j + 1 < headers.length ? headers[j + 1].line - 1 : stepsSec.end;
      const bodyLines: BodyLine[] = [];
      for (let i = bodyStart; i <= bodyEnd; i++) {
        bodyLines.push({ text: lines[i], lineNum: i + 1 });
      }

      // Extract advisory blockquotes at the top of the step:
      //   > Hint: <free text>
      //   > Skills: `a`, `b`, `c`
      //   > **Notes:** <multi-paragraph extended detail>
      //   >
      //   > (continues across blank blockquote lines until the first
      //   > non-blockquote line)
      // All three are advisory -- the linter extracts them for downstream
      // consumers but does not enforce any rules against them. Hint and
      // Skills are rendered on compact cards; Notes is for the side panel.
      let hint: string | null = null;
      let hintLine: number | null = null;
      const contextSkills: string[] = [];
      let notes: string | null = null;
      let notesLine: number | null = null;

      // Scan linearly so we can capture the multi-line Notes block.
      let inNotes = false;
      const notesParts: string[] = [];
      for (const bl of bodyLines) {
        const t = bl.text.trim();

        if (inNotes) {
          // Continuation: any line starting with `>` is part of the block,
          // EXCEPT another structural directive like `> **ON ERROR:**`,
          // `> **Hint:**`, or `> **ON TIMEOUT:**` which ends the Notes block.
          // A blank `>` line is a paragraph break inside the notes.
          if (/^>\s*$/.test(t)) {
            notesParts.push("");
            continue;
          }
          const isDirective = /^>\s*\*\*(?:ON\s+ERROR|ON\s+TIMEOUT|Hint|Skills):/i.test(t);
          if (!isDirective) {
            const cont = t.match(/^>\s?(.*)$/);
            if (cont) {
              notesParts.push(cont[1]);
              continue;
            }
          }
          // End of the Notes block -- don't consume this line, let the
          // remaining matchers handle it below.
          inNotes = false;
        }

        if (!hint) {
          const m = t.match(/^>\s*(?:\*\*)?Hint:?(?:\*\*)?\s*(.*)/i);
          if (m && m[1].trim()) {
            hint = m[1].trim();
            hintLine = bl.lineNum;
            continue;
          }
        }
        if (contextSkills.length === 0) {
          const m = t.match(/^>\s*(?:\*\*)?Skills:?(?:\*\*)?\s*(.*)/i);
          if (m && m[1].trim()) {
            const list = m[1]
              .split(",")
              .map((s) => s.replace(/`/g, "").trim())
              .filter(Boolean);
            contextSkills.push(...list);
            continue;
          }
        }
        if (notes === null) {
          // Notes requires the bold marker to distinguish from ordinary
          // blockquoted prose. Match `> **Notes:** ...` or `> **Notes:**`
          // (empty first line, continues on subsequent > lines).
          const m = t.match(/^>\s*\*\*Notes:?\*\*:?\s*(.*)/i);
          if (m) {
            notesLine = bl.lineNum;
            notes = ""; // mark as "started"
            inNotes = true;
            if (m[1].trim()) {
              notesParts.push(m[1]);
            }
            continue;
          }
        }
      }
      if (notes !== null) {
        notes =
          notesParts
            .join("\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim() || null;
      }

      steps.push({
        name: headers[j].name,
        index: j,
        body: bodyLines
          .map((l) => l.text)
          .join("\n")
          .trim(),
        bodyLines,
        keywords: scanKeywords(bodyLines),
        lineStart: headers[j].line + 1,
        lineEnd: bodyEnd + 1,
        hint,
        hintLine,
        contextSkills,
        notes,
        notesLine,
      });
    }
  }

  // --- On Flow Error ---
  const onFlowError = sectionBody(findSection(/^On\s+Flow\s+Error$/i));

  // --- Entry Point (optional) ---
  // Direct-invocation contract. Bullet list format:
  //   - `argName` (type, modifier) -- description
  // Optional `> Example call:` blockquote at the end.
  // Parsed bullets convert to JSON Schema in pass1; we just capture
  // the raw lines here so pass1 / EP1 can do the schema build with
  // proper error reporting.
  const entryPointSec = findSection(/^Entry\s+Point$/i);
  let entryPoint: ParsedFlow["entryPoint"];
  if (entryPointSec) {
    const rawBullets: string[] = [];
    let exampleCall = "";
    let inExample = false;
    for (let i = entryPointSec.start + 1; i <= entryPointSec.end; i++) {
      const line = lines[i];
      if (/^>\s/.test(line)) {
        const text = line.replace(/^>\s?/, "");
        if (/^Example\s+call:/i.test(text)) {
          inExample = true;
          continue;
        }
        if (inExample) {
          exampleCall = (exampleCall + "\n" + text).trim();
        }
      } else if (/^-\s+/.test(line)) {
        inExample = false;
        rawBullets.push(line);
      } else if (line.trim() === "" && inExample) {
        // blank line ends the example
        inExample = false;
      }
    }
    entryPoint = {
      inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      exampleCall: exampleCall || undefined,
      rawBullets,
      line: entryPointSec.start + 1,
    };
  }

  return {
    name,
    description,
    descriptionLong,
    shape,
    trigger,
    triggers,
    triggerParseError,
    inputs,
    requires,
    assumptions,
    healing,
    steps,
    onFlowError,
    filename: filename || "",
    lineCount: lines.length,
    ...(entryPoint ? { entryPoint } : {}),
  };
}

function parseHealingPolicy(body: string): FlowHealingPolicy {
  return {
    body,
    safeToFix: extractHealingGuidance(
      body,
      [/^safe\s+to\s+fix$/i, /^safe\s+fixes$/i, /^automated\s+fixes$/i],
      /^(?:safe\s+to\s+fix|safe\s+fixes|automated\s+fixes)\s*:\s*(.*)$/i,
    ),
    warnOperator: extractHealingGuidance(
      body,
      [/^warn\s+operator$/i, /^notify\s+operator$/i, /^operator\s+warning$/i, /^operator\s+notification$/i],
      /^(?:warn\s+operator|notify\s+operator|operator\s+warning|operator\s+notification)\s*:\s*(.*)$/i,
    ),
    notes: extractHealingGuidance(
      body,
      [/^notes$/i, /^healing\s+notes$/i, /^context$/i],
      /^(?:notes|healing\s+notes|context)\s*:\s*(.*)$/i,
    ),
  };
}

function extractHealingGuidance(body: string, headingPatterns: RegExp[], labelPattern: RegExp): string {
  if (!body.trim()) {
    return "";
  }
  const lines = body.split("\n");
  const parts: string[] = [];
  let collecting = false;
  for (const line of lines) {
    const heading = line.match(/^###\s+(.+?)\s*$/);
    if (heading) {
      collecting = headingPatterns.some((pattern) => pattern.test(heading[1].trim()));
      continue;
    }
    if (collecting) {
      parts.push(line);
    }
  }
  const fromHeading = parts.join("\n").trim();
  if (fromHeading) {
    return fromHeading;
  }

  for (const line of lines) {
    const cleaned = line.trim().replace(/^[-*]\s+/, "");
    const label = cleaned.match(labelPattern);
    if (label && label[1]?.trim()) {
      return label[1].trim();
    }
  }
  return "";
}

/**
 * Extract structured trigger declarations from the `## Trigger` section.
 * The contract: authors may place a fenced ```json code block inside
 * `## Trigger` containing an array of objects, each with at minimum
 * `{ "type": "<kind>" }`. Everything outside the block stays prose.
 *
 * Returns either a list of declarations or an error pointing at the
 * line where parsing failed. Prose-only sections return `{ triggers: [] }`.
 */
function parseTriggerBlock(
  lines: string[],
  startLine: number, // inclusive, 0-based, line AFTER the `## Trigger` heading
  endLine: number, // inclusive
): { triggers: TriggerDeclaration[]; error?: { message: string; line: number } } {
  // Find the first fenced `json` code block. We accept ```json or ``` json
  // (some editors inject a space) and ignore case.
  let fenceStart = -1;
  for (let i = startLine; i <= endLine; i++) {
    if (/^\s*```+\s*json\s*$/i.test(lines[i] ?? "")) {
      fenceStart = i;
      break;
    }
  }
  if (fenceStart < 0) {
    return { triggers: [] };
  }

  // Find matching closing fence.
  let fenceEnd = -1;
  for (let i = fenceStart + 1; i <= endLine; i++) {
    if (/^\s*```+\s*$/.test(lines[i] ?? "")) {
      fenceEnd = i;
      break;
    }
  }
  if (fenceEnd < 0) {
    return {
      triggers: [],
      error: { message: "fenced ```json block is not closed", line: fenceStart + 1 },
    };
  }

  const jsonText = lines.slice(fenceStart + 1, fenceEnd).join("\n");
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      triggers: [],
      error: { message: `invalid JSON in ## Trigger: ${msg}`, line: fenceStart + 1 },
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      triggers: [],
      error: { message: "expected a JSON array of trigger declarations", line: fenceStart + 1 },
    };
  }

  const triggers: TriggerDeclaration[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        triggers: [],
        error: {
          message: `trigger #${i + 1}: expected an object with a "type" field`,
          line: fenceStart + 1,
        },
      };
    }
    const rec = item as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    if (!type) {
      return {
        triggers: [],
        error: {
          message: `trigger #${i + 1}: missing required "type" field`,
          line: fenceStart + 1,
        },
      };
    }
    triggers.push({ type, line: fenceStart + 1, raw: rec });
  }

  return { triggers };
}

// ---------------------------------------------------------------------------
// Keyword scanner
// ---------------------------------------------------------------------------

export function scanKeywords(bodyLines: BodyLine[]): StepKeywords {
  const kw: StepKeywords = {
    IF: [],
    ELSE: [],
    ELSE_IF: [],
    GOTO: [],
    RETRY: [],
    STOP: [],
    RETURN: [],
    WAIT: [],
    RUN_FLOW: [],
    RUN_SKILL: [],
    RUN_JOB: [],
    RUN_HELPER: [],
    ASK_OPERATOR: [],
    ON_ERROR: [],
    ON_TIMEOUT: [],
  };

  for (const { text: raw, lineNum } of bodyLines) {
    const rawTrimmed = raw.trim();
    if (!rawTrimmed) {
      continue;
    }
    const indent = raw.search(/\S/);
    if (indent < 0) {
      continue;
    }

    // Normalise: strip markdown prefixes for keyword matching, keep originals for enforcement
    const blockquote = rawTrimmed.startsWith("> ");
    const afterBq = blockquote ? rawTrimmed.slice(2).trim() : rawTrimmed;
    const listItem = afterBq.startsWith("- ");
    const afterList = listItem ? afterBq.slice(2).trim() : afterBq;
    // Strip bold markers for keyword matching
    const trimmed = afterList.replace(/\*\*/g, "");

    // Check if the keyword is bold in the original (before stripping **)
    const isBold = (keyword: string) => {
      const re = new RegExp(`\\*\\*${keyword}\\*\\*`, "i");
      return re.test(afterList);
    };
    const base = { line: lineNum, indent, blockquote, listItem };
    const stripBt = (s: string) => s.replace(/^`|`$/g, ""); // strip backticks from identifiers

    // ---- Branch keywords (mutually exclusive per line) ----
    const elseIfM = trimmed.match(/^(ELSE\s+IF)\s(.+)/i);
    if (elseIfM) {
      kw.ELSE_IF.push({
        ...base,
        text: rawTrimmed,
        condition: elseIfM[2],
        uppercase: /^ELSE\s+IF\s/.test(trimmed),
        bold: /\*\*ELSE\s+IF\*\*/i.test(afterList),
      });
    } else if (/^ELSE\b/i.test(trimmed) && !/^ELSE\s+IF/i.test(trimmed)) {
      kw.ELSE.push({
        ...base,
        text: rawTrimmed,
        uppercase: /^ELSE\b/.test(trimmed),
        bold: isBold("ELSE"),
      });
    } else if (/^IF\s/i.test(trimmed)) {
      const m = trimmed.match(/^IF\s(.+)/i);
      kw.IF.push({
        ...base,
        text: rawTrimmed,
        condition: m ? m[1] : "",
        uppercase: /^IF\s/.test(trimmed),
        bold: isBold("IF"),
      });
    }

    // ---- Error-handler keywords ----
    const onTM = trimmed.match(/^ON\s+TIMEOUT:\s*(.*)/i);
    if (onTM) {
      const tM = onTM[1].match(/after\s+(\d+\s*(?:hours?|minutes?|mins?|days?|seconds?|secs?|weeks?))/i);
      kw.ON_TIMEOUT.push({
        ...base,
        text: rawTrimmed,
        handler: onTM[1],
        time: tM ? tM[1] : null,
        uppercase: /^ON\s+TIMEOUT:/.test(trimmed),
        bold: isBold("ON TIMEOUT:"),
      });
    }
    if (!onTM) {
      const onEM = trimmed.match(/^ON\s+ERROR:\s*(.*)/i);
      if (onEM) {
        kw.ON_ERROR.push({
          ...base,
          text: rawTrimmed,
          handler: onEM[1],
          uppercase: /^ON\s+ERROR:/.test(trimmed),
          bold: isBold("ON ERROR:"),
        });
      }
    }

    // ---- GOTO (anywhere in line, target runs to end of line) ----
    // Match: "GOTO <step name>" where name is everything after GOTO to end of line.
    // Strip trailing punctuation. Ignores an optional "step" prefix (legacy).
    const gotoM = trimmed.match(/GOTO\s+(?:step\s+)?(.+?)\s*[.]?\s*$/i);
    if (gotoM) {
      const target = gotoM[1].trim();
      kw.GOTO.push({
        ...base,
        text: rawTrimmed,
        target,
        uppercase: /\bGOTO\b/.test(trimmed),
        bold: isBold("GOTO"),
      });
    }

    // ---- RETRY (line start) ----
    if (/^RETRY\b/i.test(trimmed)) {
      // Count: prefer `(\d+) times?` pattern, fall back to first number on the line
      const countMatch = trimmed.match(/(\d+)\s*times?/i) ?? trimmed.match(/(\d+)/);
      const maxCount = countMatch ? parseInt(countMatch[1], 10) : null;
      const delayMs = extractRetryDelay(trimmed);
      kw.RETRY.push({
        ...base,
        text: rawTrimmed,
        maxCount,
        delayMs,
        uppercase: /^RETRY\b/.test(trimmed),
        bold: isBold("RETRY"),
      });
    }

    // ---- STOP / RETURN (only in keyword positions, not in English prose) ----
    //
    // Valid positions: start of line (optionally after "- " bullet or "> " quote),
    // or immediately after an IF/ELSE IF/ELSE preamble on the same line. Matching
    // `\bRETURN\b` anywhere produced false-positive Y1 warnings for English uses
    // like "return the value", "the request returns", etc.
    const isHandlerLine = /^ON\s+(ERROR|TIMEOUT):/i.test(trimmed);
    const atKeywordPosition = (kwName: string): RegExpMatchArray | null => {
      // Start of line (after optional bullet/quote markers).
      const startRe = new RegExp(`^\\s*(?:-\\s+)?(?:>\\s+)?(?:\\*\\*)?${kwName}(?:\\*\\*)?\\b`, "i");
      const m1 = trimmed.match(startRe);
      if (m1) {
        return m1;
      }
      // After an IF / ELSE IF / ELSE preamble on the same line.
      const afterBranchRe = new RegExp(
        `\\*\\*(?:IF|ELSE(?:\\s+IF)?|ELSE)\\*\\*[^*\\n]*?(?:,\\s+|\\s+)(?:\\*\\*)?${kwName}(?:\\*\\*)?\\b`,
        "i",
      );
      const m2 = trimmed.match(afterBranchRe);
      if (m2) {
        return m2;
      }
      return null;
    };
    if (!isHandlerLine) {
      // Only treat as a keyword when the author has already signalled intent
      // via bold markup or all-caps. Sentence-cased "Return" / "Stop" at the
      // start of a line is normal English; flagging Y1 on it would pressure
      // the author to over-format prose or force an awkward reword.
      const stopM = atKeywordPosition("STOP");
      if (stopM) {
        const styled = /STOP/.test(stopM[0]) || isBold("STOP");
        if (styled) {
          kw.STOP.push({
            ...base,
            text: rawTrimmed,
            uppercase: /STOP/.test(stopM[0]),
            bold: isBold("STOP"),
          });
        }
      }
      const retM = atKeywordPosition("RETURN");
      if (retM) {
        const styled = /RETURN/.test(retM[0]) || isBold("RETURN");
        if (styled) {
          kw.RETURN.push({
            ...base,
            text: rawTrimmed,
            uppercase: /RETURN/.test(retM[0]),
            bold: isBold("RETURN"),
          });
        }
      }
    }

    // ---- WAIT (line start) ----
    if (/^WAIT\b/i.test(trimmed)) {
      kw.WAIT.push({
        ...base,
        text: rawTrimmed,
        uppercase: /^WAIT\b/.test(trimmed),
        bold: isBold("WAIT"),
      });
    }

    // ---- Delegation keywords (anywhere) ----
    const rfM = trimmed.match(/RUN\s+FLOW:\s*(\S+)/i);
    if (rfM) {
      kw.RUN_FLOW.push({
        ...base,
        text: rawTrimmed,
        target: stripBt(rfM[1]),
        uppercase: /RUN\s+FLOW:/.test(trimmed),
        bold: isBold("RUN FLOW:"),
      });
    }

    const rsM = trimmed.match(/RUN\s+SKILL:\s*(\S+)/i);
    if (rsM) {
      kw.RUN_SKILL.push({
        ...base,
        text: rawTrimmed,
        target: stripBt(rsM[1]),
        uppercase: /RUN\s+SKILL:/.test(trimmed),
        bold: isBold("RUN SKILL:"),
      });
    }

    const rjM = trimmed.match(/RUN\s+JOB:\s*(.*)/i);
    if (rjM) {
      kw.RUN_JOB.push({
        ...base,
        text: rawTrimmed,
        uppercase: /RUN\s+JOB:/.test(trimmed),
        bold: isBold("RUN JOB:"),
      });
    }

    // RUN HELPER: `name` [ (timeout 5m) ]
    const rscM = trimmed.match(/RUN\s+HELPER:\s*(\S+)(?:\s*\(([^)]+)\))?/i);
    if (rscM) {
      kw.RUN_HELPER.push({
        ...base,
        text: rawTrimmed,
        target: stripBt(rscM[1]),
        timeoutMs: extractScriptTimeout(rscM[2]),
        uppercase: /RUN\s+HELPER:/.test(trimmed),
        bold: isBold("RUN HELPER:"),
      });
    }

    const aoM = trimmed.match(/ASK\s+OPERATOR:\s*(.*)/i);
    if (aoM) {
      kw.ASK_OPERATOR.push({
        ...base,
        text: rawTrimmed,
        question: aoM[1],
        uppercase: /ASK\s+OPERATOR:/.test(trimmed),
        bold: isBold("ASK OPERATOR:"),
      });
    }
  }

  return kw;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function toKebabCase(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Extract an optional inter-attempt delay from a RETRY clause body (v1.6).
 * Recognised forms:
 *   - `with a 10-minute gap` / `with a 1 hour delay` / `with a 30-second gap`
 *   - `30 seconds apart` / `10 minutes apart`
 * Units: seconds, minutes, hours.
 * Returns the delay in milliseconds, or null if no delay clause is present.
 */
function extractRetryDelay(text: string): number | null {
  // "with a <N> <unit> gap|delay"
  const withMatch = text.match(/with\s+a?\s*(\d+)[\s-]*(second|minute|hour)s?\s+(?:gap|delay)/i);
  if (withMatch) {
    return retryUnitToMs(parseInt(withMatch[1], 10), withMatch[2]);
  }

  // "<N> <unit>s apart"
  const apartMatch = text.match(/(\d+)[\s-]*(second|minute|hour)s?\s+apart/i);
  if (apartMatch) {
    return retryUnitToMs(parseInt(apartMatch[1], 10), apartMatch[2]);
  }

  return null;
}

function retryUnitToMs(n: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === "second") {
    return n * 1_000;
  }
  if (u === "minute") {
    return n * 60_000;
  }
  if (u === "hour") {
    return n * 3_600_000;
  }
  return 0;
}

/**
 * Extract an optional timeout from a RUN HELPER modifier block.
 * Recognised forms: `timeout 30s`, `timeout 5m`, `timeout 2h`, `timeout 500ms`.
 * Returns milliseconds or null when no timeout clause is present.
 */
function extractScriptTimeout(modifier: string | undefined): number | null {
  if (!modifier) {
    return null;
  }
  const m = modifier.match(/timeout\s+(\d+)\s*(ms|s|m|h)\b/i);
  if (!m) {
    return null;
  }
  const n = parseInt(m[1], 10);
  const u = m[2].toLowerCase();
  if (u === "ms") {
    return n;
  }
  if (u === "s") {
    return n * 1_000;
  }
  if (u === "m") {
    return n * 60_000;
  }
  if (u === "h") {
    return n * 3_600_000;
  }
  return null;
}

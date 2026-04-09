import type { ParsedFlow, FlowStep, FlowInput, StepKeywords, BodyLine, KeywordEntry } from './types.js';

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------

export function parseFlow(content: string, filename?: string): ParsedFlow {
  const lines = content.replace(/\r\n/g, '\n').split('\n');

  // --- Header: # Flow: name ---
  let name = '';
  let headerLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^#\s+Flow:\s+(.+)/);
    if (m) { name = m[1].trim(); headerLine = i; break; }
  }

  // --- Description: > one-liner immediately after header ---
  let description = '';
  if (headerLine >= 0) {
    for (let i = headerLine + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) continue;
      if (t.startsWith('>')) description = t.replace(/^>\s*/, '').trim();
      break;
    }
  }

  // --- Collect ## sections (not ###) ---
  const sections: { title: string; start: number; end: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]) && !/^###/.test(lines[i])) {
      sections.push({ title: lines[i].replace(/^##\s+/, '').trim(), start: i, end: -1 });
    }
  }
  for (let i = 0; i < sections.length; i++) {
    sections[i].end = (i + 1 < sections.length) ? sections[i + 1].start - 1 : lines.length - 1;
  }

  const findSection = (pattern: RegExp) => sections.find(s => pattern.test(s.title));
  const sectionBody = (sec?: { start: number; end: number }) =>
    sec ? lines.slice(sec.start + 1, sec.end + 1).join('\n').trim() : '';

  // --- Trigger ---
  const trigger = sectionBody(findSection(/^Trigger$/i));

  // --- Inputs ---
  const inputs: FlowInput[] = [];
  const inputsSec = findSection(/^Inputs$/i);
  if (inputsSec) {
    for (let i = inputsSec.start + 1; i <= inputsSec.end; i++) {
      const m = lines[i].match(/^-\s+`([^`]+)`\s*[-\u2013\u2014]\s*(.*)/);
      if (m) inputs.push({ name: m[1].trim(), description: m[2].trim() });
    }
  }

  // --- Steps ---
  const steps: FlowStep[] = [];
  const stepsSec = findSection(/^Steps$/i);
  if (stepsSec) {
    const headers: { number: number; name: string; line: number }[] = [];
    for (let i = stepsSec.start + 1; i <= stepsSec.end; i++) {
      const m = lines[i].match(/^###\s+[Ss]tep\s+(\d+):\s*(.*)/);
      if (m) headers.push({ number: parseInt(m[1], 10), name: m[2].trim(), line: i });
    }

    for (let j = 0; j < headers.length; j++) {
      const bodyStart = headers[j].line + 1;
      const bodyEnd = (j + 1 < headers.length) ? headers[j + 1].line - 1 : stepsSec.end;
      const bodyLines: BodyLine[] = [];
      for (let i = bodyStart; i <= bodyEnd; i++) {
        bodyLines.push({ text: lines[i], lineNum: i + 1 });
      }
      steps.push({
        number: headers[j].number,
        name: headers[j].name,
        body: bodyLines.map(l => l.text).join('\n').trim(),
        bodyLines,
        keywords: scanKeywords(bodyLines),
        lineStart: headers[j].line + 1,
        lineEnd: bodyEnd + 1,
      });
    }
  }

  // --- On Flow Error ---
  const onFlowError = sectionBody(findSection(/^On\s+Flow\s+Error$/i));

  return { name, description, trigger, inputs, steps, onFlowError, filename: filename || '', lineCount: lines.length };
}

// ---------------------------------------------------------------------------
// Keyword scanner
// ---------------------------------------------------------------------------

export function scanKeywords(bodyLines: BodyLine[]): StepKeywords {
  const kw: StepKeywords = {
    IF: [], ELSE: [], ELSE_IF: [], GOTO: [], RETRY: [],
    STOP: [], RETURN: [], WAIT: [],
    RUN_FLOW: [], RUN_SKILL: [], RUN_JOB: [],
    ASK_OPERATOR: [], ON_ERROR: [], ON_TIMEOUT: [],
  };

  for (const { text: raw, lineNum } of bodyLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const indent = raw.search(/\S/);
    if (indent < 0) continue;

    // ---- Branch keywords (mutually exclusive per line) ----
    const elseIfM = trimmed.match(/^(ELSE\s+IF)\s(.+)/i);
    if (elseIfM) {
      kw.ELSE_IF.push({ line: lineNum, text: trimmed, indent, condition: elseIfM[2], uppercase: /^ELSE\s+IF\s/.test(trimmed) });
    } else if (/^ELSE\b/i.test(trimmed) && !/^ELSE\s+IF/i.test(trimmed)) {
      kw.ELSE.push({ line: lineNum, text: trimmed, indent, uppercase: /^ELSE\b/.test(trimmed) });
    } else if (/^IF\s/i.test(trimmed)) {
      const m = trimmed.match(/^IF\s(.+)/i);
      kw.IF.push({ line: lineNum, text: trimmed, indent, condition: m ? m[1] : '', uppercase: /^IF\s/.test(trimmed) });
    }

    // ---- Error-handler keywords ----
    const onTM = trimmed.match(/^ON\s+TIMEOUT:\s*(.*)/i);
    if (onTM) {
      const tM = onTM[1].match(/after\s+(\d+\s*(?:hours?|minutes?|mins?|days?|seconds?|secs?|weeks?))/i);
      kw.ON_TIMEOUT.push({ line: lineNum, text: trimmed, indent, handler: onTM[1], time: tM ? tM[1] : null, uppercase: /^ON\s+TIMEOUT:/.test(trimmed) });
    }
    if (!onTM) {
      const onEM = trimmed.match(/^ON\s+ERROR:\s*(.*)/i);
      if (onEM) {
        kw.ON_ERROR.push({ line: lineNum, text: trimmed, indent, handler: onEM[1], uppercase: /^ON\s+ERROR:/.test(trimmed) });
      }
    }

    // ---- GOTO (anywhere in line) ----
    const gotoM = trimmed.match(/GOTO\s+step\s+(\d+)/i);
    if (gotoM) {
      kw.GOTO.push({ line: lineNum, text: trimmed, indent, target: parseInt(gotoM[1], 10), uppercase: /GOTO\s+step/.test(trimmed) });
    }

    // ---- RETRY (line start) ----
    if (/^RETRY\b/i.test(trimmed)) {
      const cM = trimmed.match(/(\d+)/);
      kw.RETRY.push({ line: lineNum, text: trimmed, indent, maxCount: cM ? parseInt(cM[1], 10) : null, uppercase: /^RETRY\b/.test(trimmed) });
    }

    // ---- STOP / RETURN (anywhere, but not on ON ERROR / ON TIMEOUT lines) ----
    const isHandlerLine = /^ON\s+(ERROR|TIMEOUT):/i.test(trimmed);
    if (!isHandlerLine && /\bSTOP\b/i.test(trimmed)) {
      kw.STOP.push({ line: lineNum, text: trimmed, indent, uppercase: /\bSTOP\b/.test(trimmed) });
    }
    if (!isHandlerLine && /\bRETURN\b/i.test(trimmed)) {
      kw.RETURN.push({ line: lineNum, text: trimmed, indent, uppercase: /\bRETURN\b/.test(trimmed) });
    }

    // ---- WAIT (line start) ----
    if (/^WAIT\b/i.test(trimmed)) {
      kw.WAIT.push({ line: lineNum, text: trimmed, indent, uppercase: /^WAIT\b/.test(trimmed) });
    }

    // ---- Delegation keywords (anywhere) ----
    const rfM = trimmed.match(/RUN\s+FLOW:\s*(\S+)/i);
    if (rfM) kw.RUN_FLOW.push({ line: lineNum, text: trimmed, indent, target: rfM[1], uppercase: /RUN\s+FLOW:/.test(trimmed) });

    const rsM = trimmed.match(/RUN\s+SKILL:\s*(\S+)/i);
    if (rsM) kw.RUN_SKILL.push({ line: lineNum, text: trimmed, indent, target: rsM[1], uppercase: /RUN\s+SKILL:/.test(trimmed) });

    const rjM = trimmed.match(/RUN\s+JOB:\s*(.*)/i);
    if (rjM) kw.RUN_JOB.push({ line: lineNum, text: trimmed, indent, uppercase: /RUN\s+JOB:/.test(trimmed) });

    const aoM = trimmed.match(/ASK\s+OPERATOR:\s*(.*)/i);
    if (aoM) kw.ASK_OPERATOR.push({ line: lineNum, text: trimmed, indent, question: aoM[1], uppercase: /ASK\s+OPERATOR:/.test(trimmed) });
  }

  return kw;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function toKebabCase(str: string): string {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

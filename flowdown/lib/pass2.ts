import type { ParsedFlow, LintResult, LintOptions } from './types.js';
import { RULES, RULE_MAP } from './rules.js';

const SYSTEM_PROMPT = `You are a Flowdown linter. You are checking a Flowdown (.flow.md) file for semantic correctness.

You have already been given the results of a structural check. The following
rules have already been verified mechanically - do NOT re-check them:
{PASS1_PASSED}

Your job is to check ONLY these rules:

E5: No step can silently fail. Every failure path must lead to an error
    handler, STOP, or ASK OPERATOR. Check each step - if something goes
    wrong and there's no ON ERROR, does the flow-level On Flow Error
    actually cover this case?

L2: Every decision block (IF/ELSE IF) should have an ELSE clause.
    If one is missing, is it actually a problem? Some IFs are followed
    by continuation that serves as the implicit else. Flag only genuine
    gaps where an unhandled condition could leave the flow in limbo.

L5: No infinite loops. For any GOTO that jumps backward, verify there
    is a real exit condition that will eventually be met. RETRY with a
    max count is fine. But "GOTO step 2" inside an IF that could always
    be true is a problem.

L6: Every branch terminates. Follow each IF/ELSE IF/ELSE path through
    to its end. Does every one reach STOP, RETURN, GOTO to a valid step,
    or fall through to the next sequential step?

L7: Flow terminates. Considering all possible paths through the flow,
    does every path eventually reach STOP or RETURN?

Y2: Natural language uses normal sentence case (not a rule about
    keywords - those are already checked).

For each rule, respond with EXACTLY one line per rule in this format:
  PASS <code>
  FAIL <code> <step if applicable>: <explanation>
  WARN <code> <step if applicable>: <explanation>

Be strict. The purpose of flows is to eliminate ambiguity. If something
is borderline, flag it as a warning.

Respond ONLY with the rule results, one per line. No preamble.`;

export async function runPass2(
  flowContent: string,
  _flow: ParsedFlow,
  pass1Results: LintResult[],
  options: LintOptions = {},
): Promise<LintResult[]> {
  const pass2Rules = RULES.filter(r => r.pass === 2);
  const gatewayUrl = (options.gatewayUrl || process.env.OPENCLAW_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const model = options.model || process.env.OPENCLAW_MODEL || 'default';
  const token = process.env.OPENCLAW_TOKEN || '';

  const passedRules = pass1Results
    .filter(r => r.status === 'pass')
    .map(r => `${r.rule}: ${r.message}`)
    .join('\n');
  const systemPrompt = SYSTEM_PROMPT.replace('{PASS1_PASSED}', passedRules);

  const pass1Summary = pass1Results
    .filter(r => r.status !== 'pass')
    .map(r => `[${r.rule}] ${r.status.toUpperCase()}: ${r.message}`)
    .join('\n') || '(all structural checks passed)';

  const userMessage = `${flowContent}\n\n---\nPass 1 results:\n${pass1Summary}`;

  try {
    const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
        temperature: 0,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Gateway returned ${response.status}: ${body.slice(0, 200)}`);
    }

    const data = await response.json() as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content || '';
    return parsePass2Response(text, pass2Rules);
  } catch (err) {
    return pass2Rules.map(r => ({
      rule: r.code,
      status: 'skip' as const,
      message: `Skipped - ${(err as Error).message}`,
    }));
  }
}

function parsePass2Response(text: string, pass2Rules: typeof RULES): LintResult[] {
  const results: LintResult[] = [];
  const seen = new Set<string>();

  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(PASS|FAIL|WARN)\s+(\w+)\s*(.*)/);
    if (!m) continue;
    const [, verdict, code, rest] = m;
    if (!RULE_MAP[code]) continue;
    seen.add(code);

    const status = verdict === 'PASS' ? 'pass' : verdict === 'FAIL' ? 'error' : 'warning';
    const stepM = rest.match(/^(?:Step\s+)?(\d+):\s*(.*)/i);
    results.push({
      rule: code,
      status,
      message: stepM ? stepM[2].trim() || RULE_MAP[code].description : rest.trim() || RULE_MAP[code].description,
      step: stepM ? parseInt(stepM[1], 10) : null,
      line: null,
    });
  }

  for (const r of pass2Rules) {
    if (!seen.has(r.code))
      results.push({ rule: r.code, status: 'skip', message: 'Not evaluated by LLM' });
  }

  return results;
}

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

L9: Suspension keywords sit at step boundaries. The engine can only
    suspend a run between steps, not inside a step body. So ASK OPERATOR,
    WAIT, and "RETRY with a ... gap" must sit at a real step boundary --
    they must not be reachable only after iterating over multiple items
    inside the same step. For each such keyword, trace the prose that
    precedes it inside the step: is it reached linearly (fine), or is it
    reached after a for-each / "for every" / "process each" loop (fail)?
    If fail: the step needs to be decomposed into a sentinel loop pattern
    (one step pops an item from stepScratchpad, another handles it with
    the suspension keyword at the real boundary, GOTO back to the popper).
    Pass 1 rule L8 catches the obvious cases by keyword scan; you catch
    the ones that hide behind rephrased prose ("go through the list and
    for anything risky, ASK OPERATOR"). If L8 already flagged the step,
    still evaluate L9 -- confirming or disagreeing is useful signal.

C4: Implicit capability needs. Scan each step for actions that require
    tools, skills, or external systems NOT declared in the ## Requires
    section. For example, "check the CRM for an existing record" implies
    a CRM tool. "send an email" implies an email skill. Flag capabilities
    the prose clearly needs but the author forgot to declare. Do NOT
    flag things that are genuinely obvious from the Trigger or Inputs.

C5: Executability. Given the declared ## Requires section (if any), is
    each step actually doable? Would an agent with exactly those tools
    and skills be able to complete every action in the step? Flag steps
    where the declared capabilities are insufficient for what the prose
    asks. If ## Requires is empty, skip this check.

Q1: Ambiguous references. Scan each step for vague or under-specified
    references that would force an agent to ask questions before acting.
    A reference is ambiguous if:
    - It's a noun that could mean several things ("the calendar", "the
      document", "the team")
    - It's an action with an unstated subject ("schedule a meeting" —
      with whom? when?)
    - It's a relative term without a baseline ("soon", "high priority")
    A reference is NOT ambiguous if:
    - It's already declared in ## Inputs, ## Requires, or ## Assumptions
    - The answer is obvious from context (e.g. "the client" when
      \`client\` is an input)
    - It would be obvious to any competent operator in the business
    Report only genuine gaps. Over-flagging is worse than under-flagging.
    Format each: WARN Q1 <step>: <question that needs answering>

Y2: Natural language uses normal sentence case (not a rule about
    keywords - those are already checked).

For each rule, respond with EXACTLY one line per rule in this format:
  PASS <code>
  FAIL <code> <step if applicable>: <explanation>
  WARN <code> <step if applicable>: <explanation>

You may produce multiple lines for C4, C5, and Q1 if there are multiple
distinct findings. For the other rules, produce exactly one line.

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

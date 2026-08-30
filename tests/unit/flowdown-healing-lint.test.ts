import { describe, expect, it } from "vitest";
import { parseFlow } from "../../easyclaw/src/flowdown/lib/parser.js";
import { runPass1 } from "../../easyclaw/src/flowdown/lib/pass1.js";

function baseFlow(extraSections: string): string {
  return `# Flow: healing-test

> Tests healing policy linting.

## Trigger
Manual run.

## Requires
- \`channel:operator\` - human escalation path.

${extraSections}

## Steps

### Do work
Do the work.

**RETURN** done

## On Flow Error
Notify the operator and **STOP**
`;
}

function ruleStatuses(source: string): Record<string, string> {
  const flow = parseFlow(source, "FLOW.md");
  return Object.fromEntries(runPass1(flow).map((result) => [result.rule, result.status]));
}

describe("Flowdown healing policy linting", () => {
  it("requires a Healing section", () => {
    const statuses = ruleStatuses(baseFlow(""));
    expect(statuses.H1).toBe("error");
    expect(statuses.H2).toBe("error");
    expect(statuses.H3).toBe("error");
    expect(statuses.H4).toBe("error");
  });

  it("requires safe-to-fix, operator warning, and notes guidance", () => {
    const statuses = ruleStatuses(baseFlow(`## Healing
This flow can be healed for generated-code defects only.

### Safe to fix
- Repair logging and generated JavaScript bugs that preserve the process.
`));
    expect(statuses.H1).toBe("pass");
    expect(statuses.H2).toBe("pass");
    expect(statuses.H3).toBe("error");
    expect(statuses.H4).toBe("error");
  });

  it("passes a complete Healing policy", () => {
    const statuses = ruleStatuses(baseFlow(`## Healing
This flow can be healed only when the source process remains unchanged.

### Safe to fix
- Repair generated-code defects that preserve the source flow.

### Warn operator
- Warn before changing approvals, outputs, or recipients.

### Notes
Use recent run events and the compile report to decide what happened.
`));
    expect(statuses.H1).toBe("pass");
    expect(statuses.H2).toBe("pass");
    expect(statuses.H3).toBe("pass");
    expect(statuses.H4).toBe("pass");
  });
});

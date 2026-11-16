// One line on Admin > Communications > Phone lines: what the line is on the
// left as a short list of facts (its numbers, the operator's, where callers'
// words go, its number rules, the masked key, the control recipe and the two
// URLs to copy into the provider), and its Test, Edit and Remove on the right.
// The row is drawn the way a webhook's is on the Webhooks page, its sibling.

import type { ReactNode } from "react";
import { CheckCircle2, Loader2, Pencil, Stethoscope, Trash2, XCircle } from "lucide-react";
import { CopyableAddress } from "@/components/communications/CopyableAddress";
import { StateChip } from "@/components/communications/StateChip";
import {
  COMMS_ROW_ACTIONS_CLASS,
  COMMS_ROW_BUTTON_CLASS,
  COMMS_ROW_CLASS,
} from "@/components/communications/communications-classes";
import { Button } from "@/components/ui/button";
import {
  describeBindingChat,
  describeCallerChats,
  phoneLineLabel,
  type PhoneLineSummary,
  type PhoneLineTestResult,
} from "@/lib/phone-lines";

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-[9rem_minmax(0,1fr)] sm:items-baseline">
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </div>
  );
}

function Numbers({ numbers, none }: { numbers: readonly string[]; none: string }) {
  return numbers.length > 0 ? <span translate="no">{numbers.join(", ")}</span> : <span className="text-muted-foreground">{none}</span>;
}

/** The test's verdict under the line: one sentence, then each check with its own. */
function TestResults({ line, result }: { line: PhoneLineSummary; result: PhoneLineTestResult }) {
  const failed = result.checks.filter((check) => !check.ok).length;
  return (
    <div
      className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_55%,hsl(var(--card)))] px-3 py-2.5"
      data-phone-line-test={line.lineId}
    >
      <p className="text-xs font-medium text-foreground">
        {result.ok ? "Everything on this instance checks out." : `${failed} of ${result.checks.length} checks failed.`}
      </p>
      <ul aria-label={`Test results for ${phoneLineLabel(line)}`} className="mt-1.5 space-y-1">
        {result.checks.map((check) => (
          <li key={check.check} className="flex items-start gap-1.5 text-xs">
            {check.ok ? (
              <CheckCircle2 aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[hsl(var(--tone-success-fg))]" />
            ) : (
              <XCircle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
            )}
            <span className="min-w-0">
              <span className="sr-only">{check.ok ? "Passed:" : "Failed:"} </span>
              <span className="font-medium text-foreground">{check.check}</span>
              <span className="text-muted-foreground"> · {check.detail}</span>
            </span>
          </li>
        ))}
      </ul>
      {result.ok && result.note && <p className="mt-1.5 text-xs text-muted-foreground">{result.note}</p>}
    </div>
  );
}

export function PhoneLineRow({
  line,
  test,
  testing,
  removing,
  onTest,
  onEdit,
  onRemove,
}: {
  line: PhoneLineSummary;
  test?: PhoneLineTestResult;
  testing: boolean;
  removing: boolean;
  onTest: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const label = phoneLineLabel(line);
  return (
    <li data-phone-line={line.lineId} className={COMMS_ROW_CLASS}>
      <div className="min-w-0 space-y-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="min-w-0 break-all text-sm font-semibold text-foreground">{label}</h3>
            {line.status === "re-register" ? (
              <StateChip tone="danger" dot>
                Needs re-registering
              </StateChip>
            ) : (
              <StateChip tone="success" dot>
                Ready
              </StateChip>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {line.provider} · answered by agent {line.agentId}
            {line.mode !== "brain" ? ` · ${line.mode}` : ""}
          </p>
          {line.status === "re-register" && line.reason ? <p className="text-xs text-destructive">{line.reason}</p> : null}
        </div>

        <dl className="space-y-1.5 text-xs">
          <Fact term="Line numbers">
            <Numbers numbers={line.numbers} none="No number recorded" />
          </Fact>
          <Fact term="Your numbers">
            <Numbers numbers={line.operatorNumbers} none="None" />
          </Fact>
          <Fact term="Callers">{describeCallerChats(line.callerChats)}</Fact>
          {line.bindings.length > 0 ? (
            <Fact term="Number rules">
              <ul className="space-y-0.5">
                {line.bindings.map((binding) => (
                  <li key={binding.number}>
                    <span translate="no">{binding.number}</span> to {describeBindingChat(binding.chat)}
                  </li>
                ))}
              </ul>
            </Fact>
          ) : null}
          <Fact term="Key">
            <code className="font-mono" translate="no">{line.keyPrefix}</code>
          </Fact>
          <Fact term="Live control">
            {line.controlActions.length > 0 ? (
              line.controlActions.join(", ")
            ) : (
              <span className="text-muted-foreground">No control recipe, so the call cannot be driven from here</span>
            )}
          </Fact>
          {line.flushToken ? (
            <Fact term="Flush token">
              <code className="font-mono" translate="no">{line.flushToken}</code>
            </Fact>
          ) : null}
          {line.modelUrl && line.webhookUrl ? (
            <>
              <Fact term="Model URL">
                <CopyableAddress address={line.modelUrl} copyWhat="Model URL" />
              </Fact>
              <Fact term="Webhook URL">
                <CopyableAddress address={line.webhookUrl} copyWhat="Webhook URL" />
              </Fact>
            </>
          ) : (
            <Fact term="URLs">
              <span className="text-muted-foreground">
                This instance has no public address, so the line has no model or webhook URL to hand out.
              </span>
            </Fact>
          )}
        </dl>

        {test ? <TestResults line={line} result={test} /> : null}
      </div>

      <div className={COMMS_ROW_ACTIONS_CLASS}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={COMMS_ROW_BUTTON_CLASS}
          onClick={onTest}
          disabled={testing}
          title="Check the line's plumbing on this instance"
        >
          {testing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Stethoscope className="h-4 w-4" aria-hidden="true" />}
          {testing ? "Testing…" : "Test"}
          <span className="sr-only"> {label}</span>
        </Button>
        <Button type="button" variant="outline" size="sm" className={COMMS_ROW_BUTTON_CLASS} onClick={onEdit}>
          <Pencil className="h-4 w-4" aria-hidden="true" />
          Edit<span className="sr-only"> {label}</span>
        </Button>
        <Button type="button" variant="outline" size="sm" className={COMMS_ROW_BUTTON_CLASS} onClick={onRemove} disabled={removing}>
          <Trash2 className="h-4 w-4" aria-hidden="true" />
          Remove<span className="sr-only"> {label}</span>
        </Button>
      </div>
    </li>
  );
}

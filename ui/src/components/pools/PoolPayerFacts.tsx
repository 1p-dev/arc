import { cn } from "@/lib/utils";

/**
 * What a pool change means for who pays, as one small table: the pool, who pays for it, what the project allows
 * without asking and what the change covers. The one drawing of those facts, used by the dialog an operator's own pick
 * outside the project raises (`CrossPayerPoolDialog`) and by the card an agent's ask raises
 * (`PermissionRequestCard`'s `pool-assign`), so the same yes reads word for word the same wherever it is asked.
 */
export type PoolPayerFactsProps = {
  poolName: string;
  /** Who pays, in the runtime's words (`describePoolPayer`). */
  payerSummary: string | null;
  /** The pools the project allows without asking, by name; left out when not known. */
  projectAllows?: readonly string[];
  /** When the pick is outside more than one project: what each allows, one line each (it replaces `projectAllows`). */
  projectAllowsBy?: ReadonlyArray<{ project: string; allows: readonly string[] }>;
  /** What the change covers ("This chat and helpers it starts"). */
  appliesTo: string;
  className?: string;
};

function Fact({
  term,
  children,
  lines,
  testId,
}: {
  term: string;
  children?: string;
  /** Several lines, one under another, where a single value would run on. */
  lines?: readonly string[];
  testId: string;
}) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 py-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
      <dt className="text-muted-foreground">{term}</dt>
      <dd data-pool-fact={testId} className="min-w-0 break-words text-foreground">
        {lines ? lines.map((line) => <span key={line} className="block">{line}</span>) : children}
      </dd>
    </div>
  );
}

export function PoolPayerFacts({
  poolName,
  payerSummary,
  projectAllows,
  projectAllowsBy,
  appliesTo,
  className,
}: PoolPayerFactsProps) {
  return (
    <dl data-pool-payer-facts className={cn("rounded-[12px] bg-muted px-3.5 py-2", className)}>
      <Fact term="Account pool" testId="pool">
        {poolName}
      </Fact>
      {payerSummary ? (
        <Fact term="Paid by" testId="payer">
          {payerSummary}
        </Fact>
      ) : null}
      {projectAllowsBy && projectAllowsBy.length > 1 ? (
        <Fact term="Projects allow" testId="allows" lines={projectAllowsBy.map((entry) => `${entry.project}: ${entry.allows.join(", ")}`)} />
      ) : projectAllows && projectAllows.length > 0 ? (
        // "Project allows", not the project's name: the question's title already names it, and a long name wraps the column.
        <Fact term="Project allows" testId="allows">
          {projectAllows.join(", ")}
        </Fact>
      ) : null}
      <Fact term="Applies to" testId="applies-to">
        {appliesTo}
      </Fact>
    </dl>
  );
}

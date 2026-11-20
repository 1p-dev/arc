import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { AccountSpace, MemoryAccess, MemoryAccount, MemorySpaceLevel } from "@/gateway/memoryAccountsApi";
import {
  MEMORY_ACCESS_WORDS,
  REPOSITORY_SEARCH_LINE,
  memoryAccessLine,
  memoryPayerLine,
  repositoryBranchWords,
  repositoryName,
} from "@/lib/memory-providers";
import { spaceLevelWords, updateReason } from "@/lib/memory-space-level";
import { cn } from "@/lib/utils";

/** What the account's provider is, as far as choosing a space and its access needs. */
export type ChoosingAccount = Pick<MemoryAccount, "takesSaves" | "savesFromAgents" | "providerName">;

/**
 * One account space as a person chooses it, in the Connect a memory sheet and the
 * Add an account dialog's spaces step: its title, its summary, and under them
 * who owns it, the level this instance holds and, for an account that bills,
 * who pays. A project that indexes a git repository says which, and that it
 * connects as a repository space searched only when asked for.
 */
export function SpaceDescription({ space, billable }: { space: AccountSpace; billable: boolean }) {
  const level = spaceLevelWords(space);
  const facts = [
    space.owner,
    level ? `Level held: ${level}` : null,
    billable ? memoryPayerLine(space.payer) : null,
    space.id,
  ].filter(Boolean);
  return (
    <span className="min-w-0 flex-1">
      <span className="block text-sm font-medium text-foreground">{space.title}</span>
      {space.summary ? (
        <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">{space.summary}</span>
      ) : null}
      <span className="mt-0.5 block text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{facts.join(" · ")}</span>
      {space.repository ? (
        <span className="mt-0.5 block text-[11px] text-muted-foreground [overflow-wrap:anywhere]" data-space-repository>
          Repository {repositoryName(space.repository)} on {repositoryBranchWords(space.repository)}.{" "}
          {REPOSITORY_SEARCH_LINE}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Use, or Use and update. "Use and update" is open only where the provider
 * takes saves and the level this instance holds on the space allows them
 * (`updateReason`); otherwise it is disabled and says why.
 */
export function AccessChoices({
  value,
  onChange,
  account,
  level,
  name,
}: {
  value: MemoryAccess;
  onChange: (next: MemoryAccess) => void;
  account: ChoosingAccount;
  level?: MemorySpaceLevel;
  name?: string;
}) {
  const reason = updateReason(account, level);
  return (
    <RadioGroup name={name} value={value} onValueChange={(next) => onChange(next as MemoryAccess)} className="space-y-1.5">
      {(["use", "update"] as const).map((choice) => {
        const unavailable = choice === "update" && reason !== null;
        return (
          <Label
            key={choice}
            className={cn(
              "flex min-h-11 items-start gap-3 rounded-xl border border-border p-3 font-normal",
              unavailable ? "cursor-not-allowed opacity-60" : "cursor-pointer",
              value === choice && "border-primary/50 bg-primary/5",
            )}
          >
            <RadioGroupItem value={choice} disabled={unavailable} className="mt-0.5" />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-foreground">{MEMORY_ACCESS_WORDS[choice]}</span>
              <span className="block text-xs text-muted-foreground">
                {unavailable ? reason : memoryAccessLine(choice, account)}
              </span>
            </span>
          </Label>
        );
      })}
    </RadioGroup>
  );
}

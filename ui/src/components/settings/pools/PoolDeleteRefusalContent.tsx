import {
  ArrowRight,
  Bot,
  CircleDot,
  CircleUser,
  FolderKanban,
  KeyRound,
  MessageSquare,
  SquareCode,
} from "lucide-react";
import {
  isValidHarnessName,
  splitPoolDeleteRefusalUsers,
  type KnownPoolDeleteRefusalUserKind,
  type PoolDeleteRefusal,
  type PoolDeleteRefusalUser,
} from "@/lib/pool-delete-refusal";
import { PROJECT_ADVANCED_ROUTE } from "@/lib/project-routes";
import { cn } from "@/lib/utils";
import { HARNESSES_TAB_PATH, harnessPath } from "@/pages/admin/harnesses/model";
import { RowLink } from "./PoolUsedBySection";

export type {
  KnownPoolDeleteRefusalUserKind,
  PoolDeleteRefusal,
  PoolDeleteRefusalUser,
  PoolDeleteRefusalUserKind,
} from "@/lib/pool-delete-refusal";

type UsedByRefusalKind = Exclude<KnownPoolDeleteRefusalUserKind, "account">;

const USED_BY_GROUP_ORDER: readonly UsedByRefusalKind[] = [
  "project",
  "agent",
  "harness",
  "session",
  "apiKey",
];

const KNOWN_USED_BY_KINDS: ReadonlySet<string> = new Set(USED_BY_GROUP_ORDER);

const USED_BY_GROUP_LABELS: Record<UsedByRefusalKind, string> = {
  project: "Projects",
  agent: "Agents",
  harness: "Harnesses",
  session: "Sessions",
  apiKey: "API keys",
};

function RefusalUserRow({
  user,
  onSelectProject,
  onNavigate,
}: {
  user: PoolDeleteRefusalUser;
  onSelectProject?: (projectId: string) => void;
  onNavigate?: () => void;
}) {
  if (user.kind === "project") {
    return (
      <RowLink
        to={PROJECT_ADVANCED_ROUTE}
        onClick={() => {
          onSelectProject?.(user.id);
          onNavigate?.();
        }}
        dataAttr={{ "data-pool-refusal-user": `project:${user.id}` }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <FolderKanban className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground">{user.name}</span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-muted-foreground">
          Project settings
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </RowLink>
    );
  }

  if (user.kind === "agent") {
    return (
      <RowLink
        to={`/agents/${encodeURIComponent(user.id)}/settings/models`}
        onClick={onNavigate}
        dataAttr={{ "data-pool-refusal-user": `agent:${user.id}` }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <Bot className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground">{user.name}</span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-muted-foreground">
          Agent settings
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </RowLink>
    );
  }

  if (user.kind === "harness") {
    const target = isValidHarnessName(user.id) ? harnessPath(user.id) : HARNESSES_TAB_PATH;
    return (
      <RowLink
        to={target}
        onClick={onNavigate}
        dataAttr={{ "data-pool-refusal-user": `harness:${user.id}` }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <SquareCode className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground">{user.name}</span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-muted-foreground">
          Harnesses
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </RowLink>
    );
  }

  if (user.kind === "apiKey") {
    return (
      <RowLink
        to="/admin/api-keys"
        onClick={onNavigate}
        dataAttr={{ "data-pool-refusal-user": `apiKey:${user.id}` }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground">{user.name}</span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-muted-foreground">
          API keys
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </RowLink>
    );
  }

  if (user.kind === "session") {
    return (
      <div
        className="flex w-full items-center justify-between gap-3 rounded-lg px-2 py-2.5 text-left [@media(pointer:coarse)]:min-h-11"
        data-pool-refusal-user={`session:${user.id}`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <MessageSquare className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground">{user.name}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex w-full items-center justify-between gap-3 rounded-lg px-2 py-2.5 text-left [@media(pointer:coarse)]:min-h-11"
      data-pool-refusal-user={`${user.kind}:${user.id}`}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <CircleDot className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate text-sm font-medium text-foreground">{user.name}</span>
      </div>
    </div>
  );
}

/**
 * Renders the refusal details for `pools.delete` `pool_in_use`:
 * - Grouped rows for projects, agents, harnesses, sessions, API keys and any other kinds still using the pool.
 * - Separate refusal lines for accounts that exist only in this pool, opening that account's window.
 */
export function PoolDeleteRefusalList({
  refusal,
  onSelectProject,
  onOpenAccount,
  onNavigate,
}: {
  refusal: PoolDeleteRefusal;
  onSelectProject?: (projectId: string) => void;
  onOpenAccount?: (accountId: string) => void;
  onNavigate?: () => void;
}) {
  const { usedBy, onlyInPoolAccounts } = splitPoolDeleteRefusalUsers(refusal.users);
  const groups: Array<{ kind: string; label: string; items: PoolDeleteRefusalUser[] }> =
    USED_BY_GROUP_ORDER.map((kind) => ({
      kind,
      label: USED_BY_GROUP_LABELS[kind],
      items: usedBy.filter((u) => u.kind === kind),
    })).filter((g) => g.items.length > 0);

  const otherItems = usedBy.filter((u) => !KNOWN_USED_BY_KINDS.has(u.kind));
  if (otherItems.length > 0) {
    groups.push({ kind: "other", label: "Other", items: otherItems });
  }

  return (
    <div className="space-y-3">
      {groups.length > 0 ? (
        <div className="space-y-3" data-pool-delete-refusal-list>
          {groups.map((group) => (
            <div key={group.kind} className="space-y-1" data-pool-refusal-group={group.kind}>
              <p className="px-2 text-xs font-medium text-muted-foreground">{group.label}</p>
              <div className="divide-y divide-border/60">
                {group.items.map((user) => (
                  <RefusalUserRow
                    key={`${user.kind}:${user.id}`}
                    user={user}
                    onSelectProject={onSelectProject}
                    onNavigate={onNavigate}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {onlyInPoolAccounts.length > 0 ? (
        <div
          className={cn(
            "divide-y divide-border/60",
            groups.length > 0 && "border-t border-border/60 pt-2",
          )}
          data-pool-delete-refusal-accounts
        >
          {onlyInPoolAccounts.map((account) => (
            <RowLink
              key={`account:${account.id}`}
              to={`/admin/accounts?account=${encodeURIComponent(account.id)}`}
              onClick={(event) => {
                if (onOpenAccount) {
                  event.preventDefault();
                  onNavigate?.();
                  onOpenAccount(account.id);
                } else {
                  onNavigate?.();
                }
              }}
              dataAttr={{ "data-pool-refusal-account": account.id }}
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <CircleUser
                  className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span className="text-sm leading-snug text-foreground">
                  <span className="font-medium">{account.name}</span>{" "}
                  <span className="text-muted-foreground">
                    is only in this pool: add it to another pool or disconnect it first.
                  </span>
                </span>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-muted-foreground">
                Accounts
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            </RowLink>
          ))}
        </div>
      ) : null}
    </div>
  );
}

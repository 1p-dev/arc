import { Link as RouterLink } from "react-router-dom";
import { Loader2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { Button } from "@/components/ui/button";
import { agentCardPath } from "@/lib/agentCard";

/**
 * One line on where what the files do not hold is kept: the agent's name,
 * picture and emoji on its own contact card (renaming the card renames the
 * agent), and what agents know about the operator on the operator's card,
 * where the User tab used to be. Either half drops out when it does not apply.
 */
export function ContactCardsLine({ agentContactId, operatorCardPath }: { agentContactId?: string; operatorCardPath: string | null }) {
  const linkClass = "font-medium text-foreground underline underline-offset-4 hover:text-primary";
  if (!agentContactId && !operatorCardPath) return null;
  const agentCard = agentContactId ? (
    <RouterLink to={agentCardPath(agentContactId)} className={linkClass} data-agent-card-link={agentContactId}>
      its contact card
    </RouterLink>
  ) : null;
  const operatorCard = operatorCardPath ? (
    <RouterLink to={operatorCardPath} className={linkClass}>your contact card</RouterLink>
  ) : null;
  return (
    <p className="text-xs text-muted-foreground" data-operator-notes-link={operatorCard ? "true" : undefined}>
      {agentCard && operatorCard ? (
        <>Its name, picture and emoji are kept on {agentCard}, and notes about you on {operatorCard}.</>
      ) : agentCard ? (
        <>Its name, picture and emoji are kept on {agentCard}.</>
      ) : (
        <>Notes about you are on {operatorCard}.</>
      )}
    </p>
  );
}

/**
 * The file's body: the loader (only once a load has lasted `LOADER_DELAY_MS`),
 * the empty state for a file that does not exist yet, or the file rendered.
 */
export function InfoFilePane({
  file,
  loading,
  showLoader,
  emptyText,
  onWrite,
}: {
  file: { name: string; missing: boolean; content?: string } | undefined;
  loading: boolean;
  /** `loading`, once it has lasted `LOADER_DELAY_MS`: a load that ends sooner shows no loader at all. */
  showLoader: boolean;
  /** What the file is for, said when it does not exist yet. */
  emptyText: string;
  /** Opens the editor on an empty draft. Absent when there is nowhere to write. */
  onWrite?: () => void;
}) {
  if (loading && !file) {
    return showLoader ? (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-12 justify-center">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading...
      </div>
    ) : (
      // Holds the room the file will take, so the page does not jump when it arrives.
      <div className="min-h-[200px]" aria-hidden="true" />
    );
  }

  if (!file || file.missing) {
    return (
      <div className="flex flex-col items-center gap-3 py-12 text-center" data-file-missing="true">
        <p className="text-sm text-muted-foreground">{emptyText}</p>
        {onWrite ? (
          <Button type="button" variant="outline" size="sm" onClick={onWrite} className="h-8 text-xs">
            Write it
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    // A surface card with no rounded clip: an instruction file runs to any length (router-design).
    <div className="bg-card shadow-surface rounded-xl">
      <div className="p-6">
        <div className="prose prose-base dark:prose-invert max-w-none min-h-[200px] prose-headings:text-foreground prose-strong:text-foreground prose-table:text-sm">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{file.content ?? ""}</ReactMarkdown>
        </div>
      </div>
    </div>
  );
}

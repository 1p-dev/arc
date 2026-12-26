import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";

const ACCOUNTS_PAGE_LABEL = "Accounts & Pools";
/** Why a sandboxed agent's failure card shows ids, and where the names are. The page's label in it is drawn as a link. */
const ACCOUNT_IDS_NOTE = `This card shows account ids instead of names because this agent is sandboxed. Your accounts' names and status are in ${ACCOUNTS_PAGE_LABEL}.`;

/** `hidden`: inside the closed Details, where the link must not take the focus. */
export const AccountIdsNote = ({ className, hidden = false }: { className?: string; hidden?: boolean }) => {
  const [before, after] = ACCOUNT_IDS_NOTE.split(ACCOUNTS_PAGE_LABEL);
  return (
    <div className={cn("text-[11px] text-muted-foreground", className)} data-account-ids-note>
      {before}
      <Link to="/admin/accounts" tabIndex={hidden ? -1 : undefined} className="whitespace-nowrap text-info hover:underline">
        {ACCOUNTS_PAGE_LABEL}
      </Link>
      {after}
    </div>
  );
};

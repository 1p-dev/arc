import { ArrowLeft } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { cn } from "@/lib/utils";

/**
 * The back control in a detail page's own header row (private-repo/1p/plans/ui-shell/,
 * "What moves where"): /jobs/:id, /agents/:id and /workspaces/:id took theirs
 * from the top bar, which no longer exists at any width (B1 as overturned), so
 * it shows on a phone as on the desktop, with the bar's icon and label.
 */
export function PageBackButton({ to, label, className }: { to: string; label: string; className?: string }) {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      onClick={() => navigate(to)}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * One quiet line beside a models or routing list saying what the list does not decide: what comes before it (a
 * chat's own pick, an agent's own models, a rule in Advanced Routing) or what runs instead of it (a transcriber
 * installed on the machine, an index already built). Frank's rule, from the production sweep (16 November): it is
 * obvious how a choice is made and nothing surprises people. Voice Models' Speech line was the first of these
 * (VoiceListScope); every page's line is drawn here so they read the same.
 */
export function ListScopeNote({ children, className, scope }: { children: ReactNode; className?: string; scope: string }) {
  return (
    <p className={cn("text-sm text-muted-foreground", className)} data-list-scope-note={scope}>
      {children}
    </p>
  );
}

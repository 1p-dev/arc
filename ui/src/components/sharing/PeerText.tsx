import { cn } from "@/lib/utils";

/**
 * A string another instance chose (a name, an installation, a host, a share
 * name, a filename, a note), drawn as literal text inside `<bdi>` so a
 * right-to-left override or an isolate in it cannot reorder the sentence
 * around it. Clipped by CSS; the whole value is in `title` and nowhere that
 * acts. It is never a link and never Markdown.
 */
export function PeerText({ value, className, clip = true }: { value: string; className?: string; clip?: boolean }) {
  return (
    <bdi className={cn(clip && "inline-block max-w-full truncate align-bottom", className)} title={value} translate="no">
      {value}
    </bdi>
  );
}

/**
 * A unified diff drawn as plain coloured lines: `+` added, `-` removed, `@@`
 * a hunk header. Text only, no highlighter, so it costs the chat route nothing
 * to import. Lifted out of `ArtifactViewer.tsx` so the share sends list draws
 * a send's change with the same colours (lanes/ui-chat.md, granted under Q1).
 *
 * `maxLines` bounds what is drawn; the caller says the rest was left out.
 */
export function DiffContent({ content, lines, maxLines }: { content?: string; lines?: readonly string[]; maxLines?: number }) {
  const all = lines ?? (content ?? "").split("\n");
  const shown = typeof maxLines === "number" && maxLines >= 0 ? all.slice(0, maxLines) : all;
  return (
    <pre className="text-xs font-mono whitespace-pre-wrap overflow-x-auto">
      {shown.map((line, i) => {
        let cls = "text-card-foreground";
        if (line.startsWith("+")) cls = "text-success";
        else if (line.startsWith("-")) cls = "text-destructive";
        else if (line.startsWith("@@")) cls = "text-info";
        return (
          // Lines of one diff never reorder, so the position is a stable key.
          <div key={i} className={cls}>{line}</div>
        );
      })}
    </pre>
  );
}

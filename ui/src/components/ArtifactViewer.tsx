import { useState } from "react";
import { ChevronDown, ChevronRight, FileCode, TestTube, FileText, Link, FileOutput } from "lucide-react";
import type { TaskArtifact, TaskArtifactKind } from "@/gateway/jobsApi";

const kindIcon: Record<TaskArtifactKind, typeof FileCode> = {
  file_diff: FileCode,
  test_result: TestTube,
  generated_file: FileOutput,
  reference: Link,
  text: FileText,
};

const kindLabel: Record<TaskArtifactKind, string> = {
  file_diff: "Diff",
  test_result: "Test result",
  generated_file: "Generated file",
  reference: "Reference",
  text: "Text",
};

function DiffContent({ content }: { content: string }) {
  return (
    <pre className="text-xs font-mono whitespace-pre-wrap overflow-x-auto">
      {content.split("\n").map((line, i) => {
        let cls = "text-card-foreground";
        if (line.startsWith("+")) cls = "text-success";
        else if (line.startsWith("-")) cls = "text-destructive";
        else if (line.startsWith("@@")) cls = "text-info";
        return (
          <div key={i} className={cls}>{line}</div>
        );
      })}
    </pre>
  );
}

interface Props {
  artifacts: TaskArtifact[];
}

export default function ArtifactViewer({ artifacts }: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  if (artifacts.length === 0) return null;

  const toggle = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
        Artifacts ({artifacts.length})
      </h4>
      {artifacts.map((a) => {
        const Icon = kindIcon[a.kind] ?? FileText;
        const isOpen = expanded.has(a.id);

        return (
          <div key={a.id} className="border border-border rounded-lg overflow-hidden">
            <button
              onClick={() => toggle(a.id)}
              className="w-full flex items-center gap-2 p-2.5 text-left hover:bg-accent transition-colors"
            >
              {isOpen ? (
                <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
              )}
              <Icon className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
              <span className="text-sm font-medium text-foreground flex-1">{a.title}</span>
              <span className="text-[11px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium">
                {kindLabel[a.kind] ?? a.kind}
              </span>
            </button>

            {isOpen && (
              <div className="border-t border-border bg-muted/30 p-3 max-h-[400px] overflow-auto">
                {a.kind === "reference" ? (
                  <a
                    href={a.content}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm text-primary underline break-all"
                  >
                    {a.content}
                  </a>
                ) : a.kind === "file_diff" ? (
                  <DiffContent content={a.content} />
                ) : (
                  <pre className="text-xs font-mono text-card-foreground whitespace-pre-wrap overflow-x-auto">
                    {a.content}
                  </pre>
                )}
                <div className="flex items-center gap-2 mt-2 text-[11px] text-muted-foreground">
                  <span>by {a.createdBy}</span>
                  {a.mimeType && <span>({a.mimeType})</span>}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}


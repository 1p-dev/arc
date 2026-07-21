import { BrainCircuit, ChevronRight, FileText, Inbox, ListTodo } from "lucide-react";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { formatBytes } from "@/lib/bytes";

type EngramContextFile = {
  name: string;
  content: string;
};

type EngramContextItem = {
  name: string;
  sizeBytes?: number;
};

function safeFileName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parts = value
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean);
  return parts.at(-1) || undefined;
}

function readContextFiles(data?: Record<string, unknown>): EngramContextFile[] {
  if (!Array.isArray(data?.files)) return [];
  return data.files.flatMap((value): EngramContextFile[] => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const file = value as Record<string, unknown>;
    const name = safeFileName(file.name);
    if (!name || typeof file.content !== "string") return [];
    return [{ name, content: file.content }];
  });
}

function readItems(
  data: Record<string, unknown> | undefined,
  key: string,
): EngramContextItem[] {
  const values = data?.[key];
  if (!Array.isArray(values)) return [];
  return values.flatMap((value): EngramContextItem[] => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const item = value as Record<string, unknown>;
    const name = safeFileName(item.name);
    if (!name) return [];
    const sizeBytes = item.sizeBytes;
    return [
      typeof sizeBytes === "number" && Number.isFinite(sizeBytes) && sizeBytes >= 0
        ? { name, sizeBytes }
        : { name },
    ];
  });
}

function ItemGroup({
  icon: Icon,
  title,
  items,
  showSizes = false,
}: {
  icon: typeof Inbox;
  title: string;
  items: EngramContextItem[];
  showSizes?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-2 px-3 py-3">
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <Icon className="h-3.5 w-3.5 text-muted-foreground" />
        {title}
      </div>
      <ul className="flex flex-wrap gap-1.5" aria-label={title}>
        {items.map((item, index) => (
          <li
            key={`${item.name}:${index}`}
            className="rounded-md bg-muted px-2 py-1 font-mono text-[11px] text-muted-foreground"
          >
            {item.name}
            {showSizes && item.sizeBytes !== undefined && (
              <span className="ml-1.5 text-muted-foreground/70">
                {formatBytes(item.sizeBytes)}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A path-free operator view of the files and admitted work in an Engram turn. */
export function EngramSessionContextCard({
  data,
}: {
  data?: Record<string, unknown>;
}) {
  const files = readContextFiles(data);
  const inboxItems = readItems(data, "inboxItems");
  const organizeOnceItems = readItems(data, "organizeOnceItems");
  const hasDetails = files.length + inboxItems.length + organizeOnceItems.length > 0;
  const fileSummary = files.length > 0 ? files.map((file) => file.name).join(", ") : "None";

  return (
    <div className="my-2 flex w-full justify-start">
      <Collapsible className="group w-full max-w-3xl rounded-lg border border-border bg-card shadow-sm">
        <CollapsibleTrigger asChild disabled={!hasDetails}>
          <button
            type="button"
            aria-label="Show Engram session details"
            className="flex min-h-11 w-full items-start gap-2.5 px-3 py-2.5 text-left disabled:cursor-default"
          >
            {hasDetails && (
              <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
            )}
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10">
              <BrainCircuit className="h-3 w-3 text-primary" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-semibold text-foreground">Engram session</span>
              <span className="mt-0.5 block break-words text-xs text-muted-foreground">
                Files: {fileSummary}
              </span>
            </span>
          </button>
        </CollapsibleTrigger>
        {hasDetails && (
          <CollapsibleContent className="divide-y divide-border border-t border-border">
            {files.map((file, index) => (
              <section key={`${file.name}:${index}`} className="px-3 py-3">
                <div className="mb-2 flex items-center gap-1.5 font-mono text-[11px] font-medium text-muted-foreground">
                  <FileText className="h-3.5 w-3.5" />
                  {file.name}
                </div>
                <MarkdownText text={file.content} />
              </section>
            ))}
            <ItemGroup icon={Inbox} title="Inbox items" items={inboxItems} showSizes />
            <ItemGroup
              icon={ListTodo}
              title="Organise once"
              items={organizeOnceItems}
            />
          </CollapsibleContent>
        )}
      </Collapsible>
    </div>
  );
}

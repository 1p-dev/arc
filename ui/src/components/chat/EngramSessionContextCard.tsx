import { BrainCircuit, ChevronRight, FileText, Inbox, ListTodo } from "lucide-react";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";

type EngramContextFile = {
  name: string;
  content: string;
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

function readContextFiles(text: string, data?: Record<string, unknown>): EngramContextFile[] {
  if (!Array.isArray(data?.files)) return [];
  return data.files.flatMap((value): EngramContextFile[] => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const file = value as Record<string, unknown>;
    const name = safeFileName(file.name);
    const start = file.contentStart;
    const length = file.contentLength;
    if (
      !name ||
      typeof start !== "number" ||
      !Number.isSafeInteger(start) ||
      start < 0 ||
      typeof length !== "number" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      start > text.length ||
      length > text.length - start
    ) {
      return [];
    }
    return [{ name, content: text.slice(start, start + length) }];
  });
}

function readItemNames(data: Record<string, unknown> | undefined, key: string): string[] {
  const values = data?.[key];
  if (!Array.isArray(values)) return [];
  return values.flatMap((value): string[] => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const name = safeFileName((value as Record<string, unknown>).name);
    return name ? [name] : [];
  });
}

function ItemGroup({
  icon: Icon,
  title,
  names,
}: {
  icon: typeof Inbox;
  title: string;
  names: string[];
}) {
  if (names.length === 0) return null;
  return (
    <section className="space-y-2 px-3 py-3">
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <Icon className="h-3.5 w-3.5 text-muted-foreground" />
        {title}
      </div>
      <ul className="flex flex-wrap gap-1.5" aria-label={title}>
        {names.map((name, index) => (
          <li
            key={`${name}:${index}`}
            className="rounded-md bg-muted px-2 py-1 font-mono text-[11px] text-muted-foreground"
          >
            {name}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A path-free operator view of the files and admitted work in an Engram turn. */
export function EngramSessionContextCard({
  text,
  data,
}: {
  text: string;
  data?: Record<string, unknown>;
}) {
  const files = readContextFiles(text, data);
  const inboxItems = readItemNames(data, "inboxItems");
  const organizeOnceItems = readItemNames(data, "organizeOnceItems");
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
            <ItemGroup icon={Inbox} title="Inbox items" names={inboxItems} />
            <ItemGroup
              icon={ListTodo}
              title="Organise once"
              names={organizeOnceItems}
            />
          </CollapsibleContent>
        )}
      </Collapsible>
    </div>
  );
}

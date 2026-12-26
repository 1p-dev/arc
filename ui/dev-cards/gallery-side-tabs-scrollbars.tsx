import { ThemeProvider } from "next-themes";
/* eslint-disable react-refresh/only-export-components */
/**
 * Visual & Playwright fixture for Arc-DOM side-tab overlay scrollbars: renders the real `WorkspaceExplorer`,
 * `FileViewer` (`DocxViewer`, Markdown, `CodeViewer`, plain text, `XlsxViewer`, `MarkdownEditor`), `LineHighlightView`,
 * and `FlowdownPane` (`.fd-flow-info` + `.fd-questions`) inside a realistic side-tab-beside-chat shell.
 *
 * Served by Vite at `/dev-cards/gallery-side-tabs-scrollbars.html`.
 * Query parameters:
 * - `theme=light|dark` (default: `light`)
 * - `tab=folder|folder-short|word|flow|markdown|markdown-short|markdown-editor|code|code-highlight|text|xlsx`
 */
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import * as XLSX from "xlsx";
import "../src/index.css";
import { QuietScroller } from "../src/components/QuietScroller";
import FlowdownPane from "../src/components/right-panel/FlowdownPane";
import { RightPanelProvider } from "../src/components/right-panel/RightPanelContext";
import FileViewer from "../src/components/workspace/FileViewer";
import LineHighlightView from "../src/components/workspace/LineHighlightView";
import WorkspaceExplorer from "../src/components/workspace/WorkspaceExplorer";
import { ClipboardProvider } from "../src/contexts/ClipboardContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

type GalleryTab =
  | "folder"
  | "folder-short"
  | "word"
  | "flow"
  | "markdown"
  | "markdown-short"
  | "markdown-editor"
  | "code"
  | "code-highlight"
  | "text"
  | "xlsx";

const VALID_TABS = new Set<GalleryTab>([
  "folder",
  "folder-short",
  "word",
  "flow",
  "markdown",
  "markdown-short",
  "markdown-editor",
  "code",
  "code-highlight",
  "text",
  "xlsx",
]);

const params = new URLSearchParams(window.location.search);
const theme: "light" | "dark" = params.get("theme") === "dark" ? "dark" : "light";
const tabParam = params.get("tab") ?? "folder";
const tab: GalleryTab = VALID_TABS.has(tabParam as GalleryTab) ? (tabParam as GalleryTab) : "folder";

// Valid minimal .docx archive (34 numbered sections + identifiable final paragraph), parsed live by mammoth in DocxViewer.
const SAMPLE_DOCX_BASE64 =
  "UEsDBBQAAAAIAIsOll3XeYTq8QAAALgBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2QzU7DMBCE730Ky9cqccoBIZSkB36OwKE8wMreJFb9J69b2rdn00KREOVozXwz62nXB+/EHjPZGDq5qhspMOhobBg7+b55ru6koALBgIsBO3lEkut+0W6OCUkwHKiTUynpXinSE3qgOiYMrAwxeyj8zKNKoLcworppmlulYygYSlXmDNkvhGgfcYCdK+LpwMr5loyOpHg4e+e6TkJKzmoorKt9ML+Kqq+SmsmThyabaMkGqa6VzOL1jh/0lSfK1qB4g1xewLNRfcRslIl65xmu/0/649o4DFbjhZ/TUo4aiXh77+qL4sGG71+06jR8/wlQSwMEFAAAAAgAiw6WXSAbhuqyAAAALgEAAAsAAABfcmVscy8ucmVsc43Puw6CMBQG4J2naM4uBQdjDIXFmLAafICmPZRGeklbL7y9HRzEODie23fyN93TzOSOIWpnGdRlBQStcFJbxeAynDZ7IDFxK/nsLDJYMELXFs0ZZ57yTZy0jyQjNjKYUvIHSqOY0PBYOo82T0YXDE+5DIp6Lq5cId1W1Y6GTwPagpAVS3rJIPSyBjIsHv/h3ThqgUcnbgZt+vHlayPLPChMDB4uSCrf7TKzQHNKuorZvgBQSwMEFAAAAAgAiw6WXbXeTT7zAQAAFhYAABEAAAB3b3JkL2RvY3VtZW50LnhtbL3YwXKbMBCA4bufYodzY9hV4jiMTU7JsTNt2gdQQbZpQWIkEZe3r8gkl0wP2stehBkN8KODv0GHx7/jAK/Gh97ZY4HbqgBjW9f19nwsfv54vtkXEKK2nR6cNcdiMaF4bDaHa925dh6NjZDuYEN9PRaXGKe6LEN7MaMOWzcZm+ZOzo86plN/Lq/Od5N3rQkhPWAcSqqqXTnq3hbNBiDd9ZfrliYdp3Xw6xCbb7P20fhhge9mMDoY+OqiCYdynVxH/zZOn697MW1MrwVYw8s8jtov4E4w6MXNEVJk+yd8AT13vYNJtykIdPd7DnF9q3XGdqB9e+lfDXij05KkbNCtd+kQ4tt1Jzd0afHS0cPYDybEtEqA2+w2km6j/DYl3aby226l227z2+6k2+7y23bSbbv8tnvptvv8tr102z6/7UG67SG/DSvxP9+KUSdPA8MGFMcBGTqgOA/I8AHFgUCGEChOBDKMQHEkkKEEijOBDCdQHApkSIHiVCDDChK3ghhWkLgVxPmOkP+QYFhB4lYQwwoSt4IYVpC4FcSwgsStIIYVJG4FMawgcSuIYQWJW0EMK5S4FYphhRK3QjGsUOJWKM6uk/y2E8MKJW6FyrDiubd6SM/1+uz1dKnhKT0u5fn3/VK77pf+7zbl+47rZv31saPb/ANQSwECFAMUAAAACACLDpZd13mE6vEAAAC4AQAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAIAIsOll0gG4bqsgAAAC4BAAALAAAAAAAAAAAAAACAASIBAABfcmVscy8ucmVsc1BLAQIUAxQAAAAIAIsOll213k0+8wEAABYWAAARAAAAAAAAAAAAAACAAf0BAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAwADALkAAAAfBAAAAAA=";

const SAMPLE_ENTRIES = Array.from({ length: 40 }, (_, i) => {
  const n = String(i + 1).padStart(2, "0");
  const isFinal = i === 39;
  const name = isFinal ? "40-final-checklist.md" : i % 6 === 0 ? `${n}-archive-folder` : `${n}-studio-note.md`;
  const kind = !isFinal && i % 6 === 0 ? ("directory" as const) : ("file" as const);
  return {
    name,
    path: name,
    kind,
    ...(kind === "directory" ? { childCount: 4 + (i % 5) } : { size: 1240 + i * 310 }),
    // Descending timestamps so WorkspaceExplorer's default date-desc sort places 40-final-checklist.md last.
    modifiedAt: new Date(Date.UTC(2026, 11, 20, 9, 40 - i, 0)).toISOString(),
  };
});

const SHORT_ENTRIES = [
  {
    name: "01-brief.md",
    path: "01-brief.md",
    kind: "file" as const,
    size: 840,
    modifiedAt: new Date(Date.UTC(2026, 11, 20, 9, 0, 0)).toISOString(),
  },
  {
    name: "02-notes.md",
    path: "02-notes.md",
    kind: "file" as const,
    size: 1120,
    modifiedAt: new Date(Date.UTC(2026, 11, 20, 9, 5, 0)).toISOString(),
  },
];

const LONG_MARKDOWN = [
  "# Release overview",
  "",
  ...Array.from(
    { length: 44 },
    (_, i) =>
      `## Section ${i + 1}\n\nParagraph ${i + 1} describing pacing checks, studio notes, and layout verification for milestone ${i + 1}.`,
  ),
  "",
  "Final markdown line: End of document.",
].join("\n\n");

const SHORT_MARKDOWN = "# Quick note\n\nTwo short lines that fit easily inside the tab.";

const LONG_CODE = [
  ...Array.from({ length: 78 }, (_, i) =>
    i === 4
      ? `export const WIDE_LINE = "${"segment_value_".repeat(18)}WIDE_CODE_END_TOKEN";`
      : `export function step_${String(i + 1).padStart(2, "0")}(value: number): number { return value + ${i + 1}; }`,
  ),
  'export const FINAL_CODE_MARKER = "end-of-code-file";',
].join("\n");

const LONG_PLAIN_TEXT = [
  ...Array.from(
    { length: 79 },
    (_, i) => `Line ${String(i + 1).padStart(2, "0")}: Plain text log entry for studio verification run ${i + 1}.`,
  ),
  "Final plain text line: Complete.",
].join("\n");

function buildWideTallXlsxBase64(): string {
  const wb = XLSX.utils.book_new();
  const cols = 18;
  const rows: (string | number)[][] = [
    Array.from({ length: cols }, (_, c) => `Column_${String(c + 1).padStart(2, "0")}`),
  ];
  for (let r = 1; r <= 60; r += 1) {
    rows.push(
      Array.from({ length: cols }, (_, c) =>
        r === 60 && c === cols - 1 ? "FINAL_CELL_R60_C18" : `R${r}_C${c + 1}_studio_metric`,
      ),
    );
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Summary_Sheet_01");
  for (let s = 2; s <= 12; s += 1) {
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ["Sheet", "Status"],
        [`Sheet ${s}`, "Ready"],
      ]),
      `Archive_Sheet_${String(s).padStart(2, "0")}`,
    );
  }
  return XLSX.write(wb, { type: "base64", bookType: "xlsx" }) as string;
}

const SAMPLE_XLSX_BASE64 = tab === "xlsx" ? buildWideTallXlsxBase64() : "";

const SAMPLE_FLOW_MD = [
  "# Flow: Release review",
  "",
  "> Neutral sample flow for verifying overlay scrollbars on the info and questions panels.",
  "",
  "## Description",
  "",
  ...Array.from(
    { length: 28 },
    (_, i) =>
      `Paragraph ${i + 1}: Check folder pacing, verify archive totals, and record any open questions before sign-off.\n`,
  ),
  "Final note: Archive the signed summary.",
  "",
  "## Steps",
  "",
  "### Gather notes",
  "",
  "Collect release notes from the workspace.",
  "",
  "### Publish summary",
  "",
  "Share the final summary with the team.",
].join("\n");

const SAMPLE_FLOW_BASE64 = btoa(unescape(encodeURIComponent(SAMPLE_FLOW_MD)));

const SAMPLE_LINT_REPORT = {
  file: "/demo/studio/flows/release-review/FLOW.md",
  flow: "Release review",
  pass1: { results: [] },
  pass2: {
    skipped: false,
    results: Array.from({ length: 24 }, (_, i) => ({
      rule: "Q1",
      status: "warning",
      step: i % 2 === 0 ? "Gather notes" : "Publish summary",
      message:
        i === 23
          ? "Question 24: Final sign-off check."
          : `Question ${i + 1}: Confirm which folder holds the release checklist for stage ${i + 1}.`,
    })),
  },
  errors: 0,
  warnings: 24,
  result: "PASS",
};

const SAMPLE_CAPABILITIES = {
  file: "/demo/studio/flows/release-review/FLOW.md",
  flow: "Release review",
  declared: [],
  implicit: [],
  missing: 0,
  ready: true,
};

function createGalleryGateway(shortFolder: boolean): GatewayClient {
  const base = createShellGateway();
  const baseRequest = base.request.bind(base);
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    async request(method: string, reqParams: Record<string, unknown> = {}): Promise<ResponseFrame> {
      switch (method) {
        case "workspace.files.list":
          return {
            type: "res",
            id: method,
            ok: true,
            payload: { path: "", entries: shortFolder ? SHORT_ENTRIES : SAMPLE_ENTRIES },
          };
        case "workspace.get":
          return {
            type: "res",
            id: method,
            ok: true,
            payload: {
              workspace: { id: "ws-demo", name: "Studio", localPath: "/demo/studio" },
              mounts: [],
            },
          };
        case "workspace.files.download":
          return {
            type: "res",
            id: method,
            ok: true,
            payload: {
              fileName: "FLOW.md",
              mimeType: "text/markdown",
              contentBase64: SAMPLE_FLOW_BASE64,
            },
          };
        case "flowdown.lint":
          return { type: "res", id: method, ok: true, payload: SAMPLE_LINT_REPORT };
        case "flowdown.checkCapabilities":
          return { type: "res", id: method, ok: true, payload: SAMPLE_CAPABILITIES };
        case "flowdown.listFlows":
          return { type: "res", id: method, ok: true, payload: { flows: [] } };
        default:
          return baseRequest(method, reqParams);
      }
    },
  }) as GatewayClient;
}

const FLOW_FRAME = {
  workspaceId: "ws-demo",
  path: "flows/release-review/FLOW.md",
  flowName: "Release review",
  selectedStep: null,
  shape: "state-machine" as const,
};

const TAB_TITLES: Record<GalleryTab, string> = {
  folder: "Studio",
  "folder-short": "Studio",
  word: "release-notes.docx",
  flow: "Release review",
  markdown: "overview.md",
  "markdown-short": "note.md",
  "markdown-editor": "overview.md (edit)",
  code: "pipeline.ts",
  "code-highlight": "pipeline.ts (lines)",
  text: "run-log.txt",
  xlsx: "metrics.xlsx",
};

function Gallery() {
  const gateway = useMemo(() => createGalleryGateway(tab === "folder-short"), []);
  const [editorText, setEditorText] = useState(LONG_MARKDOWN);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, []);

  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"));
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <ThemeProvider attribute="class" forcedTheme={theme} enableSystem={false}>
      <MemoryRouter>
        <GatewayContext.Provider value={gateway}>
          <ProjectProvider>
            <ClipboardProvider>
              <RightPanelProvider>
                <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
                  <section
                    data-side-tab={tab}
                    className="flex h-full min-h-0 min-w-0 flex-1 flex-col border-r border-border bg-card"
                  >
                    <header className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3 text-xs text-muted-foreground">
                      <span className="truncate font-medium text-foreground">{TAB_TITLES[tab]}</span>
                    </header>
                    <div data-tab-content="" className="relative min-h-0 flex-1">
                      {(tab === "folder" || tab === "folder-short") && (
                        <div className="absolute inset-0">
                          <WorkspaceExplorer
                            namedWorkspaceId="ws-demo"
                            workspaceName="Studio"
                            mode="compact"
                            className="h-full"
                          />
                        </div>
                      )}
                      {tab === "word" && (
                        <FileViewer
                          content={SAMPLE_DOCX_BASE64}
                          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                          fileName="release-notes.docx"
                          className="h-full"
                        />
                      )}
                      {tab === "markdown" && (
                        <FileViewer
                          content={LONG_MARKDOWN}
                          mimeType="text/markdown"
                          fileName="overview.md"
                          className="h-full"
                        />
                      )}
                      {tab === "markdown-short" && (
                        <FileViewer
                          content={SHORT_MARKDOWN}
                          mimeType="text/markdown"
                          fileName="note.md"
                          className="h-full"
                        />
                      )}
                      {tab === "markdown-editor" && (
                        <FileViewer
                          content={editorText}
                          mimeType="text/markdown"
                          fileName="overview.md"
                          editable
                          onChange={setEditorText}
                          className="h-full"
                        />
                      )}
                      {tab === "code" && (
                        <FileViewer
                          content={LONG_CODE}
                          mimeType="text/x-typescript"
                          fileName="pipeline.ts"
                          className="h-full"
                        />
                      )}
                      {tab === "code-highlight" && (
                        <QuietScroller frameClassName="h-full" className="overflow-y-auto">
                          <LineHighlightView content={LONG_CODE} start={5} end={5} onDismiss={() => {}} />
                        </QuietScroller>
                      )}
                      {tab === "text" && (
                        <FileViewer
                          content={LONG_PLAIN_TEXT}
                          mimeType="text/plain"
                          fileName="run-log.txt"
                          className="h-full"
                        />
                      )}
                      {tab === "xlsx" && (
                        <FileViewer
                          content={SAMPLE_XLSX_BASE64}
                          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                          fileName="metrics.xlsx"
                          className="h-full"
                        />
                      )}
                      {tab === "flow" && <FlowdownPane frame={FLOW_FRAME} mode="normal" onClose={() => {}} />}
                    </div>
                  </section>

                  <aside className="hidden h-full min-h-0 flex-1 flex-col justify-between bg-background p-6 md:flex">
                    <div className="mx-auto flex w-full max-w-xl flex-col gap-4 pt-6 text-sm">
                      <div className="space-y-2 text-foreground/90">
                        <p>Here is the {tab} view open beside the chat.</p>
                        <p className="text-muted-foreground">
                          All scrollable panels use the same thin, fading overlay scrollbar as the chat stream.
                        </p>
                      </div>
                      <div className="ml-auto max-w-md rounded-2xl bg-secondary px-4 py-2.5 text-foreground">
                        Let&rsquo;s scroll through to the last line and check nothing is clipped.
                      </div>
                    </div>
                    <div className="mx-auto w-full max-w-xl rounded-2xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
                      Write a message…
                    </div>
                  </aside>
                </div>
              </RightPanelProvider>
            </ClipboardProvider>
          </ProjectProvider>
        </GatewayContext.Provider>
      </MemoryRouter>
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);

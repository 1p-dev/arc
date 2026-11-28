import {
  AppWindow,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Workflow,
} from "lucide-react";
import { describe, expect, it } from "vitest";
import {
  workspaceLinkIcon,
  workspaceLinkKind,
  workspaceLinkRoute,
  type WorkspaceLinkKind,
} from "@/lib/workspace-link-kind";

/**
 * A reply's workspace links all wore a folder, so a page, a PDF and a folder
 * looked the same (operator, 2026-10-13). The path decides the icon, by the
 * rule the tab opener uses to decide what to open.
 */

describe("what a workspace link opens, by its path", () => {
  it.each<[string | undefined, WorkspaceLinkKind]>([
    [undefined, "folder"],
    ["", "folder"],
    ["demos/", "folder"],
    ["inbox/3fa9c2d1", "folder"],
    ["notes/README", "folder"],
    ["flows/daily-digest/FLOW.md", "flow"],
    ["drafts/intake.flow.md", "flow"],
    ["demos/colour-playground.html", "page"],
    ["site/index.HTM", "page"],
    ["cv/Roberta Myler.pdf", "document"],
    ["notes/plan.md", "document"],
    ["notes/todo.txt", "document"],
    ["letters/offer.docx", "document"],
    ["decks/pitch.pptx", "document"],
    ["shots/home.png", "image"],
    ["logo.svg", "image"],
    ["clips/demo.mp4", "video"],
    ["voice/note.m4a", "audio"],
    ["data/sales.csv", "spreadsheet"],
    ["data/sales.tsv", "spreadsheet"],
    ["data/budget.xlsx", "spreadsheet"],
    ["data/old.xls", "spreadsheet"],
    ["config/settings.json", "json"],
    ["events.jsonl", "json"],
    ["src/app.ts", "code"],
    ["scripts/run.py", "code"],
    ["styles/site.css", "code"],
    ["deploy.sh", "code"],
    ["exports/all.zip", "archive"],
    ["backup.tar.gz", "archive"],
    ["dist/app.jar", "archive"],
    ["installers/tool.deb", "archive"],
    ["images/ubuntu.iso", "archive"],
    ["mac/Setup.dmg", "archive"],
    ["model.bin", "file"],
  ])("%s is a %s", (path, kind) => {
    expect(workspaceLinkKind({ path })).toBe(kind);
  });

  it("takes a ?preview= link for a file even when its name has no extension", () => {
    expect(workspaceLinkKind({ path: "build/Makefile", preview: "wide" })).toBe("file");
    expect(workspaceLinkKind({ path: "build/Makefile" })).toBe("folder");
  });

  it("gives each kind its icon", () => {
    const icons: Array<[string | undefined, unknown]> = [
      ["demos/", Folder],
      ["flows/x/FLOW.md", Workflow],
      ["demos/colour-playground.html", AppWindow],
      ["a.pdf", FileText],
      ["a.png", FileImage],
      ["a.mp3", FileAudio],
      ["a.webm", FileVideo],
      ["a.csv", FileSpreadsheet],
      ["a.json", FileJson],
      ["a.tsx", FileCode],
      ["a.7z", FileArchive],
      ["a.bin", File],
    ];
    for (const [path, icon] of icons) expect(workspaceLinkIcon({ path }), path).toBe(icon);
  });
});

describe("the Files page for a link, where nothing can open it beside the chat", () => {
  it("opens a file, a folder, or the workspace itself", () => {
    expect(workspaceLinkRoute({ workspaceId: "ws-1", path: "demos/colour playground.html" })).toBe(
      "/workspaces/ws-1?file=demos%2Fcolour+playground.html",
    );
    expect(workspaceLinkRoute({ workspaceId: "ws-1", path: "build/Makefile" })).toBe("/workspaces/ws-1?file=build%2FMakefile");
    expect(workspaceLinkRoute({ workspaceId: "ws-1", path: "build/Makefile/" })).toBe("/workspaces/ws-1?path=build%2FMakefile");
    expect(workspaceLinkRoute({ workspaceId: "ws-1", path: "inbox/3fa9c2d1/" })).toBe("/workspaces/ws-1?path=inbox%2F3fa9c2d1");
    expect(workspaceLinkRoute({ workspaceId: "ws 1" })).toBe("/workspaces/ws%201");
  });
});

import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * What a page load fetches before it can run (#845). The notes' rich editor
 * (Plate on Slate, about 1.7 MB before minification) used to sit in the entry
 * chunk because the sticker layer mounts in App.tsx; every notes surface now
 * loads it through `components/notes/editor-chunks.ts`, and the file viewer and
 * the workspace file modal load it only to edit markdown. A new static import
 * of any editor file from the entry or the home page fails here, with the file
 * named.
 *
 * The graph comes from `scripts/eager-graph.mjs` (esbuild with code splitting,
 * the same static-versus-dynamic rule Vite's chunks follow), run in its own
 * process because esbuild will not run inside jsdom.
 */

type Closure = { files: string[]; packages: string[] };
type EagerGraph = { entry: Closure; routes: Record<string, Closure>; lazy: string[] };

const uiRoot = path.resolve(__dirname, "../..");

function eagerGraph(routes: string[] = []): EagerGraph {
  const args = [path.join(uiRoot, "scripts", "eager-graph.mjs"), ...routes.flatMap((route) => ["--route", route])];
  return JSON.parse(execFileSync(process.execPath, args, { cwd: uiRoot, encoding: "utf8" })) as EagerGraph;
}

/** The editor and the surfaces that carry it. */
const EDITOR_FILES = [
  "src/components/MarkdownEditor.tsx",
  "src/components/FullscreenMdEditor.tsx",
  "src/components/notes/EditorBody.tsx",
  "src/components/notes/NotesToolbar.tsx",
  "src/components/notes/NoteSticker.tsx",
  "src/components/notes/NotesPopoverEditor.tsx",
  "src/components/notes/NotesDrawerEditor.tsx",
  "src/components/right-panel/FileTabRichEditor.tsx",
];
/** The page `/` and every chat URL render. */
const HOME_ROUTE = "src/pages/Index.tsx";
/** The project page route; ProjectAvatarPicker lives here and must stay lazy. */
const PROJECTS_ROUTE = "src/pages/Projects.tsx";
const EDITOR_PACKAGES = /^(platejs|@platejs\/|slate)/;
const PICTURE_PICKER_FILES = [
  "src/components/projects/PicturePicker.tsx",
  "src/components/app-rail/RailProjectPictureDialog.tsx",
  "src/components/sidebar/recent-chats/ChatPictureDialog.tsx",
  "src/components/chat-settings/name-and-picture/ThisChatNameAndPicturePage.tsx",
  "src/components/AvatarCropDialog.tsx",
];

describe("the eager graph", () => {
  const graph = eagerGraph([HOME_ROUTE, PROJECTS_ROUTE]);

  it("finds every editor file in the build, so the checks below cannot pass by missing them", () => {
    for (const file of EDITOR_FILES) {
      expect(graph.lazy, file).toContain(file);
    }
    expect(graph.entry.files).toContain("src/components/notes/StickyLayer.tsx");
    expect(graph.entry.files).toContain("src/components/notes/NotesPopover.tsx");
  });

  it("keeps the note editor out of the entry", () => {
    expect(graph.entry.files.filter((file) => EDITOR_FILES.includes(file))).toEqual([]);
    expect(graph.entry.packages.filter((name) => EDITOR_PACKAGES.test(name))).toEqual([]);
  });

  it("keeps the Name and picture picker lazy until opened", () => {
    for (const file of PICTURE_PICKER_FILES) {
      expect(graph.lazy, file).toContain(file);
    }
    expect(graph.entry.files.filter((file) => PICTURE_PICKER_FILES.includes(file))).toEqual([]);
    expect(graph.entry.files).not.toContain("src/components/sidebar/recent-chats/chat-picture-save.ts");
    expect(graph.routes[HOME_ROUTE].files.filter((file) => PICTURE_PICKER_FILES.includes(file))).toEqual([]);
    expect(graph.routes[PROJECTS_ROUTE].files.filter((file) => PICTURE_PICKER_FILES.includes(file))).toEqual([]);
  });

  it("keeps the editor off the home and chat pages too", () => {
    // The chat's markdown renderer reaches FileViewer, and the tabs beside
    // the chat reach the file tab's editor (FileTabEditor): both edit
    // markdown, and both load the rich editor only to do so.
    const home = graph.routes[HOME_ROUTE];
    expect(home.files).toContain("src/components/workspace/FileViewer.tsx");
    expect(home.files).toContain("src/components/right-panel/FileTabEditor.tsx");
    expect(home.files.filter((file) => EDITOR_FILES.includes(file))).toEqual([]);
    expect(home.packages.filter((name) => EDITOR_PACKAGES.test(name))).toEqual([]);
  });
});

/**
 * The notes' rich editor, loaded only when a note is open (#845).
 *
 * `MarkdownEditor` is Plate on Slate, with remark and marked behind it: about
 * 1.7 MB of JavaScript before minification. It used to ride in the app's entry
 * chunk, 40 per cent of what every page load parsed before its first paint,
 * because the sticker layer mounts in App.tsx and the header's notes button
 * renders on every page. Every surface that edits a note loads its editor from
 * here: a desktop sticker, the header popover's editor, the mobile drawer's
 * editor. `eager-graph.test.ts` fails if any of them pulls the editor back into
 * the entry.
 *
 * Opening the popover or the drawer starts the download, so the chunk is
 * usually in hand before a note is chosen. The preloads share the lazy
 * components' imports, so the module is only ever fetched once, and they never
 * reject: `lazyWithRetry` owns a failed chunk when the editor renders.
 */
import { lazyWithRetry } from "@/lib/lazyWithRetry";

const importSticker = () => import("./NoteSticker");
const importPopoverEditor = () => import("./NotesPopoverEditor");
const importDrawerEditor = () => import("./NotesDrawerEditor");

export const LazyNoteSticker = lazyWithRetry(() =>
  importSticker().then((module) => ({ default: module.NoteSticker })),
);

export const LazyNotesPopoverEditor = lazyWithRetry(() =>
  importPopoverEditor().then((module) => ({ default: module.NotesPopoverEditor })),
);

export const LazyNotesDrawerEditor = lazyWithRetry(() =>
  importDrawerEditor().then((module) => ({ default: module.NotesDrawerEditor })),
);

export function preloadNotesPopoverEditor(): void {
  void importPopoverEditor().catch(() => undefined);
}

export function preloadNotesDrawerEditor(): void {
  void importDrawerEditor().catch(() => undefined);
}

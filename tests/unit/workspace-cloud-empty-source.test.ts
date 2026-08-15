import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  emptySourceNote,
  localFolderHasFiles,
} from "../../plugin/src/tools/workspace-cloud-tools.js";

/**
 * A push of an empty folder succeeds having moved nothing, and reads exactly
 * like a real transfer ("Synced OK"). That is what made Zendesk 2307
 * undiagnosable: the files had been written to a different directory, and no
 * surface ever said the synced folder was empty.
 */
describe("empty cloud-sync source", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "easy-empty-source-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("localFolderHasFiles", () => {
    it("is false for an empty folder", async () => {
      await expect(localFolderHasFiles(root)).resolves.toBe(false);
    });

    it("is false for a folder holding only empty folders", async () => {
      await mkdir(path.join(root, "Google Drive", "Backlog"), { recursive: true });
      await expect(localFolderHasFiles(root)).resolves.toBe(false);
    });

    it("is true for a file at the top level", async () => {
      await writeFile(path.join(root, "note.txt"), "x");
      await expect(localFolderHasFiles(root)).resolves.toBe(true);
    });

    it("is true for a file nested several folders down", async () => {
      const nested = path.join(root, "a", "b", "c");
      await mkdir(nested, { recursive: true });
      await writeFile(path.join(nested, "clip.mp4"), "x");
      await expect(localFolderHasFiles(root)).resolves.toBe(true);
    });

    it("is false for a folder that does not exist", async () => {
      // Never turn a missing or unreadable path into a content claim.
      await expect(localFolderHasFiles(path.join(root, "nope"))).resolves.toBe(false);
    });
  });

  describe("emptySourceNote", () => {
    const localFullPath = "/home/node/.openclaw/workspaces/projects/p1/Google Drive/Backlog";

    it("warns on a push that had nothing to upload, naming the absolute path", () => {
      const note = emptySourceNote({ direction: "push", localFullPath, hasFiles: false });
      expect(note).toContain(localFullPath);
      expect(note).toMatch(/nothing was uploaded/iu);
      // The usual cause: a relative path resolved against the job directory.
      expect(note).toMatch(/relative path/iu);
    });

    it("warns the same way for a two-way mount", () => {
      expect(emptySourceNote({ direction: "bisync", localFullPath, hasFiles: false })).toBeDefined();
    });

    it("stays silent when the folder holds files", () => {
      expect(emptySourceNote({ direction: "push", localFullPath, hasFiles: true })).toBeUndefined();
    });

    it("stays silent on a pull, where an empty local folder is the normal start", () => {
      expect(emptySourceNote({ direction: "pull", localFullPath, hasFiles: false })).toBeUndefined();
    });
  });
});

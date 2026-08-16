import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  emptySourceNote,
  findShadowedCopy,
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

    it("names the misplaced copy and how many files are in it", () => {
      const note = emptySourceNote({
        direction: "push",
        localFullPath,
        hasFiles: false,
        shadowCopy: { path: "/ws/jobs/2026/Aug/pipeline/Google Drive/Backlog", files: 22 },
      });
      expect(note).toContain("22 files");
      expect(note).toContain("/ws/jobs/2026/Aug/pipeline/Google Drive/Backlog");
      expect(note).toContain("NOT synced");
      expect(note).toContain(localFullPath);
    });

    it("says '1 file' rather than '1 files'", () => {
      const note = emptySourceNote({
        direction: "push",
        localFullPath,
        hasFiles: false,
        shadowCopy: { path: "/ws/jobs/probe/Google Drive/Backlog", files: 1 },
      });
      expect(note).toContain("1 file ");
      expect(note).not.toContain("1 files");
    });
  });

  /**
   * Guarding every way a file can be written is hopeless -- a shell redirect
   * bypasses any tool-level check -- so the outcome is what gets inspected.
   * This is the Zendesk 2307 shape: the mount folder empty, an identically
   * named folder full of files one level down inside a job.
   */
  describe("findShadowedCopy", () => {
    it("finds the copy a job built beside the mount, with a file count", async () => {
      const localSubPath = "Google Drive/Backlog";
      await mkdir(path.join(root, localSubPath), { recursive: true });
      const shadow = path.join(root, "jobs/2026/Aug/pipeline", localSubPath);
      await mkdir(shadow, { recursive: true });
      await writeFile(path.join(shadow, "clip1.mp4"), "x");
      await writeFile(path.join(shadow, "clip2.mp4"), "x");

      const found = await findShadowedCopy({ workspaceRoot: root, localSubPath });

      expect(found?.path).toBe(shadow);
      expect(found?.files).toBe(2);
    });

    it("never reports the mounted folder itself", async () => {
      const localSubPath = "Google Drive/Backlog";
      const mount = path.join(root, localSubPath);
      await mkdir(mount, { recursive: true });
      await writeFile(path.join(mount, "here.txt"), "x");

      await expect(findShadowedCopy({ workspaceRoot: root, localSubPath })).resolves.toBeUndefined();
    });

    it("ignores an empty lookalike folder", async () => {
      const localSubPath = "Google Drive/Backlog";
      await mkdir(path.join(root, localSubPath), { recursive: true });
      await mkdir(path.join(root, "jobs/probe", localSubPath), { recursive: true });

      await expect(findShadowedCopy({ workspaceRoot: root, localSubPath })).resolves.toBeUndefined();
    });

    it("does not match a folder that merely ends with the last segment", async () => {
      const localSubPath = "Google Drive/Backlog";
      await mkdir(path.join(root, localSubPath), { recursive: true });
      const decoy = path.join(root, "jobs/probe/Dropbox/Backlog");
      await mkdir(decoy, { recursive: true });
      await writeFile(path.join(decoy, "other.txt"), "x");

      await expect(findShadowedCopy({ workspaceRoot: root, localSubPath })).resolves.toBeUndefined();
    });

    it("gives up rather than crawling a large workspace", async () => {
      const localSubPath = "Google Drive/Backlog";
      await mkdir(path.join(root, localSubPath), { recursive: true });
      const deep = path.join(root, "a/b/c/d/e/f/g/h/i", localSubPath);
      await mkdir(deep, { recursive: true });
      await writeFile(path.join(deep, "buried.txt"), "x");

      await expect(
        findShadowedCopy({ workspaceRoot: root, localSubPath, maxDepth: 3 }),
      ).resolves.toBeUndefined();
    });
  });
});

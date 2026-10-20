import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeLocalContentSignature } from "./ssh-backend.js";

// The content signature gates jail re-sync: equal signature -> the runtime is
// considered fresh and NOT re-uploaded; any change to the mirrored dirs must
// change it (a stale signature would mean a stale jail -- the upload-once
// incident, 2026-07-03).

let base: string;
let ws: string;

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "ssh-sig-"));
  ws = path.join(base, "ws");
  mkdirSync(path.join(ws, "KNOWLEDGE"), { recursive: true });
  writeFileSync(path.join(ws, "ROLE.md"), "support agent");
  writeFileSync(path.join(ws, "KNOWLEDGE", "policy.md"), "30 days");
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("computeLocalContentSignature", () => {
  it("is stable when nothing changed", async () => {
    const a = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    const b = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when a file is added, edited (mtime), or removed", async () => {
    const before = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);

    const extra = path.join(ws, "KNOWLEDGE", "shipping.md");
    writeFileSync(extra, "zones");
    const withExtra = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    expect(withExtra).not.toBe(before);

    // Same content length, different mtime -- still a change (metadata-based).
    utimesSync(extra, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    const touched = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    expect(touched).not.toBe(withExtra);

    rmSync(extra);
    const after = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    expect(after).toBe(before);
  });

  it("leaves the agent-write-only files out, in any letter case and at any depth", async () => {
    // They are not uploaded into the jail either (ssh.upload-exclude.test.ts),
    // so a change to one is not a change to anything the jail holds: an old
    // build's append used to re-upload the whole jail every time.
    const before = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    writeFileSync(path.join(ws, "SUGGESTIONS.md"), "## a visitor's words");
    writeFileSync(path.join(ws, "KNOWLEDGE", "suggestions.MD"), "## more of them");
    const after = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    expect(after).toBe(before);
    rmSync(path.join(ws, "SUGGESTIONS.md"));
    rmSync(path.join(ws, "KNOWLEDGE", "suggestions.MD"));
  });

  it("ignores symlinks and tolerates a missing dir", async () => {
    const before = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    symlinkSync(path.join(ws, "ROLE.md"), path.join(ws, "link.md"));
    const withLink = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    expect(withLink).toBe(before);
    rmSync(path.join(ws, "link.md"));

    const missing = await computeLocalContentSignature([
      { label: "workspace", localDir: path.join(base, "does-not-exist") },
    ]);
    expect(missing).toMatch(/^[0-9a-f]{64}$/);
  });

  it("distinguishes the same tree under different labels (workspace vs agent)", async () => {
    const a = await computeLocalContentSignature([{ label: "workspace", localDir: ws }]);
    const b = await computeLocalContentSignature([{ label: "agent", localDir: ws }]);
    expect(a).not.toBe(b);
  });
});

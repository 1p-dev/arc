/**
 * The hard stops read a target by what it is as well as by how its path is
 * spelled (security review, 2026-10-20): a bind mount of a home, or a case
 * variant on a case-insensitive volume, has the home's device and inode. The
 * identities are faked here, since neither can be made without root on Linux.
 */

import { describe, expect, it } from "vitest";
import { anchorByIdentity, resolveAnchorIdentities } from "./anchor-identity.js";

const IDENTITIES: Record<string, string> = {
  "/": "1:2",
  "/home": "1:10",
  "/home/nova": "1:11",
  "/srv": "1:20",
  "/srv/state": "3:5",
};

const identityOf = async (target: string) => IDENTITIES[target] ?? null;

describe("hard stops by identity", () => {
  it("finds an anchor, and a folder holding one, by device and inode", async () => {
    const identities = await resolveAnchorIdentities(
      [
        { path: "/", label: "the filesystem root" },
        { path: "/home/nova", label: "a user's home folder" },
        { path: "/srv/state", label: "Player One's state directory" },
      ],
      identityOf,
    );

    // A bind mount of /home/nova elsewhere has its identity.
    expect(anchorByIdentity("1:11", identities)).toMatchObject({ self: true, anchor: { path: "/home/nova" } });
    // So does /HOME on a case-insensitive volume: it holds the home.
    expect(anchorByIdentity("1:10", identities)).toMatchObject({ self: false, path: "/home" });
    expect(anchorByIdentity("1:2", identities)).toMatchObject({ self: true, anchor: { path: "/" } });
    expect(anchorByIdentity("3:5", identities)).toMatchObject({ self: true });
    expect(anchorByIdentity("9:9", identities)).toBeNull();
  });
});

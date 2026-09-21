import { describe, expect, it } from "vitest";
import { LIMITS, ROUTE_PREFIX } from "./contract.js";
import { digest, parseManifest, parseOffer, safeRelativePath } from "./validation.js";

const setId = "a".repeat(64);
const entry = {
  relativePath: "folder/notes.txt",
  length: 2,
  sha256: digest("hi"),
  mediaType: "text/plain",
};
function fixture(files = [entry]) {
  const bytes = Buffer.from(JSON.stringify({ v: 1, setId, files }));
  return {
    bytes,
    offer: {
      v: 1 as const,
      setId,
      manifestUrl: `https://peer.example${ROUTE_PREFIX}${setId}/manifest`,
      manifestSha256: digest(bytes),
      fileCount: files.length,
      totalBytes: files.reduce((sum, f) => sum + f.length, 0),
    },
  };
}
describe("untrusted transfer metadata", () => {
  it.each([
    "../out",
    "/out",
    "a/../../out",
    "a\\out",
    "C:out",
    "a//b",
    "a/./b",
    "NUL.txt",
    "a/COM1",
    "a. ",
    "x\u202e.txt",
    "x\n.txt",
    "a\u0000b",
    "e\u0301",
    "x\u2028.txt",
    "x\u2029.txt",
    "x\ud800.txt",
    "x\udc01.txt",
  ])("rejects unsafe path %j", (value) => expect(safeRelativePath(value)).toBe(false));
  it("preserves safe international relative names", () => expect(safeRelativePath("資料/é.txt")).toBe(true));
  it("validates a set and its pinned digest", () => {
    const { bytes, offer } = fixture();
    expect(parseOffer(offer)).toEqual(offer);
    expect(parseManifest(bytes, offer)?.files).toEqual([entry]);
    expect(parseManifest(Buffer.concat([bytes, Buffer.from(" ")]), offer)).toBeNull();
  });
  it.each([
    "http://peer.example",
    "https://user:pass@peer.example",
    "https://peer.example/elsewhere",
    "https://peer.example#x",
  ])("refuses a substituted URL %s", (origin) => {
    const { offer } = fixture();
    expect(parseOffer({ ...offer, manifestUrl: `${origin}${ROUTE_PREFIX}${setId}/manifest` })).toBeNull();
  });
  it.each([
    ["a", "a/b"],
    ["a/b", "a"],
    ["a", "A"],
    ["a", "../outside"],
  ])("refuses colliding or escaping paths %j", (...paths) => {
    const { bytes, offer } = fixture(paths.map((relativePath) => ({ ...entry, relativePath })));
    expect(parseManifest(bytes, offer)).toBeNull();
  });
  it("refuses dishonest counts and totals", () => {
    const { bytes, offer } = fixture();
    expect(parseManifest(bytes, { ...offer, totalBytes: 1 })).toBeNull();
    expect(parseManifest(bytes, { ...offer, fileCount: 2 })).toBeNull();
  });
});

it("rebuilds manifest entries from only validated fields", () => {
  const extra = {
    reason: "raw",
    outcome: "raw",
    publishedRef: "raw",
    sourceRef: "raw",
    pinned: { inode: "raw" },
    state: "arrived",
    bytesDone: 900,
  };
  const { bytes, offer } = fixture([{ ...entry, ...extra }]);
  expect(parseManifest(bytes, offer)?.files).toEqual([entry]);
});
it("enforces the file ceiling for offers and manifests, including zero-byte entries", () => {
  const files = Array.from({ length: LIMITS.files }, (_, index) => ({ ...entry, relativePath: `${index}`, length: 0 }));
  const accepted = fixture(files);
  expect(parseOffer(accepted.offer)).not.toBeNull();
  expect(parseManifest(accepted.bytes, accepted.offer)?.files).toHaveLength(LIMITS.files);
  const excessive = fixture([...files, { ...entry, relativePath: "extra", length: 0 }]);
  expect(parseOffer(excessive.offer)).toBeNull();
  expect(parseManifest(excessive.bytes, excessive.offer)).toBeNull();
});

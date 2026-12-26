import { describe, expect, it } from "vitest";
import { FILE_NOT_UTF8, FileNotUtf8Error, decodeUtf8ForEdit, isFileNotUtf8Error } from "./utf8-text-edit.js";

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

describe("decodeUtf8ForEdit", () => {
  it.each([
    ["plain text", Buffer.from("one\r\ntwo\n")],
    ["accents, emoji and a real U+FFFD", Buffer.from("caf\u00e9 \u{1F600} \uFFFD")],
    ["a byte-order mark", Buffer.from("\uFEFFone\n")],
    ["a NUL", Buffer.from("a\0b")],
    ["an empty file", Buffer.alloc(0)],
  ])("gives text that encodes back to the same bytes: %s", (_name, bytes) => {
    expect(Buffer.from(decodeUtf8ForEdit(bytes, "a.txt"), "utf8").equals(bytes)).toBe(true);
  });

  it.each([
    ["Latin-1", Buffer.from("caf\u00e9\n", "latin1")],
    ["UTF-16 with its mark", Buffer.from("\uFEFFhi", "utf16le")],
    ["a character cut at the end", Buffer.from("caf\u00e9").subarray(0, 4)],
    ["an encoded surrogate", Buffer.from([0xed, 0xa0, 0x80])],
    ["an overlong form", Buffer.from([0xc0, 0xaf])],
  ])("refuses %s, naming the file, the reason and the way on", (_name, bytes) => {
    const error = thrownBy(() => decodeUtf8ForEdit(bytes, "notes/a.txt"));

    expect(isFileNotUtf8Error(error)).toBe(true);
    expect(error).toMatchObject({ code: FILE_NOT_UTF8, platformRefusal: true });
    const { message } = error as Error;
    expect(message).toContain("'notes/a.txt' was not edited and is unchanged");
    expect(message).toContain("not valid UTF-8");
    expect(message).toContain("convert it to UTF-8 first");
    expect(message).toContain("with a command");
  });

  it("still decodes after a refusal: the shared decoder keeps nothing of the bad file", () => {
    thrownBy(() => decodeUtf8ForEdit(Buffer.from([0x61, 0xc3]), "bad.txt"));
    expect(decodeUtf8ForEdit(Buffer.from("good"), "good.txt")).toBe("good");
  });

  it("knows the refusal by its code, not its class", () => {
    expect(isFileNotUtf8Error(Object.assign(new Error("x"), { code: FILE_NOT_UTF8 }))).toBe(true);
    expect(isFileNotUtf8Error(new Error("x"))).toBe(false);
    expect(isFileNotUtf8Error(new FileNotUtf8Error("x"))).toBe(true);
  });
});

import fs from "node:fs";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { MAX_ZIP_ENTRIES } from "@/components/workspace/viewers/model/fflate-bounded";
import { checkZipExpansion, MAX_MODEL_BYTES, readModelFile } from "@/components/workspace/viewers/model/model-file";

// The bytes the 3D viewer reads: capped before the tab holds them, and a zip-based model (3MF, FreeCAD, compressed
// AMF) judged by what it says it unpacks to before anything is unpacked (model-file.ts).

/** A zip whose central directory declares `declared` bytes for its one entry, whatever it really holds. */
function zipDeclaring(declared: number): Uint8Array<ArrayBuffer> {
  const zip = new Uint8Array(zipSync({ "3D/model.model": strToU8("<model/>") }, { level: 0 }));
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let at = zip.length - 22; at >= 0; at -= 1) {
    if (view.getUint32(at, true) === 0x02014b50) {
      view.setUint32(at + 24, declared, true);
      break;
    }
  }
  return zip;
}

function streamed(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const cancel = vi.fn();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
    cancel,
  });
  return { response: new Response(body, { headers }), cancel };
}

const source = { content: "", fileName: "part.stl", directUrl: "https://gateway.test/__jobs__/workspace-file?sig=x" };

/** jsdom's File has no text(). */
function textOf(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(file);
  });
}

describe("a zip-based model", () => {
  it("is read when what it declares is modest", () => {
    expect(checkZipExpansion(zipDeclaring(8), "part.3mf")).toBeNull();
  });

  it("is refused when it declares more than the preview can hold, before anything is unpacked", () => {
    expect(checkZipExpansion(zipDeclaring(0xfffffff0), "part.3mf")).toBe("unpacks-too-large");
  });

  it("is refused when it holds too many entries", () => {
    const entries = Object.fromEntries(Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, i) => [`f${i}`, new Uint8Array(0)]));
    expect(checkZipExpansion(zipSync(entries, { level: 0 }), "part.3mf")).toBe("unpacks-too-large");
  });

  it("is refused when its archive cannot be read", () => {
    expect(checkZipExpansion(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6]), "part.amf")).toBe("unreadable-archive");
  });

  it("is not a zip when it does not start like one and its format is not always one", () => {
    expect(checkZipExpansion(strToU8("solid cube\nendsolid cube\n"), "cube.stl")).toBeNull();
    expect(checkZipExpansion(strToU8("<?xml version=\"1.0\"?><amf/>"), "part.amf")).toBeNull();
  });

  it("is judged whatever its first bytes when its format is always a zip, since the loaders find the archive from its end", () => {
    // Four bytes in front and every offset moved to match: fflate still finds and unpacks it.
    const bomb = zipDeclaring(0xfffffff0);
    const prefixed = new Uint8Array(bomb.length + 4);
    prefixed.set([1, 2, 3, 4]);
    prefixed.set(bomb, 4);
    const view = new DataView(prefixed.buffer);
    for (let at = 4; at + 4 <= prefixed.length; at += 1) {
      const signature = view.getUint32(at, true);
      if (signature === 0x02014b50) view.setUint32(at + 42, view.getUint32(at + 42, true) + 4, true);
      if (signature === 0x06054b50) view.setUint32(at + 16, view.getUint32(at + 16, true) + 4, true);
    }
    expect(checkZipExpansion(prefixed, "part.3mf")).not.toBeNull();
    expect(checkZipExpansion(prefixed, "PART.FCSTD")).not.toBeNull();
  });

  it("stops at the first entry past the budget, so a ZIP64 file declaring four billion entries is refused at once", () => {
    // 128 bytes: a ZIP64 end record declaring 0xFFFFFFFF entries. Counting them all took about twelve minutes.
    const buf = new Uint8Array(30 + 56 + 20 + 22);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint32(30, 0x06064b50, true);
    dv.setUint32(30 + 32, 0xffffffff, true);
    dv.setUint32(30 + 48, buf.length, true);
    dv.setUint32(86, 0x07064b50, true);
    dv.setUint32(86 + 8, 30, true);
    dv.setUint32(106, 0x06054b50, true);
    dv.setUint16(106 + 8, 0xffff, true);
    dv.setUint32(106 + 16, 0xffffffff, true);
    const started = Date.now();
    expect(checkZipExpansion(buf, "part.3mf")).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("unpacks with fflate 0.8.3 or later, whose ZIP64 reader no longer loops on a malformed archive", () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../node_modules/fflate/package.json"), "utf8"));
    const [major, minor, patch] = String(manifest.version).split(".").map(Number);
    expect(major > 0 || minor > 8 || (minor === 8 && patch >= 3), manifest.version).toBe(true);
  });
});

describe("reading the model", () => {
  it("refuses a file the server says is too large without reading it", async () => {
    const { response, cancel } = streamed([new Uint8Array(4)], { "content-length": String(MAX_MODEL_BYTES + 1) });
    const read = vi.spyOn(response.body!, "getReader");
    expect(await readModelFile(source, { fetch: async () => response })).toEqual({ ok: false, fault: "too-large" });
    expect(read).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("stops reading a body that runs past the cap, whatever its length said", async () => {
    const chunk = new Uint8Array(64 * 1024 * 1024);
    const { response, cancel } = streamed([chunk, chunk, chunk, chunk, chunk]);
    expect(await readModelFile(source, { fetch: async () => response })).toEqual({ ok: false, fault: "too-large" });
    expect(cancel).toHaveBeenCalled();
  });

  it("hands the viewer a File named for the format, read from the signed URL with fetch called bare", async () => {
    // A browser's fetch refuses to run as a method of any object but the window ("Illegal invocation").
    const fetchFile = vi.fn(function (this: unknown) {
      if (this !== undefined) throw new TypeError("Illegal invocation");
      return Promise.resolve(new Response(strToU8("solid cube\nendsolid cube\n")));
    });
    const result = await readModelFile(source, { fetch: fetchFile as unknown as typeof fetch });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.file.name).toBe("part.stl");
      expect(await textOf(result.file)).toBe("solid cube\nendsolid cube\n");
    }
  });

  it("says the file could not be fetched when the server refuses it", async () => {
    expect(await readModelFile(source, { fetch: async () => new Response("", { status: 404 }) })).toEqual({ ok: false, fault: "fetch-failed" });
  });

  it("reads base64 when there is no URL, a data: URL's too", async () => {
    for (const content of [btoa("solid a\nendsolid a\n"), `data:model/stl;base64,${btoa("solid a\nendsolid a\n")}`]) {
      const result = await readModelFile({ content, fileName: "a.stl" });
      expect(result.ok).toBe(true);
      if (result.ok) expect(await textOf(result.file)).toBe("solid a\nendsolid a\n");
    }
  });

  it("refuses a zip bomb dressed as a 3MF", async () => {
    const bomb = zipDeclaring(0xfffffff0);
    const result = await readModelFile({ ...source, fileName: "part.3mf" }, { fetch: async () => new Response(new Uint8Array(bomb)) });
    expect(result).toEqual({ ok: false, fault: "unpacks-too-large" });
  });
});

describe("an exported zip's entry names", () => {
  it("stay inside the zip whatever the model named its textures", async () => {
    const { zipEntryName } = await import("@/components/workspace/viewers/model/model-export");
    const taken = new Set<string>();
    const names = [
      "model.obj",
      "../../evil.png",
      "C:\\Windows\\x.dll",
      "/etc/passwd",
      "..",
      "a\u0000b.png",
      "Embedded_0.exe",
      "pic\u202Egnp.exe",
      "CON.png",
      "wood grain.jpg. ",
      "MODEL.obj",
      "tex.png",
      "tex.png",
    ].map((name) => zipEntryName(name, taken));
    expect(names).toEqual([
      "model.obj",
      "evil.png",
      "x.bin",
      "passwd.bin",
      "file.bin",
      "ab.png",
      "Embedded_0.bin",
      "picgnp.bin",
      "file-CON.png",
      "wood grain.jpg",
      "2-MODEL.obj",
      "tex.png",
      "2-tex.png",
    ]);
    for (const name of names) expect(name).not.toMatch(/[\\/]|^\./);
  });
});

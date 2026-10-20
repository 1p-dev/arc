/**
 * `Content-Disposition` for a file the `/__jobs__` routes send. A non-ASCII
 * name (Cyrillic, CJK, an emoji) must leave the quoted `filename` as ASCII and
 * carry its real form in `filename*`: Node refuses a header value with a
 * character above U+00FF, so a byte-exact name in the quoted value failed the
 * whole read with a 500 (adversarial review, N12).
 */
import { createServer, get, type IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { buildContentDisposition } from "./content-disposition.js";

function fields(header: string): { filename: string; filenameStar: string } {
  const filename = /filename="([^"]*)"/.exec(header)?.[1] ?? "";
  const filenameStar = /filename\*=UTF-8''(\S+)/.exec(header)?.[1] ?? "";
  return { filename, filenameStar };
}

/** The status a real Node response gives when this header is set: 200, or 500 when Node rejects the value. */
async function statusForHeader(header: string): Promise<number> {
  const server = createServer((_req, res) => {
    try {
      res.writeHead(200, { "Content-Disposition": header });
      res.end("body");
    } catch {
      res.writeHead(500);
      res.end("rejected");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    return await new Promise<number>((resolve, reject) => {
      get({ port }, (res: IncomingMessage) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on("error", reject);
    });
  } finally {
    server.close();
  }
}

describe("buildContentDisposition", () => {
  it.each([
    ["Отчёт за квартал.pdf", "Cyrillic"],
    ["四半期報告.pptx", "CJK"],
    ["summary ✨.pdf", "an emoji"],
  ])("keeps the quoted filename ASCII and carries %s in filename*", async (name) => {
    const header = buildContentDisposition(name, "attachment");
    const { filename, filenameStar } = fields(header);
    // The quoted name is pure printable ASCII: no character above U+007E survives.
    expect(filename).toMatch(/^[\x20-\x7e]*$/);
    // The real name is recoverable from filename*.
    expect(decodeURIComponent(filenameStar)).toBe(name);
    // A real Node response accepts the header rather than failing the read.
    expect(await statusForHeader(header)).toBe(200);
  });

  it("still replaces quotes and backslashes and leaves plain ASCII names intact", () => {
    expect(fields(buildContentDisposition('a"b\\c.pdf', "inline")).filename).toBe("a_b_c.pdf");
    expect(fields(buildContentDisposition("report.pdf", "inline")).filename).toBe("report.pdf");
  });
});

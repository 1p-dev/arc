/**
 * The seeded conversion profile stops LibreOffice reading a deck's externally
 * linked local files during conversion (N8). A default LibreOffice follows a
 * `file://` linked picture and embeds it in the PDF (checked against 24.2.7);
 * `BlockUntrustedRefererLinks` in `SOFFICE_PROFILE_SETTINGS` refuses it. Both
 * the preview and "Download as PDF" convert through this profile, so pinning it
 * here covers both.
 *
 * This runs a real LibreOffice, so it is skipped where none is installed (this
 * dev box). It runs on the hosts and in CI, where Impress is present. If the
 * setting were dropped, the outside image would appear in the PDF and the
 * width assertion would fail.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { officeModulesOf, resolveSystemSoffice } from "../../infra/system-soffice.js";
import { runSoffice, seedSofficeProfile, sofficePdfArgs } from "./soffice-run.js";

const soffice = resolveSystemSoffice();
const hasImpress = soffice !== undefined && officeModulesOf(soffice).impress;

const tempRoots: string[] = [];
afterAll(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A distinctive 37x23 PNG, so an embedded copy shows as `/Width 37` in the PDF. */
function distinctivePng(): Buffer {
  const width = 37;
  const height = 23;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0).fill(Buffer.from([10, 180, 240]))]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeAndData = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
    return Buffer.concat([len, typeAndData, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

(hasImpress ? describe : describe.skip)(
  `the conversion profile blocks a deck's file:// linked picture (${hasImpress ? "Impress found" : "skipped: no LibreOffice Impress"})`,
  () => {
    it("converts a deck that links an outside picture without reading or embedding it", async () => {
      const base = await mkdtemp(join(tmpdir(), "soffice-link-block-"));
      tempRoots.push(base);
      const outside = join(base, "outside");
      const work = join(base, "work");
      const profile = join(work, "lo-profile");
      const outDir = join(work, "out");
      await mkdir(outside, { recursive: true });
      await mkdir(work, { recursive: true });
      const picture = join(outside, "picture.png");
      await writeFile(picture, distinctivePng());
      const deck = join(work, "document.fodp");
      await writeFile(
        deck,
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
          ' xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
          ' xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
          ' xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.3"',
          ' office:mimetype="application/vnd.oasis.opendocument.presentation">',
          ' <office:body><office:presentation><draw:page draw:name="p1">',
          '  <draw:frame svg:width="9.78cm" svg:height="6.08cm" svg:x="2cm" svg:y="2cm">',
          `   <draw:image xlink:href="${pathToFileURL(picture).href}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>`,
          "  </draw:frame>",
          " </draw:page></office:presentation></office:body>",
          "</office:document>",
        ].join("\n"),
      );

      await seedSofficeProfile(profile);
      await runSoffice(soffice!, sofficePdfArgs(pathToFileURL(profile).href, outDir, deck), {
        timeoutMs: 120_000,
        cwd: work,
      });
      const pdf = await readFile(join(outDir, "document.pdf"));
      expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      // The outside picture, if embedded, is a 37x23 image XObject.
      expect(pdf.includes(Buffer.from("/Width 37"))).toBe(false);
      expect(pdf.includes(Buffer.from("/Height 23"))).toBe(false);
    }, 130_000);
  },
);

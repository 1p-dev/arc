import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import "./test-helpers/fast-coding-tools.js";
import { createOpenClawCodingTools } from "./pi-tools.js";

/**
 * pi reports every inline-image failure as a RESIZE failure, because decode and
 * resize sit behind one catch with a single message on that branch. So an image
 * it cannot decode is described as one it could not shrink, which sends the
 * reader after the wrong problem.
 *
 * The fixture here is the widely-copied 1x1 base64 PNG. It is genuinely corrupt
 * -- its IDAT chunk CRC is wrong (stored ed9fef3f against a computed efa2a75b),
 * while IHDR and IEND validate -- so the decoder is right to reject it. At 68
 * bytes, "could not be resized below the inline image size limit" is plainly
 * not the reason.
 */
const CORRUPT_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2f7z8AAAAASUVORK5CYII=",
  "base64",
);

async function readImage(buffer: Buffer, name: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-omitted-image-"));
  try {
    const file = path.join(dir, name);
    await fs.writeFile(file, buffer);
    const readTool = createOpenClawCodingTools().find((tool) => tool.name === "read");
    expect(readTool).toBeDefined();
    const result = await readTool?.execute("call-1", { path: file });
    return (result?.content ?? [])
      .map((block) => (block as { text?: string }).text ?? "")
      .join("\n");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("read tool omitted-image reporting", () => {
  it("does not blame the size limit for an image that could not be decoded", async () => {
    const text = await readImage(CORRUPT_1X1_PNG, "corrupt.png");

    // The image is still omitted -- that part is correct.
    expect(text).toContain("Image omitted");
    // But it must not claim the inline SIZE limit was the obstacle.
    expect(text).not.toContain("could not be resized below the inline image size limit");
    expect(text).toContain("could not be decoded or resized");
  });

  it("reports the byte count, which is what makes the cause diagnosable", async () => {
    const text = await readImage(CORRUPT_1X1_PNG, "corrupt.png");
    // 68 bytes is self-evidently not a size problem; a large file would be.
    expect(text).toContain(`(${CORRUPT_1X1_PNG.byteLength} bytes)`);
  });
});

import { describe, expect, it } from "vitest";
import { workspaceFileMime } from "./handler.js";

// A signed workspace-file link opened in a browser is decoded by the
// Content-Type alone. Text without a charset is read as Windows-1252, so a
// UTF-8 report full of emoji and dashes renders as mojibake.
describe("workspaceFileMime", () => {
  it("serves text types with an explicit UTF-8 charset", () => {
    expect(workspaceFileMime("/w/jobs/x/cleanup-report.md")).toBe("text/markdown; charset=utf-8");
    expect(workspaceFileMime("/w/notes.txt")).toBe("text/plain; charset=utf-8");
    expect(workspaceFileMime("/w/data.csv")).toBe("text/csv; charset=utf-8");
    expect(workspaceFileMime("/w/data.json")).toBe("application/json; charset=utf-8");
  });

  it("leaves binary and media types alone", () => {
    expect(workspaceFileMime("/w/a.png")).toBe("image/png");
    expect(workspaceFileMime("/w/a.pdf")).toBe("application/pdf");
    expect(workspaceFileMime("/w/a.mp4")).toBe("video/mp4");
    expect(workspaceFileMime("/w/a.bin")).toBe("application/octet-stream");
  });

  it("serves what an HTML preview loads from its folder with its own type, and HTML itself as a download", () => {
    expect(workspaceFileMime("/w/site/style.css")).toBe("text/css; charset=utf-8");
    expect(workspaceFileMime("/w/site/main.js")).toBe("text/javascript; charset=utf-8");
    expect(workspaceFileMime("/w/site/app.mjs")).toBe("text/javascript; charset=utf-8");
    expect(workspaceFileMime("/w/site/font.woff2")).toBe("font/woff2");
    expect(workspaceFileMime("/w/site/index.html")).toBe("application/octet-stream");
  });
});

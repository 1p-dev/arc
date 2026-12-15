import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * T-1215 / D-1215: `/activity` redirects to Live arc's Activity tab (`/apps/arc/arc-live?tab=activity`), while
 * `pages/Activity.tsx` remains in the repo until the unified inbox takes its asks.
 */
describe("/activity route redirect", () => {
  it("redirects /activity to /apps/arc/arc-live?tab=activity in App.tsx while keeping pages/Activity.tsx intact", () => {
    const appSource = readFileSync(path.join(process.cwd(), "src/App.tsx"), "utf8");
    expect(appSource).toContain('<Route path="/activity" element={<Navigate to="/apps/arc/arc-live?tab=activity" replace />} />');
    const messagesPage = readFileSync(path.join(process.cwd(), "src/pages/Activity.tsx"), "utf8");
    expect(messagesPage).toContain("export default function ActivityPage()");
  });
});

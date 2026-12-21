import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `/activity` redirects to the Dashboard page's Activity tab (`/dashboard/activity`), while
 * `pages/Activity.tsx` remains in the repo until the unified inbox retires it.
 */
describe("/activity route redirect", () => {
  it("redirects /activity to /dashboard/activity in App.tsx while keeping pages/Activity.tsx intact", () => {
    const appSource = readFileSync(path.join(process.cwd(), "src/App.tsx"), "utf8");
    expect(appSource).toContain('<Route path="/activity" element={<Navigate to="/dashboard/activity" replace />} />');
    const messagesPage = readFileSync(path.join(process.cwd(), "src/pages/Activity.tsx"), "utf8");
    expect(messagesPage).toContain("export default function ActivityPage()");
  });
});

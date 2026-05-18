import type { CSSProperties } from "react";
import { DashboardHome } from "@/components/dashboard/DashboardHome";

/**
 * Dashboard page — operator-overview entry from the sidebar nav.
 *
 * Bypasses PageShell so the dashboard can fill the full viewport
 * width. PageShell caps content at `max-w-5xl` (1024px), which left a
 * wide empty band on the right when the dashboard's own 1400px content
 * container had to live inside it. Here we manage our own scroll
 * surface and reuse the indigo radial gradient backdrop so the page
 * still matches the rest of the app's vibrant feel.
 */
const backdropStyle: CSSProperties = {
  scrollbarGutter: "stable",
  backgroundImage:
    "radial-gradient(1200px 600px at 100% 0%, hsl(var(--brand-icon) / 0.08), transparent 60%), radial-gradient(900px 700px at 0% 100%, hsl(var(--brand-icon) / 0.05), transparent 55%)",
};

export default function DashboardPage() {
  return (
    <div className="h-full overflow-auto bg-background" style={backdropStyle}>
      <div className="pt-6 pb-10">
        <DashboardHome />
      </div>
    </div>
  );
}

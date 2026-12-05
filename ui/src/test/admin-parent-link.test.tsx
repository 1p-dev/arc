import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({ on: true }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone.on }));

import { Shield } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { adminParentSection } from "@/components/shell/AdminParentLink";

/**
 * On a phone an Admin page has a back control to its section's hub in its own header row (private-repo/1p/plans/
 * mobile-shell/, section 04, "Back"; lane 4a): Accounts steps back to AI Providers.
 */

afterEach(() => {
  cleanup();
  phone.on = true;
});

function header(path: string, eyebrow?: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <PageHeader icon={Shield} title="A page" eyebrow={eyebrow} />
    </MemoryRouter>,
  );
}

describe("an Admin page's way back to its hub", () => {
  it("is the section the page belongs to, for the page and its own tabs, and none for a hub, the Overview or a detail page", () => {
    expect(adminParentSection("/admin/accounts")?.to).toBe("/admin/ai-providers");
    expect(adminParentSection("/admin/memory/accounts")?.to).toBe("/admin/memory");
    expect(adminParentSection("/admin/vault")?.to).toBe("/admin/security");
    expect(adminParentSection("/admin/vault/items")?.to).toBe("/admin/security");
    expect(adminParentSection("/admin/vault/items/abc")).toBeNull();
    expect(adminParentSection("/admin/ai-providers")).toBeNull();
    expect(adminParentSection("/admin")).toBeNull();
    expect(adminParentSection("/agents")).toBeNull();
  });

  it("shows over the title on a phone and leads to the hub", () => {
    header("/admin/accounts");
    const back = screen.getByRole("link", { name: "Back to AI Providers" });
    expect(back).toHaveAttribute("href", "/admin/ai-providers");
  });

  it("gives way to a page's own line or its own back control, and is not on a desktop", () => {
    header("/admin/accounts", "Admin");
    expect(screen.queryByRole("link", { name: /^Back to/ })).toBeNull();
    cleanup();
    render(
      <MemoryRouter initialEntries={["/admin/vault/item-1"]}>
        <PageHeader icon={Shield} title="An item" sectionBackLink={false} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("link", { name: /^Back to/ })).toBeNull();
    cleanup();
    phone.on = false;
    header("/admin/accounts");
    expect(screen.queryByRole("link", { name: /^Back to/ })).toBeNull();
  });
});

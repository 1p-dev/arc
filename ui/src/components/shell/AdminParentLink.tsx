import { ChevronLeft } from "lucide-react";
import { Link, useInRouterContext, useLocation } from "react-router-dom";

import { activeNavRoute, ADMIN_NAV, type NavNode } from "@/components/nav/nav-tree";
import { useIsMobile } from "@/hooks/use-mobile";

/**
 * The Admin section a page belongs to, when the page is one of its own (Accounts in AI Providers), or one of that
 * page's tabs one step under it (`/admin/vault/items`): the section has a hub (`to`). A detail page keeps its own back
 * control to its page and turns this off (PageHeader's `sectionBackLink`, a Vault item); a hub and the Overview have
 * none here.
 */
export function adminParentSection(pathname: string, tree: readonly NavNode[] = ADMIN_NAV): NavNode | null {
  const path = pathname.replace(/\/+$/, "");
  const route = activeNavRoute(tree, path);
  if (!route) return null;
  const extra = path.slice(route.length).split("/").filter(Boolean).length;
  if (extra > 1) return null;
  return tree.find((node) => node.to !== undefined && node.children?.some((page) => page.to === route)) ?? null;
}

/**
 * On a phone, an Admin page's back control to its section's hub, in its own header row over the title (PageHeader's
 * eyebrow; private-repo/1p/plans/mobile-shell/, section 04, "Back"): Accounts steps back to AI Providers, as the
 * desktop's Admin menu shows the section around it. The bar's Admin slot leads to the Overview, the Menu holds the
 * whole tree, and this is the one step up.
 */
export function AdminParentLink() {
  return useInRouterContext() ? <RoutedAdminParentLink /> : null;
}

function RoutedAdminParentLink() {
  const phone = useIsMobile();
  const { pathname } = useLocation();
  const section = phone ? adminParentSection(pathname) : null;
  if (!section?.to) return null;
  return (
    <p className="mb-0.5 text-xs font-medium text-muted-foreground">
      <Link
        to={section.to}
        aria-label={`Back to ${section.label}`}
        data-admin-parent-link
        className="-mx-1 -my-3 inline-flex items-center gap-0.5 rounded-md px-1 py-3 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
        {section.label}
      </Link>
    </p>
  );
}

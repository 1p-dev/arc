/**
 * The Admin menu's route space.
 *
 * Admin is an AREA, not a page: the sidebar swaps, the site-assist panel stays
 * open across every page inside it, and the mobile bottom bar marks its tab
 * active throughout. All of that needs the same question answered the same way,
 * so it is answered here once.
 */
export const ADMIN_ROOT = "/admin";

export function isAdminPath(pathname: string): boolean {
  return pathname === ADMIN_ROOT || pathname.startsWith(`${ADMIN_ROOT}/`);
}

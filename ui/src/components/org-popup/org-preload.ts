/**
 * Fetch the pop-up's chunk ahead of the press: the person's pointer or focus has reached the map button, so the
 * chunk is there by the time they press it. Never throws; a failed fetch is tried again by the real open.
 */
export const preloadOrgPopup = (): Promise<unknown> => import("./OrgPopupBody").catch(() => undefined);

export type EngramTab = "overview" | "history" | "settings";

export function engramTabForPath(pathname: string): EngramTab {
  if (pathname.endsWith("/history")) return "history";
  if (pathname.endsWith("/settings")) return "settings";
  return "overview";
}

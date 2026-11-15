import { useFavicon } from "./useFavicon";

/** The browser tab's icon. Mounted once, inside the router and the project scope, above the gates. */
export function Favicon() {
  useFavicon();
  return null;
}

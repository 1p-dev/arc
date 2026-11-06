import { LEGACY_DEFAULT_SITE_NAMES } from "../../../runtime/src/canon/legacy-names.js";

/**
 * The product's own tab and home-screen icons, built from the approved red
 * logomark (ui/scripts/generate-icons.mjs) and served from ui/public. A site
 * with no icon of its own that keeps the default name is the product itself,
 * so it gets these; the runtime's manifest lists the matching PWA icons for
 * the same site (runtime/src/branding/manifest.ts).
 */
export const PRODUCT_FAVICON_URL = "/favicon.png";
export const PRODUCT_APPLE_TOUCH_ICON_URL = "/apple-touch-icon.png";

/* The light theme's primary and its foreground (--primary and
 * --primary-foreground in index.css, private-repo/1p/plans/ui-shell/ ruling 7). Written as
 * hexes because the icon is a standalone SVG and PNG, outside the page's CSS. */
const BG = "#262523";
const FG = "#FCFCFA";
const DEFAULT_NAME = "Player One";
const DEFAULT_DESCRIPTION = "AI agent orchestration platform";

/**
 * Site names that mean the operator never named the site
 * (runtime/src/branding/defaults.ts): the default, and the default before the
 * rename, which every Branding save on an older build stored.
 */
const DEFAULT_SITE_NAMES: ReadonlySet<string> = new Set(["", DEFAULT_NAME, ...LEGACY_DEFAULT_SITE_NAMES]);

/** True when the site still carries the product's own (default) name. */
export function isDefaultSiteName(siteName: string | undefined): boolean {
  return DEFAULT_SITE_NAMES.has((siteName ?? "").trim());
}

/** Generate an SVG app icon with a single letter on a near-black rounded-rect. */
export function generateIconSvg(letter: string): string {
  const ch = (letter || "A").charAt(0).toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="96" fill="${BG}"/>
  <text x="256" y="380"
    font-family="system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif"
    font-weight="700" font-size="400" text-anchor="middle"
    fill="${FG}" letter-spacing="0"
  >${ch}</text>
</svg>`;
}

function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function svgToPngDataUrl(svg: string, size: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return reject(new Error("No 2D context"));

    const img = new Image(size, size);
    img.onload = () => {
      ctx.drawImage(img, 0, 0, size, size);
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => reject(new Error("SVG load failed"));
    img.src = svgToDataUrl(svg);
  });
}

function generateOgImageDataUrl(
  siteName: string,
  siteDescription: string,
  logoDataUrl?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 630;
    const ctx = canvas.getContext("2d");
    if (!ctx) return reject(new Error("No 2D context"));

    const draw = (logo?: HTMLImageElement) => {
      ctx.fillStyle = "#f7f5f2";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#dedbd5";
      ctx.lineWidth = 2;
      roundRect(ctx, 96, 96, 1008, 438, 28);
      ctx.fill();
      ctx.stroke();

      if (logo) {
        ctx.save();
        roundRect(ctx, 144, 159, 168, 168, 36);
        ctx.clip();
        ctx.drawImage(logo, 144, 159, 168, 168);
        ctx.restore();
      } else {
        ctx.fillStyle = BG;
        roundRect(ctx, 144, 159, 168, 168, 36);
        ctx.fill();
        ctx.fillStyle = FG;
        ctx.font = "700 118px system-ui, -apple-system, Segoe UI, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText((siteName || DEFAULT_NAME).charAt(0).toUpperCase(), 228, 247);
      }

      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillStyle = "#111827";
      ctx.font = "700 76px system-ui, -apple-system, Segoe UI, sans-serif";
      ctx.fillText(siteName || DEFAULT_NAME, 352, 234, 660);

      ctx.fillStyle = "#4b5563";
      ctx.font = "400 34px system-ui, -apple-system, Segoe UI, sans-serif";
      ctx.fillText(siteDescription || DEFAULT_DESCRIPTION, 352, 304, 680);

      resolve(canvas.toDataURL("image/png"));
    };

    if (!logoDataUrl) {
      draw();
      return;
    }

    const logo = new Image();
    logo.onload = () => draw(logo);
    logo.onerror = () => draw();
    logo.src = logoDataUrl;
  });
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

/**
 * Point every link of this rel at the href, or add one if there is none.
 * index.html links two icons (the .ico and the .png); updating only the first
 * left the second on the old asset, and a browser may pick either.
 */
function setLinkHref(rel: string, href: string, type?: string): void {
  const links = [...document.querySelectorAll<HTMLLinkElement>(`link[rel="${rel}"]`)];
  if (links.length === 0) {
    const el = document.createElement("link");
    el.rel = rel;
    document.head.appendChild(el);
    links.push(el);
  }
  for (const el of links) {
    if (type) el.type = type;
    el.href = href;
  }
}

function setMeta(selector: string, content: string): void {
  const el = document.querySelector<HTMLMetaElement>(selector);
  if (el) el.content = content;
}

/**
 * Regenerate all app icons (favicon, apple-touch-icon, PWA manifest) to
 * reflect the current site identity.  Called from SiteSettingsContext whenever
 * the site name or description changes.
 *
 * Custom assets stay as hosted URLs. Generated fallbacks use data: URLs rather
 * than blob: URLs so Safari's "Add to Home Screen" icon grabber can resolve
 * them (it cannot read blob:).
 */
export async function updateAppIcons(
  siteName: string,
  siteDescription: string,
  hasIcon: boolean,
  assetBaseUrl?: string,
  assetVersion = "0",
  hasDisplayLogo = hasIcon,
): Promise<void> {
  const letter = (siteName || "A").charAt(0).toUpperCase();
  const svg = generateIconSvg(letter);
  const svgUrl = svgToDataUrl(svg);
  const assetUrl = (name: string) =>
    `${assetBaseUrl?.replace(/\/$/, "")}/${name}?v=${encodeURIComponent(assetVersion)}`;
  // Use the server-generated hosted assets when an app icon exists. Otherwise
  // a site that keeps the default name gets the product's own icons, and any
  // other site a client-generated initial. The icon bytes are never sent to the
  // client, so all branded icons come from /__branding__ (resized, compressed,
  // transparency/opacity handled per-platform server-side).
  const useHostedIcon = hasIcon && Boolean(assetBaseUrl);
  const useProductIcon = !useHostedIcon && isDefaultSiteName(siteName);
  const useHostedLogo = hasDisplayLogo && Boolean(assetBaseUrl);

  setLinkHref(
    "icon",
    useHostedIcon ? assetUrl("favicon.png") : useProductIcon ? PRODUCT_FAVICON_URL : svgUrl,
    useHostedIcon || useProductIcon ? "image/png" : "image/svg+xml",
  );

  // Classic multi-resolution favicon.ico (generated server-side in the branding
  // kit). Linked as a distinct rel so it sits alongside the PNG icon; browsers
  // and "add to home screen" tools that still prefer .ico pick it up. Re-set
  // with the ?v= cache-buster so a brand change refreshes the cached icon.
  setLinkHref(
    "shortcut icon",
    useHostedIcon ? assetUrl("favicon.ico") : useProductIcon ? PRODUCT_FAVICON_URL : svgUrl,
    useHostedIcon ? "image/x-icon" : useProductIcon ? "image/png" : "image/svg+xml",
  );

  try {
    setLinkHref(
      "apple-touch-icon",
      useHostedIcon
        ? assetUrl("apple-touch-icon.png")
        : useProductIcon
          ? PRODUCT_APPLE_TOUCH_ICON_URL
          : await svgToPngDataUrl(svg, 180),
    );

    // Update iOS PWA title meta
    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-title"]',
    );
    if (meta) meta.content = siteName || "Player One";

    const ogImage = useHostedLogo
      ? assetUrl("og.svg")
      : await generateOgImageDataUrl(siteName, siteDescription, undefined);
    setMeta('meta[property="og:image"]', ogImage);
    setMeta('meta[name="twitter:image"]', ogImage);

    // The PWA manifest is intentionally NOT generated here. The server owns it:
    // index.html links /__branding__/manifest.webmanifest, which the runtime
    // serves (runtime/src/branding/http-handler.ts) — same-origin,
    // per-instance branded, and small because it references icon URLs rather
    // than inlining them (see site-settings.ts). The old client path built a
    // manifest with base64 PNG icons inlined and pointed the link at a blob:
    // URL, which bloated to hundreds of KB AND is blocked by the CSP
    // (default-src 'self' rejects blob: manifests) — so it overwrote the
    // server's working link with one that never loaded. Let the server win.
  } catch {
    // PNG generation can fail in non-browser contexts; favicon still works.
  }
}

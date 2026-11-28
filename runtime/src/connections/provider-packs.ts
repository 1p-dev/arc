import type { ConnectionManifest, ConnectionPresentation } from "./types.js";

/**
 * What the Connections page and the agents show of each built-in provider: what
 * it gives, how to group it, and its terms. A provider is data on the common
 * connection core, and an extension's adapter brings its own by setting
 * `presentation` on its manifest, which wins over anything here.
 */
/** A brand mark as an address the page can draw, so the page itself knows no provider. */
function mark(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const GOOGLE_MARK = mark(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.5 0 6.7 1.2 9.2 3.6l6.9-6.9C35.9 2.4 30.5 0 24 0 14.6 0 6.5 5.4 2.6 13.2l8 6.2C12.5 13.6 17.8 9.5 24 9.5z"/><path fill="#4285F4" d="M46.9 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.9c-.6 3-2.2 5.5-4.7 7.2l7.7 6c4.5-4.2 7-10.3 7-17.7z"/><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-8-6.2C.9 16.4 0 20.1 0 24s.9 7.6 2.6 10.8l7.9-6.2z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.7-6c-2.1 1.4-4.9 2.3-8.2 2.3-6.2 0-11.5-4.2-13.4-9.9l-8 6.2C6.5 42.6 14.6 48 24 48z"/></svg>',
);
const MICROSOFT_MARK = mark(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#F25022" d="M1 1h10.5v10.5H1z"/><path fill="#7FBA00" d="M12.5 1H23v10.5H12.5z"/><path fill="#00A4EF" d="M1 12.5h10.5V23H1z"/><path fill="#FFB900" d="M12.5 12.5H23V23H12.5z"/></svg>',
);
const DROPBOX_MARK = mark(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="#0061ff"><path d="M8 2L0 7l8 5 8-5-8-5zm16 0L16 7l8 5 8-5-8-5zM0 17l8 5 8-5-8-5-8 5zm24-5l-8 5 8 5 8-5-8-5zM8 24l8 5 8-5-8-5-8 5z" /></svg>',
);
const ONEDRIVE_MARK = mark(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#0078d4"><path d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96z" /></svg>',
);
const BOX_MARK = mark(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="1" y="1" width="22" height="22" rx="5" fill="#0061d5"/><g fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"><path d="M4.6 8v7.6"/><circle cx="6.9" cy="13.3" r="2.3"/><circle cx="12.6" cy="13.3" r="2.3"/><path d="M16.6 11l3.8 4.6M20.4 11l-3.8 4.6"/></g></svg>',
);
const CUSTOM_OAUTH_MARK = mark(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="1" y="1" width="22" height="22" rx="5" fill="#4f46e5"/><g fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9.2" cy="12" r="3.4"/><path d="M12.6 12h6.8M16.8 12v2.4M19.4 12v1.8"/></g></svg>',
);

/**
 * Google's product marks, drawn simply, for the services a Google connection
 * offers: a choice of products shows the products. Gmail and Drive are their
 * marks; the others are each product's tile in its own colour.
 */
const GOOGLE_PRODUCT_MARKS: Record<string, string> = {
  gmail: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="52 42 88 66"><path fill="#4285f4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6"/><path fill="#34a853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15"/><path fill="#fbbc04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2"/><path fill="#ea4335" d="M72 74V48l24 18 24-18v26L96 92"/><path fill="#c5221f" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2"/></svg>',
  ),
  drive: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 87.3 78"><path fill="#0066da" d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z"/><path fill="#00ac47" d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z"/><path fill="#ea4335" d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z"/><path fill="#00832d" d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z"/><path fill="#2684fc" d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z"/><path fill="#ffba00" d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z"/></svg>',
  ),
  calendar: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect x="6" y="6" width="36" height="36" rx="4" fill="#fff" stroke="#4285f4" stroke-width="3"/><path fill="#4285f4" d="M6 10a4 4 0 0 1 4-4h28a4 4 0 0 1 4 4v6H6z"/><text x="24" y="37" font-family="Arial,Helvetica,sans-serif" font-size="17" font-weight="700" fill="#1a73e8" text-anchor="middle">31</text></svg>',
  ),
  docs: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path fill="#4285f4" d="M12 4h17l11 11v27a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/><path fill="#a1c2fa" d="M29 4v9a2 2 0 0 0 2 2h9z"/><path fill="#fff" d="M17 24h16v2.5H17zm0 5h16v2.5H17zm0 5h11v2.5H17z"/></svg>',
  ),
  sheets: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path fill="#0f9d58" d="M12 4h17l11 11v27a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/><path fill="#87ceac" d="M29 4v9a2 2 0 0 0 2 2h9z"/><path fill="#fff" d="M16 22h16v14H16zm2.5 2.5v3.3h4.3v-3.3zm6.7 0v3.3h4.3v-3.3zm-6.7 5.7v3.3h4.3v-3.3zm6.7 0v3.3h4.3v-3.3z"/></svg>',
  ),
  slides: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path fill="#f4b400" d="M12 4h17l11 11v27a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/><path fill="#fadb8a" d="M29 4v9a2 2 0 0 0 2 2h9z"/><path fill="#fff" d="M16 23h16v12H16zm2.5 2.5v7h11v-7z"/></svg>',
  ),
  tasks: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="19" fill="#1a73e8"/><path fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" d="m15.5 24.5 6 6 11-12"/><circle cx="37" cy="37" r="5" fill="#fbbc04"/></svg>',
  ),
  admin: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path fill="#5f6368" d="M24 4 8 10v12c0 10 7 18.5 16 22 9-3.5 16-12 16-22V10z"/><circle cx="24" cy="20" r="5" fill="#fff"/><path fill="#fff" d="M15 33c1.5-4.5 5-7 9-7s7.5 2.5 9 7z"/></svg>',
  ),
  youtube: mark(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path fill="#ff0000" d="M43.2 14.3a5 5 0 0 0-3.5-3.5C36.6 10 24 10 24 10s-12.6 0-15.7.8a5 5 0 0 0-3.5 3.5C4 17.4 4 24 4 24s0 6.6.8 9.7a5 5 0 0 0 3.5 3.5C11.4 38 24 38 24 38s12.6 0 15.7-.8a5 5 0 0 0 3.5-3.5c.8-3.1.8-9.7.8-9.7s0-6.6-.8-9.7z"/><path fill="#fff" d="M20 30V18l10.4 6z"/></svg>',
  ),
};

const GOOGLE_PACK = {
  iconUrl: GOOGLE_MARK,
  brand: "Google",
  accent: "#1a73e8",
  termsUrl: "https://policies.google.com/terms",
  privacyUrl: "https://policies.google.com/privacy",
};
const MICROSOFT_TERMS = {
  termsUrl: "https://www.microsoft.com/servicesagreement",
  privacyUrl: "https://privacy.microsoft.com/privacystatement",
};

const PROVIDER_PACKS: Readonly<Record<string, ConnectionPresentation>> = {
  "google-workspace": {
    group: "accounts",
    gives: ["email", "storage", "calendar", "documents", "tasks"],
    ...GOOGLE_PACK,
    optionIcons: GOOGLE_PRODUCT_MARKS,
  },
  "custom-oauth": {
    group: "accounts",
    gives: [],
    iconUrl: CUSTOM_OAUTH_MARK,
    brand: "Custom OAuth",
    accent: "#4f46e5",
  },
  "microsoft-365": {
    group: "accounts",
    gives: ["email"],
    iconUrl: MICROSOFT_MARK,
    brand: "Microsoft",
    accent: "#0078d4",
    ...MICROSOFT_TERMS,
  },
  onedrive: {
    group: "storage",
    gives: ["storage"],
    ...MICROSOFT_TERMS,
    iconUrl: ONEDRIVE_MARK,
    brand: "Microsoft",
    accent: "#0078d4",
  },
  dropbox: {
    group: "storage",
    gives: ["storage"],
    iconUrl: DROPBOX_MARK,
    accent: "#0061ff",
    termsUrl: "https://www.dropbox.com/terms",
    privacyUrl: "https://www.dropbox.com/privacy",
  },
  box: {
    group: "storage",
    gives: ["storage"],
    iconUrl: BOX_MARK,
    accent: "#0061d5",
    termsUrl: "https://www.box.com/legal/termsofservice",
    privacyUrl: "https://www.box.com/legal/privacypolicy",
  },
};

/** The manifest with what a person and an agent are shown of its provider. */
export function withProviderPack(manifest: ConnectionManifest): ConnectionManifest {
  const presentation = manifest.presentation ?? PROVIDER_PACKS[manifest.id];
  return presentation ? { ...manifest, presentation: structuredClone(presentation) } : manifest;
}

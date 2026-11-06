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

const GOOGLE_PACK = {
  iconUrl: GOOGLE_MARK,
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
  },
  "microsoft-365": { group: "accounts", gives: ["email"], iconUrl: MICROSOFT_MARK, ...MICROSOFT_TERMS },
  onedrive: { group: "storage", gives: ["storage"], ...MICROSOFT_TERMS, iconUrl: ONEDRIVE_MARK },
  dropbox: {
    group: "storage",
    gives: ["storage"],
    iconUrl: DROPBOX_MARK,
    termsUrl: "https://www.dropbox.com/terms",
    privacyUrl: "https://www.dropbox.com/privacy",
  },
  box: {
    group: "storage",
    gives: ["storage"],
    iconUrl: BOX_MARK,
    termsUrl: "https://www.box.com/legal/termsofservice",
    privacyUrl: "https://www.box.com/legal/privacypolicy",
  },
};

/** The manifest with what a person and an agent are shown of its provider. */
export function withProviderPack(manifest: ConnectionManifest): ConnectionManifest {
  const presentation = manifest.presentation ?? PROVIDER_PACKS[manifest.id];
  return presentation ? { ...manifest, presentation: structuredClone(presentation) } : manifest;
}

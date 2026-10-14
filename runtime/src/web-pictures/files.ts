/**
 * The fetched-picture store's files and its address on this instance: the one
 * place both the store (`store.ts`, which writes) and the read route
 * (`route.ts`, which serves) take them from. Kept free of the network and the
 * card code so the gateway's HTTP routes can import the route without either.
 *
 * A picture the web tools found (a search thumbnail, a page's preview) is
 * fetched once by the runtime and kept as `<dir>/<key>.<ext>`, where the key
 * is a keyed hash of the source address and the extension is the type its
 * bytes were sniffed as. The browser loads it from this instance's own origin
 * at `/__avatars__/web/<key>/<name>.<ext>`: under the existing avatar prefix,
 * which every deployment's proxy already sends to the gateway, as the A2A
 * shared pictures and the project pictures do.
 */

import { playerOneStatePath } from "../canon/paths.js";

/** The URL path the read route answers under, on the avatar route. */
export const WEB_PICTURE_URL_PREFIX = "/__avatars__/web";

/** The four raster types the store keeps, by the extension it names them with. Never SVG. */
export const WEB_PICTURE_TYPES = Object.freeze({
  jpg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
} as const);

export type WebPictureExt = keyof typeof WEB_PICTURE_TYPES;

export const WEB_PICTURE_EXTS = Object.freeze(Object.keys(WEB_PICTURE_TYPES) as WebPictureExt[]);

/**
 * How long a kept picture lives after it was last fetched, asked for again or
 * served: a week. The route serves nothing older and the store's sweep
 * removes it.
 */
export const WEB_PICTURE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** A kept picture used again after this long has its lifetime renewed (by the store or the route). */
export const WEB_PICTURE_RENEW_AFTER_MS = 24 * 60 * 60 * 1000;

/** A key: 128 bits of a keyed hash, in hex. */
export const WEB_PICTURE_KEY_PATTERN = /^[0-9a-f]{32}$/;

/** The readable name after the key in a picture's address: lower-case words and hyphens. */
export const WEB_PICTURE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const WEB_PICTURE_NAME_MAX_CHARS = 48;

/**
 * Where the pictures live: the state dir's runtime cache, which a backup
 * leaves behind (`backup/census.ts`, `state/cache`: "Caches the runtime
 * refills").
 */
export function resolveWebPicturesDir(): string {
  return playerOneStatePath("cache", "web-pictures");
}

export function webPictureFileName(key: string, ext: WebPictureExt): string {
  return `${key}.${ext}`;
}

/** The key and extension a stored file's name carries, or null for anything else in the folder. */
export function parseWebPictureFileName(name: string): { key: string; ext: WebPictureExt } | null {
  const dot = name.indexOf(".");
  if (dot <= 0) {
    return null;
  }
  const key = name.slice(0, dot);
  const ext = name.slice(dot + 1);
  if (!WEB_PICTURE_KEY_PATTERN.test(key) || !(WEB_PICTURE_EXTS as readonly string[]).includes(ext)) {
    return null;
  }
  return { key, ext: ext as WebPictureExt };
}

/** The path of one picture's address, after the origin. */
export function webPicturePath(key: string, name: string, ext: WebPictureExt): string {
  return `${WEB_PICTURE_URL_PREFIX}/${key}/${name}.${ext}`;
}

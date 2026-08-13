/*
 * LoginLogo — the sign-in screen's brand mark.
 *
 * The sign-in screen always shows the Easy logo, never tenant branding. It
 * renders on the dark slate brand surface (EASY_SURFACE), so it uses the WHITE
 * colourway: the default wordmark's letterforms are #1F272E, the exact value of
 * that surface, so the dark variant lands invisibly and only the brand stripes
 * show. The asset is transparent, so it needs no backing plate.
 *
 * This deliberately replaces the earlier pre-auth branding lookup, which read
 * /__branding__/settings.json and preferred the tenant's topbar or site logo.
 * That put a tenant's light-surface display asset on a dark panel with nothing
 * guaranteeing it would read -- exactly how it failed. Operator decision on
 * 2026-08-14: the sign-in screen is Easy's, so there is no logo to choose and
 * no pre-auth fetch to make.
 */

export interface LoginLogoProps {
  /** Height/margin utilities for the mark. */
  className?: string;
}

export function LoginLogo({ className = "" }: LoginLogoProps) {
  return (
    <img
      src="/easy-wordmark-white.png"
      alt="easy"
      // block + self-start stop the flex parent stretching the image; w-auto
      // + max-w-full preserve the wordmark's intrinsic ratio.
      className={`block self-start w-auto max-w-full select-none ${className}`}
      draggable={false}
    />
  );
}

export default LoginLogo;

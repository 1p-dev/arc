/** Solid warning sign: filled amber triangle with a dark exclamation. An inline
 *  SVG (Twemoji-style) rather than a stroke icon or the ⚠️ emoji, so it renders
 *  large, saturated, and identically on every platform. */
export const WarningSign = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 22h16a2 2 0 0 0 1.73-4Z"
      fill="#fbbf24"
      stroke="#f59e0b"
      strokeWidth="1"
      strokeLinejoin="round"
    />
    <path d="M12 9.2v4.4" stroke="#451a03" strokeWidth="2.2" strokeLinecap="round" />
    <path d="M12 17.3h.01" stroke="#451a03" strokeWidth="2.7" strokeLinecap="round" />
  </svg>
);

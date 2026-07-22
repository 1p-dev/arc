// The green "Easy gateway is working" header shown above a provider-side
// failure. Kept as a shared component so every error surface that needs to
// reassure the user -- Easy itself is healthy, the fault is upstream at their
// model / LLM provider -- renders the identical block. Pair it with a divider
// and the actual error beneath it inside a single card container.

/** Solid success badge: a filled green circle with a white check. An inline SVG
 *  (Twemoji-style) rather than a stroke icon, so it renders large, saturated and
 *  identically on every platform -- the green counterpart to the error card's
 *  WarningSign, drawn at the same size. */
const GatewayOkSign = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="#10b981" stroke="#059669" strokeWidth="1" />
    <path
      d="M7 12.4 10.8 16.2 17.3 8.2"
      fill="none"
      stroke="#ffffff"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Green reassurance header: a big success badge, an "Easy gateway is working"
 *  title and a one-line description, laid out exactly like the error row beneath
 *  it (same 9x9 icon, same title/description rhythm). The caller decides when to
 *  show it -- only on failures that are genuinely the provider's fault, never an
 *  Easy/session-side fault -- and pairs it with a divider before the error. */
export const EasyGatewayOkHeader = ({
  description = "This is a problem with your intelligence provider.",
}: {
  description?: string;
}) => (
  <div className="flex items-start gap-3">
    <GatewayOkSign className="w-9 h-9 shrink-0 -mt-1" />
    <div className="min-w-0 flex-1">
      <div className="text-sm font-semibold text-foreground break-words">Easy is working</div>
      <div className="mt-1 text-[12px] text-muted-foreground break-words">
        {description}
      </div>
    </div>
  </div>
);

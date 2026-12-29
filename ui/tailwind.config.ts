import type { Config } from "tailwindcss";
import tailwindcssAnimate from "tailwindcss-animate";
import tailwindcssTypography from "@tailwindcss/typography";
import tailwindScrollbarHide from "tailwind-scrollbar-hide";

export default {
  darkMode: ["class"],
  content: [
    "./pages/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./app/**/*.{ts,tsx}",
    "./src/**/*.{ts,tsx}",
    // Test files are never shipped; scanning them pulls regex literals and test
    // fixtures into the production stylesheet (cards.test.ts's
    // `/uc-track[^{]*:focus(?!-visible|-within)/` emitted a selectorless
    // `{ visibility: visible !important }` rule that triggered esbuild's
    // css-syntax-error warning).
    "!./src/**/*.{test,spec}.{ts,tsx}",
    "!./src/test/**/*.{ts,tsx}",
  ],
  prefix: "",
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px",
      },
    },
    extend: {
      /* Font-size scale uses Tailwind defaults (12/14/16/18/20/24/30/36px)
       * which matches the SiGMA Figma typography exactly. */
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'Roboto', '"Helvetica Neue"', 'Arial', 'sans-serif'],
        /* Display face for the homepage hero ("How can {agent} help today?").
         * Newsreader is a contemporary text serif: moderate contrast, upright
         * and warm, set at regular weight rather than the editorial display
         * cut Instrument Serif gave. Variable on optical size, which the
         * browser drives from the font-size, so the hero gets the display
         * drawing without asking. Swap this line, the index.html link and the
         * useHeroFontReady probe together to change the look. */
        display: ['Newsreader', 'ui-serif', 'Georgia', 'Cambria', '"Times New Roman"', 'Times', 'serif'],
      },
      /* The phone's own room, the four safe-area tokens in index.css
       * (private-repo/1p/plans/mobile-shell/, section 02): pb-safe-bottom,
       * pt-safe-top, top-safe-top, h-safe-top and the rest. Only the phone's
       * frame, the overlay primitives and the full-screen surfaces use them
       * (src/test/safe-area-owners.test.ts). */
      spacing: {
        "safe-top": "var(--safe-top)",
        "safe-right": "var(--safe-right)",
        "safe-bottom": "var(--safe-bottom)",
        "safe-left": "var(--safe-left)",
      },
      letterSpacing: {
        /* Figma applies a subtle negative tracking on Inter (~-0.02em across the
         * scale: -0.32px on 16px titles, -0.28px on 14px body, -0.24px on 12px
         * small text). We collapse all three to a single utility class. */
        figma: "-0.02em",
      },
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        page: "hsl(var(--page))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        warning: {
          DEFAULT: "hsl(var(--warning))",
          foreground: "hsl(var(--warning-foreground))",
        },
        success: {
          DEFAULT: "hsl(var(--success))",
          foreground: "hsl(var(--success-foreground))",
        },
        info: {
          DEFAULT: "hsl(var(--info))",
          foreground: "hsl(var(--info-foreground))",
        },
        sidebar: {
          DEFAULT: "hsl(var(--sidebar-background))",
          foreground: "hsl(var(--sidebar-foreground))",
          primary: "hsl(var(--sidebar-primary))",
          "primary-foreground": "hsl(var(--sidebar-primary-foreground))",
          accent: "hsl(var(--sidebar-accent))",
          "accent-foreground": "hsl(var(--sidebar-accent-foreground))",
          border: "hsl(var(--sidebar-border))",
          ring: "hsl(var(--sidebar-ring))",
        },
        /*
         * The accent: the primary tone in each theme (private-repo/1p/plans/ui-shell/
         * ruling 7 and B24). It was once the design's indigo; that and the
         * navy are retired, and so is the tenant's own accent colour
         * (B66, 2026-10-13). Use `text-brand-icon` for anything meant to
         * read as the accent.
         */
        "brand-icon": "hsl(var(--brand-icon))",
      },
      /* Readable text tones: text-destructive, text-success and text-warning
       * map to the --tone-*-fg shades (4.5:1 or more on the page, on a card
       * and on their own tint in both themes), while backgrounds, borders,
       * rings and *-foreground labels on solid fills keep colors.* unchanged. */
      textColor: {
        destructive: {
          DEFAULT: "hsl(var(--tone-danger-fg))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        success: {
          DEFAULT: "hsl(var(--tone-success-fg))",
          foreground: "hsl(var(--success-foreground))",
        },
        warning: {
          DEFAULT: "hsl(var(--tone-warning-fg))",
          foreground: "hsl(var(--warning-foreground))",
        },
      },
      borderRadius: {
        "2xl": "calc(var(--radius) + 6px)",
        xl: "calc(var(--radius) + 2px)",
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      /* The three elevation tiers (dev-skills/ui-surfaces), one token each in
       * index.css with a light and a dark value, so `shadow-raised` is the
       * tier and never a composed shadow. */
      boxShadow: {
        surface: "var(--shadow-surface)",
        raised: "var(--shadow-raised)",
        floating: "var(--shadow-floating)",
      },
      keyframes: {
        "accordion-down": {
          from: {
            height: "0",
          },
          to: {
            height: "var(--radix-accordion-content-height)",
          },
        },
        "accordion-up": {
          from: {
            height: "var(--radix-accordion-content-height)",
          },
          to: {
            height: "0",
          },
        },
        // CollapsibleContent (components/ui/collapsible.tsx): the same, at Radix's measured height of a collapsible.
        // The move carries its own clip, for a body that stands in none once it is open (`clipsAtRest={false}`).
        "collapsible-down": {
          from: { height: "0", overflow: "hidden" },
          to: { height: "var(--radix-collapsible-content-height)", overflow: "hidden" },
        },
        "collapsible-up": {
          from: { height: "var(--radix-collapsible-content-height)", overflow: "hidden" },
          to: { height: "0", overflow: "hidden" },
        },
        thinking: {
          "0%, 100%": { height: "0.75rem", opacity: "0.4" },
          "50%": { height: "1.25rem", opacity: "1" },
        },
        "logo-pop": {
          "0%": { opacity: "0", transform: "scale(0.8)" },
          "60%": { opacity: "1", transform: "scale(1.06)" },
          "100%": { opacity: "1", transform: "scale(1)" },
        },
        // Zoom + bounce a recent-agent card in when it (re)enters the row.
        "card-bounce-in": {
          "0%": { opacity: "0", transform: "scale(0.3)" },
          "55%": { opacity: "1", transform: "scale(1.12)" },
          "75%": { transform: "scale(0.96)" },
          "100%": { opacity: "1", transform: "scale(1)" },
        },
        // Continuous upward stream of chevrons (hover hint above the prompt
        // card). Translates by exactly one chevron step (icon 16px minus the
        // 8px overlap from -space-y-2) so the marquee loop is seamless.
        "chevron-stream": {
          from: { transform: "translateY(0)" },
          to: { transform: "translateY(-8px)" },
        },
        // Bounce + slight twist for the runtime connection modal as it enters.
        "gateway-bounce-twist": {
          "0%": { opacity: "0", transform: "scale(0.85) rotate(-8deg)" },
          "55%": { opacity: "1", transform: "scale(1.06) rotate(3deg)" },
          "75%": { transform: "scale(0.98) rotate(-1deg)" },
          "100%": { opacity: "1", transform: "scale(1) rotate(0deg)" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        // An expand in 220 ms ease-out, the exit shorter and ease-in (dev-skills/ui-motion, the timing table).
        "collapsible-down": "collapsible-down 220ms cubic-bezier(0.22, 1, 0.36, 1)",
        "collapsible-up": "collapsible-up 160ms ease-in",
        "thinking-1": "thinking 1.2s ease-in-out infinite",
        "thinking-2": "thinking 1.2s ease-in-out 0.2s infinite",
        "thinking-3": "thinking 1.2s ease-in-out 0.4s infinite",
        // Fade + slight overshoot bounce when the brand logo first paints.
        "logo-pop": "logo-pop 0.2s cubic-bezier(0.34, 1.56, 0.64, 1) both",
        "card-bounce-in": "card-bounce-in 0.42s ease-out both",
        "chevron-stream": "chevron-stream 0.4s linear infinite",
        "gateway-bounce-twist": "gateway-bounce-twist 0.55s cubic-bezier(0.34, 1.56, 0.64, 1) both",
      },
    },
  },
  plugins: [tailwindcssAnimate, tailwindcssTypography, tailwindScrollbarHide],
} satisfies Config;

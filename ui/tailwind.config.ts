import type { Config } from "tailwindcss";
import tailwindcssAnimate from "tailwindcss-animate";
import tailwindcssTypography from "@tailwindcss/typography";
import tailwindScrollbarHide from "tailwind-scrollbar-hide";

export default {
  darkMode: ["class"],
  content: ["./pages/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./app/**/*.{ts,tsx}", "./src/**/*.{ts,tsx}"],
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
        /* Display serif for the homepage hero ("How can {agent} help today?").
         * Instrument Serif is an elegant single-weight editorial face -- swap
         * this one line (and the index.html font link) to change the look. */
        serif: ['"Instrument Serif"', 'ui-serif', 'Georgia', 'Cambria', '"Times New Roman"', 'Times', 'serif'],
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
         * Brand indigo (#5354D8) — the vibrant blue-purple the design
         * team uses for sidebar/topbar nav glyphs. Distinct from the
         * darker brand-navy (`--brand-950` / sidebar-primary) used for
         * filled pills and the topbar background. Use `text-brand-icon`
         * on any Lucide/SVG icon to match the Figma color exactly.
         */
        "brand-icon": "hsl(var(--brand-icon))",
      },
      borderRadius: {
        "2xl": "calc(var(--radius) + 6px)",
        xl: "calc(var(--radius) + 2px)",
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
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
        // Homepage hero entrance: a slight zoom up with a soft bounce, played
        // once the serif font has loaded.
        "hero-pop": {
          "0%": { opacity: "0", transform: "scale(0.9)" },
          "55%": { opacity: "1", transform: "scale(1.04)" },
          "78%": { transform: "scale(0.99)" },
          "100%": { opacity: "1", transform: "scale(1)" },
        },
        // Slides the gradient on the centred example-prompt card's border.
        // Second background layer (the border gradient) pans; the first (the
        // card fill) stays put.
        "border-pan": {
          from: { backgroundPosition: "0% 0%, 0% 50%" },
          to: { backgroundPosition: "0% 0%, 200% 50%" },
        },
        // Gentle magical wiggle for the example-prompt box's wand icon.
        "wand-wiggle": {
          "0%, 100%": { transform: "rotate(-7deg) translateY(0)" },
          "25%": { transform: "rotate(7deg) translateY(-1px)" },
          "50%": { transform: "rotate(-5deg) translateY(0)" },
          "75%": { transform: "rotate(7deg) translateY(-1px)" },
        },
        // Continuous upward stream of chevrons (hover hint above the prompt
        // card). Translates by exactly one chevron step (icon 16px minus the
        // 8px overlap from -space-y-2) so the marquee loop is seamless.
        "chevron-stream": {
          from: { transform: "translateY(0)" },
          to: { transform: "translateY(-8px)" },
        },
        // The hand/pointer icon "taps" — a quick press down + release on a
        // loop, with a rest between taps.
        "pointer-tap": {
          "0%, 65%, 100%": { transform: "translateY(0) scale(1)" },
          "75%": { transform: "translateY(1.5px) scale(0.86)" },
          "85%": { transform: "translateY(0) scale(1)" },
        },
        // Bounce + slight twist for the gateway connection modal as it enters.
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
        "thinking-1": "thinking 1.2s ease-in-out infinite",
        "thinking-2": "thinking 1.2s ease-in-out 0.2s infinite",
        "thinking-3": "thinking 1.2s ease-in-out 0.4s infinite",
        // Fade + slight overshoot bounce when the brand logo first paints.
        "logo-pop": "logo-pop 0.2s cubic-bezier(0.34, 1.56, 0.64, 1) both",
        "card-bounce-in": "card-bounce-in 0.42s ease-out both",
        "hero-pop": "hero-pop 0.5s ease-out both",
        "border-pan": "border-pan 3s linear infinite",
        "wand-wiggle": "wand-wiggle 2.6s ease-in-out infinite",
        "chevron-stream": "chevron-stream 0.4s linear infinite",
        "pointer-tap": "pointer-tap 1.5s ease-in-out infinite",
        "gateway-bounce-twist": "gateway-bounce-twist 0.55s cubic-bezier(0.34, 1.56, 0.64, 1) both",
      },
    },
  },
  plugins: [tailwindcssAnimate, tailwindcssTypography, tailwindScrollbarHide],
} satisfies Config;

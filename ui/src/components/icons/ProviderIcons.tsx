
export function AnthropicBurst({ className }: { className?: string }) {
  // Official Anthropic "A" wordmark glyph (Simple Icons, viewBox 0 0 24 24).
  // The notch on the lower-left is part of the official mark.
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      role="img"
      aria-label="Anthropic"
    >
      <path d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5527h3.7442L10.5363 3.541Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z" />
    </svg>
  );
}

export function OllamaLlama({ className }: { className?: string }) {
  // Stylized llama head — two tall pointed ears, rounded head, two dot eyes,
  // and an oval snout with a small keyhole nose. Drawn with currentColor so
  // the navy topbar can flip it to white via Tailwind text-white. Single-path
  // strokes are baked into filled shapes so the icon stays crisp at 20px.
  return (
    <svg
      viewBox="0 0 64 64"
      fill="currentColor"
      className={className}
      role="img"
      aria-label="Ollama"
    >
      {/* Head + body silhouette */}
      <path d="M19 8c.6-2.3 2.4-4 4.6-4 2.7 0 4.9 2.2 4.9 4.9v8.3c1-.1 2-.2 3.1-.2h.8c1.1 0 2.1.1 3.1.2V8.9C35.5 6.2 37.7 4 40.4 4c2.2 0 4 1.7 4.6 4 .3 1.1.4 2.4.4 3.7v9.1c4.7 3 7.6 7.6 7.6 12.7v9.2c0 7.1-5.6 13-13 14.7v3c0 1.9-1.6 3.6-3.6 3.6h-9.8c-2 0-3.6-1.6-3.6-3.6v-3c-7.4-1.7-13-7.6-13-14.7v-9.2c0-5.1 2.9-9.7 7.6-12.7v-9.1c0-1.3.1-2.6.4-3.7zm5.4 26.5c-1.7 0-3 1.3-3 3s1.3 3 3 3 3-1.3 3-3-1.3-3-3-3zm15.2 0c-1.7 0-3 1.3-3 3s1.3 3 3 3 3-1.3 3-3-1.3-3-3-3z" />
      {/* Snout */}
      <ellipse cx="32" cy="46" rx="9" ry="7" fill="white" />
      <path d="M32 39c5 0 9 3.1 9 7s-4 7-9 7-9-3.1-9-7 4-7 9-7zm0 2c-3.9 0-7 2.2-7 5s3.1 5 7 5 7-2.2 7-5-3.1-5-7-5z" />
      {/* Nose / keyhole */}
      <path d="M32 43.5c-1 0-1.8.6-1.8 1.4 0 .4.2.7.5.9l-.4 2.5c-.1.5.3 1 .8 1h1.7c.5 0 .9-.5.8-1l-.4-2.5c.3-.2.5-.5.5-.9 0-.8-.8-1.4-1.7-1.4z" />
    </svg>
  );
}

export function OpenAISwirl({ className }: { className?: string }) {
  // Official OpenAI blossom/knot mark (Simple Icons, viewBox 0 0 24 24).
  // fillRule="evenodd" matters — the path includes interior subpaths
  // (the knot) that must be subtracted from the outer blossom for the
  // logo to read correctly. Without it, the inner cut-outs fill solid
  // and the iconic knot disappears.
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      clipRule="evenodd"
      className={className}
      role="img"
      aria-label="OpenAI"
    >
      <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9 6.0651 6.0651 0 0 0-4.5772-2.0407 6.0463 6.0463 0 0 0-5.7635 4.1854 5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7782-4.2057 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1255a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654 2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.5093-2.6067-1.4997z" />
    </svg>
  );
}

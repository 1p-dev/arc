import { Database, Server, TerminalSquare } from "lucide-react";

// ---------------------------------------------------------------------------
// Brand glyphs — inline SVGs so we don't need to bundle external logo files.
// Sized to fit a 56px round container; colors match each service's brand.
// ---------------------------------------------------------------------------

export function GoogleDriveGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 87.3 78" className={className} aria-label="Google Drive">
      <path d="M6.6 66.85l3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3L27.5 53H0c0 1.55.4 3.1 1.2 4.5z" fill="#0066da" />
      <path d="M43.65 25L29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3L1.2 48.4C.4 49.8 0 51.35 0 52.9h27.5z" fill="#00ac47" />
      <path d="M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5H59.7l5.85 11.5z" fill="#ea4335" />
      <path d="M43.65 25L57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d" />
      <path d="M59.7 53H27.5L13.75 76.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc" />
      <path d="M73.4 26.5L60.75 4.5c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25l16.05 28h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00" />
    </svg>
  );
}

export function DropboxGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-label="Dropbox" fill="#0061ff">
      <path d="M8 2L0 7l8 5 8-5-8-5zm16 0L16 7l8 5 8-5-8-5zM0 17l8 5 8-5-8-5-8 5zm24-5l-8 5 8 5 8-5-8-5zM8 24l8 5 8-5-8-5-8 5z" />
    </svg>
  );
}

export function OneDriveGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-label="OneDrive" fill="#0078d4">
      <path d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96z" />
    </svg>
  );
}

export function BoxGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-label="Box">
      <rect x="1" y="1" width="22" height="22" rx="5" fill="#0061d5" />
      <text x="12" y="16" textAnchor="middle" fontSize="9" fontWeight="700" fill="#ffffff" fontFamily="ui-sans-serif, system-ui, sans-serif">box</text>
    </svg>
  );
}

export function GitHubGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-label="GitHub" fill="#1f2328">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.4 3-.405 1.02.005 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

// Form providers have no brand mark — neutral lucide glyphs instead.
export function WebdavGlyph({ className }: { className?: string }) {
  return <Server className={`text-muted-foreground ${className ?? ""}`} aria-label="WebDAV" />;
}

export function S3Glyph({ className }: { className?: string }) {
  return <Database className={`text-muted-foreground ${className ?? ""}`} aria-label="S3 storage" />;
}

export function SftpGlyph({ className }: { className?: string }) {
  return <TerminalSquare className={`text-muted-foreground ${className ?? ""}`} aria-label="SFTP" />;
}

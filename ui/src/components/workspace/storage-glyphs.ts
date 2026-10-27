// Which mark each storage service draws (StorageGlyphs.tsx), for the Connect
// storage dialog and the synced-folder rows alike.

import type { FormProvider, OAuthProvider, StorageProvider } from "@/gateway/jobsApi";
import {
  BoxGlyph,
  DropboxGlyph,
  GoogleDriveGlyph,
  OneDriveGlyph,
  S3Glyph,
  SftpGlyph,
  WebdavGlyph,
} from "@/components/workspace/StorageGlyphs";

type Glyph = ({ className }: { className?: string }) => JSX.Element;

export const PROVIDER_GLYPHS: Record<OAuthProvider, Glyph> = {
  gdrive: GoogleDriveGlyph,
  dropbox: DropboxGlyph,
  onedrive: OneDriveGlyph,
  box: BoxGlyph,
};

export const FORM_PROVIDER_GLYPHS: Record<FormProvider, Glyph> = {
  webdav: WebdavGlyph,
  s3: S3Glyph,
  sftp: SftpGlyph,
};

/** One storage service's mark, for any provider a remote can have. */
export function storageGlyph(provider: StorageProvider): Glyph {
  return provider in PROVIDER_GLYPHS
    ? PROVIDER_GLYPHS[provider as OAuthProvider]
    : FORM_PROVIDER_GLYPHS[provider as FormProvider];
}

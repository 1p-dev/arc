import type { ChatSettingsPageProps } from "../contract";
import { CompactionSettings } from "./CompactionSettings";

/**
 * Compaction › Settings: the chat's three compaction settings (`CompactionSettings`). It is given the session key and
 * whether the chat is read-only and nothing else, and reads and saves its own data. The default export is what the
 * section's list loads lazily.
 */
export default function CompactionSettingsPage({ sessionKey, readOnly }: ChatSettingsPageProps) {
  return <CompactionSettings sessionKey={sessionKey} readOnly={readOnly} />;
}

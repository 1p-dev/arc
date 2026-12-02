import SettingsSurface from "@/pages/Settings";
import { DevelopmentTestingSection } from "@/components/settings/DevelopmentTestingSection";

export default function AdminDevelopmentTesting() {
  return (
    <SettingsSurface tab="Development Testing">
      <DevelopmentTestingSection />
    </SettingsSurface>
  );
}

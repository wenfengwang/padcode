import { useGT } from "gt-react-native";
import { SettingsLegalDocumentRouteScreen } from "./components/SettingsLegalDocumentRouteScreen";
import { LEGAL_URL } from "./lib/legal-document-url";

export function SettingsLegalRouteScreen() {
  const gt = useGT();
  // Only a deep link reaches this page in a build without a legal site; the About row is hidden.
  if (LEGAL_URL === null) return null;
  return (
    <SettingsLegalDocumentRouteScreen
      documentName={gt({ context: "legal documents page title" })`Legal`}
      documentUrl={LEGAL_URL}
    />
  );
}

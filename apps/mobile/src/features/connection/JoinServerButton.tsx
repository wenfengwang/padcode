import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";

import { Button } from "../../components/ui/Button";

export function JoinServerButton({ disabled = false }: { readonly disabled?: boolean }) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <Button
      label={gt`Join server`}
      tone="secondary"
      disabled={disabled}
      fullWidth
      onPress={() => navigation.navigate("JoinServer")}
    />
  );
}

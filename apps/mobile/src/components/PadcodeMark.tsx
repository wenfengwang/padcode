import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

/** The Padcode "P" monogram, the same mark as the web app's. */
export function PadcodeMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 40.5 / 57;
  return (
    <Svg
      accessibilityLabel="Padcode"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="0 0 40.5 57"
    >
      <ThemedPath
        d="M0 0H24A16.5 16.5 0 0 1 24 33H13V57H0ZM13 11V22H23A5.5 5.5 0 0 0 23 11Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
        fillRule="evenodd"
      />
    </Svg>
  );
}

import { useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

const ENTRANCE_MS = 220;

/**
 * Fades a new feed row in, rising by `rise` points. The style follows a shared value rather than a
 * native entering animation, which an update to the row could leave stuck partway on Android.
 */
export function FeedRowEntrance(props: {
  readonly animated: boolean;
  readonly rise: number;
  readonly className: string;
  readonly children: ReactNode;
}) {
  // Decided once, when the row appears.
  const [animated] = useState(props.animated);
  return animated ? (
    <EnteringRow rise={props.rise} className={props.className}>
      {props.children}
    </EnteringRow>
  ) : (
    <View className={props.className}>{props.children}</View>
  );
}

function EnteringRow(props: {
  readonly rise: number;
  readonly className: string;
  readonly children: ReactNode;
}) {
  const { rise } = props;
  const progress = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the row's entrance on the UI thread once it is mounted
  useEffect(() => {
    progress.set(withTiming(1, { duration: ENTRANCE_MS }));
  }, [progress]);
  const style = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ translateY: (1 - progress.value) * rise }],
  }));
  return (
    <Animated.View className={props.className} style={style}>
      {props.children}
    </Animated.View>
  );
}

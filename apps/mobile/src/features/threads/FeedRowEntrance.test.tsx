import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { FeedRowEntrance } from "./FeedRowEntrance";

const timing = vi.hoisted(() => vi.fn((value: number) => value));

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  return {
    default: {
      View: (props: { children: ReactNode; style: CSSProperties; entering?: unknown }) => (
        <div
          data-entering={props.entering === undefined ? undefined : "native"}
          data-opacity={props.style.opacity}
        >
          {props.children}
        </div>
      ),
    },
    useSharedValue: (initial: number) => {
      const [shared] = useState(() => ({
        value: initial,
        set(next: number) {
          this.value = next;
        },
      }));
      return shared;
    },
    useAnimatedStyle: (style: () => CSSProperties) => style(),
    withTiming: timing,
  };
});

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  timing.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  return {
    row: () => container.firstElementChild as HTMLElement,
    render: (animated: boolean, text: string) =>
      act(() =>
        root.render(
          <FeedRowEntrance animated={animated} rise={25} className="row">
            {text}
          </FeedRowEntrance>,
        ),
      ),
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("keeps one entrance running to its end while the row updates and stops being fresh", () => {
  using feed = mount();
  feed.render(true, "sent");
  const row = feed.row();
  expect(row.dataset.opacity).toBe("0");
  expect(row.dataset.entering).toBeUndefined();
  feed.render(true, "accepted");
  feed.render(false, "answered");
  expect(feed.row()).toBe(row);
  expect(row.textContent).toBe("answered");
  expect(timing).toHaveBeenCalledExactlyOnceWith(1, { duration: 220 });
});

it("shows a row that is not new at once, and never fades it later", () => {
  using feed = mount();
  feed.render(false, "old");
  const row = feed.row();
  feed.render(true, "old");
  expect(feed.row()).toBe(row);
  expect(row.dataset.opacity).toBeUndefined();
  expect(timing).not.toHaveBeenCalled();
});

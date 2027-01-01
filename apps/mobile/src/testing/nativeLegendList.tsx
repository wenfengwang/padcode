// @effect-diagnostics nodeBuiltinImport:off - loads the list bundle from disk.
import type { LegendList as NativeLegendList } from "@legendapp/list/react-native";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import * as React from "react";

export const LIST_VIEWPORT = { width: 390, height: 800 };

interface Style {
  readonly position?: string;
  readonly top?: number;
  readonly height?: number | string;
  readonly minHeight?: number | string;
  readonly paddingTop?: number;
  readonly paddingBottom?: number;
  readonly opacity?: number;
}

interface HostProps {
  readonly ref?: React.Ref<unknown>;
  readonly style?: unknown;
  readonly children?: React.ReactNode;
  readonly onLayout?: (event: unknown) => void;
}

interface ScrollProps extends HostProps {
  readonly contentContainerStyle?: unknown;
  readonly contentInset?: { readonly top?: number };
  readonly contentOffset?: { readonly y: number };
  readonly onScroll?: (event: unknown) => void;
  readonly onContentSizeChange?: (width: number, height: number) => void;
}

const flatten = (style: unknown): Style =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : ((style as Style) ?? {});

/**
 * The list's own native build, over a stand-in for Fabric: `measure` answers inside the commit,
 * layout and scroll events arrive a frame later. Rows take their height from `data-row-height`.
 */
export function loadNativeLegendList(os: "ios" | "android", importer: string) {
  const styles = new WeakMap<Element, Style>();
  const scrollOffsets = new WeakMap<Element, number>();
  let endInset = 0;

  const heightOf = (element: Element): number => {
    const rowHeight = element.getAttribute("data-row-height");
    if (rowHeight !== null) return Number(rowHeight);
    const style = styles.get(element) ?? {};
    if (typeof style.height === "number") return style.height;
    const content = [...element.children]
      .filter((child) => styles.get(child)?.position !== "absolute")
      .reduce((sum, child) => sum + heightOf(child), 0);
    const padded = content + (style.paddingTop ?? 0) + (style.paddingBottom ?? 0);
    return Math.max(padded, typeof style.minHeight === "number" ? style.minHeight : 0);
  };
  const layoutEvent = (height: number) => ({
    nativeEvent: { layout: { x: 0, y: 0, width: LIST_VIEWPORT.width, height } },
  });
  const measureWith =
    (height: () => number) =>
    (callback: (x: number, y: number, width: number, height: number) => void) =>
      callback(0, 0, LIST_VIEWPORT.width, height());

  function View({ ref, style, children, onLayout }: HostProps) {
    const element = React.useRef<HTMLDivElement>(null);
    const reported = React.useRef<number | null>(null);
    React.useImperativeHandle(ref, () => ({
      measure: measureWith(() => heightOf(element.current!)),
    }));
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the native view: reports its committed layout
    React.useLayoutEffect(() => {
      const height = heightOf(element.current!);
      if (!onLayout || height === reported.current) return;
      reported.current = height;
      requestAnimationFrame(() => onLayout(layoutEvent(height)));
    });
    return (
      <div
        ref={(node) => {
          element.current = node;
          if (node) styles.set(node, flatten(style));
        }}
      >
        {children}
      </div>
    );
  }

  function ScrollView(props: ScrollProps) {
    const { ref, children, contentContainerStyle } = props;
    const element = React.useRef<HTMLDivElement>(null);
    const latest = React.useRef(props);
    const contentHeight = React.useRef(0);
    const content = () => heightOf(element.current!.firstElementChild!);
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the native view: reports its committed content size
    React.useLayoutEffect(() => {
      latest.current = props;
      const height = content();
      if (height === contentHeight.current) return;
      contentHeight.current = height;
      requestAnimationFrame(() =>
        latest.current.onContentSizeChange?.(LIST_VIEWPORT.width, height),
      );
    });
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the native view: takes its initial offset and reports its layout
    React.useLayoutEffect(() => {
      scrollOffsets.set(element.current!, latest.current.contentOffset?.y ?? 0);
      requestAnimationFrame(() => latest.current.onLayout?.(layoutEvent(LIST_VIEWPORT.height)));
    }, []);
    React.useImperativeHandle(ref, () => ({
      measure: measureWith(() => LIST_VIEWPORT.height),
      getScrollableNode: () => 1,
      getNativeScrollRef: () => null,
      scrollTo: ({ y = 0 }: { readonly y?: number }) => {
        const node = element.current!;
        const start = os === "ios" ? -(latest.current.contentInset?.top ?? 0) : 0;
        const end = Math.max(start, content() - LIST_VIEWPORT.height + endInset);
        const offset = Math.min(end, Math.max(start, y));
        if (offset === scrollOffsets.get(node)) return;
        scrollOffsets.set(node, offset);
        requestAnimationFrame(() =>
          latest.current.onScroll?.({
            nativeEvent: {
              contentOffset: { x: 0, y: offset },
              contentSize: { width: LIST_VIEWPORT.width, height: content() },
              layoutMeasurement: LIST_VIEWPORT,
            },
          }),
        );
      },
    }));
    return (
      <div
        ref={(node) => {
          element.current = node;
          if (node) styles.set(node, flatten(props.style));
        }}
      >
        <div
          ref={(node) => {
            if (node) styles.set(node, flatten(contentContainerStyle));
          }}
        >
          {children}
        </div>
      </div>
    );
  }

  class Value {
    setValue() {}
    addListener() {
      return "";
    }
    removeListener() {}
  }
  const reactNative = {
    Platform: { OS: os },
    View,
    Text: View,
    ScrollView,
    RefreshControl: View,
    Animated: {
      View,
      ScrollView,
      Value,
      event: (_mapping: unknown, options?: { readonly listener?: (event: unknown) => void }) =>
        options?.listener,
    },
    I18nManager: { isRTL: false },
    PixelRatio: { get: () => 3, roundToNearestPixel: (size: number) => size },
    Dimensions: { get: () => LIST_VIEWPORT },
    StyleSheet: { create: (sheet: unknown) => sheet, flatten },
    AccessibilityInfo: {
      addEventListener: () => ({ remove() {} }),
      isScreenReaderEnabled: async () => false,
    },
  };

  const entry = NodeModule.createRequire(importer).resolve("@legendapp/list/react-native");
  const bundle = NodePath.join(NodePath.dirname(entry), "react-native.js");
  const require = NodeModule.createRequire(bundle);
  const module = { exports: {} as { LegendList: typeof NativeLegendList } };
  NodeVM.compileFunction(
    NodeFS.readFileSync(bundle, "utf8"),
    ["exports", "require", "module", "global"],
    { filename: bundle },
  )(
    module.exports,
    (id: string) => (id === "react-native" ? reactNative : id === "react" ? React : require(id)),
    module,
    { nativeFabricUIManager: {} },
  );

  return {
    LegendList: module.exports.LegendList,
    setEndInset: (inset: number) => {
      endInset = inset;
    },
    /** Where the screen shows each row's bottom edge; `null` while the list hides it. */
    rowBottoms: (root: Element) =>
      [...root.querySelectorAll("[data-row-height]")].map((row) => {
        let bottom = heightOf(row);
        for (let node = row; node !== root; node = node.parentElement!) {
          const style = styles.get(node);
          if (style?.opacity === 0) return null;
          const offset = scrollOffsets.get(node);
          if (offset !== undefined) return bottom - offset;
          if (style?.position === "absolute") {
            bottom += style.top ?? 0;
            continue;
          }
          bottom += styles.get(node.parentElement!)?.paddingTop ?? 0;
          for (let above = node.previousElementSibling; above; above = above.previousElementSibling)
            if (styles.get(above)?.position !== "absolute") bottom += heightOf(above);
        }
        return bottom;
      }),
  };
}

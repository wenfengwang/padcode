import { PaddockClient } from "@paddockai/client";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

interface FormDataPart {
  readonly fieldName: string;
  readonly string?: string;
  readonly headers: Readonly<Record<string, string>>;
}

interface ReactNativeFormData {
  append(name: string, value: unknown, fileName?: string): void;
  getParts(): ReadonlyArray<FormDataPart>;
}

interface ReactNativeBlob {
  readonly Blob: typeof globalThis.Blob;
  readonly FormData: new () => ReactNativeFormData;
  /** A Blob of `bytes` held in the native store, as `expo/fetch` returns one on a phone. */
  readonly nativeBlob: (blobId: string, bytes: Uint8Array, type: string) => Blob;
  /**
   * Makes these the global Blob and FormData, and a FileReader that reads a native Blob's bytes
   * as React Native's does through its native module, until disposed.
   */
  readonly asGlobals: () => Disposable;
}

const require = NodeModule.createRequire(__filename);

/**
 * React Native's own Blob, BlobManager and FormData, with Expo's FormData patch, loaded from their
 * sources with the app's Babel preset. Only the native blob module is a stub.
 */
export function loadReactNativeBlob(): ReactNativeBlob {
  const babel = require("@babel/core") as {
    transformSync: (code: string, options: Record<string, unknown>) => { code?: string | null };
  };
  const preset = require.resolve("babel-preset-expo");
  const reactNative = NodePath.dirname(require.resolve("react-native/package.json"));
  const expo = NodePath.dirname(require.resolve("expo/package.json"));
  const nativeBytes = new Map<string, Uint8Array>();
  const blobModule = {
    getConstants: () => ({ BLOB_URI_SCHEME: "blob", BLOB_URI_HOST: null }),
    addNetworkingHandler: () => {},
    addWebSocketHandler: () => {},
    removeWebSocketHandler: () => {},
    sendOverSocket: () => {},
    createFromParts: () => {},
    release: () => {},
  };
  const stubs = new Map<string, unknown>([
    [
      NodePath.join(reactNative, "Libraries/TurboModule/TurboModuleRegistry.js"),
      { get: () => blobModule, getEnforcing: () => blobModule },
    ],
  ]);
  const loaded = new Map<string, { exports: Record<string, unknown> }>();
  const load = (file: string): Record<string, unknown> => {
    const stub = stubs.get(file);
    if (stub !== undefined) return stub as Record<string, unknown>;
    const known = loaded.get(file);
    if (known !== undefined) return known.exports;
    const { code } = babel.transformSync(NodeFS.readFileSync(file, "utf8"), {
      filename: file,
      babelrc: false,
      configFile: false,
      presets: [[preset, { enableBabelRuntime: false }]],
      caller: { name: "metro", bundler: "metro", platform: "ios", supportsStaticESM: false },
    });
    const module = { exports: {} as Record<string, unknown> };
    loaded.set(file, module);
    const localRequire = (specifier: string) => {
      if (specifier === "invariant") {
        return (condition: unknown, message: string) => {
          if (!condition) throw new Error(message);
        };
      }
      const path = NodePath.resolve(NodePath.dirname(file), specifier);
      return load(NodeFS.existsSync(path) && NodeFS.statSync(path).isFile() ? path : `${path}.js`);
    };
    const run = NodeVM.runInThisContext(
      `(function (require, module, exports, __DEV__) {${code ?? ""}\n})`,
      { filename: file },
    ) as (...args: ReadonlyArray<unknown>) => void;
    run(localRequire, module, module.exports, false);
    return module.exports;
  };
  const Blob = load(NodePath.join(reactNative, "Libraries/Blob/Blob.js"))
    .default as typeof globalThis.Blob;
  const BlobManager = load(NodePath.join(reactNative, "Libraries/Blob/BlobManager.js")).default as {
    createFromOptions: (options: Record<string, unknown>) => Blob;
  };
  const FormData = load(NodePath.join(reactNative, "Libraries/Network/FormData.js"))
    .default as new () => ReactNativeFormData;
  (
    load(NodePath.join(expo, "build/winter/FormData.js")).installFormDataPatch as (
      formData: unknown,
    ) => void
  )(FormData);
  class NativeFileReader {
    result: ArrayBuffer | null = null;
    error: Error | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      const { blobId, offset, size } = (blob as unknown as { data: Record<string, number> }).data;
      const bytes = nativeBytes.get(String(blobId));
      queueMicrotask(() => {
        if (bytes === undefined) {
          this.error = new Error(`no native blob ${String(blobId)}`);
          this.onerror?.();
          return;
        }
        this.result = bytes.slice(offset, (offset ?? 0) + (size ?? 0)).buffer;
        this.onload?.();
      });
    }
  }
  return {
    Blob,
    FormData,
    nativeBlob: (blobId, bytes, type) => {
      nativeBytes.set(blobId, bytes);
      return BlobManager.createFromOptions({
        blobId,
        offset: 0,
        size: bytes.byteLength,
        type,
        lastModified: 0,
      });
    },
    asGlobals: () => {
      const original = {
        Blob: globalThis.Blob,
        FormData: globalThis.FormData,
        FileReader: (globalThis as { FileReader?: unknown }).FileReader,
      };
      Object.assign(globalThis, { Blob, FormData, FileReader: NativeFileReader });
      return { [Symbol.dispose]: () => Object.assign(globalThis, original) };
    },
  };
}

class BlobReader {
  result: ArrayBuffer | string | null = null;
  error: Error | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsArrayBuffer(blob: Blob) {
    void blob.arrayBuffer().then((bytes) => {
      this.result = bytes;
      this.onload?.();
    });
  }
  readAsText(blob: Blob) {
    void blob.text().then((text) => {
      this.result = text;
      this.onload?.();
    });
  }
}

/**
 * whatwg-fetch's Response and Headers, which React Native installs as its globals, loaded with a
 * FileReader as on a phone.
 */
export function loadReactNativeResponse(): {
  readonly Headers: typeof globalThis.Headers;
  readonly asGlobals: () => Disposable;
} {
  const original = {
    Response: globalThis.Response,
    Headers: globalThis.Headers,
    FileReader: (globalThis as { FileReader?: unknown }).FileReader,
  };
  Object.assign(globalThis, { FileReader: BlobReader });
  const reactNative = NodePath.dirname(require.resolve("react-native/package.json"));
  const whatwg = NodeModule.createRequire(NodePath.join(reactNative, "package.json"))(
    "whatwg-fetch",
  ) as { Response: typeof globalThis.Response; Headers: typeof globalThis.Headers };
  Object.assign(globalThis, { FileReader: original.FileReader });
  return {
    Headers: whatwg.Headers,
    asGlobals: () => {
      Object.assign(globalThis, {
        Response: whatwg.Response,
        Headers: whatwg.Headers,
        FileReader: BlobReader,
      });
      return { [Symbol.dispose]: () => Object.assign(globalThis, original) };
    },
  };
}

/**
 * A Paddock client whose fetch answers as `expo/fetch` does on a phone, with its own body stream,
 * `arrayBuffer()` and `Headers`: a range read of `file` is a 206 with its Content-Range. `ranges`
 * lists the Range headers sent.
 */
export function expoFetchPaddockClient(
  Headers: typeof globalThis.Headers,
  file: Uint8Array,
): { readonly client: PaddockClient; readonly ranges: ReadonlyArray<string | null> } {
  const ranges: Array<string | null> = [];
  const client = new PaddockClient({
    baseUrl: "https://api.paddock.test",
    token: async () => ({
      token: "pdk_at_test",
      id: "tok_1",
      projectId: "prj_1",
      agents: [],
      session: null,
      grants: ["files:read", "sessions:send"],
      author: { kind: "user", id: "usr_1", name: null },
      expiresAt: "2999-01-01T00:00:00.000Z",
    }),
    fetch: async (_url, init) => {
      const range = new Headers(init?.headers).get("Range");
      ranges.push(range);
      const [, start = "0", end = ""] = /^bytes=(\d+)-(\d*)$/.exec(range ?? "") ?? [];
      const first = Number(start);
      const last = Math.min(end === "" ? Infinity : Number(end), file.length - 1);
      const bytes = file.slice(first, last + 1);
      const streamed = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      return {
        ok: true,
        status: 206,
        statusText: "",
        headers: new Headers({ "Content-Range": `bytes ${first}-${last}/${file.length}` }),
        body: streamed,
        arrayBuffer: async () => bytes.buffer,
        text: async () => new TextDecoder().decode(bytes),
      } as unknown as Response;
    },
  });
  return { client, ranges };
}

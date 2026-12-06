import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { hostedThreadLink, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "./config.ts";
import * as ThreadLinkAppUrl from "./threadLinkAppUrl.ts";

const withEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(
    Layer.mergeAll(
      ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-link-app-url-test-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

const ref = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("thread-1") };

it.effect("links to the deploy's public URL when one is set", () =>
  Effect.gen(function* () {
    assert.equal(yield* ThreadLinkAppUrl.threadLinkAppUrl, "https://ade.paddockai.dev");
  }).pipe(withEnv({ PADCODE_PUBLIC_URL: "https://ade.paddockai.dev" })),
);

it.effect("links to the web app this server serves without a public URL", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    assert.equal(
      yield* ThreadLinkAppUrl.threadLinkAppUrl,
      config.devUrl?.origin ?? `http://127.0.0.1:${config.port}`,
    );
  }).pipe(withEnv({})),
);

it.effect("reads links on its own app as thread links", () =>
  Effect.gen(function* () {
    const link = hostedThreadLink(ref, "https://ade.paddockai.dev");
    assert.isNull(parseThreadLinkHref(link));
    yield* Layer.build(ThreadLinkAppUrl.layer);
    assert.deepEqual(parseThreadLinkHref(link), { ...ref, hosted: true });
  }).pipe(Effect.scoped, withEnv({ PADCODE_PUBLIC_URL: "https://ade.paddockai.dev" })),
);

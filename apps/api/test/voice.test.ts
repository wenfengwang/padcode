// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import { VOICE_REVISION_HEADER, type VoiceConfig } from "../src/contract/voice.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import * as VoiceProviders from "../src/voice/providers.ts";
import { decodeTranscribeBody, MAX_AUDIO_BYTES } from "../src/voice/routes.ts";
import { applyCustomWords, removeFillerWords } from "../src/voice/text.ts";
import { fakeVoiceProviders } from "./fakes.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const OPENAI_KEY = "sk-openai-test-key-1234";

class Fake extends Context.Service<Fake, Effect.Success<typeof fakeVoiceProviders>>()(
  "@t3tools/padcode-api/test/voice.test/Fake",
) {}

const layerApp = Layer.unwrap(
  Effect.gen(function* () {
    const fake = yield* Fake;
    return HttpRouter.serve(Server.layerRoutes).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provide(Credentials.layer),
      Layer.provideMerge(Db.layer),
      Layer.provideMerge(ApiConfig.layer),
      Layer.provide(Layer.succeed(VoiceProviders.VoiceEndpoints, fake.endpoints)),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            DATABASE_URL: databaseUrl,
            PADCODE_SECRETS_DIR: "/nonexistent",
            PADCODE_PUBLIC_URL: "http://api.test",
            PADCODE_WEB_URL: "http://web.test",
            PADCODE_DEV_LOGIN: "1",
            PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
            PADCODE_DEV_PADDOCK_PROJECT: "prj_dev",
            PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev",
            PADCODE_VOICE_KEY_SECRET: NodeCrypto.randomBytes(32).toString("hex"),
          }),
        ),
      ),
    );
  }),
).pipe(
  Layer.provideMerge(Layer.effect(Fake)(fakeVoiceProviders)),
  Layer.provide(NodeServices.layer),
);

const signIn = Effect.fn("signIn")(function* (name: string) {
  const sql = yield* SqlClient.SqlClient;
  const userId = `${name}_${run}`;
  yield* sql`INSERT INTO users (user_id, project_id) VALUES (${userId}, 'prj_dev')`;
  const token = yield* Store.createSession({ userId, kind: "app" });
  return { userId, auth: { authorization: `Bearer ${token}` } };
});

const call = (request: HttpClientRequest.HttpClientRequest, headers: Record<string, string>) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(HttpClientRequest.setHeaders(request, headers));
    const text = yield* response.text;
    return { status: response.status, body: text ? (JSON.parse(text) as unknown) : undefined };
  });

const putConfig = (headers: Record<string, string>, body: unknown) =>
  call(
    HttpClientRequest.put("/voice/config").pipe(HttpClientRequest.bodyJsonUnsafe(body)),
    headers,
  );

const encodeRequest = (options: unknown, samples: Float32Array) => {
  const json = new TextEncoder().encode(JSON.stringify(options));
  const body = new Uint8Array(4 + json.byteLength + samples.byteLength);
  new DataView(body.buffer).setUint32(0, json.byteLength, true);
  body.set(json, 4);
  body.set(
    new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength),
    4 + json.byteLength,
  );
  return body;
};

const tone = new Float32Array(1600).map((_, index) => Math.sin(index / 10) * 0.5);

const transcribe = (headers: Record<string, string>, options: unknown, samples = tone) =>
  call(
    HttpClientRequest.post("/voice/transcribe").pipe(
      HttpClientRequest.bodyUint8Array(encodeRequest(options, samples), "application/octet-stream"),
    ),
    headers,
  );

const reset = Effect.fn("reset")(function* (text = "") {
  const fake = yield* Fake;
  Object.assign(fake.reply, { status: 200, text, delayMs: 0 });
  return fake;
});

const errorCode = (body: unknown) => (body as { error: { code: string } }).error.code;

const revisionOf = (body: unknown) => {
  const config = body as VoiceConfig;
  assert.isTrue(config.configured);
  assert.isString(config.revision);
  return config.revision;
};

describe("voice", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("stores the key encrypted and only ever returns it masked", () =>
      Effect.gen(function* () {
        const { userId, auth } = yield* signIn("keeper");
        const empty = yield* call(HttpClientRequest.get("/voice/config"), auth);
        assert.deepStrictEqual(empty.body, {
          configured: false,
          provider: null,
          model: null,
          maskedKey: null,
        });

        const saved = yield* putConfig(auth, { provider: "openai", apiKey: OPENAI_KEY });
        const expected = {
          configured: true,
          provider: "openai",
          model: "gpt-transcribe",
          maskedKey: "••••1234",
          revision: revisionOf(saved.body),
        };
        assert.deepStrictEqual(saved, { status: 200, body: expected });
        assert.deepStrictEqual(
          (yield* call(HttpClientRequest.get("/voice/config"), auth)).body,
          expected,
        );

        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ readonly key_ciphertext: Uint8Array }>`
          SELECT key_ciphertext FROM voice_settings WHERE user_id = ${userId}
        `;
        assert.notInclude(Buffer.from(row!.key_ciphertext).toString("latin1"), "openai-test");

        const kept = yield* putConfig(auth, { provider: "openai", model: "gpt-transcribe" });
        assert.deepStrictEqual(kept.body, { ...expected, revision: revisionOf(kept.body) });

        const switched = yield* putConfig(auth, { provider: "xai" });
        assert.strictEqual(switched.status, 400);
        assert.strictEqual(errorCode(switched.body), "invalid_voice_config");

        const cleared = yield* call(HttpClientRequest.delete("/voice/config"), auth);
        assert.strictEqual(cleared.status, 204);
        const after = yield* call(HttpClientRequest.get("/voice/config"), auth);
        assert.strictEqual((after.body as { configured: boolean }).configured, false);
      }),
    );

    it.effect("does not forward a recording to a provider selected after recording started", () =>
      Effect.gen(function* () {
        const fake = yield* reset("ok");
        const { userId, auth } = yield* signIn("recording");
        const token = yield* Store.createSession({ userId, kind: "web" });
        const web = { cookie: `padcode_session=${token}`, origin: "http://web.test" };
        yield* putConfig(auth, { provider: "openai", apiKey: OPENAI_KEY });
        const original = yield* call(HttpClientRequest.get("/voice/config"), auth);
        assert.strictEqual(original.status, 200);
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ revision: string }>`
          SELECT EXTRACT(EPOCH FROM updated_at)::text AS revision FROM voice_settings WHERE user_id = ${userId}
        `;
        const revision = revisionOf(original.body);
        assert.strictEqual(revision, row?.revision);
        const switched = yield* putConfig(web, { provider: "xai", apiKey: "fixture" });
        assert.strictEqual(switched.status, 200);
        const before = fake.requests.length;
        const stale = yield* transcribe({ ...auth, [VOICE_REVISION_HEADER]: revision }, {});
        assert.strictEqual(fake.requests.length, before);
        assert.strictEqual(stale.status, 409);
        assert.strictEqual(errorCode(stale.body), "voice_config_changed");

        const current = { ...auth, [VOICE_REVISION_HEADER]: revisionOf(switched.body) };
        for (const headers of [current, auth]) {
          const result = yield* transcribe(headers, { provider: "openai" });
          assert.strictEqual(result.status, 200);
          assert.strictEqual(fake.requests.at(-1)?.path, "/xai");
        }
        assert.strictEqual(fake.requests.length, before + 2);
      }),
    );

    it.effect(
      "rejects an old revision after a same-mask key rotation, model edit or re-creation",
      () =>
        Effect.gen(function* () {
          const fake = yield* reset("ok");
          const { auth } = yield* signIn("target");
          const before = fake.requests.length;
          const rejected = Effect.fn("rejected")(function* (
            body: unknown,
            code = "voice_config_changed",
          ) {
            const response = yield* transcribe(
              { ...auth, [VOICE_REVISION_HEADER]: revisionOf(body) },
              {},
            );
            assert.strictEqual(response.status, 409);
            assert.strictEqual(errorCode(response.body), code);
            assert.strictEqual(fake.requests.length, before);
          });
          const model = { provider: "openrouter", model: "acme/whisper-x" };
          const saved = yield* putConfig(auth, { ...model, apiKey: "fixture-one-same" });
          const rotated = yield* putConfig(auth, { ...model, apiKey: "fixture-two-same" });
          yield* rejected(saved.body);
          const moved = yield* putConfig(auth, { ...model, model: "beta/ear" });
          yield* rejected(rotated.body);
          assert.deepStrictEqual(yield* call(HttpClientRequest.get("/voice/config"), auth), moved);
          assert.strictEqual(
            (yield* call(HttpClientRequest.delete("/voice/config"), auth)).status,
            204,
          );
          yield* rejected(moved.body, "voice_not_configured");
          const restored = yield* putConfig(auth, {
            ...model,
            model: "beta/ear",
            apiKey: "fixture-two-same",
          });
          yield* rejected(moved.body);
          const result = yield* transcribe(
            { ...auth, [VOICE_REVISION_HEADER]: revisionOf(restored.body) },
            {},
          );
          assert.strictEqual(result.status, 200);
          assert.strictEqual(fake.requests.length, before + 1);
        }),
    );

    it.effect("allows the recording revision in a web transcription preflight", () =>
      Effect.gen(function* () {
        const preflight = yield* HttpClient.execute(
          HttpClientRequest.make("OPTIONS")("/voice/transcribe").pipe(
            HttpClientRequest.setHeaders({
              origin: "http://web.test",
              "access-control-request-method": "POST",
              "access-control-request-headers": "content-type, x-padcode-voice-revision",
            }),
          ),
        );
        assert.strictEqual(preflight.status, 204);
        assert.strictEqual(preflight.headers["access-control-allow-origin"], "http://web.test");
        const allowed = preflight.headers["access-control-allow-headers"]?.split(/,\s*/) ?? [];
        assert.include(allowed, "x-padcode-voice-revision");
        assert.notInclude(allowed, "*");
      }),
    );

    it.effect("validates provider, model and key", () =>
      Effect.gen(function* () {
        const { auth } = yield* signIn("validator");
        const cases = [
          { provider: "whisper", apiKey: "k" },
          { provider: "openai", model: "whisper-1", apiKey: "k" },
          { provider: "openai", apiKey: "https://evil.example/key" },
          { provider: "openai", apiKey: "" },
          { provider: "openrouter", apiKey: "k" },
          { provider: "openrouter", model: "acme/unknown", apiKey: "k" },
          { provider: "openrouter", model: "openrouter/auto", apiKey: "k" },
        ];
        for (const body of cases) {
          const response = yield* putConfig(auth, body);
          assert.strictEqual(response.status, 400, JSON.stringify(body));
          assert.strictEqual(errorCode(response.body), "invalid_voice_config");
        }
        const models = yield* call(HttpClientRequest.get("/voice/models"), auth);
        assert.deepStrictEqual(models.body, {
          models: [
            { id: "acme/whisper-x", name: "Acme Whisper X" },
            { id: "beta/ear", name: "beta/ear" },
          ],
        });
        const saved = yield* putConfig(auth, {
          provider: "openrouter",
          model: "acme/whisper-x",
          apiKey: "sk-or-v1-abcdefgh",
        });
        assert.strictEqual(saved.status, 200);
        assert.strictEqual((saved.body as { model: string }).model, "acme/whisper-x");
      }),
    );

    it.effect("transcribes and cleans up using the client's resolved language and vocabulary", () =>
      Effect.gen(function* () {
        const fake = yield* reset();
        const { auth } = yield* signIn("speaker");
        yield* putConfig(auth, { provider: "openai", apiKey: OPENAI_KEY });
        const saved = yield* call(
          HttpClientRequest.patch("/settings").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              speechLanguage: "fr",
              speechCustomWords: [{ term: "AccountTerm", aliases: ["post gress"] }],
            }),
          ),
          auth,
        );
        assert.strictEqual(saved.status, 200);
        fake.reply.status = 200;
        fake.reply.text = " Um, deploy it to post gress now ";
        const before = fake.requests.length;
        const result = yield* transcribe(auth, {
          speechLanguage: "en",
          speechTranslateToEnglish: false,
          speechCustomWords: [{ term: "Postgres", aliases: ["post gress"] }],
          speechHints: ["Padcode"],
          speechRemoveFillerWords: true,
          speechSilenceFiltering: true,
        });
        assert.deepStrictEqual(result, {
          status: 200,
          body: { text: "deploy it to Postgres now" },
        });
        const sent = fake.requests[before]!;
        assert.strictEqual(sent.path, "/openai");
        assert.strictEqual(sent.authorization, `Bearer ${OPENAI_KEY}`);
        assert.match(sent.contentType ?? "", /^multipart\/form-data/);
        const form = sent.body.toString("latin1");
        assert.include(form, "gpt-transcribe");
        assert.match(form, /name="languages\[\]"\r\n\r\nen\r\n/);
        assert.match(form, /name="keywords\[\]"\r\n\r\nPadcode\r\n/);
        assert.match(form, /name="keywords\[\]"\r\n\r\nPostgres\r\n/);
        assert.notInclude(form, "AccountTerm");
        assert.include(form, "RIFF");
        assert.include(form, 'filename="dictation.wav"');
      }),
    );

    it.effect("transcribes with OpenRouter as zero-retention JSON", () =>
      Effect.gen(function* () {
        const fake = yield* reset();
        const { auth } = yield* signIn("router");
        yield* putConfig(auth, {
          provider: "openrouter",
          model: "acme/whisper-x",
          apiKey: "sk-or-v1-abcdefgh",
        });
        fake.reply.status = 200;
        fake.reply.text = "hello";
        const before = fake.requests.length;
        const result = yield* transcribe(auth, { speechLanguage: "xx" });
        assert.deepStrictEqual(result.body, { text: "hello" });
        const sent = fake.requests[before]!;
        const body = JSON.parse(sent.body.toString("utf8")) as Record<string, unknown>;
        assert.strictEqual(body.model, "acme/whisper-x");
        assert.deepStrictEqual(body.provider, { zdr: true });
        assert.isUndefined(body.language);
        const audio = Buffer.from((body.input_audio as { data: string }).data, "base64");
        assert.strictEqual(audio.subarray(0, 4).toString("latin1"), "RIFF");
        assert.strictEqual(audio.byteLength, 44 + tone.length * 2);
      }),
    );

    it.effect("maps refusals and bad input to API errors", () =>
      Effect.gen(function* () {
        const fake = yield* reset();
        const { auth } = yield* signIn("unlucky");
        const unconfigured = yield* transcribe(auth, {});
        assert.strictEqual(unconfigured.status, 409);
        assert.strictEqual(errorCode(unconfigured.body), "voice_not_configured");

        yield* putConfig(auth, { provider: "xai", apiKey: "xai-key-abcdefgh" });
        for (const [status, expected, code] of [
          [401, 502, "voice_key_rejected"],
          [402, 502, "voice_provider_billing"],
          [429, 429, "voice_rate_limited"],
          [500, 502, "voice_provider_unavailable"],
        ] as const) {
          fake.reply.status = status;
          const failed = yield* transcribe(auth, {});
          assert.strictEqual(failed.status, expected);
          assert.strictEqual(errorCode(failed.body), code);
        }
        fake.reply.status = 200;

        const garbage = yield* call(
          HttpClientRequest.post("/voice/transcribe").pipe(
            HttpClientRequest.bodyUint8Array(new Uint8Array([1, 2, 3]), "application/octet-stream"),
          ),
          auth,
        );
        assert.strictEqual(garbage.status, 400);
        assert.strictEqual(errorCode(garbage.body), "invalid_audio");

        const unauthenticated = yield* transcribe({}, {});
        assert.strictEqual(unauthenticated.status, 401);
      }),
    );

    it.effect("sends xAI its recognition fields", () =>
      Effect.gen(function* () {
        const fake = yield* reset("äh hallo Kubernetes");
        const { auth } = yield* signIn("xai");
        yield* putConfig(auth, { provider: "xai", apiKey: "xai-key-abcdefgh" });
        const before = fake.requests.length;
        const result = yield* transcribe(auth, {
          speechLanguage: "de",
          speechCustomWords: [{ term: "Kubernetes", aliases: [] }],
          speechHints: ["Padcode"],
          speechRemoveFillerWords: false,
          speechSilenceFiltering: false,
        });
        assert.deepStrictEqual(result.body, { text: "äh hallo Kubernetes" });
        const sent = fake.requests[before]!;
        assert.strictEqual(sent.path, "/xai");
        assert.strictEqual(sent.authorization, "Bearer xai-key-abcdefgh");
        const form = sent.body.toString("latin1");
        assert.match(form, /name="model"\r\n\r\ngrok-voice-transcribe-2\.0\r\n/);
        assert.match(form, /name="language"\r\n\r\nde\r\n/);
        assert.match(form, /name="format"\r\n\r\ntrue\r\n/);
        assert.match(form, /name="keyterm"\r\n\r\nPadcode\r\n/);
        assert.match(form, /name="keyterm"\r\n\r\nKubernetes\r\n/);
        assert.match(form, /name="filler_words"\r\n\r\ntrue\r\n/);
        assert.match(form, /name="vad_threshold"\r\n\r\n0\r\n/);
        assert.isBelow(form.indexOf('name="vad_threshold"'), form.indexOf('name="file"'));
      }),
    );

    it.effect("keeps or replaces the key on update", () =>
      Effect.gen(function* () {
        yield* reset();
        const { userId, auth } = yield* signIn("updater");
        yield* putConfig(auth, {
          provider: "openrouter",
          model: "acme/whisper-x",
          apiKey: "  sk-or-v1-abcdefgh \n",
        });
        const moved = yield* putConfig(auth, { provider: "openrouter", model: "beta/ear" });
        assert.deepStrictEqual(moved.body, {
          configured: true,
          provider: "openrouter",
          model: "beta/ear",
          maskedKey: "••••efgh",
          revision: revisionOf(moved.body),
        });
        const switched = yield* putConfig(auth, { provider: "openai", apiKey: OPENAI_KEY });
        assert.strictEqual((switched.body as { maskedKey: string }).maskedKey, "••••1234");
        const short = yield* putConfig(auth, { provider: "openai", apiKey: "sk-short" });
        assert.strictEqual((short.body as { maskedKey: string }).maskedKey, "••••");
        const refused = yield* putConfig(auth, { provider: "xai" });
        assert.strictEqual(refused.status, 400);
        const sql = yield* SqlClient.SqlClient;
        const events = yield* sql`
          SELECT event FROM user_events WHERE user_id = ${userId} ORDER BY seq
        `;
        assert.deepStrictEqual(
          events,
          Array.from({ length: 4 }, () => ({ event: { type: "voice.changed" } })),
        );
      }),
    );

    it.effect("rolls back voice updates and deletes if their event cannot commit", () =>
      Effect.gen(function* () {
        const { userId, auth } = yield* signIn("atomic");
        const saved = yield* putConfig(auth, { provider: "openai", apiKey: OPENAI_KEY });
        assert.strictEqual(saved.status, 200);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO user_events (user_id, seq, event)
          VALUES (${userId}, 2, '{"type":"voice.changed"}'::jsonb)`;
        const update = yield* putConfig(auth, { provider: "xai", apiKey: "fixture" });
        assert.strictEqual(update.status, 500);
        assert.deepStrictEqual(yield* call(HttpClientRequest.get("/voice/config"), auth), saved);
        const removed = yield* call(HttpClientRequest.delete("/voice/config"), auth);
        assert.strictEqual(removed.status, 500);
        assert.deepStrictEqual(yield* call(HttpClientRequest.get("/voice/config"), auth), saved);
        const [cursor] =
          yield* sql`SELECT seq::integer FROM user_event_cursors WHERE user_id = ${userId}`;
        assert.deepStrictEqual(cursor, { seq: 1 });
      }),
    );

    it.effect("a concurrent model-only edit cannot restore a replaced or deleted key", () =>
      Effect.gen(function* () {
        const { auth } = yield* signIn("concurrent");
        const model = { provider: "openrouter", model: "acme/whisper-x" };
        const first = yield* putConfig(auth, { ...model, apiKey: "fixture" });
        assert.strictEqual(first.status, 200);
        const edit = putConfig(auth, { ...model, model: "beta/ear" });
        const [rotation, changed] = yield* Effect.all(
          [putConfig(auth, { ...model, apiKey: "fixture-rotated" }), edit],
          { concurrency: 2 },
        );
        assert.strictEqual(rotation.status, 200);
        assert.strictEqual(changed.status, 200);
        const active = yield* call(HttpClientRequest.get("/voice/config"), auth);
        assert.strictEqual((active.body as { maskedKey: string }).maskedKey, "••••ated");
        const [removed, racing] = yield* Effect.all(
          [call(HttpClientRequest.delete("/voice/config"), auth), edit],
          { concurrency: 2 },
        );
        assert.strictEqual(removed.status, 204);
        assert.include([200, 400], racing.status);
        const cleared = yield* call(HttpClientRequest.get("/voice/config"), auth);
        assert.strictEqual((cleared.body as { configured: boolean }).configured, false);
      }),
    );

    it.effect("treats a key sealed for another user as missing", () =>
      Effect.gen(function* () {
        yield* reset();
        const sql = yield* SqlClient.SqlClient;
        const owner = yield* signIn("owner");
        const thief = yield* signIn("thief");
        yield* putConfig(owner.auth, { provider: "openai", apiKey: OPENAI_KEY });
        yield* sql`
          INSERT INTO voice_settings (user_id, provider, model, key_ciphertext)
          SELECT ${thief.userId}, provider, model, key_ciphertext
          FROM voice_settings WHERE user_id = ${owner.userId}
        `;
        const config = yield* call(HttpClientRequest.get("/voice/config"), thief.auth);
        assert.deepStrictEqual(config.body, {
          configured: false,
          provider: "openai",
          model: "gpt-transcribe",
          maskedKey: null,
        });
        const refused = yield* transcribe(thief.auth, {});
        assert.strictEqual(errorCode(refused.body), "voice_not_configured");
        const keyless = yield* putConfig(thief.auth, { provider: "openai" });
        assert.strictEqual(keyless.status, 400);
      }),
    );

    it.effect("limits uploads by size, concurrency and origin", () =>
      Effect.gen(function* () {
        const fake = yield* reset("ok");
        const sql = yield* SqlClient.SqlClient;
        const { userId, auth } = yield* signIn("limits");
        yield* putConfig(auth, { provider: "openai", apiKey: OPENAI_KEY });

        const huge = yield* transcribe(auth, {}, new Float32Array(MAX_AUDIO_BYTES / 4 + 80_000));
        assert.strictEqual(huge.status, 413);
        assert.strictEqual(errorCode(huge.body), "audio_too_large");

        const duplicate = yield* transcribe(auth, {
          speechCustomWords: [
            { term: "Postgres", aliases: [] },
            { term: "Redis", aliases: ["postgres"] },
          ],
        });
        assert.strictEqual(errorCode(duplicate.body), "invalid_audio");

        fake.reply.delayMs = 300;
        const results = yield* Effect.all(
          [transcribe(auth, {}), transcribe(auth, {}), transcribe(auth, {})],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(results.map(({ status }) => status).sort(), [200, 200, 429]);
        fake.reply.delayMs = 0;
        assert.strictEqual((yield* transcribe(auth, {})).status, 200);

        const token = yield* Store.createSession({ userId, kind: "web" });
        const forged = yield* putConfig(
          { cookie: `padcode_session=${token}`, origin: "https://evil.example" },
          { provider: "openai", apiKey: "sk-evil-key-0000" },
        );
        assert.strictEqual(forged.status, 403);
        const [row] = yield* sql<{ readonly provider: string }>`
          SELECT provider FROM voice_settings WHERE user_id = ${userId}
        `;
        assert.strictEqual(row?.provider, "openai");
      }),
    );

    it.effect("fails early when the OpenRouter model leaves the catalog", () =>
      Effect.gen(function* () {
        const fake = yield* reset("hi");
        const sql = yield* SqlClient.SqlClient;
        const { userId, auth } = yield* signIn("stale");
        yield* putConfig(auth, {
          provider: "openrouter",
          model: "acme/whisper-x",
          apiKey: "sk-or-v1-abcdefgh",
        });
        fake.reply.status = 404;
        const gone = yield* transcribe(auth, {});
        assert.strictEqual(errorCode(gone.body), "voice_model_unavailable");
        fake.reply.status = 200;
        yield* sql`UPDATE voice_settings SET model = 'gamma/retired' WHERE user_id = ${userId}`;
        const before = fake.requests.length;
        const stale = yield* transcribe(auth, {});
        assert.strictEqual(errorCode(stale.body), "voice_model_unavailable");
        assert.strictEqual(fake.requests.length, before);
      }),
    );
  });

  it("rejects malformed transcription bodies", () => {
    const options = new TextEncoder().encode("{}");
    const frame = (pcm: Uint8Array) => {
      const body = new Uint8Array(4 + options.byteLength + pcm.byteLength);
      new DataView(body.buffer).setUint32(0, options.byteLength, true);
      body.set(options, 4);
      body.set(pcm, 4 + options.byteLength);
      return body;
    };
    assert.isDefined(decodeTranscribeBody(frame(new Uint8Array(new Float32Array([0.5]).buffer))));
    assert.isUndefined(decodeTranscribeBody(frame(new Uint8Array(3))));
    assert.isUndefined(decodeTranscribeBody(frame(new Uint8Array(new Float32Array([1.5]).buffer))));
    assert.isUndefined(
      decodeTranscribeBody(frame(new Uint8Array(new Float32Array([Number.NaN]).buffer))),
    );
    assert.isUndefined(decodeTranscribeBody(frame(new Uint8Array(MAX_AUDIO_BYTES + 4))));
    assert.isUndefined(decodeTranscribeBody(frame(new Uint8Array(0))));
  });

  it("removes filler words and applies custom spellings", () => {
    assert.strictEqual(removeFillerWords("Um, so uh we ship", "en"), "so we ship");
    assert.strictEqual(removeFillerWords("Äh, gut", "de"), "gut");
    assert.strictEqual(
      applyCustomWords("open the type script file", [
        { term: "TypeScript", aliases: ["type script"] },
      ]),
      "open the TypeScript file",
    );
    assert.strictEqual(
      applyCustomWords("typescripts stay", [{ term: "TypeScript", aliases: [] }]),
      "typescripts stay",
    );
  });
});

/**
 * The few GCS object calls the router makes (the users' small state files), authenticated with the
 * metadata server's token: Workload Identity on GKE. GCE_METADATA_HOST points it elsewhere, as it
 * does for Litestream.
 */
import * as NodeStream from "node:stream";

const OBJECT_TIMEOUT_MS = 120_000;

let cached: { token: string; expiresAt: number } | null = null;

async function accessToken(): Promise<string> {
  if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
  const host = process.env.GCE_METADATA_HOST?.trim() || "metadata.google.internal";
  const response = await fetch(
    `http://${host}/computeMetadata/v1/instance/service-accounts/default/token`,
    { headers: { "metadata-flavor": "Google" }, signal: AbortSignal.timeout(10_000) },
  );
  if (!response.ok) throw new Error(`metadata server answered ${response.status}`);
  const body = (await response.json()) as { access_token: string; expires_in: number };
  cached = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return body.access_token;
}

const within = (signal: AbortSignal | undefined) =>
  signal
    ? AbortSignal.any([signal, AbortSignal.timeout(OBJECT_TIMEOUT_MS)])
    : AbortSignal.timeout(OBJECT_TIMEOUT_MS);

const objectUrl = (bucket: string, name: string) =>
  `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}`;

/** The object's bytes as a stream, or undefined when it does not exist. */
export async function getObject(
  bucket: string,
  name: string,
  signal?: AbortSignal,
): Promise<NodeStream.Readable | undefined> {
  const response = await fetch(`${objectUrl(bucket, name)}?alt=media`, {
    headers: { authorization: `Bearer ${await accessToken()}` },
    signal: within(signal),
  });
  if (response.status === 404) return undefined;
  if (!response.ok || !response.body)
    throw new Error(`GCS get ${name} answered ${response.status}`);
  return NodeStream.Readable.fromWeb(response.body as never);
}

/** Uploads `body` as the object, streaming it; `signal` aborts it (the lease is gone). */
export async function putObject(
  bucket: string,
  name: string,
  body: NodeStream.Readable,
  signal?: AbortSignal,
) {
  const url = new URL(
    `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o`,
  );
  url.searchParams.set("uploadType", "media");
  url.searchParams.set("name", name);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await accessToken()}`,
      "content-type": "application/gzip",
    },
    body: NodeStream.Readable.toWeb(body) as never,
    duplex: "half",
    signal: within(signal),
  } as RequestInit);
  await response.body?.cancel();
  if (!response.ok) throw new Error(`GCS put ${name} answered ${response.status}`);
}

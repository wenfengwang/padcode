/**
 * The router's Postgres tables. They hold who has signed in, their sessions, their Paddock key and
 * which pod owns their T3 server (the lease). Everything else a user has lives in their own SQLite
 * database and files, kept in GCS. Tables are created at start; there is no migration framework.
 */

/** The subset of a Postgres client the router uses. */
export interface Queryable {
  query<Row = Record<string, unknown>>(
    text: string,
    params?: ReadonlyArray<unknown>,
  ): Promise<{ rows: Row[] }>;
}

/** A database: queries, and transactions on one connection (`poolDb`, or PGlite in tests). */
export interface Db extends Queryable {
  transaction<T>(run: (tx: Queryable) => Promise<T>): Promise<T>;
}

interface PoolLike extends Queryable {
  connect(): Promise<Queryable & { release(error?: Error): void }>;
}

export function poolDb(pool: PoolLike): Db {
  return {
    query: (text, params) => pool.query(text, params),
    async transaction(run) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await run(client);
        await client.query("COMMIT");
        client.release();
        return result;
      } catch (cause) {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release(cause instanceof Error ? cause : undefined);
        throw cause;
      }
    },
  };
}

/** Serializes sign-ins of one user until the transaction ends. */
export async function lockUser(tx: Queryable, userId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
}

/** Drops sessions and app codes that can no longer be used. */
export async function purgeExpired(db: Queryable): Promise<void> {
  await db.query(
    `DELETE FROM padcode_sessions
     WHERE expires_at < now() OR revoked_at < now() - interval '1 day'`,
  );
  await db.query("DELETE FROM padcode_app_codes WHERE expires_at < now()");
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS padcode_users (
    user_id          text PRIMARY KEY,
    email            text,
    project_id       text,
    key_id           text,
    key_ciphertext   bytea,
    state_prefix     text NOT NULL,
    lease_owner      text,
    lease_expires_at timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS padcode_sessions (
    token_hash  bytea PRIMARY KEY,
    user_id     text NOT NULL REFERENCES padcode_users (user_id) ON DELETE CASCADE,
    kind        text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL,
    revoked_at  timestamptz
  )`,
  `CREATE INDEX IF NOT EXISTS padcode_sessions_user ON padcode_sessions (user_id)`,
  `CREATE TABLE IF NOT EXISTS padcode_app_codes (
    code_hash     bytea PRIMARY KEY,
    user_id       text NOT NULL REFERENCES padcode_users (user_id) ON DELETE CASCADE,
    app_challenge text NOT NULL,
    expires_at    timestamptz NOT NULL
  )`,
];

export async function migrate(db: Queryable): Promise<void> {
  for (const statement of SCHEMA) await db.query(statement);
}

export interface UserRow {
  readonly user_id: string;
  readonly email: string | null;
  readonly project_id: string | null;
  readonly key_id: string | null;
  readonly key_ciphertext: Uint8Array | null;
  readonly state_prefix: string;
}

const USER_COLUMNS = "user_id, email, project_id, key_id, key_ciphertext, state_prefix";

export async function getUser(db: Queryable, userId: string): Promise<UserRow | undefined> {
  const { rows } = await db.query<UserRow>(
    `SELECT ${USER_COLUMNS} FROM padcode_users WHERE user_id = $1`,
    [userId],
  );
  return rows[0];
}

/** Inserts the user on first sign-in, or refreshes their email. */
export async function upsertUser(
  db: Queryable,
  input: { userId: string; email: string | null; statePrefix: string },
): Promise<UserRow> {
  const { rows } = await db.query<UserRow>(
    `INSERT INTO padcode_users (user_id, email, state_prefix) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET email = COALESCE(EXCLUDED.email, padcode_users.email),
       updated_at = now()
     RETURNING ${USER_COLUMNS}`,
    [input.userId, input.email, input.statePrefix],
  );
  return rows[0]!;
}

export async function storeProject(
  db: Queryable,
  input: { userId: string; projectId: string; keyId?: string; keyCiphertext?: Buffer },
): Promise<void> {
  await db.query(
    `UPDATE padcode_users SET project_id = $2,
       key_id = COALESCE($3, key_id), key_ciphertext = COALESCE($4, key_ciphertext), updated_at = now()
     WHERE user_id = $1`,
    [input.userId, input.projectId, input.keyId ?? null, input.keyCiphertext ?? null],
  );
}

export async function createSession(
  db: Queryable,
  input: { tokenHash: Buffer; userId: string; kind: "web" | "app"; ttlMs: number },
): Promise<void> {
  await db.query(
    `INSERT INTO padcode_sessions (token_hash, user_id, kind, expires_at)
     VALUES ($1, $2, $3, now() + $4 * interval '1 millisecond')`,
    [input.tokenHash, input.userId, input.kind, input.ttlMs],
  );
}

/** The user a live session token hash belongs to. */
export async function sessionUser(db: Queryable, tokenHash: Buffer): Promise<string | undefined> {
  const { rows } = await db.query<{ user_id: string }>(
    `SELECT user_id FROM padcode_sessions
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [tokenHash],
  );
  return rows[0]?.user_id;
}

export async function revokeSession(db: Queryable, tokenHash: Buffer): Promise<void> {
  await db.query(
    `UPDATE padcode_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`,
    [tokenHash],
  );
}

export async function createAppCode(
  db: Queryable,
  input: { codeHash: Buffer; userId: string; appChallenge: string; ttlMs: number },
): Promise<void> {
  await db.query(
    `INSERT INTO padcode_app_codes (code_hash, user_id, app_challenge, expires_at)
     VALUES ($1, $2, $3, now() + $4 * interval '1 millisecond')`,
    [input.codeHash, input.userId, input.appChallenge, input.ttlMs],
  );
}

/** Spends a code: it is deleted whether or not it is still valid. */
export async function takeAppCode(
  db: Queryable,
  codeHash: Buffer,
): Promise<{ userId: string; appChallenge: string } | undefined> {
  const { rows } = await db.query<{ user_id: string; app_challenge: string; live: boolean }>(
    `DELETE FROM padcode_app_codes WHERE code_hash = $1
     RETURNING user_id, app_challenge, expires_at > now() AS live`,
    [codeHash],
  );
  const row = rows[0];
  return row?.live ? { userId: row.user_id, appChallenge: row.app_challenge } : undefined;
}

/**
 * Takes or renews the user's lease for `owner`. Succeeds when nobody holds it, `owner` already
 * does, or the holder let it expire.
 */
export async function acquireLease(
  db: Queryable,
  input: { userId: string; owner: string; ttlMs: number },
): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE padcode_users
     SET lease_owner = $2, lease_expires_at = now() + $3 * interval '1 millisecond'
     WHERE user_id = $1
       AND (lease_owner IS NULL OR lease_owner = $2 OR lease_expires_at IS NULL OR lease_expires_at < now())
     RETURNING user_id`,
    [input.userId, input.owner, input.ttlMs],
  );
  return rows.length > 0;
}

/** Extends a lease `owner` holds. False when it no longer holds it. */
export async function renewLease(
  db: Queryable,
  input: { userId: string; owner: string; ttlMs: number },
): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE padcode_users SET lease_expires_at = now() + $3 * interval '1 millisecond'
     WHERE user_id = $1 AND lease_owner = $2 RETURNING user_id`,
    [input.userId, input.owner, input.ttlMs],
  );
  return rows.length > 0;
}

export async function releaseLease(db: Queryable, input: { userId: string; owner: string }) {
  await db.query(
    `UPDATE padcode_users SET lease_owner = NULL, lease_expires_at = NULL
     WHERE user_id = $1 AND lease_owner = $2`,
    [input.userId, input.owner],
  );
}

/** Drops every lease `owner` holds: a restarted pod has lost its children and their local files. */
export async function releaseAllLeases(db: Queryable, owner: string) {
  await db.query(
    `UPDATE padcode_users SET lease_owner = NULL, lease_expires_at = NULL WHERE lease_owner = $1`,
    [owner],
  );
}

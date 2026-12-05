// The part of `pg` the router uses (the package ships no types; @types/pg is not a dependency).
declare module "pg" {
  interface QueryResult<Row> {
    rows: Row[];
  }
  class Pool {
    constructor(config: {
      connectionString: string;
      max?: number;
      connectionTimeoutMillis?: number;
      query_timeout?: number;
    });
    connect(): Promise<PoolClient>;
    query<Row = Record<string, unknown>>(
      text: string,
      params?: ReadonlyArray<unknown>,
    ): Promise<QueryResult<Row>>;
    on(event: "error", listener: (error: Error) => void): this;
    end(): Promise<void>;
  }
  interface PoolClient {
    query<Row = Record<string, unknown>>(
      text: string,
      params?: ReadonlyArray<unknown>,
    ): Promise<QueryResult<Row>>;
    release(error?: Error): void;
  }
  const pg: { Pool: typeof Pool };
  export default pg;
}

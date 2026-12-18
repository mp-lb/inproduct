import type { FileStore, ManagedFile, Transaction } from "./types.js";
type Client = {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
};
type Pool = Client & { connect(): Promise<Client & { release(): void }> };

/** Pass a Pool and, when syncing, the client inside the owner's BEGIN/COMMIT. */
export function postgresFiles(
  pool: Pool,
  name: string,
): FileStore<Client> & { initialize(): Promise<void> } {
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw Error("Invalid table");

  const table = '"' + name + '"',
    usage = '"' + name + '_usage"';

  const read = async (c: Client, sql: string, args: unknown[]) =>
    (
      await c.query(
        "SELECT body FROM " + table + " WHERE tenant=$1 AND " + sql,
        args,
      )
    ).rows.map((r) => (r as { body: ManagedFile }).body);

  return {
    async initialize() {
      await pool.query(`CREATE TABLE IF NOT EXISTS ${usage}(tenant text PRIMARY KEY, bytes bigint NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS ${table}(tenant text,id text,body jsonb NOT NULL,PRIMARY KEY(tenant,id));
 CREATE INDEX IF NOT EXISTS ${name}_object_id ON ${table}(id);
 CREATE UNIQUE INDEX IF NOT EXISTS ${name}_operation ON ${table}(tenant,(body->>'actor'),(body->>'operationId'));
 CREATE INDEX IF NOT EXISTS ${name}_references ON ${table} USING gin((body->'refs'));
 CREATE INDEX IF NOT EXISTS ${name}_due ON ${table}(tenant,((body->>'due')::bigint))`);
    },
    async transaction<T>(
      tenant: string,
      fn: (tx: Transaction) => Promise<T>,
      external?: Client,
    ) {
      const work = async (c: Client) => {
        await c.query(
          `INSERT INTO ${usage}(tenant) VALUES($1) ON CONFLICT(tenant) DO UPDATE SET bytes=${usage}.bytes`,
          [tenant],
        );

        return fn({
          get: async (id) => (await read(c, "id=$2", [tenant, id]))[0] ?? null,
          byOperation: async (actor, id) =>
            (
              await read(c, "body->>'actor'=$2 AND body->>'operationId'=$3", [
                tenant,
                actor,
                id,
              ])
            )[0] ?? null,
          references: (ref) => read(c, "(body->'refs') ? $2", [tenant, ref]),
          async save(row) {
            await c.query(
              `INSERT INTO ${table} VALUES($1,$2,$3) ON CONFLICT(tenant,id) DO UPDATE SET body=excluded.body`,
              [tenant, row.id, row],
            );
          },
          async charge(delta, limit) {
            const r = await c.query(
              `UPDATE ${usage} SET bytes=bytes+$2 WHERE tenant=$1 AND bytes+$2>=0 AND ($2::bigint<=0 OR bytes+$2<=$3) RETURNING bytes`,
              [tenant, delta, limit],
            );

            if (!r.rows.length)
              throw Error("Storage quota exceeded or inconsistent");
          },
        });
      };

      if (external) {
        // SAVEPOINT fails outside BEGIN, before any attachment is changed.
        await external.query("SAVEPOINT inproduct_files");
        let result: T;

        try {
          result = await work(external);
        } catch (error) {
          await external.query("ROLLBACK TO SAVEPOINT inproduct_files");
          throw error;
        } finally {
          await external.query("RELEASE SAVEPOINT inproduct_files");
        }

        return result;
      }

      const c = await pool.connect();

      try {
        await c.query("BEGIN");
        const result = await work(c);
        await c.query("COMMIT");
        return result;
      } catch (error) {
        await c.query("ROLLBACK");
        throw error;
      } finally {
        c.release();
      }
    },
    page: (tenant, after, limit, dueBefore) =>
      read(
        pool,
        "id>$2 " +
          (dueBefore === undefined ? "" : "AND (body->>'due')::bigint <= $4 ") +
          "ORDER BY id LIMIT $3",
        dueBefore === undefined
          ? [tenant, after, limit]
          : [tenant, after, limit, dueBefore],
      ),
    findFiles: (tenant, ids) =>
      read(pool, "id = ANY($2::text[])", [tenant, ids]),
    async objectStates(ids) {
      const result = await pool.query(
        `SELECT id,body->>'state' AS state FROM ${table} WHERE id = ANY($1::text[])`,
        [ids],
      );

      return result.rows as Pick<ManagedFile, "id" | "state">[];
    },
    async stats(tenant) {
      const result = await pool.query(
        `SELECT
 count(*) FILTER (WHERE state='ready')::int AS ready,
 count(*) FILTER (WHERE state='pending')::int AS pending,
 count(*) FILTER (WHERE state='deleting')::int AS deleting,
 count(*) FILTER (WHERE links>0)::int AS linked,
 coalesce(sum(links),0)::int AS "references",
 count(*) FILTER (WHERE permanent)::int AS kept,
 count(*) FILTER (WHERE state='ready' AND links=0 AND NOT permanent)::int AS unretained
 FROM (SELECT body->>'state' AS state, (body->>'permanent')::boolean AS permanent,
 jsonb_array_length(body->'refs') AS links FROM ${table}
 WHERE tenant=$1 AND body->>'state'<>'deleted') AS files`,
        [tenant],
      );

      return result.rows[0] as import("./types.js").FileStats;
    },
    async usage(tenant) {
      return Number(
        (
          await pool.query(`SELECT bytes FROM ${usage} WHERE tenant=$1`, [
            tenant,
          ])
        ).rows.map((r) => (r as { bytes: string }).bytes)[0] ?? 0,
      );
    },
  };
}

import type { Entry, JobStore } from "./storage.js";

type Client = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
};

const identifier = (name: string) => {
  if (!/^[a-zA-Z_][a-zA-Z_0-9]{0,62}$/.test(name))
    throw new Error("Invalid SQL identifier");
  return '"' + name + '"';
};

/** Call initialize once during provisioning or apply the statements in a migration. */
export const postgresJobStore = (
  client: Client,
  table: string,
  schema = "public",
): JobStore & { initialize: () => Promise<void>; ddl: string[] } => {
  const path = identifier(schema) + "." + identifier(table);

  const ddl = [
    "CREATE TABLE IF NOT EXISTS " +
      path +
      " (key text PRIMARY KEY, kind text NOT NULL, body jsonb NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS " +
      identifier(table + "_active") +
      " ON " +
      path +
      " ((body->>'id')) WHERE kind='run' AND body->>'status'='running'",
    "CREATE INDEX IF NOT EXISTS " +
      identifier(table + "_history") +
      " ON " +
      path +
      " ((body->>'id'), (body->>'startedAt') DESC) WHERE kind='run'",
  ];

  const query = async (sql: string, values: unknown[] = []) =>
    (await client.query(sql.replaceAll("@table", path), values)).rows;

  return {
    ddl,
    async initialize() {
      for (const sql of ddl) await query(sql);
    },
    async issue(ticket) {
      await query(
        "DELETE FROM @table WHERE kind='ticket' AND (body->>'expires')::timestamptz <= now()",
      );

      await query("INSERT INTO @table VALUES ($1,'ticket',$2::jsonb)", [
        ticket._id,
        JSON.stringify(ticket),
      ]);
    },
    async consume(token, id, actor) {
      const [row] = await query(
        "DELETE FROM @table WHERE key=$1 AND kind='ticket' AND body->>'id'=$2 AND body->>'actor'=$3 AND (body->>'expires')::timestamptz > now() RETURNING body->>'digest' AS digest",
        [token, id, actor],
      );

      return (row as { digest: string } | undefined)?.digest;
    },
    async start(entry) {
      await query("INSERT INTO @table VALUES ($1,'run',$2::jsonb)", [
        entry._id,
        JSON.stringify(entry),
      ]);
    },
    async read(runId) {
      const [row] = await query(
        "SELECT body FROM @table WHERE key=$1 AND kind='run'",
        [runId],
      );

      return (row as { body: Entry } | undefined)?.body;
    },
    async replace(entry, expected) {
      const rows = await query(
        "UPDATE @table SET body=$1::jsonb WHERE key=$2 AND kind='run' AND body->>'status'='running' AND (body->>'revision')::integer=$3 RETURNING key",
        [JSON.stringify(entry), entry._id, expected],
      );

      return rows.length === 1;
    },
    async history(id) {
      const rows = (await query(
        "SELECT body, count(*) FILTER (WHERE body->>'mode'='run') OVER () AS total FROM @table WHERE kind='run' AND body->>'id'=$1 ORDER BY body->>'startedAt' DESC LIMIT 50",
        [id],
      )) as { body: Entry; total: string }[];

      return {
        count: Number(rows[0]?.total ?? 0),
        entries: rows.map((row) => row.body),
      };
    },
  };
};

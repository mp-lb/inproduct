import type { Db, ClientSession } from "mongodb";
import type { FileStore, ManagedFile, Transaction } from "./types.js";

/** Use dedicated collections on a replica set. Call initialize before accepting uploads. */
export function mongoFiles(
  db: Db,
  name: string,
): FileStore<ClientSession> & { initialize(): Promise<void> } {
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,60}$/.test(name))
    throw Error("Invalid collection");
  const rows = db.collection<ManagedFile & { _id: string }>(name);

  const totals = db.collection<{
    _id: string;
    bytes: number;
    revision: number;
  }>(name + "Usage");

  return {
    async initialize() {
      await rows.createIndex(
        { tenant: 1, actor: 1, operationId: 1 },
        { unique: true },
      );

      await rows.createIndex({ tenant: 1, refs: 1 });
      await rows.createIndex({ tenant: 1, due: 1 });
      await rows.createIndex({ tenant: 1, id: 1 }, { unique: true });
    },
    async transaction<T>(
      tenant: string,
      fn: (tx: Transaction) => Promise<T>,
      external?: ClientSession,
    ) {
      const work = async (session: ClientSession) => {
        if (!session.inTransaction())
          throw Error("Active transaction required");
        // Serialize replacements of the same field, including an initially empty set.
        await totals.updateOne(
          { _id: tenant },
          { $inc: { revision: 1 }, $setOnInsert: { bytes: 0 } },
          { upsert: true, session },
        );

        return fn({
          get: (id) => rows.findOne({ tenant, id }, { session }),
          byOperation: (actor, operationId) =>
            rows.findOne({ tenant, actor, operationId }, { session }),
          references: (ref) =>
            rows.find({ tenant, refs: ref }, { session }).toArray(),
          async save(row) {
            await rows.replaceOne({ tenant, _id: row.id }, row, {
              session,
              upsert: true,
            });
          },
          async charge(delta, limit) {
            const result = await totals.updateOne(
              {
                _id: tenant,
                bytes: delta > 0 ? { $lte: limit - delta } : { $gte: -delta },
              },
              { $inc: { bytes: delta } },
              { session },
            );

            if (!result.matchedCount)
              throw Error("Storage quota exceeded or inconsistent");
          },
        });
      };

      return external
        ? work(external)
        : db.client.withSession((s) => s.withTransaction(() => work(s)));
    },
    page: (tenant, after, limit, dueBefore) =>
      rows
        .find({
          tenant,
          id: { $gt: after },
          ...(dueBefore === undefined
            ? {}
            : { due: { $gte: 0, $lte: dueBefore } }),
        })
        .sort({ id: 1 })
        .limit(limit)
        .toArray(),
    findFiles: (tenant, ids) =>
      rows.find({ tenant, id: { $in: ids } }).toArray(),
    objectStates: (ids) =>
      rows
        .find({ _id: { $in: ids } })
        .project<Pick<ManagedFile, "id" | "state">>({ _id: 0, id: 1, state: 1 })
        .toArray(),
    async stats(tenant) {
      const count = (condition: unknown) => ({
        $sum: { $cond: [condition, 1, 0] },
      });

      const linked = { $gt: [{ $size: "$refs" }, 0] };

      const [stats] = await rows
        .aggregate<
          import("./types.js").FileStats
        >([{ $match: { tenant, state: { $ne: "deleted" } } }, { $group: { _id: null, ready: count({ $eq: ["$state", "ready"] }), pending: count({ $eq: ["$state", "pending"] }), deleting: count({ $eq: ["$state", "deleting"] }), linked: count(linked), references: { $sum: { $size: "$refs" } }, kept: count("$permanent"), unretained: count({ $and: [{ $eq: ["$state", "ready"] }, { $not: [linked] }, { $eq: ["$permanent", false] }] }) } }, { $project: { _id: 0 } }])
        .toArray();

      return (
        stats ?? {
          ready: 0,
          pending: 0,
          deleting: 0,
          linked: 0,
          references: 0,
          kept: 0,
          unretained: 0,
        }
      );
    },
    async usage(tenant) {
      return (await totals.findOne({ _id: tenant }))?.bytes ?? 0;
    },
  };
}

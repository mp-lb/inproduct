import type { Db } from "mongodb";
import type { Entry, Ticket, JobStore } from "./storage.js";

export const mongoJobStore = (
  db: Db,
  collection: string,
  confirmations = collection + "Confirmations",
): JobStore => {
  if (
    !collection.trim() ||
    !confirmations.trim() ||
    collection === confirmations
  )
    throw new Error("Use separate run and confirmation collections");
  const log = db.collection<Entry>(collection);
  const tickets = db.collection<Ticket>(confirmations);
  return {
    async issue(ticket) {
      await tickets.createIndex({ expires: 1 }, { expireAfterSeconds: 0 });
      await tickets.insertOne(ticket);
    },
    async consume(token, id, actor) {
      const ticket = await tickets.findOneAndDelete({
        _id: token,
        id,
        actor,
        expires: { $gt: new Date() },
      });

      return ticket?.digest;
    },
    async start(entry) {
      await log.createIndex(
        { id: 1 },
        { unique: true, partialFilterExpression: { status: "running" } },
      );

      await log.insertOne(entry);
    },
    async read(runId) {
      return (await log.findOne({ _id: runId })) ?? undefined;
    },
    async replace(entry, expected) {
      const result = await log.replaceOne(
        { _id: entry._id, revision: expected, status: "running" },
        entry,
      );

      return result.matchedCount === 1;
    },
    async history(id) {
      const [count, entries] = await Promise.all([
        log.countDocuments({ id, mode: "run" }),
        log.find({ id }).sort({ startedAt: -1 }).limit(50).toArray(),
      ]);

      return { count, entries };
    },
  };
};

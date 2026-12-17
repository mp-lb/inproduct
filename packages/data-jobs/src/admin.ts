import { createHash, randomUUID } from "node:crypto";
import type { Db } from "mongodb";
import { z } from "zod";
import { dataJobIdSchema } from "./dataJobSchemas.js";
import type { adminJob } from "./admin/job.js";
export { adminJob, adaptDataJob } from "./admin/job.js";

export const adminRequest = z.strictObject({
  id: dataJobIdSchema,
  action: z.enum(["history", "analyze", "dryRun", "prepare", "run"]),
  json: z.string().max(65536).default("{}"),
  token: z.string().optional(),
  acceptDataLoss: z.boolean().optional(),
});
type Entry = {
  _id: string;
  id: string;
  actor: string;
  mode: "dryRun" | "run";
  startedAt: string;
  finishedAt?: string;
  status: "running" | "failed" | "succeeded";
};
type Ticket = {
  _id: string;
  id: string;
  actor: string;
  digest: string;
  expires: Date;
};

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Mongo-backed execution and history. Authorize every request in the host. */
export const createAdminJobs = (
  db: Db,
  jobs: ReturnType<typeof adminJob>[],
) => {
  const registry = new Map(jobs.map((job) => [job.info.id, job]));
  if (registry.size !== jobs.length) throw new Error("Duplicate job ID");
  const log = db.collection<Entry>("inproductDataJobRuns");
  const tickets = db.collection<Ticket>("inproductDataJobConfirmations");

  const execute = async (actor: string, raw: z.input<typeof adminRequest>) => {
    const { id, json, action, token, acceptDataLoss } = adminRequest.parse(raw);
    const job = registry.get(id);
    if (!actor || !job) throw new Error("Unknown job or operator");

    if (action === "history") {
      const [count, entries] = await Promise.all([
        log.countDocuments({ id, mode: "run" }),
        log.find({ id }).sort({ startedAt: -1 }).limit(50).toArray(),
      ]);

      return { count, entries };
    }

    const bound = job.bind(z.json().parse(JSON.parse(json)));

    if (action === "analyze") {
      if (!bound.analyze) throw new Error("Analysis unavailable");
      return { report: JSON.stringify(await bound.analyze(), null, 2) };
    }

    if (action === "prepare") {
      const analysis = await bound.analyze?.();

      const ticket = {
        _id: randomUUID(),
        actor,
        id,
        digest: hash([json, analysis]),
        expires: new Date(Date.now() + 300000),
      };

      await tickets.createIndex({ expires: 1 }, { expireAfterSeconds: 0 });
      await tickets.insertOne(ticket);
      return {
        token: ticket._id,
        report: JSON.stringify(analysis ?? null, null, 2),
      };
    }

    if (action === "dryRun" && !bound.dryRun)
      throw new Error("Dry run unavailable");

    if (action === "run") {
      if (!token || (job.info.destructive && !acceptDataLoss))
        throw new Error("Confirmation required");

      const ticket = await tickets.findOneAndDelete({
        _id: token,
        id,
        actor,
        expires: { $gt: new Date() },
      });

      if (!ticket || ticket.digest !== hash([json, await bound.analyze?.()]))
        throw new Error("Review expired or changed. Prepare again.");
    }

    await log.createIndex(
      { id: 1 },
      { unique: true, partialFilterExpression: { status: "running" } },
    );

    const entry: Entry = {
      _id: randomUUID(),
      actor,
      id,
      mode: action,
      startedAt: new Date().toISOString(),
      status: "running",
    };

    await log.insertOne(entry);
    let status: Entry["status"] = "failed";

    try {
      const outcome =
        action === "dryRun" ? await bound.dryRun?.() : await bound.run();

      const verification =
        action === "run" ? await bound.verify?.() : undefined;

      const report = JSON.stringify({ outcome, verification }, null, 2);
      status = verification?.passed === false ? "failed" : "succeeded";
      return { report, status };
    } finally {
      await log.updateOne(
        { _id: entry._id },
        { $set: { status, finishedAt: new Date().toISOString() } },
      );
    }
  };

  return { list: () => jobs.map((job) => job.info), execute };
};

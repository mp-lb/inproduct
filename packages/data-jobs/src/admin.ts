import { createHash, randomUUID } from "node:crypto";
import type { Db } from "mongodb";
import { z } from "zod";
import { dataJobIdSchema } from "./dataJobSchemas.js";
import type { adminJob } from "./admin/job.js";
import { mongoJobStore } from "./admin/mongo.js";
import type { Entry, JobStore } from "./admin/storage.js";
export { adminJob, adaptDataJob, type BatchResult } from "./admin/job.js";
export { mongoJobStore } from "./admin/mongo.js";
export { postgresJobStore } from "./admin/postgres.js";
export { memoryJobStore, type JobStore } from "./admin/storage.js";

export const adminRequest = z.strictObject({
  id: dataJobIdSchema,
  action: z.enum(["history", "analyze", "dryRun", "prepare", "run", "advance"]),
  json: z.string().max(65536).default("{}"),
  token: z.string().optional(),
  acceptDataLoss: z.boolean().optional(),
  runId: z.uuid().optional(),
  revision: z.number().int().nonnegative().optional(),
});
type Pointer = { id: string; runId: string; revision: number };
type Summary = Omit<Entry, "pending"> & { resumable: boolean };
export type AdminResult = {
  count?: number;
  entries?: Summary[];
  report?: string;
  token?: string;
  status?: Entry["status"];
  next?: Pointer;
  progress?: number;
};

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const pointer = (entry: Entry): Pointer => ({
  id: entry.id,
  runId: entry._id,
  revision: entry.revision,
});

const summary = ({ pending, ...entry }: Entry): Summary => ({
  ...entry,
  resumable: !!pending && pending.leaseUntil <= Date.now(),
});

const stale = () =>
  new Error("This batch is busy or has already advanced. Refresh history.");

/** The Db overload keeps pre-adapter installations on their original collections. */
export const createAdminJobs = (
  source: JobStore | Db,
  jobs: ReturnType<typeof adminJob>[],
) => {
  const store =
    "collection" in source
      ? mongoJobStore(
          source,
          "inproductDataJobRuns",
          "inproductDataJobConfirmations",
        )
      : source;

  const registry = new Map(jobs.map((job) => [job.info.id, job]));
  if (registry.size !== jobs.length) throw new Error("Duplicate job ID");

  const save = async (entry: Entry) => {
    const updated = { ...entry, revision: entry.revision + 1 };
    if (!(await store.replace(updated, entry.revision))) throw stale();
    return updated;
  };

  const finish = async (entry: Entry, status: "failed" | "succeeded") => {
    const completed = {
      ...entry,
      status,
      finishedAt: new Date().toISOString(),
    };

    delete completed.pending;
    await save(completed);
  };

  const perform = async (
    entry: Entry,
    bound: ReturnType<ReturnType<typeof adminJob>["bind"]>,
  ): Promise<AdminResult> => {
    let outcome: unknown;
    let verification;

    try {
      if (entry.mode === "dryRun") outcome = await bound.dryRun?.();
      else if (entry.pending && bound.batch) {
        const step = await bound.batch(entry.pending.checkpoint);
        entry.batches = (entry.batches ?? 0) + 1;
        entry.progress = z.number().nonnegative().parse(step.progress);

        if (!step.done) {
          const checkpoint = z.json().parse(step.checkpoint);

          const ready = await save({
            ...entry,
            pending: { ...entry.pending, checkpoint, leaseUntil: 0 },
          });

          return {
            status: "running",
            progress: ready.progress,
            next: pointer(ready),
          };
        }

        outcome = step.outcome;
      } else if (bound.run) outcome = await bound.run();
      else throw new Error("Job implementation unavailable");
      if (entry.mode === "run") verification = await bound.verify?.();
    } catch (error) {
      await finish(entry, "failed");
      throw error;
    }

    const status = verification?.passed === false ? "failed" : "succeeded";
    await finish(entry, status);
    return {
      status,
      progress: entry.progress,
      report: JSON.stringify({ outcome, verification }, null, 2),
    };
  };

  const advance = async ({
    id,
    runId,
    revision,
  }: Pointer): Promise<AdminResult> => {
    const entry = await store.read(runId);
    if (
      !entry ||
      entry.id !== id ||
      entry.status !== "running" ||
      !entry.pending ||
      entry.revision !== revision ||
      entry.pending.leaseUntil > Date.now()
    )
      throw stale();
    const bound = registry.get(id)?.bind(JSON.parse(entry.pending.json));
    if (!bound?.batch || bound.version !== entry.pending.version)
      throw new Error("Job version changed. Reconcile the unfinished run.");

    const claimed = await save({
      ...entry,
      pending: { ...entry.pending, leaseUntil: Date.now() + 120000 },
    });

    return perform(claimed, bound);
  };

  const execute = async (
    actor: string,
    raw: z.input<typeof adminRequest>,
  ): Promise<AdminResult> => {
    const { id, json, action, token, acceptDataLoss, runId, revision } =
      adminRequest.parse(raw);

    const job = registry.get(id);
    if (!actor || !job) throw new Error("Unknown job or operator");

    if (action === "history") {
      const { count, entries } = await store.history(id);
      return { count, entries: entries.map(summary) };
    }

    if (action === "advance") {
      if (!runId || revision === undefined) throw stale();
      return advance({ id, runId, revision });
    }

    const bound = job.bind(z.json().parse(JSON.parse(json)));

    if (action === "analyze") {
      if (!bound.analyze) throw new Error("Analysis unavailable");
      return { report: JSON.stringify(await bound.analyze(), null, 2) };
    }

    if (action === "dryRun" && !bound.dryRun)
      throw new Error("Dry run unavailable");
    let checkpoint: z.infer<ReturnType<typeof z.json>> = null;

    if (action === "prepare" || action === "run") {
      if (
        action === "run" &&
        (!token || (job.info.destructive && !acceptDataLoss))
      )
        throw new Error("Confirmation required");
      const analysis = await bound.analyze?.();
      checkpoint = z.json().parse((await bound.initial?.()) ?? null);
      const digest = hash([json, analysis, checkpoint, bound.version]);

      if (action === "prepare") {
        const key = randomUUID();
        await store.issue({
          _id: key,
          actor,
          id,
          digest,
          expires: new Date(Date.now() + 300000),
        });

        return {
          token: key,
          report: JSON.stringify(analysis ?? null, null, 2),
        };
      }

      if ((await store.consume(token!, id, actor)) !== digest)
        throw new Error("Review expired or changed. Prepare again.");
    }

    const entry: Entry = {
      _id: randomUUID(),
      id,
      actor,
      mode: action,
      startedAt: new Date().toISOString(),
      revision: 0,
      status: "running",
    };

    if (action === "run" && bound.batch)
      entry.pending = {
        json,
        checkpoint,
        version: bound.version!,
        leaseUntil: Date.now() + 120000,
      };
    await store.start(entry);
    return perform(entry, bound);
  };

  return { list: () => jobs.map((job) => job.info), execute, advance };
};

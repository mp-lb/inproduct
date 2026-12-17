import { PGlite } from "@electric-sql/pglite";
import { MongoClient } from "mongodb";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  adminJob,
  createAdminJobs,
  memoryJobStore,
  mongoJobStore,
  postgresJobStore,
  type JobStore,
} from "../admin";

const exercise = async (store: JobStore) => {
  const id = "resize";
  const seen: number[] = [];
  const verify = vi.fn(async () => ({ passed: true, summary: "Complete" }));

  const job = adminJob({
    id,
    title: "Resize",
    description: "Test",
    input: z.strictObject({ limit: z.number() }),
    version: "1",
    initialCheckpoint: async () => 0,
    batch: async ({ limit }, checkpoint) => {
      const index = z.number().parse(checkpoint);
      seen.push(index);
      const progress = index + 1;
      return progress < limit
        ? { done: false, checkpoint: progress, progress }
        : { done: true, progress, outcome: { limit } };
    },
    verify,
  });

  const runner = () => createAdminJobs(store, [job]);
  const json = '{"limit":3}';

  const begin = async () => {
    const { token } = await runner().execute("a", {
      id,
      json,
      action: "prepare",
    });

    return runner().execute("a", { id, json, action: "run", token });
  };

  const first = await begin();
  expect(first.progress).toBe(1);
  expect(verify).not.toHaveBeenCalled();
  await expect(begin()).rejects.toThrow();
  const history = await runner().execute("a", { id, action: "history" });
  expect(history.entries?.[0]).toMatchObject({ resumable: true, batches: 1 });
  expect(JSON.stringify(history)).not.toContain("limit");
  expect(JSON.stringify(history)).not.toContain("checkpoint");
  const next = first.next!;

  const results = await Promise.allSettled([
    runner().advance(next),
    runner().advance(next),
  ]);

  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  await expect(runner().advance(next)).rejects.toThrow();

  const row = (await runner().execute("a", { id, action: "history" }))
    .entries![0]!;

  const last = await runner().execute("a", {
    id,
    action: "advance",
    runId: row._id,
    revision: row.revision,
    json: '{"limit":500}',
  });

  expect(last.status).toBe("succeeded");
  expect(seen).toEqual([0, 1, 2]);
  expect(verify).toHaveBeenCalledOnce();
  expect((await store.read(row._id))?.pending).toBeUndefined();
  expect((await store.history(id)).count).toBe(1);
};

it("resumes memory batches", () => exercise(memoryJobStore()));
it("recovers expired claims and fences late results", async () => {
  const store = memoryJobStore();

  const job = adminJob({
    id: "test",
    title: "Test",
    description: "",
    input: z.strictObject({}),
    version: "1",
    batch: async () => ({ done: true, progress: 1, outcome: "ok" }),
  });

  const run = { id: "test", runId: "one", revision: 1 };
  await store.start({
    _id: "one",
    id: "test",
    actor: "a",
    mode: "run",
    startedAt: "",
    revision: 1,
    status: "running",
    pending: {
      json: "{}",
      checkpoint: null,
      version: "1",
      leaseUntil: Date.now() - 1,
    },
  });

  const old = (await store.read("one"))!;
  expect((await createAdminJobs(store, [job]).advance(run)).status).toBe(
    "succeeded",
  );

  expect(await store.replace(old, 1)).toBe(false);
});

it("uses PostgreSQL constraints, tickets and checkpoints", async () => {
  const db = new PGlite();

  try {
    expect(() => postgresJobStore(db, "a; DROP")).toThrow();
    const store = postgresJobStore(db, "job_runs");
    await store.initialize();
    await store.initialize();
    await exercise(store);
  } finally {
    await db.close();
  }
}, 30000);

const uri = process.env.INPRODUCT_MONGO_TEST_URI;
it.skipIf(!uri)("uses a custom MongoDB collection", async () => {
  const client = new MongoClient(uri!);
  const db = client.db("test_jobs_" + crypto.randomUUID());

  try {
    await exercise(mongoJobStore(db, "custom"));
    expect(await db.collection("custom").countDocuments()).toBe(1);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

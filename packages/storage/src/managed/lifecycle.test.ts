import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { Pool } from "pg";
import { it, expect, vi } from "vitest";
import {
  createFiles,
  fileMaintenance,
  type FileStore,
  type FileObjects,
} from ".";
import { mongoFiles } from "./mongo";
import { postgresFiles } from "./postgres";
import { fileJobs } from "./jobs";

async function exercise<S>(
  store: FileStore<S>,
  rollback: (fn: (s: S) => Promise<void>) => Promise<void>,
) {
  let clock = Date.now();
  const now = () => clock;
  const tenant = randomUUID();

  const input = {
    name: "photo.png",
    sizeBytes: 10,
    checksum: "f".repeat(64),
    contentType: "image/png",
    operationId: randomUUID(),
  };

  const erase = vi
    .fn()
    .mockRejectedValueOnce(Error("timeout"))
    .mockResolvedValue(undefined);

  const objects: FileObjects = {
    capabilities: { versioned: true, checksum: true, conditionalCreate: true },
    signUpload: async () => ({ url: "put", headers: {} }),
    download: async () => ({ url: "get" }),
    inspect: async () => ({ ...input, version: "pin" }),
    erase,
  };

  const options = {
    store,
    tenant,
    actor: "a",
    purpose: "post",
    quotaBytes: 20,
    objects,
    now,
    authorize: async () => true,
    validator: { validate: async () => true },
  };

  const files = createFiles(options);

  const admin = fileMaintenance(store, tenant, objects, {
    allowDelete: true,
    now,
  });

  expect(
    fileJobs(fileMaintenance(store, tenant, objects)).cleanup,
  ).toBeUndefined();

  const { id } = await files.begin(input);
  expect((await files.begin(input)).id).toBe(id);
  await expect(
    createFiles({ ...options, actor: "b" }).finish(id),
  ).rejects.toThrow();

  await expect(
    createFiles({
      ...options,
      validator: { validate: async () => false },
    }).finish(id),
  ).rejects.toThrow();

  await files.finish(id);
  await files.finish(id);
  const field = { type: "post", id: "one", field: "images" };
  await expect(admin.dashboard(async () => false)).rejects.toThrow();
  const other = { ...field, id: "other" };
  await files.syncOne(field, id, { exclusive: true });
  await expect(files.sync(other, [id])).rejects.toThrow(/Exclusive/);
  const summary = await admin.dashboard(async () => true);
  expect(summary.stats).toMatchObject({
    ready: 1,
    linked: 1,
    references: 1,
    unretained: 0,
  });

  expect(summary.files[0]).toMatchObject({ owners: [field], exclusive: true });
  expect(summary.files[0]).not.toHaveProperty("actor");
  await files.syncOne(field, null);
  await files.syncOne(other, id);
  await files.syncOne(field, id);
  await expect(files.syncOne(field, id, { exclusive: true })).rejects.toThrow(
    /Exclusive/,
  );

  expect((await admin.dashboard(async () => true)).stats.references).toBe(2);
  await files.syncOne(other, null);
  await files.syncOne(field, null);
  await rollback(async (s) => {
    await files.sync(field, [id], s);
  });

  expect((await admin.report()).files[0]?.references).toBe(0);
  expect(await files.sync(field, [id, id])).toEqual([
    { id, name: input.name, sizeBytes: 10, contentType: input.contentType },
  ]);

  await files.sync(field, [id]);
  await expect(files.sync(field, [randomUUID()])).rejects.toThrow();
  await files.sync({ ...field, id: "two" }, [id]);
  await files.sync(field, []);
  expect((await admin.report()).files[0]?.references).toBe(1);
  await expect(
    createFiles({ ...options, tenant: "other" }).url(id),
  ).rejects.toThrow();

  await expect(
    createFiles({ ...options, authorize: async () => false }).url(id),
  ).rejects.toThrow();

  const abandoned = await files.begin({ ...input, operationId: randomUUID() });
  await files.finish(abandoned.id);
  await expect(
    files.begin({ ...input, operationId: randomUUID() }),
  ).rejects.toThrow(/quota/);

  await files.syncOne({ ...field, id: "two" }, abandoned.id, {
    exclusive: true,
  });

  expect(
    (await admin.dashboard(async () => true)).files.find((f) => f.id === id)
      ?.owners,
  ).toEqual([]);

  await files.syncOne({ ...field, id: "two" }, id);
  await rollback(async (session) => {
    await files.syncOne({ ...field, id: "two" }, abandoned.id, { session });
  });

  expect((await admin.dashboard(async () => true)).stats.unretained).toBe(1);
  clock += 3 * 86400000;
  expect((await admin.report("", 10, true)).files.map((f) => f.id)).toEqual([
    abandoned.id,
  ]);

  await expect(admin.browse(async () => false)).rejects.toThrow();
  const page = await admin.browse(async (t) => t === tenant, "", 1);
  expect(page.next).toBeTruthy();
  expect(page.files[0]).not.toHaveProperty("key");
  expect(
    (await admin.preview!([id, abandoned.id])).map((r) => r.eligible),
  ).toEqual([false, true]);

  expect(await files.url(id)).toBe("get");
  expect(
    (await admin.cleanup!([id, abandoned.id])).map((x) => x.status),
  ).toEqual(["skipped", "retry"]);

  expect(await store.usage(tenant)).toBe(20);
  clock += 61000;
  await Promise.all([
    admin.cleanup!([abandoned.id]),
    admin.cleanup!([abandoned.id]),
  ]);

  expect(erase).toHaveBeenCalledTimes(2);
  expect(erase).toHaveBeenCalledWith("files/" + abandoned.id, "pin");
  expect(await store.usage(tenant)).toBe(10);
  await files.keep(id);
  await files.sync({ ...field, id: "two" }, []);
  expect((await admin.dashboard(async () => true)).stats).toMatchObject({
    kept: 1,
    linked: 0,
    unretained: 0,
  });

  clock += 3 * 86400000;
  expect((await admin.report("", 10, true)).files).toEqual([]);
  await files.remove(id);
  clock += 2 * 86400000;
  await admin.cleanup!([id]);
  expect(await store.usage(tenant)).toBe(0);
}

const mongo = process.env.INPRODUCT_MANAGED_TEST_MONGO;
it.skipIf(!mongo)("MongoDB managed file lifecycle", async () => {
  const client = new MongoClient(mongo!);
  const db = client.db("managed_test_" + randomUUID().replaceAll("-", ""));

  try {
    const store = mongoFiles(db, "uploads");
    await store.initialize();
    await exercise(store, (fn) =>
      client.withSession(async (s) => {
        s.startTransaction();
        await fn(s);
        await s.abortTransaction();
      }),
    );
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

const pg = process.env.INPRODUCT_MANAGED_TEST_PG;
it.skipIf(!pg)("PostgreSQL managed file lifecycle", async () => {
  const pool = new Pool({ connectionString: pg });
  const name = "managed_" + randomUUID().replaceAll("-", "");

  try {
    const store = postgresFiles(pool, name);
    await store.initialize();
    await exercise(store, async (fn) => {
      const c = await pool.connect();

      try {
        await expect(
          store.transaction("test", async () => true, c),
        ).rejects.toThrow();

        await c.query("BEGIN");
        await fn(c);
        await c.query("ROLLBACK");
      } finally {
        c.release();
      }
    });
  } finally {
    await pool.query("DROP TABLE IF EXISTS " + name + ", " + name + "_usage");
    await pool.end();
  }
});

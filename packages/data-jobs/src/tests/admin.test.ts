import { MongoClient } from "mongodb";
import { expect, it } from "vitest";
import { z } from "zod";
import { adminJob, createAdminJobs } from "../admin";

const job = adminJob({
  id: "repair",
  title: "Repair",
  description: "Example",
  destructive: true,
  input: z.strictObject({
    limit: z.number().positive().default(5),
    target: z.string().min(1),
    scope: z.string().nullable(),
  }),
  run: async (input) => input,
});

it("seeds JSON and validates the operator's edits", () => {
  expect(JSON.parse(job.info.initial)).toEqual({
    limit: 5,
    target: "",
    scope: null,
  });

  expect(() => job.bind(JSON.parse(job.info.initial))).toThrow();
  expect(job.info.analysis).toBe(false);
  expect(job.info.dryRun).toBe(false);
});

const uri = process.env.INPRODUCT_MONGO_TEST_URI;
it.skipIf(!uri)(
  "binds single-use confirmation and persists history across runners",
  async () => {
    const client = new MongoClient(uri!);
    const db = client.db("test_jobs_" + crypto.randomUUID());

    try {
      const { execute } = createAdminJobs(db, [job]);
      const input = { id: "repair", json: '{"target":"one","scope":null}' };
      const { token } = await execute("a", { ...input, action: "prepare" });

      const run = {
        ...input,
        action: "run" as const,
        token,
        acceptDataLoss: true,
      };

      await expect(execute("b", run)).rejects.toThrow();
      await expect(
        execute("a", { ...run, acceptDataLoss: false }),
      ).rejects.toThrow();

      await expect(
        execute("a", { ...run, json: input.json.replace("one", "two") }),
      ).rejects.toThrow();

      const fresh = {
        ...run,
        token: (await execute("a", { ...input, action: "prepare" })).token,
      };

      expect((await execute("a", fresh)).status).toBe("succeeded");
      await expect(execute("a", fresh)).rejects.toThrow();

      const history = await createAdminJobs(db, [job]).execute("a", {
        id: "repair",
        action: "history",
      });

      expect(history.count).toBe(1);
      expect(history.entries?.[0]?.actor).toBe("a");
    } finally {
      await db.dropDatabase();
      await client.close();
    }
  },
);

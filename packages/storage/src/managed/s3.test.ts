import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import {
  CreateBucketCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  DeleteBucketCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { MongoClient } from "mongodb";
import { createS3FileDriver } from "../s3/createS3FileDriver";
import { createFileByteValidator } from "../fileLibraryServer";
import { createFiles, fileMaintenance, objectInventory } from ".";
import { mongoFiles } from "./mongo";
import { uploadFile } from "./client";

const mongo = process.env.INPRODUCT_MANAGED_TEST_MONGO;
const endpoint = process.env.INPRODUCT_MANAGED_TEST_MINIO;
it.skipIf(!mongo || !endpoint)(
  "uploads, checks, retrieves and purges a temporary object on loopback MinIO",
  async () => {
    if (new URL(endpoint!).hostname !== "127.0.0.1")
      throw Error("Local MinIO required");
    const bucket = "test-" + randomUUID();

    const config = {
      bucket,
      region: "us-east-1",
      endpoint,
      credentials: { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" },
    };

    const s3 = new S3Client({ ...config, forcePathStyle: true });

    const storage = createS3FileDriver({
      ...config,
      allowLocalHttpForTests: true,
    });

    const client = new MongoClient(mongo!);
    const db = client.db(bucket);

    try {
      await s3.send(new CreateBucketCommand({ Bucket: bucket }));
      const store = mongoFiles(db, "uploads");
      await store.initialize();

      const api = createFiles({
        tenant: "pilot",
        actor: "operator",
        purpose: "demo",
        objects: storage.driver,
        store,
        quotaBytes: 1024,
        authorize: async () => true,
        validator: createFileByteValidator(storage.readVersion),
      });

      const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );

      const { id } = await uploadFile(
        api,
        new File([bytes], "pixel.png", { type: "image/png" }),
      );

      expect(
        Buffer.from(await (await fetch(await api.url(id))).arrayBuffer()),
      ).toEqual(bytes);

      const jobs = fileMaintenance(store, "pilot", storage.driver, {
        allowDelete: true,
        now: () => Date.now() + 3 * 86400000,
      });

      expect((await jobs.reconcile()).findings).toEqual([]);
      const extra = randomUUID();
      const address = { Bucket: bucket, Key: "file-library/files/" + extra };
      await s3.send(new PutObjectCommand({ ...address, Body: bytes }));
      expect((await objectInventory(store, storage.driver)).findings).toEqual([
        { id: extra, sizeBytes: bytes.length, reason: "untracked" },
      ]);

      await s3.send(new DeleteObjectCommand(address));
      await jobs.cleanup!([id]);
      expect(await store.usage("pilot")).toBe(0);
      await s3.send(new DeleteBucketCommand({ Bucket: bucket }));
    } finally {
      await db.dropDatabase();
      await client.close();
      storage.close();
      s3.destroy();
    }
  },
);

import {
  DeleteObjectCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { FileObjects } from "../managed/types.js";
import type { S3Connection } from "./s3Connection.js";
import { createS3Client } from "./createS3Client.js";
import { assertSecureEndpoint } from "./assertSecureEndpoint.js";
import { assertKeyPrefix } from "./assertKeyPrefix.js";
import { assertBucketVersioning } from "./assertBucketVersioning.js";
import { contentDisposition } from "../file-types/contentDisposition.js";
import { capabilitySeconds } from "./capabilitySeconds.js";
import { inspectS3Object } from "./inspectS3Object.js";
import { readS3ObjectVersion } from "./readS3ObjectVersion.js";

/**
 * S3 uploads use conditional creates bound to type, length and SHA-256.
 * Version pinning is optional; any returned version is retained and honored.
 * `readVersion` feeds byte validators and scanners.
 */
export const createS3FileDriver = (
  config: S3Connection & {
    /** Defaults to `file-library/`. */
    prefix?: string;
    /** Require S3 versioning and pin every upload. Defaults to false. Existing pins are always honored. */
    versionPinning?: boolean;
    allowLocalHttpForTests?: boolean;
  },
) => {
  assertSecureEndpoint(config.endpoint, !!config.allowLocalHttpForTests);
  const prefix = config.prefix ?? "file-library/";
  assertKeyPrefix(prefix);

  const keyFor = (key: string) => {
    if (!/^files\/[a-f0-9-]{36}$/.test(key))
      throw new Error("invalid file object key");
    return prefix + key;
  };

  const client = createS3Client(config);

  const driver: FileObjects = {
    async listObjects(cursor, limit) {
      const root = prefix + "files/";

      const response = await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: root,
          MaxKeys: limit,
          ContinuationToken: cursor || undefined,
        }),
      );

      const objects = [];
      let ignored = 0;

      for (const item of response.Contents ?? []) {
        const id = item.Key?.slice(root.length);

        if (
          !item.Key?.startsWith(root) ||
          !id ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) ||
          item.Size === undefined
        ) {
          ignored++;
          continue;
        }

        objects.push({ id, sizeBytes: item.Size });
      }

      if (response.IsTruncated && !response.NextContinuationToken)
        throw Error("Missing object cursor");
      return { objects, ignored, next: response.NextContinuationToken ?? null };
    },
    async erase(key, version) {
      const address = { Bucket: config.bucket, Key: keyFor(key) };
      let pin = version;

      if (!pin) {
        try {
          const head = await client.send(new HeadObjectCommand(address));
          pin = head.VersionId ?? null;
        } catch (error) {
          if ((error as { name?: string }).name === "NotFound") return;
          throw error;
        }

        if (config.versionPinning && (!pin || pin === "null"))
          throw Error("Missing version");
      }

      await client.send(
        new DeleteObjectCommand({ ...address, VersionId: pin ?? undefined }),
      );
    },
    capabilities: {
      versioned: config.versionPinning === true,
      checksum: true,
      conditionalCreate: true,
    },
    signUpload: async ({ key, metadata, expiresAt, signal }) => {
      if (config.versionPinning)
        await assertBucketVersioning(client, config.bucket, signal);
      const checksum = Buffer.from(metadata.checksum, "hex").toString("base64");

      const command = new PutObjectCommand({
        Bucket: config.bucket,
        Key: keyFor(key),
        ContentType: metadata.contentType,
        ContentLength: metadata.sizeBytes,
        ChecksumSHA256: checksum,
        IfNoneMatch: "*",
      });

      return {
        url: await getSignedUrl(client, command, {
          expiresIn: capabilitySeconds(expiresAt),
          signableHeaders: new Set([
            "content-type",
            "content-length",
            "if-none-match",
          ]),
          unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
        }),
        headers: {
          "Content-Type": metadata.contentType,
          "If-None-Match": "*",
          "x-amz-checksum-sha256": checksum,
        },
      };
    },
    inspect: async (key, version, signal) =>
      inspectS3Object(
        client,
        config.bucket,
        keyFor(key),
        version,
        signal,
        config.versionPinning,
      ),
    download: async ({
      key,
      version,
      name,
      contentType,
      expiresAt,
      disposition,
    }) => ({
      url: await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: keyFor(key),
          VersionId: version ?? undefined,
          ResponseContentType: contentType ?? "application/octet-stream",
          ResponseCacheControl: "private, no-store",
          ResponseContentDisposition: contentDisposition(name, disposition),
        }),
        { expiresIn: capabilitySeconds(expiresAt) },
      ),
    }),
  };

  return {
    driver,
    readVersion: async (
      key: string,
      version: string | null,
      signal?: AbortSignal,
    ) =>
      readS3ObjectVersion(client, config.bucket, keyFor(key), version, signal),
    close: () => client.destroy(),
  };
};

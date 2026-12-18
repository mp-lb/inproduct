import { randomUUID } from "node:crypto";
import { z } from "zod";
import { beginFileSchema } from "../file-library/fileLibrarySchemas.js";
import type { ByteValidator } from "../file-library/fileLibraryContracts.js";
import type {
  FileStore,
  FileObjects,
  ManagedFile,
  Field,
  Upload,
  Policy,
} from "./types.js";
export type * from "./types.js";
export { fileMaintenance, objectInventory } from "./maintenance.js";

import { label, owner } from "./field.js";

const uploadSchema = beginFileSchema
  .pick({ operationId: true, name: true, sizeBytes: true, checksum: true })
  .extend({
    contentType: z
      .string()
      .max(127)
      .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/),
  });

const day = 86400000;

const view = ({ id, name, sizeBytes, contentType }: ManagedFile) => ({
  id,
  name,
  sizeBytes,
  contentType,
});

/** Construct in trusted server code per request. Never accept the scope or policy from the browser. */
export function createFiles<S>(options: {
  tenant: string;
  actor: string;
  purpose: string;
  objects: FileObjects;
  store: FileStore<S>;
  quotaBytes: number;
  authorize: Policy;
  validator: ByteValidator;
  now?: () => number;
}) {
  const {
    tenant,
    actor,
    purpose,
    objects,
    store,
    authorize,
    validator,
    now = Date.now,
  } = options;

  for (const value of [tenant, actor, purpose]) label.parse(value);
  z.int().nonnegative().parse(options.quotaBytes);
  if (!objects.capabilities.checksum || !objects.capabilities.conditionalCreate)
    throw Error("Immutable uploads required");
  const scope = { actor, tenant, purpose };

  const check = async (
    file: ManagedFile | null,
    action: Parameters<Policy>[0]["action"],
    field?: Field,
  ) => {
    if (
      !file ||
      file.purpose !== purpose ||
      file.state !== "ready" ||
      (file.due !== null && file.due <= now()) ||
      !(await authorize({ ...scope, action, file, field }))
    )
      throw Error("File unavailable");
    return file;
  };

  const begin = async (input: Upload) => {
    const upload = uploadSchema.parse(input);
    if (!(await authorize({ ...scope, action: "upload", upload })))
      throw Error("Upload denied");

    const row = await store.transaction(tenant, async (tx) => {
      const existing = await tx.byOperation(actor, upload.operationId);

      if (existing) {
        if (
          existing.purpose !== purpose ||
          existing.state !== "pending" ||
          existing.uploadUntil <= now() ||
          Object.entries(upload).some(
            ([k, v]) => existing[k as keyof Upload] !== v,
          )
        )
          throw Error("Upload conflict");
        return existing;
      }

      const id = randomUUID(),
        uploadUntil = now() + 300000;

      const file: ManagedFile = {
        ...scope,
        ...upload,
        id,
        key: "files/" + id,
        version: null,
        state: "pending",
        refs: [],
        permanent: false,
        uploadUntil,
        due: uploadUntil + day,
        attempts: 0,
      };

      await tx.charge(upload.sizeBytes, options.quotaBytes);
      await tx.save(file);
      return file;
    });

    return {
      id: row.id,
      ...(await objects.signUpload({
        key: row.key,
        metadata: { ...upload, tags: [] },
        expiresAt: row.uploadUntil,
      })),
    };
  };

  const finish = async (id: string) => {
    const load = async (tx: import("./types.js").Transaction) => {
      const row = await tx.get(z.uuid().parse(id));
      if (
        !row ||
        row.actor !== actor ||
        row.purpose !== purpose ||
        !["pending", "ready"].includes(row.state) ||
        (row.due !== null && row.due <= now()) ||
        !(await authorize({
          ...scope,
          action: "upload",
          file: row,
          upload: row,
        }))
      )
        throw Error("Upload unavailable");
      return row;
    };

    const file = await store.transaction(tenant, load);
    if (file.state === "ready") return view(file);
    const info = await objects.inspect(file.key);
    if (
      info.sizeBytes !== file.sizeBytes ||
      info.checksum !== file.checksum ||
      info.contentType !== file.contentType ||
      (objects.capabilities.versioned && !info.version)
    )
      throw Error("Upload mismatch");
    const result = await validator.validate({ ...info, key: file.key });
    if (!(typeof result === "boolean" ? result : result.valid))
      throw Error("Invalid file contents");
    return store.transaction(tenant, async (tx) => {
      const current = await load(tx);
      if (current.state === "pending")
        await tx.save({
          ...current,
          state: "ready",
          version: info.version,
          due: now() + day * 2,
        });
      return view(current);
    });
  };

  const replace = async (
    target: Field,
    ids: string[],
    exclusive: boolean,
    session?: S,
  ) => {
    const field = owner.parse(target),
      ref = JSON.stringify(field);

    const requested = new Set(z.array(z.uuid()).max(100).parse(ids));
    return store.transaction(
      tenant,
      async (tx) => {
        const current = await tx.references(ref);
        const changes: ManagedFile[] = [];
        const items: ReturnType<typeof view>[] = [];

        for (const row of current) {
          if (requested.has(row.id)) continue;
          const file = await check(row, "detach", field);
          const refs = file.refs.filter((r) => r !== ref);
          changes.push({
            ...file,
            refs,
            exclusive: false,
            due: refs.length || file.permanent ? null : now() + day,
          });
        }

        for (const id of requested) {
          const row = await check(await tx.get(id), "attach", field);
          items.push(view(row));
          const attached = row.refs.includes(ref);
          if (
            (row.exclusive && !attached) ||
            (exclusive && row.refs.some((value) => value !== ref)) ||
            (row.exclusive && requested.size > 1)
          )
            throw Error("Exclusive file conflict");
          if (!attached || (exclusive && !row.exclusive))
            changes.push({
              ...row,
              refs: attached ? row.refs : [...row.refs, ref],
              exclusive: exclusive || !!row.exclusive,
              due: null,
            });
        }

        for (const change of changes) await tx.save(change);
        return items;
      },
      session,
    );
  };

  const retain = (id: string, permanent: boolean, session?: S) =>
    store.transaction(
      tenant,
      async (tx) => {
        const row = await check(
          await tx.get(z.uuid().parse(id)),
          permanent ? "keep" : "remove",
        );

        if (row.permanent !== permanent)
          await tx.save({
            ...row,
            permanent,
            due: permanent || row.refs.length ? null : now() + day,
          });
      },
      session,
    );

  return {
    begin,
    finish,
    sync: (target: Field, ids: string[], session?: S) =>
      replace(target, ids, false, session),
    /** Replace one slot, or pass null to clear it. Exclusive claims end on detach. */
    async syncOne(
      target: Field,
      id: string | null,
      options: { exclusive?: boolean; session?: S } = {},
    ) {
      const items = await replace(
        target,
        id === null ? [] : [id],
        options.exclusive === true,
        options.session,
      );

      return items[0] ?? null;
    },
    keep: (id: string, session?: S) => retain(id, true, session),
    remove: (id: string, session?: S) => retain(id, false, session),
    async url(id: string) {
      const row = await store.transaction(tenant, async (tx) =>
        check(await tx.get(z.uuid().parse(id)), "read"),
      );

      return (
        await objects.download({
          ...view(row),
          key: row.key,
          version: row.version,
          expiresAt: now() + 60000,
          disposition: "attachment",
        })
      ).url;
    },
  };
}

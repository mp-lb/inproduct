import { owner } from "./field.js";
import { z } from "zod";
import type { FileStore, FileObjects, ManagedFile } from "./types.js";

const eligible = (row: ManagedFile, at: number) =>
  row.key === "files/" + row.id &&
  !row.permanent &&
  row.refs.length === 0 &&
  row.due !== null &&
  row.due <= at &&
  row.uploadUntil + 86400000 <= at &&
  ["ready", "pending", "deleting"].includes(row.state);

/** Server-only. No delete capability is exposed unless explicitly enabled. */
export function fileMaintenance<S>(
  store: FileStore<S>,
  tenant: string,
  objects: FileObjects,
  options: { allowDelete?: boolean; now?: () => number } = {},
) {
  const now = options.now ?? Date.now;

  const report = async (after = "", limit = 50, dueOnly = false) => {
    const rows = await store.page(
      tenant,
      after,
      z.int().min(1).max(100).parse(limit) + 1,
      dueOnly ? now() : undefined,
    );

    const page = rows.slice(0, limit);
    return {
      chargedBytes: await store.usage(tenant),
      next: rows.length > limit ? page.at(-1)?.id : null,
      files: page.map((row) => ({
        id: row.id,
        state: row.state,
        sizeBytes: row.sizeBytes,
        references: row.refs.length,
        permanent: row.permanent,
        due: row.due,
        attempts: row.attempts,
        eligible: eligible(row, now()),
      })),
    };
  };

  const reconcile = async (after = "", limit = 50) => {
    const rows = await store.page(
      tenant,
      after,
      z.int().min(1).max(100).parse(limit) + 1,
    );

    const findings = [];

    for (const row of rows.slice(0, limit)) {
      if (row.state !== "ready") continue;

      try {
        const info = await objects.inspect(row.key, row.version ?? undefined);
        if (
          info.checksum !== row.checksum ||
          info.sizeBytes !== row.sizeBytes ||
          info.version !== row.version ||
          info.contentType !== row.contentType
        )
          findings.push({ id: row.id, reason: "mismatch" });
      } catch {
        findings.push({ id: row.id, reason: "unconfirmed" });
      }
    }

    return { findings, next: rows.length > limit ? rows[limit - 1]?.id : null };
  };

  const loadPage = async (
    authorize: (tenant: string) => Promise<boolean>,
    after = "",
    limit = 50,
  ) => {
    if (!(await authorize(tenant))) throw Error("Access denied");

    const rows = await store.page(
      tenant,
      z.union([z.literal(""), z.uuid()]).parse(after),
      z.int().min(1).max(100).parse(limit) + 1,
    );

    if (rows.some((row) => row.tenant !== tenant))
      throw Error("Invalid tenant");
    return rows;
  };

  const browse = async (
    authorize: (tenant: string) => Promise<boolean>,
    after = "",
    limit = 50,
  ) => {
    const rows = await loadPage(authorize, after, limit);
    return {
      chargedBytes: await store.usage(tenant),
      next: rows.length > limit ? rows[limit - 1]!.id : null,
      files: rows
        .slice(0, limit)
        .map(
          ({
            id,
            name,
            contentType,
            state,
            sizeBytes,
            refs,
            permanent,
            due,
            attempts,
          }) => ({
            id,
            name,
            contentType,
            state,
            sizeBytes,
            references: refs.length,
            permanent,
            due,
            attempts,
          }),
        ),
    };
  };

  /** Owner IDs are sensitive. Only use with tenant-wide admin permissions. */
  const dashboard = async (
    authorize: (tenant: string) => Promise<boolean>,
    after = "",
    limit = 50,
  ) => {
    const rows = await loadPage(authorize, after, limit);
    if (!store.stats) throw Error("File analytics unavailable");
    const at = now();
    return {
      stats: await store.stats(tenant),
      chargedBytes: await store.usage(tenant),
      next: rows.length > limit ? rows[limit - 1]!.id : null,
      files: rows.slice(0, limit).map((row) => ({
        id: row.id,
        name: row.name,
        contentType: row.contentType,
        sizeBytes: row.sizeBytes,
        state: row.state,
        permanent: row.permanent,
        due: row.due,
        attempts: row.attempts,
        references: row.refs.length,
        owners: row.refs.map((ref) => owner.parse(JSON.parse(ref))),
        exclusive: !!row.exclusive,
        eligible: eligible(row, at),
        available: row.state === "ready" && (row.due === null || row.due > at),
      })),
    };
  };

  const preview = async (ids: string[]) => {
    if (!store.findFiles) throw Error("Preview unavailable");
    const selected = [...new Set(z.array(z.uuid()).max(100).parse(ids))];
    const rows = await store.findFiles(tenant, selected);
    return selected.map((id) => {
      const row = rows.find((r) => r.id === id && r.tenant === tenant);
      return {
        id,
        eligible: !!row && eligible(row, now()),
        sizeBytes: row?.sizeBytes ?? null,
      };
    });
  };

  const cleanup = async (ids: string[]) => {
    if (!options.allowDelete) throw Error("Deletion disabled");
    const results = [];

    for (const id of new Set(z.array(z.uuid()).max(100).parse(ids))) {
      const claim = await store.transaction(tenant, async (tx) => {
        const row = await tx.get(id);
        if (
          !row ||
          row.tenant !== tenant ||
          row.id !== id ||
          !eligible(row, now())
        )
          return null;

        const next = {
          ...row,
          state: "deleting" as const,
          attempts: row.attempts + 1,
          due: now() + Math.min(86400000, 60000 * 2 ** row.attempts),
        };

        await tx.save(next);
        return next;
      });

      if (!claim) {
        results.push({ id, status: "skipped" });
        continue;
      }

      try {
        await objects.erase(claim.key, claim.version);
      } catch {
        results.push({ id, status: "retry" });
        continue;
      }

      await store.transaction(tenant, async (tx) => {
        const row = await tx.get(id);
        if (row?.state !== "deleting") return;
        await tx.charge(-row.sizeBytes, 0);
        await tx.save({ ...row, state: "deleted", due: null });
      });

      results.push({ id, status: "deleted" });
    }

    return results;
  };

  return {
    browse,
    dashboard,
    preview: store.findFiles ? preview : undefined,
    report,
    reconcile,
    cleanup: options.allowDelete ? cleanup : undefined,
  };
}

/** Operator-only. Requires a dedicated prefix shared by exactly one file store. */
export async function objectInventory<S>(
  store: FileStore<S>,
  objects: FileObjects,
  cursor = "",
  limit = 50,
) {
  if (!store.objectStates || !objects.listObjects)
    throw Error("Object listing unavailable");

  const page = await objects.listObjects(
    z.string().max(4096).parse(cursor),
    z.int().min(1).max(100).parse(limit),
  );

  const rows = await store.objectStates(page.objects.map((item) => item.id));

  const findings = page.objects
    .filter(
      (item) =>
        !rows.some((row) => row.id === item.id && row.state !== "deleted"),
    )
    .map((item) => ({
      ...item,
      reason: rows.some((row) => row.id === item.id)
        ? "returned-after-delete"
        : "untracked",
    }));

  return { findings, ignored: page.ignored, next: page.next };
}

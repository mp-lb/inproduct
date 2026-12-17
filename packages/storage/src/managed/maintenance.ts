import { z } from "zod";
import type { FileStore, FileObjects, ManagedFile } from "./types.js";

const eligible = (row: ManagedFile, at: number) =>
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

  const cleanup = async (ids: string[]) => {
    if (!options.allowDelete) throw Error("Deletion disabled");
    const results = [];

    for (const id of new Set(z.array(z.uuid()).max(100).parse(ids))) {
      const claim = await store.transaction(tenant, async (tx) => {
        const row = await tx.get(id);
        if (!row || !eligible(row, now())) return null;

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
    report,
    reconcile,
    cleanup: options.allowDelete ? cleanup : undefined,
  };
}

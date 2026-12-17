import { z } from "zod";
import type { fileMaintenance } from "./maintenance.js";

/** Pass each definition to adminJob from @mp-lb/inproduct-data-jobs/admin. */
export function fileJobs(service: ReturnType<typeof fileMaintenance>) {
  const input = z.strictObject({
    after: z.string().max(36).default(""),
    limit: z.int().min(1).max(100).default(25),
  });

  type Page = z.infer<typeof input>;
  const report = ({ after, limit }: Page) => service.report(after, limit);
  const reconcile = ({ after, limit }: Page) => service.reconcile(after, limit);

  const inventory = {
    id: "file-inventory",
    title: "File inventory",
    description:
      "Show total charged bytes, references and retention for a page of files. Use next as the next after value.",
    input,
    analyze: report,
    run: report,
  };

  const check = {
    id: "file-reconcile",
    title: "Check stored files",
    description:
      "Compare ready files with object metadata. Unconfirmed objects require investigation. Makes no changes.",
    input,
    analyze: reconcile,
    run: reconcile,
  };

  const candidates = ({ after, limit }: Page) =>
    service.report(after, limit, true);

  const erase = service.cleanup;
  const selected = z.strictObject({ ids: z.array(z.uuid()).min(1).max(100) });

  const preview = service.preview;

  const review = preview
    ? ({ ids }: z.infer<typeof selected>) => preview(ids)
    : undefined;

  const cleanup = erase
    ? {
        id: "file-cleanup",
        title: "Delete expired files",
        description:
          "Paste reviewed IDs from expired files. Rechecks each claim and permanently deletes eligible objects.",
        input: selected,
        destructive: true,
        ...(review ? { analyze: review, dryRun: review } : {}),
        run: ({ ids }: z.infer<typeof selected>) => erase(ids),
      }
    : undefined;

  return {
    inventory,
    check,
    expired: {
      id: "file-expired",
      title: "Review expired files",
      description:
        "List outstanding upload and deletion candidates without changing files.",
      input,
      analyze: candidates,
      dryRun: candidates,
      run: candidates,
    },
    cleanup,
  };
}

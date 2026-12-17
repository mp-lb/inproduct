import { z } from "zod";
import { dataJobIdSchema } from "../dataJobSchemas.js";
import type { DataJob } from "../dataJobTypes.js";
import { template } from "./template.js";

type Action<T> = (input: T) => Promise<unknown>;
type Options<T> = {
  id: string;
  title: string;
  description: string;
  destructive?: boolean;
  analyze?: Action<T>;
  dryRun?: Action<T>;
  run: Action<T>;
  verify?: (input: T) => Promise<{ passed: boolean; summary: string }>;
};

/** Define a job with a JSON input schema. Use a strict empty object for jobs without parameters. */
export const adminJob = <S extends z.ZodType>(
  options: Options<z.output<S>> & { input: S },
) => {
  const {
    id,
    title,
    description,
    destructive = false,
    input,
    analyze,
    dryRun,
    run,
    verify,
  } = options;

  return {
    info: {
      id: dataJobIdSchema.parse(id),
      title,
      description,
      destructive,
      initial: template(input),
      analysis: !!analyze,
      dryRun: !!dryRun,
    },
    bind: (raw: unknown) => {
      const value = input.parse(raw);
      return {
        analyze: analyze && (() => analyze(value)),
        dryRun: dryRun && (() => dryRun(value)),
        run: () => run(value),
        verify: verify && (() => verify(value)),
      };
    },
  };
};

export const adaptDataJob = (job: DataJob) =>
  adminJob({
    id: job.id,
    title: job.title,
    description: [
      job.description,
      job.scope,
      job.retryPolicy === "safe_to_rerun"
        ? "Safe to rerun."
        : "Manual recovery required.",
    ].join(" · "),
    destructive: job.destructive,
    input: z.strictObject({}),
    analyze: job.inspect,
    run: () => job.run({ reportProgress: () => undefined }),
    verify: job.verify,
  });

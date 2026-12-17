import { z } from "zod";
import { dataJobIdSchema } from "../dataJobSchemas.js";
import type { DataJob } from "../dataJobTypes.js";
import { template } from "./template.js";

type Action<T> = (input: T) => Promise<unknown>;
export type BatchResult = { progress: number } & (
  | { done: false; checkpoint: z.infer<ReturnType<typeof z.json>> }
  | { done: true; outcome: unknown }
);
type Options<T> = {
  id: string;
  title: string;
  description: string;
  destructive?: boolean;
  analyze?: Action<T>;
  dryRun?: Action<T>;

  verify?: (input: T) => Promise<{ passed: boolean; summary: string }>;
} & (
  | {
      run: Action<T>;
      batch?: never;
      version?: never;
      initialCheckpoint?: never;
    }
  | {
      version: string;
      initialCheckpoint?: (
        input: T,
      ) => Promise<z.infer<ReturnType<typeof z.json>>>;
      batch: (
        input: T,
        checkpoint: z.infer<ReturnType<typeof z.json>>,
      ) => Promise<BatchResult>;
      run?: never;
    }
);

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
    batch,
    version,
    initialCheckpoint,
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
      batched: !!batch,
    },
    bind: (raw: unknown) => {
      const value = input.parse(raw);
      return {
        analyze: analyze && (() => analyze(value)),
        dryRun: dryRun && (() => dryRun(value)),
        run: run && (() => run(value)),
        version,
        initial: initialCheckpoint && (() => initialCheckpoint(value)),
        batch:
          batch &&
          ((checkpoint: z.infer<ReturnType<typeof z.json>>) =>
            batch(value, checkpoint)),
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

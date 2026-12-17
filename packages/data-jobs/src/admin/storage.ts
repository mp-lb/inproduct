import type { z } from "zod";
export type Ticket = {
  _id: string;
  actor: string;
  id: string;
  expires: Date;
  digest: string;
};
export type Entry = {
  _id: string;
  id: string;
  actor: string;
  mode: "dryRun" | "run";
  startedAt: string;
  finishedAt?: string;
  status: "running" | "failed" | "succeeded";
  revision: number;
  batches?: number;
  progress?: number;
  pending?: {
    json: string;
    checkpoint: z.infer<ReturnType<typeof z.json>>;
    leaseUntil: number;
    version: string;
  };
};
export interface JobStore {
  issue(ticket: Ticket): Promise<void>;
  consume(
    token: string,
    id: string,
    actor: string,
  ): Promise<string | undefined>;
  start(entry: Entry): Promise<void>;
  read(runId: string): Promise<Entry | undefined>;
  replace(entry: Entry, expected: number): Promise<boolean>;
  history(id: string): Promise<{ count: number; entries: Entry[] }>;
}

export const memoryJobStore = (): JobStore => {
  const runs = new Map<string, Entry>();
  const tickets = new Map<string, Ticket>();
  return {
    async issue(ticket) {
      tickets.set(ticket._id, ticket);
    },
    async consume(token, id, actor) {
      const ticket = tickets.get(token);
      if (!ticket || ticket.id !== id || ticket.actor !== actor) return;
      tickets.delete(token);
      if (ticket.expires.getTime() > Date.now()) return ticket.digest;
    },
    async start(entry) {
      if (
        [...runs.values()].some(
          (row) => row.id === entry.id && row.status === "running",
        )
      )
        throw new Error("Job already running");
      runs.set(entry._id, structuredClone(entry));
    },
    async read(runId) {
      return structuredClone(runs.get(runId));
    },
    async replace(entry, expected) {
      if (runs.get(entry._id)?.revision !== expected) return false;
      runs.set(entry._id, structuredClone(entry));
      return true;
    },
    async history(id) {
      const rows = [...runs.values()].filter((row) => row.id === id).reverse();
      return {
        count: rows.filter((row) => row.mode === "run").length,
        entries: structuredClone(rows.slice(0, 50)),
      };
    },
  };
};

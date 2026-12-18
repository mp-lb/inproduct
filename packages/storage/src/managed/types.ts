import type { ObjectDriver } from "../file-library/fileLibraryContracts.js";

export type Upload = {
  operationId: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  checksum: string;
};
export type Field = { type: string; id: string; field: string };
export type ManagedFile = Upload & {
  id: string;
  tenant: string;
  actor: string;
  purpose: string;
  key: string;
  version: string | null;
  state: "pending" | "ready" | "deleting" | "deleted";
  refs: string[];
  /** A sole owner may bar other fields from sharing this file. */
  exclusive?: boolean;
  permanent: boolean;
  uploadUntil: number;
  due: number | null;
  attempts: number;
};
export type Transaction = {
  get(id: string): Promise<ManagedFile | null>;
  byOperation(actor: string, operationId: string): Promise<ManagedFile | null>;
  references(ref: string): Promise<ManagedFile[]>;
  save(row: ManagedFile): Promise<void>;
  charge(delta: number, limit: number): Promise<void>;
};
export type FileStats = {
  ready: number;
  pending: number;
  deleting: number;
  linked: number;
  references: number;
  kept: number;
  unretained: number;
};
export type FileStore<Session> = {
  transaction<T>(
    tenant: string,
    fn: (tx: Transaction) => Promise<T>,
    session?: Session,
  ): Promise<T>;
  page(
    tenant: string,
    after: string,
    limit: number,
    dueBefore?: number,
  ): Promise<ManagedFile[]>;
  /** Storage operator only. Looks across every tenant sharing a dedicated prefix. */
  objectStates?(
    ids: string[],
  ): Promise<{ id: string; state: ManagedFile["state"] }[]>;
  findFiles?(tenant: string, ids: string[]): Promise<ManagedFile[]>;
  stats?(tenant: string): Promise<FileStats>;
  usage(tenant: string): Promise<number>;
};
export type FileObjects = ObjectDriver & {
  listObjects?(
    cursor: string,
    limit: number,
  ): Promise<{
    objects: { id: string; sizeBytes: number }[];
    next: string | null;
    ignored: number;
  }>;
  /** Delete exactly this version. Missing objects count as success. */
  erase(key: string, version: string | null): Promise<void>;
};
export type Policy = (request: {
  action: "upload" | "read" | "attach" | "detach" | "keep" | "remove";
  actor: string;
  tenant: string;
  purpose: string;
  file?: Readonly<ManagedFile>;
  field?: Field;
  upload?: Upload;
}) => Promise<boolean>;

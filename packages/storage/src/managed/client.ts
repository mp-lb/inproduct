import type { Upload } from "./types.js";
type Transport = {
  begin(
    input: Upload,
  ): Promise<{ id: string; url: string; headers: Record<string, string> }>;
  finish(id: string): Promise<{
    id: string;
    name: string;
    sizeBytes: number;
    contentType: string;
  }>;
};

/** Works with browser Files and server-created Files. Persist only the returned id. */
export function uploadFile(api: Transport, file: File, signal?: AbortSignal) {
  return uploadBytes(api, file, file.name, signal);
}

export async function uploadBytes(
  api: Transport,
  file: Blob,
  name: string,
  signal?: AbortSignal,
) {
  return createUploadTask(api, file, name).run(signal);
}

/** Keep this task for retries. A lost PUT or finish response must not reserve new quota. */
export function createUploadTask(api: Transport, file: Blob, name: string) {
  const operationId = crypto.randomUUID();
  let ticket: Awaited<ReturnType<Transport["begin"]>> | undefined;
  let uploaded = false;
  let active: ReturnType<Transport["finish"]> | undefined;

  async function attempt(signal?: AbortSignal) {
    signal?.throwIfAborted();

    if (!ticket) {
      if (!file.size || file.size > 50 * 1024 * 1024)
        throw Error("Choose a nonempty file up to 50 MiB");

      const digest = await crypto.subtle.digest(
        "SHA-256",
        await file.arrayBuffer(),
      );

      const checksum = Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");

      signal?.throwIfAborted();

      ticket = await api.begin({
        operationId,
        name,
        sizeBytes: file.size,
        contentType: file.type || "application/octet-stream",
        checksum,
      });
    }

    signal?.throwIfAborted();

    if (!uploaded) {
      const response = await fetch(ticket.url, {
        method: "PUT",
        headers: ticket.headers,
        body: file,
        signal,
        credentials: "omit",
        redirect: "error",
      });

      // A conditional PUT may already have succeeded before the client lost its response.
      // Only server-side verification can turn a precondition failure into success.
      if (!response.ok && response.status !== 412)
        throw Error("File upload failed");
      uploaded = true;
    }

    signal?.throwIfAborted();
    return api.finish(ticket.id);
  }

  return {
    operationId,
    run(signal?: AbortSignal) {
      active ??= attempt(signal).catch((error) => {
        active = undefined;
        throw error;
      });

      return active;
    },
  };
}

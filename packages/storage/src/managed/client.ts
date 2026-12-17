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

  const ticket = await api.begin({
    operationId: crypto.randomUUID(),
    name,
    sizeBytes: file.size,
    contentType: file.type || "application/octet-stream",
    checksum,
  });

  const response = await fetch(ticket.url, {
    method: "PUT",
    headers: ticket.headers,
    body: file,
    signal,
    credentials: "omit",
    redirect: "error",
  });

  if (!response.ok) throw Error("File upload failed");
  return api.finish(ticket.id);
}

import { it, expect, vi } from "vitest";
import { uploadFile } from "./client";
it("sends a private signed PUT and finalizes only after success", async () => {
  const put = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response());

  const api = {
    begin: vi.fn(async () => ({
      id: "ticket",
      url: "https://example.invalid",
      headers: { "If-None-Match": "*" },
    })),
    finish: vi.fn(async (id: string) => ({
      id,
      sizeBytes: 3,
      name: "a.txt",
      contentType: "text/plain",
    })),
  };

  const file = new File(["abc"], "a.txt", { type: "text/plain" });
  vi.stubGlobal("fetch", put);

  try {
    await expect(uploadFile(api, file)).rejects.toThrow();
    expect(api.finish).not.toHaveBeenCalled();
    await expect(uploadFile(api, file)).resolves.toMatchObject({
      id: "ticket",
    });

    expect(api.begin).toHaveBeenCalledWith(
      expect.objectContaining({
        checksum:
          "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      }),
    );

    expect(put).toHaveBeenCalledWith(
      "https://example.invalid",
      expect.objectContaining({
        credentials: "omit",
        method: "PUT",
        body: file,
      }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

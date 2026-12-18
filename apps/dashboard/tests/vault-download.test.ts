import { it, expect, vi } from "vitest";
import { GET } from "../app/vault/download/route";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc-server", () => ({ serverTRPC: { vault: { download: { query } } } }));

it("sends the admin ZIP as an uncached attachment", async () => {
  const zip = Buffer.alloc(22);
  zip.writeUInt32LE(0x06054b50);
  query.mockResolvedValueOnce(zip.toString("base64"));
  const response = await GET();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/zip");
  expect(response.headers.get("content-disposition")).toBe(
    'attachment; filename="librarian-vault.zip"',
  );
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(zip);
});
it("does not disclose vault details on failure", async () => {
  query.mockRejectedValueOnce(new Error("private filename"));
  const response = await GET();
  expect(response.status).toBe(502);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.text()).not.toContain("private filename");
});

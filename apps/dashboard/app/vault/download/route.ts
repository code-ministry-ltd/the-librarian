import { createServerTRPC } from "@/lib/trpc-server";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    // A batch carries one identity. Never share this client between requests.
    const zip = await createServerTRPC().vault.download.query();
    return new Response(Buffer.from(zip, "base64"), {
      headers: {
        "content-type": "application/zip",
        "content-disposition": 'attachment; filename="librarian-vault.zip"',
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return new Response("Could not download the vault. Check your admin access and try again.", {
      status: 502,
      headers: { "cache-control": "no-store" },
    });
  }
}

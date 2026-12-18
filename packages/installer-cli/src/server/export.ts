import fs from "node:fs";
import path from "node:path";
import { run } from "./docker.js";
import { CONTAINER_NAME } from "./up.js";

export async function downloadVault(directory = process.cwd()): Promise<string> {
  const file = path.join(directory, "librarian-vault.zip");
  const result = await run("docker", [
    "exec",
    CONTAINER_NAME,
    "the-librarian",
    "export",
    "--vault",
  ]);
  // An older container silently ignores --vault and emits NDJSON. Never save or echo that output.
  const encoded = result.stdout.trim();
  const zip = Buffer.from(encoded, "base64");
  if (
    result.code !== 0 ||
    !encoded.startsWith("UEs") ||
    zip.length < 22 ||
    zip.readUInt32LE(zip.length - 22) !== 0x06054b50 ||
    zip.toString("base64") !== encoded
  )
    throw new Error(
      "Could not export the vault. Run this on the Docker host with the Librarian server running version 1.54.10 or later.",
    );
  try {
    fs.writeFileSync(file, zip, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        "Move the existing librarian-vault.zip or run the command in another directory.",
      );
    throw error;
  }
  return file;
}

import { vi } from "vitest";
import { togglePrivacy } from "../src/import/capture-helpers.mjs";

export function boundaries(
  env: NodeJS.ProcessEnv,
  harness: string,
  id: string,
  ...times: number[]
) {
  const now = vi.spyOn(Date, "now");
  try {
    for (const time of times) {
      now.mockReturnValue(time);
      togglePrivacy(env, harness, id);
    }
  } finally {
    now.mockRestore();
  }
}

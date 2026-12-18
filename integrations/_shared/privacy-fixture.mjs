import { vi } from "vitest";
import { togglePrivacy } from "./capture-helpers.mjs";
export function boundaries(env, harness, id, ...times) {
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

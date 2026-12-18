import { privateModeRefusal, privacyConfirmation, type ServerPolicy } from "./capture-helpers.mjs";
import type { PrivateModeRegistry } from "./private-mode.js";
import type { CordisCommandRuntime } from "./types.js";

export function registerCommands(
  commands: CordisCommandRuntime,
  privateMode: PrivateModeRegistry,
  getPolicy: () => ServerPolicy | Promise<ServerPolicy> = () => ({ allowPrivateMode: true }),
): () => void {
  return commands.register({
    name: "librarian-private",
    description: "Toggle Librarian privacy for this session",
    recordInput: false,
    handler: async ({ agent, rawInput }) => {
      try {
        if (rawInput?.trim()) return { kind: "error", text: "Usage: /librarian-private" };
        const policy = await getPolicy();
        if (!policy.allowPrivateMode) return { kind: "error", text: privateModeRefusal(policy) };
        return { kind: "success", text: privacyConfirmation(privateMode.toggle(agent.session.id)) };
      } catch {
        return { kind: "error", text: "The Librarian could not change privacy for this session." };
      }
    },
  });
}

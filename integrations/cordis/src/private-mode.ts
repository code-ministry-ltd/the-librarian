import { privacyHistory, togglePrivacy } from "./capture-helpers.mjs";

export class PrivateModeRegistry {
  constructor(
    private readonly harness: string = "cordis",
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}
  isPrivate(sessionId: string): boolean {
    return privacyHistory(this.env, this.harness, sessionId).length % 2 === 1;
  }
  toggle(sessionId: string): boolean {
    return togglePrivacy(this.env, this.harness, sessionId);
  }
}

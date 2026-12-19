// The dashboard's own version, kept in step with every package by release-please.
export const WEB_VERSION = "2.0.0-beta.3"; // x-release-please-version

/** Pre-release builds (`2.0.0-beta.N`) are labelled as a beta in the header. */
export const IS_PRERELEASE = WEB_VERSION.includes("-");

/** The install command to show users: betas live on npm `next`, while npm `latest` is 1.x. */
export const CLI_COMMAND = `npx @the-librarian/cli@${IS_PRERELEASE ? "next" : "stable"}`;
export const CLI_INSTALL_COMMAND = `${CLI_COMMAND} install`;

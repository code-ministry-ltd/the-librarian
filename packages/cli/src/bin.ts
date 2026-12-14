#!/usr/bin/env node
// Node 22-safe bin entrypoint: never imports `node:sqlite` at top-level so
// `--help`, `--version`, `--remote`, `--cloud`, and helpful Node 24 upgrade
// messages work cleanly on Node 22+.

import { runCli } from "./cli.js";

const code = await runCli(process.argv.slice(2));
process.exitCode = code;

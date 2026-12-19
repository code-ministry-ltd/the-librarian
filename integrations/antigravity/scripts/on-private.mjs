import { readFileSync } from "node:fs";
import { runPrivate } from "./lib/private.mjs";

try {
  const hook = JSON.parse(readFileSync(0, "utf8"));
  console.log(JSON.stringify(runPrivate(hook, process.env)));
} catch {
  console.log("{}");
}

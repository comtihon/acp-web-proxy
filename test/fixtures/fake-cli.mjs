#!/usr/bin/env node
// Stands in for `claude` and `codex`: answers from the JSON in $FAKE_CLI_FILE
// and appends its arguments to $FAKE_CLI_FILE.calls.
import { appendFileSync, readFileSync } from "node:fs";

const file = process.env.FAKE_CLI_FILE;
const args = process.argv.slice(2).join(" ");
appendFileSync(`${file}.calls`, `${args}\n`);
const says = JSON.parse(readFileSync(file, "utf8"));
if (args === "--version") {
  console.log(says.version);
} else {
  if (says.hang) {
    await new Promise((r) => setTimeout(r, says.hang));
    appendFileSync(`${file}.calls`, "finished\n");
  }
  if (says.stdout !== undefined) console.log(says.stdout);
  if (says.stderr !== undefined) console.error(says.stderr);
  process.exit(says.code);
}

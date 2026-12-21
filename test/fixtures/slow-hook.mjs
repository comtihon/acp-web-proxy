/**
 * Prepare hook fixture: writes a signal file then sleeps, so tests can
 * detect when the hook is running and trigger a concurrent shutdown.
 *
 * Usage: [process.execPath, "slow-hook.mjs", "<signal-file-path>"]
 */
import { writeFileSync } from "node:fs";

const signalFile = process.argv[2];
if (signalFile) writeFileSync(signalFile, "started");

// Sleep long enough for the test to trigger a shutdown while this is running.
await new Promise((r) => setTimeout(r, 2000));

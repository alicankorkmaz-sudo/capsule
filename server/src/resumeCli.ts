#!/usr/bin/env node

import { runProfileCli } from "./profileCli";

// `cxr` is `cx` that picks up where the last session in this project left off.
if (require.main === module) {
  runProfileCli(process.argv.slice(2), { name: "cxr", resumeLast: true })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`cxr: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}

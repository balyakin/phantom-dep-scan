#!/usr/bin/env node

import { runCli } from "./cli";
import { scanProject } from "./scanner/phantom";

export { runCli, scanProject };

if (require.main === module) {
  runCli()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error: Error) => {
      process.stderr.write("phantom-dep-scan failed: " + error.message + "\n");
      process.exitCode = 1;
    });
}

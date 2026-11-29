/** Fails if a test file of this kit leaves its temp root behind. */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpGuard } from "../../lib/test-tmp.mjs";

tmpGuard({ kit: "claude-code", testDir: path.dirname(fileURLToPath(import.meta.url)), self: path.basename(fileURLToPath(import.meta.url)) });

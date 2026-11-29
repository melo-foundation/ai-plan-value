/** This kit's self-cleaning test temp root (kits/lib/test-tmp.mjs); import it first in every test file. */

import { useTmp } from "../../lib/test-tmp.mjs";

export { ownChild } from "../../lib/test-tmp.mjs";
export const { root, tmpdir } = useTmp("claude-code");

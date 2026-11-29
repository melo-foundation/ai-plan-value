/**
 * Lines of a file, read in 4 MiB chunks: transcripts can pass Node's 512 MiB string limit.
 * `want(line)` (optional) skips lines before they become strings worth parsing; it gets the raw
 * line text. Zero dependencies.
 */

import fs from "node:fs";

const CHUNK = 4 * 1024 * 1024;

/** Calls fn(line) for every non-empty line of `file`. */
export function forEachLine(file, fn) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let parts = []; // Buffers of the line in progress
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, null);
      if (n <= 0) break;
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(10, start);
        if (nl < 0 || nl >= n) break;
        const piece = buf.subarray(start, nl);
        const line = parts.length ? Buffer.concat([...parts, piece]).toString("utf8") : piece.toString("utf8");
        parts = [];
        if (line.trim()) fn(line);
        start = nl + 1;
      }
      if (start < n) parts.push(Buffer.from(buf.subarray(start, n)));
    }
    if (parts.length) {
      const line = Buffer.concat(parts).toString("utf8");
      if (line.trim()) fn(line);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Parsed JSON of every line that `want` accepts (all lines when omitted); bad lines counted. */
export function forEachJson(file, fn, want = null) {
  let bad = 0;
  forEachLine(file, (line) => {
    if (want && !want(line)) return;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      bad++;
      return;
    }
    fn(o);
  });
  return bad;
}

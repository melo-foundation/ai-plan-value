#!/usr/bin/env node
/**
 * Stand-in for Antigravity's local language server in the tests: plain HTTP on 127.0.0.1.
 *
 *   node fake-language_server.mjs --extension_server_port <port> --csrf_token <token>
 *
 * POST /exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary → response.groups[]
 * with gemini-5h / gemini-weekly buckets from $FAKE_METER; GetUserStatus → userStatus.userTier.
 * A request without the CSRF token gets 403. Prints "ready <port>" once listening; the test that
 * starts it stops it by its own PID.
 *
 * env: FAKE_METER, FAKE_TIER (default "Google AI Ultra 5x"), FAKE_LEAK (an email in GetUserStatus).
 */

import fs from "node:fs";
import http from "node:http";

const argv = process.argv.slice(2);
const opt = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : null;
};
const port = Number(opt("extension_server_port"));
const csrf = opt("csrf_token");
const SVC = "/exa.language_server_pb.LanguageServerService/";

const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    if (req.method !== "POST" || !req.url.startsWith(SVC)) return res.writeHead(404).end();
    if (csrf && req.headers["x-codeium-csrf-token"] !== csrf) return res.writeHead(403).end();
    const method = req.url.slice(SVC.length);
    const used = JSON.parse(fs.readFileSync(process.env.FAKE_METER, "utf8")).used;
    const week = new Date(Date.now() + 4 * 86400000).toISOString();
    let out;
    if (method === "RetrieveUserQuotaSummary") {
      out = { response: { groups: [{ displayName: "Gemini Models", buckets: [{ bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", remainingFraction: 0.97, resetTime: new Date(Date.now() + 3600000).toISOString() }, { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", remainingFraction: Math.max(0, 1 - used / 100), resetTime: week }] }] } };
    } else if (method === "GetUserStatus") {
      out = { userStatus: { ...(process.env.FAKE_LEAK ? { email: process.env.FAKE_LEAK } : {}), userTier: { id: "g1-ultra-tier", name: process.env.FAKE_TIER || "Google AI Ultra 5x" }, planStatus: { planInfo: { planName: "Ultra" } } } };
    } else return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
});
srv.listen(port, "127.0.0.1", () => console.log(`ready ${srv.address().port}`));
process.on("SIGTERM", () => srv.close(() => process.exit(0)));

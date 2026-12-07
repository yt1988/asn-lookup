// A source that fails over to its mirror, one whose transfer is cut off and resumed with a Range request, and the pool
// that keeps the big registry files from all downloading at once (2026-12-06: all attempts at the ripencc delegated
// file were cut off 98 s in, and neither a mirror nor a resume was tried).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { download, pool } from "../scripts/data.mjs";

// serves `body`, Range requests included; `cut` is how many bytes each body may give before the connection is dropped
// (undefined: never cut), so a server that keeps cutting loses the transfer unless the client advances with Range;
// `length: false` sends it chunked, stating no length at all
const serve = (body, { cut, length = true } = {}) => new Promise(ok => {
  body = Buffer.from(body);
  const s = createServer((req, res) => {
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || "");
    const from = m ? +m[1] : 0;
    const part = body.subarray(from);
    const dropAt = cut ?? Infinity;
    res.writeHead(m ? 206 : 200, {
      "content-type": "text/plain", "accept-ranges": "bytes",
      ...(length ? { "content-length": part.length } : {}),
      ...(m && length ? { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` } : {}),
    });
    const chunk = part.subarray(0, dropAt);
    res.write(chunk);
    // cut after the client has had time to read the part: a reset at the same moment can fail the whole fetch instead
    if (dropAt < part.length) setTimeout(() => res.destroy(), 30); else res.end();
  });
  s.listen(0, "127.0.0.1", () => ok({ s, url: `http://127.0.0.1:${s.address().port}/delegated-ripencc-extended-latest` }));
});

const sha = b => createHash("sha256").update(b).digest("hex");

test("download fails over to the next address when the first one cannot be read", async () => {
  const { s, url } = await serve("the registry file");
  try {
    // nothing listens on port 9: that address cannot be read at all
    const b = await download(["http://127.0.0.1:9/delegated-ripencc-extended-latest", url], { backoff: 5, timeout: 2000 });
    assert.equal(b.toString(), "the registry file");
  } finally { s.close(); }
});

test("a transfer cut off in the middle is continued with Range, and the bytes are the whole file", async () => {
  const body = Buffer.from(Array.from({ length: 40000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(""));
  const { s, url } = await serve(body, { cut: 15000 });   // each body stops at 15,000 bytes
  try {
    const b = await download([url], { backoff: 5, timeout: 5000 });
    assert.equal(b.length, body.length);
    assert.equal(sha(b), sha(body), "the resumed file is the file, byte for byte");
  } finally { s.close(); }
});

test("download tries every address before it fails, and the error keeps the last reason", async () => {
  await assert.rejects(download(["http://127.0.0.1:9/a", "http://127.0.0.1:9/b"], { backoff: 5, timeout: 2000 }),
    (e) => /\/b: /.test(e.message), "the last address and its reason");
  // a server that keeps cutting the same transfer is given up on after its resumes, not retried forever
  const { s, url } = await serve(Buffer.alloc(50000, 120), { cut: 1000 });
  try {
    await assert.rejects(download([url], { backoff: 5, timeout: 5000, resumes: 2 }), /stopped at \d+ of 50000 bytes/);
  } finally { s.close(); }
});

test("a chunked response cut in the middle is an error, not a short file passed off as the whole", async () => {
  // no content-length: the server never states the end, so the client cannot tell a cut from the last byte
  const { s, url } = await serve(Buffer.alloc(40000, 120), { cut: 15000, length: false });
  try {
    await assert.rejects(download([url], { backoff: 5, timeout: 5000 }), /cut at \d+ bytes and the server did not state a length/);
  } finally { s.close(); }
});

test("pool keeps at most n calls running at once and returns in order", async () => {
  let running = 0, peak = 0;
  const out = await pool([1, 2, 3, 4, 5, 6], 3, async (n) => {
    running++; peak = Math.max(peak, running);
    await new Promise(ok => setTimeout(ok, 5));
    running--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.ok(peak <= 3, `peak was ${peak}`);
  assert.equal(peak, 3, "it keeps the pool full, not just under the limit");
});

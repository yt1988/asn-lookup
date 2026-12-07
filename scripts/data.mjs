#!/usr/bin/env node
// Builds the lookup data in public/data/ (not committed: run before deploying) from these public sources:
//   iptoasn.com ip2asn-combined.tsv.gz   which AS announces each address range (PDDL 1.0, refreshed hourly)
//   RIPE NCC RIS riswhoisdump            the prefixes each AS announces, as RIPE's route collectors see them
//   RIPE NCC asn.txt                      every allocated AS number's name and country
//   the five RIRs' delegated-extended     which registry allocated each AS number, when, and to which holder
// and writes
//   data/as/<n>.json        AS numbers n*100 … n*100+99: name, country, registry, date, sibling ASNs, prefixes (the first
//                           SHOWN of each family)
//   data/px/<asn>.json      every prefix of an AS that has more than SHOWN in a family
//   data/names/<n>.json     AS numbers n*1000 … n*1000+999: [name, country]
//   data/ip4/<a>.bin        IPv4 ranges starting with octet a: Uint32 triples (first, last, asn), sorted
//   data/ip6/<h>.bin        IPv6 ranges starting with hextet h: Uint32 × 5 (first 64 bits as hi, lo; last as hi, lo; asn)
//   data/find/<2>.json      a word of a name or holder → the ASNs carrying it, sharded by the word's first two letters
//   data/cc/<CC>.json       a country's networks, biggest first; data/cc/index.json has the counts
//   data/rir/<rir>.json     a registry's networks likewise; data/rir/index.json
//   data/al4/<a>.bin        which registry allocated IPv4 addresses starting with octet a, and when: Uint32 × 4
//                           (first, last, registry, day as yyyymmdd)
//   data/al6/<h>.bin        the same for IPv6 by its first 64 bits: Uint32 × 6 (first hi, lo; last hi, lo; registry, day)
//   data/top.json           the leaderboards (/top): addresses, prefixes, oldest, newest, co-announced
//   data/moas.json          the IPv4 prefixes more than one origin announces (/moas)
//   data/meta.json          counts and when the data was made
//   sitemap.xml, sitemaps/  every AS that announces something (with its ten language alternates), plus the hub pages
//                           (today, top, moas, country, rir) — an AS with no prefix still has a page, just not listed
// Downloads are kept in .cache/ for a day, so reruns are quick.
// Usage: node scripts/data.mjs
import { mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { LANGS } from "../src/langs.mjs";
import { KNOWN } from "../src/popular.mjs";
import { v6big, v4num, v4str, parseCidr } from "../src/ip.mjs";

const SITE = (process.env.SITE_URL || "https://asn.1ms.dog").replace(/\/+$/, "");
const root = new URL("../", import.meta.url), pub = new URL("public/", root), cache = new URL(".cache/", root);
const UA = "asn-lookup data build (+https://github.com/yt1988/asn-lookup)";
export const BUCKET = 100;
export const SHOWN = 100;
const SIBLINGS = 24;      // sibling ASNs kept per AS (same holder at the registry)
const SEEN = 10;          // a prefix counts when at least this many RIS peers see it (as RIPEstat does)
const RIRS = ["APNIC", "RIPE", "ARIN", "LACNIC", "AFRINIC"];
// words that name no network: left out of the search index (the token index would only return noise)
const STOP = new Set(("the of and for inc ltd llc corp co company gmbh bv sa srl pty plc limited holdings group services service as").split(" "));

// Each source has one address or more: a mirror is worth more than another knock on the same door when a transfer is
// cut off (2026-12-06: all three attempts at the ripencc delegated file were cut off at ftp.ripe.net; RIPE mirrors the
// other four registries' files byte for byte, so theirs is their fallback). ripencc's own file has no other home, so a
// cut transfer there is continued with a Range request instead (see download()).
const RIPE_STATS = r => `https://ftp.ripe.net/pub/stats/${r}/delegated-${r}-extended-latest`;
const SOURCES = {
  ip2asn: ["https://iptoasn.com/data/ip2asn-combined.tsv.gz"],
  asnames: ["https://ftp.ripe.net/ripe/asnames/asn.txt"],
  ris4: ["https://www.ris.ripe.net/dumps/riswhoisdump.IPv4.gz"],
  ris6: ["https://www.ris.ripe.net/dumps/riswhoisdump.IPv6.gz"],
  apnic: ["https://ftp.apnic.net/stats/apnic/delegated-apnic-extended-latest", RIPE_STATS("apnic")],
  ripencc: [RIPE_STATS("ripencc")],
  arin: ["https://ftp.arin.net/pub/stats/arin/delegated-arin-extended-latest", RIPE_STATS("arin")],
  lacnic: ["https://ftp.lacnic.net/pub/stats/lacnic/delegated-lacnic-extended-latest", RIPE_STATS("lacnic")],
  afrinic: ["https://ftp.afrinic.net/pub/stats/afrinic/delegated-afrinic-extended-latest", RIPE_STATS("afrinic")],
};
// the five delegated files are 1–18 MB each: a few at a time, so nine connections do not compete for the same bandwidth
const RIR_IDS = ["apnic", "ripencc", "arin", "lacnic", "afrinic"];

// One request, read as it arrives: a transfer cut off in the middle leaves the bytes it already gave, which is exactly
// what a Range request can ask for the rest of. `append` says the body belongs after `from`; `total` is the file's size
// once the server has stated it; `err` is set when the stream was cut.
async function pull(url, { ua, timeout, from }) {
  const headers = { "User-Agent": ua };
  if (from) headers.Range = `bytes=${from}-`;
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const cr = /^bytes (\d+)-\d+\/(\d+)$/.exec(r.headers.get("content-range") || "");
  if (cr && +cr[1] !== from) throw new Error(`the range answers from ${cr[1]}, not ${from}`);
  const total = cr ? +cr[2] : from ? null : Number(r.headers.get("content-length")) || null;
  const append = !!(from && cr);      // a 200 to a Range request sent the whole file again: start over rather than double it
  const chunks = [];
  let err = null;
  try { if (r.body) for await (const c of r.body) chunks.push(Buffer.from(c)); } catch (e) { err = e; }
  return { body: Buffer.concat(chunks), total, append, err };
}

// Each address in turn, four attempts in all, a failure waiting 3, 6 and 12 seconds: a busy server gets time before we
// knock again, one that is down does not use up every attempt, and the error keeps the last reason. A transfer cut off
// mid-body is continued from where it stopped (Range), 3 times, before that attempt is given up (2026-12-06: RIPE
// dropped the 18 MB ripencc file 98 s in, on every attempt; RIPE's ftp serves ranges and a resumed file hashes the same).
export async function download(urls, { tries = 4, backoff = 3000, timeout = 180e3, ua = UA, resumes = 3 } = {}) {
  let last = "no address to try";
  for (let i = 0; i < tries; i++) {
    const url = urls[i % urls.length];
    let got = Buffer.alloc(0);        // what this address has given so far
    try {
      for (let k = 0; ; k++) {
        const p = await pull(url, { ua, timeout, from: got.length });
        got = p.append ? Buffer.concat([got, p.body]) : p.body;
        // a cut stream is only the whole file when it was cut exactly at the stated end; a chunked response states no
        // end, so a cut there would hand back a short file as if it were complete — fail instead (2026-12-07)
        if (p.err && !p.total) throw new Error(`stream cut at ${got.length} bytes and the server did not state a length`);
        const size = p.total ?? got.length;
        if (got.length === size) return got;
        const why = p.err ? p.err.message : "the server stopped early";
        if (!got.length || k >= resumes) throw new Error(`stopped at ${got.length} of ${size} bytes (${why})`);
        await new Promise(ok => setTimeout(ok, Math.min(backoff * 2 ** k, 12000)));
      }
    } catch (e) {
      last = `${url}: ${e.message}`;
      if (i + 1 < tries) await new Promise(ok => setTimeout(ok, backoff * 2 ** i));
    }
  }
  throw new Error(last);
}

// at most n calls of fn running at once; results keep the order of items
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

async function get(id) {
  const f = new URL(id, cache);
  try { if (Date.now() - (await stat(f)).mtimeMs < 86400e3) return await readFile(f); } catch (e) {}
  const b = await download(SOURCES[id]);
  await mkdir(cache, { recursive: true }); await writeFile(f, b);
  return b;
}

// "4134 CHINANET-BACKBONE No.31,Jin-rong Street, CN" → { h: "CHINANET-BACKBONE", n: "No.31,Jin-rong Street", cc: "CN" }
export function parseName(s) {
  let m = s.match(/^(.*?),\s*([A-Z]{2}|EU|AP|ZZ)\s*$/), cc = null;
  if (m) { s = m[1]; cc = /^[A-Z]{2}$/.test(m[2]) && m[2] !== "ZZ" ? m[2] : null; }
  s = s.trim();
  m = s.match(/^(\S+)\s+(?:-\s+)?(.*)$/);
  const h = m ? m[1] : s, n = m ? m[2].trim() : "";
  return { h, n: n === h ? "" : n, cc };
}

export async function build() {
  const t0 = Date.now();
  // the four small files go at once; the five registry files, the big ones, three at a time (2026-12-06)
  const [tsvGz, names, ris4, ris6] = await Promise.all(["ip2asn", "asnames", "ris4", "ris6"].map(get));
  const dele = await pool(RIR_IDS, 3, get);
  console.log(`downloaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const AS = new Map();       // asn → record
  const rec = a => { let r = AS.get(a); if (!r) AS.set(a, r = { p4: [], p6: [], c4: 0, c6: 0 }); return r; };

  for (const line of names.toString("utf8").split("\n")) {
    const m = line.match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const { h, n, cc } = parseName(m[2]);
    Object.assign(rec(+m[1]), { h, n, cc });
  }

  // registries: who allocated each AS number and when; the opaque id ties a holder's numbers together. The same files
  // say which registry allocated each block of addresses, and when (data/al4, data/al6: the address page's fallback
  // when RDAP can't be reached).
  const holders = new Map();
  const al4 = Array.from({ length: 256 }, () => []), al6 = new Map();
  const dayOf = s => { const m = /^(\d{4})(\d{2})(\d{2})$/.exec(s || ""); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 864e5 : 0; };
  for (const buf of dele) for (const line of buf.toString("utf8").split("\n")) {
    const f = line.split("|");
    const ri = RIRS.indexOf(f[0] === "ripencc" ? "RIPE" : f[0].toUpperCase());
    if (ri < 0) continue;
    const ok = /^(allocated|assigned)$/.test(f[6]), when = dayOf(f[5]);
    if (f[2] === "ipv4" && ok && f[3]) {
      const a = v4num(f[3]), n = +f[4];
      if (a !== null && n > 0) al4[a >>> 24].push([a, Math.min(a + n - 1, 2 ** 32 - 1), ri, when]);
    } else if (f[2] === "ipv6" && ok && parseCidr(f[3] + "/" + f[4])) {
      const c = parseCidr(f[3] + "/" + f[4]);
      if (c.len < 16 || c.len > 64) continue;      // registry blocks are /16 … /64; a longer one is a local assignment
      const a = v6big(c.ip), e = a | ((1n << BigInt(128 - c.len)) - 1n), w = (n, i) => Number((n >> BigInt(i * 32)) & 0xffffffffn);
      const h = Number(a >> 112n);
      let arr = al6.get(h); if (!arr) al6.set(h, arr = []);
      // the two halves of the first and last address as four 32-bit words, so a lookup compares without BigInt
      arr.push([w(a, 3), w(a, 2), w(e, 3), w(e, 2), ri, when]);
    }
    if (f[2] !== "asn" || !/^\d+$/.test(f[3]) || !ok) continue;
    const rir = RIRS[ri], start = +f[3], count = +f[4];
    const d = /^\d{8}$/.test(f[5]) ? `${f[5].slice(0, 4)}-${f[5].slice(4, 6)}-${f[5].slice(6, 8)}` : null;
    const key = f[7] ? rir + "|" + f[7] : null;
    for (let a = start; a < start + count && a - start < 100000; a++) {
      const r = rec(a);
      r.r = rir; if (d) r.d = d; if (!r.cc && /^[A-Z]{2}$/.test(f[1]) && f[1] !== "ZZ") r.cc = f[1];
      if (key) { let s = holders.get(key); if (!s) holders.set(key, s = []); s.push(a); r.k = key; }
    }
  }

  // routed ranges: per AS prefixes, and the address shards
  const v4 = Array.from({ length: 256 }, () => []), v6 = new Map();
  let rows = 0;
  for (const line of gunzipSync(tsvGz).toString("utf8").split("\n")) {
    const f = line.split("\t");
    if (f.length < 3) continue;
    const asn = +f[2];
    if (!asn) continue;          // 0: not routed
    rows++;
    const r = rec(asn);
    if (!r.h && f[4] && f[4] !== "Not routed") Object.assign(r, parseName(f[4] + (f[3] && f[3] !== "None" ? ", " + f[3] : "")), r.cc ? { cc: r.cc } : {});
    if (f[0].includes(":")) {
      const a = v6big(f[0]), b = v6big(f[1]);
      if (a === null || b === null) continue;
      r.c6 += Number(((b - a) >> 80n) + 1n);
      // the shards keep the first 64 bits; a range is split where its first hextet changes
      let s = a >> 64n; const e = b >> 64n;
      while (s <= e) {
        const h = Number(s >> 48n), end = ((BigInt(h) + 1n) << 48n) - 1n, last = e < end ? e : end;
        let arr = v6.get(h); if (!arr) v6.set(h, arr = []);
        arr.push([Number(s >> 32n), Number(s & 0xffffffffn), Number(last >> 32n), Number(last & 0xffffffffn), asn]);
        s = last + 1n;
      }
    } else {
      const a = v4num(f[0]), b = v4num(f[1]);
      if (a === null || b === null) continue;
      r.c4 += b - a + 1;
      for (let s = a; s <= b;) {
        const o = s >>> 24, last = Math.min(b, ((o + 1) * 2 ** 24) - 1);
        v4[o].push([s, last, asn]);
        s = last + 1;
      }
    }
  }
  // announced prefixes, per origin AS (AS sets like {1,2} are left out). Every announced IPv4 prefix is kept once in
  // moas4, as (key, origin): the prefixes more than one network announces (MOAS) are counted from it after the parse.
  let pfx = 0;
  const moas4 = [];
  for (const [buf, key] of [[ris4, "p4"], [ris6, "p6"]]) {
    const seen = new Set();
    for (const line of gunzipSync(buf).toString("utf8").split("\n")) {
      const f = line.split("\t");
      if (f.length < 3 || !/^\d+$/.test(f[0]) || +f[2] < SEEN) continue;
      const c = parseCidr(f[1]);
      if (!c || c.len === 0 || seen.has(f[0] + " " + f[1])) continue;
      seen.add(f[0] + " " + f[1]);
      const asn = +f[0];
      rec(asn)[key].push(c.ip + "/" + c.len);
      if (c.f === 4) { moas4.push(v4num(c.ip) * 64 + c.len); moas4.push(asn); }
      pfx++;
    }
  }
  const k4 = p => { const [ip, l] = p.split("/"); return v4num(ip) * 64 + +l; };
  const k6 = p => { const [ip, l] = p.split("/"); return v6big(ip) * 256n + BigInt(l); };
  for (const r of AS.values()) {
    if (r.p4.length > 1) r.p4 = r.p4.map(p => [k4(p), p]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
    if (r.p6.length > 1) r.p6 = r.p6.map(p => [k6(p), p]).sort((a, b) => a[0] < b[0] ? -1 : 1).map(x => x[1]);
  }
  // MOAS: the IPv4 prefixes more than one origin AS announces. The AS records get a count, and data/moas.json keeps
  // the ones with the most origins for /moas.
  const mo = new Map(), moasList = [];
  let moasCount = 0;
  {
    const np = moas4.length / 2, idx = new Uint32Array(np);
    for (let i = 0; i < np; i++) idx[i] = i;
    idx.sort((a, b) => moas4[a * 2] - moas4[b * 2]);
    for (let i = 0; i < np;) {
      let j = i + 1; const k = moas4[idx[i] * 2];
      while (j < np && moas4[idx[j] * 2] === k) j++;
      if (j - i > 1) {
        const asns = [];
        for (let t = i; t < j; t++) asns.push(moas4[idx[t] * 2 + 1]);
        moasCount++;
        for (const a of asns) mo.set(a, (mo.get(a) || 0) + 1);
        moasList.push([v4str(Math.floor(k / 64)) + "/" + (k % 64), asns]);
      }
      i = j;
    }
  }
  moasList.sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
  moasList.length = Math.min(moasList.length, 300);
  console.log(`${rows} routed ranges, ${pfx} announced prefixes, ${AS.size} AS numbers, ${moasCount} MOAS prefixes`);

  await rm(new URL("data/", pub), { recursive: true, force: true });
  await rm(new URL("sitemaps/", pub), { recursive: true, force: true });
  for (const d of ["data/as/", "data/px/", "data/names/", "data/ip4/", "data/ip6/", "data/find/", "data/cc/", "data/rir/", "data/al4/", "data/al6/", "sitemaps/"]) await mkdir(new URL(d, pub), { recursive: true });

  for (let o = 0; o < 256; o++) {
    if (!v4[o].length) continue;
    const a = new Uint32Array(v4[o].length * 3);
    v4[o].sort((x, y) => x[0] - y[0]).forEach((r, i) => a.set(r, i * 3));
    await writeFile(new URL(`data/ip4/${o}.bin`, pub), Buffer.from(a.buffer));
  }
  for (const [h, list] of v6) {
    const a = new Uint32Array(list.length * 5);
    list.sort((x, y) => x[0] - y[0] || x[1] - y[1]).forEach((r, i) => a.set(r, i * 5));
    await writeFile(new URL(`data/ip6/${h.toString(16)}.bin`, pub), Buffer.from(a.buffer));
  }
  // the registry's block for an address: [first, last, registry, day] and [first hi/lo, last hi/lo, registry, day]
  for (let o = 0; o < 256; o++) {
    if (!al4[o].length) continue;
    const a = new Uint32Array(al4[o].length * 4);
    al4[o].sort((x, y) => x[0] - y[0]).forEach((r, i) => a.set(r, i * 4));
    await writeFile(new URL(`data/al4/${o}.bin`, pub), Buffer.from(a.buffer));
  }
  for (const [h, list] of al6) {
    const a = new Uint32Array(list.length * 6);
    list.sort((x, y) => x[0] - y[0] || x[1] - y[1]).forEach((r, i) => a.set(r, i * 6));
    await writeFile(new URL(`data/al6/${h.toString(16)}.bin`, pub), Buffer.from(a.buffer));
  }

  // AS records, a hundred numbers a file; the same pass feeds the name index, the country and registry pages and the
  // leaderboards
  const announced = [];
  const buckets = new Map();
  const find = new Map(), cjk = new Map(), ccMap = new Map(), rirMap = new Map();
  const tops = { size: [], pfx: [], old: [], new: [], moas: [] };
  const words = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(t => t.length >= 3 && !STOP.has(t));
  // Chinese, Japanese and Korean names have no spaces between their words: each run of those characters is the token
  // ("中国电信 163 骨干网" → 中国电信, 骨干网). They go in one file of their own (data/find/cjk.json), not the shards.
  const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]{2,}/g;
  const cjkWords = s => String(s || "").match(CJK) || [];
  const pushTo = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
  for (const [a, r] of [...AS].sort((x, y) => x[0] - y[0])) {
    if (!r.h && !r.r && !r.p4.length && !r.p6.length) continue;
    if (a >= 4200000000 || (a >= 64512 && a <= 65535) || a === 23456) continue;   // private and reserved
    const out = {};
    if (r.h) out.h = r.h;
    if (r.n) out.n = r.n;
    if (r.cc) out.cc = r.cc;
    if (r.r) out.r = r.r;
    if (r.d) out.d = r.d;
    if (mo.get(a)) out.mo = mo.get(a);
    if (r.k) {
      const sib = holders.get(r.k).filter(x => x !== a);
      if (sib.length) {
        // announced ones first, then by number
        const routed = x => { const s = AS.get(x); return s && (s.p4.length || s.p6.length) ? 0 : 1; };
        out.o = sib.sort((x, y) => routed(x) - routed(y) || x - y).slice(0, SIBLINGS).map(x => [x, (AS.get(x) || {}).h || ""]);
        if (sib.length > SIBLINGS) out.on = sib.length;
      }
    }
    if (r.p4.length || r.p6.length || r.c4 || r.c6) {
      out.c4 = r.c4; out.c6 = r.c6; out.n4 = r.p4.length; out.n6 = r.p6.length;
      // a long list goes in a file of its own: the AS file keeps the first SHOWN of each, which the page lists
      out.p4 = r.p4.slice(0, SHOWN); out.p6 = r.p6.slice(0, SHOWN);
      if (r.p4.length > SHOWN || r.p6.length > SHOWN) { out.x = 1; await writeFile(new URL(`data/px/${a}.json`, pub), JSON.stringify({ p4: r.p4, p6: r.p6 })); }
      announced.push(a);
    }
    // one AS can be found by any word of its name or holder; the biggest few per word are kept
    if (out.h) {
      const seen = new Set(), kn = KNOWN[a];
      // the well-known name too, in every language: "China Telecom" is how people search for CHINANET-BACKBONE, and
      // 中国电信 / 中國電信 / 中国電信 are how they do it from a Chinese or Japanese keyboard
      const knNames = kn ? (typeof kn === "string" ? [kn] : Object.values(kn)) : [];
      const list = [...words(out.h), ...words(out.n), ...knNames.flatMap(words)];
      for (const t of list.slice(0, 16)) if (!seen.has(t)) { seen.add(t); pushTo(find, t, [a, (out.n4 || 0) + (out.n6 || 0), (out.c4 || 0)]); }
      for (const t of new Set([...cjkWords(out.h), ...cjkWords(out.n), ...knNames.flatMap(cjkWords)])) pushTo(cjk, t, a);
    }
    if (out.cc) pushTo(ccMap, out.cc, [a, out.h || "", out.n4 || 0, out.c4 || 0]);
    if (out.r) pushTo(rirMap, out.r, [a, out.h || "", out.n4 || 0, out.c4 || 0]);
    if (out.c4) tops.size.push([a, out.h || "", out.cc || "", out.c4]);
    if ((out.n4 || 0) + (out.n6 || 0)) tops.pfx.push([a, out.h || "", out.cc || "", (out.n4 || 0) + (out.n6 || 0)]);
    if (out.d && out.h) { tops.old.push([a, out.h, out.cc || "", out.d]); tops.new.push([a, out.h, out.cc || "", out.d]); }
    if (out.mo) tops.moas.push([a, out.h || "", out.cc || "", out.mo]);
    const b = Math.floor(a / BUCKET);
    let m = buckets.get(b); if (!m) buckets.set(b, m = {});
    m[a] = out;
  }
  // every AS number the AS files hold has an indexable page; the sitemap invites only the ones that announce
  // something — an AS with no prefix has nothing for a search to land on (D in #152); the same buckets decide both
  // lists, so the two cannot drift apart
  const pages = [...buckets.values()].flatMap(m => Object.keys(m)).map(Number).sort((x, y) => x - y);
  const listed = pages.filter(a => { const r = buckets.get(Math.floor(a / BUCKET))[a]; return (r.n4 || 0) + (r.n6 || 0) > 0; });
  // names only, a thousand numbers a file (neighbour lists look up many ASNs at once)
  const byName = new Map();
  for (const m of buckets.values()) for (const a in m) if (m[a].h) {
    const b = Math.floor(a / 1000);
    let x = byName.get(b); if (!x) byName.set(b, x = {});
    x[a] = [m[a].h, m[a].cc || ""];
  }
  for (const [b, x] of byName) await writeFile(new URL(`data/names/${b}.json`, pub), JSON.stringify(x));
  let bytes = 0, biggest = 0;
  for (const [b, m] of buckets) {
    const s = JSON.stringify(m);
    bytes += s.length; biggest = Math.max(biggest, s.length);
    await writeFile(new URL(`data/as/${b}.json`, pub), s);
  }
  console.log(`${buckets.size} AS files, ${(bytes / 1e6).toFixed(1)} MB, largest ${(biggest / 1e3).toFixed(0)} KB; ${announced.length} announced`);

  // the name index: a word of a name or holder → the ASNs that carry it, sharded by the word's first two letters
  const shards = new Map();
  for (const [t, list] of find) {
    if (list.length > 40) { list.sort((x, y) => y[1] - x[1] || y[2] - x[2] || x[0] - y[0]); list.length = 40; }
    const k = t.slice(0, 2);
    let m = shards.get(k); if (!m) shards.set(k, m = {});
    m[t] = list.map(x => x[0]);
  }
  let fbytes = 0;
  for (const [k, m] of shards) { const s = JSON.stringify(m); fbytes += s.length; await writeFile(new URL(`data/find/${k}.json`, pub), s); }
  console.log(`${find.size} words in ${shards.size} index shards, ${(fbytes / 1e6).toFixed(1)} MB`);
  // the CJK names in one file: few enough that a lookup reads it whole
  const cjkOut = {};
  for (const [t, list] of cjk) cjkOut[t] = [...new Set(list)].sort((x, y) => x - y);
  await writeFile(new URL("data/find/cjk.json", pub), JSON.stringify(cjkOut));
  console.log(`${cjk.size} CJK names in data/find/cjk.json, ${(JSON.stringify(cjkOut).length / 1e3).toFixed(0)} KB`);

  // country and registry pages: their networks, biggest first
  const rank = (x, y) => y[3] - x[3] || y[2] - x[2] || x[0] - y[0];
  const ccIdx = [], rirIdx = [];
  for (const [cc, list] of ccMap) { list.sort(rank); await writeFile(new URL(`data/cc/${cc}.json`, pub), JSON.stringify(list)); ccIdx.push([cc, list.length, list.reduce((s, x) => s + x[3], 0)]); }
  for (const [r, list] of rirMap) { list.sort(rank); await writeFile(new URL(`data/rir/${r}.json`, pub), JSON.stringify(list)); rirIdx.push([r, list.length, list.reduce((s, x) => s + x[3], 0)]); }
  ccIdx.sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
  await writeFile(new URL("data/cc/index.json", pub), JSON.stringify(ccIdx));
  await writeFile(new URL("data/rir/index.json", pub), JSON.stringify(rirIdx.sort((x, y) => RIRS.indexOf(x[0]) - RIRS.indexOf(y[0]))));

  // the leaderboards (/top), a hundred each
  const cut = (l, f) => l.sort(f).slice(0, 100);
  const top = {
    size: cut(tops.size, (x, y) => y[3] - x[3] || x[0] - y[0]),
    pfx: cut(tops.pfx, (x, y) => y[3] - x[3] || x[0] - y[0]),
    old: cut(tops.old, (x, y) => (x[3] < y[3] ? -1 : x[3] > y[3] ? 1 : x[0] - y[0])),
    new: cut(tops.new, (x, y) => (x[3] > y[3] ? -1 : x[3] < y[3] ? 1 : x[0] - y[0])),
    moas: cut(tops.moas, (x, y) => y[3] - x[3] || x[0] - y[0]),
  };
  await writeFile(new URL("data/top.json", pub), JSON.stringify(top));

  const at = new Date().toISOString();
  await writeFile(new URL("data/moas.json", pub), JSON.stringify({ all: moasCount, day: at.slice(0, 10), list: moasList }));
  await writeFile(new URL("data/meta.json", pub), JSON.stringify({ at, announced: announced.length, listed: listed.length, pages: pages.length, numbers: pages.length, ranges: rows,
    moas: moasCount, countries: ccMap.size, words: find.size, sources: Object.fromEntries(Object.entries(SOURCES).map(([k, v]) => [k, v[0]])) }));

  // sitemaps: the language pages with their alternates, then one entry per AS that announces something — the default
  // language's URL carrying all ten languages as alternates (25,000 entries a file at most, one file set for the site)
  const day = at.slice(0, 10), path = slug => "/" + (slug ? slug + "/" : "");
  const files = ["sitemaps/pages.xml"];
  await writeFile(new URL("sitemaps/pages.xml", pub), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n` +
    LANGS.map(([, s]) => `  <url>\n    <loc>${SITE + path(s)}</loc>\n` + LANGS.map(([l, s2]) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${SITE + path(s2)}"/>`).join("\n") +
      `\n    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE}/"/>\n  </url>`).join("\n") + "\n</urlset>\n");
  // one entry per AS instead of ten: /AS<asn> is the default language, /<lang>/AS<asn> are its alternates
  const url = a => `  <url>\n    <loc>${SITE}/AS${a}</loc>\n` + LANGS.map(([l, s2]) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${SITE + path(s2)}AS${a}"/>`).join("\n") +
    `\n    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE}/AS${a}"/>\n  </url>`;
  const PER = 25000;
  for (let i = 0; i * PER < listed.length; i++) {
    const f = `sitemaps/as-${i + 1}.xml`;
    files.push(f);
    await writeFile(new URL(f, pub), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n` +
      listed.slice(i * PER, (i + 1) * PER).map(url).join("\n") + "\n</urlset>\n");
  }
  // the pages that are not per-AS: the leaderboards, the MOAS list, the countries and the registries
  for (const [, slug] of LANGS) {
    const f = `sitemaps/hub-${slug || "en"}.xml`, p = SITE + path(slug);
    files.push(f);
    const urls = [p + "today", p + "top", p + "moas", ...ccIdx.map(([cc]) => p + "country/" + cc), ...rirIdx.map(([r]) => p + "rir/" + r.toLowerCase())];
    await writeFile(new URL(f, pub), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.map(u => `<url><loc>${u}</loc></url>`).join("\n") + "\n</urlset>\n");
  }
  await writeFile(new URL("sitemap.xml", pub), `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    files.map(f => `  <sitemap><loc>${SITE}/${f}</loc><lastmod>${day}</lastmod></sitemap>`).join("\n") + "\n</sitemapindex>\n");
  console.log(`${listed.length} AS in ${files.length} sitemaps; done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await build();

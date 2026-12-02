// The sitemaps a data build writes (npm run data): one entry per AS that announces something, with its ten languages
// as alternates; an AS that announces nothing keeps its page but is not invited (#152). Skipped when public/data/ is
// not built, as on a bare checkout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { LANGS } from "../src/langs.mjs";
import { continentOf } from "../src/region.mjs";

const pub = new URL("../public/", import.meta.url);
const built = existsSync(new URL("data/meta.json", pub)) && existsSync(new URL("sitemaps/", pub));
// the same origin the data build wrote the sitemaps with
const SITE = (process.env.SITE_URL || "https://asn.1ms.dog").replace(/\/+$/, "");

test("the sitemap lists each AS that announces something, once, with its ten languages", { skip: built ? false : "run npm run data first" }, async () => {
  const meta = JSON.parse(await readFile(new URL("data/meta.json", pub), "utf8"));
  const files = (await readdir(new URL("sitemaps/", pub))).filter(f => /^as-\d+\.xml$/.test(f));
  assert.equal(files.length, Math.ceil(meta.listed / 25000), "25,000 entries a file");
  let urls = 0, all = "";
  for (const f of files) { const s = await readFile(new URL("sitemaps/" + f, pub), "utf8"); all += s; urls += (s.match(/<url>/g) || []).length; }
  // one URL per AS, and no more: the number the data build counted with (n4 + n6 > 0) is the sitemap URL count
  assert.equal(urls, meta.listed);
  // a page without an announcement is why this is narrower than the page count; it is not in the sitemap
  assert.ok(meta.listed < meta.pages, "an AS that announces nothing has a page but is not listed");
  const blocks = all.match(/<url>[\s\S]*?<\/url>/g) || [];
  assert.equal(blocks.length, meta.listed);
  for (const b of blocks) {
    assert.match(b, new RegExp(`<loc>${SITE}/AS\\d+</loc>`));   // the default language, no folder, no trailing slash
    assert.equal((b.match(/<xhtml:link /g) || []).length, LANGS.length + 1, "ten languages and x-default");
    for (const [l, s] of LANGS) assert.ok(b.includes(`hreflang="${l}" href="${SITE}/${s ? s + "/" : ""}AS`), l);
    assert.ok(b.includes(`hreflang="x-default" href="${SITE}/AS`));
  }
  const b1 = JSON.parse(await readFile(new URL("data/as/1.json", pub), "utf8"));
  const quiet = Object.entries(b1).find(([, r]) => !(r.n4 || r.n6));
  assert.ok(quiet, "a record with no n4/n6 to test with");
  assert.doesNotMatch(all, new RegExp(`<loc>${SITE}/AS${quiet[0]}<`));
});

test("the sitemap index names every sitemap the build wrote", { skip: built ? false : "run npm run data first" }, async () => {
  const xml = await readFile(new URL("sitemap.xml", pub), "utf8");
  const named = new Set([...xml.matchAll(/<loc>[^<]*\/(sitemaps\/[^<]+)<\/loc>/g)].map(m => m[1]));
  for (const f of await readdir(new URL("sitemaps/", pub))) assert.ok(named.has("sitemaps/" + f), f);
  assert.ok(named.has("sitemaps/pages.xml"));
});

test("the hub pages are in every language's sitemap", { skip: built ? false : "run npm run data first" }, async () => {
  for (const [lang, slug] of LANGS) {
    const xml = await readFile(new URL(`sitemaps/hub-${slug || "en"}.xml`, pub), "utf8").catch(() => "");
    const p = slug ? `/${slug}/` : "/";
    for (const u of ["today", "top", "moas"]) assert.ok(xml.includes(`<loc>${SITE}${p}${u}</loc>`), `${lang}: ${u}`);
    assert.match(xml, new RegExp(`<loc>${SITE}${p}country/[A-Z]{2}</loc>`), lang);
    assert.match(xml, new RegExp(`<loc>${SITE}${p}rir/[a-z]+</loc>`), lang);
  }
});

test("every country in the list belongs to a continent", { skip: built ? false : "run npm run data first" }, async () => {
  const idx = JSON.parse(await readFile(new URL("data/cc/index.json", pub), "utf8"));
  const miss = idx.map(([cc]) => cc).filter(cc => !continentOf(cc));
  assert.deepEqual(miss, [], "a country the continent buttons cannot reach");
});

test("Chinese and Japanese names are searchable", { skip: built ? false : "run npm run data first" }, async () => {
  const cjk = JSON.parse(await readFile(new URL("data/find/cjk.json", pub), "utf8"));
  for (const [q, asn] of [["中国电信", 4134], ["中國電信", 4134], ["中国联通", 4837], ["中华电信", 3462]]) {
    assert.ok((cjk[q] || []).includes(asn), q);
  }
});

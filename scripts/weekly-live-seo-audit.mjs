import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const canonicalOrigin = "https://www.goswamirehab.com";
const sitemapUrl = canonicalOrigin + "/sitemap.xml";
const outputPath = path.join(process.cwd(), "reports", "weekly-live-seo-audit.json");

function getAttribute(tag, name) {
  const match = tag.match(new RegExp("\\b" + name + "\\s*=\\s*([\"'])(.*?)\\1", "i"));
  return match?.[2] ?? "";
}

function decodeText(value) {
  return value.replace(/<[^>]*>/g, "").replace(/&nbsp;|&#160;|&amp;|&quot;|&#39;|&lt;|&gt;/gi, (entity) => ({
    "&nbsp;": " ", "&#160;": " ", "&amp;": "&", "&quot;": "\"", "&#39;": "'", "&lt;": "<", "&gt;": ">",
  })[entity.toLowerCase()] ?? entity).replace(/\s+/g, " ").trim();
}

function readMeta(html, name) {
  const tag = (html.match(/<meta\b[^>]*>/gi) ?? []).find((candidate) => getAttribute(candidate, "name").toLowerCase() === name);
  return tag ? decodeText(getAttribute(tag, "content")) : "";
}

function readCanonical(html) {
  const tag = (html.match(/<link\b[^>]*>/gi) ?? []).find((candidate) => getAttribute(candidate, "rel").toLowerCase().split(/\s+/).includes("canonical"));
  return tag ? getAttribute(tag, "href") : "";
}

function collectSchemaFindings(html) {
  const findings = [];
  const scripts = [...html.matchAll(/<script\b[^>]*type\s*=\s*(["'])application\/ld\+json\1[^>]*>([\s\S]*?)<\/script>/gi)];
  function visit(value, source) {
    if (Array.isArray(value)) return value.forEach((entry) => visit(entry, source));
    if (!value || typeof value !== "object") return;
    const types = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
    for (const type of types) {
      if (type === "MedicalBusiness" || type === "PostalAddress") findings.push({ source, finding: "forbidden_type", value: type });
    }
    if (Object.hasOwn(value, "medicalSpecialty")) findings.push({ source, finding: "forbidden_property", value: "medicalSpecialty" });
    for (const nested of Object.values(value)) visit(nested, source);
  }
  scripts.forEach((match, index) => {
    try { visit(JSON.parse(match[2]), "jsonld_" + (index + 1)); }
    catch { findings.push({ source: "jsonld_" + (index + 1), finding: "invalid_json", value: null }); }
  });
  return findings;
}

function inspectHtml(html, url) {
  const canonical = readCanonical(html);
  let canonicalUrl = null;
  try { canonicalUrl = canonical ? new URL(canonical, url).href : null; } catch { canonicalUrl = null; }
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const robots = readMeta(html, "robots");
  return {
    title: titleMatch ? decodeText(titleMatch[1]) : "",
    description: readMeta(html, "description"),
    canonical: canonicalUrl,
    h1Count: (html.match(/<h1\b/gi) ?? []).length,
    robots,
    noindex: /\bnoindex\b/i.test(robots),
    schemaPolicyFindings: collectSchemaFindings(html),
  };
}

function runSelfTest() {
  const sample = '<html><head><title>Example &amp; Guide</title><meta name="description" content="A useful page"><link rel="canonical" href="https://www.goswamirehab.com/example/"><script type="application/ld+json">{"@type":"Organization"}</script></head><body><h1>Example</h1></body></html>';
  const page = inspectHtml(sample, canonicalOrigin + "/example/");
  if (page.title !== "Example & Guide" || page.description !== "A useful page" || page.canonical !== canonicalOrigin + "/example/" || page.h1Count !== 1 || page.noindex || page.schemaPolicyFindings.length !== 0) {
    throw new Error("Live SEO audit parser self-test failed.");
  }
}

if (process.argv.includes("--self-test")) {
  runSelfTest();
  console.log("Live SEO audit parser self-test passed.");
  process.exit(0);
}

const sitemapResponse = await fetch(sitemapUrl, { signal: AbortSignal.timeout(20000) });
if (!sitemapResponse.ok) throw new Error("Could not fetch sitemap: HTTP " + sitemapResponse.status + ".");
const sitemapXml = await sitemapResponse.text();
if (!sitemapXml.includes("<urlset")) throw new Error("Expected a URL-set sitemap.");
const urls = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, value]) => new URL(value.replaceAll("&amp;", "&")).href);
if (urls.length === 0 || urls.some((url) => new URL(url).origin !== canonicalOrigin)) throw new Error("Sitemap is empty or contains a URL outside the approved canonical origin.");
if (new Set(urls).size !== urls.length) throw new Error("Sitemap contains duplicate URLs.");

const pages = new Array(urls.length);
let cursor = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  while (cursor < urls.length) {
    const index = cursor++;
    const url = urls[index];
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: "follow" });
      const html = await response.text();
      pages[index] = { url, status: response.status, finalUrl: response.url, ...inspectHtml(html, url) };
    } catch (error) {
      pages[index] = { url, status: null, finalUrl: null, title: "", description: "", canonical: null, h1Count: 0, robots: "", noindex: false, schemaPolicyFindings: [], fetchError: error instanceof Error ? error.message : "Unknown fetch error" };
    }
  }
}));

const failures = [];
for (const page of pages) {
  if (page.status !== 200) failures.push({ url: page.url, check: "http_status", value: page.status });
  if (!page.title) failures.push({ url: page.url, check: "missing_title" });
  if (!page.description) failures.push({ url: page.url, check: "missing_description" });
  if (page.canonical !== page.url) failures.push({ url: page.url, check: "canonical_mismatch", value: page.canonical });
  if (page.h1Count !== 1) failures.push({ url: page.url, check: "h1_count", value: page.h1Count });
  if (page.noindex) failures.push({ url: page.url, check: "sitemap_url_noindex", value: page.robots });
  if (page.fetchError) failures.push({ url: page.url, check: "fetch_error", value: page.fetchError });
}
for (const field of ["title", "description"]) {
  const groups = new Map();
  for (const page of pages) {
    const value = page[field].trim().toLowerCase();
    if (!value) continue;
    groups.set(value, [...(groups.get(value) ?? []), page.url]);
  }
  for (const [value, duplicateUrls] of groups) {
    if (duplicateUrls.length > 1) failures.push({ check: "duplicate_" + field, value, urls: duplicateUrls });
  }
}
const schemaPolicyFindings = pages.flatMap((page) => page.schemaPolicyFindings.map((finding) => ({ url: page.url, ...finding })));
const report = {
  generatedAt: new Date().toISOString(),
  origin: canonicalOrigin,
  sitemapUrl,
  inspectedUrlCount: pages.length,
  failureCount: failures.length,
  schemaPolicyFindingCount: schemaPolicyFindings.length,
  failures,
  schemaPolicyFindings,
  pages: pages.map(({ url, status, finalUrl, title, description, canonical, h1Count, robots, noindex }) => ({ url, status, finalUrl, title, description, canonical, h1Count, robots, noindex })),
};
await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", "utf8");
console.log("Live SEO audit inspected " + pages.length + " URLs; " + failures.length + " critical checks failed; " + schemaPolicyFindings.length + " schema policy findings recorded.");
if (failures.length) process.exitCode = 1;

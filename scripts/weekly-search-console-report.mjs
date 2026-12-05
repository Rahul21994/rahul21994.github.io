import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { google } from "googleapis";

const canonicalOrigin = "https://www.goswamirehab.com";
const sitemapUrl = canonicalOrigin + "/sitemap.xml";
const credentialsJson = process.env.GSC_SERVICE_ACCOUNT_JSON;
if (!credentialsJson) throw new Error("Missing GSC_SERVICE_ACCOUNT_JSON repository secret.");

let credentials;
try { credentials = JSON.parse(credentialsJson); }
catch { throw new Error("GSC_SERVICE_ACCOUNT_JSON is not valid JSON."); }
if (!credentials.client_email || !credentials.private_key) {
  throw new Error("The service-account JSON must include client_email and private_key.");
}

const auth = new google.auth.GoogleAuth({
  credentials,
  scopes: ["https://www.googleapis.com/auth/webmasters.readonly"],
});
const authClient = await auth.getClient();
const webmasters = google.webmasters({ version: "v3", auth: authClient });
const searchConsole = google.searchconsole({ version: "v1", auth: authClient });

const { data: { siteEntry = [] } } = await webmasters.sites.list();
const properties = new Set(siteEntry.map(({ siteUrl }) => siteUrl));
const property = [canonicalOrigin + "/", "sc-domain:goswamirehab.com"].find((candidate) => properties.has(candidate));
if (!property) throw new Error("The service account cannot access the canonical Search Console property.");

const sitemapResponse = await fetch(sitemapUrl, { signal: AbortSignal.timeout(20000) });
if (!sitemapResponse.ok) throw new Error("Could not fetch the public sitemap: HTTP " + sitemapResponse.status + ".");
const sitemapXml = await sitemapResponse.text();
if (!sitemapXml.includes("<urlset")) throw new Error("Expected a sitemap URL set before inspecting pages.");
const urls = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, value]) => new URL(value.replaceAll("&amp;", "&")).href);
if (urls.length === 0) throw new Error("No URLs were found in the public sitemap.");
if (urls.some((value) => new URL(value).origin !== canonicalOrigin)) throw new Error("The sitemap contains a URL outside the approved canonical origin.");
if (new Set(urls).size !== urls.length) throw new Error("The sitemap contains duplicate URLs; refusing an ambiguous report.");

const { data: { sitemap = [] } } = await webmasters.sitemaps.list({ siteUrl: property });
const submitted = sitemap.find(({ path: submittedPath }) => submittedPath === sitemapUrl) ?? null;
const inspections = [];
for (let start = 0; start < urls.length; start += 4) {
  const batch = await Promise.all(urls.slice(start, start + 4).map(async (inspectionUrl) => {
    const { data } = await searchConsole.urlInspection.index.inspect({
      requestBody: { inspectionUrl, siteUrl: property },
    });
    const result = data.inspectionResult ?? {};
    const status = result.indexStatusResult ?? {};
    return {
      url: inspectionUrl,
      verdict: status.verdict ?? null,
      coverageState: status.coverageState ?? null,
      indexingState: status.indexingState ?? null,
      robotsTxtState: status.robotsTxtState ?? null,
      pageFetchState: status.pageFetchState ?? null,
      userCanonical: status.userCanonical ?? null,
      googleCanonical: status.googleCanonical ?? null,
      lastCrawlTime: status.lastCrawlTime ?? null,
    };
  }));
  inspections.push(...batch);
}

const statusCounts = inspections.reduce((counts, item) => {
  const key = item.coverageState ?? "Unspecified";
  counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}, {});
const report = {
  generatedAt: new Date().toISOString(),
  property,
  sitemapUrl,
  sitemap: submitted ? { lastSubmitted: submitted.lastSubmitted ?? null, lastDownloaded: submitted.lastDownloaded ?? null, isPending: submitted.isPending ?? null, warnings: submitted.warnings ?? null, errors: submitted.errors ?? null } : null,
  inspectedUrlCount: inspections.length,
  statusCounts,
  inspections,
};
const outputPath = path.join(process.cwd(), "reports", "search-console-weekly.json");
await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", "utf8");
console.log("Wrote read-only Search Console report for " + inspections.length + " URLs.");
console.log("Coverage states: " + JSON.stringify(statusCounts));
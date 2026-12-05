import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const origin = "https://www.goswamirehab.com";
const routes = [
  "/",
  "/teleconsultation/",
  "/enterprise/",
  "/journal/",
  "/reviews/",
  "/journal/home-physiotherapy-after-a-fall-older-adults/",
];
const runCount = 2;
const categories = ["performance", "accessibility", "best-practices", "seo"];
const metrics = ["first-contentful-paint", "largest-contentful-paint", "total-blocking-time", "cumulative-layout-shift"];
const reportPath = path.join(process.cwd(), "reports", "weekly-mobile-lighthouse.json");
const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "goswami-weekly-lighthouse-"));

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Number(((sorted[middle - 1] + sorted[middle]) / 2).toFixed(1));
}

function runLighthouse(url, outputPath, label, runNumber) {
  const args = [
    url,
    "--chrome-flags=--headless --no-sandbox --disable-dev-shm-usage",
    "--form-factor=mobile",
    "--throttling-method=simulate",
    "--throttling.rttMs=150",
    "--throttling.throughputKbps=1638.4",
    "--throttling.requestLatencyMs=562.5",
    "--throttling.downloadThroughputKbps=1474.56",
    "--throttling.uploadThroughputKbps=675",
    "--throttling.cpuSlowdownMultiplier=4",
    "--screenEmulation.mobile=true",
    "--screenEmulation.width=412",
    "--screenEmulation.height=823",
    "--screenEmulation.deviceScaleFactor=1.75",
    "--emulated-user-agent=Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36",
    "--only-categories=performance,accessibility,best-practices,seo",
    "--output=json",
    "--output-path=" + outputPath,
    "--no-enable-error-reporting",
    "--quiet",
  ];
  return new Promise((resolve, reject) => {
    console.log("Lighthouse " + label + ", run " + runNumber + "/" + runCount);
    const child = spawn(path.resolve("node_modules/.bin/lighthouse"), args, {
      env: { ...process.env, CHROME_PATH: process.env.CHROME_PATH || "/usr/bin/google-chrome" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error("Lighthouse failed for " + label + " run " + runNumber + ": " + stderr)));
  });
}

function score(report, category) {
  const value = report.categories[category]?.score;
  return value === null || value === undefined ? null : Math.round(value * 100);
}

const results = [];
const failures = [];
try {
  for (const route of routes) {
    const url = new URL(route, origin).toString();
    const samples = [];
    for (let runNumber = 1; runNumber <= runCount; runNumber++) {
      const filePath = path.join(tempDirectory, route === "/" ? "home" : route.split("/").filter(Boolean).join("--") + "-" + runNumber) + ".json";
      try {
        await runLighthouse(url, filePath, route, runNumber);
        const report = JSON.parse(await readFile(filePath, "utf8"));
        samples.push({
          scores: Object.fromEntries(categories.map((name) => [name, score(report, name)])),
          metrics: Object.fromEntries(metrics.map((name) => [name, report.audits[name]?.numericValue ?? null])),
        });
      } catch (error) {
        failures.push({ url, run: runNumber, error: error instanceof Error ? error.message : "Unknown Lighthouse error" });
      }
    }
    const scoreSummary = Object.fromEntries(categories.map((name) => {
      const values = samples.map((sample) => sample.scores[name]).filter((value) => value !== null);
      return [name, { runs: samples.map((sample) => sample.scores[name]), median: values.length ? median(values) : null, min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null }];
    }));
    const metricSummary = Object.fromEntries(metrics.map((name) => {
      const values = samples.map((sample) => sample.metrics[name]).filter((value) => value !== null);
      return [name, { runs: samples.map((sample) => sample.metrics[name]), median: values.length ? median(values) : null }];
    }));
    results.push({ path: route, scores: scoreSummary, metrics: metricSummary });
  }
} finally {
  await rm(tempDirectory, { recursive: true, force: true });
}

const report = { generatedAt: new Date().toISOString(), origin, runCountPerRoute: runCount, routes: results, failures };
await mkdir(path.dirname(reportPath), { recursive: true });
await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
console.log("Mobile Lighthouse reports written for " + results.length + " routes; failed runs: " + failures.length + ".");
if (failures.length) process.exitCode = 1;

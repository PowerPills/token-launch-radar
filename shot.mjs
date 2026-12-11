// Takes the three required screenshots of the dashboard with Playwright.
// Run:  node shot.mjs
// Output: screenshots/1-board.png, 2-detail.png, 3-filtered.png
// Detail slug and filter verdict are read from out/board.json, so they always
// name a row that exists in the current board.
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = join(ROOT, "screenshots");
mkdirSync(OUT, { recursive: true });

const board = JSON.parse(readFileSync(join(ROOT, "out", "board.json"), "utf8"));
const rows = board.rows;
const topSlug = rows[0].slug;
const verdictCounts = {};
for (const r of rows) verdictCounts[r.verdict] = (verdictCounts[r.verdict] ?? 0) + 1;
const filterVerdict = verdictCounts.FARM > 0 ? "FARM" : verdictCounts.MARGINAL > 0 ? "MARGINAL" : "WAIT";

const page_url = (q) => "file://" + join(ROOT, "out", "dashboard", "index.html") + q;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

// 1 — the board
await page.goto(page_url(""), { waitUntil: "load" });
await page.waitForTimeout(600);
await page.screenshot({ path: join(OUT, "1-board.png") });

// 2 — a protocol detail view (top-ranked row)
await page.goto(page_url(`?detail=${encodeURIComponent(topSlug)}`), { waitUntil: "load" });
await page.waitForTimeout(600);
await page.locator("#detail").scrollIntoViewIfNeeded();
await page.waitForTimeout(400);
await page.screenshot({ path: join(OUT, "2-detail.png") });

// 3 — a filtered view (verdict filter)
await page.goto(page_url(`?verdict=${filterVerdict}`), { waitUntil: "load" });
await page.waitForTimeout(600);
await page.screenshot({ path: join(OUT, "3-filtered.png") });

await browser.close();
console.log("screenshots written to", OUT, "| detail:", topSlug, "| filter:", filterVerdict);

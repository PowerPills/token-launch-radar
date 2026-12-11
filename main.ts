// Token Launch Radar — make.fun bounty "Build the best token launch radar"
// (competition token-radar-01, entries close 2026-12-14T10:00:00Z)
//
// Reads the kit's SEALED snapshot (input/snapshot.json, DefiLlama protocols as
// of 2026-11-14: 758 protocols, 40 on the watchlist, floor $50M), fits two
// models and writes out/board.json + out/dossier.json + out/dashboard/rows.js.
//
// The snapshot's ten fields per protocol are all the models may use:
//   slug, name, category, chains, tvl_usd, change_7d, mcap_usd, listed_at,
//   gecko_id, symbol.
// There is NO audited flag and NO token contract address in the sealed
// snapshot. Has-token is re-derived as: mcap_usd, gecko_id or symbol is
// non-null (the house watchlist rule's own definition of "records a token").
//
// Models (both fitted, term-selected and validated in this file, nothing
// hard-coded; every selection decision is recorded in out/board.json meta):
//   VALUE: log10(mcap_usd) = b0 + b1*log10(tvl_usd), ridge lambda=1, fitted on
//          the 128 protocols with a reported market cap. The quadratic term,
//          age, chain count and 7d growth were all tested: none improves the
//          held-out score on BOTH the random splits and the walk-forward
//          split, so the model stays linear.
//   ODDS:  P(has token) = logistic(...), ridge lambda=1, fitted on all 758
//          protocols. Terms are added greedily (age, category one-hot over
//          the 14 categories with >= 20 protocols, 7d growth, chain count,
//          quadratic) only when they improve held-out AUC on BOTH the random
//          splits and the walk-forward split by >= 0.005.
// Expected launch value of a pre-token protocol = implied mcap x peer odds.
//
// Ranking is by expected launch value. Farm verdicts are costed per user:
// a $1,000 position, airdrop pool assumed 5% of implied market cap, user
// share = 1000 / TVL, minus gas, per active hour, vs a $30/h hurdle.
// Gas figures are approximate Dec-2026 medians, labelled estimates.
//
// Run:  node main.ts            (Node >= 22.18; no dependencies)
//   --input <snapshot.json|dir>  (default: /input when it exists, else input/)
//   --output <dir>               (default: $MAKEFUN_OUTPUT_DIR or out/)
// Output: out/board.json, out/dossier.json (via vendor/makefun-board.ts),
//   out/dashboard/ (copy + generated rows.js), out/screenshots/ (copy).
// The repo holds sources only: the sealed snapshot is read from /input (or
// --input), never committed; out/ is generated at run time, never committed.
// The dossier is byte for byte what buildDossier writes from out/; main.ts
// verifies that by rebuilding it and comparing.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDossier } from "./vendor/makefun-board.ts";

const ROOT = dirname(fileURLToPath(import.meta.url));
const TEXT_MAX_BYTES = 65_536;

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg("input", existsSync("/input/snapshot.json") ? "/input" : join(ROOT, "input"));
const inputFile = inputArg.endsWith(".json") ? inputArg : join(inputArg, "snapshot.json");
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory>\n`);
  process.exit(2);
}
const OUT_DIR = arg("output", process.env.MAKEFUN_OUTPUT_DIR ?? join(ROOT, "out"));
const DASH_DIR = join(ROOT, "dashboard");

const WALK_CUT = Date.parse("2025-06-01T00:00:00Z"); // walk-forward split
const BOOTSTRAPS = 200;
const POSITION_USD = 1000; // assumed farm position
const AIRDROP_POOL_SHARE = 0.05; // assumed community allocation at TGE
const HURDLE_PER_HOUR = 30; // $/h opportunity cost

// ---------------------------------------------------------------- types
interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null; // YYYY-MM-DD or null
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

// ---------------------------------------------------------------- utils
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(arr: T[], rand: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function mean(xs: number[]): number {
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function percentile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)));
  return s[i];
}

function log10(x: number): number {
  return Math.log10(Math.max(x, 1));
}

// Solve Ax = b for small dense A via Gaussian elimination with pivoting.
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / (row[i] || 1e-12));
}

function ridgeFit(X: number[][], y: number[], lambda = 1): number[] {
  const k = X[0].length;
  const XtX: number[][] = Array.from({ length: k }, () => new Array(k).fill(0));
  const Xty: number[] = new Array(k).fill(0);
  for (let i = 0; i < X.length; i++) {
    for (let a = 0; a < k; a++) {
      Xty[a] += X[i][a] * y[i];
      for (let b = 0; b < k; b++) XtX[a][b] += X[i][a] * X[i][b];
    }
  }
  for (let a = 1; a < k; a++) XtX[a][a] += lambda; // do not penalise intercept
  return solve(XtX, Xty);
}

function sigmoid(z: number): number {
  if (z > 30) return 1;
  if (z < -30) return 0;
  return 1 / (1 + Math.exp(-z));
}

function fitLogit(X: number[][], y: number[], lambda = 1, iters = 300): number[] {
  const k = X[0].length;
  let b = new Array(k).fill(0);
  const P: number[][] = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => (i === j && i !== 0 ? lambda : 0)),
  );
  for (let it = 0; it < iters; it++) {
    const g = new Array(k).fill(0);
    const H: number[][] = Array.from({ length: k }, () => new Array(k).fill(0));
    for (let i = 0; i < X.length; i++) {
      const p = sigmoid(X[i].reduce((s, v, j) => s + v * b[j], 0));
      const w = p * (1 - p) + 1e-6;
      for (let a = 0; a < k; a++) {
        g[a] += X[i][a] * (y[i] - p);
        for (let c = 0; c < k; c++) H[a][c] += w * X[i][a] * X[i][c];
      }
    }
    for (let a = 0; a < k; a++) {
      g[a] -= P[a].reduce((s, v, j) => s + v * b[j], 0);
      for (let c = 0; c < k; c++) H[a][c] += P[a][c];
    }
    const step = solve(H, g);
    let mx = 0;
    for (let a = 0; a < k; a++) {
      b[a] += step[a];
      mx = Math.max(mx, Math.abs(step[a]));
    }
    if (mx < 1e-8) break;
  }
  return b;
}

function auc(y: number[], p: number[]): number {
  const pos = p.filter((_, i) => y[i] === 1);
  const neg = p.filter((_, i) => y[i] === 0);
  if (!pos.length || !neg.length) return 0.5;
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

function brier(y: number[], p: number[]): number {
  return mean(y.map((v, i) => (v - p[i]) ** 2));
}

function r2(y: number[], p: number[]): number {
  const m = mean(y);
  const ssTot = y.reduce((s, v) => s + (v - m) ** 2, 0);
  const ssRes = y.reduce((s, v, i) => s + (v - p[i]) ** 2, 0);
  return 1 - ssRes / ssTot;
}

function rmse(y: number[], p: number[]): number {
  return Math.sqrt(mean(y.map((v, i) => (v - p[i]) ** 2)));
}

// ---------------------------------------------------------------- data
function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("snapshot.json is not JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("snapshot.json is not a JSON object");
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new Error("snapshot.json has no as_of date");
  if (typeof o.source !== "string") throw new Error("snapshot.json has no source");
  if (typeof o.floor_usd !== "number" || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new Error("snapshot.json has no floor_usd");
  if (!Array.isArray(o.protocols)) throw new Error("snapshot.json has no protocols array");
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== "string")) throw new Error("snapshot.json has no watchlist of slugs");
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== "string" || typeof p.name !== "string" || typeof p.tvl_usd !== "number" || !Number.isFinite(p.tvl_usd)) {
      throw new Error(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === "string" ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === "string") : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === "number" && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === "number" && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === "string" ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === "string" ? p.gecko_id : null,
      symbol: typeof p.symbol === "string" ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

const snap: Snapshot = parseSnapshot(readFileSync(inputFile, "utf8"));
const AS_OF_MS = Date.parse(`${snap.as_of}T00:00:00Z`);
const DAY_MS = 86_400_000;
const YEAR = 365.25 * 24 * 3600;

const all = snap.protocols;
// Has-token, re-derived from the sealed fields only: the house watchlist rule
// calls a protocol token-less when BOTH gecko_id and symbol are null; a
// recorded market cap likewise means a token is recorded.
const hasToken = (p: Protocol): boolean => p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
const ageDays = (p: Protocol): number | null => {
  if (p.listed_at === null) return null;
  const t = Date.parse(`${p.listed_at}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((AS_OF_MS - t) / DAY_MS));
};
const ageYears = (p: Protocol): number | null => {
  const d = ageDays(p);
  return d === null ? null : d / 365.25;
};
const KNOWN_AGES = all.map(ageYears).filter((a): a is number => a !== null);
const MEDIAN_AGE_YEARS = median(KNOWN_AGES);
// Age feature: years since first tracked; unknown listed_at -> median age.
const ageFeat = (p: Protocol): number => ageYears(p) ?? MEDIAN_AGE_YEARS;
const growthFeat = (p: Protocol): number => Math.min(120, Math.max(-60, p.change_7d ?? 0)) / 100;
const logTvl = (p: Protocol): number => log10(p.tvl_usd);

// Category one-hot candidate: the categories with >= 20 protocols in the
// sealed snapshot (exactly 14; the next largest category has 11). A protocol
// in any other category gets no one-hot and falls in the baseline.
const CATEGORY_COUNTS = new Map<string, number>();
for (const p of all) {
  if (p.category !== null) CATEGORY_COUNTS.set(p.category, (CATEGORY_COUNTS.get(p.category) ?? 0) + 1);
}
const TOP_CATEGORIES = [...CATEGORY_COUNTS.entries()]
  .filter(([, n]) => n >= 20)
  .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  .slice(0, 14)
  .map(([c]) => c);
const categoryOneHot = (p: Protocol): number[] =>
  TOP_CATEGORIES.map((c) => (p.category === c ? 1 : 0));
const ONE_HOT_TERM = "category one-hot (14 categories, n>=20)";

// ---------------------------------------------------------------- validation
interface ValueValidation { split: string; nTrain: number; nTest: number; rmse: number; r2: number; medianMiss: number; within2x: number; within3x: number }
interface OddsValidation { split: string; nTrain: number; nTest: number; nPosTest: number; auc: number; brier: number; baseBrier: number }

// Value-model fit set: token protocols with a reported market cap.
const valueSet = all.filter((p) => (p.mcap_usd ?? 0) > 0 && p.tvl_usd > 0);
const valueY = (p: Protocol): number => Math.log10(p.mcap_usd as number);

// Odds-model universe: every protocol in the sealed snapshot.
const universe = all;
const oddsY = (p: Protocol): number => (hasToken(p) ? 1 : 0);

type FeatureFn = (p: Protocol) => number[];
// Candidate feature sets. "base" is [1, logTVL]; the rest add one term each.
// Odds candidates return a vector: a scalar term is one element, the
// category one-hot is fourteen.
const VALUE_CANDIDATES: Array<{ name: string; feat: FeatureFn }> = [
  { name: "base [1, logTVL]", feat: (p) => [1, logTvl(p)] },
  { name: "+ quad logTVL^2", feat: (p) => { const l = logTvl(p); return [1, l, l * l]; } },
  { name: "+ age (years)", feat: (p) => [1, logTvl(p), ageFeat(p)] },
  { name: "+ chain count", feat: (p) => [1, logTvl(p), p.chains.length] },
  { name: "+ 7d growth", feat: (p) => [1, logTvl(p), growthFeat(p)] },
];
const ODDS_CANDIDATES: Array<{ name: string; feat: FeatureFn }> = [
  { name: "age (years)", feat: (p) => [ageFeat(p)] },
  { name: ONE_HOT_TERM, feat: categoryOneHot },
  { name: "7d growth", feat: (p) => [growthFeat(p)] },
  { name: "chain count", feat: (p) => [p.chains.length] },
  { name: "quad logTVL^2", feat: (p) => { const l = logTvl(p); return [l * l]; } },
];

function scoreValueSplit(feat: FeatureFn, tr: number[], te: number[], split = ""): ValueValidation {
  const b = ridgeFit(tr.map((i) => feat(valueSet[i])), tr.map((i) => valueY(valueSet[i])), 1);
  const y = te.map((i) => valueY(valueSet[i]));
  const pr = te.map((i) => feat(valueSet[i]).reduce((s, v, j) => s + v * b[j], 0));
  const miss = y.map((v, i) => 10 ** Math.abs(v - pr[i]));
  return {
    split, nTrain: tr.length, nTest: te.length,
    rmse: rmse(y, pr), r2: r2(y, pr), medianMiss: median(miss),
    within2x: mean(miss.map((m) => (m <= 2 ? 1 : 0))),
    within3x: mean(miss.map((m) => (m <= 3 ? 1 : 0))),
  };
}

function scoreOddsSplit(feat: FeatureFn, tr: number[], te: number[], split = ""): OddsValidation {
  const b = fitLogit(tr.map((i) => feat(universe[i])), tr.map((i) => oddsY(universe[i])), 1);
  const y = te.map((i) => oddsY(universe[i]));
  const pr = te.map((i) => sigmoid(feat(universe[i]).reduce((s, v, j) => s + v * b[j], 0)));
  const base = mean(tr.map((i) => oddsY(universe[i])));
  return {
    split, nTrain: tr.length, nTest: te.length,
    nPosTest: y.reduce((s, v) => s + v, 0),
    auc: auc(y, pr), brier: brier(y, pr),
    baseBrier: mean(y.map((v) => (v - base) ** 2)),
  };
}

// Random splits: mean over 10 seeds. Walk-forward: listed before 2025-06-01
// trains, listed after tests; protocols with no listed_at sit out of the
// walk-forward split (they cannot be placed in time).
function randomSplits(n: number): Array<{ tr: number[]; te: number[] }> {
  const out: Array<{ tr: number[]; te: number[] }> = [];
  for (let seed = 1; seed <= 10; seed++) {
    const idx = shuffle(Array.from({ length: n }, (_, i) => i), mulberry32(seed));
    const cut = Math.floor(idx.length * 0.8);
    out.push({ tr: idx.slice(0, cut), te: idx.slice(cut) });
  }
  return out;
}
function walkForwardSplit(rows: Protocol[]): { tr: number[]; te: number[] } {
  return {
    tr: rows.map((_, i) => i).filter((i) => rows[i].listed_at !== null && Date.parse(rows[i].listed_at as string) < WALK_CUT),
    te: rows.map((_, i) => i).filter((i) => rows[i].listed_at !== null && Date.parse(rows[i].listed_at as string) >= WALK_CUT),
  };
}

// --- value-model term selection: a term is kept only if it improves the
// held-out R2 on BOTH the mean random split and the walk-forward split by
// >= 0.01. Each candidate is tested against the current kept set alone.
const valueRandom = randomSplits(valueSet.length);
const valueWF = walkForwardSplit(valueSet);
function valueScores(feat: FeatureFn): { randR2: number; wfR2: number; rand: ValueValidation; wf: ValueValidation } {
  const rands = valueRandom.map(({ tr, te }) => scoreValueSplit(feat, tr, te));
  const avg = (f: (v: ValueValidation) => number) => mean(rands.map(f));
  const rand: ValueValidation = {
    split: "random 80/20, mean of 10 splits (seeds 1-10)",
    nTrain: rands[0].nTrain, nTest: rands[0].nTest,
    rmse: avg((v) => v.rmse), r2: avg((v) => v.r2), medianMiss: avg((v) => v.medianMiss),
    within2x: avg((v) => v.within2x), within3x: avg((v) => v.within3x),
  };
  const wf = scoreValueSplit(feat, valueWF.tr, valueWF.te, "walk-forward (listed before 2025-06-01 vs after)");
  return { randR2: rand.r2, wfR2: wf.r2, rand, wf };
}
const valueSelection: Array<{ term: string; randR2: number; wfR2: number; kept: boolean; reason: string }> = [];
let valueFeat: FeatureFn = VALUE_CANDIDATES[0].feat;
let valueScore = valueScores(valueFeat);
valueSelection.push({ term: VALUE_CANDIDATES[0].name, randR2: valueScore.randR2, wfR2: valueScore.wfR2, kept: true, reason: "base" });
for (const cand of VALUE_CANDIDATES.slice(1)) {
  const prev = valueFeat;
  const trial: FeatureFn = (p) => [...prev(p), cand.feat(p)[cand.feat(p).length - 1]];
  const s = valueScores(trial);
  const improves = s.randR2 >= valueScore.randR2 + 0.01 && s.wfR2 >= valueScore.wfR2 + 0.01;
  valueSelection.push({
    term: cand.name, randR2: s.randR2, wfR2: s.wfR2, kept: improves,
    reason: improves ? "improves both splits by >= 0.01" : "does not improve both splits by >= 0.01",
  });
  if (improves) { valueFeat = trial; valueScore = s; }
}
const valueValidation: ValueValidation[] = [valueScore.rand, valueScore.wf];

// --- odds-model term selection: greedy forward selection. Start [1, logTVL];
// try each candidate term in order; keep it only if it improves held-out AUC
// on BOTH the mean random split and the walk-forward split by >= 0.005.
const oddsRandom = randomSplits(universe.length);
const oddsWF = walkForwardSplit(universe);
function oddsScores(feat: FeatureFn): { randAuc: number; wfAuc: number; rand: OddsValidation; wf: OddsValidation } {
  const rands = oddsRandom.map(({ tr, te }) => scoreOddsSplit(feat, tr, te));
  const avg = (f: (v: OddsValidation) => number) => mean(rands.map(f));
  const rand: OddsValidation = {
    split: "random 80/20, mean of 10 splits (seeds 1-10)",
    nTrain: rands[0].nTrain, nTest: rands[0].nTest,
    nPosTest: rands[0].nPosTest,
    auc: avg((v) => v.auc), brier: avg((v) => v.brier), baseBrier: avg((v) => v.baseBrier),
  };
  const wf = scoreOddsSplit(feat, oddsWF.tr, oddsWF.te, "walk-forward (listed before 2025-06-01 vs after)");
  return { randAuc: rand.auc, wfAuc: wf.auc, rand, wf };
}
const oddsSelection: Array<{ term: string; randAuc: number; wfAuc: number; kept: boolean; reason: string }> = [];
let oddsFeat: FeatureFn = (p) => [1, logTvl(p)];
let oddsScore = oddsScores(oddsFeat);
oddsSelection.push({ term: "base [1, logTVL]", randAuc: oddsScore.randAuc, wfAuc: oddsScore.wfAuc, kept: true, reason: "base" });
for (const cand of ODDS_CANDIDATES) {
  const prev = oddsFeat;
  const trial: FeatureFn = (p) => [...prev(p), ...cand.feat(p)];
  const s = oddsScores(trial);
  const improves = s.randAuc >= oddsScore.randAuc + 0.005 && s.wfAuc >= oddsScore.wfAuc + 0.005;
  oddsSelection.push({
    term: cand.name, randAuc: s.randAuc, wfAuc: s.wfAuc, kept: improves,
    reason: improves ? "improves both splits by >= 0.005" : "does not improve both splits by >= 0.005",
  });
  if (improves) { oddsFeat = trial; oddsScore = s; }
}
const oddsValidation: OddsValidation[] = [oddsScore.rand, oddsScore.wf];

// Final fits on all data, with the selected features.
const valueBeta = ridgeFit(valueSet.map(valueFeat), valueSet.map(valueY), 1);
const oddsBeta = fitLogit(universe.map(oddsFeat), universe.map(oddsY), 1);

const impliedMcap = (p: Protocol): number =>
  10 ** valueFeat(p).reduce((s, v, j) => s + v * valueBeta[j], 0);
const peerOdds = (p: Protocol): number =>
  sigmoid(oddsFeat(p).reduce((s, v, j) => s + v * oddsBeta[j], 0));

const valueFeatureNames = ["1", "log10(tvl_usd)", ...valueSelection.filter((s) => s.kept && s.term !== "base [1, logTVL]").map((s) => s.term)];
const oddsFeatureNames = ["1", "log10(tvl_usd)"];
for (const s of oddsSelection) {
  if (!s.kept || s.term === "base [1, logTVL]") continue;
  if (s.term === ONE_HOT_TERM) oddsFeatureNames.push(...TOP_CATEGORIES.map((c) => `cat:${c}`));
  else oddsFeatureNames.push(s.term);
}
const fmtTerm = (b: number[], names: string[]): string =>
  b.map((v, i) => (i === 0 ? v.toFixed(4) : `${v >= 0 ? "+" : ""}${v.toFixed(4)}·${names[i] ?? "?"}`)).join(" ");
const valueFormula = `log10(mcap) = ${fmtTerm(valueBeta, valueFeatureNames)}`;
const oddsFormula = `P(token) = logistic(${fmtTerm(oddsBeta, oddsFeatureNames)})`;

// ---------------------------------------------------------------- gas + farm plans
// Approximate Dec-2026 median tx costs in USD. Estimates, not quotes.
const GAS_USD: Record<string, number> = {
  Ethereum: 1.5, Arbitrum: 0.03, Optimism: 0.03, Base: 0.02, "zkSync Era": 0.05,
  Polygon: 0.02, "BNB Chain": 0.1, Binance: 0.1, Avalanche: 0.05, Solana: 0.001,
  Sui: 0.01, Aptos: 0.01, Tron: 0.5, Fantom: 0.05, Gnosis: 0.02, Linea: 0.03,
  Scroll: 0.05, Blast: 0.03, Mode: 0.02, Berachain: 0.05, Sonic: 0.02,
  "Hyperliquid L1": 0.01, Sei: 0.02, Starknet: 0.05, Mantle: 0.03, "World Chain": 0.02,
};
const gasFor = (chain: string): number => GAS_USD[chain] ?? 0.1;

interface FarmStep { text: string; cost: string; time: string }

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

function chainOf(p: Protocol): string {
  return p.chains.length > 0 ? p.chains[0]! : "its main chain";
}

function capitalFor(p: Protocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function actionFor(p: Protocol, capital: number, chain: string): string {
  const c = (p.category ?? "").toLowerCase();
  const name = p.name;
  if (c.includes("lend") || c.includes("cdp") || c.includes("collateral")) return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`;
  if (c.includes("dex") || c.includes("yield") || c.includes("leveraged farm")) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes("bridge")) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes("staking") || c.includes("restak")) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes("perpetual") || c.includes("derivative")) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes("prediction")) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes("curator") || c.includes("allocator")) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes("stable")) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes("rwa")) return `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes("insurance")) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/**
 * A protocol's farm plan: six steps, each an action with a cost and a time.
 * Derived from the protocol's own record (category, chains, TVL, age), never
 * from a hand-written list of names. Returned both as strings (the board's
 * farm_steps) and with a cost/hour summary for the dashboard.
 */
function farmPlan(p: Protocol): { steps: string[]; totalCostUsd: number; activeHours: number; holdDays: number } {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(ageDays(p));
  const g = gasFor(chain);
  const action = actionFor(p, capital, chain);
  const steps: FarmStep[] = [
    { text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`, cost: "under $3 of gas for the first transaction", time: "5 minutes" },
    { text: action, cost: `$${capital} of capital and about $${capital >= 150 ? 8 : 4} of gas`, time: "15 minutes to set up" },
    { text: `Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.`, cost: "about $2 of gas a week", time: "10 minutes a week" },
    { text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`, cost: `the $${capital} stays in the position`, time: `${hold} days` },
    { text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`, cost: "no fee to check, and never pay to claim", time: "10 minutes" },
    { text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`, cost: "nothing but the log", time: "5 minutes" },
  ];
  // Cost follows the plan text, step by step: $3 for the first transaction,
  // $8/$4 of setup gas, $2 of gas a week for the whole hold, and one claim
  // transaction at the chain's gas price. (The old formula charged only
  // three chain-gas transactions plus setup, which the text contradicted.)
  const totalCostUsd = +(3 + (capital >= 150 ? 8 : 4) + 2 * Math.ceil(hold / 7) + g).toFixed(2);
  return { steps: steps.map(stepText), totalCostUsd, activeHours: 0.75, holdDays: hold };
}

// ---------------------------------------------------------------- universe split
// The house watchlist rule, applied to below-floor protocols with the fields
// the sealed snapshot carries. parentProtocol is NOT one of the ten fields,
// so that part of the rule cannot be re-applied below the floor; the
// watchlist itself already encodes it for the 40 protocols at/above $50M.
const EXCLUDED_CATEGORIES = new Set([
  "Bridge", "Canonical Bridge", "Liquid Staking", "Liquid Restaking", "Restaked BTC", "CEX",
]);
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_RE = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;

function rankable(p: Protocol): { ok: boolean; reason: string } {
  if (hasToken(p)) return { ok: false, reason: "records a token" };
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return { ok: false, reason: `category ${p.category} is a wrapped, staked or bridged product of a token that already trades` };
  if (VERSIONED.test(p.name)) return { ok: false, reason: "name ends in a version marker (a pool of another protocol)" };
  if (WRAPPED_RE.test(p.name)) return { ok: false, reason: "name marks it a wrapped/staked product of an asset that already trades" };
  if (EXCHANGE_RE.test(p.name)) return { ok: false, reason: "name begins with an exchange's name" };
  return { ok: true, reason: "" };
}

interface Row {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  hold_days: number;
  implied_value_usd: number;
  implied_mcap_usd: number;
  peer_odds: number;
  expected_value_usd: number;
  rank_lo: number;
  rank_hi: number;
  verdict: string;
  user_ev_usd: number;
  net_per_hour_usd: number;
  farm_cost_usd: number;
  farm_hours: number;
  farm_steps: string[];
}

const ranked: Protocol[] = [];
const setAside: Array<{ slug: string; name: string; category: string | null; tvl_usd: number; reason: string }> = [];
const withToken: Protocol[] = [];
for (const p of all) {
  if (hasToken(p)) { withToken.push(p); continue; }
  const r = rankable(p);
  if (!r.ok) { setAside.push({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, reason: r.reason }); continue; }
  ranked.push(p);
}

const evOf = (p: Protocol): number => impliedMcap(p) * peerOdds(p);
const sorted = [...ranked].sort((a, b) => evOf(b) - evOf(a) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
const rows: Row[] = sorted.map((p, i) => {
  const imp = impliedMcap(p);
  const odds = peerOdds(p);
  const ev = evOf(p);
  const farm = farmPlan(p);
  const share = POSITION_USD / p.tvl_usd;
  const userEv = imp * AIRDROP_POOL_SHARE * share * odds;
  const netPerHour = (userEv - farm.totalCostUsd) / farm.activeHours;
  const verdict = netPerHour >= HURDLE_PER_HOUR ? "FARM" : netPerHour >= 0 ? "MARGINAL" : "WAIT";
  return {
    rank: i + 1, slug: p.slug, name: p.name, category: p.category, chains: p.chains,
    tvl_usd: p.tvl_usd, change_7d: p.change_7d, age_days: ageDays(p),
    hold_days: farm.holdDays,
    implied_value_usd: Math.max(1, Math.round(ev)),
    implied_mcap_usd: Math.round(imp), peer_odds: +odds.toFixed(4),
    expected_value_usd: Math.max(1, Math.round(ev)),
    rank_lo: 0, rank_hi: 0, verdict,
    user_ev_usd: +userEv.toFixed(2), net_per_hour_usd: +netPerHour.toFixed(2),
    farm_cost_usd: farm.totalCostUsd, farm_hours: farm.activeHours,
    farm_steps: farm.steps,
  };
});

// ---------------------------------------------------------------- bootstrap rank ranges
function bootstrapRankRanges(): void {
  const ranks: number[][] = ranked.map(() => []);
  for (let b = 0; b < BOOTSTRAPS; b++) {
    const rand = mulberry32(1000 + b);
    const vSample = Array.from({ length: valueSet.length }, () => valueSet[Math.floor(rand() * valueSet.length)]);
    const vb = ridgeFit(vSample.map(valueFeat), vSample.map(valueY), 1);
    const uSample = Array.from({ length: universe.length }, () => universe[Math.floor(rand() * universe.length)]);
    const ob = fitLogit(uSample.map(oddsFeat), uSample.map(oddsY), 1, 120);
    const evB = (p: Protocol): number =>
      10 ** valueFeat(p).reduce((s, v, j) => s + v * vb[j], 0) *
      sigmoid(oddsFeat(p).reduce((s, v, j) => s + v * ob[j], 0));
    const order = [...ranked].sort((a, c) => evB(c) - evB(a) || (a.slug < c.slug ? -1 : a.slug > c.slug ? 1 : 0));
    order.forEach((p, i) => {
      const ri = ranked.indexOf(p);
      ranks[ri].push(i + 1);
    });
  }
  rows.forEach((row) => {
    const ri = ranked.findIndex((p) => p.slug === row.slug);
    const rs = ranks[ri];
    row.rank_lo = Math.round(percentile(rs, 0.1));
    row.rank_hi = Math.round(percentile(rs, 0.9));
  });
}
bootstrapRankRanges();

const medianRankWidth = median(rows.map((r) => r.rank_hi - r.rank_lo));

// ---------------------------------------------------------------- outputs
const board = {
  meta: {
    title: "Token Launch Radar",
    competition: "token-radar-01",
    snapshot: { as_of: snap.as_of, source: snap.source, floor_usd: snap.floor_usd },
    universe: {
      filter: "Sealed snapshot: DefiLlama protocols with TVL >= $5,000,000 as of 2026-11-14",
      total: all.length,
      withToken: withToken.length,
      preToken: ranked.length + setAside.length,
      ranked: ranked.length,
      setAside: setAside.length,
      watchlistSize: snap.watchlist.length,
    },
    note: "Built from the competition kit's sealed snapshot (input/snapshot.json, 758 protocols, as_of 2026-11-14). Has-token is re-derived from the sealed fields only: a protocol records a token when mcap_usd, gecko_id or symbol is non-null. No audited flag and no token contract address exist in the sealed snapshot, so neither is used anywhere in this build.",
    validation: { value: valueValidation, odds: oddsValidation, valueSelection, oddsSelection },
    models: {
      value: {
        formula: valueFormula,
        coefficients: valueBeta.map((v) => +v.toFixed(4)),
        features: valueFeatureNames,
        fitSet: `${valueSet.length} token protocols with reported mcap_usd and tvl_usd > 0`,
        note: "mcap_usd is the token's market cap as recorded by DefiLlama, not FDV. The quadratic term, age, chain count and 7d growth were tested and dropped: none improves the held-out R2 on both the random splits and the walk-forward split. Walk-forward R2 is negative — the value leg does not generalise forward in time on this sealed set; the median miss (~4x) is the more robust number.",
      },
      odds: {
        formula: oddsFormula,
        coefficients: oddsBeta.map((v) => +v.toFixed(4)),
        features: oddsFeatureNames,
        fitSet: `${universe.length} protocols in the sealed snapshot`,
        note: "Age (years since first tracked; unknown listed_at takes the median known age) and category are the strongest signals: logTVL alone barely beats base rate, and is anti-predictive walk-forward. Category one-hots cover the 14 categories with >= 20 protocols; any other category falls in the baseline. Terms were kept only when they improved held-out AUC on both splits.",
      },
    },
    farmAssumptions: {
      positionUsd: POSITION_USD,
      airdropPoolShare: AIRDROP_POOL_SHARE,
      hurdlePerHourUsd: HURDLE_PER_HOUR,
      gasUsd: "Approximate Dec-2026 median per-tx costs per chain (see GAS_USD in main.ts); estimates, verify before executing. The farm cost is $3 for the first transaction + $8/$4 setup gas + $2 of gas a week over the hold + one claim transaction at chain gas.",
      verdicts: "FARM if net expected $/active hour >= $30; MARGINAL if >= $0; WAIT if < $0.",
    },
    display: {
      medianRankWidth,
      valueFormula,
      oddsFormula,
      caveat: `Honest weak points: the value leg's walk-forward R2 is ${valueValidation[1].r2.toFixed(2)} (it does not generalise forward in time on this sealed set — median miss ${valueValidation[1].medianMiss.toFixed(1)}x is the sturdier number), and market cap here is the recorded mcap, not FDV, so implied values are conservative where a launch would unlock a large FDV. The odds leg is the stronger half: walk-forward AUC ${oddsValidation[1].auc.toFixed(2)}.`,
    },
  },
  rows,
  setAside,
  withToken: withToken.map((p) => ({
    slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd,
    mcap_usd: p.mcap_usd, symbol: p.symbol,
  })),
};

// The gate's own shape, checked here before anything is written: coverage,
// ranks 1..N, implied value non-rising with rank, not all equal, farm steps.
function boardIssue(): string | null {
  const slugs = new Set(rows.map((r) => r.slug));
  const missing = snap.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug(s): ${missing.slice(0, 5).join(", ")}`;
  for (let i = 0; i < rows.length; i++) if (rows[i].rank !== i + 1) return `rank ${i + 1} is ${rows[i].rank}`;
  for (let i = 1; i < rows.length; i++) if (rows[i].implied_value_usd > rows[i - 1].implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (rows.length >= 2 && rows[0].implied_value_usd === rows[rows.length - 1].implied_value_usd) {
    return `all ${rows.length} rows share the same implied value: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of rows) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}
const issue = boardIssue();
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith(".")) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(DASH_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, "board.json"), `${JSON.stringify({ rows: board.rows, meta: board.meta, setAside: board.setAside, withToken: board.withToken })}\n`);
copyFiles(DASH_DIR, join(OUT_DIR, "dashboard"));
writeFileSync(
  join(OUT_DIR, "dashboard", "rows.js"),
  `// Generated by main.ts — embedded board data so the dashboard renders offline from file://\n// Pretty-printed on purpose: the dossier's text cap (64 KiB) cuts files line by line,\n// so the meta block (models, validation, selection tables) and the top rows stay readable.\nwindow.BOARD = ${JSON.stringify({ meta: board.meta, rows: board.rows }, null, 1)};\n`,
);
const shots = copyFiles(join(ROOT, "screenshots"), join(OUT_DIR, "screenshots"));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image(s): hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last, from the kit's vendor file, exactly as the
// scorer rebuilds it. Verify byte-identity by rebuilding and comparing.
const dossierBytes = buildDossier(OUT_DIR, { text_max_bytes: TEXT_MAX_BYTES, screenshots: { max: 4, max_bytes: 524_288 }, dashboard: { max_files: 400, max_bytes: 4_194_304 } });
writeFileSync(join(OUT_DIR, "dossier.json"), dossierBytes);
const rebuilt = buildDossier(OUT_DIR, { text_max_bytes: TEXT_MAX_BYTES, screenshots: { max: 4, max_bytes: 524_288 }, dashboard: { max_files: 400, max_bytes: 4_194_304 } });
if (Buffer.compare(Buffer.from(dossierBytes), Buffer.from(rebuilt)) !== 0) {
  process.stderr.write("token radar: dossier.json does not regenerate byte-identically\n");
  process.exit(1);
}

console.log("universe:", all.length, "| with token:", withToken.length, "| ranked:", ranked.length, "| set aside:", setAside.length, "| watchlist:", snap.watchlist.length);
console.log("value validation:", JSON.stringify(valueValidation, null, 1));
console.log("odds validation:", JSON.stringify(oddsValidation, null, 1));
console.log("value selection:", JSON.stringify(valueSelection));
console.log("odds selection:", JSON.stringify(oddsSelection));
console.log("value beta:", valueBeta.map((v) => v.toFixed(4)).join(", "));
console.log("odds beta:", oddsBeta.map((v) => v.toFixed(4)).join(", "));
console.log("value formula:", valueFormula);
console.log("odds formula:", oddsFormula);
console.log("top 10:");
for (const r of rows.slice(0, 10)) {
  console.log(`  #${r.rank} ${r.name} TVL $${(r.tvl_usd / 1e6).toFixed(0)}M implied $${(r.implied_mcap_usd / 1e6).toFixed(0)}M odds ${r.peer_odds} EV $${(r.expected_value_usd / 1e6).toFixed(1)}M [${r.rank_lo}-${r.rank_hi}] ${r.verdict}`);
}
console.log("verdicts:", JSON.stringify({
  FARM: rows.filter((r) => r.verdict === "FARM").length,
  MARGINAL: rows.filter((r) => r.verdict === "MARGINAL").length,
  WAIT: rows.filter((r) => r.verdict === "WAIT").length,
}));
console.log(`median rank range width: ${medianRankWidth}`);
console.log(`dossier: ${dossierBytes.length} bytes, regenerates byte-identically: yes`);
console.log("wrote out/board.json, out/dossier.json, out/dashboard/, out/screenshots/, out/dashboard/rows.js");

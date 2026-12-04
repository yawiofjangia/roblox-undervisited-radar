// Undervisited Radar — pick the small Roblox games most likely to cross
// 100,000 total visits within the 30 days after the snapshot.
//
// How the grader runs it: `node main.ts` with no arguments. One snapshot is
// mounted as /input/<id>.in (under the process driver the mounts are named
// by MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR) and the answer
// {"ranked": [...]} is expected at the matching /output/<id>.out. Explicit
// input/output paths may be passed as the two CLI arguments instead, and
// with no input directory at all the program falls back to stdin/stdout.
// Fully offline, no dependencies, deterministic: the same snapshot always
// produces the same answer.
//
// Method (the reasoning is written up in BUILD-STATUS.md):
//   1. Clean each game's daily series first: isolated one-day spikes are
//      replaced by their local median, so a single huge day — and the
//      fading tail after it — cannot pretend to be sustained growth.
//   2. Summarise every eligible game (< 25,000 visits) by a growth
//      profile: a smoothed recent level, the 14-day log trend, the trend
//      across the last few active days (a collapsing tail is a spike
//      dying, not a game growing), favorites share and session length as
//      noisy staying-power hints, age, and the distance left to 100k.
//   3. Take the week's temperature from the big games that can never be
//      picked: the median trend of their daily visits. Viral weeks warm
//      the whole platform, dead weeks cool it; in a freezing week nothing
//      breaks out and the only answer that scores is an empty list.
//   4. A frozen logistic model turns the profile into P(breakout). Its
//      weights were fitted on the kit's 12 practice snapshots (L2 = 1.0)
//      and are constants of the model, baked in below.
//   5. Size the answer from the expected number of breakouts: when few
//      are expected a wrong pick dilutes the score badly, so the list
//      stays short; when many are expected the full ten go out.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// ---------------------------------------------------------------------------
// The fitted logistic model: [weight, training mean, training scale] per
// feature. Each feature is standardised with its training statistics and
// the weighted sum is accumulated in the table's order, then squashed by
// the logistic function. Leave-one-snapshot-out validation of this exact
// model on the practice snapshots: 66/100 expected hidden points.
// ---------------------------------------------------------------------------
type Feature =
  | "lvl" | "trend" | "tail" | "fav" | "sess" | "lage"
  | "fresh" | "lvlFresh" | "trendOld" | "drift" | "lneed" | "lvlNeed";

const MODEL: Array<[Feature, number, number, number]> = [
  ["lvl", 1.018384, 4.652051, 1.497412],
  ["trend", 0.174022, 0.020976, 0.074506],
  ["tail", 0.353252, -0.005519, 0.127136],
  ["fav", 0.454644, 0.052326, 0.029316],
  ["sess", 0.348214, 1.384022, 0.755409],
  ["lage", 0.04228, 3.651685, 1.480906],
  ["fresh", 0.135635, 0.143656, 0.35074],
  ["lvlFresh", 0.007208, 0.839486, 2.086141],
  ["trendOld", 0.387001, 0.014783, 0.059949],
  ["drift", 0.808422, -0.001769, 0.018607],
  ["lneed", 0.202477, 11.446982, 0.071477],
  ["lvlNeed", 0.990052, -6.794931, 1.525644],
];
const BIAS = -6.021443;

// Below this week temperature the week is a no-breakout week: answer [].
const FREEZE_DRIFT = -0.018;
// Answer length by expected breakouts lam = sum of P: lam under the first
// edge -> 0 picks, then 2, then 5, then the full 10. The first edge sits
// at 1.0 (lowered from the original fit's 1.2): with one full breakout
// expected, two tickets already beat an empty answer on any week the
// drift guard has not frozen, and the guard is what protects the
// no-breakout weeks.
const LAM_EDGES = [1.0, 3, 6];
const LAM_PICKS = [0, 2, 5, 10];
const TARGET = 100000;
const ELIGIBLE_UNDER = 25000;

// ---------------------------------------------------------------------------
// Tiny deterministic numeric helpers.
// ---------------------------------------------------------------------------
function medianOf(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const half = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[half] : (s[half - 1] + s[half]) / 2;
}

function meanOf(xs: number[]): number {
  if (xs.length === 0) return 0;
  let total = 0;
  for (const x of xs) total += x;
  return total / xs.length;
}

// Least-squares line through (xs, ys); a flat x-range yields slope 0.
function fitLine(xs: number[], ys: number[]): { slope: number; base: number } {
  const mx = meanOf(xs);
  const my = meanOf(ys);
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxx += (xs[i] - mx) * (xs[i] - mx);
    sxy += (xs[i] - mx) * (ys[i] - my);
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  return { slope, base: my - slope * mx };
}

// Per-day log trend of a series, using the array positions of its positive
// entries as x. Fewer than two positive entries: no measurable trend.
function logSlope(series: number[]): number {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < series.length; i++) {
    if (series[i] > 0) {
      xs.push(i);
      ys.push(Math.log(series[i]));
    }
  }
  return xs.length < 2 ? 0 : fitLine(xs, ys).slope;
}

// Strip isolated one-day spikes, iterating to a fixpoint (max 3 passes).
// A positive day is a spike when it exceeds 4x the median of its +-3-day
// neighbours while that median is under 40% of the day itself. A genuine
// grower is safe: its neighbours are nearly as tall as the day, so the
// median is never that small next to it.
function stripSpikes(daily: number[]): number[] {
  const out = [...daily];
  for (let pass = 0; pass < 3; pass++) {
    let touched = false;
    for (let i = 0; i < out.length; i++) {
      const v = out[i];
      if (v <= 0) continue;
      const around: number[] = [];
      for (let j = Math.max(0, i - 3); j < Math.min(out.length, i + 4); j++) {
        if (j !== i) around.push(out[j]);
      }
      if (around.length === 0) continue;
      const m = medianOf(around);
      if (m > 0 && v > 4 * m && m < 0.4 * v) {
        out[i] = m;
        touched = true;
      }
    }
    if (!touched) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Snapshot shape and feature extraction.
// ---------------------------------------------------------------------------
interface GameRec {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

// Week temperature: median log trend of the big (never pickable) games.
// On the practice snapshots it separates the week kinds cleanly:
// no-breakout ~ -0.024, quiet ~ -0.01, normal ~ 0.00, viral ~ +0.026.
function weekDrift(games: GameRec[]): number {
  const slopes: number[] = [];
  for (const g of games) {
    if (g.visits < ELIGIBLE_UNDER) continue;
    const clean = stripSpikes(g.daily_visits);
    let active = 0;
    for (const v of clean) if (v > 0) active++;
    if (active >= 7) slopes.push(logSlope(clean));
  }
  return slopes.length > 0 ? medianOf(slopes) : 0;
}

function profileOf(g: GameRec, drift: number): Record<Feature, number> {
  const clean = stripSpikes(g.daily_visits);
  const actVals: number[] = [];
  const actPos: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] > 0) {
      actVals.push(clean[i]);
      actPos.push(i);
    }
  }
  // Recent level: mean of the last 3 active days; once 4+ active days
  // exist, use the value the log-linear trend predicts for the final day
  // instead — smoother and shrugs off single-day noise.
  let level = actVals.length > 0 ? meanOf(actVals.slice(-3)) : 0;
  if (actVals.length >= 4) {
    const fit = fitLine(actPos, actVals.map((v) => Math.log(v)));
    level = Math.exp(fit.base + fit.slope * (clean.length - 1));
  }
  // Sustained trend across the whole window. With only 2-3 active days
  // fall back to the endpoint slope between the first and last of them.
  // Clamped: one noisy series must not be able to dominate the model.
  let trend = 0;
  if (actVals.length >= 4) {
    trend = logSlope(clean);
  } else if (actVals.length >= 2) {
    const span = Math.max(1, actPos[actPos.length - 1] - actPos[0]);
    trend = (Math.log(actVals[actVals.length - 1]) - Math.log(actVals[0])) / span;
  }
  trend = Math.max(-0.05, Math.min(0.35, trend));
  // Tail trend over the last 5 active days (unit spacing): steeply
  // negative means a spike fading away, not a game on the rise. Five
  // days instead of the original four smooths the estimate — a single
  // noisy day moves a 5-point fit far less than a 4-point one.
  const tail =
    actVals.length >= 3
      ? Math.max(-0.8, Math.min(0.8, logSlope(actVals.slice(-5))))
      : 0;
  const fresh = g.days_since_release <= 5 ? 1 : 0;
  const need = Math.max(1, TARGET - g.visits);
  const lvl = Math.log(level + 1);
  return {
    lvl,
    trend,
    tail,
    fav: Math.min(0.15, g.favorites / Math.max(1, g.visits)),
    sess: Math.min(35, g.avg_session_min) / 10,
    lage: Math.log(g.days_since_release + 1),
    fresh,
    lvlFresh: lvl * fresh,
    trendOld: trend * (fresh === 1 ? 0 : 1),
    drift,
    lneed: Math.log(need),
    lvlNeed: lvl - Math.log(need),
  };
}

function breakoutProb(f: Record<Feature, number>): number {
  let z = BIAS;
  for (const [name, w, mu, sd] of MODEL) {
    z += (w * (f[name] - mu)) / sd;
  }
  const clamped = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-clamped));
}

// ---------------------------------------------------------------------------
// Answer length. Banded on lam = sum of P over the eligible games.
// A freezing week drift means no-breakout: empty list whatever lam says.
// A tiny snapshot (<= 3 eligible games, e.g. the brief's own example)
// takes its single best candidate when that candidate looks plausible.
// ---------------------------------------------------------------------------
function answerLength(probs: number[], nEligible: number, drift: number): number {
  if (nEligible <= 3) return probs.length > 0 && probs[0] >= 0.25 ? 1 : 0;
  if (drift < FREEZE_DRIFT) return 0;
  const lam = probs.reduce((a, b) => a + b, 0);
  let picks = LAM_PICKS[0];
  for (let i = 0; i < LAM_EDGES.length; i++) {
    if (lam >= LAM_EDGES[i]) picks = LAM_PICKS[i + 1];
  }
  return Math.min(picks, 10);
}

// ---------------------------------------------------------------------------
// I/O plumbing.
// ---------------------------------------------------------------------------
function caseFiles(): { input: string | null; output: string | null } {
  const args = process.argv.slice(2);
  if (args.length >= 2) return { input: args[0], output: args[1] };
  const inDir =
    process.env.MAKEFUN_INPUT_DIR ?? process.env.RADAR_INPUT_DIR ?? "/input";
  const outDir =
    process.env.MAKEFUN_OUTPUT_DIR ?? process.env.RADAR_OUTPUT_DIR ?? "/output";
  try {
    const inputs = readdirSync(inDir)
      .filter((name) => name.endsWith(".in"))
      .sort();
    if (inputs.length > 0) {
      const stem = basename(inputs[0]).replace(/\.in$/, "");
      return { input: join(inDir, inputs[0]), output: join(outDir, `${stem}.out`) };
    }
  } catch {
    // No readable input directory: fall through to stdin/stdout.
  }
  return { input: null, output: null };
}

function sendAnswer(output: string | null, ranked: string[]): void {
  const text = JSON.stringify({ ranked });
  if (output === null) {
    process.stdout.write(text);
    return;
  }
  const dir = dirname(output);
  if (dir && dir !== ".") {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      /* best effort; the write below surfaces any real problem */
    }
  }
  writeFileSync(output, text);
}

function run(): void {
  const { input, output } = caseFiles();
  let raw: string;
  try {
    raw = input !== null ? readFileSync(input, "utf8") : readFileSync(0, "utf8");
  } catch {
    // An unreadable snapshot still deserves a valid (empty) answer.
    try {
      sendAnswer(output, []);
    } catch {
      /* nothing more to do */
    }
    return;
  }
  let parsed: { games?: GameRec[] } = {};
  try {
    parsed = JSON.parse(raw) as { games?: GameRec[] };
  } catch {
    parsed = {};
  }
  const games: GameRec[] = Array.isArray(parsed.games) ? parsed.games : [];
  const drift = weekDrift(games);
  const rankedAll: Array<{ p: number; id: string }> = [];
  for (const g of games) {
    if (!(g.visits < ELIGIBLE_UNDER)) continue;
    rankedAll.push({ p: breakoutProb(profileOf(g, drift)), id: String(g.id) });
  }
  // Highest probability first; ascending id breaks ties deterministically.
  rankedAll.sort((a, b) => {
    if (b.p !== a.p) return b.p - a.p;
    return a.id < b.id ? -1 : 1;
  });
  const count = answerLength(
    rankedAll.map((r) => r.p),
    rankedAll.length,
    drift,
  );
  sendAnswer(output, rankedAll.slice(0, count).map((r) => r.id));
}

run();

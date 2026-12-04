// Undervisited Radar: rank the Roblox games most likely to pass 100,000 visits
// within 30 days of the snapshot. Offline, deterministic, no network.
//
// Contract (kit RULES.txt): the grader runs `node main.ts` with no arguments.
// The snapshot is read from /input/<id>.in (the single *.in file there) and the
// answer {"ranked": [...]} is written to /output/<id>.out. For local testing the
// program also accepts `node main.ts <input> <output>`, or the env vars
// RADAR_INPUT_DIR / RADAR_OUTPUT_DIR, or stdin/stdout as a last resort.
//
// Method (see CRITERIA.md and BUILD-STATUS.md for the full reasoning):
//   1. Despike each game's 14 daily counts: one-day spikes (and their fading
//      tails) are replaced by the local median, so a spike cannot masquerade
//      as growth.
//   2. Per game: recent level, 14-day log-slope (sustained growth), short slope
//      over the last 4 non-zero days (a steeply falling tail means a spike
//      fading, not growth), favorites share and session length (noisy "staying
//      power"), age, and how many visits are still needed to reach 100k.
//      The level is the value the log-linear trend of the despiked series
//      predicts for the last day — a smoothed level, robust to daily noise.
//   3. Week temperature: the median log-slope of the big (ineligible) games'
//      daily visits. Viral weeks drift up, quiet weeks drift down, and weeks
//      where nothing breaks out drift down hardest (below -0.018 on every
//      practice snapshot). It enters the model as a feature, and a deeply
//      negative drift forces an empty list — the only way to pass a
//      no-breakout week, where any pick scores 0.
//   4. A logistic model (weights fitted on the kit's 12 practice snapshots)
//      gives P(breakout) per eligible game; games are ranked by P.
//   5. List length is banded on lam = sum of P (the expected number of
//      breakouts): lam < 1.2 -> 0 picks; lam < 3 -> 2; lam < 6 -> 5; else 10.
//      Short lists in quiet weeks (a wrong pick dilutes the score hard when
//      only 2-4 games break out), full lists in viral weeks (the denominator
//      is capped at 10, so every extra candidate is a free lottery ticket).
//      Tiny snapshots (<= 3 eligible games, e.g. the brief's example) fall
//      back to taking the single best candidate when it looks plausible.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";

// ---------------------------------------------------------------------------
// Logistic model. Weights fitted on the 12 practice snapshots with L2 = 1.0
// (see BUILD-STATUS.md). Features are standardised with the training
// means/scales below, which are constants of the fitted model, not of the
// input snapshot. Leave-one-snapshot-out validation of this exact model:
// 66/100 expected hidden points (full fit: 66/100).
// ---------------------------------------------------------------------------
const FEATS = [
  "logL", "slope", "short", "fav", "sess", "logAge",
  "is_new", "logL_new", "slope_old", "drift", "logNeed", "logLNeed",
] as const;

const WEIGHTS: Record<string, number> = {
  logL: 1.018384, slope: 0.174022, short: 0.353252, fav: 0.454644,
  sess: 0.348214, logAge: 0.04228, is_new: 0.135635, logL_new: 0.007208,
  slope_old: 0.387001, drift: 0.808422, logNeed: 0.202477, logLNeed: 0.990052,
};
const BIAS = -6.021443;
const MU: Record<string, number> = {
  logL: 4.652051, slope: 0.020976, short: -0.005519, fav: 0.052326,
  sess: 1.384022, logAge: 3.651685, is_new: 0.143656, logL_new: 0.839486,
  slope_old: 0.014783, drift: -0.001769, logNeed: 11.446982,
  logLNeed: -6.794931,
};
const SD: Record<string, number> = {
  logL: 1.497412, slope: 0.074506, short: 0.127136, fav: 0.029316,
  sess: 0.755409, logAge: 1.480906, is_new: 0.35074, logL_new: 2.086141,
  slope_old: 0.059949, drift: 0.018607, logNeed: 0.071477,
  logLNeed: 1.525644,
};

// A week whose big games drift below this is a no-breakout week: output [].
const DRIFT_EMPTY = -0.018;
// Band edges on lam = sum of P (expected breakouts): [0, 1.2) -> 0 picks,
// [1.2, 3) -> 2, [3, 6) -> 5, [6, inf) -> 10.
const BAND_EDGES = [1.2, 3, 6];
const BAND_PICKS = [0, 2, 5, 10];

// ---------------------------------------------------------------------------
// Small numeric helpers (no dependencies, deterministic).
// ---------------------------------------------------------------------------
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

// Log-linear slope per day over values > 0, using their positions in the array.
function logSlope(vals: number[]): number {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] > 0) pts.push([i, Math.log(vals[i])]);
  }
  if (pts.length < 2) return 0;
  const mx = mean(pts.map((p) => p[0]));
  const my = mean(pts.map((p) => p[1]));
  let den = 0;
  let num = 0;
  for (const [x, y] of pts) {
    den += (x - mx) * (x - mx);
    num += (x - mx) * (y - my);
  }
  return den === 0 ? 0 : num / den;
}

// Replace isolated one-day spikes with the local median, iterated to a fixpoint.
// A day counts as a spike when it is > 4x the median of its +-3-day neighbours
// and that median is < 40% of it (so genuine steep growth is never clipped:
// a grower's neighbours are nearly as high as the day itself).
function despike(daily: number[]): number[] {
  const out = [...daily];
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (let i = 0; i < out.length; i++) {
      const v = out[i];
      if (v <= 0) continue;
      const lo = Math.max(0, i - 3);
      const hi = Math.min(out.length, i + 4);
      const neigh: number[] = [];
      for (let j = lo; j < hi; j++) if (j !== i) neigh.push(out[j]);
      if (neigh.length === 0) continue;
      const m = median(neigh);
      if (m > 0 && v > 4 * m && m < 0.4 * v) {
        out[i] = m;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Feature extraction.
// ---------------------------------------------------------------------------
interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

function weekDrift(games: Game[]): number {
  const slopes: number[] = [];
  for (const g of games) {
    if (g.visits < 25000) continue;
    const d = despike(g.daily_visits);
    if (d.filter((v) => v > 0).length >= 7) slopes.push(logSlope(d));
  }
  return slopes.length > 0 ? median(slopes) : 0;
}

function features(g: Game, drift: number): Record<string, number> {
  const d = despike(g.daily_visits);
  const nz: number[] = [];
  const nzIdx: number[] = [];
  for (let i = 0; i < d.length; i++) {
    if (d[i] > 0) {
      nz.push(d[i]);
      nzIdx.push(i);
    }
  }
  // Level: mean of the last 3 non-zero days, replaced by the value the
  // log-linear trend predicts for the last day once 4+ days exist (smoother).
  let level = nz.length > 0 ? mean(nz.slice(-3)) : 0;
  if (nz.length >= 4) {
    const mx = mean(nzIdx);
    const my = mean(nz.map((v) => Math.log(v)));
    let den = 0;
    let num = 0;
    for (let k = 0; k < nz.length; k++) {
      den += (nzIdx[k] - mx) * (nzIdx[k] - mx);
      num += (nzIdx[k] - mx) * (Math.log(nz[k]) - my);
    }
    if (den !== 0) {
      const sl = num / den;
      level = Math.exp(my + sl * (d.length - 1 - mx));
    }
  }
  let slope = 0;
  if (nz.length >= 4) {
    slope = logSlope(d);
  } else if (nz.length >= 2) {
    slope =
      (Math.log(nz[nz.length - 1]) - Math.log(nz[0])) /
      Math.max(1, nzIdx[nzIdx.length - 1] - nzIdx[0]);
  }
  slope = Math.max(-0.05, Math.min(0.35, slope));
  const short =
    nz.length >= 3
      ? Math.max(-0.8, Math.min(0.8, logSlope(nz.slice(-4))))
      : 0;
  const age = g.days_since_release;
  const isNew = age <= 5 ? 1 : 0;
  const need = Math.max(1, 100000 - g.visits);
  const logL = Math.log(level + 1);
  return {
    logL,
    slope,
    short,
    fav: Math.min(0.15, g.favorites / Math.max(1, g.visits)),
    sess: Math.min(35, g.avg_session_min) / 10,
    logAge: Math.log(age + 1),
    is_new: isNew,
    logL_new: logL * isNew,
    slope_old: slope * (isNew ? 0 : 1),
    drift,
    logNeed: Math.log(need),
    logLNeed: logL - Math.log(need),
  };
}

function breakoutProb(f: Record<string, number>): number {
  let z = BIAS;
  for (const k of FEATS) {
    z += WEIGHTS[k] * ((f[k] - MU[k]) / SD[k]);
  }
  const zz = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-zz));
}

// ---------------------------------------------------------------------------
// List-length choice: banded on lam = sum of P (expected breakouts).
// A deeply negative week drift means a no-breakout week -> empty list.
// ---------------------------------------------------------------------------
function chooseLength(ps: number[], nElig: number, drift: number): number {
  if (nElig <= 3) return ps.length > 0 && ps[0] >= 0.25 ? 1 : 0;
  if (drift < DRIFT_EMPTY) return 0;
  const lam = ps.reduce((a, b) => a + b, 0);
  let band = 0;
  for (let i = 0; i < BAND_EDGES.length; i++) {
    if (lam >= BAND_EDGES[i]) band = i + 1;
  }
  return Math.min(BAND_PICKS[band], 10);
}

// ---------------------------------------------------------------------------
// I/O: find the input file, write the answer file.
// ---------------------------------------------------------------------------
function resolvePaths(): { input: string | null; output: string | null } {
  const argv = process.argv.slice(2);
  if (argv.length >= 2) return { input: argv[0], output: argv[1] };
  // The grader mounts the case at /input/<id>.in and expects the answer at
  // /output/<id>.out; under its process driver those mounts are named by
  // MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR instead. (RADAR_* are local-test
  // overrides with the same meaning.)
  const inDir =
    process.env.MAKEFUN_INPUT_DIR ?? process.env.RADAR_INPUT_DIR ?? "/input";
  const outDir =
    process.env.MAKEFUN_OUTPUT_DIR ?? process.env.RADAR_OUTPUT_DIR ?? "/output";
  try {
    const ins = readdirSync(inDir)
      .filter((f) => f.endsWith(".in"))
      .sort();
    if (ins.length > 0) {
      const id = basename(ins[0]).replace(/\.in$/, "");
      return { input: join(inDir, ins[0]), output: join(outDir, `${id}.out`) };
    }
  } catch {
    // fall through to stdin/stdout
  }
  return { input: null, output: null };
}

function writeAnswer(output: string | null, ranked: string[]): void {
  const answer = JSON.stringify({ ranked });
  if (output !== null) {
    const dir = output.replace(/\/[^/]*$/, "");
    if (dir) {
      try {
        mkdirSync(dir, { recursive: true });
      } catch {
        /* ignore */
      }
    }
    writeFileSync(output, answer);
  } else {
    process.stdout.write(answer);
  }
}

function main(): void {
  const { input, output } = resolvePaths();
  let raw: string;
  try {
    raw = input !== null ? readFileSync(input, "utf8") : readFileSync(0, "utf8");
  } catch {
    // Cannot read the snapshot: an empty list is still a valid answer.
    try {
      writeAnswer(output, []);
    } catch {
      /* ignore */
    }
    return;
  }
  let snap: { games?: Game[] };
  try {
    snap = JSON.parse(raw);
  } catch {
    snap = { games: [] };
  }
  const games: Game[] = Array.isArray(snap.games) ? snap.games : [];
  const drift = weekDrift(games);
  const scored: Array<{ p: number; id: string }> = [];
  for (const g of games) {
    if (!(g.visits < 25000)) continue;
    const p = breakoutProb(features(g, drift));
    scored.push({ p, id: String(g.id) });
  }
  // Rank by P desc; id asc breaks ties deterministically.
  scored.sort((a, b) => (b.p - a.p !== 0 ? b.p - a.p : a.id < b.id ? -1 : 1));
  const ps = scored.map((s) => s.p);
  const L = chooseLength(ps, scored.length, drift);
  const ranked = scored.slice(0, L).map((s) => s.id);
  writeAnswer(output, ranked);
}

main();

// Undervisited Radar — rank the Roblox games most likely to pass 100,000
// visits within 30 days of the snapshot. Offline, deterministic, no network.
//
// How it runs (kit RULES.txt): the grader executes `node main.ts` with no
// arguments. It reads the single snapshot file from /input/<id>.in and wants
// {"ranked": [...]} written to /output/<id>.out. The program also accepts
// explicit input/output paths on the command line, MAKEFUN_INPUT_DIR /
// MAKEFUN_OUTPUT_DIR (the process driver's mounts), RADAR_* overrides for
// local testing, and stdin/stdout when no input directory exists.
//
// Ranking idea (full reasoning in CRITERIA.md / BUILD-STATUS.md):
//   * One-day spikes are stripped out first, so a spike and its fading tail
//     cannot pretend to be growth.
//   * Each game gets a sustained-growth profile: a smoothed recent level, a
//     14-day log trend, a short trend over the last few non-zero days (a
//     collapsing tail means a spike dying, not a game growing), plus the
//     noisy "staying power" hints — favorites share and session length —
//     and how far the game still is from 100k visits.
//   * The week's temperature is the median trend of the big games that can
//     never be picked. Viral weeks warm the whole platform; dead weeks cool
//     it. A very cold week means nothing will break out, so the answer is
//     an empty list — the only answer that scores on such a week.
//   * A logistic model turns the profile into P(breakout). Its weights were
//     fitted on the kit's 12 practice snapshots and are frozen constants.
//   * How many ids to emit depends on the expected number of breakouts:
//     few expected means a short list (a wrong pick hurts most when only
//     two or three games break out); many expected means the full ten.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";

// ---------------------------------------------------------------------------
// Fitted logistic model. The weights below were fitted on the kit's 12
// practice snapshots with L2 = 1.0; the means/scales standardise each feature
// with the training set's statistics. They are constants of the fitted model,
// not of the input snapshot, so they are baked into the source.
// Leave-one-snapshot-out validation of this exact model: 66/100 expected
// hidden points (full fit: 66/100). See BUILD-STATUS.md.
// ---------------------------------------------------------------------------
type FeatureName =
  | "logL" | "slope" | "short" | "fav" | "sess" | "logAge"
  | "is_new" | "logL_new" | "slope_old" | "drift" | "logNeed" | "logLNeed";

// [feature, weight, training mean, training scale], in the order the
// original fit summed them.
const MODEL: Array<[FeatureName, number, number, number]> = [
  ["logL", 1.018384, 4.652051, 1.497412],
  ["slope", 0.174022, 0.020976, 0.074506],
  ["short", 0.353252, -0.005519, 0.127136],
  ["fav", 0.454644, 0.052326, 0.029316],
  ["sess", 0.348214, 1.384022, 0.755409],
  ["logAge", 0.04228, 3.651685, 1.480906],
  ["is_new", 0.135635, 0.143656, 0.35074],
  ["logL_new", 0.007208, 0.839486, 2.086141],
  ["slope_old", 0.387001, 0.014783, 0.059949],
  ["drift", 0.808422, -0.001769, 0.018607],
  ["logNeed", 0.202477, 11.446982, 0.071477],
  ["logLNeed", 0.990052, -6.794931, 1.525644],
];
const MODEL_BIAS = -6.021443;

// A week whose big games drift below this is a no-breakout week: output [].
const DRIFT_EMPTY = -0.018;
// Band edges on lam = sum of P (expected breakouts): [0, 1.2) -> 0 picks,
// [1.2, 3) -> 2, [3, 6) -> 5, [6, inf) -> 10.
const BAND_EDGES = [1.2, 3, 6];
const BAND_PICKS = [0, 2, 5, 10];

// ---------------------------------------------------------------------------
// Small numeric helpers (no dependencies, deterministic).
// ---------------------------------------------------------------------------
function midValue(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function avg(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

// Ordinary least squares on (x, y) points; returns slope and intercept.
function linFit(xs: number[], ys: number[]): { slope: number; at0: number } {
  const mx = avg(xs);
  const my = avg(ys);
  let den = 0;
  let num = 0;
  for (let i = 0; i < xs.length; i++) {
    den += (xs[i] - mx) * (xs[i] - mx);
    num += (xs[i] - mx) * (ys[i] - my);
  }
  const slope = den === 0 ? 0 : num / den;
  return { slope, at0: my - slope * mx };
}

// Log-linear trend per day over the positive entries of `vals`, using each
// entry's position in the array as its x coordinate. Fewer than two positive
// entries means no measurable trend.
function logTrendSlope(vals: number[]): number {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] > 0) {
      xs.push(i);
      ys.push(Math.log(vals[i]));
    }
  }
  if (xs.length < 2) return 0;
  return linFit(xs, ys).slope;
}

// Replace isolated one-day spikes with the local median, iterated to a
// fixpoint (at most three passes). A day counts as a spike when it is more
// than 4x the median of its +-3-day neighbours and that median is under
// 40% of it — so genuine steep growth is never clipped, because a grower's
// neighbours are nearly as high as the day itself.
function removeSpikes(daily: number[]): number[] {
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
      const m = midValue(neigh);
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

// Week temperature: the median log-trend of the big (ineligible) games' daily
// visits. On the practice snapshots it separates the four week kinds cleanly
// — no-breakout ≈ -0.024, quiet ≈ -0.01, normal ≈ 0.00, viral ≈ +0.026.
function weekTemperature(games: Game[]): number {
  const slopes: number[] = [];
  for (const g of games) {
    if (g.visits < 25000) continue;
    const d = removeSpikes(g.daily_visits);
    if (d.filter((v) => v > 0).length >= 7) slopes.push(logTrendSlope(d));
  }
  return slopes.length > 0 ? midValue(slopes) : 0;
}

function scoreFeatures(g: Game, drift: number): Record<FeatureName, number> {
  const d = removeSpikes(g.daily_visits);
  const nz: number[] = [];
  const nzIdx: number[] = [];
  for (let i = 0; i < d.length; i++) {
    if (d[i] > 0) {
      nz.push(d[i]);
      nzIdx.push(i);
    }
  }
  // Level: the mean of the last 3 non-zero days, upgraded to the value the
  // log-linear trend predicts for the last day once 4+ days exist (smoother
  // and robust to daily noise).
  let level = nz.length > 0 ? avg(nz.slice(-3)) : 0;
  if (nz.length >= 4) {
    const fit = linFit(nzIdx, nz.map((v) => Math.log(v)));
    level = Math.exp(fit.at0 + fit.slope * (d.length - 1));
  }
  // Sustained 14-day trend; with only 2-3 non-zero days, fall back to the
  // endpoint slope. Clamped so one noisy series cannot dominate the model.
  let slope = 0;
  if (nz.length >= 4) {
    slope = logTrendSlope(d);
  } else if (nz.length >= 2) {
    slope =
      (Math.log(nz[nz.length - 1]) - Math.log(nz[0])) /
      Math.max(1, nzIdx[nzIdx.length - 1] - nzIdx[0]);
  }
  slope = Math.max(-0.05, Math.min(0.35, slope));
  // Short trend over the last 4 non-zero days (unit spacing): a steeply
  // falling tail means a spike fading, not growth.
  const short =
    nz.length >= 3
      ? Math.max(-0.8, Math.min(0.8, logTrendSlope(nz.slice(-4))))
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

function breakoutChance(f: Record<FeatureName, number>): number {
  let z = MODEL_BIAS;
  for (const [key, w, mu, sd] of MODEL) {
    z += w * ((f[key] - mu) / sd);
  }
  const zz = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-zz));
}

// ---------------------------------------------------------------------------
// List-length choice: banded on lam = sum of P (expected breakouts).
// A deeply negative week drift means a no-breakout week -> empty list.
// Tiny snapshots (<= 3 eligible games) take the single best candidate when
// it looks plausible.
// ---------------------------------------------------------------------------
function pickCount(ps: number[], nElig: number, drift: number): number {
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
function locateFiles(): { input: string | null; output: string | null } {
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

function emitAnswer(output: string | null, ranked: string[]): void {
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
  const { input, output } = locateFiles();
  let raw: string;
  try {
    raw = input !== null ? readFileSync(input, "utf8") : readFileSync(0, "utf8");
  } catch {
    // Cannot read the snapshot: an empty list is still a valid answer.
    try {
      emitAnswer(output, []);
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
  const drift = weekTemperature(games);
  const scored: Array<{ p: number; id: string }> = [];
  for (const g of games) {
    if (!(g.visits < 25000)) continue;
    const p = breakoutChance(scoreFeatures(g, drift));
    scored.push({ p, id: String(g.id) });
  }
  // Rank by P desc; id asc breaks ties deterministically.
  scored.sort((a, b) => (b.p - a.p !== 0 ? b.p - a.p : a.id < b.id ? -1 : 1));
  const ps = scored.map((s) => s.p);
  const L = pickCount(ps, scored.length, drift);
  const ranked = scored.slice(0, L).map((s) => s.id);
  emitAnswer(output, ranked);
}

main();

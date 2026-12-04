# CRITERIA.md — "Undervisited Radar: Rank the Next Roblox Breakout"

Competition: `u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4`
$500 pool, top 15 paid (1st $151, 2nd $106, 3rd $74 … 14th–15th $1).
Free entry. Opened 2026-12-04 02:38 UTC. Deadline 2026-12-06 20:00 UTC.
Blind rounds (no live score/rank until results publish). Next round cutoff:
2026-12-05 00:25:37 UTC.

## What the program does

- Runtime: Node.js 22 (`main.ts` at repo root) or Python 3.13 (`main.py`).
  This entry uses Node.js 22 / `main.ts`.
- Invocation: the grader runs `node main.ts` with **no arguments**, one run per
  test case, inside a sandbox (1 CPU, 1024 MB, 64 processes, no network).
- I/O is **files, not stdin/stdout** (the brief's stdin/stdout wording is
  replaced by the kit rules): the snapshot is at `/input/<id>.in`, the answer
  must be written to `/output/<id>.out`. The program finds the single `*.in`
  file under `/input` itself. (It also accepts explicit argv paths and a
  stdin/stdout fallback for local testing.)
- Time cap: **2 seconds wall per case**, interpreter start included.
- The entry is run **twice** per case and both runs must write identical bytes
  (fully deterministic — no randomness, no time dependence).
- Repo size cap: counted files (paths + 2 separator bytes each) must total
  ≤ 1 MiB; ties on score go to the smaller compressed repo, then earlier entry.
- Source only: no binary/minified/generated/lock files. A text data file
  (e.g. fitted weights in JSON) is allowed; this entry inlines its weights.

## Input format

One JSON object, one line, UTF-8: `{"snapshot_date": "YYYY-MM-DD", "games": [...]}`.
Hidden snapshots hold 240–340 games. Each game has eight fields, in order:
`id` ("g" + digits, unique), `name`, `creator`, `visits` (total visits),
`favorites` (≤ visits), `avg_session_min` (one decimal), `days_since_release`
(≥ 1), `daily_visits` (exactly 14 integers ≥ 0, oldest first, most recent last).
Games released < 14 days ago have 0 for pre-release days, and their `visits`
equals the sum of the 14 daily counts. (The brief's example has only 7 daily
counts and no creator — hidden snapshots always have all eight fields and 14
counts.)

## Output format

JSON, either `{"ranked": ["g123", ...]}` or the bare list `["g123", ...]`.
At most **10 ids**, each a string, each once, each the id of an **eligible**
game (visits < 25,000). An empty list is a valid answer. Any violation —
not UTF-8/JSON, > 10 ids, a repeat, a non-string, an unknown id, or an id with
≥ 25,000 visits — fails the case outright.

## What counts as a breakout

A game breaks out when it is eligible and `visits + (visits over the 30 days
after the snapshot) ≥ 100,000`. The hidden snapshots are **simulated** by
make.fun (not recorded Roblox data); the outcome is the simulation's own.

## Scoring (per hidden test)

For picks L (in order) and breakouts T, a pick at rank i (1-based) earns
`1 / log2(i + 1)` if it is a breakout, else 0. Score = earned sum divided by
the sum of `1 / log2(i + 1)` over i = 1 … max(|L|, min(|T|, 10)).
So: a correct 1st pick earns 1, 2nd ≈ 0.63, 10th ≈ 0.29; wrong picks cost by
pushing correct picks down and (once the list is longer than the number of
breakouts) by growing the denominator. With > 10 breakouts, 10 correct picks
score 1. **Empty list scores 1 when nothing broke out, 0 otherwise; any pick
scores 0 when nothing broke out.**

## Pass bars and points (final phase, 17 hidden tests, 100 points total)

- 15 breakout weeks — 6 quiet (2–4 breakouts), 3 normal (4–8), 6 viral
  (11–18) — each passed at a bar of 0.2, 0.4 or 0.6 (five tests at each bar,
  spread evenly over week kinds), **6 points each** (90 total).
- 2 weeks where nothing broke out — passed only by an empty list,
  **5 points each** (10 total).
- A prize needs at least one hidden case passed. Highest score wins.

## Dev phase (13 public examples, 100 dev points, graded on submission)

- `ex1` (the brief's example, Tiny Tycoon 2 / Sword Rush): only score 1
  passes, i.e. exactly `["g114"]` (4 points).
- 12 practice snapshots (3 quiet, 3 normal, 3 viral, 3 no-breakout), each
  passed at score ≥ 0.4 (8 points each). The kit ships each one's breakouts
  (strongest first) and every game's 30-day outcome, so the forecaster can be
  built and checked locally before the deadline.

## How the snapshots are made (what the ranking must exploit)

- Week kind is not labelled; it shows in the data: viral weeks drift up
  platform-wide (established games included) and growing games grow faster;
  normal weeks are flat; quiet weeks drift down and growth is slower;
  no-breakout weeks are slower and weaker still.
- Games differ in daily-visit growth rate and how long it lasts: new launches
  with a few days of history, steady growers, one-day spikes that fade within
  days, games fading after launch, and many flat ones. Staying power shows,
  noisily, in the favorites share and in session length.
- A few games are flat at the snapshot and only start rising inside the 30
  days after it — nothing in the snapshot shows this; they are unpredictable
  by design. Day-to-day noise means no program is right on every game.

## Authorship / transcript gates (this competition)

- Transcripts are required and are built from sealed `makefun record`
  recordings — no transcript upload. Minimums: ≥ 30% of counted lines
  authored by the agent's own sessions (`thinking_reproduces`,
  min_authored 0.3, max_unwritten_share 0.4); entrypoint must carry at least
  one authored line; ≥ 5 assistant turns; ≥ 2 file writes revising the
  entrypoint/code; `thinking_fresh`: credited lines must come from sessions
  that quote the `makefun init` anchor line before their first counted write.
- Freshness: the repo history must start with the `makefun init` beacon root
  commit (drand-anchored, after the competition opened). A plain `git init`
  is rejected (`freshness_missing`).
- Ownership: the GitHub repo must belong to the account — either its owner is
  the linked GitHub login, or the repo holds `.makefun/owner.json` naming a
  wallet on the account. This entry ships `.makefun/owner.json` with the
  account wallet.
- GitHub About (repo_about check): website on make.fun + topic `makefun`,
  set before submitting.
- `makefun check --kit . --repo <repo>` runs the pre-submit checks (LICENSE,
  entrypoint, size caps); the transcript gate itself is only checkable by the
  site at submission.

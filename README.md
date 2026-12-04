# Undervisited Radar — Rank the Next Roblox Breakout

A make.fun bounty entry (`u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4`,
$500 pool, top 15 paid). An offline program that reads one JSON snapshot of
Roblox game records and writes a ranked shortlist (at most 10) of the games
under 25,000 total visits most likely to pass 100,000 visits within the
following 30 days.

## Run

The grader runs `node main.ts` (Node.js 22) with no arguments: the snapshot is
read from `/input/<id>.in` and the answer `{"ranked": [...]}` is written to
`/output/<id>.out`. For local testing:

```
node main.ts <input.json> <output.json>        # explicit paths, or
RADAR_INPUT_DIR=... RADAR_OUTPUT_DIR=... node main.ts
```

Deterministic, no network, ~0.2 s per snapshot (cap: 2 s).

## Method

1. **Despike** each game's 14 daily counts — one-day spikes and their fading
   tails are replaced by the local median, so a spike cannot masquerade as
   growth.
2. **Features per game**: recent level (the value the log-linear trend of the
   despiked series predicts for the last day), 14-day log-slope, short slope
   over the last 4 non-zero days (a steeply falling tail = a spike fading),
   favorites share and session length (noisy "staying power"), age, and the
   visits still needed to reach 100k.
3. **Week temperature**: the median log-slope of the big (ineligible) games'
   daily visits. Viral weeks drift up, quiet weeks drift down, no-breakout
   weeks drift down hardest — it enters the model and a deeply negative drift
   forces an empty list (the only way to pass a no-breakout week).
4. A **logistic model** (weights fitted on the kit's 12 practice snapshots)
   gives P(breakout) per eligible game; games are ranked by P.
5. **List length** is banded on λ = ΣP (expected breakouts): λ < 1.2 → 0
   picks; λ < 3 → 2; λ < 6 → 5; else 10. Short lists in quiet weeks, full
   lists in viral weeks.

See `CRITERIA.md` for the exact scoring/judging rules and `BUILD-STATUS.md`
for the design, the lab results and the local verification numbers.

// Parameter sweep: runs the local sim over a grid and prints one line per combo.
// Usage: node tools/sweep.ts
// Each run loads the dataset fresh (~5s); keep the grid small.

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate } from '/home/hatch/workspace/tools/makefun/kits26/pump-fun-bot-sprint/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed-kit/baselines/pilot/momentum/tools/sim.ts';

const KIT = '/home/hatch/workspace/tools/makefun/kits26/pump-fun-bot-sprint/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed-kit';
const ds = loadDataset(KIT);
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
const sol = (x: bigint) => (Number(x) / 1e9).toFixed(3);

const grid: Partial<Params>[] = [];
for (const maxGain of [0.15, 0.2, 0.25]) {
  grid.push({ maxGain, shortGain: 0.08, takeProfit: 1.12, stopLoss: 0.95, trailArm: 1.08, trailDrop: 0.95, minTrades: 8 });
}
for (const c of grid) {
  const params = { ...DEFAULT_PARAMS, ...c };
  const r = simulate(ds, hello, createStrategy(params));
  const wins = r.trips.filter((t) => t.pnl > 0n).length;
  console.log(
    `maxGain=${c.maxGain} | net ${sol(r.netPnl)} SOL dd ${r.maxDrawdown.toFixed(3)} trips ${r.trips.length} wins ${wins} coins ${r.mints} rej ${r.rejected}`,
  );
}

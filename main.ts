// Pump.fun Paper Sprint entry: graduation-zone momentum (+8% take-profit,
// -30% stop) with guardrail probes for the 20-coin round-trip floor.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the protocol shim is the kit SDK vendored byte for byte in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

export const STRATEGY_NAME = 'graduation-zone-momentum';

await runBot(createStrategy());

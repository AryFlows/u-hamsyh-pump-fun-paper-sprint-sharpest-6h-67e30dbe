// Pump.fun Paper Sprint entry: graduation-zone momentum with guardrail probes.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the protocol shim is the kit SDK vendored byte for byte in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());

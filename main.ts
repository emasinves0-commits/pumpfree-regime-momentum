// Regime-Gated Selective Momentum with Completion Ride — pump.fun paper sprint entry.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the wire
// protocol in the vendored SDK shim (vendor/agentfun-bot.ts, the kit's sdk/ts file).

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

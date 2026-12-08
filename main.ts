import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, CONFIG } from './strategy.ts';

const strategy = createStrategy(CONFIG);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});

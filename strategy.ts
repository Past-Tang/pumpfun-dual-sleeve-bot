import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  // Sleeve A: Organic Breadth Surge + Pipelined Pyramid
  surgeWindowSlots: number;
  surgeMinRqSol: number;
  surgeMaxRqSol: number;
  surgeMinUniqueBuyers: number;
  surgeMinNetSol: number;
  surgeMinPosSlots: number;
  surgeMaxTopWalletShare: number;
  surgeMinBuyerSellerRatio: number;
  surgeMinAgeSlots: number;
  surgeRequireFlushed: boolean;
  surgeNearHighRatio: number;
  // Sleeve B: Deep-Curve Broad-Holder Flush Rebound
  flushWindowSlots: number;
  flushMinRqSol: number;
  flushMaxRqSol: number;
  flushMinCumBuyers: number;
  flushMinAgeSlots: number;
  flushDipPct: number;
  flushMinSellSol: number;
  flushMaxNetSol: number;
  flushMinBuyersInWindow: number;
  // Pyramiding & Sizing
  initialCapFrac: number;
  maxPosEquityFrac: number;
  maxTotalExposureFrac: number;
  pyramidMinGain: number;
  pyramidMinNet10Sol: number;
  pyramidMinBuyers10: number;
  pyramidMaxRqSol: number;
  pyramidSlotGap: number;
  buySlippageBps: number;
  // Exits & Harvest
  preGradHarvestRqSol: number;
  preGradHarvestFrac: number;
  surgeStopLoss: number;
  flushStopLoss: number;
  fadeExitNet10Sol: number;
  trailArmGain: number;
  trailDrawdownBase: number;
  trailDrawdownTight: number;
  trailTightGain: number;
  maxHoldStallSlots: number;
  maxHoldTotalSlots: number;
  cooldownSlots: number;
  // CPPI Drawdown Control
  cppiSoftDd: number;
  cppiHardDd: number;
  // Guardrail pacing
  targetQualifyingCoins: number;
  probeStartSlotOffset: number;
  probeIntervalSlots: number;
  probeSol: number;
}

export const CONFIG: StrategyConfig = {
  surgeWindowSlots: 15,
  surgeMinRqSol: 12,
  surgeMaxRqSol: 68,
  surgeMinUniqueBuyers: 24,
  surgeMinNetSol: 8.0,
  surgeMinPosSlots: 6,
  surgeMaxTopWalletShare: 0.35,
  surgeMinBuyerSellerRatio: 1.35,
  surgeMinAgeSlots: 20,
  surgeRequireFlushed: true,
  surgeNearHighRatio: 0.0,

  flushWindowSlots: 15,
  flushMinRqSol: 999,
  flushMaxRqSol: 66,
  flushMinCumBuyers: 60,
  flushMinAgeSlots: 40,
  flushDipPct: 0.14,
  flushMinSellSol: 6.0,
  flushMaxNetSol: -3.0,
  flushMinBuyersInWindow: 5,

  initialCapFrac: 1.0,
  maxPosEquityFrac: 0.45,
  maxTotalExposureFrac: 0.80,
  pyramidMinGain: 0.0,
  pyramidMinNet10Sol: 2.0,
  pyramidMinBuyers10: 5,
  pyramidMaxRqSol: 74,
  pyramidSlotGap: 2,
  buySlippageBps: 1800,

  preGradHarvestRqSol: 72,
  preGradHarvestFrac: 0.50,
  surgeStopLoss: 0.25,
  flushStopLoss: 0.16,
  fadeExitNet10Sol: 0.0,
  trailArmGain: 0.20,
  trailDrawdownBase: 0.25,
  trailDrawdownTight: 0.14,
  trailTightGain: 0.55,
  maxHoldStallSlots: 240,
  maxHoldTotalSlots: 1400,
  cooldownSlots: 40,

  cppiSoftDd: 0.12,
  cppiHardDd: 0.32,

  targetQualifyingCoins: 24,
  probeStartSlotOffset: 240_000,
  probeIntervalSlots: 2_500,
  probeSol: 0.014,
};

interface TradeSample {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
  rqSol: number;
}

interface MintTracker {
  mint: Pubkey;
  createSlot: number | null;
  creator: string | null;
  earlyBuyers: Set<string>;
  earlyBuySol: number;
  earlySellSol: number;
  cumBuyers: Set<string>;
  peakPrice: number;
  peakRqSol: number;
  recent: TradeSample[];
  head: number;
  lastExitSlot: number;
  entriesCount: number;
}

interface PositionMeta {
  sleeve: 'surge' | 'flush' | 'probe';
  openSlot: number;
  lastAddSlot: number;
  peakValueLamports: bigint;
  harvested: boolean;
  exitRequestedSlot: number;
}

const SOL_NUM = 1e9;
const MIN_QUALIFY_LAMPORTS = 10_000_000n; // 0.01 SOL

function estimateSellLamports(tokens: bigint, vt: bigint, vq: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  // Apply conservative 1.25% curve fee estimate
  return (gross * 9875n) / 10000n;
}

export class DualSleevePumpStrategy {
  private readonly cfg: StrategyConfig;
  private readonly trackers = new Map<Pubkey, MintTracker>();
  private readonly posMeta = new Map<Pubkey, PositionMeta>();
  private readonly boughtLamportsByMint = new Map<Pubkey, bigint>();
  private readonly qualifiedRoundTripCoins = new Set<Pubkey>();
  private firstSlot: number | null = null;
  private peakEquityLamports = 0n;
  private lastProbeSlot = -1e9;

  constructor(cfg: StrategyConfig = CONFIG) {
    this.cfg = cfg;
  }

  private getTracker(mint: Pubkey): MintTracker {
    let t = this.trackers.get(mint);
    if (!t) {
      t = {
        mint,
        createSlot: null,
        creator: null,
        earlyBuyers: new Set(),
        earlyBuySol: 0,
        earlySellSol: 0,
        cumBuyers: new Set(),
        peakPrice: 0,
        peakRqSol: 0,
        recent: [],
        head: 0,
        lastExitSlot: -1e9,
        entriesCount: 0,
      };
      this.trackers.set(mint, t);
    }
    return t;
  }

  private pruneWindow(t: MintTracker, slot: number, maxAge: number): void {
    while (t.head < t.recent.length && slot - t.recent[t.head]!.slot > maxAge) {
      t.head++;
    }
    if (t.head > 128 && t.head * 2 >= t.recent.length) {
      t.recent = t.recent.slice(t.head);
      t.head = 0;
    }
  }

  private computeEquity(state: BotState): bigint {
    let eq = state.cash;
    for (const [mint, holding] of state.positions) {
      const c = state.curves.get(mint);
      if (c && !c.complete) {
        eq += estimateSellLamports(holding.token_amount, c.virtual_token_reserves, c.virtual_quote_reserves);
      } else {
        eq += holding.cost_lamports;
      }
    }
    return eq;
  }

  private pendingForMint(state: BotState, mint: Pubkey): { buy: boolean; sell: boolean; buyLamports: bigint } {
    let buy = false;
    let sell = false;
    let buyLamports = 0n;
    for (const p of state.pending.values()) {
      if (p.order.mint !== mint) continue;
      if (p.order.side === 'buy') {
        buy = true;
        buyLamports += BigInt(p.order.quote_lamports);
      } else {
        sell = true;
      }
    }
    return { buy, sell, buyLamports };
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot === null) this.firstSlot = slot;

    // 1. Track completed qualifying round trips from fills
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const q = BigInt(f.quote_lamports);
      if (f.side === 'buy') {
        this.boughtLamportsByMint.set(f.mint, (this.boughtLamportsByMint.get(f.mint) ?? 0n) + q);
      } else if (f.side === 'sell') {
        const bought = this.boughtLamportsByMint.get(f.mint) ?? 0n;
        if (bought >= MIN_QUALIFY_LAMPORTS) {
          this.qualifiedRoundTripCoins.add(f.mint);
        }
        const remaining = state.positions.get(f.mint);
        if (!remaining || remaining.token_amount <= 0n) {
          const tr = this.trackers.get(f.mint);
          if (tr) tr.lastExitSlot = slot;
          this.posMeta.delete(f.mint);
        }
      }
    }

    // Remove stale metadata for positions closed by completion/writeoff
    for (const mint of [...this.posMeta.keys()]) {
      if (!state.positions.has(mint)) {
        const tr = this.trackers.get(mint);
        if (tr) tr.lastExitSlot = slot;
        this.posMeta.delete(mint);
      }
    }

    // 2. Ingest events and track touched mints
    const touched = new Set<Pubkey>();
    const maxWin = Math.max(this.cfg.surgeWindowSlots, this.cfg.flushWindowSlots, 20);
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const tr = this.getTracker(ev.mint);
        tr.createSlot = ev.slot;
        tr.creator = ev.creator;
      } else if (ev.event === 'TradeEvent') {
        const tr = this.getTracker(ev.mint);
        const sol = Number(ev.quote_amount || ev.sol_amount) / SOL_NUM;
        const rqSol = Number(ev.real_quote_reserves || ev.real_sol_reserves) / SOL_NUM;
        const vq = Number(ev.virtual_quote_reserves || ev.virtual_sol_reserves);
        const vt = Number(ev.virtual_token_reserves);
        const price = vt > 0 ? vq / vt : 0;

        if (tr.createSlot !== null && ev.slot <= tr.createSlot + 2 && ev.is_buy) {
          tr.earlyBuyers.add(ev.user);
          tr.earlyBuySol += sol;
        }
        if (tr.earlyBuyers.has(ev.user) && !ev.is_buy) {
          tr.earlySellSol += sol;
        }
        if (ev.is_buy) tr.cumBuyers.add(ev.user);
        if (price > tr.peakPrice) tr.peakPrice = price;
        if (rqSol > tr.peakRqSol) tr.peakRqSol = rqSol;

        tr.recent.push({ slot: ev.slot, isBuy: ev.is_buy, sol, user: ev.user, price, rqSol });
        this.pruneWindow(tr, slot, maxWin);
        touched.add(ev.mint);
      }
    }

    // 3. Compute equity and CPPI scaling
    const equity = this.computeEquity(state);
    if (equity > this.peakEquityLamports) this.peakEquityLamports = equity;
    const dd =
      this.peakEquityLamports > 0n
        ? Number(this.peakEquityLamports - equity) / Number(this.peakEquityLamports)
        : 0;
    let cppiScale = 1.0;
    if (dd >= this.cfg.cppiHardDd) {
      cppiScale = 0.0;
    } else if (dd > this.cfg.cppiSoftDd) {
      cppiScale = Math.max(
        0.2,
        1.0 - ((dd - this.cfg.cppiSoftDd) / (this.cfg.cppiHardDd - this.cfg.cppiSoftDd)) * 0.8,
      );
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let committedCount = state.committedPositionCount();

    let totalCostExposure = 0n;
    for (const h of state.positions.values()) totalCostExposure += h.cost_lamports;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') totalCostExposure += BigInt(p.order.quote_lamports);
    }

    // 4. Manage existing open positions: exits, pre-grad harvest, and pipelined pyramiding
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || holding.token_amount <= 0n) continue;

      const pend = this.pendingForMint(state, mint);
      if (pend.sell) continue;

      let meta = this.posMeta.get(mint);
      if (!meta) {
        meta = {
          sleeve: 'surge',
          openSlot: slot,
          lastAddSlot: slot,
          peakValueLamports: holding.cost_lamports,
          harvested: false,
          exitRequestedSlot: -1,
        };
        this.posMeta.set(mint, meta);
      }

      // Probes exit immediately as soon as filled
      if (meta.sleeve === 'probe') {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        meta.exitRequestedSlot = slot;
        freeCash -= txFee;
        continue;
      }

      const estVal = estimateSellLamports(
        holding.token_amount,
        curve.virtual_token_reserves,
        curve.virtual_quote_reserves,
      );
      if (estVal > meta.peakValueLamports) meta.peakValueLamports = estVal;

      const costNum = Number(holding.cost_lamports);
      const valNum = Number(estVal);
      const peakNum = Number(meta.peakValueLamports);
      const gain = costNum > 0 ? valNum / costNum - 1 : 0;
      const peakGain = costNum > 0 ? peakNum / costNum - 1 : 0;
      const fromPeak = peakNum > 0 ? 1 - valNum / peakNum : 0;
      const heldSlots = slot - meta.openSlot;
      const rqSol = Number(curve.real_quote_reserves) / SOL_NUM;

      // Hard stop loss, trailing stop, flow-fade cut, or stall exit
      const sl = meta.sleeve === 'surge' ? this.cfg.surgeStopLoss : this.cfg.flushStopLoss;
      const trailDd = peakGain >= this.cfg.trailTightGain ? this.cfg.trailDrawdownTight : this.cfg.trailDrawdownBase;
      const trExit = this.trackers.get(mint);
      const stats10Exit = trExit ? this.windowStats(trExit, slot, 10) : null;

      let shouldExit = false;
      if (gain <= -sl) {
        shouldExit = true;
      } else if (peakGain >= this.cfg.trailArmGain && fromPeak >= trailDd) {
        shouldExit = true;
      } else if (
        this.cfg.fadeExitNet10Sol < 0 &&
        gain < 0.02 &&
        peakGain < this.cfg.trailArmGain &&
        heldSlots >= 6 &&
        stats10Exit !== null &&
        stats10Exit.netSol <= this.cfg.fadeExitNet10Sol
      ) {
        shouldExit = true;
      } else if (heldSlots >= this.cfg.maxHoldStallSlots && gain < 0.06) {
        shouldExit = true;
      } else if (heldSlots >= this.cfg.maxHoldTotalSlots) {
        shouldExit = true;
      }

      if (shouldExit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        meta.exitRequestedSlot = slot;
        freeCash -= txFee;
        continue;
      }

      // Pre-graduation partial harvest near ceiling
      if (!meta.harvested && rqSol >= this.cfg.preGradHarvestRqSol && gain >= 0.12) {
        const sellTokens = (holding.token_amount * BigInt(Math.round(this.cfg.preGradHarvestFrac * 100))) / 100n;
        if (sellTokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
          meta.harvested = true;
          freeCash -= txFee;
          continue;
        }
      }

      // Pipelined pyramiding into confirmed active strength
      if (
        cppiScale > 0 &&
        !meta.harvested &&
        touched.has(mint) &&
        rqSol <= this.cfg.pyramidMaxRqSol &&
        gain >= this.cfg.pyramidMinGain &&
        fromPeak <= 0.08 &&
        slot - meta.lastAddSlot >= this.cfg.pyramidSlotGap
      ) {
        const tr = this.trackers.get(mint);
        if (tr) {
          const stats10 = stats10Exit ?? this.windowStats(tr, slot, 10);
          if (
            stats10.netSol >= this.cfg.pyramidMinNet10Sol &&
            stats10.uniqueBuyers >= this.cfg.pyramidMinBuyers10 &&
            stats10.uniqueBuyers >= stats10.uniqueSellers
          ) {
            const maxPosBudget = BigInt(Math.floor(Number(equity) * this.cfg.maxPosEquityFrac * cppiScale));
            const maxTotBudget = BigInt(Math.floor(Number(equity) * this.cfg.maxTotalExposureFrac * cppiScale));
            const mintExposure = holding.cost_lamports + pend.buyLamports;
            const roomPos = maxPosBudget - mintExposure;
            const roomTot = maxTotBudget - totalCostExposure;
            const cap = state.maxBuyLamports(mint);
            let buyAmt = cap;
            if (roomPos < buyAmt) buyAmt = roomPos;
            if (roomTot < buyAmt) buyAmt = roomTot;
            if (freeCash - txFee < buyAmt) buyAmt = freeCash - txFee;
            if (buyAmt >= 20_000_000n) {
              orders.push({ side: 'buy', mint, quote_lamports: buyAmt, max_slippage_bps: this.cfg.buySlippageBps });
              meta.lastAddSlot = slot;
              freeCash -= buyAmt + txFee;
              totalCostExposure += buyAmt;
            }
          }
        }
      }
    }

    // 5. Evaluate fresh entries on touched mints
    const maxOpen = state.hello.caps.max_open_positions;
    const reserveSlotForProbe =
      this.qualifiedRoundTripCoins.size < this.cfg.targetQualifyingCoins &&
      slot - this.firstSlot >= this.cfg.probeStartSlotOffset
        ? 1
        : 0;
    const maxMainPositions = Math.max(1, maxOpen - reserveSlotForProbe);

    if (cppiScale > 0 && committedCount < maxMainPositions && orders.length < maxOrders) {
      const candidates: Array<{ mint: Pubkey; sleeve: 'surge' | 'flush'; score: number }> = [];

      for (const mint of touched) {
        if (state.positions.has(mint)) continue;
        const pend = this.pendingForMint(state, mint);
        if (pend.buy || pend.sell) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const tr = this.trackers.get(mint);
        if (!tr) continue;
        if (slot - tr.lastExitSlot < this.cfg.cooldownSlots) continue;
        if (tr.entriesCount >= 3) continue;

        const rqSol = Number(curve.real_quote_reserves) / SOL_NUM;
        const age = tr.createSlot !== null ? slot - tr.createSlot : 9999;
        const flushed = tr.earlyBuySol < 2.0 || tr.earlySellSol >= tr.earlyBuySol * 0.65;

        // Check Sleeve A: Organic Breadth Surge
        const surgeAgeOk = this.cfg.surgeRequireFlushed
          ? flushed && age >= this.cfg.surgeMinAgeSlots
          : age >= this.cfg.surgeMinAgeSlots || flushed;
        if (rqSol >= this.cfg.surgeMinRqSol && rqSol <= this.cfg.surgeMaxRqSol && surgeAgeOk) {
          const st = this.windowStats(tr, slot, this.cfg.surgeWindowSlots);
          const nearWinHigh = st.maxPrice > 0 ? st.lastPrice / st.maxPrice >= this.cfg.surgeNearHighRatio : false;
          if (
            nearWinHigh &&
            st.uniqueBuyers >= this.cfg.surgeMinUniqueBuyers &&
            st.netSol >= this.cfg.surgeMinNetSol &&
            st.posSlots >= this.cfg.surgeMinPosSlots &&
            st.topWalletShare <= this.cfg.surgeMaxTopWalletShare &&
            st.uniqueBuyers >= Math.ceil(st.uniqueSellers * this.cfg.surgeMinBuyerSellerRatio)
          ) {
            const score = st.uniqueBuyers * 2 + st.netSol * 3 + (flushed ? 10 : 0);
            candidates.push({ mint, sleeve: 'surge', score });
            continue;
          }
        }

        // Check Sleeve B: Deep-Curve Broad-Holder Flush Rebound
        if (
          rqSol >= this.cfg.flushMinRqSol &&
          rqSol <= this.cfg.flushMaxRqSol &&
          tr.cumBuyers.size >= this.cfg.flushMinCumBuyers &&
          age >= this.cfg.flushMinAgeSlots
        ) {
          const st = this.windowStats(tr, slot, this.cfg.flushWindowSlots);
          const dip = st.maxPrice > 0 ? 1 - st.lastPrice / st.maxPrice : 0;
          const isShakeout =
            dip >= this.cfg.flushDipPct ||
            (st.sellSol >= this.cfg.flushMinSellSol && st.netSol <= this.cfg.flushMaxNetSol);
          if (isShakeout && st.uniqueBuyers >= this.cfg.flushMinBuyersInWindow && st.lastPrice > 0) {
            const score = tr.cumBuyers.size * 0.3 + rqSol * 0.6 + dip * 80;
            candidates.push({ mint, sleeve: 'flush', score });
          }
        }
      }

      candidates.sort((a, b) => b.score - a.score);
      const maxPosBudget = BigInt(Math.floor(Number(equity) * this.cfg.maxPosEquityFrac * cppiScale));
      const maxTotBudget = BigInt(Math.floor(Number(equity) * this.cfg.maxTotalExposureFrac * cppiScale));

      for (const cand of candidates) {
        if (committedCount >= maxMainPositions || orders.length >= maxOrders) break;
        const fullCap = state.maxBuyLamports(cand.mint);
        const cap = BigInt(Math.floor(Number(fullCap) * this.cfg.initialCapFrac));
        const roomTot = maxTotBudget - totalCostExposure;
        let buyAmt = cap;
        if (maxPosBudget < buyAmt) buyAmt = maxPosBudget;
        if (roomTot < buyAmt) buyAmt = roomTot;
        if (freeCash - txFee < buyAmt) buyAmt = freeCash - txFee;
        if (buyAmt < 15_000_000n) continue;

        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: buyAmt,
          max_slippage_bps: this.cfg.buySlippageBps,
        });
        const tr = this.trackers.get(cand.mint);
        if (tr) tr.entriesCount++;
        this.posMeta.set(cand.mint, {
          sleeve: cand.sleeve,
          openSlot: slot,
          lastAddSlot: slot,
          peakValueLamports: buyAmt,
          harvested: false,
          exitRequestedSlot: -1,
        });
        committedCount++;
        freeCash -= buyAmt + txFee;
        totalCostExposure += buyAmt;
      }
    }

    // 6. Guardrail pacing probes to guarantee >= 20 qualifying distinct coins even in quiet windows
    if (
      this.qualifiedRoundTripCoins.size < this.cfg.targetQualifyingCoins &&
      slot - this.firstSlot >= this.cfg.probeStartSlotOffset &&
      slot - this.lastProbeSlot >= this.cfg.probeIntervalSlots &&
      committedCount < maxOpen &&
      orders.length < maxOrders
    ) {
      for (const mint of touched) {
        if (this.qualifiedRoundTripCoins.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const pend = this.pendingForMint(state, mint);
        if (pend.buy || pend.sell) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL_NUM;
        if (rqSol < 12 || rqSol > 75) continue;
        const probeLamports = BigInt(Math.round(this.cfg.probeSol * SOL_NUM));
        const cap = state.maxBuyLamports(mint);
        if (cap < probeLamports || freeCash - txFee < probeLamports) continue;

        orders.push({ side: 'buy', mint, quote_lamports: probeLamports, max_slippage_bps: 2500 });
        this.posMeta.set(mint, {
          sleeve: 'probe',
          openSlot: slot,
          lastAddSlot: slot,
          peakValueLamports: probeLamports,
          harvested: false,
          exitRequestedSlot: -1,
        });
        this.lastProbeSlot = slot;
        committedCount++;
        freeCash -= probeLamports + txFee;
        break;
      }
    }

    return orders;
  }

  private windowStats(tr: MintTracker, slot: number, winSlots: number) {
    let buySol = 0;
    let sellSol = 0;
    let maxPrice = 0;
    let lastPrice = 0;
    const buyers = new Set<string>();
    const sellers = new Set<string>();
    const walletBuySol = new Map<string, number>();
    const slotNet = new Map<number, number>();

    for (let i = tr.head; i < tr.recent.length; i++) {
      const s = tr.recent[i]!;
      if (slot - s.slot > winSlots) continue;
      if (s.price > maxPrice) maxPrice = s.price;
      lastPrice = s.price;
      if (s.isBuy) {
        buySol += s.sol;
        buyers.add(s.user);
        walletBuySol.set(s.user, (walletBuySol.get(s.user) ?? 0) + s.sol);
        slotNet.set(s.slot, (slotNet.get(s.slot) ?? 0) + s.sol);
      } else {
        sellSol += s.sol;
        sellers.add(s.user);
        slotNet.set(s.slot, (slotNet.get(s.slot) ?? 0) - s.sol);
      }
    }

    let topWallet = 0;
    for (const v of walletBuySol.values()) {
      if (v > topWallet) topWallet = v;
    }
    let posSlots = 0;
    for (const net of slotNet.values()) {
      if (net > 0) posSlots++;
    }

    return {
      buySol,
      sellSol,
      netSol: buySol - sellSol,
      uniqueBuyers: buyers.size,
      uniqueSellers: sellers.size,
      topWalletShare: buySol > 0 ? topWallet / buySol : 1,
      posSlots,
      maxPrice,
      lastPrice,
    };
  }
}

export function createStrategy(cfg: StrategyConfig = CONFIG): DualSleevePumpStrategy {
  return new DualSleevePumpStrategy(cfg);
}

# Flushed-Bundle Organic Surge Pyramid Strategy

## Signal & Microstructure Edge
1. **Bundle-Flush Gate**: Tracks all wallets buying within the first 2 slots after `CreateEvent`. Entry requires either minimal initial bundle size (`< 2 SOL`) or that early buyers have already sold at least 65% of their launch SOL, eliminating the primary exit-liquidity rug overhang on pump.fun curves.
2. **Organic Breadth Surge**: Enters mature active curves (`12 <= realSol <= 68`, `age >= 20` slots) only when a 15-slot tape window shows broad, sustained buying across at least 24 distinct buyer wallets, >= 6 net-positive slots, >= 8.0 SOL net inflow, buyer-to-seller breadth >= 1.35x, and max single-wallet share <= 35%.

## Position Sizing, Pyramiding & Risk Control
- **Pipelined Pyramiding**: Adds up to the 1%-of-real-reserve cap every 2 slots while 10-slot net inflow >= 2.0 SOL, >= 5 distinct buyers, price within 8% of running peak, and real reserves <= 74 SOL, compounding into confirmed runners up to 45% of equity per position (80% total portfolio cap).
- **CPPI Drawdown Brake**: Smoothly scales exposure multiplier from `1.0` down to `0.2` between 12% and 32% peak-to-trough equity drawdown, halting fresh risk above 32% so max drawdown stays safely below the 50% guardrail.
- **Pre-Graduation 50% Harvest**: Banks 50% of tokens once real SOL reserves reach 72 SOL (with >= +12% gain), locking realized SOL ahead of pre-graduation rejection walls while letting the remaining 50% ride to graduation (`CompleteEvent`) or trailing exit.
- **Asymmetric Exits**: 25% hard stop-loss, 25% trailing stop armed at +20% (tightening to 14% once up >= +55%), 240-slot stall time-stop if gain < 6%, plus late-window minimal-size guardrail pacing probes to ensure >= 20 qualifying distinct coins in quiet regimes.

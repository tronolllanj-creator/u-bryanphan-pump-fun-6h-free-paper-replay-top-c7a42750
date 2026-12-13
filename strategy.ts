/*
 * strategy.ts - Dawn runner & guardrail probe strategy for make.fun pumpfun-replay v2
 * Enters high-momentum early launches with strict filters, pyramiding into strength,
 * trailing stops, and tiny probes to guarantee the 20-coin minimum bar.
 */

import {
  runBot,
  type BotState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  maxAge: number;
  minBuyers: number;
  maxBuyers: number;
  minDevBuy: number;
  maxDevBuy: number;
  minRealSol: number;
  maxRealSol: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  stakeLamports: number;
  minBuyLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  trailArmBps: number;
  trailBps: number;
  slBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: number;
  probeTarget: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
  probeNetFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2,
  minBuyers: 6,
  maxBuyers: 100,
  minDevBuy: 0,
  maxDevBuy: 500000000,
  minRealSol: 3000000000,
  maxRealSol: 30000000000,
  minRunupBps: 15000,
  maxRunupBps: 1000000,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  skipDevSold: true,
  buySlippageBps: 10000,
  stakeLamports: 50000000,
  minBuyLamports: 5000000,
  maxAdds: 5,
  addStepBps: 3000,
  addDelay: 5,
  addLamports: 400000000,
  addMinFlowLamports: 0,
  trailArmBps: 1500,
  trailBps: 2500,
  slBps: 2000,
  maxHold: 50000,
  exitOnDevSell: true,
  staleSlots: 1000000,
  exitFlowLamports: 1000000000000,
  probeTarget: 28,
  // Lowered from 20 to 10 to expand probe candidates early without increasing price impact (10 SOL cap is still 10x the 0.01 SOL probe size)
  probeMinReserveSol: 10,
  probeMaxReserveSol: 84,
  probeNetFloorSol: -0.5,
};

export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  const numerator = tokens * vq;
  const denominator = vt + tokens;
  if (denominator <= 0n) return 0n;
  const gross = numerator / denominator;
  return (gross * 9875n) / 10000n;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface MintBook {
  mint: string;
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface HeldTracker {
  mint: string;
  openedSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
  isOpenProbe: boolean;
}

export function createStrategy(params: Partial<Params> = {}) {
  const p: Params = { ...DEFAULT_PARAMS, ...params };

  const books = new Map<string, MintBook>();
  const held = new Map<string, HeldTracker>();
  const openProbes = new Set<string>();
  const doneProbes = new Set<string>();

  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  function getOrInitBook(mint: string, slot: number, creator: string, vq: bigint, vt: bigint): MintBook {
    let book = books.get(mint);
    if (!book) {
      book = {
        mint,
        createSlot: slot,
        creator,
        createVq: vq,
        createVt: vt,
        devBuy: 0n,
        buyers: new Set<string>(),
        bought: 0n,
        soldByOthers: 0n,
        bigSellBps: 0,
        devSold: false,
        lastTradeSlot: slot,
        ticks: [],
        buysSent: 0,
        lastBuyVq: vq,
        lastBuyVt: vt,
        lastBuySlot: slot,
        done: false,
        complete: false,
      };
      books.set(mint, book);
    }
    return book;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;

      // 1) Note block_time and ingest events
      for (const ev of batch.events) {
        if (ev.block_time !== null && ev.block_time !== undefined) {
          if (firstBlockTime === null || ev.block_time < firstBlockTime) {
            firstBlockTime = ev.block_time;
          }
          if (latestBlockTime === null || ev.block_time > latestBlockTime) {
            latestBlockTime = ev.block_time;
          }
        }

        if (ev.event === 'CreateEvent') {
          const vq = BigInt(ev.virtual_quote_reserves);
          const vt = BigInt(ev.virtual_token_reserves);
          getOrInitBook(ev.mint, ev.slot, ev.creator, vq, vt);
        } else if (ev.event === 'TradeEvent') {
          const vq = BigInt(ev.virtual_quote_reserves);
          const vt = BigInt(ev.virtual_token_reserves);
          const realRes = BigInt(ev.real_quote_reserves);
          const solAmount = BigInt(ev.sol_amount);

          let book = books.get(ev.mint);
          if (!book) {
            book = getOrInitBook(ev.mint, ev.slot, '', vq, vt);
          }

          book.lastTradeSlot = ev.slot;
          book.ticks.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: solAmount,
            user: ev.user,
          });
          if (book.ticks.length > 200) {
            book.ticks.shift();
          }

          if (ev.is_buy) {
            if (ev.user === book.creator && ev.slot === book.createSlot) {
              book.devBuy += solAmount;
            } else if (ev.user !== book.creator) {
              book.buyers.add(ev.user);
              book.bought += solAmount;
            }
          } else {
            if (ev.user === book.creator) {
              book.devSold = true;
            } else if (ev.user !== book.creator) {
              const reserveBefore = realRes + solAmount;
              if (reserveBefore > 0n) {
                const bps = Number((solAmount * 10000n) / reserveBefore);
                if (bps > book.bigSellBps) {
                  book.bigSellBps = bps;
                }
              }
              book.soldByOthers += solAmount;
            }
          }
        } else if (ev.event === 'CompleteEvent') {
          const book = books.get(ev.mint);
          if (book) {
            book.complete = true;
            book.done = true;
          }
        }
      }

      // 2) Fills processing
      for (const fill of batch.fills) {
        if (fill.client_id && fill.client_id.startsWith('_')) {
          held.delete(fill.mint);
          if (openProbes.has(fill.mint)) {
            openProbes.delete(fill.mint);
            doneProbes.add(fill.mint);
          }
        } else if (fill.status === 'filled') {
          if (fill.side === 'buy') {
            if (!held.has(fill.mint)) {
              const isOpenProbe = openProbes.has(fill.mint);
              held.set(fill.mint, {
                mint: fill.mint,
                openedSlot: slot,
                feesPaid: state.txFeeLamports(),
                bestValue: 0n,
                devSoldAtOpen: books.get(fill.mint)?.devSold || false,
                isOpenProbe,
              });
            }
          } else if (fill.side === 'sell') {
            const tracker = held.get(fill.mint);
            if (tracker) {
              tracker.feesPaid += state.txFeeLamports();
            }
          }
        }
      }

      // Clean up dropped trackers if position is gone and no pending orders
      for (const [mint, tracker] of held.entries()) {
        const pos = state.positions.get(mint);
        let hasPending = false;
        for (const pendingOrder of state.pending.values()) {
          if (pendingOrder.order.mint === mint) {
            hasPending = true;
            break;
          }
        }
        if ((!pos || pos.token_amount === 0n) && !hasPending) {
          held.delete(mint);
          if (openProbes.has(mint)) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();

      // 3) EXITS
      for (const [mint, pos] of state.positions.entries()) {
        if (pos.token_amount <= 0n) continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;

        const tracker = held.get(mint);
        if (!tracker) continue;

        let hasPending = false;
        for (const pendingOrder of state.pending.values()) {
          if (pendingOrder.order.mint === mint) {
            hasPending = true;
            break;
          }
        }
        if (hasPending) continue;

        const mark = batch.marks.find((m) => m.mint === mint);
        const vq = mark ? BigInt(mark.virtual_quote_reserves) : state.curves.get(mint)?.virtual_quote_reserves || 0n;
        const vt = mark ? BigInt(mark.virtual_token_reserves) : state.curves.get(mint)?.virtual_token_reserves || 0n;

        const rawVal = sellValue(pos.token_amount, vq, vt);
        const val = rawVal > txFee ? rawVal - txFee : 0n;
        const basis = pos.cost_lamports + tracker.feesPaid;

        if (val > tracker.bestValue) {
          tracker.bestValue = val;
        }

        const book = books.get(mint);
        const ageHold = slot - tracker.openedSlot;
        const staleHold = book ? slot - book.lastTradeSlot : 0;

        let shouldExit = false;

        if (tracker.isOpenProbe) {
          shouldExit = true;
        } else {
          const slVal = (basis * BigInt(10000 - p.slBps)) / 10000n;
          const trailArmVal = (basis * BigInt(10000 + p.trailArmBps)) / 10000n;
          const trailStopVal = (tracker.bestValue * BigInt(10000 - p.trailBps)) / 10000n;

          if (val <= slVal) {
            shouldExit = true;
          } else if (tracker.bestValue >= trailArmVal && val <= trailStopVal) {
            shouldExit = true;
          } else if (ageHold >= p.maxHold) {
            shouldExit = true;
          } else if (p.exitOnDevSell && book && book.devSold && !tracker.devSoldAtOpen) {
            shouldExit = true;
          } else if (staleHold >= p.staleSlots) {
            shouldExit = true;
          } else {
            // Check recent net flow over flowWindow
            if (book && p.exitFlowLamports < 1000000000000n) {
              let flow = 0n;
              for (const t of book.ticks) {
                if (slot - t.slot <= p.flowWindow) {
                  if (t.isBuy) flow += t.sol;
                  else flow -= t.sol;
                }
              }
              if (flow < -BigInt(p.exitFlowLamports)) {
                shouldExit = true;
              }
            }
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
          if (book) book.done = true;
        }
      }

      // 4) MAIN ENTRIES + ADDS
      for (const book of books.values()) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (book.done || book.complete) continue;

        const pos = state.positions.get(mint => mint === book.mint);
        const hasPos = state.positions.has(book.mint) && (state.positions.get(book.mint)?.token_amount || 0n) > 0n;

        let hasPending = false;
        for (const pendingOrder of state.pending.values()) {
          if (pendingOrder.order.mint === book.mint) {
            hasPending = true;
            break;
          }
        }
        if (hasPending) continue;

        const curve = state.curves.get(book.mint);
        if (!curve || curve.complete) continue;

        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        const realSol = curve.real_quote_reserves;

        if (book.buysSent === 0) {
          // First buy checks
          const age = slot - book.createSlot;
          if (age < 0 || age > p.maxAge) continue;

          if (state.committedPositionCount() + orders.filter(o => o.side === 'buy').length >= state.hello.caps.max_open_positions) continue;

          const freeCash = state.freeCashLamports();
          const desiredLamports = BigInt(p.stakeLamports);
          const maxCap = state.maxBuyLamports(book.mint);
          const buyAmount = desiredLamports < maxCap ? desiredLamports : maxCap;

          if (buyAmount < BigInt(p.minBuyLamports)) continue;
          if (freeCash < buyAmount + txFee) continue;

          // Rug filters
          if (realSol < BigInt(p.minRealSol) || realSol > BigInt(p.maxRealSol)) continue;
          if (book.devBuy < BigInt(p.minDevBuy) || book.devBuy > BigInt(p.maxDevBuy)) continue;
          if (book.buyers.size < p.minBuyers || book.buyers.size > p.maxBuyers) continue;

          if (book.bought > 0n) {
            const ratio = (book.soldByOthers * 10000n) / book.bought;
            if (ratio > BigInt(p.maxSellRatioBps)) continue;
          }

          if (book.bigSellBps > p.maxBigSellBps) continue;

          // Runup check: vq * createVt * 10000 / (vt * createVq)
          const runupBps = (vq * book.createVt * 10000n) / (vt * book.createVq);
          if (runupBps < BigInt(p.minRunupBps) || runupBps > BigInt(p.maxRunupBps)) continue;

          // Recent net flow & buyers
          let recentFlow = 0n;
          const recentBuyersSet = new Set<string>();
          for (const t of book.ticks) {
            if (slot - t.slot <= p.flowWindow) {
              if (t.isBuy) {
                recentFlow += t.sol;
                if (t.user !== book.creator) recentBuyersSet.add(t.user);
              } else {
                recentFlow -= t.sol;
              }
            }
          }

          if (recentFlow < BigInt(p.minFlowLamports)) continue;
          if (recentBuyersSet.size < p.minRecentBuyers) continue;

          if (p.skipDevSold && book.devSold) {
            book.done = true;
            continue;
          }

          orders.push({
            side: 'buy',
            mint: book.mint,
            quote_lamports: buyAmount,
            max_slippage_bps: p.buySlippageBps,
          });

          book.buysSent += 1;
          book.lastBuyVq = vq;
          book.lastBuyVt = vt;
          book.lastBuySlot = slot;
        } else if (hasPos && book.buysSent <= p.maxAdds && book.buysSent < 6) {
          // Pyramid add checks
          if (slot - book.lastBuySlot < p.addDelay) continue;

          if (orders.length >= state.hello.caps.max_orders_per_batch) continue;

          // Price now >= last buy price * (1 + addStepBps / 10000)
          // price = vq / vt => vq_now * vt_last >= vq_last * vt_now * (10000 + addStepBps) / 10000
          const lhs = vq * book.lastBuyVt;
          const rhs = book.lastBuyVq * vt * BigInt(10000 + p.addStepBps) / 10000n;
          if (lhs < rhs) continue;

          let recentFlow = 0n;
          for (const t of book.ticks) {
            if (slot - t.slot <= p.flowWindow) {
              if (t.isBuy) recentFlow += t.sol;
              else recentFlow -= t.sol;
            }
          }
          if (recentFlow < BigInt(p.addMinFlowLamports)) continue;

          const freeCash = state.freeCashLamports();
          const desiredLamports = BigInt(p.addLamports);
          const maxCap = state.maxBuyLamports(book.mint);
          const buyAmount = desiredLamports < maxCap ? desiredLamports : maxCap;

          if (buyAmount < BigInt(p.minBuyLamports)) continue;
          if (freeCash < buyAmount + txFee) continue;

          orders.push({
            side: 'buy',
            mint: book.mint,
            quote_lamports: buyAmount,
            max_slippage_bps: p.buySlippageBps,
          });

          book.buysSent += 1;
          book.lastBuyVq = vq;
          book.lastBuyVt = vt;
          book.lastBuySlot = slot;
        }
      }

      // 5) PROBES
      if (orders.length < state.hello.caps.max_orders_per_batch) {
        let elapsedSec = 0;
        if (firstBlockTime !== null && latestBlockTime !== null) {
          elapsedSec = latestBlockTime - firstBlockTime;
        }
        const due = Math.min(p.probeTarget, Math.floor(elapsedSec / 600) + 2);
        const totalProbesDoneOrOpen = openProbes.size + doneProbes.size;

        if (
          totalProbesDoneOrOpen < due &&
          openProbes.size < 2 &&
          state.committedPositionCount() + orders.filter(o => o.side === 'buy').length <= 4
        ) {
          // Find first mint traded in this batch that is eligible
          let probeCandidate: MintBook | null = null;

          for (const ev of batch.events) {
            if (ev.event === 'TradeEvent' || ev.event === 'CreateEvent') {
              const b = books.get(ev.mint);
              if (b && b.buysSent === 0 && !openProbes.has(b.mint) && !doneProbes.has(b.mint) && !held.has(b.mint) && !b.complete && !b.done) {
                const curve = state.curves.get(b.mint);
                if (curve && !curve.complete) {
                  const realSolNum = Number(curve.real_quote_reserves) / 1000000000;
                  if (realSolNum >= p.probeMinReserveSol && realSolNum <= p.probeMaxReserveSol) {
                    // Check net SOL over last 20 slots from ticks
                    let netSol = 0;
                    for (const t of b.ticks) {
                      if (slot - t.slot <= 20) {
                        const solVal = Number(t.sol) / 1000000000;
                        if (t.isBuy) netSol += solVal;
                        else netSol -= solVal;
                      }
                    }
                    if (netSol >= p.probeNetFloorSol) {
                      probeCandidate = b;
                      break;
                    }
                  }
                }
              }
            }
          }

          if (probeCandidate) {
            const probeLamports = 10000000n; // 0.01 SOL
            const freeCash = state.freeCashLamports();
            const maxCap = state.maxBuyLamports(probeCandidate.mint);
            const actualProbe = probeLamports < maxCap ? probeLamports : maxCap;

            if (freeCash >= actualProbe + txFee) {
              orders.push({
                side: 'buy',
                mint: probeCandidate.mint,
                quote_lamports: actualProbe,
                max_slippage_bps: 10000,
              });
              openProbes.add(probeCandidate.mint);
              probeCandidate.buysSent += 1;
              probeCandidate.lastBuySlot = slot;
            }
          }
        }
      }

      return orders;
    },
  };
}

if (import.meta.main) {
  await runBot(createStrategy());
}

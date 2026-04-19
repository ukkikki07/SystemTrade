#!/usr/bin/env node
/**
 * グリッドサーチ全結果からスコア上位を抽出して表示
 */
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const require  = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DB  = path.resolve(__dirname, '..', 'STOCK.db');
const BASE_CAP  = 1_000_000;

const MA_PERIODS = [3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25];
const BUY_DEVS   = [-0.02, -0.03, -0.04, -0.05, -0.06, -0.07, -0.08, -0.10, -0.12];
const BUY_BANDS  = [0.005, 0.01, 0.02, 0.03, 0.04, 0.05];
const SELL_DEVS  = [0.01, 0, -0.01, -0.02, -0.03, -0.04, -0.05];
const MAX_HOLD   = 15;
const CRITERIA   = { max_dd: 0.10, avg_hold_days: 30, min_trades: 10 };

const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(`SELECT PRE_KAKAKU4 AS close FROM T_KABUKA WHERE CODE = '1542' ORDER BY DT ASC`).all();
db.close();
const closes = rows.map(r => r.close);
const N = closes.length;

function calcMA(period) {
  const ma = new Array(N).fill(null);
  let sum = 0;
  for (let i = 0; i < N; i++) {
    sum += closes[i];
    if (i >= period) sum -= closes[i - period];
    if (i >= period - 1) ma[i] = sum / period;
  }
  return ma;
}

function backtest(ma, buy_dev, buy_band, sell_dev) {
  const trades = [];
  let inTrade = false, entryIdx = 0, entryPrice = 0;
  for (let i = 0; i < N; i++) {
    if (ma[i] === null) continue;
    const dev = (closes[i] - ma[i]) / ma[i];
    if (!inTrade) {
      if (dev >= buy_dev - buy_band && dev <= buy_dev) {
        inTrade = true; entryIdx = i; entryPrice = closes[i];
      }
    } else {
      const hold = i - entryIdx;
      if (dev >= sell_dev || hold >= MAX_HOLD) {
        trades.push({ r: (closes[i] - entryPrice) / entryPrice, hold });
        inTrade = false;
      }
    }
  }
  return trades;
}

function calcMetrics(trades) {
  const n = trades.length;
  if (n < CRITERIA.min_trades) return null;
  const rs = trades.map(t => t.r);
  const totalReturn = rs.reduce((a, r) => a * (1 + r), 1) - 1;
  if (totalReturn <= 0) return null;
  const wins = rs.filter(r => r > 0).length;
  const winRate = wins / n;
  const avgHoldDays = trades.reduce((s, t) => s + t.hold, 0) / n;
  if (avgHoldDays > CRITERIA.avg_hold_days) return null;
  let peak = 1, maxDD = 0, cur = 1;
  for (const r of rs) { cur *= (1 + r); if (cur > peak) peak = cur; maxDD = Math.max(maxDD, (peak - cur) / peak); }
  if (maxDD > CRITERIA.max_dd) return null;
  const mean   = rs.reduce((s, r) => s + r, 0) / n;
  const std    = Math.sqrt(rs.reduce((s, r) => s + (r - mean) ** 2, 0) / n);
  const tpy    = (n / N) * 250;
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(tpy) : 0;
  const gp = rs.filter(r => r > 0).reduce((s, r) => s + r, 0);
  const gl = Math.abs(rs.filter(r => r < 0).reduce((s, r) => s + r, 0));
  const pf = gl > 0 ? gp / gl : 9999;
  const score = totalReturn * sharpe * (1 - maxDD) * (1 - avgHoldDays / 30);
  return { totalReturn, maxDD, sharpe, n, winRate, avgHoldDays, pf, score };
}

// ─── グリッドサーチ ────────────────────────────────────────────────────
process.stderr.write('グリッドサーチ実行中...\n');
const grid = [];

for (const ma_period of MA_PERIODS) {
  const ma = calcMA(ma_period);
  for (const buy_dev of BUY_DEVS) {
    for (const buy_band of BUY_BANDS) {
      for (const sell_dev of SELL_DEVS) {
        if (sell_dev <= buy_dev) continue;
        const trades = backtest(ma, buy_dev, buy_band, sell_dev);
        const m      = calcMetrics(trades);
        if (!m) continue;
        grid.push({ ma_period, buy_dev, buy_band, sell_dev, ...m });
      }
    }
  }
}

grid.sort((a, b) => b.score - a.score);
const top12 = grid.slice(0, 12);

// 保持日数2日以下でtop12に含まれていない候補（リターン降順）
const shortHold = grid
  .filter(r => r.avgHoldDays <= 2.0 && !top12.includes(r))
  .sort((a, b) => b.totalReturn - a.totalReturn);

process.stderr.write(`採用基準を満たした組み合わせ: ${grid.length} 件\n`);
process.stderr.write(`うち平均保持2日以下: ${grid.filter(r => r.avgHoldDays <= 2.0).length} 件\n\n`);

// ─── 表出力 ───────────────────────────────────────────────────────────
function p(s, w) { return s + ' '.repeat(Math.max(0, w - [...s].length)); }

function printTable(label, rows_in) {
  const headers = ['MA', '買いゾーン', '売り閾値', 'リターン%', '積算損益(円)', '最大DD', 'シャープ', '平均保持', 'トレード数'];
  const rows2 = rows_in.map(r => [
    `${r.ma_period}日`,
    `${((r.buy_dev - r.buy_band) * 100).toFixed(0)}%〜${(r.buy_dev * 100).toFixed(0)}%`,
    `${(r.sell_dev * 100).toFixed(1)}%`,
    `${(r.totalReturn * 100).toFixed(2)}%`,
    `${Math.round(BASE_CAP * r.totalReturn).toLocaleString('ja-JP')}円`,
    `${(r.maxDD * 100).toFixed(2)}%`,
    `${r.sharpe.toFixed(2)}`,
    `${r.avgHoldDays.toFixed(1)}日`,
    `${r.n}件`,
  ]);
  const colW = headers.map((h, i) =>
    Math.max([...h].length, ...rows2.map(r => [...r[i]].length)) + 2
  );
  const div = colW.map(w => '─'.repeat(w + 2)).join('┼') + '┤';
  console.log(label);
  console.log(div);
  console.log(headers.map((h, i) => p(h, colW[i])).join(' │ ') + ' │');
  console.log(div);
  rows2.forEach(r => console.log(r.map((v, i) => p(v, colW[i])).join(' │ ') + ' │'));
  console.log(div);
}

printTable('【スコア上位12件】', top12);

if (shortHold.length > 0) {
  console.log('');
  printTable(`【平均保持2日以下（スコアtop12除く、リターン降順）】`, shortHold);
} else {
  console.log('\n平均保持2日以下でスコアtop12以外の候補はありません。');
}

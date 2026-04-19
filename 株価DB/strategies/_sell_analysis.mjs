#!/usr/bin/env node
/**
 * 売り閾値探索 - MA25d × 買い-6.0%以下 固定
 * 売り閾値: 0% 〜 -10%（-0.5%刻み）× 21水準
 *
 * Usage: node strategies/_sell_analysis.mjs
 */
import { createRequire } from 'module';
import fs   from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require  = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DB  = path.resolve(__dirname, '..', 'STOCK.db');

const TOTAL_CAPITAL    = 3_000_000; // 全体資金
const STRATEGY_LIMIT   = 0.50;      // 戦略ごとの投入上限（全体資産の50%）
const VOL_DAYS         = 10;        // 出来高平均日数
const VOL_LIMIT_PCT    = 0.0020;    // 出来高ベース買付上限割合（0.20%）
const MAX_HOLD         = 15;
const MA_PERIOD        = 25;
const BUY_DEV          = -0.05;     // 買い固定: 乖離率 -5.0% 以下

// 売り閾値: 0% 〜 -10%（-0.5%刻み）
const SELL_LEVELS = Array.from({ length: 21 }, (_, i) => -i * 0.005);

// ── データ読み込み ──────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT PRE_KAKAKU4 AS close, DEKIDAKA AS vol FROM T_KABUKA WHERE CODE = '1542' ORDER BY DT ASC`
).all();
db.close();
const closes  = rows.map(r => r.close);
const vols    = rows.map(r => r.vol);
const N       = closes.length;

// ── 10日出来高平均（円）→ 買付上限額 ────────────────────────────────
// tradingValue[i] = 当日売買代金（円）= 出来高 × 終値
// volCapYen[i]    = 直前VOL_DAYS日の平均売買代金 × VOL_LIMIT_PCT
const tradingValue = closes.map((c, i) => c * vols[i]);
const volCapYen    = new Array(N).fill(0);
for (let i = 0; i < N; i++) {
  if (i < VOL_DAYS) { volCapYen[i] = 0; continue; }
  let sum = 0;
  for (let j = i - VOL_DAYS; j < i; j++) sum += tradingValue[j];
  volCapYen[i] = (sum / VOL_DAYS) * VOL_LIMIT_PCT;
}

// 実際の買付額 = min(基準元本, 買付上限額)
function getPositionSize(i) {
  const cap = volCapYen[i];
  return cap > 0 ? cap : TOTAL_CAPITAL * STRATEGY_LIMIT;
}

// ── MA計算 ──────────────────────────────────────────────────────────────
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

// ── バックテスト ────────────────────────────────────────────────────────
function backtest(ma, sellLevel) {
  const trades = [];
  let inTrade = false, entryIdx = 0, entryPrice = 0, posSize = 0;
  let cumPnl = 0; // 累積損益（円）

  for (let i = 0; i < N; i++) {
    if (ma[i] === null) continue;
    const dev = (closes[i] - ma[i]) / ma[i];
    if (!inTrade) {
      if (dev <= BUY_DEV) {
        // 当日全体資産 = 全体資金 + 累積損益
        const totalAssets   = TOTAL_CAPITAL + cumPnl;
        const strategyLimit = totalAssets * STRATEGY_LIMIT;
        posSize  = Math.min(strategyLimit, getPositionSize(i));
        inTrade  = true;
        entryIdx = i;
        entryPrice = closes[i];
      }
    } else {
      const hold = i - entryIdx;
      if (dev >= sellLevel || hold >= MAX_HOLD) {
        const ret    = (closes[i] - entryPrice) / entryPrice;
        const pnlYen = Math.round(posSize * ret);
        cumPnl += pnlYen;
        trades.push({ r: ret, hold, posSize, pnlYen });
        inTrade = false;
      }
    }
  }
  return trades;
}

// ── メトリクス計算 ──────────────────────────────────────────────────────
function calcMetrics(trades) {
  const n = trades.length;
  if (n === 0) return null;
  const rs          = trades.map(t => t.r);
  const totalReturn = rs.reduce((a, r) => a * (1 + r), 1) - 1;
  const wins        = rs.filter(r => r > 0).length;
  const avgHold     = trades.reduce((s, t) => s + t.hold, 0) / n;

  // 最大DD（リターン率ベース・複利）
  let peak = 1, maxDD = 0, cur = 1;
  for (const r of rs) {
    cur *= (1 + r);
    if (cur > peak) peak = cur;
    maxDD = Math.max(maxDD, (peak - cur) / peak);
  }

  // シャープ
  const mean   = rs.reduce((s, r) => s + r, 0) / n;
  const std    = Math.sqrt(rs.reduce((s, r) => s + (r - mean) ** 2, 0) / n);
  const tpy    = (n / N) * 250;
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(tpy) : 0;

  // 積算損益（円）: 各トレードの実際の損益（posSize適用済み）を合計
  const cumPnlYen = trades.reduce((s, t) => s + t.pnlYen, 0);
  const avgPos    = trades.reduce((s, t) => s + t.posSize, 0) / n;

  return { totalReturn, cumPnlYen, avgPos, maxDD, sharpe, n, winRate: wins / n, avgHold };
}

// ── 計算 ────────────────────────────────────────────────────────────────
process.stderr.write(`MA${MA_PERIOD}日 × 買い${(BUY_DEV*100).toFixed(1)}%以下  売り閾値探索中...\n`);
const ma      = calcMA(MA_PERIOD);
const results = [];

for (const sl of SELL_LEVELS) {
  const trades = backtest(ma, sl);
  const m      = calcMetrics(trades);
  if (m) results.push({ sl, ...m });
}

// ── CSV出力 ─────────────────────────────────────────────────────────────
const headers = ['MA', '買いゾーン', '売り閾値', 'リターン%', '積算損益(円)', '最大DD', 'シャープ', '平均保持', 'トレード数'];

function q(v) { return `"${v}"`; }

const csvLines = [
  `"MA${MA_PERIOD}日 × 買い乖離率${(BUY_DEV*100).toFixed(1)}%以下 固定  ／  売り閾値 0%〜-10%（-0.5%刻み）  ／  ${MAX_HOLD}日強制決済"`,
  `"全体資金: ${TOTAL_CAPITAL.toLocaleString()}円  ／  戦略投入上限: 当日全体資産の${(STRATEGY_LIMIT*100).toFixed(0)}%  ／  出来高上限: 直近${VOL_DAYS}日平均の${(VOL_LIMIT_PCT*100).toFixed(2)}%  ／  買付額=min(戦略上限, 出来高上限)"`,
  headers.map(q).join(','),
  ...results.map(r => [
    q(`${MA_PERIOD}日`),
    q(`${(BUY_DEV*100).toFixed(1)}%以下`),
    q(`${(r.sl * 100).toFixed(1)}%`),
    q(`${(r.totalReturn * 100).toFixed(2)}`),
    q(`${r.cumPnlYen.toLocaleString('ja-JP')}`),
    q(`${(r.maxDD * 100).toFixed(2)}`),
    q(`${r.sharpe.toFixed(2)}`),
    q(`${r.avgHold.toFixed(1)}`),
    q(`${r.n}`),
  ].join(',')),
];

const OUT_PATH = path.resolve(
  __dirname, '..', '..', '資源・個別', 'SILVER', 'results', '_sell_analysis.csv'
);
fs.writeFileSync(OUT_PATH, '\uFEFF' + csvLines.join('\r\n'), 'utf8');
console.error(`保存: ${OUT_PATH}`);

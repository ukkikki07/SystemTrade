#!/usr/bin/env node
/**
 * MA25d 押し目買い戦略 最終確認バックテスト
 *
 * 買付: MA25d 乖離率 ≤ -6.0% → 翌日寄成（始値）
 * 売付: MA25d 乖離率 ≥ -5.0% または 15日経過 → 翌日寄成（始値）
 *
 * Usage: node strategies/_ma25_final.mjs
 */
import { createRequire } from 'module';
import fs   from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require  = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DB  = path.resolve(__dirname, '..', 'STOCK.db');

const TOTAL_CAPITAL  = 3_000_000;
const STRATEGY_LIMIT = 0.50;
const VOL_DAYS       = 10;
const VOL_LIMIT_PCT  = 0.0020;
const MAX_HOLD       = 15;      // 最大保持日数（終値チェック回数）
const MA_PERIOD      = 25;
const BUY_DEV        = -0.06;   // 買いシグナル: 乖離率 ≤ -6.0%
const SELL_DEV       = -0.05;   // 売りシグナル: 乖離率 ≥ -5.0%

// ── データ読み込み ──────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT DT AS dt, PRE_KAKAKU1 AS o, PRE_KAKAKU2 AS h, PRE_KAKAKU3 AS l,
          PRE_KAKAKU4 AS c, DEKIDAKA AS vol
   FROM T_KABUKA WHERE CODE = '1542' ORDER BY DT ASC`
).all();
db.close();
const dates  = rows.map(r => r.dt);
const opens  = rows.map(r => r.o);
const closes = rows.map(r => r.c);
const vols   = rows.map(r => r.vol);
const N      = closes.length;

// ── 出来高ベース買付上限（円）────────────────────────────────────────
const tradingValue = closes.map((c, i) => c * vols[i]);
const volCapYen    = new Array(N).fill(0);
for (let i = VOL_DAYS; i < N; i++) {
  let sum = 0;
  for (let j = i - VOL_DAYS; j < i; j++) sum += tradingValue[j];
  volCapYen[i] = (sum / VOL_DAYS) * VOL_LIMIT_PCT;
}
function getVolCap(i) {
  const cap = volCapYen[i];
  return cap > 0 ? cap : TOTAL_CAPITAL * STRATEGY_LIMIT;
}

// ── MA25計算 ─────────────────────────────────────────────────────────
const ma = new Array(N).fill(null);
{
  let sum = 0;
  for (let i = 0; i < N; i++) {
    sum += closes[i];
    if (i >= MA_PERIOD) sum -= closes[i - MA_PERIOD];
    if (i >= MA_PERIOD - 1) ma[i] = sum / MA_PERIOD;
  }
}

// ── バックテスト ──────────────────────────────────────────────────────
// 翌日寄成（始値）エントリー・エグジット
const trades = [];
let inTrade          = false;
let entryDayIdx      = 0;      // エントリー実行日インデックス
let entryPrice       = 0;
let posSize          = 0;
let cumPnl           = 0;
let pendingBuyDay    = -1;     // 買いシグナル日（翌日執行待ち）
let pendingSellDay   = -1;     // 売りシグナル日（翌日執行待ち）
let currentSignalDay = -1;     // 現在のポジションの買いシグナル日（ログ用）

for (let i = 0; i < N; i++) {

  // ─ 寄付（始値）: 売り執行 ───────────────────────────────────────────
  if (inTrade && pendingSellDay === i - 1) {
    const exitPrice = opens[i];
    const ret       = (exitPrice - entryPrice) / entryPrice;
    const pnlYen    = Math.round(posSize * ret);
    const holdDays  = pendingSellDay - entryDayIdx; // 保持した終値チェック回数
    cumPnl += pnlYen;
    trades.push({
      buySignalDate:  dates[currentSignalDay] ?? '',
      entryDate:      dates[entryDayIdx],
      exitDate:       dates[i],
      entryPrice,
      exitPrice,
      ret,
      holdDays,
      posSize,
      pnlYen,
      cumPnl,
    });
    inTrade       = false;
    pendingSellDay = -1;
  }

  // ─ 寄付（始値）: 買い執行 ───────────────────────────────────────────
  if (!inTrade && pendingBuyDay === i - 1) {
    const totalAssets   = TOTAL_CAPITAL + cumPnl;
    const strategyLimit = totalAssets * STRATEGY_LIMIT;
    posSize          = Math.min(strategyLimit, getVolCap(pendingBuyDay));
    entryPrice       = opens[i];
    entryDayIdx      = i;
    currentSignalDay = pendingBuyDay;
    inTrade          = true;
    pendingBuyDay    = -1;
  }

  // ─ 終値: 売りシグナル判定 ────────────────────────────────────────────
  if (inTrade && ma[i] !== null && pendingSellDay < 0) {
    const hold = i - entryDayIdx;
    const dev  = (closes[i] - ma[i]) / ma[i];
    if ((dev >= SELL_DEV || hold >= MAX_HOLD) && i + 1 < N) {
      pendingSellDay = i;
    }
  }

  // ─ 終値: 買いシグナル判定 ────────────────────────────────────────────
  if (!inTrade && pendingBuyDay < 0 && ma[i] !== null && i + 1 < N) {
    const dev = (closes[i] - ma[i]) / ma[i];
    if (dev <= BUY_DEV) {
      pendingBuyDay = i;
    }
  }
}

// ── メトリクス計算 ──────────────────────────────────────────────────────
const n           = trades.length;
const rs          = trades.map(t => t.ret);
const totalReturn = rs.reduce((a, r) => a * (1 + r), 1) - 1;
const wins        = rs.filter(r => r > 0).length;
const avgHold     = trades.reduce((s, t) => s + t.holdDays, 0) / n;
let peak = 1, maxDD = 0, cur = 1;
for (const r of rs) {
  cur *= (1 + r);
  if (cur > peak) peak = cur;
  maxDD = Math.max(maxDD, (peak - cur) / peak);
}
const mean      = rs.reduce((s, r) => s + r, 0) / n;
const std       = Math.sqrt(rs.reduce((s, r) => s + (r - mean) ** 2, 0) / n);
const tpy       = (n / N) * 250;
const sharpe    = std > 0 ? (mean / std) * Math.sqrt(tpy) : 0;
const cumPnlYen = trades.reduce((s, t) => s + t.pnlYen, 0);

// ── 年別損益 ─────────────────────────────────────────────────────────
const byYear = {};
for (const t of trades) {
  const yr = String(t.exitDate).slice(0, 4);
  if (!byYear[yr]) byYear[yr] = { pnl: 0, n: 0 };
  byYear[yr].pnl += t.pnlYen;
  byYear[yr].n++;
}

// ── コンソール表示 ──────────────────────────────────────────────────────
process.stderr.write(`\n【MA25d 押し目買い戦略 最終確認】\n`);
process.stderr.write(`買付: 乖離率≤${(BUY_DEV*100).toFixed(1)}% → 翌日寄成  ／  売付: 乖離率≥${(SELL_DEV*100).toFixed(1)}% or ${MAX_HOLD}日 → 翌日寄成\n`);
process.stderr.write(`─────────────────────────────────────────\n`);
process.stderr.write(`トレード数  : ${n} 件\n`);
process.stderr.write(`勝率        : ${(wins/n*100).toFixed(1)}%\n`);
process.stderr.write(`平均保持    : ${avgHold.toFixed(1)} 日\n`);
process.stderr.write(`トータルリターン: ${(totalReturn*100).toFixed(2)}%\n`);
process.stderr.write(`積算損益    : ${cumPnlYen.toLocaleString('ja-JP')} 円\n`);
process.stderr.write(`最大DD      : ${(maxDD*100).toFixed(2)}%\n`);
process.stderr.write(`シャープ    : ${sharpe.toFixed(2)}\n`);
process.stderr.write(`─────────────────────────────────────────\n`);
process.stderr.write(`年別損益:\n`);
for (const [yr, v] of Object.entries(byYear).sort()) {
  process.stderr.write(`  ${yr}: ${v.pnl.toLocaleString('ja-JP')}円 (${v.n}件)\n`);
}
process.stderr.write(`─────────────────────────────────────────\n`);

// ── CSV出力 ─────────────────────────────────────────────────────────────
function q(v) { return `"${v}"`; }

// ─ サマリー行 ────────────────────────────────────────────────────────
const summaryHeaders = ['買付条件', '売付条件', 'リターン%', '積算損益(円)', '最大DD%', 'シャープ', '平均保持', 'トレード数', '勝率%'];
const summaryRow = [
  q(`MA${MA_PERIOD}d 乖離率≤${(BUY_DEV*100).toFixed(1)}% 翌日寄成`),
  q(`MA${MA_PERIOD}d 乖離率≥${(SELL_DEV*100).toFixed(1)}% または${MAX_HOLD}日 翌日寄成`),
  q(`${(totalReturn*100).toFixed(2)}`),
  q(`${cumPnlYen.toLocaleString('ja-JP')}`),
  q(`${(maxDD*100).toFixed(2)}`),
  q(`${sharpe.toFixed(2)}`),
  q(`${avgHold.toFixed(1)}`),
  q(`${n}`),
  q(`${(wins/n*100).toFixed(1)}`),
].join(',');

// ─ 年別損益 ──────────────────────────────────────────────────────────
const yearHeaders = ['年', '損益(円)', 'トレード数'];
const yearRows = Object.entries(byYear).sort().map(([yr, v]) =>
  [q(yr), q(`${v.pnl.toLocaleString('ja-JP')}`), q(`${v.n}`)].join(',')
);

// ─ トレードログ ──────────────────────────────────────────────────────
const logHeaders = ['No', '買シグナル日', 'エントリー日（始値）', 'エグジット日（始値）', '買値', '売値', 'リターン%', '損益(円)', '積算損益(円)', '保持日数'];
const logRows = trades.map((t, idx) => [
  q(`${idx + 1}`),
  q(`${t.buySignalDate}`),
  q(`${t.entryDate}`),
  q(`${t.exitDate}`),
  q(`${t.entryPrice.toLocaleString('ja-JP')}`),
  q(`${t.exitPrice.toLocaleString('ja-JP')}`),
  q(`${(t.ret*100).toFixed(2)}`),
  q(`${t.pnlYen.toLocaleString('ja-JP')}`),
  q(`${t.cumPnl.toLocaleString('ja-JP')}`),
  q(`${t.holdDays}`),
].join(','));

const csvLines = [
  q(`MA${MA_PERIOD}d 押し目買い戦略  買付:乖離率≤${(BUY_DEV*100).toFixed(1)}% 翌日寄成  ／  売付:乖離率≥${(SELL_DEV*100).toFixed(1)}% または${MAX_HOLD}日 翌日寄成`),
  q(`全体資金: ${TOTAL_CAPITAL.toLocaleString()}円  ／  戦略投入上限: 当日全体資産の${(STRATEGY_LIMIT*100).toFixed(0)}%  ／  出来高上限: 直近${VOL_DAYS}日平均の${(VOL_LIMIT_PCT*100).toFixed(2)}%  ／  買付額=min(戦略上限, 出来高上限)`),
  '',
  q('【サマリー】'),
  summaryHeaders.map(q).join(','),
  summaryRow,
  '',
  q('【年別損益】'),
  yearHeaders.map(q).join(','),
  ...yearRows,
  '',
  q('【トレードログ】'),
  logHeaders.map(q).join(','),
  ...logRows,
];

const OUT_PATH = path.resolve(
  __dirname, '..', '..', '資源・個別', 'SILVER', 'results', '_ma25_final.csv'
);
fs.writeFileSync(OUT_PATH, '\uFEFF' + csvLines.join('\r\n'), 'utf8');
process.stderr.write(`保存: ${OUT_PATH}\n`);
console.log('完了');

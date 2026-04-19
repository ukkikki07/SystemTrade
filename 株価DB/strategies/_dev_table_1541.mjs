#!/usr/bin/env node
/**
 * PLATINUM (1541) 乖離率別バックテスト 比較表出力
 * MA25〜250d（25d刻み）+ 3,5,10,15,20d
 * 各MA期間でベスト3を積算損益順に表示
 *
 * 買い: dev <= threshold / 売り: dev >= 0% または 15日強制決済
 *
 * Usage: node strategies/_dev_table_1541.mjs
 */
import { createRequire } from 'module';
import fs   from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require  = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DB  = path.resolve(__dirname, '..', 'STOCK.db');

const CODE           = '1541';
const TOTAL_CAPITAL  = 3_000_000;
const STRATEGY_LIMIT = 0.50;
const VOL_DAYS       = 10;
const VOL_LIMIT_PCT  = 0.0020;
const MAX_HOLD       = 15;
const SELL_LEVEL     = 0.0;
const THRESHOLDS     = [0, -0.01, -0.02, -0.03, -0.04, -0.05,
                        -0.06, -0.07, -0.08, -0.09, -0.10];
const MA_PERIODS     = [3, 5, 10, 15, 20, 25, 50, 75, 100, 125, 150, 175, 200, 225, 250];

// ── データ ─────────────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT PRE_KAKAKU4 AS close, DEKIDAKA AS vol
   FROM T_KABUKA WHERE CODE = ? ORDER BY DT ASC`
).all(CODE);
db.close();
const closes = rows.map(r => r.close);
const vols   = rows.map(r => r.vol);
const N      = closes.length;

// ── 買付上限額 ──────────────────────────────────────────────────────────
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

function backtest(ma, threshold) {
  const trades = [];
  let inTrade = false, entryIdx = 0, entryPrice = 0, posSize = 0;
  let cumPnl = 0;

  for (let i = 0; i < N; i++) {
    if (ma[i] === null) continue;
    const dev = (closes[i] - ma[i]) / ma[i];
    if (!inTrade) {
      if (dev <= threshold) {
        const totalAssets   = TOTAL_CAPITAL + cumPnl;
        const strategyLimit = totalAssets * STRATEGY_LIMIT;
        posSize    = Math.min(strategyLimit, getVolCap(i));
        inTrade    = true;
        entryIdx   = i;
        entryPrice = closes[i];
      }
    } else {
      const hold = i - entryIdx;
      if (dev >= SELL_LEVEL || hold >= MAX_HOLD) {
        const r      = (closes[i] - entryPrice) / entryPrice;
        const pnlYen = Math.round(posSize * r);
        cumPnl += pnlYen;
        trades.push({ r, hold, pnlYen });
        inTrade = false;
      }
    }
  }
  return trades;
}

function calcMetrics(trades) {
  const n = trades.length;
  if (n === 0) return null;
  const rs          = trades.map(t => t.r);
  const totalReturn = rs.reduce((a, r) => a * (1 + r), 1) - 1;
  const wins        = rs.filter(r => r > 0).length;
  const avgHold     = trades.reduce((s, t) => s + t.hold, 0) / n;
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
  return { totalReturn, cumPnlYen, maxDD, sharpe, n, winRate: wins / n, avgHold };
}

// ── メイン ────────────────────────────────────────────────────────────
process.stderr.write('計算中...\n');

const allRows = [];
const divRows = [];

for (const period of MA_PERIODS) {
  const ma     = calcMA(period);
  const scored = [];

  for (const th of THRESHOLDS) {
    const trades = backtest(ma, th);
    const m      = calcMetrics(trades);
    if (!m) continue;
    scored.push({ th, ...m });
  }

  scored.sort((a, b) => b.cumPnlYen - a.cumPnlYen);
  const top3 = scored.slice(0, 3);

  divRows.push(allRows.length);
  for (let i = 0; i < top3.length; i++) {
    const r = top3[i];
    allRows.push({
      maPeriod: period,
      cells: [
        i === 0 ? `${period}日` : '',
        `${(r.th * 100).toFixed(1)}%以下`,
        '0.0%',
        `${(r.totalReturn * 100).toFixed(2)}%`,
        `${r.cumPnlYen.toLocaleString('ja-JP')}円`,
        `${(r.maxDD * 100).toFixed(2)}%`,
        `${r.sharpe.toFixed(2)}`,
        `${r.avgHold.toFixed(1)}日`,
        `${r.n}件`,
      ]
    });
  }
}

// ── CSV出力 ─────────────────────────────────────────────────────────────
function q(v) { return `"${v}"`; }
function toCell(v) {
  return '"' + v.replace(/,/g, '').replace('円','').replace('日','').replace('件','').replace('%','') + '"';
}

const csvHeaders = ['MA', '買いゾーン', '売り閾値', 'リターン%', '積算損益(円)', '最大DD', 'シャープ', '平均保持', 'トレード数'];

function buildCsvSection(label, rowGroups) {
  const lines = [label, csvHeaders.map(h => `"${h}"`).join(',')];
  for (const rows of rowGroups) {
    for (const r of rows) lines.push(r.cells.map(toCell).join(','));
    lines.push(',,,,,,,,');
  }
  return lines;
}

// ベスト3
const bestCsvLines = buildCsvSection(
  `"PLATINUM(${CODE}) 売り固定: 乖離率>=0% / 全体資金:${TOTAL_CAPITAL.toLocaleString()}円 / 戦略投入上限:${(STRATEGY_LIMIT*100).toFixed(0)}% / 出来高上限:${(VOL_LIMIT_PCT*100).toFixed(2)}% / 手数料:0円 / 【積算損益 ベスト3】"`,
  MA_PERIODS.map(period => allRows.filter(r => r.maPeriod === period))
);

// ワースト3（損益・DD）
const pnlWorstRows = [];
const ddWorstRows  = [];

for (const period of MA_PERIODS) {
  const ma     = calcMA(period);
  const scored = [];
  for (const th of THRESHOLDS) {
    const trades = backtest(ma, th);
    const m      = calcMetrics(trades);
    if (!m) continue;
    scored.push({ th, ...m });
  }

  const pnlWorst = [...scored].sort((a, b) => a.cumPnlYen - b.cumPnlYen).slice(0, 3);
  pnlWorstRows.push(pnlWorst.map((r, i) => ({
    maPeriod: period,
    cells: [
      i === 0 ? `${period}日` : '',
      `${(r.th * 100).toFixed(1)}%以下`,
      '0.0%',
      `${(r.totalReturn * 100).toFixed(2)}%`,
      `${r.cumPnlYen.toLocaleString('ja-JP')}円`,
      `${(r.maxDD * 100).toFixed(2)}%`,
      `${r.sharpe.toFixed(2)}`,
      `${r.avgHold.toFixed(1)}日`,
      `${r.n}件`,
    ]
  })));

  const ddWorst = [...scored].sort((a, b) => b.maxDD - a.maxDD).slice(0, 3);
  ddWorstRows.push(ddWorst.map((r, i) => ({
    maPeriod: period,
    cells: [
      i === 0 ? `${period}日` : '',
      `${(r.th * 100).toFixed(1)}%以下`,
      '0.0%',
      `${(r.totalReturn * 100).toFixed(2)}%`,
      `${r.cumPnlYen.toLocaleString('ja-JP')}円`,
      `${(r.maxDD * 100).toFixed(2)}%`,
      `${r.sharpe.toFixed(2)}`,
      `${r.avgHold.toFixed(1)}日`,
      `${r.n}件`,
    ]
  })));
}

const pnlWorstCsvLines = buildCsvSection('【積算損益 ワースト3】', pnlWorstRows);
const ddWorstCsvLines  = buildCsvSection('【最大DD ワースト3（DD高い順）】', ddWorstRows);

const CSV_PATH = path.resolve(
  __dirname, '..', '..', '資源・個別', 'PLATINUM', 'results', '_dev_table.csv'
);
const allCsvLines = [
  ...bestCsvLines, '', ...pnlWorstCsvLines, '', ...ddWorstCsvLines,
];
fs.writeFileSync(CSV_PATH, '\uFEFF' + allCsvLines.join('\r\n'), 'utf8');
process.stderr.write(`保存(csv): ${CSV_PATH}\n`);
console.log('完了');

#!/usr/bin/env node
/**
 * 乖離率別バックテスト 比較表出力
 * MA25〜250d（25d刻み）× 閾値0%〜-10%（1%刻み）
 * 各MA期間でベスト3を積算損益順に表示
 *
 * 買い: dev <= threshold（シングルパラメータ）
 * 売り: dev >= 0%（MA戻り）または 15日強制決済
 */
import { createRequire } from 'module';
import fs   from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require  = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DB  = path.resolve(__dirname, '..', 'STOCK.db');

const TOTAL_CAPITAL  = 3_000_000; // 全体資金
const STRATEGY_LIMIT = 0.50;      // 戦略ごとの投入上限（全体資産の50%）
const VOL_DAYS       = 10;
const VOL_LIMIT_PCT  = 0.0020;
const MAX_HOLD      = 15;
const SELL_LEVEL    = 0.0;
const THRESHOLDS    = [0, -0.01, -0.02, -0.03, -0.04, -0.05,
                       -0.06, -0.07, -0.08, -0.09, -0.10];
const MA_PERIODS    = [3, 5, 10, 15, 20, 25, 50, 75, 100, 125, 150, 175, 200, 225, 250];
const CRITERIA      = { max_dd: 0.10, min_trades: 10, avg_hold_days: 30 };

// ── データ ─────────────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT PRE_KAKAKU4 AS close, DEKIDAKA AS vol FROM T_KABUKA WHERE CODE = '1542' ORDER BY DT ASC`
).all();
db.close();
const closes = rows.map(r => r.close);
const vols   = rows.map(r => r.vol);
const N      = closes.length;

// ── 買付上限額（円）────────────────────────────────────────────────────
const tradingValue = closes.map((c, i) => c * vols[i]);
const volCapYen    = new Array(N).fill(0);
for (let i = VOL_DAYS; i < N; i++) {
  let sum = 0;
  for (let j = i - VOL_DAYS; j < i; j++) sum += tradingValue[j];
  volCapYen[i] = (sum / VOL_DAYS) * VOL_LIMIT_PCT;
}
function getPositionSize(i) {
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
        posSize    = Math.min(strategyLimit, getPositionSize(i));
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

  const valid = maxDD   <= CRITERIA.max_dd
             && n       >= CRITERIA.min_trades
             && avgHold <= CRITERIA.avg_hold_days;

  return { totalReturn, cumPnlYen, maxDD, sharpe, n, winRate: wins / n, avgHold, valid };
}

// ── 表出力ユーティリティ ──────────────────────────────────────────────
function pad(s, w) { return s + ' '.repeat(Math.max(0, w - [...s].length)); }

// ── メイン ────────────────────────────────────────────────────────────
process.stderr.write('計算中...\n');

const headers = [
  'MA', '買いゾーン（正確）', '売り閾値', 'リターン%', '積算損益', '最大DD', 'シャープ', '平均保持', 'トレード数'
];

// 全行を先に生成してcolW計算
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

  // 積算損益（円）降順 → ベスト3
  scored.sort((a, b) => b.cumPnlYen - a.cumPnlYen);
  const top3 = scored.slice(0, 3);

  divRows.push(allRows.length);
  for (let i = 0; i < top3.length; i++) {
    const r = top3[i];
    allRows.push({
      isFirst:  i === 0,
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

// 列幅計算
const colW = headers.map((h, ci) =>
  Math.max([...h].length, ...allRows.map(r => [...r.cells[ci]].length)) + 2
);
const div = colW.map(w => '─'.repeat(w + 2)).join('┼') + '┤';

// 出力組み立て
const lines = [];
lines.push(`売り固定: 乖離率 ≥ 0%（MA戻り）または 15日強制決済  ／  積算損益降順ベスト3`);
lines.push(`全体資金: ${TOTAL_CAPITAL.toLocaleString()}円  ／  戦略投入上限: 当日全体資産の${(STRATEGY_LIMIT*100).toFixed(0)}%  ／  出来高上限: 直近${VOL_DAYS}日平均の${(VOL_LIMIT_PCT*100).toFixed(2)}%  ／  買付額=min(戦略上限, 出来高上限)\n`);
lines.push(div);
lines.push(headers.map((h, i) => pad(h, colW[i])).join(' │ ') + ' │');
lines.push(div);

for (let ri = 0; ri < allRows.length; ri++) {
  const r = allRows[ri];
  lines.push(r.cells.map((v, i) => pad(v, colW[i])).join(' │ ') + ' │');
  if (divRows.includes(ri + 1) || ri === allRows.length - 1) {
    lines.push(div);
  }
}

const output = lines.join('\n');

// コンソール表示
console.log(output);

// TXT保存
const TXT_PATH = path.resolve(__dirname, '..', '..', '資源・個別', 'SILVER', 'results', '_dev_table.txt');
fs.writeFileSync(TXT_PATH, output, 'utf8');
console.error(`保存(txt): ${TXT_PATH}`);

// ── CSV生成ユーティリティ ────────────────────────────────────────────
const csvHeaders = ['MA', '買いゾーン', '売り閾値', 'リターン%', '積算損益(円)', '最大DD', 'シャープ', '平均保持', 'トレード数'];

function toCell(v) {
  return '"' + v.replace(/,/g, '').replace('円','').replace('日','').replace('件','').replace('%','') + '"';
}

function buildCsvSection(label, rowGroups) {
  const lines = [label, csvHeaders.map(h => `"${h}"`).join(',')];
  for (const rows of rowGroups) {
    for (const r of rows) lines.push(r.cells.map(toCell).join(','));
    lines.push(',,,,,,,,'); // グループ区切り空行
  }
  return lines;
}

// ── ベスト3 CSV（積算損益降順）────────────────────────────────────────
const bestCsvLines = buildCsvSection(
  `"売り固定: 乖離率>=0% / 全体資金:${TOTAL_CAPITAL.toLocaleString()}円 / 戦略投入上限:${(STRATEGY_LIMIT*100).toFixed(0)}% / 出来高上限:${(VOL_LIMIT_PCT*100).toFixed(2)}% / 【積算損益 ベスト3】"`,
  MA_PERIODS.map(period => allRows.filter(r => r.maPeriod === period))
);

// ── ワースト3 算出 ────────────────────────────────────────────────────
// 積算損益ワースト3（低い順）
const pnlWorstRows  = [];
// DDワースト3（高い順 = リスク大）
const ddWorstRows   = [];

for (const period of MA_PERIODS) {
  const ma     = calcMA(period);
  const scored = [];
  for (const th of THRESHOLDS) {
    const trades = backtest(ma, th);
    const m      = calcMetrics(trades);
    if (!m) continue;
    scored.push({ th, ...m });
  }

  // 積算損益ワースト3（昇順）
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

  // DDワースト3（降順）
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

const pnlWorstCsvLines = buildCsvSection(
  '【積算損益 ワースト3】',
  pnlWorstRows
);
const ddWorstCsvLines = buildCsvSection(
  '【最大DD ワースト3（DD高い順）】',
  ddWorstRows
);

// ── CSV保存（ベスト・ワースト一体） ────────────────────────────────────
const CSV_PATH = path.resolve(__dirname, '..', '..', '資源・個別', 'SILVER', 'results', '_dev_table.csv');
const allCsvLines = [
  ...bestCsvLines,
  '',
  ...pnlWorstCsvLines,
  '',
  ...ddWorstCsvLines,
];
fs.writeFileSync(CSV_PATH, '\uFEFF' + allCsvLines.join('\r\n'), 'utf8');
console.error(`保存(csv): ${CSV_PATH}`);

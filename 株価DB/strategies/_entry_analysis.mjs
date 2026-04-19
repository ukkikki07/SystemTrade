#!/usr/bin/env node
/**
 * 翌日買付方法別バックテスト
 * MA25d × 買いシグナル: 乖離率 ≤ -6.0%（固定）
 *
 * 買付方法:
 *   1. 寄成      : 翌日始値で必ず約定
 *   2. 翌日指値  : 指値 = シグナル日終値 × (1+offset)
 *                  始値 ≤ 指値 → 始値で約定
 *                  始値 > 指値 かつ 安値 ≤ 指値 → 指値で約定
 *   3. 寄付指値  : 始値 ≤ 指値 のときのみ始値で約定
 *
 * オフセット: +8.0% 〜 -8.0%（0.5%刻み、33水準）
 * 売り: 乖離率 ≥ 0%（MA戻り）または 15日強制決済
 *
 * Usage: node strategies/_entry_analysis.mjs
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
const MAX_HOLD       = 15;
const MA_PERIOD      = 25;
const BUY_DEV        = -0.06;   // シグナル: 乖離率 ≤ -6.0%
const SELL_DEV       = 0.0;     // 売り: 乖離率 ≥ 0%

// オフセット: +8.0% → -8.0%（0.5%刻み = 33水準）
const OFFSETS = Array.from({ length: 33 }, (_, i) => (8.0 - i * 0.5) / 100);

// ── データ読み込み ──────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT PRE_KAKAKU1 AS o, PRE_KAKAKU2 AS h, PRE_KAKAKU3 AS l,
          PRE_KAKAKU4 AS c, DEKIDAKA AS vol
   FROM T_KABUKA WHERE CODE = '1542' ORDER BY DT ASC`
).all();
db.close();
const opens  = rows.map(r => r.o);
const lows   = rows.map(r => r.l);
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

// ── バックテスト ─────────────────────────────────────────────────────
// entryType: 'yorinari' | 'tsukisashi' | 'yorisashi'
// offset: 指値オフセット（yorinariでは無視）
function backtest(entryType, offset) {
  const trades         = [];
  let inTrade          = false;
  let entryDayIdx      = 0;
  let entryPrice       = 0;
  let posSize          = 0;
  let cumPnl           = 0;
  let filledCount      = 0;
  let signalCount      = 0;
  let pendingSignalDay = -1; // シグナル日（翌日エントリー待ち）

  for (let i = 0; i < N; i++) {

    // ─ Step1: 翌日エントリー試行 ──────────────────────────────────────
    if (!inTrade && pendingSignalDay >= 0) {
      const sd         = pendingSignalDay;
      const limitPrice = closes[sd] * (1 + offset);
      let filled = false;
      let ep     = 0;

      if (entryType === 'yorinari') {
        // 寄成: 始値で必ず約定
        filled = true;
        ep     = opens[i];
      } else if (entryType === 'tsukisashi') {
        // 翌日指値: 始値 ≤ 指値 → 始値約定 / 安値 ≤ 指値 → 指値約定
        if (opens[i] <= limitPrice) {
          filled = true; ep = opens[i];
        } else if (lows[i] <= limitPrice) {
          filled = true; ep = limitPrice;
        }
      } else {
        // 寄付指値: 始値 ≤ 指値 のときのみ始値約定
        if (opens[i] <= limitPrice) {
          filled = true; ep = opens[i];
        }
      }

      pendingSignalDay = -1;

      if (filled) {
        filledCount++;
        const totalAssets   = TOTAL_CAPITAL + cumPnl;
        const strategyLimit = totalAssets * STRATEGY_LIMIT;
        posSize     = Math.min(strategyLimit, getVolCap(sd)); // シグナル日の出来高上限を使用
        entryDayIdx = i;
        entryPrice  = ep;
        inTrade     = true;
      }
    }

    // ─ Step2: 売り判定（当日終値）────────────────────────────────────
    if (inTrade && ma[i] !== null) {
      const hold = i - entryDayIdx;
      const dev  = (closes[i] - ma[i]) / ma[i];
      if (dev >= SELL_DEV || hold >= MAX_HOLD) {
        const ret    = (closes[i] - entryPrice) / entryPrice;
        const pnlYen = Math.round(posSize * ret);
        cumPnl += pnlYen;
        trades.push({ r: ret, hold, posSize, pnlYen });
        inTrade = false;
      }
    }

    // ─ Step3: 新規シグナル検出（翌日がある日のみ）──────────────────────
    if (!inTrade && pendingSignalDay < 0 && ma[i] !== null && i + 1 < N) {
      const dev = (closes[i] - ma[i]) / ma[i];
      if (dev <= BUY_DEV) {
        pendingSignalDay = i;
        signalCount++;
      }
    }
  }

  return { trades, filledCount, signalCount };
}

// ── メトリクス計算 ──────────────────────────────────────────────────────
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

// ── 計算実行 ────────────────────────────────────────────────────────────
process.stderr.write(`MA${MA_PERIOD}日 × 買い${(BUY_DEV*100).toFixed(1)}%以下  翌日買付方法別分析中...\n`);

const ZERO_METRICS = { totalReturn: 0, cumPnlYen: 0, maxDD: 0, sharpe: 0, n: 0, winRate: 0, avgHold: 0 };

function buildRow(method, offset, fillRate, m) {
  const met = m || ZERO_METRICS;
  return { method, offset, fillRate, ...met };
}

const results = [];

// ─ 寄成 ────────────────────────────────────────────────────────────────
{
  const { trades, filledCount, signalCount } = backtest('yorinari', 0);
  const m = calcMetrics(trades);
  results.push(buildRow('寄成', null, signalCount > 0 ? filledCount / signalCount : 1, m));
}

// ─ 翌日指値 ─────────────────────────────────────────────────────────────
for (const ofs of OFFSETS) {
  const { trades, filledCount, signalCount } = backtest('tsukisashi', ofs);
  const m = calcMetrics(trades);
  results.push(buildRow('翌日指値', ofs, signalCount > 0 ? filledCount / signalCount : 0, m));
}

// ─ 寄付指値 ─────────────────────────────────────────────────────────────
for (const ofs of OFFSETS) {
  const { trades, filledCount, signalCount } = backtest('yorisashi', ofs);
  const m = calcMetrics(trades);
  results.push(buildRow('寄付指値', ofs, signalCount > 0 ? filledCount / signalCount : 0, m));
}

// ── CSV出力 ─────────────────────────────────────────────────────────────
function q(v) { return `"${v}"`; }

const csvHeaders = ['買付方法', '指値オフセット', 'リターン%', '積算損益(円)', '最大DD', 'シャープ', '平均保持', 'トレード数', '約定率%'];

function toDataRow(r) {
  return [
    q(r.method),
    r.offset === null ? q('—') : q(`${(r.offset >= 0 ? '+' : '')}${(r.offset * 100).toFixed(1)}%`),
    q(`${(r.totalReturn * 100).toFixed(2)}`),
    q(`${r.cumPnlYen.toLocaleString('ja-JP')}`),
    q(`${(r.maxDD * 100).toFixed(2)}`),
    q(`${r.sharpe.toFixed(2)}`),
    q(`${r.avgHold.toFixed(1)}`),
    q(`${r.n}`),
    q(`${(r.fillRate * 100).toFixed(1)}`),
  ].join(',');
}

const csvLines = [
  q(`MA${MA_PERIOD}日 × 買い乖離率${(BUY_DEV*100).toFixed(1)}%以下 固定  ／  翌日買付方法別分析  ／  売り: 乖離率≥0% または${MAX_HOLD}日強制決済`),
  q(`全体資金: ${TOTAL_CAPITAL.toLocaleString()}円  ／  戦略投入上限: 当日全体資産の${(STRATEGY_LIMIT*100).toFixed(0)}%  ／  出来高上限: 直近${VOL_DAYS}日平均の${(VOL_LIMIT_PCT*100).toFixed(2)}%  ／  買付額=min(戦略上限, 出来高上限)`),
  '',
  q('【寄成】'),
  csvHeaders.map(q).join(','),
  toDataRow(results.find(r => r.method === '寄成')),
  '',
  q('【翌日指値（始値≤指値→始値約定 ／ 安値≤指値→指値約定）】'),
  csvHeaders.map(q).join(','),
  ...results.filter(r => r.method === '翌日指値').map(toDataRow),
  '',
  q('【寄付指値（始値≤指値のときのみ始値約定）】'),
  csvHeaders.map(q).join(','),
  ...results.filter(r => r.method === '寄付指値').map(toDataRow),
];

const OUT_PATH = path.resolve(
  __dirname, '..', '..', '資源・個別', 'SILVER', 'results', '_entry_analysis.csv'
);
fs.writeFileSync(OUT_PATH, '\uFEFF' + csvLines.join('\r\n'), 'utf8');
process.stderr.write(`保存: ${OUT_PATH}\n`);
console.log('完了');

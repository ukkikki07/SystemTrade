#!/usr/bin/env node
/**
 * GOLD (1540) MA5d 押し目買い戦略 バックテスト
 *
 * 買付: MA5d 乖離率 ≤ -2.5% → 翌日寄成（始値）
 * 売付: MA5d 乖離率 ≥ -1.0% または 15日経過 → 翌日寄成（始値）
 *
 * Usage: node strategies/_ma5_gold_final.mjs
 */
import { createRequire } from 'module';
import fs   from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require  = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { createCanvas } = require('canvas');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DB  = path.resolve(__dirname, '..', 'STOCK.db');

const CODE           = '1540';
const TOTAL_CAPITAL  = 3_000_000;
const STRATEGY_LIMIT = 0.50;
const VOL_DAYS       = 10;
const VOL_LIMIT_PCT  = 0.0020;
const MAX_HOLD       = 15;
const MA_PERIOD      = 5;
const BUY_DEV        = -0.025;  // 買いシグナル: 乖離率 ≤ -2.5%
const SELL_DEV       = -0.010;  // 売りシグナル: 乖離率 ≥ -1.0%

// ── データ読み込み ──────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT DT AS dt, PRE_KAKAKU1 AS o, PRE_KAKAKU2 AS h, PRE_KAKAKU3 AS l,
          PRE_KAKAKU4 AS c, DEKIDAKA AS vol
   FROM T_KABUKA WHERE CODE = ? ORDER BY DT ASC`
).all(CODE);
db.close();
const dates  = rows.map(r => r.dt);
const opens  = rows.map(r => r.o);
const closes = rows.map(r => r.c);
const vols   = rows.map(r => r.vol);
const N      = closes.length;

process.stderr.write(`データ: ${N} 件 (${dates[0]} 〜 ${dates[N-1]})\n`);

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

// ── MA計算 ─────────────────────────────────────────────────────────────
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
const trades         = [];
let inTrade          = false;
let entryDayIdx      = 0;
let entryPrice       = 0;
let posSize          = 0;
let cumPnl           = 0;
let pendingBuyDay    = -1;
let pendingSellDay   = -1;
let currentSignalDay = -1;

for (let i = 0; i < N; i++) {

  // ─ 寄付: 売り執行 ───────────────────────────────────────────────────
  if (inTrade && pendingSellDay === i - 1) {
    const exitPrice = opens[i];
    const ret       = (exitPrice - entryPrice) / entryPrice;
    const pnlYen    = Math.round(posSize * ret);
    const holdDays  = pendingSellDay - entryDayIdx;
    cumPnl += pnlYen;
    trades.push({
      buySignalDate: dates[currentSignalDay] ?? '',
      entryDate:     dates[entryDayIdx],
      exitDate:      dates[i],
      entryPrice,
      exitPrice,
      ret,
      holdDays,
      posSize,
      pnlYen,
      cumPnl,
    });
    inTrade        = false;
    pendingSellDay = -1;
  }

  // ─ 寄付: 買い執行 ───────────────────────────────────────────────────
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

  // ─ 終値: 売りシグナル判定 ───────────────────────────────────────────
  if (inTrade && ma[i] !== null && pendingSellDay < 0) {
    const hold = i - entryDayIdx;
    const dev  = (closes[i] - ma[i]) / ma[i];
    if ((dev >= SELL_DEV || hold >= MAX_HOLD) && i + 1 < N) {
      pendingSellDay = i;
    }
  }

  // ─ 終値: 買いシグナル判定 ───────────────────────────────────────────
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
process.stderr.write(`\n【GOLD (${CODE}) MA${MA_PERIOD}d 押し目買い戦略】\n`);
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

const yearHeaders = ['年', '損益(円)', 'トレード数'];
const yearRows = Object.entries(byYear).sort().map(([yr, v]) =>
  [q(yr), q(`${v.pnl.toLocaleString('ja-JP')}`), q(`${v.n}`)].join(',')
);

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
  q(`GOLD (${CODE})  MA${MA_PERIOD}d 押し目買い戦略  買付:乖離率≤${(BUY_DEV*100).toFixed(1)}% 翌日寄成  ／  売付:乖離率≥${(SELL_DEV*100).toFixed(1)}% または${MAX_HOLD}日 翌日寄成`),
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
  __dirname, '..', '..', '資源・個別', 'GOLD', 'results', '_ma5_final.csv'
);
fs.writeFileSync(OUT_PATH, '\uFEFF' + csvLines.join('\r\n'), 'utf8');
process.stderr.write(`保存: ${OUT_PATH}\n`);

// ── 累積損益チャート ─────────────────────────────────────────────────
{
  const W = 900, H = 500;
  const ML = 90, MT = 60, MW = 740, MH = 370;

  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, W, H);

  // 累積損益の推移（トレード完了時点）
  const pnlSeries = [0, ...trades.map(t => t.cumPnl)];
  const labels    = ['開始', ...trades.map(t => t.exitDate)];
  const nPts      = pnlSeries.length;

  const minY = Math.min(...pnlSeries);
  const maxY = Math.max(...pnlSeries);
  const padY = (maxY - minY) * 0.08 || 50000;
  const yMin = minY - padY;
  const yMax = maxY + padY;
  const rangeY = yMax - yMin;

  function px(i) { return ML + (i / (nPts - 1)) * MW; }
  function py(v) { return MT + MH - ((v - yMin) / rangeY) * MH; }

  // グリッド（5分割）
  for (let gi = 0; gi <= 4; gi++) {
    const v = yMin + (rangeY / 4) * gi;
    const y = py(v);
    ctx.strokeStyle = '#E5E7EB'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(ML, y); ctx.lineTo(ML + MW, y); ctx.stroke();
    const absV = Math.abs(v);
    const lbl  = absV >= 1_000_000 ? `${(v/1_000_000).toFixed(2)}M`
               : absV >= 1_000     ? `${Math.round(v/1_000)}k`
               : v.toFixed(0);
    ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(lbl, ML - 8, y);
  }

  // 0円ライン
  if (yMin < 0 && yMax > 0) {
    const y0 = py(0);
    ctx.setLineDash([6, 3]); ctx.strokeStyle = '#9CA3AF'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(ML, y0); ctx.lineTo(ML + MW, y0); ctx.stroke();
    ctx.setLineDash([]);
  }

  // 枠
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  ctx.strokeRect(ML, MT, MW, MH);

  // 折れ線（ステップ形状）
  ctx.strokeStyle = '#2563EB'; ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 0; i < nPts; i++) {
    const x = px(i), y = py(pnlSeries[i]);
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();

  // 塗り（グラデーション）
  const grad = ctx.createLinearGradient(0, MT, 0, MT + MH);
  grad.addColorStop(0, 'rgba(37,99,235,0.20)');
  grad.addColorStop(1, 'rgba(37,99,235,0.02)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(px(0), py(0));
  for (let i = 0; i < nPts; i++) ctx.lineTo(px(i), py(pnlSeries[i]));
  ctx.lineTo(px(nPts - 1), py(0));
  ctx.closePath();
  ctx.fill();

  // 各トレードの点
  for (let i = 1; i < nPts; i++) {
    const x = px(i), y = py(pnlSeries[i]);
    const isWin = trades[i-1].ret > 0;
    ctx.fillStyle = isWin ? '#16A34A' : '#DC2626';
    ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fill();
  }

  // X軸ラベル（年のみ表示）
  ctx.fillStyle = '#374151'; ctx.font = '10px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  let lastYr = '';
  for (let i = 1; i < nPts; i++) {
    const yr = String(labels[i]).slice(0, 4);
    if (yr !== lastYr) {
      ctx.fillText(yr, px(i), MT + MH + 5);
      lastYr = yr;
    }
  }

  // タイトル
  ctx.fillStyle = '#111827'; ctx.font = 'bold 14px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText(`GOLD (${CODE})  MA${MA_PERIOD}d  累積損益`, W / 2, 12);
  ctx.fillStyle = '#6B7280'; ctx.font = '11px sans-serif';
  ctx.fillText(
    `買:乖離率≤${(BUY_DEV*100).toFixed(1)}% 翌寄成  ／  売:乖離率≥${(SELL_DEV*100).toFixed(1)}% or ${MAX_HOLD}日 翌寄成  ／  ${n}件 勝率${(wins/n*100).toFixed(1)}%  DD${(maxDD*100).toFixed(2)}%  Sharpe ${sharpe.toFixed(2)}`,
    W / 2, 32
  );

  // Y軸ラベル
  ctx.save();
  ctx.translate(14, MT + MH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
  ctx.fillText('累積損益（円）', 0, 0);
  ctx.restore();

  // 最終損益の注記
  const finalPnl = pnlSeries[nPts - 1];
  const sign = finalPnl >= 0 ? '+' : '';
  ctx.fillStyle = '#1D4ED8'; ctx.font = 'bold 12px sans-serif';
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(
    `最終: ${sign}${finalPnl.toLocaleString('ja-JP')}円`,
    px(nPts - 1) - 140, py(finalPnl) - 14
  );

  const PNG_PATH = path.resolve(
    __dirname, '..', '..', '資源・個別', 'GOLD', 'results', 'charts', '_ma5_equity.png'
  );
  fs.writeFileSync(PNG_PATH, canvas.toBuffer('image/png'));
  process.stderr.write(`チャート: ${PNG_PATH}\n`);
}

console.log('完了');

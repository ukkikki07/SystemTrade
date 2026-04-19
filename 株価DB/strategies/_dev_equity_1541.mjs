#!/usr/bin/env node
/**
 * PLATINUM (1541) MA期間別 累積損益チャート（日付ベース・資金制限適用）
 *
 * 各MA期間について、全閾値（0%〜-10%）の累積損益を
 * 日付軸で描画。資金制限（出来高・戦略上限）適用済み。
 *
 * Usage: node strategies/_dev_equity_1541.mjs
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

const CODE           = '1541';
const TOTAL_CAPITAL  = 3_000_000;
const STRATEGY_LIMIT = 0.50;
const VOL_DAYS       = 10;
const VOL_LIMIT_PCT  = 0.0020;
const MAX_HOLD       = 15;
const SELL_LEVEL     = 0.0;
const THRESHOLDS     = [0, -0.01, -0.02, -0.03, -0.04, -0.05,
                        -0.06, -0.07, -0.08, -0.09, -0.10];
const MA_PERIODS     = [3, 5, 10, 15, 20, 25, 50, 75, 100, 125, 200, 250, 300];

const OUT_DIR = path.resolve(
  __dirname, '..', '..', '資源・個別', 'PLATINUM', 'results', 'charts', 'dev_analysis'
);

// ── データ読み込み ──────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT DT AS dt, PRE_KAKAKU4 AS close, DEKIDAKA AS vol
   FROM T_KABUKA WHERE CODE = ? ORDER BY DT ASC`
).all(CODE);
db.close();
const dates  = rows.map(r => r.dt);
const closes = rows.map(r => r.close);
const vols   = rows.map(r => r.vol);
const N      = closes.length;

// ── 出来高ベース買付上限 ─────────────────────────────────────────────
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

// ── バックテスト（日付ベース累積損益） ──────────────────────────────────
// 戻り値: { dateIdxs, pnls } — 各トレード決済時点の日付インデックスと累積損益
function backtest(ma, threshold) {
  const dateIdxs = [0];
  const pnls     = [0];
  let cumPnl = 0;
  let inTrade = false, entryIdx = 0, entryPrice = 0, posSize = 0;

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
        const ret = (closes[i] - entryPrice) / entryPrice;
        cumPnl += Math.round(posSize * ret);
        dateIdxs.push(i);
        pnls.push(cumPnl);
        inTrade = false;
      }
    }
  }
  return { dateIdxs, pnls };
}

// ── カラーパレット ──────────────────────────────────────────────────────
const COLORS = [
  '#9CA3AF', '#60A5FA', '#34D399', '#A3E635', '#FACC15',
  '#FB923C', '#F87171', '#EF4444', '#DC2626', '#7C3AED', '#1D4ED8',
];

// ── チャート描画 ────────────────────────────────────────────────────────
function drawChart(period, allResults, outPath) {
  const W = 1100, H = 580;
  const ML = 95, MT = 65, MW = 750, MH = 430;
  const LX = ML + MW + 20;

  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

  // Y範囲
  const allVals = allResults.flatMap(r => r.pnls);
  const rawMin  = Math.min(...allVals);
  const rawMax  = Math.max(...allVals);
  const padY    = (rawMax - rawMin) * 0.06 || 50000;
  const yMin    = rawMin - padY;
  const yMax    = rawMax + padY;
  const rangeY  = yMax - yMin;

  function px(dateIdx) { return ML + (dateIdx / (N - 1)) * MW; }
  function py(v)       { return MT + MH - ((v - yMin) / rangeY) * MH; }

  // 年グリッド
  let prevYr = '';
  for (let i = 0; i < N; i++) {
    const yr = String(dates[i]).slice(0, 4);
    if (yr !== prevYr) {
      const x = px(i);
      ctx.strokeStyle = '#E5E7EB'; ctx.lineWidth = 0.5;
      ctx.beginPath(); ctx.moveTo(x, MT); ctx.lineTo(x, MT + MH); ctx.stroke();
      ctx.fillStyle = '#9CA3AF'; ctx.font = '9px sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(yr, x, MT + MH + 4);
      prevYr = yr;
    }
  }

  // Y軸グリッド・ラベル
  for (let gi = 0; gi <= 4; gi++) {
    const v = yMin + (rangeY / 4) * gi;
    const y = py(v);
    ctx.strokeStyle = '#E5E7EB'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(ML, y); ctx.lineTo(ML + MW, y); ctx.stroke();
    const absV = Math.abs(v);
    const lbl  = absV >= 1_000_000 ? `${(v/1_000_000).toFixed(2)}M`
               : absV >= 1_000     ? `${Math.round(v/1_000)}k`
               : v.toFixed(0);
    ctx.fillStyle = '#374151'; ctx.font = '10px sans-serif';
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(lbl, ML - 6, y);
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

  // 各閾値の折れ線（日付ベース・ステップ形状）
  for (let ti = THRESHOLDS.length - 1; ti >= 0; ti--) {
    const { dateIdxs, pnls } = allResults[ti];
    if (pnls.length <= 1) continue;
    ctx.strokeStyle = COLORS[ti]; ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let pi = 0; pi < pnls.length; pi++) {
      const x = px(dateIdxs[pi]);
      const y = py(pnls[pi]);
      if (pi === 0) {
        ctx.moveTo(x, y);
      } else {
        // ステップ: 前の値を横に伸ばしてから縦に
        ctx.lineTo(x, py(pnls[pi - 1]));
        ctx.lineTo(x, y);
      }
    }
    // 最終日まで水平に延ばす
    ctx.lineTo(px(N - 1), py(pnls[pnls.length - 1]));
    ctx.stroke();
  }

  // タイトル
  ctx.fillStyle = '#111827'; ctx.font = 'bold 13px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText(`PLATINUM (${CODE})  MA${period}日  乖離率別 累積損益（日付軸・資金制限適用）`, W / 2 - 60, 10);
  ctx.fillStyle = '#6B7280'; ctx.font = '10px sans-serif';
  ctx.fillText(
    `買い: 乖離率≦閾値 当日終値  ／  売り: 乖離率≧0% or ${MAX_HOLD}日強制決済  ／  投入額=min(全体資産×${(STRATEGY_LIMIT*100).toFixed(0)}%, 出来高平均×${(VOL_LIMIT_PCT*100).toFixed(2)}%)`,
    W / 2 - 60, 28
  );

  // Y軸ラベル
  ctx.save();
  ctx.translate(13, MT + MH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#374151'; ctx.font = '10px sans-serif';
  ctx.fillText('累積損益（円）', 0, 0);
  ctx.restore();

  // 凡例
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  let ly = MT + 4;
  for (let ti = 0; ti < THRESHOLDS.length; ti++) {
    const { pnls } = allResults[ti];
    const trades   = pnls.length - 1;
    const finalPnl = pnls[pnls.length - 1];
    const sign     = finalPnl >= 0 ? '+' : '';
    const pnlStr   = Math.abs(finalPnl) >= 1_000_000
                   ? `${sign}${(finalPnl/1_000_000).toFixed(2)}M`
                   : `${sign}${Math.round(finalPnl/1_000)}k`;
    ctx.fillStyle = COLORS[ti];
    ctx.fillRect(LX, ly + 4, 16, 3);
    ctx.fillStyle = '#111827'; ctx.font = '10px sans-serif';
    const th = (THRESHOLDS[ti] * 100).toFixed(0);
    ctx.fillText(`${th.padStart(3)}%  ${String(trades).padStart(3)}件  ${pnlStr}`, LX + 21, ly + 6);
    ly += 19;
  }

  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
}

// ── メイン ──────────────────────────────────────────────────────────────
console.log('チャート生成中（日付軸・資金制限適用）...\n');

for (const period of MA_PERIODS) {
  const ma         = calcMA(period);
  const allResults = THRESHOLDS.map(th => backtest(ma, th));
  const fname      = `${CODE}_equity_ma${String(period).padStart(3, '0')}.png`;
  const outPath    = path.join(OUT_DIR, fname);
  drawChart(period, allResults, outPath);
  console.log(`  MA${String(period).padStart(3)}日 → ${fname}`);
}

console.log(`\n完了 : ${OUT_DIR}`);

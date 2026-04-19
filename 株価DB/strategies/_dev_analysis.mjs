#!/usr/bin/env node
/**
 * 乖離率別 累積損益チャート生成
 *
 * 買い条件 : dev <= threshold（シングルパラメータ、0%〜-10%を1%刻み）
 * 売り条件 : dev >= 0%（MA戻り）または MAX_HOLD日 強制決済
 * MA期間   : 3,5,10,15,20,25,50,75,100,125,200,250,300日
 *
 * Usage: node strategies/_dev_analysis.mjs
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

const BASE_CAP   = 1_000_000;
const MAX_HOLD   = 15;
const SELL_LEVEL = 0.0;   // dev >= 0% で売り
const THRESHOLDS = [0, -0.01, -0.02, -0.03, -0.04, -0.05,
                    -0.06, -0.07, -0.08, -0.09, -0.10];
const MA_PERIODS = [3, 5, 10, 15, 20, 25, 50, 75, 100, 125, 200, 250, 300];

const OUT_DIR = path.resolve(
  __dirname, '..', '..', '資源・個別', 'SILVER', 'results', 'charts', 'dev_analysis'
);
fs.mkdirSync(OUT_DIR, { recursive: true });

// ── データ読み込み ──────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT PRE_KAKAKU4 AS close FROM T_KABUKA WHERE CODE = '1542' ORDER BY DT ASC`
).all();
db.close();
const closes = rows.map(r => r.close);
const N      = closes.length;
console.log(`データ: ${N} 件`);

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

// ── バックテスト（単一閾値）────────────────────────────────────────────
// 戻り値: 累積損益（円）の配列（先頭0、トレードごとに追記）
function backtest(ma, threshold) {
  const pnls = [0];
  let cumPnl = 0;
  let inTrade = false, entryIdx = 0, entryPrice = 0;

  for (let i = 0; i < N; i++) {
    if (ma[i] === null) continue;
    const dev = (closes[i] - ma[i]) / ma[i];
    if (!inTrade) {
      if (dev <= threshold) {
        inTrade = true; entryIdx = i; entryPrice = closes[i];
      }
    } else {
      const hold = i - entryIdx;
      if (dev >= SELL_LEVEL || hold >= MAX_HOLD) {
        cumPnl += Math.round(BASE_CAP * (closes[i] - entryPrice) / entryPrice);
        pnls.push(cumPnl);
        inTrade = false;
      }
    }
  }
  return pnls;
}

// ── カラーパレット（11色、0%=灰〜-10%=紺） ─────────────────────────────
const COLORS = [
  '#9CA3AF', // 0%   gray
  '#60A5FA', // -1%  light blue
  '#34D399', // -2%  green
  '#A3E635', // -3%  lime
  '#FACC15', // -4%  yellow
  '#FB923C', // -5%  orange
  '#F87171', // -6%  salmon
  '#EF4444', // -7%  red
  '#DC2626', // -8%  dark red
  '#7C3AED', // -9%  purple
  '#1D4ED8', // -10% dark blue
];

// ── チャート描画 ────────────────────────────────────────────────────────
function drawChart(period, allPnls, outPath) {
  const W = 1050, H = 580;
  const ML = 90, MT = 60, MW = 730, MH = 430;
  const LX = ML + MW + 20; // 凡例X起点

  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

  // Y範囲
  const allVals = allPnls.flat();
  const rawMin  = Math.min(...allVals);
  const rawMax  = Math.max(...allVals);
  const pad     = (rawMax - rawMin) * 0.05 || 50000;
  const minY    = rawMin - pad;
  const maxY    = rawMax + pad;
  const rangeY  = maxY - minY;

  // グリッド（5分割）
  for (let i = 0; i <= 4; i++) {
    const v = minY + (rangeY / 4) * i;
    const y = MT + MH - ((v - minY) / rangeY) * MH;
    ctx.strokeStyle = '#E5E7EB'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(ML, y); ctx.lineTo(ML + MW, y); ctx.stroke();

    // Y軸ラベル
    ctx.fillStyle   = '#374151';
    ctx.font        = '10px sans-serif';
    ctx.textAlign   = 'right';
    ctx.textBaseline = 'middle';
    const absV = Math.abs(v);
    const lbl  = absV >= 1_000_000 ? `${(v/1_000_000).toFixed(1)}M`
               : absV >= 1_000     ? `${Math.round(v/1_000)}k`
               : v.toFixed(0);
    ctx.fillText(lbl, ML - 6, y);
    ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(ML - 3, y); ctx.lineTo(ML, y); ctx.stroke();
  }

  // 0円ライン
  if (minY < 0 && maxY > 0) {
    const y0 = MT + MH - ((0 - minY) / rangeY) * MH;
    ctx.setLineDash([5, 3]); ctx.strokeStyle = '#9CA3AF'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(ML, y0); ctx.lineTo(ML + MW, y0); ctx.stroke();
    ctx.setLineDash([]);
  }

  // 枠
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  ctx.strokeRect(ML, MT, MW, MH);

  // 各閾値の折れ線（X軸はトレード番号を各ラインで正規化）
  for (let ti = THRESHOLDS.length - 1; ti >= 0; ti--) {
    const pnls = allPnls[ti];
    const n    = pnls.length - 1;
    if (n <= 0) continue;

    ctx.strokeStyle = COLORS[ti];
    ctx.lineWidth   = 1.8;
    ctx.beginPath();
    for (let i = 0; i <= n; i++) {
      const x = ML + (i / n) * MW;
      const y = MT + MH - ((pnls[i] - minY) / rangeY) * MH;
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // タイトル
  ctx.fillStyle   = '#111827';
  ctx.font        = 'bold 13px sans-serif';
  ctx.textAlign   = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText(`SILVER (1542)  MA${period}日  乖離率別 累積損益`, W / 2 - 60, 10);
  ctx.fillStyle = '#6B7280';
  ctx.font      = '10px sans-serif';
  ctx.fillText(
    `買い: 乖離率 ≦ 閾値  ／  売り: 乖離率 ≧ 0% または ${MAX_HOLD}日強制決済`,
    W / 2 - 60, 28
  );

  // 軸ラベル
  ctx.fillStyle   = '#374151';
  ctx.font        = '10px sans-serif';
  ctx.textAlign   = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('← トレード進行（各ライン独立スケール）→', ML + MW / 2, MT + MH + 8);
  ctx.save();
  ctx.translate(13, MT + MH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('累積損益（円）', 0, 0); ctx.restore();

  // 凡例
  ctx.textAlign   = 'left';
  ctx.textBaseline = 'middle';
  let ly = MT + 4;
  for (let ti = 0; ti < THRESHOLDS.length; ti++) {
    const pnls    = allPnls[ti];
    const trades  = pnls.length - 1;
    const finalPnl = pnls[pnls.length - 1];
    const sign    = finalPnl >= 0 ? '+' : '';
    const pnlStr  = Math.abs(finalPnl) >= 1_000_000
                  ? `${sign}${(finalPnl/1_000_000).toFixed(2)}M`
                  : `${sign}${Math.round(finalPnl/1_000)}k`;

    // 色帯
    ctx.fillStyle = COLORS[ti];
    ctx.fillRect(LX, ly + 4, 16, 3);

    // テキスト
    ctx.fillStyle = '#111827';
    ctx.font      = '10px sans-serif';
    const th = (THRESHOLDS[ti] * 100).toFixed(0);
    ctx.fillText(`${th.padStart(3)}%  ${String(trades).padStart(3)}件  ${pnlStr}`, LX + 21, ly + 6);
    ly += 19;
  }

  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
}

// ── メイン ──────────────────────────────────────────────────────────────
console.log('チャート生成中...\n');

for (const period of MA_PERIODS) {
  const ma      = calcMA(period);
  const allPnls = THRESHOLDS.map(th => backtest(ma, th));
  const fname   = `1542_dev_ma${String(period).padStart(3, '0')}.png`;
  const outPath = path.join(OUT_DIR, fname);
  drawChart(period, allPnls, outPath);
  console.log(`  MA${String(period).padStart(3)}日 → ${fname}`);
}

console.log(`\n完了 : ${OUT_DIR}`);

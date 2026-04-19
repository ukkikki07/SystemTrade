#!/usr/bin/env node
import { createRequire } from 'module';
import fs   from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require    = createRequire(import.meta.url);
const Database   = require('better-sqlite3');
const { createCanvas } = require('canvas');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DB  = path.resolve(__dirname, '..', 'STOCK.db');
const OUT_DIR   = path.resolve(__dirname, '..', '..', '資源・個別', 'SILVER', 'results', 'charts');

const CODE         = '1542';
const MA_PERIOD    = 5;
const BUY_DEV      = -0.03;
const BUY_BAND     = 0.01;
const SELL_DEV     = -0.025;
const MAX_HOLD     = 15;
const BASE_CAPITAL = 1_000_000;

// ─── データ読み込み ────────────────────────────────────────────────────
const db    = new Database(STOCK_DB, { readonly: true });
const rows  = db.prepare(`SELECT DT AS dt, PRE_KAKAKU4 AS close FROM T_KABUKA WHERE CODE = ? ORDER BY DT ASC`).all(CODE);
db.close();

// ─── MA計算 ────────────────────────────────────────────────────────────
function calcMA(closes, period) {
  const ma = new Array(closes.length).fill(null);
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i];
    if (i >= period) sum -= closes[i - period];
    if (i >= period - 1) ma[i] = sum / period;
  }
  return ma;
}

// ─── バックテスト ──────────────────────────────────────────────────────
function backtest(prices, useZone) {
  const closes = prices.map(p => p.close);
  const ma     = calcMA(closes, MA_PERIOD);
  const trades = [];
  let inTrade = false, entryIdx = 0, entryPrice = 0;

  for (let i = MA_PERIOD; i < prices.length; i++) {
    const dev = (closes[i] - ma[i]) / ma[i];
    if (!inTrade) {
      const triggered = useZone
        ? (dev >= BUY_DEV - BUY_BAND && dev <= BUY_DEV)   // ゾーン: -4%〜-3%
        : (dev <= BUY_DEV);                                 // 閾値: -3%以下すべて
      if (triggered) {
        inTrade = true; entryIdx = i; entryPrice = closes[i];
      }
    } else {
      const holdDays = i - entryIdx;
      if (dev >= SELL_DEV || holdDays >= MAX_HOLD) {
        trades.push({
          pnl_yen: Math.round(BASE_CAPITAL * (closes[i] - entryPrice) / entryPrice)
        });
        inTrade = false;
      }
    }
  }
  return trades;
}

const zoneT   = backtest(rows, true);
const threshT = backtest(rows, false);

console.log(`ゾーン (-4%〜-3%)  : ${zoneT.length} 件, 累積: ${zoneT.reduce((s,t)=>s+t.pnl_yen,0).toLocaleString()} 円`);
console.log(`閾値 (-3%以下すべて): ${threshT.length} 件, 累積: ${threshT.reduce((s,t)=>s+t.pnl_yen,0).toLocaleString()} 円`);

// ─── チャート描画 ──────────────────────────────────────────────────────
const [W, H, ML, MT, MW, MH] = [860, 540, 90, 50, 710, 400];
const canvas = createCanvas(W, H);
const ctx    = canvas.getContext('2d');
ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

function cumPnls(trades) {
  let s = 0;
  return [0, ...trades.map(t => { s += t.pnl_yen; return s; })];
}

const zPnls = cumPnls(zoneT);
const tPnls = cumPnls(threshT);
const allV  = [...zPnls, ...tPnls];
const minY  = Math.min(...allV);
const maxY  = Math.max(...allV);
const rangeY = maxY - minY || 1;

function toY(v) { return MT + MH - ((v - minY) / rangeY) * MH; }

// グリッド
const ticks = 5;
ctx.strokeStyle = '#E5E7EB'; ctx.lineWidth = 0.5;
for (let i = 0; i <= ticks; i++) {
  const v = minY + (rangeY / ticks) * i;
  const y = toY(v);
  ctx.beginPath(); ctx.moveTo(ML, y); ctx.lineTo(ML + MW, y); ctx.stroke();
  ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  ctx.fillText(Math.round(v / 1000) + 'k', ML - 6, y);
}

// 枠
ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
ctx.strokeRect(ML, MT, MW, MH);

// 0ライン
if (minY < 0 && maxY > 0) {
  const y0 = toY(0);
  ctx.setLineDash([4, 3]); ctx.strokeStyle = '#9CA3AF'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(ML, y0); ctx.lineTo(ML + MW, y0); ctx.stroke();
  ctx.setLineDash([]);
}

// タイトル
ctx.fillStyle = '#111827'; ctx.font = 'bold 13px sans-serif';
ctx.textAlign = 'center'; ctx.textBaseline = 'top';
ctx.fillText(`${CODE} MA${MA_PERIOD} 買いゾーン比較  売り: ${SELL_DEV*100}%閾値 / 強制${MAX_HOLD}日`, W / 2, 12);

// 折れ線
function drawLine(pnls, color, lw) {
  const n = pnls.length - 1;
  ctx.strokeStyle = color; ctx.lineWidth = lw;
  ctx.beginPath();
  pnls.forEach((v, i) => {
    const x = ML + (i / n) * MW;
    const y = toY(v);
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.stroke();
}

drawLine(threshT.length > 0 ? cumPnls(threshT) : [0], '#F97316', 1.8);  // オレンジ: 閾値
drawLine(zPnls, '#2563EB', 2.5);                                          // 青: ゾーン

// 凡例
const legend = [
  { color: '#2563EB', lw: 2.5, label: `ゾーン買い (-4%〜-3%)  ${zoneT.length}件  累積${Math.round(zPnls[zPnls.length-1]/1000)}k円` },
  { color: '#F97316', lw: 1.8, label: `閾値買い (-3%以下すべて)  ${threshT.length}件  累積${Math.round(tPnls[tPnls.length-1]/1000)}k円` },
];
legend.forEach(({ color, lw, label }, i) => {
  const lx = ML + 10, ly = MT + 16 + i * 22;
  ctx.strokeStyle = color; ctx.lineWidth = lw;
  ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lx + 28, ly); ctx.stroke();
  ctx.fillStyle = '#111827'; ctx.font = '12px sans-serif';
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(label, lx + 34, ly);
});

// X軸ラベル
ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
ctx.textAlign = 'center'; ctx.textBaseline = 'top';
const maxN = Math.max(zPnls.length, tPnls.length) - 1;
[0, 0.25, 0.5, 0.75, 1].forEach(r => {
  ctx.fillText(Math.round(r * maxN), ML + r * MW, MT + MH + 6);
});
ctx.fillText('トレード番号', ML + MW / 2, MT + MH + 22);

const outPath = path.join(OUT_DIR, `${CODE}_zone_vs_threshold.png`);
fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
console.log(`→ ${outPath}`);

#!/usr/bin/env node
/**
 * SILVER (1542) パラメータ感度分析 + ヒートマップ
 * 採用値: 買い -6.0% / 売り -5.0%（翌日寄成）
 *
 * 買い閾値: -3.5% 〜 -8.5%（0.5%刻み）
 * 売り閾値: -2.0% 〜 -7.0%（0.5%刻み）
 * ※ 売り閾値 > 買い閾値 の組み合わせのみ有効
 *
 * Usage: node strategies/_sensitivity_silver.mjs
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

const TOTAL_CAPITAL  = 3_000_000;
const STRATEGY_LIMIT = 0.50;
const VOL_DAYS       = 10;
const VOL_LIMIT_PCT  = 0.0020;
const MAX_HOLD       = 15;
const MA_PERIOD      = 25;

// 採用値
const ADOPTED_BUY  = -0.06;
const ADOPTED_SELL = -0.05;

// 探索範囲
const BUY_LEVELS  = Array.from({ length: 11 }, (_, i) => -0.035 - i * 0.005); // -3.5%〜-8.5%
const SELL_LEVELS = Array.from({ length: 15 }, (_, i) =>  0.000 - i * 0.005); //  0.0%〜-7.0%

// ── データ ──────────────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(
  `SELECT DT AS dt, PRE_KAKAKU1 AS o, PRE_KAKAKU4 AS c, DEKIDAKA AS vol
   FROM T_KABUKA WHERE CODE = '1542' ORDER BY DT ASC`
).all();
db.close();
const dates  = rows.map(r => r.dt);
const opens  = rows.map(r => r.o);
const closes = rows.map(r => r.c);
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

// ── バックテスト（翌日寄成） ────────────────────────────────────────────
function backtest(buyDev, sellDev) {
  const trades         = [];
  let inTrade          = false;
  let entryDayIdx      = 0;
  let entryPrice       = 0;
  let posSize          = 0;
  let cumPnl           = 0;
  let pendingBuyDay    = -1;
  let pendingSellDay   = -1;

  for (let i = 0; i < N; i++) {
    if (inTrade && pendingSellDay === i - 1) {
      const ret    = (opens[i] - entryPrice) / entryPrice;
      const pnlYen = Math.round(posSize * ret);
      const hold   = pendingSellDay - entryDayIdx;
      cumPnl += pnlYen;
      trades.push({ ret, hold, pnlYen, cumPnl });
      inTrade        = false;
      pendingSellDay = -1;
    }
    if (!inTrade && pendingBuyDay === i - 1) {
      const totalAssets   = TOTAL_CAPITAL + cumPnl;
      posSize          = Math.min(totalAssets * STRATEGY_LIMIT, getVolCap(pendingBuyDay));
      entryPrice       = opens[i];
      entryDayIdx      = i;
      inTrade          = true;
      pendingBuyDay    = -1;
    }
    if (inTrade && ma[i] !== null && pendingSellDay < 0) {
      const hold = i - entryDayIdx;
      const dev  = (closes[i] - ma[i]) / ma[i];
      if ((dev >= sellDev || hold >= MAX_HOLD) && i + 1 < N) {
        pendingSellDay = i;
      }
    }
    if (!inTrade && pendingBuyDay < 0 && ma[i] !== null && i + 1 < N) {
      const dev = (closes[i] - ma[i]) / ma[i];
      if (dev <= buyDev) pendingBuyDay = i;
    }
  }
  return trades;
}

// ── メトリクス計算 ──────────────────────────────────────────────────────
function calcMetrics(trades) {
  const n = trades.length;
  if (n === 0) return null;
  const rs          = trades.map(t => t.ret);
  const totalReturn = rs.reduce((a, r) => a * (1 + r), 1) - 1;
  const wins        = rs.filter(r => r > 0).length;
  const avgHold     = trades.reduce((s, t) => s + t.hold, 0) / n;
  let peak = 1, maxDD = 0, cur = 1;
  for (const r of rs) {
    cur *= (1 + r); if (cur > peak) peak = cur;
    maxDD = Math.max(maxDD, (peak - cur) / peak);
  }
  const mean      = rs.reduce((s, r) => s + r, 0) / n;
  const std       = Math.sqrt(rs.reduce((s, r) => s + (r - mean) ** 2, 0) / n);
  const tpy       = (n / N) * 250;
  const sharpe    = std > 0 ? (mean / std) * Math.sqrt(tpy) : 0;
  const cumPnlYen = trades.reduce((s, t) => s + t.pnlYen, 0);
  return { totalReturn, cumPnlYen, maxDD, sharpe, n, winRate: wins / n, avgHold };
}

// ── グリッドサーチ ──────────────────────────────────────────────────────
process.stderr.write('グリッドサーチ中...\n');

const grid = {}; // grid[buyPct][sellPct] = metrics

for (const bd of BUY_LEVELS) {
  const bk = (bd * 100).toFixed(1);
  grid[bk] = {};
  for (const sd of SELL_LEVELS) {
    if (sd <= bd) { grid[bk][(sd*100).toFixed(1)] = null; continue; } // 無効
    const sk = (sd * 100).toFixed(1);
    const trades = backtest(bd, sd);
    grid[bk][sk] = calcMetrics(trades);
  }
}

// ── ヒートマップ描画関数 ──────────────────────────────────────────────
function drawHeatmap(metric, title, colorFn, outPath) {
  const nBuy  = BUY_LEVELS.length;
  const nSell = SELL_LEVELS.length;
  const CW = 72, CH = 54; // セルサイズ
  const ML = 80, MT = 90, MR = 20, MB = 60;
  const W  = ML + nSell * CW + MR;
  const H  = MT + nBuy  * CH + MB;

  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#F9FAFB'; ctx.fillRect(0, 0, W, H);

  // 値の範囲を取得
  const vals = [];
  for (const bd of BUY_LEVELS) {
    for (const sd of SELL_LEVELS) {
      const m = grid[(bd*100).toFixed(1)][(sd*100).toFixed(1)];
      if (m) vals.push(m[metric]);
    }
  }
  const vMin = Math.min(...vals);
  const vMax = Math.max(...vals);

  // セル描画
  for (let bi = 0; bi < nBuy; bi++) {
    const bd  = BUY_LEVELS[bi];
    const bk  = (bd * 100).toFixed(1);
    const row = bi;

    for (let si = 0; si < nSell; si++) {
      const sd  = SELL_LEVELS[si];
      const sk  = (sd * 100).toFixed(1);
      const col = si;
      const m   = grid[bk][sk];
      const x   = ML + col * CW;
      const y   = MT + row * CH;

      const isAdopted = Math.abs(bd - ADOPTED_BUY) < 0.0001 && Math.abs(sd - ADOPTED_SELL) < 0.0001;

      if (!m) {
        ctx.fillStyle = '#E5E7EB';
      } else {
        ctx.fillStyle = colorFn(m[metric], vMin, vMax);
      }
      ctx.fillRect(x, y, CW - 1, CH - 1);

      // 採用値セルの枠
      if (isAdopted) {
        ctx.strokeStyle = '#1D4ED8'; ctx.lineWidth = 3;
        ctx.strokeRect(x + 1, y + 1, CW - 3, CH - 3);
      }

      // セル内テキスト
      if (m) {
        const v     = m[metric];
        const lbl   = metric === 'cumPnlYen'
                    ? (Math.abs(v) >= 1000 ? `${Math.round(v/1000)}k` : v.toFixed(0))
                    : v.toFixed(2);
        const bright = isLightBg(colorFn(m[metric], vMin, vMax));
        ctx.fillStyle   = bright ? '#111827' : '#FFFFFF';
        ctx.font        = isAdopted ? 'bold 11px sans-serif' : '10px sans-serif';
        ctx.textAlign   = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(lbl, x + CW / 2, y + CH / 2 - 10);
        // トレード数
        ctx.font      = '9px sans-serif';
        ctx.fillStyle = bright ? '#6B7280' : 'rgba(255,255,255,0.7)';
        ctx.fillText(`${m.n}件`, x + CW / 2, y + CH / 2 + 3);
        // 平均保持日数
        ctx.fillText(`avg ${m.avgHold.toFixed(1)}d`, x + CW / 2, y + CH / 2 + 15);
      } else {
        ctx.fillStyle = '#9CA3AF'; ctx.font = '9px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('—', x + CW / 2, y + CH / 2);
      }
    }
  }

  // X軸ラベル（売り閾値）
  ctx.fillStyle = '#374151'; ctx.font = '10px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let si = 0; si < nSell; si++) {
    const sd = SELL_LEVELS[si];
    const x  = ML + si * CW + CW / 2;
    ctx.fillStyle = Math.abs(sd - ADOPTED_SELL) < 0.0001 ? '#1D4ED8' : '#374151';
    ctx.font      = Math.abs(sd - ADOPTED_SELL) < 0.0001 ? 'bold 10px sans-serif' : '10px sans-serif';
    ctx.fillText(`${(sd*100).toFixed(1)}%`, x, MT + nBuy * CH + 6);
  }

  // Y軸ラベル（買い閾値）
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let bi = 0; bi < nBuy; bi++) {
    const bd = BUY_LEVELS[bi];
    const y  = MT + bi * CH + CH / 2;
    ctx.fillStyle = Math.abs(bd - ADOPTED_BUY) < 0.0001 ? '#1D4ED8' : '#374151';
    ctx.font      = Math.abs(bd - ADOPTED_BUY) < 0.0001 ? 'bold 10px sans-serif' : '10px sans-serif';
    ctx.fillText(`${(bd*100).toFixed(1)}%`, ML - 6, y);
  }

  // 軸タイトル
  ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText('← 売り閾値（乖離率）→', ML + nSell * CW / 2, MT + nBuy * CH + 26);
  ctx.save();
  ctx.translate(16, MT + nBuy * CH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('← 買い閾値（乖離率）→', 0, 0);
  ctx.restore();

  // タイトル
  ctx.fillStyle = '#111827'; ctx.font = 'bold 13px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText(`SILVER (1542)  MA${MA_PERIOD}d  パラメータ感度 — ${title}`, W / 2, 10);
  ctx.fillStyle = '#6B7280'; ctx.font = '10px sans-serif';
  ctx.fillText(
    `翌日寄成  ／  ${MAX_HOLD}日強制決済  ／  青枠=採用値（買:${(ADOPTED_BUY*100).toFixed(1)}% / 売:${(ADOPTED_SELL*100).toFixed(1)}%）`,
    W / 2, 28
  );
  ctx.fillText('※ — は売り閾値 ≤ 買い閾値（無効な組み合わせ）', W / 2, 44);

  // カラースケール凡例
  const barW = 120, barH = 10;
  const bx   = W - MR - barW - 10;
  const by   = 12;
  for (let xi = 0; xi < barW; xi++) {
    const t = xi / (barW - 1);
    const v = vMin + t * (vMax - vMin);
    ctx.fillStyle = colorFn(v, vMin, vMax);
    ctx.fillRect(bx + xi, by, 1, barH);
  }
  ctx.strokeStyle = '#9CA3AF'; ctx.lineWidth = 0.5;
  ctx.strokeRect(bx, by, barW, barH);
  ctx.fillStyle = '#374151'; ctx.font = '9px sans-serif';
  ctx.textAlign = 'left';  ctx.textBaseline = 'top';
  const minLbl = metric === 'cumPnlYen' ? `${Math.round(vMin/1000)}k` : vMin.toFixed(2);
  const maxLbl = metric === 'cumPnlYen' ? `${Math.round(vMax/1000)}k` : vMax.toFixed(2);
  ctx.fillText(minLbl, bx, by + barH + 2);
  ctx.textAlign = 'right';
  ctx.fillText(maxLbl, bx + barW, by + barH + 2);

  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
}

// 背景色が明るいかを判定
function isLightBg(hex) {
  const r = parseInt(hex.slice(1,3),16);
  const g = parseInt(hex.slice(3,5),16);
  const b = parseInt(hex.slice(5,7),16);
  return (r*299 + g*587 + b*114) / 1000 > 128;
}

// 積算損益用カラー（赤〜白〜緑）
function pnlColor(v, vMin, vMax) {
  if (v <= 0) {
    const t = vMin < 0 ? Math.max(0, v / vMin) : 0;
    const r = Math.round(255);
    const g = Math.round(255 * (1 - t));
    const b = Math.round(255 * (1 - t));
    return `#${r.toString(16).padStart(2,'0')}${g.toString(16).padStart(2,'0')}${b.toString(16).padStart(2,'0')}`;
  } else {
    const t = vMax > 0 ? Math.min(1, v / vMax) : 0;
    const r = Math.round(255 * (1 - t));
    const g = Math.round(200 * t + 255 * (1 - t));
    const b = Math.round(255 * (1 - t));
    return `#${r.toString(16).padStart(2,'0')}${g.toString(16).padStart(2,'0')}${b.toString(16).padStart(2,'0')}`;
  }
}

// シャープ用カラー（青〜白〜緑）
function sharpeColor(v, vMin, vMax) {
  const t = vMax > vMin ? (v - vMin) / (vMax - vMin) : 0.5;
  if (t < 0.5) {
    const s = t * 2;
    const r = Math.round(239 * (1 - s) + 255 * s);
    const g = Math.round(68  * (1 - s) + 255 * s);
    const b = Math.round(68  * (1 - s) + 255 * s);
    return `#${r.toString(16).padStart(2,'0')}${g.toString(16).padStart(2,'0')}${b.toString(16).padStart(2,'0')}`;
  } else {
    const s = (t - 0.5) * 2;
    const r = Math.round(255 * (1 - s));
    const g = Math.round(255 * (1 - s) + 22 * s);
    const b = Math.round(255 * (1 - s));
    return `#${r.toString(16).padStart(2,'0')}${g.toString(16).padStart(2,'0')}${b.toString(16).padStart(2,'0')}`;
  }
}

// ── チャート出力 ────────────────────────────────────────────────────────
const CHARTS_DIR = path.resolve(__dirname, '..', '..', '資源・個別', 'SILVER', 'results', 'charts');
fs.mkdirSync(CHARTS_DIR, { recursive: true });

const pnlPath    = path.join(CHARTS_DIR, '_sensitivity_pnl.png');
const sharpePath = path.join(CHARTS_DIR, '_sensitivity_sharpe.png');

drawHeatmap('cumPnlYen', '積算損益（円）', pnlColor,    pnlPath);
process.stderr.write(`保存: ${pnlPath}\n`);

drawHeatmap('sharpe',    'シャープレシオ', sharpeColor, sharpePath);
process.stderr.write(`保存: ${sharpePath}\n`);

// ── CSV出力 ─────────────────────────────────────────────────────────────
function q(v) { return `"${v}"`; }
const csvHeaders = ['買い閾値', '売り閾値', 'リターン%', '積算損益(円)', '最大DD%', 'シャープ', '平均保持', 'トレード数', '勝率%'];
const csvRows = [];
for (const bd of BUY_LEVELS) {
  for (const sd of SELL_LEVELS) {
    if (sd <= bd) continue;
    const m = grid[(bd*100).toFixed(1)][(sd*100).toFixed(1)];
    if (!m) continue;
    const isAdopted = Math.abs(bd - ADOPTED_BUY) < 0.0001 && Math.abs(sd - ADOPTED_SELL) < 0.0001;
    csvRows.push([
      q(`${(bd*100).toFixed(1)}%${isAdopted ? '★採用' : ''}`),
      q(`${(sd*100).toFixed(1)}%${isAdopted ? '★採用' : ''}`),
      q(`${(m.totalReturn*100).toFixed(2)}`),
      q(`${m.cumPnlYen.toLocaleString('ja-JP')}`),
      q(`${(m.maxDD*100).toFixed(2)}`),
      q(`${m.sharpe.toFixed(2)}`),
      q(`${m.avgHold.toFixed(1)}`),
      q(`${m.n}`),
      q(`${(m.winRate*100).toFixed(1)}`),
    ].join(','));
  }
}

const CSV_PATH = path.resolve(__dirname, '..', '..', '資源・個別', 'SILVER', 'results', '_sensitivity.csv');
const csvLines = [
  q(`SILVER(1542) MA${MA_PERIOD}d パラメータ感度分析  翌日寄成  ${MAX_HOLD}日強制決済  ★=採用値（買:${(ADOPTED_BUY*100).toFixed(1)}% / 売:${(ADOPTED_SELL*100).toFixed(1)}%）`),
  q(`全体資金:${TOTAL_CAPITAL.toLocaleString()}円 / 戦略投入上限:${(STRATEGY_LIMIT*100).toFixed(0)}% / 出来高上限:${(VOL_LIMIT_PCT*100).toFixed(2)}% / 手数料:0円`),
  '',
  csvHeaders.map(q).join(','),
  ...csvRows,
];
fs.writeFileSync(CSV_PATH, '\uFEFF' + csvLines.join('\r\n'), 'utf8');
process.stderr.write(`CSV: ${CSV_PATH}\n`);
console.log('完了');

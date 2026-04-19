#!/usr/bin/env node
/**
 * SILVER (1542) IS/OOS分析
 * MA25d 押し目買い戦略（買:乖離率≤-6% 翌日寄成 / 売:乖離率≥-5% or 15日 翌日寄成）
 *
 * IS: 全データの前半70%
 * OOS: 全データの後半30%
 *
 * Usage: node strategies/_is_oos_silver.mjs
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
const BUY_DEV        = -0.06;
const SELL_DEV       = -0.05;
const IS_RATIO       = 0.70;   // IS: 前半70%

// ── データ読み込み ──────────────────────────────────────────────────────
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

const splitIdx = Math.floor(N * IS_RATIO);  // IS/OOS境界インデックス
const splitDate = dates[splitIdx];

process.stderr.write(`データ: ${N}件  (${dates[0]} 〜 ${dates[N-1]})\n`);
process.stderr.write(`IS期間: ${dates[0]} 〜 ${dates[splitIdx-1]} (${splitIdx}件)\n`);
process.stderr.write(`OOS期間: ${dates[splitIdx]} 〜 ${dates[N-1]} (${N-splitIdx}件)\n\n`);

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

// ── MA計算（全期間） ──────────────────────────────────────────────────
const ma = new Array(N).fill(null);
{
  let sum = 0;
  for (let i = 0; i < N; i++) {
    sum += closes[i];
    if (i >= MA_PERIOD) sum -= closes[i - MA_PERIOD];
    if (i >= MA_PERIOD - 1) ma[i] = sum / MA_PERIOD;
  }
}

// ── バックテスト（翌日寄成・期間指定） ──────────────────────────────────
// startIdx〜endIdx-1 の範囲でシグナルを検出・執行
function backtest(startIdx, endIdx) {
  const trades         = [];
  let inTrade          = false;
  let entryDayIdx      = 0;
  let entryPrice       = 0;
  let posSize          = 0;
  let cumPnl           = 0;
  let pendingBuyDay    = -1;
  let pendingSellDay   = -1;
  let currentSignalDay = -1;

  // IS/OOSともにMAは全データで計算済みのものを使用
  for (let i = startIdx; i < endIdx; i++) {

    // 寄付: 売り執行
    if (inTrade && pendingSellDay === i - 1 && i < endIdx) {
      const exitPrice = opens[i];
      const ret       = (exitPrice - entryPrice) / entryPrice;
      const pnlYen    = Math.round(posSize * ret);
      const holdDays  = pendingSellDay - entryDayIdx;
      cumPnl += pnlYen;
      trades.push({ exitDate: dates[i], entryDate: dates[entryDayIdx],
                    ret, holdDays, posSize, pnlYen, cumPnl, exitIdx: i });
      inTrade        = false;
      pendingSellDay = -1;
    }

    // 寄付: 買い執行
    if (!inTrade && pendingBuyDay === i - 1 && i < endIdx) {
      const totalAssets   = TOTAL_CAPITAL + cumPnl;
      const strategyLimit = totalAssets * STRATEGY_LIMIT;
      posSize          = Math.min(strategyLimit, getVolCap(pendingBuyDay));
      entryPrice       = opens[i];
      entryDayIdx      = i;
      currentSignalDay = pendingBuyDay;
      inTrade          = true;
      pendingBuyDay    = -1;
    }

    // 終値: 売りシグナル
    if (inTrade && ma[i] !== null && pendingSellDay < 0) {
      const hold = i - entryDayIdx;
      const dev  = (closes[i] - ma[i]) / ma[i];
      if ((dev >= SELL_DEV || hold >= MAX_HOLD) && i + 1 < endIdx) {
        pendingSellDay = i;
      }
    }

    // 終値: 買いシグナル（期間内のみ）
    if (!inTrade && pendingBuyDay < 0 && ma[i] !== null && i + 1 < endIdx) {
      const dev = (closes[i] - ma[i]) / ma[i];
      if (dev <= BUY_DEV) {
        pendingBuyDay = i;
      }
    }
  }
  return trades;
}

// ── メトリクス計算 ──────────────────────────────────────────────────────
function calcMetrics(trades, periodN) {
  const n = trades.length;
  if (n === 0) return null;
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
  const tpy       = (n / periodN) * 250;
  const sharpe    = std > 0 ? (mean / std) * Math.sqrt(tpy) : 0;
  const cumPnlYen = trades.reduce((s, t) => s + t.pnlYen, 0);
  return { totalReturn, cumPnlYen, maxDD, sharpe, n, winRate: wins / n, avgHold };
}

// ── 実行 ────────────────────────────────────────────────────────────────
const isTrades  = backtest(0, splitIdx);
const oosTrades = backtest(splitIdx, N);
const allTrades = backtest(0, N);

const isM   = calcMetrics(isTrades,  splitIdx);
const oosM  = calcMetrics(oosTrades, N - splitIdx);
const allM  = calcMetrics(allTrades, N);

// ── コンソール表示 ──────────────────────────────────────────────────────
function fmt(m, label) {
  if (!m) { process.stderr.write(`${label}: トレードなし\n`); return; }
  process.stderr.write(`【${label}】\n`);
  process.stderr.write(`  トレード数  : ${m.n}件\n`);
  process.stderr.write(`  勝率        : ${(m.winRate*100).toFixed(1)}%\n`);
  process.stderr.write(`  平均保持    : ${m.avgHold.toFixed(1)}日\n`);
  process.stderr.write(`  トータルリターン: ${(m.totalReturn*100).toFixed(2)}%\n`);
  process.stderr.write(`  積算損益    : ${m.cumPnlYen.toLocaleString('ja-JP')}円\n`);
  process.stderr.write(`  最大DD      : ${(m.maxDD*100).toFixed(2)}%\n`);
  process.stderr.write(`  シャープ    : ${m.sharpe.toFixed(2)}\n\n`);
}

process.stderr.write(`MA${MA_PERIOD}d 押し目買い  買:≤${(BUY_DEV*100).toFixed(1)}% / 売:≥${(SELL_DEV*100).toFixed(1)}% or ${MAX_HOLD}日  翌日寄成\n`);
process.stderr.write(`IS/OOS境界: ${splitDate}（IS前半${(IS_RATIO*100).toFixed(0)}% / OOS後半${((1-IS_RATIO)*100).toFixed(0)}%）\n\n`);
fmt(isM,  `IS  ${dates[0]} 〜 ${dates[splitIdx-1]}`);
fmt(oosM, `OOS ${dates[splitIdx]} 〜 ${dates[N-1]}`);
fmt(allM, `全期間`);

// ── チャート生成 ─────────────────────────────────────────────────────
{
  const W = 960, H = 540;
  const ML = 90, MT = 65, MW = 780, MH = 380;

  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

  // 全期間の累積損益シリーズ（日付インデックスベース）
  function buildSeries(trades) {
    const pts = [{ idx: 0, pnl: 0 }];
    for (const t of trades) pts.push({ idx: t.exitIdx, pnl: t.cumPnl });
    return pts;
  }

  const allSeries = buildSeries(allTrades);
  const allPnls   = allSeries.map(p => p.pnl);
  const rawMin    = Math.min(...allPnls);
  const rawMax    = Math.max(...allPnls);
  const padY      = (rawMax - rawMin) * 0.08 || 50000;
  const yMin      = rawMin - padY;
  const yMax      = rawMax + padY;
  const rangeY    = yMax - yMin;

  function px(i) { return ML + (i / (N - 1)) * MW; }
  function py(v) { return MT + MH - ((v - yMin) / rangeY) * MH; }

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

  // Y軸グリッド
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

  // IS/OOS境界線（赤破線）
  const bx = px(splitIdx);
  ctx.setLineDash([8, 4]); ctx.strokeStyle = '#EF4444'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(bx, MT); ctx.lineTo(bx, MT + MH); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#EF4444'; ctx.font = 'bold 10px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  ctx.fillText(`IS/OOS境界 ${splitDate}`, bx, MT - 2);

  // IS背景
  ctx.fillStyle = 'rgba(59,130,246,0.04)';
  ctx.fillRect(ML, MT, bx - ML, MH);
  // OOS背景
  ctx.fillStyle = 'rgba(16,185,129,0.04)';
  ctx.fillRect(bx, MT, ML + MW - bx, MH);

  // 累積損益折れ線（ステップ）
  function drawLine(series, color, lineWidth) {
    ctx.strokeStyle = color; ctx.lineWidth = lineWidth;
    ctx.beginPath();
    for (let pi = 0; pi < series.length; pi++) {
      const x = px(series[pi].idx);
      const y = py(series[pi].pnl);
      if (pi === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, py(series[pi-1].pnl));
        ctx.lineTo(x, y);
      }
    }
    ctx.lineTo(px(N - 1), py(series[series.length - 1].pnl));
    ctx.stroke();
  }

  // 全期間（薄いグレー）
  drawLine(allSeries, '#9CA3AF', 1.2);

  // IS部分（青）
  const isSeries = buildSeries(isTrades);
  drawLine(isSeries, '#2563EB', 2.2);

  // OOS部分（緑）
  // OOSの累積損益は0スタートで表示（比較しやすくするため）
  const oosSeries = buildSeries(oosTrades).map(p => ({ ...p, pnl: p.pnl }));
  // OOSの起点をIS終端に合わせて表示
  const isEndPnl  = isSeries[isSeries.length - 1].pnl;
  const oosShifted = oosSeries.map(p => ({ idx: p.idx === 0 ? splitIdx : p.idx, pnl: p.pnl + isEndPnl }));
  drawLine(oosShifted, '#059669', 2.2);

  // 各トレード点
  for (const t of isTrades) {
    ctx.fillStyle = t.ret > 0 ? '#3B82F6' : '#93C5FD';
    ctx.beginPath(); ctx.arc(px(t.exitIdx), py(t.cumPnl), 4, 0, Math.PI * 2); ctx.fill();
  }
  for (const t of oosTrades) {
    ctx.fillStyle = t.ret > 0 ? '#059669' : '#6EE7B7';
    ctx.beginPath(); ctx.arc(px(t.exitIdx), py(t.cumPnl + isEndPnl), 4, 0, Math.PI * 2); ctx.fill();
  }

  // 枠
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  ctx.strokeRect(ML, MT, MW, MH);

  // タイトル
  ctx.fillStyle = '#111827'; ctx.font = 'bold 13px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText(`SILVER (1542)  MA${MA_PERIOD}d  IS/OOS分析`, W / 2, 10);
  ctx.fillStyle = '#6B7280'; ctx.font = '10px sans-serif';
  ctx.fillText(
    `買:乖離率≤${(BUY_DEV*100).toFixed(1)}% 翌寄成  ／  売:乖離率≥${(SELL_DEV*100).toFixed(1)}% or ${MAX_HOLD}日 翌寄成  ／  IS前半${(IS_RATIO*100).toFixed(0)}% / OOS後半${((1-IS_RATIO)*100).toFixed(0)}%`,
    W / 2, 28
  );

  // 凡例
  const legends = [
    { color: '#2563EB', label: `IS  (${dates[0]}〜${dates[splitIdx-1]})  ${isM?.n ?? 0}件  ${isM ? (isM.cumPnlYen).toLocaleString('ja-JP') : 0}円  DD${isM ? (isM.maxDD*100).toFixed(1) : '-'}%  Sharpe${isM ? isM.sharpe.toFixed(2) : '-'}` },
    { color: '#059669', label: `OOS (${dates[splitIdx]}〜${dates[N-1]})  ${oosM?.n ?? 0}件  ${oosM ? (oosM.cumPnlYen).toLocaleString('ja-JP') : 0}円  DD${oosM ? (oosM.maxDD*100).toFixed(1) : '-'}%  Sharpe${oosM ? oosM.sharpe.toFixed(2) : '-'}` },
  ];
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  legends.forEach((lg, i) => {
    ctx.fillStyle = lg.color;
    ctx.fillRect(ML, MT + MH + 22 + i * 18, 14, 3);
    ctx.fillStyle = '#111827'; ctx.font = '10px sans-serif';
    ctx.fillText(lg.label, ML + 20, MT + MH + 18 + i * 18);
  });

  // Y軸ラベル
  ctx.save();
  ctx.translate(13, MT + MH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#374151'; ctx.font = '10px sans-serif';
  ctx.fillText('累積損益（円）', 0, 0);
  ctx.restore();

  const PNG_PATH = path.resolve(
    __dirname, '..', '..', '資源・個別', 'SILVER', 'results', 'charts', '_is_oos.png'
  );
  fs.mkdirSync(path.dirname(PNG_PATH), { recursive: true });
  fs.writeFileSync(PNG_PATH, canvas.toBuffer('image/png'));
  process.stderr.write(`チャート: ${PNG_PATH}\n`);
}

console.log('完了');

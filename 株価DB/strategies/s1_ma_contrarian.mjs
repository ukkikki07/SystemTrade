#!/usr/bin/env node
/**
 * s1_ma_contrarian.mjs
 * MA逆張り戦略  バックテスト・感度分析スクリプト
 *
 * Usage:
 *   node strategies/s1_ma_contrarian.mjs <CODE> <out_dir>
 *   node strategies/s1_ma_contrarian.mjs <CODE> <out_dir> --config <config.json>
 */

import { createRequire } from 'module';
import fs   from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require    = createRequire(import.meta.url);
const Database   = require('better-sqlite3');
const { createCanvas } = require('canvas');

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const DB_DIR     = path.resolve(__dirname, '..');
const STOCK_DB   = path.join(DB_DIR, 'STOCK.db');

const BASE_CAPITAL   = 1_000_000; // 1 トレードあたり想定元本（円）
const STRATEGY_ID    = 's1_ma';
const STRATEGY_NAME  = 'MA逆張り';
const MAX_HOLD_DAYS  = 15;

// ─── グリッドサーチ範囲 ────────────────────────────────────────────────
// 1542(SILVER)の実データ乖離率分布に基づいて設定（2026-04-17）
// MA5:  5th pctile=-2.9%, 1st pctile=-6.5%  → BUY_DEVS 下限-8%程度
// MA25: 5th pctile=-6.5%, 1st pctile=-14.7% → BUY_DEVS 下限-12%程度
const MA_PERIODS = [3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25];
const BUY_DEVS   = [-0.02, -0.03, -0.04, -0.05, -0.06, -0.07, -0.08, -0.10, -0.12];
const BUY_BANDS  = [0.005, 0.01, 0.02, 0.03, 0.04, 0.05];
const SELL_DEVS  = [0.01, 0, -0.01, -0.02, -0.03, -0.04, -0.05];

// ─── 採用基準 ──────────────────────────────────────────────────────────
const CRITERIA = { max_dd: 0.10, avg_hold_days: 30, min_trades: 10 };

// ─── CLI ──────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('Usage: node s1_ma_contrarian.mjs <CODE> <out_dir> [--config <config.json>]');
  process.exit(1);
}
const CODE       = args[0];
const OUT_DIR    = path.resolve(args[1]);
const CHARTS_DIR = path.join(OUT_DIR, 'charts');

let externalConfig = null;
const cfgIdx = args.indexOf('--config');
if (cfgIdx !== -1 && args[cfgIdx + 1]) {
  const cfgPath = path.resolve(OUT_DIR, args[cfgIdx + 1]);
  externalConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
}

fs.mkdirSync(CHARTS_DIR, { recursive: true });

// ─── ユーティリティ ────────────────────────────────────────────────────
const todayStr = () => new Date().toISOString().slice(0, 10);

// ─── データ読み込み ────────────────────────────────────────────────────
function loadPrices(code) {
  const db = new Database(STOCK_DB, { readonly: true });
  const rows = db.prepare(`
    SELECT DT           AS dt,
           PRE_KAKAKU1  AS open,
           PRE_KAKAKU4  AS close
    FROM T_KABUKA
    WHERE CODE = ?
    ORDER BY DT ASC
  `).all(code);
  db.close();
  if (rows.length === 0) {
    console.error(`ERROR: CODE ${code} に該当するデータがありません`);
    process.exit(1);
  }
  console.log(`データ読み込み: ${rows.length} 件 (${rows[0].dt} 〜 ${rows[rows.length - 1].dt})`);
  return rows;
}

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
function backtest(prices, { ma_period, buy_dev, buy_band, sell_dev }) {
  const closes = prices.map(p => p.close);
  const ma     = calcMA(closes, ma_period);
  const trades = [];
  let inTrade = false, entryIdx = 0, entryPrice = 0;

  for (let i = ma_period; i < prices.length; i++) {
    const c = closes[i], m = ma[i];
    const dev = (c - m) / m;
    if (!inTrade) {
      if (dev >= buy_dev - buy_band && dev <= buy_dev) {
        inTrade = true;
        entryIdx  = i;
        entryPrice = c;
      }
    } else {
      const holdDays = i - entryIdx;
      if (dev >= sell_dev || holdDays >= MAX_HOLD_DAYS) {
        trades.push({
          entry_date: prices[entryIdx].dt,
          exit_date:  prices[i].dt,
          hold_days:  holdDays,
          pnl_rate:   (c - entryPrice) / entryPrice,
          pnl_yen:    Math.round(BASE_CAPITAL * (c - entryPrice) / entryPrice),
        });
        inTrade = false;
      }
    }
  }

  if (trades.length < 3) return null;
  return calcMetrics(trades, prices.length);
}

// ─── メトリクス計算 ────────────────────────────────────────────────────
function calcMetrics(trades, totalDays) {
  const rs = trades.map(t => t.pnl_rate);
  const n  = trades.length;

  // トータルリターン（複利）
  const totalReturn = rs.reduce((acc, r) => acc * (1 + r), 1) - 1;

  // 勝率・平均保持日数
  const wins         = rs.filter(r => r > 0).length;
  const winRate      = wins / n;
  const avgHoldDays  = trades.reduce((s, t) => s + t.hold_days, 0) / n;

  // 最大ドローダウン（複利ベース）
  let peak = 1, maxDD = 0, cur = 1;
  for (const r of rs) {
    cur *= (1 + r);
    if (cur > peak) peak = cur;
    const dd = (peak - cur) / peak;
    if (dd > maxDD) maxDD = dd;
  }

  // シャープレシオ（年率換算）
  const mean = rs.reduce((s, r) => s + r, 0) / n;
  const std  = Math.sqrt(rs.reduce((s, r) => s + (r - mean) ** 2, 0) / n);
  const tpy  = totalDays > 0 ? (n / totalDays) * 250 : 20;
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(tpy) : 0;

  // プロフィットファクター
  const gp = rs.filter(r => r > 0).reduce((s, r) => s + r, 0);
  const gl = Math.abs(rs.filter(r => r < 0).reduce((s, r) => s + r, 0));
  const pf = gl > 0 ? gp / gl : (gp > 0 ? 9999 : 0);

  // スコア: リターン × シャープ（最優先）× DDペナルティ × 保持日数ペナルティ（30日基準）
  const score = (maxDD < 1 && avgHoldDays > 0 && totalReturn > 0)
    ? totalReturn * sharpe * (1 - maxDD) * (1 - avgHoldDays / 30)
    : -9999;

  // 累積損益ログ
  let cumPnl = 0;
  const tradeLog = trades.map((t, i) => {
    cumPnl += t.pnl_yen;
    return {
      no:                 i + 1,
      entry_date:         t.entry_date,
      exit_date:          t.exit_date,
      hold_days:          t.hold_days,
      pnl_yen:            t.pnl_yen,
      cumulative_pnl_yen: cumPnl,
    };
  });

  // 年別損益
  const ym = {};
  for (const t of trades) {
    const y = +t.exit_date.slice(0, 4);
    if (!ym[y]) ym[y] = { year: y, pnl_yen: 0, trades: 0, wins: 0 };
    ym[y].pnl_yen += t.pnl_yen;
    ym[y].trades++;
    if (t.pnl_rate > 0) ym[y].wins++;
  }
  const yearlyPnl = Object.values(ym)
    .sort((a, b) => a.year - b.year)
    .map(y => ({ ...y, win_rate: +(y.wins / y.trades).toFixed(4) }));

  return {
    trades,
    tradeLog,
    yearlyPnl,
    metrics: {
      total_return:  +totalReturn.toFixed(4),
      max_drawdown:  +maxDD.toFixed(4),
      sharpe:        +sharpe.toFixed(2),
      trades:        n,
      win_rate:      +winRate.toFixed(4),
      avg_hold_days: +avgHoldDays.toFixed(1),
      profit_factor: +pf.toFixed(2),
      score:         isFinite(score) ? +score.toFixed(4) : -9999,
    },
  };
}

// ─── グリッドサーチ ────────────────────────────────────────────────────
function gridSearch(prices) {
  console.log('グリッドサーチ実行中...');
  let best = null;
  const grid = [];

  for (const ma_period of MA_PERIODS) {
    for (const buy_dev of BUY_DEVS) {
      for (const buy_band of BUY_BANDS) {
        for (const sell_dev of SELL_DEVS) {
          if (sell_dev <= buy_dev) continue;
          const res = backtest(prices, { ma_period, buy_dev, buy_band, sell_dev });
          if (!res) continue;
          const m = res.metrics;
          const valid = m.total_return > 0
            && m.max_drawdown  <= CRITERIA.max_dd
            && m.avg_hold_days <= CRITERIA.avg_hold_days
            && m.trades        >= CRITERIA.min_trades;
          grid.push({ ma_period, buy_dev, buy_band, sell_dev, ...m, valid });
          if (valid && (!best || m.score > best.result.metrics.score)) {
            best = { params: { ma_period, buy_dev, buy_band, sell_dev }, result: res };
          }
        }
      }
    }
  }

  if (!best) {
    // 採用基準未達でも最高スコアを使用
    const candidates = grid.filter(g => g.trades >= CRITERIA.min_trades)
                           .sort((a, b) => b.score - a.score);
    if (!candidates.length) { console.error('ERROR: 有効なパラメータが見つかりません'); process.exit(1); }
    const g = candidates[0];
    best = { params: { ma_period: g.ma_period, buy_dev: g.buy_dev, buy_band: g.buy_band, sell_dev: g.sell_dev },
             result: backtest(prices, { ma_period: g.ma_period, buy_dev: g.buy_dev, buy_band: g.buy_band, sell_dev: g.sell_dev }) };
  }

  const { params: p, result: r } = best;
  console.log(`最良: ma_period=${p.ma_period}, buy_dev=${p.buy_dev}, sell_dev=${p.sell_dev}`);
  console.log(`      score=${r.metrics.score}, trades=${r.metrics.trades}, return=${r.metrics.total_return}`);
  return { best, grid };
}

// ─── 感度分析 ──────────────────────────────────────────────────────────
function sensitivityAnalysis(prices, bestParams, units) {
  return units.map(({ unit, label, reason }) => {
    const results = [-2, -1, 0, 1, 2].map(delta => {
      const testPeriod = bestParams.ma_period + delta * unit;
      if (testPeriod <= 0) {
        return { delta, param_value: testPeriod, total_return: null, max_drawdown: null,
                 sharpe: null, trades: null, win_rate: null, profit_factor: null,
                 avg_hold_days: null, tradeLog: null };
      }
      const res = backtest(prices, { ...bestParams, ma_period: testPeriod });
      if (!res) return { delta, param_value: testPeriod, total_return: null, max_drawdown: null,
                         sharpe: null, trades: null, win_rate: null, profit_factor: null,
                         avg_hold_days: null, tradeLog: null };
      return { delta, param_value: testPeriod, ...res.metrics, tradeLog: res.tradeLog };
    });
    return { unit, label, reason, results };
  });
}

// ─── ウォークフォワード ────────────────────────────────────────────────
function walkForward(prices, bestParams) {
  const lastDt   = prices[prices.length - 1].dt;
  const oosDt    = new Date(lastDt.replace(/\//g, '-'));
  oosDt.setMonth(oosDt.getMonth() - 18);
  const oosStr   = oosDt.toISOString().slice(0, 10).replace(/-/g, '/');

  const isP  = prices.filter(p => p.dt <  oosStr);
  const oosP = prices.filter(p => p.dt >= oosStr);

  const isR  = isP.length  > 50 ? backtest(isP,  bestParams) : null;
  const oosR = oosP.length > 20 ? backtest(oosP, bestParams) : null;

  const mz = { total_return: 0, max_drawdown: 0, sharpe: 0, trades: 0 };
  const toM = r => r ? { total_return: r.metrics.total_return, max_drawdown: r.metrics.max_drawdown,
                          sharpe: r.metrics.sharpe, trades: r.metrics.trades } : mz;
  return {
    is_period:   `${prices[0].dt} - ${isP[isP.length - 1]?.dt ?? ''}`,
    oos_period:  `${oosStr} - ${lastDt}`,
    IS:          toM(isR),
    OOS:         toM(oosR),
    isTradeLog:  isR?.tradeLog  ?? [],
    oosTradeLog: oosR?.tradeLog ?? [],
    oosStartStr: oosStr,
  };
}

// ─────────────────────────────────────────────────────────────────────
// チャート描画ユーティリティ
// ─────────────────────────────────────────────────────────────────────
const C = {
  blue:   '#2563EB', orange: '#F97316', green:  '#16A34A',
  red:    '#DC2626', gray:   '#9CA3AF',
  delta:  ['#DC2626', '#F97316', '#16A34A', '#2563EB', '#7C3AED'],
};

function niceRange(min, max) {
  const range = max - min || 1;
  const step  = range / 4;
  return [0, 1, 2, 3, 4].map(i => min + i * step);
}

function drawGrid(ctx, ml, mt, w, h, yTicks, minY, rangeY) {
  ctx.strokeStyle = '#E5E7EB';
  ctx.lineWidth = 0.5;
  for (const v of yTicks) {
    const y = mt + h - ((v - minY) / rangeY) * h;
    ctx.beginPath(); ctx.moveTo(ml, y); ctx.lineTo(ml + w, y); ctx.stroke();
  }
}

function drawYAxis(ctx, ml, mt, h, yTicks, minY, rangeY) {
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  ctx.fillStyle = '#374151';
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (const v of yTicks) {
    const y = mt + h - ((v - minY) / rangeY) * h;
    ctx.beginPath(); ctx.moveTo(ml - 3, y); ctx.lineTo(ml, y); ctx.stroke();
    ctx.fillText(fmt(v), ml - 6, y);
  }
}

function fmt(v) {
  if (Math.abs(v) >= 100000) return `${Math.round(v / 1000)}k`;
  if (Math.abs(v) >= 1000)   return `${Math.round(v / 1000)}k`;
  return v.toFixed(Math.abs(v) < 1 ? 3 : 1);
}

function drawXLabels(ctx, ml, mt, w, h, n, step) {
  ctx.fillStyle = '#374151'; ctx.font = '10px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let i = 0; i <= n; i += step) {
    ctx.fillText(`${i}`, ml + (i / n) * w, mt + h + 5);
  }
}

function drawTitle(ctx, text, W) {
  ctx.fillStyle = '#111827'; ctx.font = 'bold 13px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText(text, W / 2, 10);
}

function drawLineSeries(ctx, pnls, ml, mt, w, h, minY, rangeY, color, lineW) {
  const n = pnls.length - 1;
  if (n <= 0) return;
  ctx.strokeStyle = color; ctx.lineWidth = lineW;
  ctx.beginPath();
  for (let i = 0; i <= n; i++) {
    const x = ml + (i / n) * w;
    const y = mt + h - ((pnls[i] - minY) / rangeY) * h;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();
}

// ─── チャート1: 累積損益 ────────────────────────────────────────────────
function drawEquityChart(tradeLog, oosStr, code, outPath) {
  const [W, H, ML, MT, MW, MH] = [820, 520, 90, 50, 680, 390];
  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

  const pnls  = [0, ...tradeLog.map(t => t.cumulative_pnl_yen)];
  const minY  = Math.min(...pnls);
  const maxY  = Math.max(...pnls);
  const rangeY = maxY - minY || 1;
  const yTicks = niceRange(minY, maxY);
  const n = tradeLog.length;

  drawTitle(ctx, `${code} ${STRATEGY_NAME} 累積損益`, W);
  drawGrid(ctx, ML, MT, MW, MH, yTicks, minY, rangeY);

  // 軸枠
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  ctx.strokeRect(ML, MT, MW, MH);

  drawYAxis(ctx, ML, MT, MH, yTicks, minY, rangeY);
  drawXLabels(ctx, ML, MT, MW, MH, n, Math.max(1, Math.floor(n / 6)));

  // 軸ラベル
  ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText('トレード番号', ML + MW / 2, MT + MH + 20);
  ctx.save();
  ctx.translate(16, MT + MH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('累積損益（円）', 0, 0); ctx.restore();

  drawLineSeries(ctx, pnls, ML, MT, MW, MH, minY, rangeY, C.blue, 2);

  // IS/OOS境界線（赤破線）
  if (oosStr) {
    const oi = tradeLog.findIndex(t => t.entry_date >= oosStr);
    if (oi !== -1) {
      const xb = ML + (oi / n) * MW;
      ctx.setLineDash([6, 4]); ctx.strokeStyle = '#DC2626'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(xb, MT); ctx.lineTo(xb, MT + MH); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#DC2626'; ctx.font = '10px sans-serif';
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText('OOS開始', xb + 3, MT + 4);
    }
  }

  // 0基準線
  if (minY < 0 && maxY > 0) {
    const y0 = MT + MH - ((0 - minY) / rangeY) * MH;
    ctx.setLineDash([4, 3]); ctx.strokeStyle = '#9CA3AF'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(ML, y0); ctx.lineTo(ML + MW, y0); ctx.stroke();
    ctx.setLineDash([]);
  }

  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
  console.log(`  → ${path.basename(outPath)}`);
}

// ─── チャート2: 感度分析 ────────────────────────────────────────────────
function drawSensitivityChart(su, code, outPath) {
  const [W, H, ML, MT, MW, MH] = [820, 520, 90, 50, 680, 390];
  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

  const series = su.results.filter(r => r.tradeLog?.length > 0);
  if (!series.length) {
    ctx.fillStyle = '#6B7280'; ctx.font = '14px sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('データなし', W / 2, H / 2);
    fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
    console.log(`  → ${path.basename(outPath)}`);
    return;
  }

  const allPnls = series.flatMap(s => [0, ...s.tradeLog.map(t => t.cumulative_pnl_yen)]);
  const minY = Math.min(0, ...allPnls);
  const maxY = Math.max(0, ...allPnls);
  const rangeY = maxY - minY || 1;
  const yTicks = niceRange(minY, maxY);
  const maxN   = Math.max(...series.map(s => s.tradeLog.length));

  drawTitle(ctx, `${code} ${STRATEGY_NAME} 感度分析 unit=${su.unit}（${su.label}）`, W);
  drawGrid(ctx, ML, MT, MW, MH, yTicks, minY, rangeY);
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  ctx.strokeRect(ML, MT, MW, MH);
  drawYAxis(ctx, ML, MT, MH, yTicks, minY, rangeY);
  drawXLabels(ctx, ML, MT, MW, MH, maxN, Math.max(1, Math.floor(maxN / 6)));

  ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText('トレード番号', ML + MW / 2, MT + MH + 20);

  for (const s of series) {
    const pnls = [0, ...s.tradeLog.map(t => t.cumulative_pnl_yen)];
    const cidx = s.delta + 2; // -2→0, 0→2, +2→4
    const col  = C.delta[cidx] ?? '#999';
    const lw   = s.delta === 0 ? 3 : 1.5;
    const n    = pnls.length - 1;
    ctx.strokeStyle = col; ctx.lineWidth = lw;
    ctx.beginPath();
    for (let i = 0; i <= n; i++) {
      const x = ML + (i / maxN) * MW;
      const y = MT + MH - ((pnls[i] - minY) / rangeY) * MH;
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // 凡例
  let lx = ML + MW - 170, ly = MT + 12;
  for (const s of series) {
    const cidx = s.delta + 2;
    const col  = C.delta[cidx] ?? '#999';
    ctx.fillStyle = col;
    ctx.fillRect(lx, ly, 20, 3);
    ctx.fillStyle = '#111827';
    ctx.font = s.delta === 0 ? 'bold 11px sans-serif' : '11px sans-serif';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    const sign = s.delta >= 0 ? '+' : '';
    ctx.fillText(`Δ${sign}${s.delta}  MA=${s.param_value}日`, lx + 25, ly + 1);
    ly += 18;
  }

  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
  console.log(`  → ${path.basename(outPath)}`);
}

// ─── チャート3: ヒートマップ ───────────────────────────────────────────
function drawHeatmap(grid, bestParams, code, outPath) {
  const [W, H, ML, MT, MW, MH] = [900, 620, 90, 60, 700, 480];
  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

  const filtered = grid.filter(g => g.sell_dev === bestParams.sell_dev);
  const xVals = [...new Set(filtered.map(g => g.ma_period))].sort((a, b) => a - b);
  const yVals = [...new Set(filtered.map(g => g.buy_dev))].sort((a, b) => a - b); // 小さい→大きい
  if (!xVals.length || !yVals.length) { fs.writeFileSync(outPath, canvas.toBuffer('image/png')); return; }

  const cw = MW / xVals.length;
  const ch = MH / yVals.length;

  const scores   = filtered.filter(g => g.valid && isFinite(g.score)).map(g => g.score);
  const minScore = scores.length ? Math.min(...scores) : 0;
  const maxScore = scores.length ? Math.max(...scores) : 1;
  const sr       = maxScore - minScore || 1;

  for (const g of filtered) {
    const xi = xVals.indexOf(g.ma_period);
    const yi = yVals.indexOf(g.buy_dev);
    const cx = ML + xi * cw;
    const cy = MT + (yVals.length - 1 - yi) * ch; // Y軸反転（上=0の方向）
    ctx.fillStyle = (!g.valid || g.score === -9999) ? '#D1D5DB' : scoreColor((g.score - minScore) / sr);
    ctx.fillRect(cx + 0.5, cy + 0.5, cw - 1, ch - 1);
    if (g.ma_period === bestParams.ma_period && g.buy_dev === bestParams.buy_dev) {
      ctx.strokeStyle = '#000000'; ctx.lineWidth = 2.5;
      ctx.strokeRect(cx + 1.5, cy + 1.5, cw - 3, ch - 3);
    }
  }

  // 外枠
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  ctx.strokeRect(ML, MT, MW, MH);

  // X軸ラベル（ma_period）
  ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let i = 0; i < xVals.length; i++) {
    ctx.fillText(xVals[i], ML + i * cw + cw / 2, MT + MH + 5);
  }
  ctx.fillText('MA期間（日）', ML + MW / 2, MT + MH + 22);

  // Y軸ラベル（buy_dev）
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let i = 0; i < yVals.length; i++) {
    const y = MT + (yVals.length - 1 - i) * ch + ch / 2;
    ctx.fillText(`${(yVals[i] * 100).toFixed(1)}%`, ML - 5, y);
  }
  ctx.save();
  ctx.translate(14, MT + MH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('買い乖離率', 0, 0); ctx.restore();

  drawTitle(ctx, `${code} ${STRATEGY_NAME} ヒートマップ  sell_dev=${bestParams.sell_dev}  ■=採用値`, W);

  // カラースケール
  const sx = ML + MW + 15;
  for (let i = 0; i < MH; i++) {
    ctx.fillStyle = scoreColor(1 - i / MH);
    ctx.fillRect(sx, MT + i, 14, 1);
  }
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 0.5;
  ctx.strokeRect(sx, MT, 14, MH);
  ctx.fillStyle = '#374151'; ctx.font = '10px sans-serif';
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText('高', sx + 18, MT + 5);
  ctx.fillText('低', sx + 18, MT + MH - 5);
  ctx.fillStyle = '#D1D5DB'; ctx.fillRect(sx, MT + MH + 8, 14, 10);
  ctx.fillStyle = '#374151'; ctx.fillText('基準外', sx + 18, MT + MH + 13);

  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
  console.log(`  → ${path.basename(outPath)}`);
}

function scoreColor(t) {
  // 0=赤, 0.5=黄, 1=緑
  const r = t < 0.5 ? 210 : Math.round((1 - (t - 0.5) * 2) * 210);
  const g = t < 0.5 ? Math.round(t * 2 * 190) : 190;
  return `rgb(${r},${g},30)`;
}

// ─── チャート4: IS/OOS重ね合わせ ─────────────────────────────────────
function drawIsOosChart(isLog, oosLog, code, outPath) {
  const [W, H, ML, MT, MW, MH] = [820, 520, 90, 50, 680, 390];
  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

  const toPnls = log => (log?.length ? [0, ...log.map(t => t.cumulative_pnl_yen)] : [0]);
  const isP    = toPnls(isLog);
  const oosP   = toPnls(oosLog);
  const allP   = [...isP, ...oosP];
  const minY   = Math.min(0, ...allP);
  const maxY   = Math.max(0, ...allP);
  const rangeY = maxY - minY || 1;
  const yTicks = niceRange(minY, maxY);
  const maxN   = Math.max(isP.length, oosP.length) - 1 || 1;

  drawTitle(ctx, `${code} ${STRATEGY_NAME} IS/OOS比較`, W);
  drawGrid(ctx, ML, MT, MW, MH, yTicks, minY, rangeY);
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1; ctx.strokeRect(ML, MT, MW, MH);
  drawYAxis(ctx, ML, MT, MH, yTicks, minY, rangeY);
  drawXLabels(ctx, ML, MT, MW, MH, maxN, Math.max(1, Math.floor(maxN / 6)));

  ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText('トレード番号', ML + MW / 2, MT + MH + 20);

  drawLineSeries(ctx, isP,  ML, MT, MW, MH, minY, rangeY, C.blue,   2);
  drawLineSeries(ctx, oosP, ML, MT, MW, MH, minY, rangeY, C.orange, 2);

  // 凡例
  [[C.blue, 'IS期間'], [C.orange, 'OOS期間']].forEach(([col, label], i) => {
    ctx.fillStyle = col; ctx.fillRect(ML + MW - 130, MT + 10 + i * 20, 20, 3);
    ctx.fillStyle = '#111827'; ctx.font = '11px sans-serif';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(label, ML + MW - 105, MT + 11 + i * 20);
  });

  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
  console.log(`  → ${path.basename(outPath)}`);
}

// ─── チャート5: ウォークフォワード ─────────────────────────────────────
function drawWalkForwardChart(wf, code, outPath) {
  const [W, H, ML, MT, MW, MH] = [820, 420, 90, 60, 680, 290];
  const canvas = createCanvas(W, H);
  const ctx    = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);

  const metrics = ['total_return', 'sharpe', 'max_drawdown'];
  const labels  = ['トータルリターン', 'シャープレシオ', '最大DD'];
  const isV  = metrics.map(m => wf.IS[m]);
  const oosV = metrics.map(m => wf.OOS[m]);
  const allV = [...isV, ...oosV];
  const minY = Math.min(0, ...allV);
  const maxY = Math.max(0.01, ...allV);
  const rangeY = maxY - minY || 1;
  const y0   = MT + MH - ((0 - minY) / rangeY) * MH;

  drawTitle(ctx, `${code} ${STRATEGY_NAME} ウォークフォワード`, W);

  // グリッド
  ctx.strokeStyle = '#E5E7EB'; ctx.lineWidth = 0.5;
  for (const v of niceRange(minY, maxY)) {
    const y = MT + MH - ((v - minY) / rangeY) * MH;
    ctx.beginPath(); ctx.moveTo(ML, y); ctx.lineTo(ML + MW, y); ctx.stroke();
  }

  // 0ライン
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(ML, y0); ctx.lineTo(ML + MW, y0); ctx.stroke();
  ctx.strokeRect(ML, MT, MW, MH);

  // Y軸
  drawYAxis(ctx, ML, MT, MH, niceRange(minY, maxY), minY, rangeY);

  const groupW = MW / metrics.length;
  const bw     = groupW * 0.3;

  for (let i = 0; i < metrics.length; i++) {
    const gx = ML + i * groupW + groupW * 0.1;

    [[isV[i], C.blue, 0], [oosV[i], C.orange, bw + 6]].forEach(([val, col, offset]) => {
      const bh    = ((val - 0) / rangeY) * MH;
      const rectY = val >= 0 ? y0 - bh : y0;
      const rectH = Math.abs(bh);
      ctx.fillStyle = col + 'CC';
      ctx.fillRect(gx + offset, rectY, bw, rectH);
      // 値ラベル
      ctx.fillStyle = '#111827'; ctx.font = '10px sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = val >= 0 ? 'bottom' : 'top';
      ctx.fillText(val.toFixed(2), gx + offset + bw / 2, val >= 0 ? rectY - 2 : rectY + rectH + 2);
    });

    // グループラベル
    ctx.fillStyle = '#374151'; ctx.font = '11px sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText(labels[i], gx + groupW * 0.4, MT + MH + 8);
  }

  // 凡例
  [[C.blue, 'IS'], [C.orange, 'OOS']].forEach(([col, label], i) => {
    ctx.fillStyle = col + 'CC'; ctx.fillRect(ML + 10 + i * 60, MT - 20, 20, 12);
    ctx.fillStyle = '#111827'; ctx.font = '12px sans-serif';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(label, ML + 34 + i * 60, MT - 14);
  });

  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
  console.log(`  → ${path.basename(outPath)}`);
}

// ─── result.json 生成 ──────────────────────────────────────────────────
function buildResult(code, params, result, wf, sensitivity) {
  const sel = externalConfig?.sensitivity;
  return {
    code,
    strategy_id:   STRATEGY_ID,
    strategy_name: STRATEGY_NAME,
    generated_at:  todayStr(),
    params,
    metrics: result.metrics,
    walkforward: {
      is_period: wf.is_period, oos_period: wf.oos_period,
      IS: wf.IS, OOS: wf.OOS,
    },
    sensitivity: {
      suggested_units: sensitivity.map(su => ({
        unit: su.unit, label: su.label, reason: su.reason,
        results: su.results.map(r => ({
          delta: r.delta, param_value: r.param_value,
          total_return: r.total_return, max_drawdown: r.max_drawdown,
          sharpe: r.sharpe, trades: r.trades, win_rate: r.win_rate,
          profit_factor: r.profit_factor, avg_hold_days: r.avg_hold_days,
        })),
      })),
      selected: { unit: sel?.unit ?? null, reason: sel?.reason ?? '' },
    },
    yearly_pnl: result.yearlyPnl,
    trade_log:  result.tradeLog,
    adoption:   { status: '', reason: '' },
  };
}

// ─── report.md 生成 ────────────────────────────────────────────────────
function buildReport(code, params, result, wf, sensitivity) {
  const m   = result.metrics;
  const pfx = `${code}_${STRATEGY_ID}`;
  const L   = [];

  L.push(`# ${code} ${STRATEGY_NAME} 分析レポート`);
  L.push(`\n生成日: ${todayStr()}\n\n---\n`);

  L.push('## チャート\n');
  L.push(`![累積損益](charts/${pfx}_equity.png)`);
  L.push(`\n![IS/OOS比較](charts/${pfx}_is_oos.png)`);
  L.push(`\n![ヒートマップ](charts/${pfx}_heatmap.png)`);
  L.push(`\n![ウォークフォワード](charts/${pfx}_wf.png)`);
  L.push('\n\n---\n');

  L.push('## 採用パラメータ\n');
  L.push('| パラメータ | 値 |');
  L.push('|-----------|---|');
  L.push(`| MA期間 (ma_period) | ${params.ma_period} 日 |`);
  L.push(`| 買い乖離率 閾値 (buy_dev) | ${(params.buy_dev * 100).toFixed(2)}% |`);
  L.push(`| 買い許容深度 (buy_band) | ${(params.buy_band * 100).toFixed(2)}% |`);
  L.push(`| 買いゾーン | ${((params.buy_dev - params.buy_band) * 100).toFixed(2)}% 〜 ${(params.buy_dev * 100).toFixed(2)}% |`);
  L.push(`| 売り乖離率 (sell_dev) | ${(params.sell_dev * 100).toFixed(2)}%（この乖離率以上で売り） |`);
  L.push('\n\n---\n');

  L.push('## メトリクス\n');
  L.push('| 指標 | 値 |');
  L.push('|------|---|');
  L.push(`| トータルリターン | ${(m.total_return * 100).toFixed(2)}% |`);
  L.push(`| 最大ドローダウン | ${(m.max_drawdown * 100).toFixed(2)}% |`);
  L.push(`| シャープレシオ | ${m.sharpe} |`);
  L.push(`| トレード数 | ${m.trades} 回 |`);
  L.push(`| 勝率 | ${(m.win_rate * 100).toFixed(1)}% |`);
  L.push(`| 平均保持日数 | ${m.avg_hold_days} 日 |`);
  L.push(`| プロフィットファクター | ${m.profit_factor} |`);
  L.push(`| スコア | ${m.score} |`);
  L.push('\n\n---\n');

  L.push('## IS/OOS比較\n');
  L.push(`- **IS期間:** ${wf.is_period}`);
  L.push(`\n- **OOS期間:** ${wf.oos_period}\n`);
  L.push('| 指標 | IS | OOS |');
  L.push('|------|----|-----|');
  L.push(`| トータルリターン | ${(wf.IS.total_return * 100).toFixed(2)}% | ${(wf.OOS.total_return * 100).toFixed(2)}% |`);
  L.push(`| 最大DD | ${(wf.IS.max_drawdown * 100).toFixed(2)}% | ${(wf.OOS.max_drawdown * 100).toFixed(2)}% |`);
  L.push(`| シャープ | ${wf.IS.sharpe} | ${wf.OOS.sharpe} |`);
  L.push(`| トレード数 | ${wf.IS.trades} | ${wf.OOS.trades} |`);
  L.push('\n\n---\n');

  L.push('## 感度分析\n');
  for (const su of sensitivity) {
    L.push(`### unit = ${su.unit}（${su.label}）`);
    L.push(`\n> ${su.reason}\n`);
    L.push(`\n![感度分析 unit=${su.unit}](charts/${pfx}_sensitivity_unit${su.unit}.png)\n`);
    L.push('| Δ | MA期間 | リターン | 最大DD | シャープ | 取引数 | 勝率 | PF |');
    L.push('|---|--------|--------|--------|---------|--------|-----|----|');
    for (const r of su.results) {
      const p  = v => v !== null ? `${(v * 100).toFixed(2)}%` : '-';
      const f  = v => v !== null ? v : '-';
      const sign = r.delta >= 0 ? '+' : '';
      L.push(`| ${sign}${r.delta} | ${r.param_value} | ${p(r.total_return)} | ${p(r.max_drawdown)} | ${f(r.sharpe)} | ${f(r.trades)} | ${r.win_rate !== null ? (r.win_rate * 100).toFixed(1) + '%' : '-'} | ${f(r.profit_factor)} |`);
    }
    L.push('');
  }
  L.push('---\n');

  L.push('## 年別損益\n');
  L.push('| 年 | 損益（円） | トレード数 | 勝率 |');
  L.push('|----|-----------|-----------|-----|');
  for (const y of result.yearlyPnl) {
    L.push(`| ${y.year} | ${y.pnl_yen.toLocaleString()} | ${y.trades} | ${(y.win_rate * 100).toFixed(1)}% |`);
  }
  L.push('\n\n---\n');

  L.push('## トレードログ（先頭30件）\n');
  L.push('| # | 買付日 | 売却日 | 保持日数 | 損益（円） | 累積損益（円） |');
  L.push('|---|--------|--------|---------|-----------|-------------|');
  for (const t of result.tradeLog.slice(0, 30)) {
    L.push(`| ${t.no} | ${t.entry_date} | ${t.exit_date} | ${t.hold_days} | ${t.pnl_yen.toLocaleString()} | ${t.cumulative_pnl_yen.toLocaleString()} |`);
  }
  if (result.tradeLog.length > 30) L.push(`| ... | 以下 ${result.tradeLog.length - 30} 件省略 | | | | |`);
  L.push('\n\n---\n');

  L.push('## 採用判断\n');
  L.push('> 採用/不採用の最終判断は `_result.json` の `adoption` セクションに記入してください。\n');

  return L.join('\n');
}

// ─── メイン ────────────────────────────────────────────────────────────
console.log(`\n=== ${CODE} ${STRATEGY_NAME} 分析開始 ===\n`);

const prices = loadPrices(CODE);

const { best, grid } = gridSearch(prices);
const { params: bestParams, result: bestResult } = best;

// 感度分析ユニット候補
const ma = bestParams.ma_period;
const units = [
  { unit: Math.max(1, Math.round(ma * 0.15)), label: '狭め',
    reason: `採用値 ${ma}日 の ±${(Math.round(ma * 0.15) / ma * 100).toFixed(0)}%。採用値付近の局所的な安定性を確認。` },
  { unit: Math.max(2, Math.round(ma * 0.25)), label: '推奨',
    reason: `採用値 ${ma}日 の ±${(Math.round(ma * 0.25) / ma * 100).toFixed(0)}%。戦略の性質を保ちつつ有意な変化を確認できる幅。` },
  { unit: Math.max(3, Math.round(ma * 0.50)), label: '広め',
    reason: `採用値 ${ma}日 の ±${(Math.round(ma * 0.50) / ma * 100).toFixed(0)}%。採用値が局所解でないかを広域で確認。戦略の性質が変わる可能性あり。` },
];

console.log('\n感度分析実行中...');
const sensitivity = sensitivityAnalysis(prices, bestParams, units);

console.log('ウォークフォワード実行中...');
const wf = walkForward(prices, bestParams);
console.log(`  IS : ${wf.is_period}`);
console.log(`  OOS: ${wf.oos_period}`);

// ─── チャート生成 ──────────────────────────────────────────────────────
console.log('\nチャート生成中...');
const pfx = `${CODE}_${STRATEGY_ID}`;

drawEquityChart(bestResult.tradeLog, wf.oosStartStr, CODE, path.join(CHARTS_DIR, `${pfx}_equity.png`));
for (const su of sensitivity) {
  drawSensitivityChart(su, CODE, path.join(CHARTS_DIR, `${pfx}_sensitivity_unit${su.unit}.png`));
}
drawHeatmap(grid, bestParams, CODE, path.join(CHARTS_DIR, `${pfx}_heatmap.png`));
drawIsOosChart(wf.isTradeLog, wf.oosTradeLog, CODE, path.join(CHARTS_DIR, `${pfx}_is_oos.png`));
drawWalkForwardChart(wf, CODE, path.join(CHARTS_DIR, `${pfx}_wf.png`));

// ─── JSON / MD 出力 ────────────────────────────────────────────────────
console.log('\nファイル出力中...');
const resultObj  = buildResult(CODE, bestParams, bestResult, wf, sensitivity);
const resultPath = path.join(OUT_DIR, `${pfx}_result.json`);
fs.writeFileSync(resultPath, JSON.stringify(resultObj, null, 2), 'utf8');
console.log(`  → ${path.basename(resultPath)}`);

const reportStr  = buildReport(CODE, bestParams, bestResult, wf, sensitivity);
const reportPath = path.join(OUT_DIR, `${pfx}_report.md`);
fs.writeFileSync(reportPath, reportStr, 'utf8');
console.log(`  → ${path.basename(reportPath)}`);

console.log(`\n=== 完了 ===`);
console.log(`パラメータ : ma_period=${bestParams.ma_period}  buy_dev=${bestParams.buy_dev}±${bestParams.buy_band}  sell_dev=${bestParams.sell_dev}`);
console.log(`メトリクス : return=${bestResult.metrics.total_return}  DD=${bestResult.metrics.max_drawdown}  sharpe=${bestResult.metrics.sharpe}  trades=${bestResult.metrics.trades}`);

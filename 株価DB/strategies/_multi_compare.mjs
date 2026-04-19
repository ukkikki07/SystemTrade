#!/usr/bin/env node
/**
 * 複数パラメータセットの横並び比較
 */
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const require   = createRequire(import.meta.url);
const Database  = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DB  = path.resolve(__dirname, '..', 'STOCK.db');
const BASE_CAP  = 1_000_000;

// ─── 比較候補 ────────────────────────────────────────────────────────
// useZone: true=ゾーン買い(dev >= buy_dev-buy_band && dev <= buy_dev)
//          false=閾値買い(dev <= buy_dev)
const CANDIDATES = [
  { label: '元（band無し）',       ma: 20, buy_dev: -0.06, buy_band: null,  sell_dev:  0.00, max_hold: 30, useZone: false },
  { label: '今回ベスト',           ma:  5, buy_dev: -0.03, buy_band: 0.01,  sell_dev: -0.025, max_hold: 15, useZone: true  },
  { label: 'ゾーン広め',          ma:  5, buy_dev: -0.03, buy_band: 0.02,  sell_dev: -0.025, max_hold: 15, useZone: true  },
  { label: 'MA10 ゾーン',          ma: 10, buy_dev: -0.03, buy_band: 0.01,  sell_dev: -0.025, max_hold: 15, useZone: true  },
  { label: 'MA15 ゾーン',          ma: 15, buy_dev: -0.03, buy_band: 0.01,  sell_dev: -0.025, max_hold: 15, useZone: true  },
  { label: '売り0%（MA回帰まで待つ）', ma: 5, buy_dev: -0.03, buy_band: 0.01, sell_dev: 0.00, max_hold: 15, useZone: true  },
];

// ─── データ読み込み ────────────────────────────────────────────────────
const db   = new Database(STOCK_DB, { readonly: true });
const rows = db.prepare(`SELECT DT AS dt, PRE_KAKAKU4 AS close FROM T_KABUKA WHERE CODE = '1542' ORDER BY DT ASC`).all();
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
function backtest(c) {
  const closes = rows.map(r => r.close);
  const ma     = calcMA(closes, c.ma);
  const trades = [];
  let inTrade = false, entryIdx = 0, entryPrice = 0;

  for (let i = c.ma; i < rows.length; i++) {
    const dev = (closes[i] - ma[i]) / ma[i];
    if (!inTrade) {
      const hit = c.useZone
        ? (dev >= c.buy_dev - c.buy_band && dev <= c.buy_dev)
        : (dev <= c.buy_dev);
      if (hit) { inTrade = true; entryIdx = i; entryPrice = closes[i]; }
    } else {
      const hold = i - entryIdx;
      if (dev >= c.sell_dev || hold >= c.max_hold) {
        const r = (closes[i] - entryPrice) / entryPrice;
        trades.push({ r, pnl: Math.round(BASE_CAP * r), hold });
        inTrade = false;
      }
    }
  }
  return trades;
}

// ─── メトリクス計算 ────────────────────────────────────────────────────
function metrics(trades) {
  if (!trades.length) return null;
  const rs = trades.map(t => t.r);
  const n  = rs.length;

  const totalReturn = rs.reduce((a, r) => a * (1 + r), 1) - 1;
  const wins        = rs.filter(r => r > 0).length;
  const winRate     = wins / n;
  const avgHold     = trades.reduce((s, t) => s + t.hold, 0) / n;
  const cumPnl      = trades.reduce((s, t) => s + t.pnl, 0);

  let peak = 1, maxDD = 0, cur = 1;
  for (const r of rs) {
    cur *= (1 + r);
    if (cur > peak) peak = cur;
    maxDD = Math.max(maxDD, (peak - cur) / peak);
  }

  const mean  = rs.reduce((s, r) => s + r, 0) / n;
  const std   = Math.sqrt(rs.reduce((s, r) => s + (r - mean) ** 2, 0) / n);
  const tpy   = (n / rows.length) * 250;
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(tpy) : 0;

  const gp = rs.filter(r => r > 0).reduce((s, r) => s + r, 0);
  const gl = Math.abs(rs.filter(r => r < 0).reduce((s, r) => s + r, 0));
  const pf = gl > 0 ? gp / gl : (gp > 0 ? 9999 : 0);

  return { totalReturn, maxDD, sharpe, n, winRate, avgHold, pf, cumPnl };
}

// ─── 結果集計 ──────────────────────────────────────────────────────────
const results = CANDIDATES.map(c => {
  const trades = backtest(c);
  const m      = metrics(trades);
  return { c, m };
});

// ─── テーブル出力（行=候補、列=指標） ────────────────────────────────
function pad(s, w) { return s + ' '.repeat(Math.max(0, w - [...s].length)); }

const COL_HEADERS = ['リターン%', '最大DD', 'シャープ', 'トレード数'];
const COL_FMTS = [
  ({ m }) => m ? `${(m.totalReturn * 100).toFixed(2)}%` : '-',
  ({ m }) => m ? `${(m.maxDD * 100).toFixed(2)}%`       : '-',
  ({ m }) => m ? `${m.sharpe.toFixed(2)}`                : '-',
  ({ m }) => m ? `${m.n}件`                              : '-',
];

// 行ラベル: MA期間 + 買付乖離率(幅) + 売付乖離率
const rowLabels = results.map(({ c }) => {
  const buy = c.useZone
    ? `${((c.buy_dev - c.buy_band) * 100).toFixed(0)}%〜${(c.buy_dev * 100).toFixed(0)}%`
    : `${(c.buy_dev * 100).toFixed(0)}%以下`;
  return `MA${c.ma}  買:${buy}  売:${(c.sell_dev * 100).toFixed(1)}%`;
});

const labelW = Math.max(...rowLabels.map(l => [...l].length)) + 2;
const colW   = COL_HEADERS.map((h, ci) =>
  Math.max([...h].length, ...results.map(r => [...COL_FMTS[ci](r)].length)) + 2
);

const divider = '─'.repeat(labelW) + '┼' + colW.map(w => '─'.repeat(w + 2)).join('┼') + '┤';

// ヘッダー行
console.log('\n' + divider);
console.log(
  pad('', labelW) + '│ ' +
  COL_HEADERS.map((h, i) => pad(h, colW[i])).join(' │ ') + ' │'
);
console.log(divider);

// データ行
results.forEach(({ c, m }, ri) => {
  console.log(
    pad(rowLabels[ri], labelW) + '│ ' +
    COL_FMTS.map((f, ci) => pad(f({ c, m }), colW[ci])).join(' │ ') + ' │'
  );
});
console.log(divider + '\n');

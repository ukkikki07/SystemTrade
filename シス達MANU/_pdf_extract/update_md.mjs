import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MD_PATH = path.join(__dirname, '..', 'シス達活用MANU.md');

// Generate image markdown for a range of pages
function imgBlock(from, to) {
  const lines = [];
  for (let p = from; p <= to; p++) {
    lines.push(`![ページ ${p}](images/page-${String(p).padStart(3,'0')}.png)`);
  }
  return '\n' + lines.join('\n') + '\n';
}

let md = fs.readFileSync(MD_PATH, 'utf8');

// Define insertions: [anchor string (unique), image block to insert AFTER anchor]
// Order matters - process from bottom to top to preserve line positions, or use unique anchors.
// We insert AFTER the anchor line.

const insertions = [
  // Cover image: after the first ---
  [
    '# 日本株専用 システムトレードの達人 活用方法マニュアル\n',
    '# 日本株専用 システムトレードの達人 活用方法マニュアル\n\n![表紙](images/page-001.png)\n'
  ],
  // はじめに: pages 3-4
  [
    '## はじめに\n\n「システムトレードの達人」は',
    '## はじめに\n' + imgBlock(3, 4) + '\n「システムトレードの達人」は'
  ],
  // Ⅰ. Plan: pages 5-6
  [
    '## Ⅰ. 自分の思いついたアイディアを出す（Plan＝計画）\n\n**ここでは',
    '## Ⅰ. 自分の思いついたアイディアを出す（Plan＝計画）\n' + imgBlock(5, 6) + '\n**ここでは'
  ],
  // 2-1: pages 7-18
  [
    '## 2-1. 売買ルール（ストラテジー）の作成\n\n先ほど定義した',
    '## 2-1. 売買ルール（ストラテジー）の作成\n' + imgBlock(7, 18) + '\n先ほど定義した'
  ],
  // 2-2: pages 19-21
  [
    '## 2-2. バックテスト結果\n\n### 【損益の推移】',
    '## 2-2. バックテスト結果\n' + imgBlock(19, 21) + '\n### 【損益の推移】'
  ],
  // 2-3: pages 22-32
  [
    '## 2-3. ストラテジー修正\n\nここでは、2-1 で検証した',
    '## 2-3. ストラテジー修正\n' + imgBlock(22, 32) + '\nここでは、2-1 で検証した'
  ],
  // 2-4: pages 33-38
  [
    '## 2-4. コストの考慮\n\nここでは、売買にかかるコスト',
    '## 2-4. コストの考慮\n' + imgBlock(33, 38) + '\nここでは、売買にかかるコスト'
  ],
  // 2-5: pages 39-46
  [
    '## 2-5. 発注方法\n\nここでは、発注方法によって',
    '## 2-5. 発注方法\n' + imgBlock(39, 46) + '\nここでは、発注方法によって'
  ],
  // 3-1: pages 47-48
  [
    '## 3-1. 「達人モード」へ切り替え\n\nこれまで、売買ルールの構築',
    '## 3-1. 「達人モード」へ切り替え\n' + imgBlock(47, 48) + '\nこれまで、売買ルールの構築'
  ],
  // 3-2: page 49
  [
    '## 3-2. 資金管理\n\nこれまで構築してきた',
    '## 3-2. 資金管理\n' + imgBlock(49, 49) + '\nこれまで構築してきた'
  ],
  // 3-2-1: pages 50-55
  [
    '## 3-2-1. 初期資産を加味した検証\n\n「標準モード」で構築した',
    '## 3-2-1. 初期資産を加味した検証\n' + imgBlock(50, 55) + '\n「標準モード」で構築した'
  ],
  // 3-2-2: pages 56-63
  [
    '## 3-2-2. 許容できるリスクの調整\n\nここでは、自分で許容',
    '## 3-2-2. 許容できるリスクの調整\n' + imgBlock(56, 63) + '\nここでは、自分で許容'
  ],
  // 3-3: pages 64-73
  [
    '## 3-3. フィルター\n\nここでは、資金管理の制限',
    '## 3-3. フィルター\n' + imgBlock(64, 73) + '\nここでは、資金管理の制限'
  ],
  // 3-4: pages 74-82
  [
    '## 3-4. 買付け順位\n\nここでは、「買付け順位」',
    '## 3-4. 買付け順位\n' + imgBlock(74, 82) + '\nここでは、「買付け順位」'
  ],
  // 4-1: pages 83-86
  [
    '## 4-1. ストラテジーの保存\n\nこれまでに構築した',
    '## 4-1. ストラテジーの保存\n' + imgBlock(83, 86) + '\nこれまでに構築した'
  ],
  // 4-2: pages 87-93
  [
    '## 4-2. 売買シグナル\n\nここでは、保存したストラテジー',
    '## 4-2. 売買シグナル\n' + imgBlock(87, 93) + '\nここでは、保存したストラテジー'
  ],
  // COLUMN-2: pages 94-96
  [
    '### COLUMN-2 移動平均乖離率の「以上」と「以下」の区別\n\n移動平均線の乖離度合い',
    '### COLUMN-2 移動平均乖離率の「以上」と「以下」の区別\n' + imgBlock(94, 96) + '\n移動平均線の乖離度合い'
  ],
];

for (const [search, replace] of insertions) {
  if (!md.includes(search)) {
    console.error(`⚠️  Anchor not found: ${JSON.stringify(search.slice(0, 60))}`);
    continue;
  }
  md = md.replace(search, replace);
  console.log(`✅ Inserted images for: ${search.slice(0, 50).replace(/\n/g, ' ')}`);
}

fs.writeFileSync(MD_PATH, md, 'utf8');
console.log('\nDone. MD file updated.');

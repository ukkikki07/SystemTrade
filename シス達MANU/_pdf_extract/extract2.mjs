import { pdf } from 'pdf-to-img';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PDF_PATH = path.join(__dirname, '..', 'シス達活用MANU.pdf');
const OUT_DIR = path.join(__dirname, '..', 'images');

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

async function main() {
  const doc = await pdf(PDF_PATH, { scale: 2.0 });
  let pageNum = 1;
  for await (const page of doc) {
    const outPath = path.join(OUT_DIR, `page-${String(pageNum).padStart(3, '0')}.png`);
    fs.writeFileSync(outPath, page);
    console.log(`Page ${pageNum} -> ${path.basename(outPath)}`);
    pageNum++;
  }
  console.log('Done.');
}

main().catch(err => { console.error(err); process.exit(1); });

import { createCanvas, Image } from 'canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PDF_PATH = path.join(__dirname, '..', 'シス達活用MANU.pdf');
const OUT_DIR = path.join(__dirname, '..', 'images');

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

// Node canvas factory for pdfjs
class NodeCanvasFactory {
  create(width, height) {
    const canvas = createCanvas(width, height);
    return { canvas, context: canvas.getContext('2d') };
  }
  reset(canvasAndContext, width, height) {
    canvasAndContext.canvas.width = width;
    canvasAndContext.canvas.height = height;
  }
  destroy(canvasAndContext) {
    canvasAndContext.canvas.width = 0;
    canvasAndContext.canvas.height = 0;
  }
}

// Node image decoder for pdfjs
class NodeImageDecoder {
  decode(data, preferObjectData) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = (err) => reject(err);
      if (preferObjectData || typeof data === 'string') {
        img.src = data;
      } else {
        img.src = Buffer.from(data);
      }
    });
  }
}

const data = new Uint8Array(fs.readFileSync(PDF_PATH));
const canvasFactory = new NodeCanvasFactory();

const loadingTask = pdfjs.getDocument({
  data,
  disableFontFace: true,
  canvasFactory,
});

async function renderPage(pdf, pageNum) {
  const page = await pdf.getPage(pageNum);
  const viewport = page.getViewport({ scale: 2.0 });

  const canvasAndCtx = canvasFactory.create(viewport.width, viewport.height);
  const ctx = canvasAndCtx.context;

  // Fill white background
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, viewport.width, viewport.height);

  const renderContext = {
    canvasContext: ctx,
    viewport,
    canvasFactory,
  };

  await page.render(renderContext).promise;

  const outPath = path.join(OUT_DIR, `page-${String(pageNum).padStart(3, '0')}.png`);
  const buf = canvasAndCtx.canvas.toBuffer('image/png');
  fs.writeFileSync(outPath, buf);
  console.log(`Rendered page ${pageNum} -> ${path.basename(outPath)}`);
  canvasFactory.destroy(canvasAndCtx);
}

async function main() {
  const pdf = await loadingTask.promise;
  const numPages = pdf.numPages;
  console.log(`Total pages: ${numPages}`);

  for (let i = 1; i <= numPages; i++) {
    await renderPage(pdf, i);
  }
  console.log('Done.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

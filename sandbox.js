// OCR 沙箱页：在允许 eval 的沙箱环境里运行 PaddleOCR（OpenCV 需要 eval）
// 与 offscreen 文档通过 postMessage 通信
import { PaddleOCR } from './libs/paddleocr/paddle.bundle.mjs';

const ocrCache = {};

async function getOcr(kind, assets) {
  if (!ocrCache[kind]) {
    ocrCache[kind] = PaddleOCR.create({
      textDetectionModelName: assets.det.name,
      textDetectionModelAsset: { url: assets.det.url },
      textRecognitionModelName: assets.rec.name,
      textRecognitionModelAsset: { url: assets.rec.url },
      ortOptions: {
        backend: 'wasm',
        wasmPaths: assets.wasmPaths,
        numThreads: 1,
        simd: true
      }
    }).catch(err => {
      delete ocrCache[kind];
      throw err;
    });
  }
  return ocrCache[kind];
}

async function predict(kind, image, assets) {
  const ocr = await getOcr(kind, assets);
  const blob = await (await fetch(image)).blob();
  const results = await ocr.predict(blob);

  const meta = results && results[0] && results[0].image;
  let width = meta ? meta.width : 0;
  let height = meta ? meta.height : 0;
  if (!width || !height) {
    try {
      const bmp = await createImageBitmap(blob);
      width = bmp.width;
      height = bmp.height;
      bmp.close();
    } catch (e) { /* ignore */ }
  }

  const items = (results && results[0] && results[0].items) || [];
  const text = items
    .map(it => (it && it.text ? String(it.text).trim() : ''))
    .filter(Boolean)
    .join('\n');
  return {
    ok: true,
    text,
    width,
    height,
    items: items.map(it => ({ text: it.text || '', score: it.score, poly: it.poly || [] }))
  };
}

window.addEventListener('message', (e) => {
  const d = e && e.data;
  if (!d || d.target !== 'sandbox-ocr') return;
  predict(d.kind, d.image, d.assets).then(
    (r) => {
      try { e.source.postMessage({ id: d.id, result: r }, '*'); } catch (err) { /* ignore */ }
    },
    (err) => {
      try {
        e.source.postMessage({
          id: d.id,
          result: { ok: false, error: 'OCR 失败：' + String((err && err.message) || err) }
        }, '*');
      } catch (err2) { /* ignore */ }
    }
  );
});

try {
  parent.postMessage({ target: 'sandbox-ready' }, '*');
} catch (e) { /* ignore */ }

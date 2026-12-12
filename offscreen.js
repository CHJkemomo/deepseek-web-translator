// DeepSeek 网页翻译 — OCR offscreen 文档
// 本地引擎：通过沙箱 iframe 运行 PaddleOCR（沙箱允许 eval，解决 OpenCV 的 CSP 限制）
// 云端引擎（覆盖模式）：调用视觉大模型输出文字+坐标（配置由后台随消息传入）

// ---------- 沙箱 iframe 桥接 ----------

const sandboxState = {
  iframe: null,
  ready: false,
  readyWaiters: [],
  id: 0,
  pending: new Map()
};

function ensureSandbox() {
  if (sandboxState.iframe) return sandboxState.iframe;
  const iframe = document.createElement('iframe');
  iframe.src = chrome.runtime.getURL('sandbox.html');
  iframe.style.display = 'none';
  document.body.appendChild(iframe);
  sandboxState.iframe = iframe;
  window.addEventListener('message', (e) => {
    const d = e && e.data;
    if (!d) return;
    if (d.target === 'sandbox-ready') {
      sandboxState.ready = true;
      const waiters = sandboxState.readyWaiters;
      sandboxState.readyWaiters = [];
      waiters.forEach(fn => fn());
      return;
    }
    if (d.id != null && sandboxState.pending.has(d.id)) {
      const entry = sandboxState.pending.get(d.id);
      sandboxState.pending.delete(d.id);
      clearTimeout(entry.timer);
      entry.resolve(d.result);
    }
  });
  return iframe;
}

function waitSandboxReady(timeoutMs) {
  if (sandboxState.ready) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('识别沙箱加载超时')), timeoutMs || 30000);
    sandboxState.readyWaiters.push(() => {
      clearTimeout(t);
      resolve();
    });
  });
}

function callSandbox(payload, timeoutMs) {
  ensureSandbox();
  return new Promise((resolve, reject) => {
    const id = ++sandboxState.id;
    const timer = setTimeout(() => {
      sandboxState.pending.delete(id);
      reject(new Error('识别沙箱无响应'));
    }, timeoutMs || 150000);
    sandboxState.pending.set(id, {
      resolve: (r) => resolve(r),
      timer
    });
    waitSandboxReady(30000).then(() => {
      try {
        sandboxState.iframe.contentWindow.postMessage(
          Object.assign({ target: 'sandbox-ocr', id }, payload),
          '*'
        );
      } catch (e) {
        clearTimeout(timer);
        sandboxState.pending.delete(id);
        reject(e);
      }
    }).catch((e) => {
      clearTimeout(timer);
      sandboxState.pending.delete(id);
      reject(e);
    });
  });
}

// ---------- 进度转发 ----------

function makeRelay(jobId) {
  let lastAt = 0;
  let lastKey = '';
  return (arg) => {
    if (!jobId || !arg) return;
    const status = String(arg.status || '');
    const progress = typeof arg.progress === 'number' ? arg.progress : null;
    const now = Date.now();
    const key = status + ':' + (progress == null ? '' : Math.round(progress * 50));
    if (now - lastAt < 150 && key === lastKey) return;
    lastAt = now;
    lastKey = key;
    try {
      chrome.runtime.sendMessage({ target: 'bg-ocr-progress', jobId, status, progress });
    } catch (e) { /* ignore */ }
  };
}

function makeWatchdog(ms) {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error('OCR_TIMEOUT')), ms || 150000);
  });
}

function bboxOfPoly(poly) {
  if (!poly || !poly.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of poly) {
    const x = Array.isArray(p) ? p[0] : (p && p.x !== undefined ? p.x : NaN);
    const y = Array.isArray(p) ? p[1] : (p && p.y !== undefined ? p.y : NaN);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function localAssets(kind) {
  const models = chrome.runtime.getURL('libs/paddleocr/models');
  const isTiny = kind === 'v6_tiny';
  return {
    det: {
      name: isTiny ? 'PP-OCRv6_tiny_det' : 'PP-OCRv6_small_det',
      url: models + '/' + (isTiny ? 'PP-OCRv6_tiny_det.tar' : 'PP-OCRv6_small_det.tar')
    },
    rec: {
      name: isTiny ? 'PP-OCRv6_tiny_rec' : 'PP-OCRv6_small_rec',
      url: models + '/' + (isTiny ? 'PP-OCRv6_tiny_rec.tar' : 'PP-OCRv6_small_rec.tar')
    },
    wasmPaths: chrome.runtime.getURL('libs/paddleocr/')
  };
}

// ---------- 云端 OCR（文字+坐标，供覆盖模式使用） ----------

async function cloudWithBoxes(imageData, cloudCfg) {
  const base = (cloudCfg.base || '').replace(/\/+$/, '');
  const model = cloudCfg.model || '';
  if (!cloudCfg.key) throw new Error('请先在插件弹窗里填写云 OCR API Key');
  if (!base || !model) throw new Error('云 OCR 配置不完整');

  // 图片尺寸
  const img = new Image();
  img.src = imageData;
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
  });
  const W = img.naturalWidth || 0;
  const H = img.naturalHeight || 0;

  // 发送前把图缩到最长边 1000：低于各家接口的自动缩放阈值，
  // 保证模型返回的 0-1000 归一化坐标就是针对我们发送的这张图（等比例，映射不变）
  const MAX_SIDE = 1000;
  let sW = W, sH = H;
  if (Math.max(W, H) > MAX_SIDE) {
    const k = MAX_SIDE / Math.max(W, H);
    sW = Math.max(1, Math.round(W * k));
    sH = Math.max(1, Math.round(H * k));
  }
  const resizeCanvas = document.createElement('canvas');
  resizeCanvas.width = sW;
  resizeCanvas.height = sH;
  resizeCanvas.getContext('2d').drawImage(img, 0, 0, sW, sH);
  const sendData = resizeCanvas.toDataURL('image/png');

  const prompt = '检测图片中的所有文字，返回一个 JSON 数组（只输出 JSON 本体，不要任何解释、不要 markdown 代码块）。每个元素格式为 {"text":"文字内容","box":[x1,y1,x2,y2]}，其中 x1,y1,x2,y2 是归一化到 0-1000 的整数坐标。按从上到下、从左到右的顺序排列。如果图片中没有文字，输出 []。';

  const resp = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + cloudCfg.key
    },
    body: JSON.stringify({
      model,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: sendData } },
          { type: 'text', text: prompt }
        ]
      }],
      stream: false
    }),
    signal: AbortSignal.timeout(120000)
  });
  if (!resp.ok) {
    let detail = '';
    try {
      const j = await resp.json();
      detail = (j && j.error && j.error.message) || '';
    } catch (e) { /* ignore */ }
    throw new Error('云 OCR 接口错误 ' + resp.status + (detail ? '：' + detail : ''));
  }
  const data = await resp.json();
  const raw = ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '').trim();

  let arr = null;
  try {
    const m = /\[[\s\S]*\]/.exec(raw);
    if (m) arr = JSON.parse(m[0]);
  } catch (e) { arr = null; }

  if (!Array.isArray(arr) || !arr.length || !W || !H) {
    return { ok: true, text: raw, items: [], width: W, height: H };
  }

  const items = [];
  const lines = [];
  for (const r of arr) {
    const t = String((r && r.text) || '').trim();
    const box = r && r.box;
    if (!t || !Array.isArray(box) || box.length < 4) continue;
    const x1 = Math.max(0, Math.min(1000, Number(box[0]) || 0));
    const y1 = Math.max(0, Math.min(1000, Number(box[1]) || 0));
    const x2 = Math.max(0, Math.min(1000, Number(box[2]) || 0));
    const y2 = Math.max(0, Math.min(1000, Number(box[3]) || 0));
    if (x2 <= x1 || y2 <= y1) continue;
    const X1 = x1 / 1000 * W, Y1 = y1 / 1000 * H, X2 = x2 / 1000 * W, Y2 = y2 / 1000 * H;
    items.push({ text: t, score: 0, poly: [[X1, Y1], [X2, Y1], [X2, Y2], [X1, Y2]] });
    lines.push(t);
  }
  if (!items.length) return { ok: true, text: raw, items: [], width: W, height: H };
  return { ok: true, text: lines.join('\n'), items, width: W, height: H };
}

// ---------- 消息入口 ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  // 本地引擎（沙箱桥接）
  if (msg.target === 'offscreen-ocr') {
    (async () => {
      const watchdog = makeWatchdog(150000);
      try {
        const kind = msg.kind === 'v6_tiny' ? 'v6_tiny' : 'v6_small';
        const relay = makeRelay(msg.jobId);
        relay({ status: 'loading model' });

        const models = chrome.runtime.getURL('libs/paddleocr/models');
        const assets = {
          det: {
            name: kind === 'v6_tiny' ? 'PP-OCRv6_tiny_det' : 'PP-OCRv6_small_det',
            url: models + '/' + (kind === 'v6_tiny' ? 'PP-OCRv6_tiny_det.tar' : 'PP-OCRv6_small_det.tar')
          },
          rec: {
            name: kind === 'v6_tiny' ? 'PP-OCRv6_tiny_rec' : 'PP-OCRv6_small_rec',
            url: models + '/' + (kind === 'v6_tiny' ? 'PP-OCRv6_tiny_rec.tar' : 'PP-OCRv6_small_rec.tar')
          },
          wasmPaths: chrome.runtime.getURL('libs/paddleocr/')
        };

        relay({ status: 'recognizing text' });
        const res = await Promise.race([
          callSandbox({ kind, image: msg.image, assets }, 150000),
          watchdog
        ]);
        sendResponse(res);
      } catch (e) {
        if (e && e.message === 'OCR_TIMEOUT') {
          try { chrome.offscreen.closeDocument(); } catch (err) { /* ignore */ }
          sendResponse({ ok: false, error: '识别引擎超时，已自动重置，请重试一次' });
        } else {
          sendResponse({ ok: false, error: 'OCR 失败：' + String((e && e.message) || e) });
        }
      }
    })();
    return true;
  }

  // 云端引擎（覆盖模式：云端文字 + 本地精确定位）
  if (msg.target === 'offscreen-cloud-ocr') {
    (async () => {
      const watchdog = makeWatchdog(170000);
      try {
        const relay = makeRelay(msg.jobId);
        relay({ status: 'recognizing text' });
        const cloudResult = await Promise.race([cloudWithBoxes(msg.image, msg.cloud || {}), watchdog]);
        if (!cloudResult.ok) {
          sendResponse(cloudResult);
          return;
        }

        // 用本地引擎重新精确定位：把云端文字匹配到本地框上
        if (cloudResult.items && cloudResult.items.length) {
          try {
            relay({ status: 'loading model' });
            const localRes = await Promise.race([
              callSandbox({ kind: 'v6_small', image: msg.image, assets: localAssets('v6_small') }, 170000),
              watchdog
            ]);
            if (localRes && localRes.ok && localRes.items && localRes.items.length) {
              const W = cloudResult.width, H = cloudResult.height;
              const LW = localRes.width, LH = localRes.height;
              const sx = LW && W ? W / LW : 1;
              const sy = LH && H ? H / LH : 1;
              const localCenters = localRes.items.map(it => {
                const b = bboxOfPoly(it.poly);
                if (!b) return null;
                return { cx: (b.x + b.w / 2) * sx, cy: (b.y + b.h / 2) * sy, poly: it.poly.map(p => [p[0] * sx, p[1] * sy]) };
              });
              const used = new Set();
              const assigned = new Set();
              const merged = cloudResult.items.map((cit, idx) => {
                const cb = bboxOfPoly(cit.poly);
                if (!cb) return cit;
                const cx = cb.x + cb.w / 2, cy = cb.y + cb.h / 2;
                const threshold = Math.max(60, Math.max(cb.w, cb.h) * 0.5);
                let best = -1, bestD = Infinity;
                for (let j = 0; j < localCenters.length; j++) {
                  if (used.has(j) || !localCenters[j]) continue;
                  const d = Math.hypot(cx - localCenters[j].cx, cy - localCenters[j].cy);
                  if (d < bestD) { bestD = d; best = j; }
                }
                if (best >= 0 && bestD < threshold) {
                  used.add(best);
                  assigned.add(idx);
                  return Object.assign({}, cit, { poly: localCenters[best].poly });
                }
                return cit;
              });
              // 兜底：未配对的云端行与本地行数量一致时，按阅读顺序直接配对
              const cloudLeft = merged.map((m, i) => ({ m, i })).filter(x => !assigned.has(x.i));
              const localLeft = localCenters.map((c, j) => ({ c, j })).filter(x => !used.has(x.j) && x.c);
              if (cloudLeft.length && cloudLeft.length === localLeft.length) {
                cloudLeft.forEach((x, k) => {
                  merged[x.i] = Object.assign({}, merged[x.i], { poly: localLeft[k].c.poly });
                });
              }
              cloudResult.items = merged;
            }
          } catch (e) { /* 本地定位失败则保留云端框 */ }
        }
        sendResponse(cloudResult);
      } catch (e) {
        if (e && e.message === 'OCR_TIMEOUT') {
          try { chrome.offscreen.closeDocument(); } catch (err) { /* ignore */ }
          sendResponse({ ok: false, error: '云端识别超时，请重试' });
        } else {
          sendResponse({ ok: false, error: '云 OCR 失败：' + String((e && e.message) || e) });
        }
      }
    })();
    return true;
  }
});

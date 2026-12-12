// DeepSeek 网页翻译 — 内容脚本
// 负责：整页翻译、划词翻译、图片 OCR 翻译（译图按钮 + 右键菜单）

(() => {
  if (window.__dsTrans) return;
  window.__dsTrans = true;

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'TT', 'SVG', 'MATH',
    'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT', 'EMBED', 'HEAD', 'TITLE',
    'TEMPLATE'
  ]);

  let busy = false;
  let translated = false;
  const titleTranslatedEls = [];
  const ariaTranslatedEls = [];

  // ---------- 工具 ----------

  function isVisibleParent(parent) {
    if (!parent || !parent.isConnected) return false;
    const el = parent.nodeType === 1 ? parent : parent.parentElement;
    if (!el) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  function collectTextNodes() {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const v = node.nodeValue;
        if (!v || !v.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p || SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (p.closest('.ds-tr-ui')) return NodeFilter.FILTER_REJECT;
        if (p.closest('template')) return NodeFilter.FILTER_REJECT;
        if (p.closest('[contenteditable="true"], [contenteditable="plaintext-only"]')) return NodeFilter.FILTER_REJECT;
        const t = v.trim();
        if (t.length < 2 || t.length > 1800) return NodeFilter.FILTER_REJECT;
        // 必须包含"可翻译"的字母类文字，跳过纯数字/纯符号
        if (!/[a-zA-Z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u3040-\u30ff\uac00-\ud7af\u0e00-\u0e7f\u0600-\u06ff]/.test(t)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let n;
    while ((n = walker.nextNode())) out.push(n);
    return out;
  }

  // ---------- 提示 UI ----------

  let progressEl = null;
  function showProgress() {
    if (progressEl) return;
    progressEl = document.createElement('div');
    progressEl.className = 'ds-tr-progress';
    progressEl.textContent = '翻译中 0%';
    document.body.appendChild(progressEl);
  }
  function setProgress(p) {
    if (progressEl) progressEl.textContent = '翻译中 ' + p + '%';
  }
  function hideProgress() {
    if (progressEl) { progressEl.remove(); progressEl = null; }
  }

  let toastTimer = null;
  function toast(text) {
    let el = document.querySelector('.ds-tr-toast');
    if (!el) {
      el = document.createElement('div');
      el.className = 'ds-tr-toast';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // ---------- 整页翻译 ----------

  async function translateNodes(nodes, targetLang, onProgress) {
    const CHUNK = 25;
    let applied = 0, failed = 0, firstErr = '';
    for (let i = 0; i < nodes.length; i += CHUNK) {
      const batch = nodes.slice(i, i + CHUNK);
      const texts = batch.map(n => n.nodeValue.trim());
      const resp = await chrome.runtime.sendMessage({ type: 'translate-texts', texts, targetLang });
      if (!resp || !resp.ok) {
        firstErr = (resp && resp.error) || '翻译请求失败';
        break;
      }
      if (resp.error) firstErr = resp.error;
      batch.forEach((n, k) => {
        const tr = (resp.translations[k] || '').trim();
        if (!tr || tr === n.nodeValue.trim()) { if (!tr) failed++; return; }
        if (n.__dsOrig == null) n.__dsOrig = n.nodeValue;
        n.nodeValue = tr;
        if (n.parentElement) n.parentElement.classList.add('ds-tr-done');
        applied++;
      });
      if (onProgress) onProgress(Math.min(i + CHUNK, nodes.length) / nodes.length);
    }
    return { applied, failed, firstErr };
  }

  // ---------- 悬停提示（title / aria-label 属性）翻译 ----------

  function collectAttrElements(attr) {
    const list = [];
    const els = document.querySelectorAll('[' + attr + ']');
    for (const el of els) {
      if (el.closest && el.closest('.ds-tr-ui')) continue;
      if (el.closest && el.closest('template, [aria-hidden="true"]')) continue;
      if (attr === 'title' && el.__dsTitleOrig != null) continue;
      if (attr === 'aria-label' && el.__dsAriaOrig != null) continue;
      const t = (el.getAttribute(attr) || '').trim();
      if (t.length < 2 || t.length > 500) continue;
      if (!/[a-zA-Z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u3040-\u30ff\uac00-\ud7af\u0e00-\u0e7f\u0600-\u06ff]/.test(t)) continue;
      list.push(el);
    }
    return list;
  }

  async function translateTitles(targetLang, isZh) {
    let applied = 0;
    for (const attr of ['title', 'aria-label']) {
      let els = collectAttrElements(attr);
      if (isZh) {
        els = els.filter(el => {
          const t = (el.getAttribute(attr) || '').trim();
          const m = t.match(/[\u4e00-\u9fff]/g);
          return !m || m.length / t.length < 0.5;
        });
      }
      if (!els.length) continue;
      const texts = els.map(el => (el.getAttribute(attr) || '').trim());
      const resp = await chrome.runtime.sendMessage({ type: 'translate-texts', texts, targetLang });
      if (!resp || !resp.ok) continue;
      els.forEach((el, i) => {
        const tr = (resp.translations[i] || '').trim();
        const orig = (el.getAttribute(attr) || '').trim();
        if (!tr || tr === orig) return;
        if (attr === 'title') {
          el.__dsTitleOrig = orig;
          titleTranslatedEls.push(el);
        } else {
          el.__dsAriaOrig = orig;
          ariaTranslatedEls.push(el);
        }
        el.setAttribute(attr, tr);
        applied++;
      });
    }
    return applied;
  }

  async function translatePage(silent) {
    if (busy) return { ok: false, error: silent ? '' : '正在翻译中，请稍候' };
    if (translated) { restorePage(); return { ok: true }; }

    const s = await chrome.storage.local.get({ targetLang: '简体中文' });
    const targetLang = s.targetLang || '简体中文';
    const isZh = String(targetLang).includes('中');

    let nodes = collectTextNodes();
    if (isZh) {
      nodes = nodes.filter(n => {
        const t = n.nodeValue.trim();
        const m = t.match(/[\u4e00-\u9fff]/g);
        return !m || m.length / t.length < 0.5;
      });
    }

    if (!nodes.length) {
      if (!silent) toast('没有找到可翻译的文字');
      return { ok: true };
    }

    busy = true;
    showProgress();
    let applied = 0, failed = 0, firstErr = '', titleApplied = 0;
    try {
      const r = await translateNodes(nodes, targetLang, p => setProgress(Math.round(p * 100)));
      applied = r.applied;
      failed = r.failed;
      firstErr = r.firstErr;
      titleApplied = await translateTitles(targetLang, isZh);
    } finally {
      busy = false;
      hideProgress();
    }

    translated = applied > 0 || titleApplied > 0;
    if (firstErr) toast((applied ? '部分翻译完成：' : '翻译失败：') + firstErr);
    else if (!silent) {
      toast('已翻译 ' + applied + ' 处文字' + (titleApplied ? '、' + titleApplied + ' 个悬停提示' : '') + (failed ? '，' + failed + ' 处跳过' : ''));
    }
    return { ok: true };
  }

  function restorePage() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (n.__dsOrig != null) {
        n.nodeValue = n.__dsOrig;
        delete n.__dsOrig;
        if (n.parentElement) n.parentElement.classList.remove('ds-tr-done');
      }
    }
    for (const el of titleTranslatedEls) {
      if (el && el.isConnected && el.__dsTitleOrig != null) {
        el.setAttribute('title', el.__dsTitleOrig);
        delete el.__dsTitleOrig;
      }
    }
    titleTranslatedEls.length = 0;
    for (const el of ariaTranslatedEls) {
      if (el && el.isConnected && el.__dsAriaOrig != null) {
        el.setAttribute('aria-label', el.__dsAriaOrig);
        delete el.__dsAriaOrig;
      }
    }
    ariaTranslatedEls.length = 0;
    translated = false;
    removeActiveOverlay();
    toast('已还原原文');
  }

  // ---------- 气泡（划词 / OCR 结果） ----------

  let selBtn = null;
  let bubble = null;

  function hideSel() { if (selBtn) { selBtn.remove(); selBtn = null; } }
  function hideBubble() { if (bubble) { bubble.remove(); bubble = null; } }

  function showSelBtn(rect, text) {
    hideSel();
    selBtn = document.createElement('div');
    selBtn.className = 'ds-tr-btn';
    selBtn.textContent = '译';
    selBtn.title = '用 DeepSeek 翻译选中文字';
    selBtn.addEventListener('mousedown', e => { e.stopPropagation(); e.preventDefault(); });
    selBtn.addEventListener('click', () => selectTranslate(text, rect));
    document.body.appendChild(selBtn);
    const b = selBtn.getBoundingClientRect();
    let x = rect.left + rect.width / 2 - b.width / 2;
    let y = rect.bottom + 8;
    x = Math.max(8, Math.min(x, window.innerWidth - b.width - 8));
    if (y + b.height > window.innerHeight - 8) y = rect.top - b.height - 8;
    if (y < 8) y = 8;
    selBtn.style.left = x + 'px';
    selBtn.style.top = y + 'px';
  }

  async function selectTranslate(text, rect) {
    hideSel();
    showSimpleBubble('翻译中…', rect);
    const s = await chrome.storage.local.get({ targetLang: '简体中文' });
    const targetLang = s.targetLang || '简体中文';
    const resp = await chrome.runtime.sendMessage({ type: 'translate-one', text, targetLang });
    if (!resp || !resp.ok) {
      showSimpleBubble((resp && resp.error) || '翻译失败', rect);
      return;
    }
    showSimpleBubble(resp.translation || '（无内容）', rect);
  }

  function positionBubble(rect) {
    const bw = bubble.getBoundingClientRect();
    let x, y;
    if (rect && rect.width > 0) {
      x = rect.left + rect.width / 2 - bw.width / 2;
      y = rect.bottom + 8;
      if (y + bw.height > window.innerHeight - 8) y = Math.max(8, rect.top - bw.height - 8);
    } else {
      x = (window.innerWidth - bw.width) / 2;
      y = 100;
    }
    x = Math.max(8, Math.min(x, window.innerWidth - bw.width - 8));
    if (y < 8) y = 8;
    bubble.style.left = x + 'px';
    bubble.style.top = y + 'px';
  }

  function makeBubble(rect, copyText) {
    hideBubble();
    bubble = document.createElement('div');
    bubble.className = 'ds-tr-bubble';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'ds-tr-copy';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('mousedown', e => e.stopPropagation());
    copyBtn.addEventListener('click', () => {
      try {
        navigator.clipboard.writeText(copyText).then(() => toast('已复制'));
      } catch (e) { toast('复制失败'); }
    });

    const closeBtn = document.createElement('button');
    closeBtn.className = 'ds-tr-close';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('mousedown', e => e.stopPropagation());
    closeBtn.addEventListener('click', hideBubble);

    const body = document.createElement('div');
    body.className = 'ds-tr-body';

    bubble.appendChild(body);
    bubble.appendChild(copyBtn);
    bubble.appendChild(closeBtn);
    document.body.appendChild(bubble);
    positionBubble(rect);
    return body;
  }

  function showSimpleBubble(text, rect) {
    const body = makeBubble(rect, text);
    const div = document.createElement('div');
    div.className = 'ds-tr-text';
    div.textContent = text;
    body.appendChild(div);
  }

  function showOcrBubble(ocrText, translation, rect) {
    const body = makeBubble(rect, '识别文字：\n' + ocrText + '\n\n译文：\n' + translation);
    const label1 = document.createElement('div');
    label1.className = 'ds-tr-label';
    label1.textContent = '识别文字';
    const text1 = document.createElement('div');
    text1.className = 'ds-tr-text';
    text1.textContent = ocrText;
    const label2 = document.createElement('div');
    label2.className = 'ds-tr-label';
    label2.textContent = '译文';
    const text2 = document.createElement('div');
    text2.className = 'ds-tr-text';
    text2.textContent = translation;
    body.appendChild(label1);
    body.appendChild(text1);
    body.appendChild(label2);
    body.appendChild(text2);
  }

  function showOcrBubbleWithNote(note, ocrText, translation, rect) {
    const body = makeBubble(rect, '覆盖模式未生效：' + note + '\n\n识别文字：\n' + ocrText + '\n\n译文：\n' + translation);
    const warn = document.createElement('div');
    warn.className = 'ds-tr-warn';
    warn.textContent = '⚠️ 覆盖模式未生效：' + note;
    const label1 = document.createElement('div');
    label1.className = 'ds-tr-label';
    label1.textContent = '识别文字';
    const text1 = document.createElement('div');
    text1.className = 'ds-tr-text';
    text1.textContent = ocrText;
    const label2 = document.createElement('div');
    label2.className = 'ds-tr-label';
    label2.textContent = '译文';
    const text2 = document.createElement('div');
    text2.className = 'ds-tr-text';
    text2.textContent = translation;
    body.appendChild(warn);
    body.appendChild(label1);
    body.appendChild(text1);
    body.appendChild(label2);
    body.appendChild(text2);
  }

  // ---------- 图片 OCR 翻译 ----------

  let ocrInProgress = false;

  function ocrStatusText(m) {
    const pct = typeof m.progress === 'number' ? Math.round(m.progress * 100) + '%' : '';
    switch (m.status) {
      case 'loading model': return '🔍 加载识别模型…';
      case 'loading tesseract core': return '🔍 加载识别引擎核心…';
      case 'initializing tesseract': return '🔍 初始化识别引擎…';
      case 'loading language traineddata': return '🔍 加载语言模型 ' + (pct || '');
      case 'initializing api': return '🔍 准备识别…';
      case 'recognizing text': return '🔍 识别文字中 ' + (pct || '');
      default: return '🔍 识别中…';
    }
  }

  function updateBubbleText(text) {
    if (!bubble || !ocrInProgress) return;
    let el = bubble.querySelector('.ds-tr-text');
    if (!el) {
      const body = bubble.querySelector('.ds-tr-body');
      if (!body) return;
      el = document.createElement('div');
      el.className = 'ds-tr-text';
      body.appendChild(el);
    }
    el.textContent = text;
  }

  async function runOcrForImage(src, rect, imgElParam) {
    hideSel();
    ocrInProgress = true;
    const eng = await chrome.storage.local.get({ ocrEngine: 'local' });
    if (eng.ocrEngine === 'cloud') {
      showSimpleBubble('🔍 正在调用云端视觉模型识别图片文字…', rect);
    } else {
      showSimpleBubble('🔍 正在识别图片文字…\n首次加载本地模型约 5~15 秒，之后更快', rect);
    }

    let respPromise = chrome.runtime.sendMessage({ type: 'ocr-image', src });
    let resp = await Promise.race([
      respPromise,
      new Promise(resolve => setTimeout(() => resolve({ ok: false, error: '识别超时（超过 3 分钟）' }), 180000))
    ]);
    if (resp && resp.needData) {
      try {
        const blob = await (await fetch(src)).blob();
        const dataUrl = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(fr.result);
          fr.onerror = reject;
          fr.readAsDataURL(blob);
        });
        respPromise = chrome.runtime.sendMessage({ type: 'ocr-image-data', data: dataUrl });
        resp = await Promise.race([
          respPromise,
          new Promise(resolve => setTimeout(() => resolve({ ok: false, error: '识别超时（超过 3 分钟）' }), 180000))
        ]);
      } catch (e) {
        resp = { ok: false, error: '无法读取该图片（blob 图片读取失败）' };
      }
    }
    ocrInProgress = false;

    if (!resp || !resp.ok) {
      showSimpleBubble('❌ ' + ((resp && resp.error) || 'OCR 失败'), rect);
      return;
    }
    const text = (resp.text || '').trim();
    if (!text) {
      showSimpleBubble('未识别到文字（可能是纯图形/艺术字，OCR 效果有限）', rect);
      return;
    }

    const s2 = await chrome.storage.local.get({ targetLang: '简体中文', ocrOverlay: true, ocrFontScale: '0.55' });
    const targetLang = s2.targetLang || '简体中文';
    const fontRatio = Number(s2.ocrFontScale) || 0.55;

    // 覆盖模式：把译文直接画到图片对应位置（失败原因会写进气泡）
    let overlayReason = '';
    let overlayTried = false;
    if (s2.ocrOverlay === false) {
      overlayReason = '覆盖开关已关闭（弹窗里可重新打开）';
    } else if (!resp.items || !resp.items.length) {
      overlayReason = '当前引擎未返回文字坐标（云端解析坐标失败时也会这样；可切回本地引擎获得更精准的覆盖）';
    } else if (!resp.width || !resp.height) {
      overlayReason = '识别结果没有图片尺寸';
    } else {
      overlayTried = true;
      const imgEl = imgElParam ||
        ((lastImageInfo && lastImageInfo.el && lastImageInfo.el.isConnected) ? lastImageInfo.el : findImgBySrc(src));
      if (!imgEl) {
        overlayReason = '找不到对应的图片元素';
      } else {
        try {
          const ok = await renderOverlay(imgEl, resp, targetLang, fontRatio);
          if (ok) {
            hideBubble();
            return;
          }
          overlayReason = '渲染返回失败';
        } catch (err) {
          overlayReason = String((err && err.message) || err);
        }
      }
    }

    // 气泡模式（覆盖不可用时，气泡第一行说明原因）
    const reasonLine = overlayReason ? ('⚠️ 覆盖模式未生效：' + overlayReason + '\n\n') : '';
    showSimpleBubble(reasonLine + '识别到文字，正在翻译…\n\n' + text.slice(0, 300) + (text.length > 300 ? '…' : ''), rect);
    const tr = await chrome.runtime.sendMessage({ type: 'translate-one', text, targetLang });
    if (tr && tr.ok) {
      if (overlayReason) {
        showOcrBubbleWithNote(overlayReason, text, tr.translation || '（无内容）', rect);
      } else {
        showOcrBubble(text, tr.translation || '（无内容）', rect);
      }
    } else {
      showSimpleBubble('识别结果：\n' + text + '\n\n翻译失败：' + ((tr && tr.error) || '未知错误'), rect);
    }
  }

  function findImgBySrc(src) {
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      if ((img.currentSrc || img.src) === src && img.getBoundingClientRect().width > 10) return img;
    }
    return null;
  }

  // ---------- 译文覆盖到图片上 ----------

  let activeOverlay = null;

  function removeActiveOverlay() {
    if (activeOverlay) {
      activeOverlay.remove();
      activeOverlay = null;
    }
  }

  function bboxOf(poly, W, H) {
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
    minX = Math.max(0, minX - 2);
    minY = Math.max(0, minY - 2);
    maxX = Math.min(W, maxX + 2);
    maxY = Math.min(H, maxY + 2);
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }

  function avgColor(ctx, box, W, H) {
    // 取样"框外一圈"的环形背景（避开文字本身，取色更接近真实背景）
    const m = 6;
    const x0 = Math.max(0, Math.floor(box.x - m));
    const y0 = Math.max(0, Math.floor(box.y - m));
    const x1 = Math.min(W, Math.ceil(box.x + box.w + m));
    const y1 = Math.min(H, Math.ceil(box.y + box.h + m));
    const ow = x1 - x0;
    if (ow <= 0 || y1 - y0 <= 0) return 'rgb(255,255,255)';
    const data = ctx.getImageData(x0, y0, ow, y1 - y0).data;
    const innerX0 = Math.max(x0, Math.floor(box.x + 2));
    const innerY0 = Math.max(y0, Math.floor(box.y + 2));
    const innerX1 = Math.min(x1, Math.ceil(box.x + box.w - 2));
    const innerY1 = Math.min(y1, Math.ceil(box.y + box.h - 2));
    let r = 0, g = 0, b = 0, n = 0;
    const step = Math.max(4, Math.floor(data.length / 4 / 4000)) * 4;
    for (let i = 0; i < data.length; i += step) {
      const px = (i / 4) % ow;
      const py = Math.floor((i / 4) / ow);
      const gx = x0 + px, gy = y0 + py;
      if (gx >= innerX0 && gx < innerX1 && gy >= innerY0 && gy < innerY1) continue;
      r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
    }
    if (!n) return 'rgb(255,255,255)';
    return 'rgb(' + Math.round(r / n) + ',' + Math.round(g / n) + ',' + Math.round(b / n) + ')';
  }

  function textColorFor(bg) {
    const m = /rgb\((\d+),(\d+),(\d+)\)/.exec(bg);
    if (!m) return '#111';
    const lum = (0.299 * (+m[1]) + 0.587 * (+m[2]) + 0.114 * (+m[3])) / 255;
    return lum > 0.55 ? '#111' : '#fff';
  }

  function wrapText(ctx, text, maxW) {
    const chars = Array.from(text);
    const lines = [];
    let cur = '';
    for (const ch of chars) {
      if (cur && ctx.measureText(cur + ch).width > maxW) {
        lines.push(cur);
        cur = ch;
      } else {
        cur += ch;
      }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  function layoutText(ctx, text, maxW, maxH, fontRatio) {
    let fontSize = Math.max(9, maxH * fontRatio);
    let lines = [];
    for (let tries = 0; tries < 7; tries++) {
      ctx.font = 'bold ' + fontSize + 'px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
      lines = wrapText(ctx, text, maxW);
      const lineH = fontSize * 1.3;
      if (lines.length * lineH <= maxH || tries === 6) break;
      fontSize *= 0.85;
    }
    const lineH = fontSize * 1.3;
    const maxLines = Math.max(1, Math.floor(maxH / lineH));
    if (lines.length > maxLines) lines = lines.slice(0, maxLines);
    return { fontSize, lines };
  }

  async function renderOverlay(imgEl, resp, targetLang, fontRatio) {
    if (!imgEl || !imgEl.isConnected) return false;
    const rect = imgEl.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return false;

    const items = (resp.items || []).filter(it => it && it.text && String(it.text).trim());
    if (!items.length) return false;

    const texts = items.map(it => String(it.text).trim());
    const tr = await chrome.runtime.sendMessage({ type: 'translate-texts', texts, targetLang });
    if (!tr || !tr.ok) {
      showSimpleBubble('翻译失败：' + ((tr && tr.error) || '未知错误'), rect);
      return true;
    }

    const scaleX = rect.width / resp.width;
    const scaleY = rect.height / resp.height;

    // 采样原图颜色（用 dataURL 不受跨域污染影响）
    let colorCtx = null;
    if (resp.imageData) {
      try {
        const img = new Image();
        img.src = resp.imageData;
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
        });
        const cvs = document.createElement('canvas');
        cvs.width = resp.width;
        cvs.height = resp.height;
        colorCtx = cvs.getContext('2d', { willReadFrequently: true });
        colorCtx.drawImage(img, 0, 0, resp.width, resp.height);
      } catch (e) { colorCtx = null; }
    }

    const measure = document.createElement('canvas').getContext('2d');
    removeActiveOverlay();

    const overlay = document.createElement('div');
    overlay.className = 'ds-tr-overlay';
    overlay.style.left = rect.left + 'px';
    overlay.style.top = rect.top + 'px';
    overlay.style.width = rect.width + 'px';
    overlay.style.height = rect.height + 'px';

    const bar = document.createElement('div');
    bar.className = 'ds-tr-ovl-bar';
    const btnCopy = document.createElement('button');
    btnCopy.textContent = '复制译文';
    const btnRestore = document.createElement('button');
    btnRestore.textContent = '还原';
    const btnClose = document.createElement('button');
    btnClose.textContent = '×';
    bar.appendChild(btnCopy);
    bar.appendChild(btnRestore);
    bar.appendChild(btnClose);
    overlay.appendChild(bar);

    // 两层结构：底色在下、译文在上，相邻框重叠也不会互相盖住文字
    const bgLayer = document.createElement('div');
    bgLayer.className = 'ds-tr-ovl-bg';
    const textLayer = document.createElement('div');
    textLayer.className = 'ds-tr-ovl-text';
    overlay.appendChild(bgLayer);
    overlay.appendChild(textLayer);

    const translatedAll = [];
    // 云端框已用本地引擎精确定位，只需小幅外扩；本地框本身很紧
    const EXPAND = resp.engine === 'cloud' ? 0.03 : 0.02;

    items.forEach((it, i) => {
      const translated = (tr.translations[i] || '').trim();
      if (translated) translatedAll.push(translated);
      if (!translated) return;
      const base = bboxOf(it.poly, resp.width, resp.height);
      if (!base || base.w < 4 || base.h < 4) return;
      const ex = Math.max(3, base.w * EXPAND);
      const ey = Math.max(3, base.h * EXPAND);
      const bx = Math.max(0, base.x - ex);
      const by = Math.max(0, base.y - ey);
      const bw = Math.min(resp.width, base.x + base.w + ex) - bx;
      const bh = Math.min(resp.height, base.y + base.h + ey) - by;
      if (bw < 4 || bh < 4) return;

      let bg = 'rgb(255,255,255)';
      if (colorCtx) {
        try { bg = avgColor(colorCtx, base, resp.width, resp.height); } catch (e) { /* 采样失败用白底 */ }
      }

      // 底色块（下层）
      const patch = document.createElement('div');
      patch.className = 'ds-tr-ovl-patch';
      patch.style.left = (bx * scaleX) + 'px';
      patch.style.top = (by * scaleY) + 'px';
      patch.style.width = (bw * scaleX) + 'px';
      patch.style.height = (bh * scaleY) + 'px';
      patch.style.background = bg;
      bgLayer.appendChild(patch);

      // 译文（上层）
      const laid = layoutText(measure, translated, bw * 0.92, bh * 0.88, fontRatio);
      const div = document.createElement('div');
      div.className = 'ds-tr-ovl-line';
      div.style.left = (bx * scaleX) + 'px';
      div.style.top = (by * scaleY) + 'px';
      div.style.width = (bw * scaleX) + 'px';
      div.style.height = (bh * scaleY) + 'px';
      div.style.color = textColorFor(bg);
      div.style.fontSize = (laid.fontSize * scaleY) + 'px';
      div.title = '原文：' + it.text;
      div.textContent = laid.lines.join('\n');
      textLayer.appendChild(div);
    });

    btnClose.addEventListener('click', removeActiveOverlay);
    btnRestore.addEventListener('click', removeActiveOverlay);
    btnCopy.addEventListener('click', () => {
      try {
        navigator.clipboard.writeText(translatedAll.join('\n')).then(() => toast('已复制译文'));
      } catch (e) { toast('复制失败'); }
    });

    document.body.appendChild(overlay);
    activeOverlay = overlay;
    toast('译文已覆盖到图片上');
    return true;
  }

  // 悬停图片的「译图」按钮
  let imgBtn = null;
  let imgTimer = null;

  function hideImgBtn() {
    if (imgBtn) { imgBtn.remove(); imgBtn = null; }
  }

  function showImgBtn(img) {
    if (!img || !img.isConnected) return;
    const r = img.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return;
    hideImgBtn();
    imgBtn = document.createElement('div');
    imgBtn.className = 'ds-tr-imgbtn';
    imgBtn.textContent = '译图';
    imgBtn.addEventListener('mousedown', e => { e.stopPropagation(); e.preventDefault(); });
    imgBtn.addEventListener('click', () => {
      const rect = img.getBoundingClientRect();
      hideImgBtn();
      runOcrForImage(img.currentSrc || img.src, rect, img);
    });
    document.body.appendChild(imgBtn);
    imgBtn.style.left = Math.min(Math.max(r.left + 4, 4), window.innerWidth - 60) + 'px';
    imgBtn.style.top = Math.min(Math.max(r.top + 4, 4), window.innerHeight - 40) + 'px';
  }

  document.addEventListener('mouseover', e => {
    if (e.target.closest && e.target.closest('.ds-tr-ui')) return;
    const img = e.target.closest && e.target.closest('img');
    if (!img) return;
    clearTimeout(imgTimer);
    imgTimer = setTimeout(async () => {
      const s = await chrome.storage.local.get({ ocrHover: true });
      if (s.ocrHover === false) return;
      showImgBtn(img);
    }, 300);
  }, true);

  document.addEventListener('mouseout', e => {
    const img = e.target.closest && e.target.closest('img');
    if (!img) return;
    clearTimeout(imgTimer);
    setTimeout(hideImgBtn, 150);
  }, true);

  document.addEventListener('scroll', () => {
    hideImgBtn();
    removeActiveOverlay(); // 页面滚动后覆盖层会错位，直接移除
  }, true);

  window.addEventListener('resize', removeActiveOverlay);

  // 右键菜单：记录图片位置
  let lastImageInfo = null;
  document.addEventListener('contextmenu', e => {
    const img = e.target.closest && e.target.closest('img');
    if (img) {
      const r = img.getBoundingClientRect();
      lastImageInfo = {
        src: img.currentSrc || img.src,
        el: img,
        rect: { left: r.left, top: r.top, width: r.width, height: r.height, bottom: r.bottom }
      };
    }
  }, true);

  // ---------- 全局事件 ----------

  document.addEventListener('mouseup', e => {
    if (e.target.closest && e.target.closest('.ds-tr-ui')) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) { hideSel(); return; }
      const text = sel.toString().trim();
      if (!text || text.length < 2 || text.length > 5000) { hideSel(); return; }
      let range;
      try { range = sel.getRangeAt(0); } catch (err) { return; }
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return;
      showSelBtn(rect, text);
    }, 10);
  }, true);

  document.addEventListener('mousedown', e => {
    if (e.target.closest && e.target.closest('.ds-tr-ui')) return;
    hideSel();
    hideBubble();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { hideSel(); hideBubble(); hideImgBtn(); }
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    if (msg.target === 'offscreen-ocr') return; // 忽略发给 OCR 后台的广播
    if (msg.type === 'translate-page') {
      translatePage().then(sendResponse);
      return true;
    }
    if (msg.type === 'restore-page') {
      restorePage();
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === 'ocr-image') {
      const rect = (lastImageInfo && lastImageInfo.src === msg.src) ? lastImageInfo.rect : null;
      runOcrForImage(msg.src, rect);
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === 'ocr-progress') {
      updateBubbleText(ocrStatusText(msg));
      return;
    }
    if (msg.type === 'auto-translate-toggled') {
      toast(msg.value ? '已开启：新页面自动翻译' : '已关闭：新页面自动翻译');
      return;
    }
  });

  // 自动翻译新页面（开关在弹窗或快捷键 Alt+Shift+A）
  (async () => {
    try {
      const s = await chrome.storage.local.get({ autoTranslate: false });
      if (s.autoTranslate) {
        setTimeout(() => translatePage(true), 1500);
      }
    } catch (e) { /* ignore */ }
  })();

  // 动态内容跟进：页面翻译后，新出现（含展开/悬停/点击弹出）的文字自动翻译
  (() => {
    if (window.__dsWatch) return;
    window.__dsWatch = true;
    let dynTimer = null;
    let dynCount = 0;
    let sweepTimer = null;

    const dynamicPass = async () => {
      if (!translated || busy) return;
      if (dynCount > 800) return; // 每页动态翻译上限，防止失控
      const s = await chrome.storage.local.get({ targetLang: '简体中文' });
      const targetLang = s.targetLang || '简体中文';
      const isZh = String(targetLang).includes('中');
      const nodes = collectTextNodes().filter(n => n.__dsOrig == null);
      let list = nodes;
      if (isZh) {
        list = nodes.filter(n => {
          const t = n.nodeValue.trim();
          const m = t.match(/[\u4e00-\u9fff]/g);
          return !m || m.length / t.length < 0.5;
        });
      }
      if (list.length) {
        busy = true;
        dynCount += list.length;
        try {
          await translateNodes(list, targetLang);
        } catch (e) { /* ignore */ }
        busy = false;
      }
      // 悬停提示属性（title/aria-label）也可能新出现
      try {
        await translateTitles(targetLang, isZh);
      } catch (e) { /* ignore */ }
    };

    const schedule = () => {
      clearTimeout(dynTimer);
      dynTimer = setTimeout(dynamicPass, 600);
    };

    const observer = new MutationObserver((muts) => {
      if (!translated || busy) return;
      for (const m of muts) {
        if (m.type === 'childList' && m.addedNodes.length) { schedule(); return; }
        if (m.type === 'attributes') { schedule(); return; }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open', 'hidden', 'aria-hidden', 'class', 'style']
    });

    // 定期兜底扫描：捕获任何漏网的动态内容（如 React 门户、懒渲染弹层）
    sweepTimer = setInterval(dynamicPass, 2500);
  })();
})();

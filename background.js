// DeepSeek 网页翻译 — 后台 Service Worker
// 负责：翻译 API 调用与缓存、图片下载、OCR 调度（offscreen）、右键菜单

const API_URL = 'https://api.deepseek.com/chat/completions';
const MODEL = 'deepseek-chat';
const CACHE_PREFIX = 'trcache:';
const MAX_CACHE = 2000;

// ---------- 翻译缓存 ----------

function hash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

async function cacheGet(key) {
  const o = await chrome.storage.local.get(CACHE_PREFIX + key);
  const v = o[CACHE_PREFIX + key];
  return v && typeof v.v === 'string' ? v.v : null;
}

let setCount = 0;
async function cacheSet(key, value) {
  await chrome.storage.local.set({ [CACHE_PREFIX + key]: { t: Date.now(), v: value } });
  if (++setCount % 50 === 0) pruneCache();
}

async function pruneCache() {
  try {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter(k => k.startsWith(CACHE_PREFIX));
    if (keys.length <= MAX_CACHE) return;
    keys.sort((a, b) => (all[a].t || 0) - (all[b].t || 0));
    const remove = keys.slice(0, keys.length - MAX_CACHE + 200);
    await chrome.storage.local.remove(remove);
  } catch (e) { /* ignore */ }
}

// ---------- DeepSeek API ----------

async function callDeepSeek(apiKey, systemPrompt, userText) {
  const resp = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userText }
      ],
      temperature: 0.3,
      max_tokens: 8000,
      stream: false
    })
  });
  if (!resp.ok) {
    let detail = '';
    try {
      const j = await resp.json();
      detail = (j && j.error && j.error.message) || '';
    } catch (e) { /* ignore */ }
    throw new Error('DeepSeek API 错误 ' + resp.status + (detail ? '：' + detail : ''));
  }
  const data = await resp.json();
  const out = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (typeof out !== 'string') throw new Error('DeepSeek API 返回内容异常');
  return out.trim();
}

function sysPrompt(targetLang) {
  return '你是一名专业翻译引擎。把用户提供的文本翻译成' + targetLang + '。' +
    '只输出译文本身：不要解释、不要注音、不要括号说明、不要前后引号、不要重复原文。' +
    '保持原文的段落和换行结构。';
}

// ---------- OCR（offscreen 文档） ----------

let offscreenReady = false;

async function ensureOffscreen() {
  try {
    // 每次都真实检查（引擎超时重置后文档可能已关闭）
    const has = await chrome.offscreen.hasDocument();
    if (!has) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS', 'IFRAME_SCRIPTING'],
        justification: '在后台运行本地 OCR 识别引擎（PaddleOCR 沙箱 + 图片文字识别）'
      });
    }
    offscreenReady = true;
  } catch (e) {
    offscreenReady = false;
    console.warn('offscreen create failed', e);
  }
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function handleOcr(msg, sender) {
  const s = await chrome.storage.local.get({ ocrLangs: 'v6_small' });
  const kind = s.ocrLangs === 'v6_tiny' ? 'v6_tiny' : 'v6_small';

  let imageData;
  if (msg.type === 'ocr-image-data') {
    imageData = msg.data;
  } else {
    const src = String(msg.src || '');
    if (!src) return { ok: false, error: '无效的图片地址' };
    if (src.startsWith('blob:')) {
      return { ok: false, error: 'blob', needData: true };
    }
    let resp;
    try {
      resp = await fetch(src, { credentials: 'omit', signal: AbortSignal.timeout(45000) });
    } catch (e) {
      return { ok: false, error: '图片下载超时或失败（该图片可能无法直连下载，试试另存到本地再发）' };
    }
    if (!resp.ok) return { ok: false, error: '图片下载失败 HTTP ' + resp.status };
    const buf = await resp.arrayBuffer();
    const mime = resp.headers.get('content-type') || 'image/png';
    imageData = 'data:' + mime + ';base64,' + arrayBufferToBase64(buf);
  }

  // 云端 OCR 模式：调用视觉大模型，不走本地引擎
  const eng = await chrome.storage.local.get({ ocrEngine: 'local' });
  if (eng.ocrEngine === 'cloud') {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    // 覆盖模式需要文字坐标 → 走 offscreen 的云端坐标流程；否则直接文字识别
    const s2 = await chrome.storage.local.get({ ocrOverlay: true });
    if (s2.ocrOverlay !== false) {
      await ensureOffscreen();
      // 云配置由后台读取后随消息传入（offscreen 里不再依赖 chrome.storage）
      const s3 = await chrome.storage.local.get({
        cloudOcrKey: '', cloudProvider: 'siliconflow', cloudBaseUrl: '', cloudModel: ''
      });
      const presets = {
        siliconflow: { base: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-VL-7B-Instruct' },
        zhipu: { base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4v-flash' },
        custom: { base: '', model: '' }
      };
      const preset = presets[s3.cloudProvider] || presets.custom;
      const jobId = Math.random().toString(36).slice(2);
      if (tabId != null) ocrJobs.set(jobId, tabId);
      try {
        const res = await sendToOffscreen({
          target: 'offscreen-cloud-ocr',
          type: 'cloud',
          image: imageData,
          jobId,
          cloud: {
            key: s3.cloudOcrKey || '',
            base: s3.cloudBaseUrl || preset.base,
            model: s3.cloudModel || preset.model
          }
        });
        if (res && res.ok) {
          res.imageData = imageData;
          res.engine = 'cloud';
        }
        return res;
      } finally {
        setTimeout(() => ocrJobs.delete(jobId), 5000);
      }
    }
    return cloudOcr(imageData, msg.src || '', tabId);
  }

  await ensureOffscreen();
  const jobId = Math.random().toString(36).slice(2);
  const tabId = sender && sender.tab ? sender.tab.id : null;
  if (tabId != null) ocrJobs.set(jobId, tabId);
  try {
    const res = await sendToOffscreen({
      target: 'offscreen-ocr',
      type: 'ocr',
      image: imageData,
      kind,
      jobId
    });
    // 把图片数据一并返回给页面，用于"译文覆盖到图上"的取色
    if (res && res.ok) {
      res.imageData = imageData;
      res.engine = 'local';
    }
    return res;
  } finally {
    setTimeout(() => ocrJobs.delete(jobId), 5000);
  }
}

async function sendToOffscreen(payload) {
  // offscreen 文档刚创建时脚本可能还没加载完，重试等待（首轮引擎包较大，窗口放宽）
  for (let i = 0; i < 60; i++) {
    try {
      const res = await chrome.runtime.sendMessage(payload);
      if (res && typeof res === 'object' && res.ok !== undefined) return res;
    } catch (e) { /* 尚未就绪 */ }
    await new Promise(r => setTimeout(r, 500));
  }
  return { ok: false, error: 'OCR 引擎未能启动（30 秒内无响应）' };
}

// ---------- 云端 OCR（视觉大模型） ----------

async function cloudOcr(imageData, src, tabId) {
  const s = await chrome.storage.local.get({
    cloudOcrKey: '',
    cloudProvider: 'siliconflow',
    cloudBaseUrl: '',
    cloudModel: ''
  });
  if (!s.cloudOcrKey) return { ok: false, error: '请先在插件弹窗里填写云 OCR API Key' };

  const presets = {
    siliconflow: { base: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-VL-7B-Instruct' },
    zhipu: { base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4v-flash' },
    custom: { base: '', model: '' }
  };
  const preset = presets[s.cloudProvider] || presets.custom;
  const base = (s.cloudBaseUrl || preset.base).replace(/\/+$/, '');
  const model = s.cloudModel || preset.model;
  if (!base || !model) return { ok: false, error: '云 OCR 配置不完整（接口地址/模型名）' };

  // 缓存同一图片的识别结果
  const cacheKey = 'ocrcloud:' + hash(src || imageData.slice(0, 200));
  const cached = await cacheGet(cacheKey);
  if (cached != null) return { ok: true, text: cached };

  if (tabId != null) {
    chrome.tabs.sendMessage(tabId, {
      type: 'ocr-progress',
      status: 'recognizing text',
      progress: null
    }).catch(() => {});
  }

  const url = base + '/chat/completions';
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + s.cloudOcrKey
      },
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageData } },
            {
              type: 'text',
              text: '请识别图片中的所有文字，按原文顺序原样输出。只输出文字内容本身，不要任何解释、描述或格式标记。如果图片中没有文字，只回复：无文字。'
            }
          ]
        }],
        stream: false
      }),
      signal: AbortSignal.timeout(120000)
    });
  } catch (e) {
    return { ok: false, error: '云 OCR 请求失败（网络或地址问题）：' + String((e && e.message) || e) };
  }
  if (!resp.ok) {
    let detail = '';
    try {
      const j = await resp.json();
      detail = (j && j.error && j.error.message) || '';
    } catch (e) { /* ignore */ }
    return { ok: false, error: '云 OCR 接口错误 ' + resp.status + (detail ? '：' + detail : '') };
  }
  const data = await resp.json();
  const text = ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '').trim();
  if (!text) return { ok: false, error: '云 OCR 未返回内容' };
  if (text === '无文字') return { ok: true, text: '' };
  await cacheSet(cacheKey, text);
  return { ok: true, text };
}

// ---------- 右键菜单 ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'ds-ocr-image',
      title: '识别并翻译图片文字 (DeepSeek)',
      contexts: ['image']
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'ds-ocr-image' && tab && tab.id != null && info.srcUrl) {
    sendToTabWithInject(tab.id, { type: 'ocr-image', src: info.srcUrl });
  }
});

// 若页面里没有内容脚本（页面在插件更新前打开），自动注入后重试
async function sendToTabWithInject(tabId, message) {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch (e) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
      await chrome.tabs.sendMessage(tabId, message);
    } catch (e2) {
      // 无法注入（浏览器内部页/商店页等）：图标短暂显示红色叹号
      chrome.action.setBadgeText({ text: '!' });
      setTimeout(() => chrome.action.setBadgeText({ text: '' }), 3000);
    }
  }
}

// ---------- 快捷键：切换新页面自动翻译 ----------

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-auto-translate') return;
  const s = await chrome.storage.local.get({ autoTranslate: false });
  const next = !s.autoTranslate;
  await chrome.storage.local.set({ autoTranslate: next });
  try {
    chrome.action.setBadgeText({ text: next ? 'A' : '' });
  } catch (e) { /* ignore */ }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id != null) {
    chrome.tabs.sendMessage(tab.id, { type: 'auto-translate-toggled', value: next }).catch(() => {});
  }
});

// ---------- 消息入口 ----------

const ocrJobs = new Map(); // jobId -> tabId（OCR 进度回传用）

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.target === 'bg-ocr-progress') {
    const tabId = ocrJobs.get(msg.jobId);
    if (tabId != null) {
      chrome.tabs.sendMessage(tabId, {
        type: 'ocr-progress',
        status: msg.status,
        progress: msg.progress
      }).catch(() => {});
    }
    return;
  }
  if (!msg.type || msg.target === 'offscreen-ocr') return;
  handle(msg, sender)
    .then(sendResponse)
    .catch(err => sendResponse({ ok: false, error: String((err && err.message) || err) }));
  return true; // 异步响应
});

async function handle(msg, sender) {
  if (msg.type === 'translate-texts') {
    const texts = Array.isArray(msg.texts) ? msg.texts : [];
    const targetLang = String(msg.targetLang || '简体中文');
    const s = await chrome.storage.local.get({ apiKey: '' });
    if (!s.apiKey) return { ok: false, error: '请先在插件弹窗里填写 DeepSeek API Key' };

    const results = new Array(texts.length).fill('');
    let firstError = '';

    const pending = [];
    for (let i = 0; i < texts.length; i++) {
      const t = (texts[i] || '').trim();
      if (!t) continue;
      const key = hash(targetLang + '|' + t);
      const cached = await cacheGet(key);
      if (cached != null) { results[i] = cached; continue; }
      pending.push({ i, t, key });
    }

    let cursor = 0;
    const CONCURRENCY = 4;
    const workers = [];
    for (let w = 0; w < CONCURRENCY; w++) {
      workers.push((async () => {
        while (cursor < pending.length) {
          const item = pending[cursor++];
          try {
            const translated = await callDeepSeek(s.apiKey, sysPrompt(targetLang), item.t);
            results[item.i] = translated;
            await cacheSet(item.key, translated);
          } catch (e) {
            results[item.i] = '';
            if (!firstError) firstError = String((e && e.message) || e);
            console.warn('translate failed:', item.t.slice(0, 40), e);
          }
        }
      })());
    }
    await Promise.all(workers);
    return { ok: true, translations: results, error: firstError };
  }

  if (msg.type === 'translate-one') {
    const text = String(msg.text || '').trim();
    const targetLang = String(msg.targetLang || '简体中文');
    const s = await chrome.storage.local.get({ apiKey: '' });
    if (!s.apiKey) return { ok: false, error: '请先在插件弹窗里填写 DeepSeek API Key' };
    if (!text) return { ok: false, error: '没有可翻译的文字' };

    const key = hash(targetLang + '|' + text);
    const cached = await cacheGet(key);
    if (cached != null) return { ok: true, translation: cached };

    try {
      const translated = await callDeepSeek(s.apiKey, sysPrompt(targetLang), text);
      await cacheSet(key, translated);
      return { ok: true, translation: translated };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  if (msg.type === 'test-key') {
    const s = await chrome.storage.local.get({ apiKey: '' });
    if (!s.apiKey) return { ok: false, error: '还没有填写 API Key' };
    try {
      await callDeepSeek(s.apiKey, '你是一个测试助手。无论收到什么内容，都只回复两个字母：OK', 'ping');
      return { ok: true, msg: 'API Key 有效，可以正常使用 ✓' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  if (msg.type === 'ocr-image' || msg.type === 'ocr-image-data') {
    return handleOcr(msg, sender);
  }

  return { ok: false, error: '未知消息类型' };
}

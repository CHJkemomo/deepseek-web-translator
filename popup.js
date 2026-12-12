// DeepSeek 网页翻译 — 弹窗脚本（自动保存 + 分区显示）

const $ = id => document.getElementById(id);

const PRESETS = {
  siliconflow: { base: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-VL-7B-Instruct' },
  zhipu: { base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4v-flash' },
  custom: { base: '', model: '' }
};

function status(t) {
  $('status').textContent = t || '';
  $('status').className = '';
}

function collect() {
  return {
    apiKey: $('apiKey').value.trim(),
    targetLang: $('targetLang').value,
    autoTranslate: $('autoTranslate').checked,
    ocrEngine: $('ocrEngine').value,
    ocrLangs: $('ocrLangs').value,
    ocrOverlay: $('ocrOverlay').checked,
    ocrFontScale: $('ocrFontScale').value,
    ocrHover: $('ocrHover').checked,
    cloudOcrKey: $('cloudOcrKey').value.trim(),
    cloudProvider: $('cloudProvider').value,
    cloudBaseUrl: $('cloudBaseUrl').value.trim(),
    cloudModel: $('cloudModel').value.trim()
  };
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveNow(), 400);
}

async function saveNow() {
  const s = collect();
  await chrome.storage.local.set(s);
  try {
    chrome.action.setBadgeText({ text: s.autoTranslate ? 'A' : '' });
  } catch (e) { /* ignore */ }
  status('已保存');
}

function refreshVisibility() {
  const engine = $('ocrEngine').value;
  $('fLocalModel').classList.toggle('hidden', engine !== 'local');
  $('fCloud').classList.toggle('hidden', engine !== 'cloud');
  const custom = $('cloudProvider').value === 'custom';
  $('fCustomUrl').classList.toggle('hidden', !custom);
  $('fCustomModel').classList.toggle('hidden', !custom);
}

document.addEventListener('DOMContentLoaded', async () => {
  try {
    $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  } catch (e) { /* ignore */ }

  const s = await chrome.storage.local.get({
    apiKey: '',
    targetLang: '简体中文',
    autoTranslate: false,
    ocrEngine: 'local',
    ocrLangs: 'v6_small',
    ocrOverlay: true,
    ocrFontScale: '0.55',
    ocrHover: true,
    cloudOcrKey: '',
    cloudProvider: 'siliconflow',
    cloudBaseUrl: '',
    cloudModel: ''
  });

  $('apiKey').value = s.apiKey || '';
  $('targetLang').value = s.targetLang || '简体中文';
  $('autoTranslate').checked = !!s.autoTranslate;
  $('ocrEngine').value = s.ocrEngine || 'local';
  $('ocrLangs').value = s.ocrLangs || 'v6_small';
  $('ocrOverlay').checked = s.ocrOverlay !== false;
  $('ocrFontScale').value = String(s.ocrFontScale || '0.55');
  $('ocrHover').checked = s.ocrHover !== false;
  $('cloudOcrKey').value = s.cloudOcrKey || '';
  $('cloudProvider').value = s.cloudProvider || 'siliconflow';
  const preset = PRESETS[$('cloudProvider').value] || PRESETS.siliconflow;
  $('cloudBaseUrl').value = s.cloudBaseUrl || preset.base;
  $('cloudModel').value = s.cloudModel || preset.model;
  refreshVisibility();

  // 任意改动自动保存
  ['apiKey', 'cloudOcrKey', 'cloudBaseUrl', 'cloudModel'].forEach(id => {
    $(id).addEventListener('input', scheduleSave);
  });
  ['targetLang', 'ocrEngine', 'ocrLangs', 'cloudProvider', 'ocrFontScale', 'autoTranslate', 'ocrOverlay', 'ocrHover'].forEach(id => {
    $(id).addEventListener('change', scheduleSave);
  });

  $('ocrEngine').addEventListener('change', refreshVisibility);
  $('cloudProvider').addEventListener('change', () => {
    const p = PRESETS[$('cloudProvider').value] || PRESETS.custom;
    $('cloudBaseUrl').value = p.base;
    $('cloudModel').value = p.model;
    refreshVisibility();
  });

  $('translate').addEventListener('click', () => sendToTab('translate-page'));
  $('restore').addEventListener('click', () => sendToTab('restore-page'));

  // 快捷键：直接在这里修改并即时生效
  async function refreshCommand() {
    try {
      const cmds = await chrome.commands.getAll();
      const c = cmds.find(x => x.name === 'toggle-auto-translate');
      const sc = c && c.shortcut ? c.shortcut : '';
      $('cmdShortcut').value = sc;
      $('cmdHint').textContent = sc
        ? ('快捷键 ' + sc + ' 随时开关')
        : '未设置快捷键';
    } catch (e) { /* ignore */ }
  }

  $('cmdApply').addEventListener('click', () => {
    try {
      const shortcut = $('cmdShortcut').value.trim();
      if (!chrome.commands || typeof chrome.commands.update !== 'function') {
        status('当前浏览器不支持在插件内改快捷键');
        setStatusKind('err');
        $('openShortcutsPage').classList.remove('hidden');
        return;
      }
      // 回调式调用：兼容所有 Chrome 版本
      chrome.commands.update({ name: 'toggle-auto-translate', shortcut }, () => {
        const err = chrome.runtime.lastError;
        if (err) {
          status('设置失败：' + String(err.message || err));
          setStatusKind('err');
          $('openShortcutsPage').classList.remove('hidden');
          return;
        }
        status(shortcut ? ('✅ 快捷键已更新：' + shortcut) : '✅ 已清除快捷键');
        setStatusKind('ok');
        $('openShortcutsPage').classList.add('hidden');
        refreshCommand();
      });
    } catch (e) {
      status('出错：' + String((e && e.message) || e));
      setStatusKind('err');
      $('openShortcutsPage').classList.remove('hidden');
    }
  });

  $('openShortcutsPage').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  function setStatusKind(kind) {
    $('status').className = kind || '';
  }

  // 录制式录入：聚焦输入框后直接按组合键
  let capturing = false;

  function keyToCommandName(e) {
    if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toUpperCase();
    if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5);
    if (/^F([1-9]|1[0-2])$/.test(e.code)) return e.code;
    const map = {
      Comma: 'Comma', Period: 'Period', Space: 'Space',
      ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
      Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
      Insert: 'Insert', Delete: 'Delete',
      MediaNextTrack: 'MediaNextTrack', MediaPrevTrack: 'MediaPrevTrack',
      MediaStop: 'MediaStop', MediaPlayPause: 'MediaPlayPause'
    };
    return map[e.code] || null;
  }

  $('cmdShortcut').addEventListener('focus', () => {
    capturing = true;
    $('cmdShortcut').value = '';
    $('cmdShortcut').placeholder = '请按下组合键…（Esc 取消）';
    status('');
  });

  $('cmdShortcut').addEventListener('blur', () => {
    if (capturing) {
      capturing = false;
      $('cmdShortcut').placeholder = 'Alt+Shift+A';
      refreshCommand();
    }
  });

  $('cmdShortcut').addEventListener('keydown', (e) => {
    if (!capturing) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') {
      capturing = false;
      $('cmdShortcut').blur();
      return;
    }
    if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta') return;
    const keyName = keyToCommandName(e);
    if (!keyName) return;
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Command');
    parts.push(keyName);
    if (parts.length < 2 && !/^F\d/.test(keyName) && !keyName.startsWith('Media')) {
      status('需要组合键：Ctrl/Alt/Shift + 字母或数字');
      return;
    }
    $('cmdShortcut').value = parts.join('+');
    status('已录入 ' + parts.join('+') + '，点「应用」生效');
    capturing = false;
    $('cmdShortcut').blur();
  });

  refreshCommand();

  $('testKey').addEventListener('click', async () => {
    status('正在测试…');
    await saveNow();
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'test-key' });
      status(resp && resp.ok ? resp.msg : ((resp && resp.error) || '测试失败'));
    } catch (e) {
      status('测试失败：' + String((e && e.message) || e));
    }
  });
});

async function sendToTab(type) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id == null) return status('找不到当前标签页');
  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { type });
    if (resp && resp.error) status('出错：' + resp.error);
    else status('已执行，结果见页面提示');
  } catch (e) {
    status('此页面不支持（浏览器内部页或应用商店页）');
  }
}

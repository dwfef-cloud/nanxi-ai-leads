/**
 * 作品发布执行器（壳侧）。
 *
 * 边界
 * ----
 * 发布是把本地文件真的传上抖音创作者中心，属于不可撤销的写操作。这个模块只做
 * **用户已经点过启动**的那一篇：文件、标题、描述都由后端任务队列给定，不接受
 * 临时参数；每一步失败都要带回「卡在哪一步 + 页面原话」，绝不返回 ok:true 蒙混。
 *
 * 为什么不猜死选择器
 * ------------------
 * 创作者中心改版频繁（data-e2e 时有时无、描述框是 contenteditable 而不是
 * textarea）。所以每一步都用「多候选 + 页面文本兜底」：找不到就回报实际 DOM
 * 线索（按钮文案、input 数量），供下次校准，而不是一句「元素不存在」。
 *
 * 官方定时（2026-11-18）
 * ----------------
 * cmd.officialScheduleAt 有值（距发布时间 ≥ 2 小时）时优先设置平台的
 * 「定时发布」：开关打开 → 填时间 → 再点发布。控件找不到 / 设置失败时
 * 返回 status:"schedule_failed"，由后端回落「软件等到点提交」，绝不提前发。
 *
 * 视频自定义封面
 * --------
 * cmd.coverLandscapePath / coverPortraitPath 有值时，在「编辑封面」弹窗里
 * 把封面文件塞进 input[type=file]。找不到入口时只记录原因（coverSkipped），
 * 不阻断发布——封面缺失不该让整篇作品发不出去。
 */
"use strict";

const UPLOAD_URL = "https://creator.douyin.com/creator-micro/content/upload";
const MANAGE_HINT = "/creator-micro/content/manage";

/** 页面现状：是否登录、有没有文件输入框、按钮文案都有哪些。 */
const PROBE_JS = `(() => {
  const text = (document.body && document.body.innerText) || "";
  const inputs = [...document.querySelectorAll('input[type=file]')].map(i => ({
    accept: i.getAttribute('accept') || '', multiple: !!i.multiple,
    className: String(i.className || '').slice(0, 60),
  }));
  const buttons = [...document.querySelectorAll('button')].map(b => (b.innerText || '').trim())
    .filter(Boolean).slice(0, 24);
  return {
    url: location.href,
    loginWall: /扫码登录|登录后|请先登录|密码登录/.test(text.slice(0, 3000)),
    uploadText: /上传视频|上传图文|点击上传|拖拽/.test(text),
    inputs,
    buttons,
    textLen: text.length,
    uploading: /上传中|处理中|上传失败|重新上传/.test(text),
  };
})()`;

/** 填输入框：走原生 setter + input 事件，React 受控组件才认。 */
const FILL_JS = (title, desc) => `(() => {
  const setNative = (el, value) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
      : el.getAttribute('contenteditable') === 'true' ? null : HTMLInputElement.prototype;
    if (proto) {
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) {
        desc.set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
    }
    // contenteditable：先聚焦再插入文本，编辑器自己的状态才会更新
    el.focus();
    el.textContent = value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
    return true;
  };
  const report = [];
  const titleEl = document.querySelector('input[placeholder*="标题"]')
    || document.querySelector('[data-e2e="title-input"] input')
    || [...document.querySelectorAll('input[type=text]')].find(i => /标题/.test(i.placeholder || ''));
  if (titleEl) report.push(['title', setNative(titleEl, ${JSON.stringify(String(title || ""))})]);
  const descEl = document.querySelector('div[contenteditable="true"]')
    || document.querySelector('[data-e2e="video-desc"]')
    || document.querySelector('textarea[placeholder*="描述"]')
    || document.querySelector('textarea');
  if (descEl) report.push(['desc', setNative(descEl, ${JSON.stringify(String(desc || ""))})]);
  return { filled: report.map(r => r[0]), titleFound: !!titleEl, descFound: !!descEl };
})()`;

/** Apply only explicitly enabled creator-center options; failure prevents submit. */
const OPTIONS_JS = (options) => `(async () => {
  const options = ${JSON.stringify(options || {})};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const text = el => (el && (el.innerText || el.textContent) || '').replace(/\\s+/g, ' ').trim();
  const visible = el => !!el && el.offsetParent !== null;
  const clickLabel = value => {
    const labels = [...document.querySelectorAll('label')].filter(visible);
    const label = labels.find(el => text(el) === value)
      || labels.find(el => text(el).includes(value));
    if (!label) return false;
    label.click();
    return true;
  };
  const clickText = value => {
    const nodes = [...document.querySelectorAll('button, [role=button], label, li, [role=option], div, span')]
      .filter(visible).filter(el => text(el) === value)
      .sort((a, b) => a.children.length - b.children.length);
    if (!nodes.length) return false;
    nodes[0].click();
    return true;
  };
  const fillField = (name, value) => {
    const fields = [...document.querySelectorAll('input:not([type=file]), textarea, [contenteditable=true]')]
      .filter(visible);
    const field = fields.find(el => el.getAttribute('placeholder') === name)
      || fields.find(el => (el.getAttribute('placeholder') || '').includes(name));
    if (!field) return false;
    field.focus();
    if (field.isContentEditable) {
      field.textContent = value;
      field.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
    } else {
      const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return String(field.value || field.textContent || '').includes(value);
  };
  const pickSuggestion = async value => {
    await sleep(700);
    const candidates = [...document.querySelectorAll('[role=option], [role=listbox] *, li, button')]
      .filter(visible).filter(el => text(el) === value);
    if (!candidates.length) return false;
    candidates[0].click();
    await sleep(300);
    return true;
  };
  const result = { topics: [], declaration: false, visibility: false, download: false };

  if (options.topicsEnabled) {
    const topics = Array.isArray(options.topics) ? options.topics
      : String(options.topics || '').split(/[\\r\\n,，、]+/);
    const editor = document.querySelector('div[contenteditable="true"]');
    if (!editor) return { ok: false, error: '已开启话题，但找不到作品描述编辑框' };
    for (const raw of topics) {
      const topic = String(raw || '').replace(/^[#＃]+/, '').trim();
      if (!topic) continue;
      editor.focus();
      const topicText = '#' + topic;
      document.execCommand('insertText', false, topicText);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: topicText }));
      await sleep(900);
      const suggestions = [...document.querySelectorAll('[role=option], [role=listbox] *, button, li')]
        .filter(visible).filter(el => text(el) === topicText);
      if (suggestions.length) suggestions[0].click();
      else editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      await sleep(400);
      result.topics.push(topic);
    }
    if (result.topics.length !== topics.filter(v => String(v || '').trim()).length)
      return { ok: false, error: '话题列表为空或部分话题未输入' };
  }

  if (options.declarationEnabled) {
    const value = String(options.declaration || '').trim();
    if (!value) return { ok: false, error: '已开启自主声明，但未选择声明内容' };
    const entry = [...document.querySelectorAll('button, label, div, span')]
      .filter(visible).find(el => text(el) === '请选择自主声明');
    if (entry) entry.click();
    await sleep(500);
    if (!clickLabel(value)) return { ok: false, error: '找不到自主声明选项「' + value + '」' };
    const confirm = [...document.querySelectorAll('button')].filter(visible)
      .find(el => /^(确定|完成)$/.test(text(el)));
    if (!confirm) return { ok: false, error: '自主声明已选择，但找不到确认按钮' };
    confirm.click();
    await sleep(500);
    result.declaration = true;
  }

  if (options.visibilityEnabled) {
    const value = String(options.visibility || '公开').trim();
    if (!clickLabel(value)) {
      const entry = [...document.querySelectorAll('button, div, span')].filter(visible)
        .find(el => text(el) === '公开' || text(el) === '谁可以看');
      if (entry) entry.click();
      await sleep(300);
      if (!clickLabel(value)) return { ok: false, error: '找不到可见范围选项「' + value + '」' };
    }
    result.visibility = true;
  }

  if (options.downloadEnabled) {
    const value = options.allowDownload === false ? '不允许' : '允许';
    if (!clickLabel(value)) return { ok: false, error: '找不到保存权限选项「' + value + '」' };
    result.download = true;
  }

  if (options.collectionEnabled) {
    const name = String(options.collectionName || '').trim();
    if (!name) return { ok: false, error: '已开启合集，但未填写合集名称' };
    const entry = [...document.querySelectorAll('button, div, span')].filter(visible)
      .find(el => text(el) === '添加合集' || text(el) === '选择合集');
    if (!entry) return { ok: false, error: '找不到合集设置入口' };
    entry.click();
    await sleep(400);
    if (!(await pickSuggestion(name)) && !clickText(name))
      return { ok: false, error: '找不到已存在的合集「' + name + '」' };
    result.collection = true;
  }

  if (options.mentionsEnabled) {
    const mentions = String(options.mentions || '').split(/[\\r\\n]+/).map(v => v.trim()).filter(Boolean);
    if (!mentions.length) return { ok: false, error: '已开启@好友，但名单为空' };
    for (const entry of mentions) {
      const parts = entry.split('|').map(v => v.trim());
      const nickname = parts[0], douyinId = parts[1] || '';
      if (!nickname || (parts.length > 1 && !douyinId))
        return { ok: false, error: '好友格式应为“昵称”或“昵称|抖音号”' };
      const editor = document.querySelector('div[contenteditable="true"]');
      if (!editor) return { ok: false, error: '已开启@好友，但找不到作品描述编辑框' };
      editor.focus();
      document.execCommand('insertText', false, '@' + nickname);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: '@' + nickname }));
      const target = douyinId ? [...document.querySelectorAll('[role=option], li, button, div')]
        .filter(visible).find(el => text(el).includes(nickname) && text(el).includes(douyinId)) : null;
      if (target) target.click();
      else if (!(await pickSuggestion(nickname)))
        return { ok: false, error: '无法唯一确认好友「' + entry + '」' };
      await sleep(250);
    }
    result.mentions = mentions.length;
  }

  if (options.activityEnabled) {
    const name = String(options.activityName || '').trim();
    if (!name) return { ok: false, error: '已开启官方活动，但未填写活动名称' };
    const entry = [...document.querySelectorAll('button, div, span')].filter(visible)
      .find(el => /^(官方活动|添加活动)$/.test(text(el)));
    if (!entry) return { ok: false, error: '找不到官方活动入口' };
    entry.click();
    await sleep(500);
    if (!(await pickSuggestion(name))) return { ok: false, error: '找不到官方活动「' + name + '」' };
    result.activity = true;
  }

  if (options.musicEnabled) {
    const name = String(options.musicName || '').trim();
    const author = String(options.musicAuthor || '').trim();
    if (!name) return { ok: false, error: '已开启音乐，但未填写音乐名称' };
    const entry = [...document.querySelectorAll('button, div, span')].filter(visible)
      .find(el => /^(音乐|添加音乐|选择音乐)$/.test(text(el)));
    if (!entry) return { ok: false, error: '找不到音乐设置入口' };
    entry.click();
    await sleep(400);
    if (!fillField('搜索音乐', name) && !fillField('搜索歌曲', name))
      return { ok: false, error: '音乐面板没有可用的搜索框' };
    await sleep(900);
    const music = [...document.querySelectorAll('li, [role=option], button, div')].filter(visible)
      .find(el => text(el).includes(name) && (!author || text(el).includes(author)));
    if (!music) return { ok: false, error: '找不到匹配音乐「' + name + (author ? ' / ' + author : '') + '」' };
    music.click();
    await sleep(300);
    result.music = true;
  }

  if (options.locationEnabled) {
    const name = String(options.locationName || '').trim();
    const address = String(options.locationAddress || '').trim();
    if (!name) return { ok: false, error: '已开启位置，但未填写地点名称' };
    const entry = [...document.querySelectorAll('button, div, span')].filter(visible)
      .find(el => /^(位置|添加位置)$/.test(text(el)));
    if (!entry) return { ok: false, error: '找不到位置设置入口' };
    entry.click();
    await sleep(400);
    if (!fillField('搜索地点', name) && !fillField('搜索位置', name))
      return { ok: false, error: '位置面板没有可用的搜索框' };
    await sleep(900);
    const location = [...document.querySelectorAll('li, [role=option], button, div')].filter(visible)
      .find(el => text(el).includes(name) && (!address || text(el).includes(address)));
    if (!location) return { ok: false, error: '找不到匹配地点「' + name + (address ? ' / ' + address : '') + '」' };
    location.click();
    await sleep(300);
    result.location = true;
  }

  if (options.hotspotEnabled) {
    const name = String(options.hotspotName || '').trim();
    if (!name) return { ok: false, error: '已开启关联热点，但未填写热点名称' };
    const entry = [...document.querySelectorAll('button, div, span')].filter(visible)
      .find(el => /^(关联热点|添加热点)$/.test(text(el)));
    if (!entry) return { ok: false, error: '找不到关联热点入口' };
    entry.click();
    await sleep(400);
    if (!fillField('搜索热点', name) && !fillField('搜索', name))
      return { ok: false, error: '热点面板没有可用的搜索框' };
    if (!(await pickSuggestion(name))) return { ok: false, error: '找不到热点「' + name + '」' };
    result.hotspot = true;
  }

  if (options.syncEnabled) {
    const targets = Array.isArray(options.syncTargets) ? options.syncTargets : [];
    if (!targets.length) return { ok: false, error: '已开启同时发布，但未选择同步平台' };
    const entry = [...document.querySelectorAll('button, div, span')].filter(visible)
      .find(el => text(el) === '同时发布');
    if (entry) entry.click();
    for (const target of targets) {
      const value = String(target || '').trim();
      if (!value || !clickLabel(value))
        return { ok: false, error: '找不到同时发布平台「' + value + '」' };
    }
    result.syncTargets = targets;
  }
  return { ok: true, ...result };
})()`;

/** 点「发布」并判断结果。 */
const SUBMIT_JS = `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const label = b => ((b.innerText || b.textContent || '').trim());
  const find = () => [...document.querySelectorAll('button')]
    .find(b => /^发布$|发布作品|立即发布|^定时发布$/.test(label(b)) && !b.disabled);
  let btn = null;
  for (let i = 0; i < 60; i++) { btn = find(); if (btn) break; await sleep(500); }
  if (!btn) {
    const all = [...document.querySelectorAll('button')].map(label).filter(Boolean).slice(0, 20);
    return { clicked: false, reason: '发布按钮不可用', buttons: all };
  }
  btn.click();
  for (let i = 0; i < 40; i++) {
    await sleep(750);
    const text = (document.body && document.body.innerText) || '';
    if (/发布成功|作品已发布|发布完成|定时发布成功|定时发布设置成功/.test(text)
        || location.href.includes('${MANAGE_HINT}')) {
      return { clicked: true, success: true, url: location.href };
    }
    if (/发布失败|审核不通过|内容违规|定时设置失败/.test(text)) {
      const line = (text.match(/.{0,40}(发布失败|审核不通过|内容违规|定时设置失败).{0,60}/) || [''])[0];
      return { clicked: true, success: false, reason: line.trim() };
    }
  }
  return { clicked: true, success: false, reason: '点击发布后未出现成功/失败提示（可能在审核中）',
           url: location.href };
})()`;

/**
 * 设置平台的「定时发布」（2 小时外交给官方定时）。
 * 多候选：优先 data-e2e / switch 控件，其次按文本找开关；时间控件是
 * datetime-local 或 「日期 + 时间」两组输入。任何一步失败都回报具体卡点。
 */
const SCHEDULE_JS = (scheduleMs) => `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const label = el => ((el.innerText || el.textContent || '')).trim();
  // 1) 找定时发布开关：switch 组件 / 含「定时发布」的可点击行
  const toggles = [...document.querySelectorAll('[class*=switch], [role=switch], .semi-switch')]
    .filter(el => el.offsetParent !== null);
  const rowByText = [...document.querySelectorAll('label, div, span')]
    .filter(el => el.offsetParent !== null && /定时发布/.test(label(el)) && label(el).length < 30);
  let sw = toggles.find(el => {
    const box = el.closest('div');
    return box && /定时发布/.test(label(box).slice(0, 80));
  }) || (rowByText.length ? rowByText[rowByText.length - 1].closest('label') || rowByText[0] : null);
  if (!sw) return { ok: false, reason: '页面上没有「定时发布」开关', buttons:
    [...document.querySelectorAll('button')].map(label).filter(Boolean).slice(0, 16) };
  const cls = String(sw.className || '');
  if (!/checked/.test(cls)) {
    sw.click();
    await sleep(600);
  }
  // 2) 填时间：datetime-local 输入（原生 setter + input 事件，React 受控才认）
  const stamp = ${JSON.stringify(Number(scheduleMs || 0))};
  const d = new Date(stamp);
  const pad = n => String(n).padStart(2, '0');
  const value = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  const dt = document.querySelector('input[type=datetime-local]');
  if (!dt) return { ok: false, reason: '定时开关已打开但没找到时间输入框' };
  const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  proto.set.call(dt, value);
  dt.dispatchEvent(new Event('input', { bubbles: true }));
  dt.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(400);
  return { ok: true, value };
})()`;

/**
 * 打开「编辑封面」弹窗，返回弹窗内可用的封面文件输入框数量。
 * （文件的写入走 Node 侧 CDP setFiles，所以这里只负责定位与打开。）
 */
const COVER_OPEN_JS = (pickerIndex = 1) => `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const label = el => ((el.innerText || el.textContent || '')).trim();
  const entries = [...document.querySelectorAll('button, div, span')]
    .filter(el => el.offsetParent !== null && /^(选择封面|编辑封面|设置封面|修改封面)$/.test(label(el))
      && ![...el.children].some(child => label(child) === label(el)));
  const pickers = entries.filter(el => label(el) === '选择封面');
  const entry = pickers[${Number(pickerIndex) || 0}]
    || entries.find(el => /^(编辑封面|设置封面|修改封面)$/.test(label(el)))
    || pickers[0];
  if (!entry) return { ok: false, reason: '页面上没有「编辑封面」入口' };
  entry.click();
  for (let i = 0; i < 12; i++) {
    await sleep(500);
    const inputs = [...document.querySelectorAll('input[type=file]')];
    const coverIndex = inputs.findIndex(input => {
      let node = input;
      for (let depth = 0; depth < 7 && node; depth++, node = node.parentElement) {
        if (/上传封面/.test(label(node))) return true;
      }
      return false;
    });
    if (coverIndex >= 0) return { ok: true, coverIndex, inputs: inputs.length };
  }
  return { ok: false, reason: '封面弹窗已打开但没找到封面图片输入框' };
})()`;

/** 封面弹窗收尾：点「完成 / 确定 / 保存」。 */
const COVER_CLOSE_JS = `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const label = b => ((b.innerText || b.textContent || '')).trim();
  const btn = [...document.querySelectorAll('button')]
    .filter(b => b.offsetParent !== null && /^(完成|确定|保存)$/.test(label(b)))[0];
  if (!btn) return { ok: false, reason: '封面弹窗里没有完成按钮' };
  btn.click();
  await sleep(800);
  return { ok: true };
})()`;

/** 通过 CDP 把文件塞进 input[type=file]（Electron 里唯一可靠的方式）。 */
async function setFiles(view, files, selector, index = 0) {
  const debug = view.webContents.debugger;
  const attached = debug.isAttached();
  if (!attached) debug.attach("1.3");
  try {
    const { root } = await debug.sendCommand("DOM.getDocument");
    let nodeIds = [];
    if (selector) {
      ({ nodeIds } = await debug.sendCommand("DOM.querySelectorAll", { nodeId: root.nodeId, selector }));
    } else {
      const found = await debug.sendCommand("DOM.performSearch", { query: 'input[type="file"]', includeUserAgentShadowDOM: true });
      const res = await debug.sendCommand("DOM.getSearchResults", { searchId: found.searchId, fromIndex: 0, toIndex: found.resultCount });
      nodeIds = res.nodeIds || [];
      await debug.sendCommand("DOM.discardSearchResults", { searchId: found.searchId });
    }
    if (!nodeIds.length) throw new Error("页面上没有找到文件输入框");
    const node = nodeIds[Math.min(index, nodeIds.length - 1)];
    await debug.sendCommand("DOM.setFileInputFiles", { nodeId: node, files });
    return nodeIds.length;
  } finally {
    if (!attached) {
      try { debug.detach(); } catch (e) { /* ignore */ }
    }
  }
}

/**
 * 视频自定义封面：尽力设置，失败只记录原因，不阻断发布。
 * @returns {{coverApplied?: boolean, coverSkipped?: string}}
 */
async function applyCover(cmd, io) {
  const landscape = String(cmd.coverLandscapePath || "").trim();
  const portrait = String(cmd.coverPortraitPath || "").trim();
  if (!landscape && !portrait) {
    if (cmd.publishOptions && cmd.publishOptions.coverEnabled
        && cmd.publishOptions.coverMode === 'custom') {
      return { ok: false, status: 'failed', error: '已开启自定义封面，但没有可用封面文件' };
    }
    return { ok: true };
  }
  const covers = landscape && portrait && landscape !== portrait
    ? [{ path: landscape, picker: 0 }, { path: portrait, picker: 1 }]
    : [{ path: portrait || landscape, picker: portrait ? 1 : 0 }];
  for (const cover of covers) {
    const open = await io.evaluate(COVER_OPEN_JS(cover.picker), 12000)
      .catch((e) => ({ ok: false, reason: String((e && e.message) || e) }));
    if (!open || !open.ok) return { ok: false, status: 'failed',
      error: (open && open.reason) || '已开启自定义封面，但封面入口不可用' };
    try {
      const coverIndex = Number(open.coverIndex);
      if (!Number.isInteger(coverIndex) || coverIndex < 0)
        throw new Error("没有定位到包含「上传封面」的文件输入框");
      await setFiles(io.view, [cover.path], 'input[type="file"]', coverIndex);
    } catch (e) {
      return { ok: false, status: 'failed', error: `封面文件写入失败：${String((e && e.message) || e)}` };
    }
    const close = await io.evaluate(COVER_CLOSE_JS, 8000).catch(() => ({ ok: false }));
    if (!close || !close.ok) return { ok: false, status: 'failed', error: '封面已写入但弹窗收尾失败' };
  }
  return { coverApplied: true };
}

async function applyPublishOptions(options, io) {
  const enabled = options && (options.topicsEnabled || options.declarationEnabled
    || options.visibilityEnabled || options.downloadEnabled || options.collectionEnabled
    || options.mentionsEnabled || options.activityEnabled || options.musicEnabled
    || options.locationEnabled || options.hotspotEnabled || options.syncEnabled);
  if (!enabled) return { ok: true, publishOptionsApplied: {} };
  const result = await io.evaluate(OPTIONS_JS(options), 30000)
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  if (!result || !result.ok) {
    return { ok: false, status: 'failed', error: (result && result.error) || '发布选项设置失败' };
  }
  return { ok: true, publishOptionsApplied: result };
}

/**
 * 官方定时：2 小时外交给平台定时发布；设置失败返回 schedule_failed 让后端回落。
 */
async function applyOfficialSchedule(scheduleAtMs, io) {
  if (!Number(scheduleAtMs) || Number(scheduleAtMs) <= Date.now()) return {};
  const res = await io.evaluate(SCHEDULE_JS(Number(scheduleAtMs)), 15000)
    .catch((e) => ({ ok: false, reason: String((e && e.message) || e) }));
  if (!res || !res.ok) {
    return { ok: false, status: "schedule_failed",
             error: (res && res.reason) || "官方定时设置失败" };
  }
  return { ok: true };
}

/**
 * 执行一次发布。
 * @param {{files:string[], title:string, description:string, mediaType:string}} cmd
 * @param {{evaluate:Function, loadPage:Function, sleep:Function, view:any, stopped:Function}} io
 */
async function submit(cmd, io) {
  const files = (cmd.files || cmd.mediaPaths || []).filter(Boolean);
  if (!files.length) return { ok: false, status: "failed", error: "没有素材文件" };
  if (io.stopped && io.stopped()) return { ok: false, status: "stopped", error: "已停止" };

  await io.loadPage(UPLOAD_URL, 6000);
  let probe = await io.evaluate(PROBE_JS, 10000).catch(() => null);
  if (!probe) return { ok: false, status: "uncertain", error: "创作者中心页面读取超时（可能被风控或网络异常）" };
  if (probe.loginWall) {
    return { ok: false, status: "failed", code: "login_required",
             error: "该账号未登录创作者中心，请先在账号池完成登录后再发布" };
  }
  // 上传页会在 SPA 里异步挂载文件框，最多等 20s
  for (let i = 0; i < 20 && !(probe.inputs || []).length; i++) {
    await io.sleep(1000);
    probe = await io.evaluate(PROBE_JS, 8000).catch(() => probe);
  }
  if (!(probe.inputs || []).length) {
    return { ok: false, status: "uncertain",
             error: `上传页没有文件输入框（按钮：${(probe.buttons || []).slice(0, 6).join("/") || "无"}）` };
  }

  try {
    await setFiles(io.view, files);
  } catch (e) {
    return { ok: false, status: "failed", error: `素材写入失败：${String((e && e.message) || e)}` };
  }

  // 等上传/转码完成：成功标志是描述框出现且「上传中」消失
  let ready = null;
  for (let i = 0; i < 240; i++) {
    if (io.stopped && io.stopped()) return { ok: false, status: "stopped", error: "已停止" };
    await io.sleep(2500);
    ready = await io.evaluate(PROBE_JS, 8000).catch(() => null);
    if (!ready) continue;
    if (/上传失败/.test((ready.buttons || []).join(" "))) {
      return { ok: false, status: "failed", error: "平台提示上传失败（可能是格式/时长不满足要求）" };
    }
    if (!ready.uploading && ready.textLen > 200) break;
  }

  const filled = await io.evaluate(FILL_JS(cmd.title, cmd.description), 15000)
    .catch(e => ({ filled: [], error: String((e && e.message) || e) }));
  if (!filled || !filled.descFound) {
    return { ok: false, status: "uncertain", code: "desc_not_found",
             error: "上传疑似完成，但页面上找不到作品描述框，未提交" };
  }

  // 封面与官方定时都在「点发布」之前做；两者失败的处理策略不同：
  // 封面缺了照发（coverSkipped 记原因），定时没设置成必须回报（回落后端）。
  const coverResult = await applyCover(cmd, io);
  if (!coverResult.ok) return coverResult;
  const optionsResult = await applyPublishOptions(cmd.publishOptions, io);
  if (!optionsResult.ok) return optionsResult;
  const scheduleResult = await applyOfficialSchedule(cmd.officialScheduleAt, io);
  if (!scheduleResult.ok) return scheduleResult;

  const result = await io.evaluate(SUBMIT_JS, 60000).catch(e => ({ clicked: false, reason: String((e && e.message) || e) }));
  if (result && result.success) {
    return { ok: true, status: "published", url: result.url || "",
             filled: filled.filled, ...coverResult, ...optionsResult };
  }
  // 点了发布但没拿到成功提示：可能真的发出去了（审核中），标 uncertain 而不是失败，
  // 避免用户重试造成重复发布；页面上的失败文案才判 failed。
  return {
    ok: false,
    status: result && result.clicked ? "uncertain" : "failed",
    error: (result && (result.reason || (result.buttons || []).join("/"))) || "发布未完成",
    filled: filled.filled,
    ...coverResult,
    ...optionsResult,
  };
}

module.exports = { submit, applyPublishOptions, PROBE_JS, FILL_JS, OPTIONS_JS, SUBMIT_JS, SCHEDULE_JS, COVER_OPEN_JS, COVER_CLOSE_JS };

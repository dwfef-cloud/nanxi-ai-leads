"use strict";
// Existing video/comment probes were observed on 2026-11-15. Native review binds
// exact actions; the separate DM adapter still needs live selector/protocol QA.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {EXTRA_FIELDS,signatureFields}=require('./leadgen-extensions');
const { videoIdOf, profileIdOf, validateComment, COMMENT_HOOK_JS, classifyCommentReceipts, commentFailureDetails } = require("./write-commands");
const { trace: diagTrace } = require("./diag-log");
const COMMENT_EDITOR_SETTLE_MS=1000;
const COMMENT_SUBMIT_READY_TIMEOUT_MS=9000;
const COMMENT_SUBMIT_POLL_MS=250;
const DRAFT_STATE_JS = `(() => {
  const editors=Array.from(document.querySelectorAll('.comment-input-inner-container [contenteditable="true"],.comment-input-inner-container textarea'));
  const texts=editors.map(e=>String(e.value||e.innerText||'').split(String.fromCharCode(160)).join(' ').trim());
  const hasAttachment=Array.from(document.querySelectorAll('.comment-input-inner-container input[type="file"]')).some(e=>e.files?.length>0) ||
    !!document.querySelector('.comment-input-inner-container [data-e2e="comment-image-preview"] img,.comment-input-inner-container [class*="upload-preview"] img,.comment-input-inner-container [data-e2e="comment-sticker-preview"]');
  return {editorCount:editors.length,text:editors.length===1?texts[0]:'',hasDraft:texts.some(Boolean)||hasAttachment,hasAttachment};
})()`;
const FIELDS = ["type", "accountId", "leadgenTaskId", "videoUrl", "commentId", "text", "scopeId", "deadlineAt"];
const TYPES = new Set(["post-comment", "reply-comment", "send-dm", "favorite-video", "like-video", "copy-video-link", "like-comment", "follow-user", "share-profile", "share-comment"]);
// 批量跟进一次最多 5000 条线索（与后端 live_scope.BATCH_MAX_PER_ACTION 对齐）。
const BATCH_MAX_CAP = 5000;
// 目标「人」而不是「内容」的动作：批量跟进里这些命令的 videoUrl 是用户主页地址。
const PERSON_ACTIONS = new Set(["follow-user", "send-dm", "share-profile"]);

function targetIdOfCommand(command, scope) {
  if (scope && scope.mode === 'batch' && PERSON_ACTIONS.has(command.type))
    return profileIdOf(command.videoUrl) || (/^[A-Za-z0-9_-]{6,160}$/.test(String(command.recipientId || '')) ? String(command.recipientId) : '');
  return videoIdOf(command.videoUrl);
}

function scopeFile(command) {
  const dir=process.env.LEADS_LEADGEN_SCOPE_DIR;
  const accountFile=dir&&path.join(dir,crypto.createHash('sha256').update(String(command.accountId||'')).digest('hex')+'.json');
  // 监控 / 自动回复的作用域按「任务+账号」命名，目录也不在 LEADGEN 那几个环境变量里。
  // 后端会把文件路径随指令下发（scopeFile），这里必须优先认它 —— 否则运行时发现的
  // 目标一条都发不出去，全部判 live_writes_disabled（2026-11-17 真机踩过）。
  const files=[String(command.scopeFile||'').trim(),accountFile,
    command.type==='like-comment'&&process.env.LEADS_COMMENT_LIKE_SCOPE,
    process.env.LEADS_LEADGEN_SCOPE,process.env.LEADS_LIVE_ACCEPTANCE_SCOPE].filter(Boolean);
  return files.find(file=>{try{const s=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!s||typeof s!=='object'||s.leadgenTaskId!==command.leadgenTaskId)return false;
    // 多账号评论点赞授权（version 2）：顶层只存 accounts 切片，scopeId/accountId
    // 都在各账号切片里（prepare_comment_like_scope.py 多账号分支）。以前在这里
    // 只看顶层 s.accountId/s.scopeId，多账号授权永远匹配不到文件 → scopeFor 返回
    // null → 每条 like-comment 都被判 live_writes_disabled（2026-12-19 真机踩过：
    // 5 个账号 × 4 条全部「验收授权已关闭或桌面会话不可用」）。
    if(s.accounts&&typeof s.accounts==='object'){
      const part=s.accounts[String(command.accountId||'')];
      return !!part&&typeof part==='object'&&part.scopeId===command.scopeId;
    }
    return s.accountId===command.accountId&&s.scopeId===command.scopeId;
  }catch(_){return false;}});
}

/**
 * 谁来证明「页面此刻真的可以点了」。
 *
 * 人工审核 / 直播预告那条链路等的是审核台面板里渲染出首帧（ensureLivePreview）；
 * monitor（自动回复、无人值守）没有那块面板，等它只会永远等不到，
 * 于是每个动作都在最后一步被判 live_preview_not_*。
 * 这里把两种口径分开：monitor 用采集页的「可见且真的渲染了一帧」等价核验（ensureActionable），
 * 其余一律保持原来的首帧要求，审核门槛不变。
 */
function isIndependentCommentLike(scope) {
  return !!(scope && !scope.mode && Array.isArray(scope.commentTargets) &&
    scope.actions && scope.actions['like-comment']);
}

async function ensureActable(io, scope) {
  try {
    if (scope && (scope.mode === 'monitor' || scope.mode === 'batch' || scope.mode === 'stream' || isIndependentCommentLike(scope)) && typeof io.ensureActionable === 'function')
      return (await io.ensureActionable()) === true;
    if (typeof io.ensureLivePreview !== 'function') return false;
    return (await io.ensureLivePreview()) === true;
  } catch (_) {
    // 核验本身挂掉（页面被隐藏、渲染进程断开）＝ 没确认，不是异常；
    // 让它冒到外层只会变成一句含糊的 *_preparation_failed，看不出卡在「不可点击」。
    return false;
  }
}

function scopeFor(command, file = scopeFile(command)) {
  try {
    if (!file || !TYPES.has(command.type)) return null;
    if(!require('./live-comment-extras').validExtras(command))return null;
    if(command.saveProfileQr&&(command.type!=='share-profile'||command.saveProfileQr!=='1'||typeof command.profileQrRunKey!=='string'||!command.profileQrRunKey.trim()||command.profileQrRunKey.length>160||/[\x00-\x1f/\\]/.test(command.profileQrRunKey)))return null;
    let scope = JSON.parse(fs.readFileSync(file, "utf8"));
    // 多账号评论点赞授权：文件里按账号存放切片，这里取出当前命令所属账号的切片。
    if (scope && typeof scope === 'object' && scope.accounts && typeof scope.accounts === 'object') {
      const part = scope.accounts[String(command.accountId || '')];
      if (!part || typeof part !== 'object') return null;
      const {accounts: _accounts, ...common} = scope;
      scope = {...common, ...part, accountId: String(command.accountId)};
    }
    if (typeof scope.secret !== 'string' || scope.secret.length < 32 ||
        typeof scope.expiresAt !== 'number' || !Number.isFinite(scope.expiresAt) || scope.expiresAt * 1000 <= Date.now() ||
        // 写命令有效期放宽到 8 分钟（上限留 10s 余量），与后端 signed_command 的
        // 480000 配套：多账号并发排队实测 >105s，原 110000 会把排队的评论命令判过期
        // → live_writes_disabled（2026-12-20 真机踩过，7 账号并发全部发不出主评）。
        !Number.isSafeInteger(command.deadlineAt) || command.deadlineAt <= Date.now() || command.deadlineAt > Date.now()+490000 ||
        scope.accountId !== command.accountId || scope.leadgenTaskId !== command.leadgenTaskId ||
        scope.scopeId !== command.scopeId || !scope.nickname ||
        !Array.isArray(scope.videoUrls) ||
        // 监控作用域用 "*" 表示「本任务范围内的任意目标」：评论/收件人都是运行时
        // 才出现的，事前写不进具体 URL。批量跟进的目标是线索库里的人，同样如此。
        // 具体目标仍由签名逐条绑定。
        !(scope.videoUrls.includes(command.videoUrl) ||
          ((scope.mode === 'monitor' || scope.mode === 'batch' || scope.mode === 'stream') && scope.videoUrls.includes('*'))) ||
        !Number.isInteger(scope.actions?.[command.type]) || scope.actions[command.type]<1 ||
        scope.actions[command.type] > (scope.mode === 'batch' ? BATCH_MAX_CAP : 100) ||
        !targetIdOfCommand(command, scope)) return null;
    if(Object.hasOwn(scope,'reviewedActions')) {
      if(!Array.isArray(scope.reviewedActions)||!scope.reviewedActions.some(a=>a &&
        a.type===command.type && a.videoUrl===command.videoUrl && a.text===command.text &&
        (a.commentId||'')===(command.commentId||'') && (a.commentAuthor||'')===(command.commentAuthor||'') &&
        (a.recipientId||'')===(command.recipientId||'') && EXTRA_FIELDS.every(k=>(a[k]??'')===(command[k]??''))))return null;
      if(scope.reviewedActions.filter(a=>a.type===command.type).length!==scope.actions[command.type])return null;
    } else if(scope.mode==='monitor' || scope.mode==='batch' || scope.mode==='stream') {
      // 监控 / 批量 / 顺序获客任务：评论和收件人是运行时才出现的，事前没法列白名单。
      // 这里换一套等价约束：作用域绑定任务+账号+有效期、动作次数有上限（上面已校验）、
      // 每条命令的账号/视频/评论/正文/收件人全部进签名（下面统一验签）、
      // 且每个目标只允许一次尝试（claimAttempt 按目标分文件）。
      // 发主评论（post-comment）由明确启动的顺序任务或批量路径放行，监控模式不放行；
      // 批量跟进是用户明确勾了「首作评论」的线索清单，按签名逐条绑定后放行。
      if(!scope.nickname || (command.type==='post-comment' && scope.mode==='monitor')) return null;
      if(scope.mode==='stream' && (!Number.isInteger(scope.interactionLimit) ||
          scope.interactionLimit<1 || scope.interactionLimit>100))return null;
    } else if(['send-dm','follow-user','share-profile','share-comment'].includes(command.type)||EXTRA_FIELDS.some(k=>command[k])||
        (scope.actions[command.type]!==1 && !(command.type==='like-comment'&&Array.isArray(scope.commentTargets))))return null;
    if(command.type==='like-comment' && Array.isArray(scope.commentTargets) &&
        (scope.commentTargets.length!==scope.actions[command.type] || scope.commentTargets.length>100 ||
         scope.commentTargets.some(t=>!t||(t.commentId&&!/^\d{6,}$/.test(String(t.commentId||'')))||!t.authorName||!t.content)))return null;
    if(command.type==='like-comment' && scope.mode!=='monitor' && scope.mode!=='stream' && (!Array.isArray(scope.commentTargets)||!scope.commentTargets.some(t=>
      t && t.videoUrl===command.videoUrl && String(t.commentId||'')===String(command.commentId||'') &&
      t.authorName===command.commentAuthor && t.content===command.text)))return null;
    if(command.type==='post-comment' && Object.hasOwn(scope,'reviewedComments') &&
      (!Array.isArray(scope.reviewedComments)||!scope.reviewedComments.some(t=>
        t && t.videoUrl===command.videoUrl && t.text===command.text)))return null;
    const fields=signatureFields(command,FIELDS);
    const signature = crypto.createHmac("sha256", scope.secret)
      .update(JSON.stringify(fields.map(key => String(command[key] || "")))).digest("hex");
    const supplied = String(command.acceptanceSignature || "");
    if (signature.length !== supplied.length ||
        !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(supplied))) return null;
    return { ...scope, file };
  } catch (_) { return null; }
}

function claimAttemptFailure(scope, action, command) {
  const dir = path.join(path.dirname(scope.file), "attempts");
  fs.mkdirSync(dir, { recursive: true });
  if(scope.reviewedActions && !command)return "action_target_not_bound";
  const exactCommentBatch=action==='like-comment'&&Array.isArray(scope.commentTargets)&&scope.commentTargets.length>1;
  if(exactCommentBatch) {
    let used=0;
    for(const name of fs.readdirSync(dir).filter(name=>name.endsWith('.claim'))){
      try {
        const item=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
        if(item.scopeId===scope.scopeId&&item.action===action)used++;
      } catch(_) {}
    }
    if(used>=scope.actions[action])return "action_limit_consumed";
  }
  if(scope.mode==='stream') {
    let total=0,byAction=0;
    for(const name of fs.readdirSync(dir).filter(name=>name.endsWith('.claim'))){
      try {
        const item=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
        if(item.scopeId!==scope.scopeId)continue;
        if(item.action){total++;if(item.action===action)byAction++;}
      } catch(_) {}
    }
    if(total>=scope.interactionLimit)return "interaction_limit_consumed";
    if(byAction>=scope.actions[action])return "action_limit_consumed";
  }
  // 多目标授权按目标分文件；单动作人工授权仍只允许一次。
  const target=scope.reviewedActions||exactCommentBatch
    ? JSON.stringify([action,command.videoUrl,command.commentId||'',command.commentAuthor||'',command.recipientId||'',command.text||''])
    : ((scope.mode==='monitor'||scope.mode==='batch'||scope.mode==='stream') && command
        ? JSON.stringify([action,command.videoUrl,command.commentId||'',command.recipientId||'',command.text||''])
        : action);
  const key = crypto.createHash("sha256").update(scope.scopeId + ":" + target).digest("hex");
  try {
    const fd = fs.openSync(path.join(dir, key + ".claim"), "wx");
    fs.writeSync(fd, JSON.stringify({ action, scopeId: scope.scopeId, createdAt: Date.now() }));
    fs.closeSync(fd);
    return "";
  } catch (error) {
    if (error.code === "EEXIST") return "target_attempt_consumed";
    throw error;
  }
}

function claimAttempt(scope, action, command) {
  return !claimAttemptFailure(scope, action, command);
}

// 当前画面里的视频 id：找屏幕中间那条播放器，再从它所在的 panel（类名 video_<id>）
// 取 id。详情浮层是「上一条/当前/下一条」三段竖排，用 data-e2e=feed-active-video
// 偶尔会拿到邻条，按视口位置判断最稳；都认不出来才退回地址。
const STAGE_ID_JS = `
  const vh = window.innerHeight || 900;
  let stage = null;
  for (const v of document.querySelectorAll('video')) {
    const r = v.getBoundingClientRect();
    if (r.height > 60 && r.top < vh * 0.7 && r.top + r.height > vh * 0.3) { stage = v; break; }
  }
  let videoId = '';
  if (stage) {
    let el = stage.parentElement;
    for (let d = 0; el && d < 8; d++, el = el.parentElement) {
      const m = /video_([0-9]{6,})/.exec(String(el.className || ''));
      if (m) { videoId = m[1]; break; }
    }
  }
  if (!videoId) {
    const p = String(location.pathname || '');
    const m = /^\\/(?:video|note)\\/([0-9]{6,})/.exec(p);
    if (m) videoId = m[1];
  }
`;

const IDENTITY_JS = `(() => {
${STAGE_ID_JS}
  return {
  url: location.href,
  videoId,
  loginWall: !!document.querySelector('#login-pannel,[data-e2e="login-guide"],.login-mask'),
  verify: !!document.querySelector('#captcha_container,[data-e2e="verify-dialog"]'),
  self: Array.from(document.querySelectorAll('header [class*="userMenuPanel"]'))
    .map(e => e.textContent || '').join(' ')
  };
})()`;

// 同一个判断的轻量版：只回 id，用于「是不是已经停在目标视频上了」。
const CURRENT_VIDEO_JS = `(() => {
  const match = /\\/(?:video|note)\\/([0-9]{6,})(?:\\/|$)/.exec(String(location.pathname || ''));
  return match ? match[1] : '';
})()`;
const ACTIVE_VIDEO_JS = `(() => {
${STAGE_ID_JS}
  return videoId;
})()`;

async function clearCommentEditor(io, active) {
  if(!io.key)return false;
  try{await io.key('A',['control']);await io.key('Backspace');}catch(_){}
  let editor=await io.evaluate(EDITOR_JS).catch(()=>null);
  if(editor?.focused && !editor.text)return true;
  // Electron sendInputEvent 可能拒绝 Ctrl+A；逐键退格只清空本动作刚输入的草稿。
  const length=Array.from(String(editor?.text||'')).length;
  for(let i=0;i<length;i++){
    if(!active())return false;
    try{await io.key('Backspace');}catch(_){return false;}
  }
  editor=await io.evaluate(EDITOR_JS).catch(()=>null);
  return !!editor?.focused && !editor.text;
}

async function typeCommentHuman(text, io, active) {
  const chars=Array.from(String(text||''));
  for(let i=0;i<chars.length;) {
    if(!active())return false;
    const size=2+Math.floor(Math.random()*3);
    await io.type(chars.slice(i,i+size).join(''));
    i+=size;
    if(i<chars.length)await io.sleep(80+Math.floor(Math.random()*141));
  }
  return true;
}

/**
 * 「这条评论在页面上出现了几条、其中几条署我的名」。
 *
 * 为什么需要 before/after 两次采样：抖音评论区里「文本一模一样」太常见（模板文案），
 * 只看「页面上有没有这段文字」会把别人的评论认成自己刚发的 —— 假成功。
 * 提交前拍基线、提交后比较增量，并且要求新增那条的署名就是当前账号，才认。
 */
function ownCommentProbe(text, nickname) {
  return `(() => {
    const normalize = value => String(value || '')
      .replace(/[\\u200b-\\u200f\\u202a-\\u202e\\u2060\\ufeff]/g, '')
      .split(String.fromCharCode(160)).join(' ').replace(/\\s+/g, ' ').trim();
    const want = normalize(${JSON.stringify(String(text || ""))});
    const me = normalize(${JSON.stringify(String(nickname || ""))});
    const rows = Array.from(document.querySelectorAll('[data-e2e="comment-item"]'));
    const hits = [];
    for (const row of rows) {
      const own = selector => Array.from(row.querySelectorAll(selector))
        .find(e => e.closest('[data-e2e="comment-item"]') === row);
      // 与 douyin_agent 的评论抽取保持同一档退让（含「取首行」兜底）：
      // 新版评论项可能既无 comment-username-1、也无 /user/ 链接、也无 name 类名，
      // 昵称只剩在 innerText 第一行（真机实测：漏了 author 全空，
      // 就永远判不出「这条是不是我发的」）。
      const nameEl = own('[data-e2e="comment-username-1"], a[href*="/user/"], span[class*="name"]');
      const firstLine = String(row.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean)[0] || '';
      const author = normalize((nameEl && nameEl.innerText) || firstLine)
        .replace(/\\s*(?:作者赞过|作者已赞|作者)$/, '');
      const info = own('.comment-item-info-wrap');
      const cEl = (info && info.nextElementSibling) || own(
        '[data-e2e="comment-level-1"], [class*="comment-content"], [class*="CommentContent"], .FduGc_lz, .Sh1Da424');
      let content = normalize((cEl && cEl.innerText) || '');
      if (!content) content = normalize(String(row.innerText || '').split('\\n').slice(1, 4).join(' '));
      if (!content || !content.includes(want)) continue;
      hits.push({author, exact: content === want});
    }
    const mine = hits.filter(h => !!me && (h.author === me || h.author.startsWith(me)));
    return {total: hits.length, mine: mine.length, authors: hits.slice(0, 5).map(h => h.author)};
  })()`;
}

function prepareEditor(commentId, expected = null) {
  return `(() => {
    const id = ${JSON.stringify(String(commentId || ""))};
    const visible = e => {
      const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      return r.width>8 && r.height>8 && x>0 && x<innerWidth && y>0 && y<innerHeight;
    };
    const editors = Array.from(document.querySelectorAll('.comment-input-inner-container [contenteditable="true"]'));
    if(editors.some(e=>(e.innerText||'').trim()) || Array.from(document.querySelectorAll('.comment-input-inner-container input[type="file"]')).some(e=>e.files?.length) || document.querySelector('.comment-input-inner-container [data-e2e="comment-image-preview"] img,.comment-input-inner-container [class*="upload-preview"] img,.comment-input-inner-container [data-e2e="comment-sticker-preview"]'))return {draft:true};
    let target, nodes=null;
    if (id) {
      const more = document.getElementById('tooltip_' + id);
      const row = more && more.closest('[data-e2e="comment-item"]');
      if (!row) {
        // 目标是楼中楼回复时，那条回复可能还折叠在「展开 N 条回复」里。
        // 先点一轮展开按钮再让外层重试（调用方 10×500ms 轮询），
        // 否则回复评论会一直停在 comment_entry_missing。
        const expanders = Array.from(document.querySelectorAll('button,[role="button"],span,div'))
          .filter(el => el.offsetParent && /展开\\s*(?:\\d+\\s*条)?\\s*(?:回复|评论)/.test(
            String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()))
          .slice(0, 40);
        expanders.forEach(el => { try { el.click(); } catch (_) {} });
        return {found:false, expanding:expanders.length};
      }
      const expected = ${JSON.stringify(expected)};
      if(expected) {
        const own=selector=>Array.from(row.querySelectorAll(selector)).find(e=>e.closest('[data-e2e="comment-item"]')===row);
        const name=own('[data-e2e="comment-username-1"],a[href*="/user/"]');
        const info=own('.comment-item-info-wrap');
        const content=info?.nextElementSibling || own('[data-e2e="comment-level-1"],[class*="comment-content"]');
        if(!name||!content || (name.innerText||'').trim()!==expected.commentAuthor ||
           (content.innerText||'').trim()!==expected.sourceText)return {found:false};
      }
      const candidates = Array.from(row.querySelectorAll('span,div,p'))
        .filter(e => e.closest('[data-e2e="comment-item"]') === row &&
          e.childElementCount === 0 && (e.innerText || '').trim() === '回复' && visible(e));
      if (candidates.length !== 1) return {found:false};
      target = candidates[0];
    } else {
      nodes = Array.from(document.querySelectorAll('.comment-input-inner-container')).filter(visible);
      if (nodes.length !== 1) return {found:false,reason:'container_not_unique',containers:nodes.length};
      const inputs=editors.filter(visible);
      const placeholders=Array.from(nodes[0].querySelectorAll('[data-e2e="comment-placeholder"],[class*="comment-input-placeholder"]')).filter(visible);
      const inner=Array.from(nodes[0].querySelectorAll('.comment-mainContent')).filter(visible);
      const prompts=Array.from(nodes[0].querySelectorAll('span,div,p')).filter(e=>
        e.childElementCount===0 && visible(e) && !e.closest('.commentInput-right-ct') &&
        /^(?:留下你的精彩评论吧|留下你的评论|留下评论|说点什么吧|说点什么|发布你的精彩评论)$/.test((e.innerText||'').trim()));
      target=inputs.length===1?inputs[0]:placeholders.length===1?placeholders[0]:
        inner.length===1?inner[0]:prompts.length===1?prompts[0]:null;
      if(!target)return {found:false,reason:'input_not_unique',inputs:inputs.length,
        placeholders:placeholders.length,inner:inner.length,prompts:prompts.length};
    }
    target.scrollIntoView({block:'center'});
    const r=target.getBoundingClientRect();
    const x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);
    if(hit && (hit===target || target.contains(hit)))return {found:true,x,y};
    // 新版输入层中心可能被透明提示/图标覆盖；只在唯一、空的评论容器内找安全落点，
    // 明确排除右侧发送/上传区，不靠盲点整个容器中心。
    if(!${JSON.stringify(String(commentId || ""))} && hit && nodes && nodes[0].contains(hit) &&
       !hit.closest('.commentInput-right-ct'))return {found:true,x,y,fallback:true};
    return {found:false,reason:'click_target_occluded',x,y,
      hitTag:hit?.tagName||'',hitClass:String(hit?.className||'').slice(0,120),
      targetTag:target?.tagName||'',targetClass:String(target?.className||'').slice(0,120)};
  })()`;
}

const EDITOR_JS = `(() => {
  const nodes = Array.from(document.querySelectorAll('.comment-input-inner-container [contenteditable="true"]'))
    .filter(e => {
      const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      if(r.width<=50 || r.height<=8 || x<=0 || x>=innerWidth || y<=0 || y>=innerHeight)return false;
      const hit=document.elementFromPoint(x,y);
      return hit===e || !!hit && e.contains(hit);
    });
  if(nodes.length!==1)return null;
  const e=nodes[0],r=e.getBoundingClientRect();
  const label=document.getElementById(e.getAttribute('aria-describedby'));
  return {x:r.left+r.width/2,y:r.top+r.height/2,text:(e.innerText||'').split(String.fromCharCode(160)).join(' ').trim(),
    label:label?.textContent||'', focused:document.activeElement===e};
})()`;

const SUBMIT_JS = `(() => {
  const editor=document.activeElement;
  const container=editor?.closest('.comment-input-inner-container');
  if(!container || !editor.matches('[contenteditable="true"]'))return null;
  const label=el=>String(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
  const enabled=el=>!el.disabled && el.getAttribute('aria-disabled')!=='true';
  const visible=el=>{
    const r=el.getBoundingClientRect();
    return r.width>=8 && r.height>=8 && r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight;
  };
  const unique=els=>Array.from(new Set(els));
  const actionLabels=new Set(['发送','评论','发布']);
  const named=Array.from(container.querySelectorAll('button,[role="button"],[data-e2e*="send"],[class*="send"],[class*="submit"]'))
    .filter(el=>actionLabels.has(label(el)) && enabled(el) && visible(el));
  const preferred=Array.from(container.querySelectorAll('.commentInput-right-ct > div > span:last-child'))
    .filter(el=>actionLabels.has(label(el)) && enabled(el) && visible(el));
  // Some Douyin builds render the submit control as an unlabeled icon. Keep the
  // fallback inside the known submit wrapper and require one visible SVG target.
  const iconPreferred=Array.from(container.querySelectorAll('.commentInput-right-ct > div > span:last-child'))
    .filter(el=>!label(el) && enabled(el) && visible(el) && !!el.querySelector('svg'));
  const textControls=Array.from(container.querySelectorAll('span,div'))
    .filter(el=>el.childElementCount===0 && actionLabels.has(label(el)) && enabled(el) && visible(el));
  const candidates=unique(named.length?named:preferred.length?preferred:
    iconPreferred.length?iconPreferred:textControls);
  if(candidates.length!==1)return null;
  const el=candidates[0],r=el.getBoundingClientRect();
  if(r.width<8 || r.height<8 || r.top<0 || r.bottom>innerHeight)return null;
  const x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);
  const safeHit=hit && (hit===el || el.contains(hit) ||
    (container.contains(hit) && hit.contains(el) &&
      hit.matches('button,[role="button"],.commentInput-right-ct,[class*="send"],[class*="submit"]')));
  if(!safeHit)return null;
  return {x,y,tag:el.tagName,cls:String(el.className||'').slice(0,80),
    w:Math.round(r.width),h:Math.round(r.height),
    source:named.length?'named':preferred.length?'preferred':iconPreferred.length?'icon':"text",
    hitTag:hit?hit.tagName:''};
})()`;

const SUBMIT_DIAG_JS = `(() => {
  const editor=document.activeElement;
  const container=editor?.closest('.comment-input-inner-container');
  if(!container)return {editorTag:editor?.tagName||'',editorClass:String(editor?.className||'').slice(0,100),container:false};
  const visible=el=>{const r=el.getBoundingClientRect();return r.width>=8&&r.height>=8&&r.top>=0&&r.bottom<=innerHeight;};
  const controls=Array.from(container.querySelectorAll('button,[role="button"],[data-e2e*="send"],[class*="send"],[class*="submit"],.commentInput-right-ct span:last-child,.commentInput-right-ct div'))
    .slice(0,20)
    .map(el=>{
      const text=String(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
      return {tag:el.tagName,className:String(el.className||'').slice(0,80),role:el.getAttribute('role')||'',
        label:['发送','评论','发布'].includes(text)?text:'',disabled:!!el.disabled||el.getAttribute('aria-disabled')==='true',visible:visible(el)};
    });
  const spans=Array.from(container.querySelectorAll('.commentInput-right-ct span')).slice(0,12).map(el=>{
    const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
    return {cls:String(el.className||'').slice(0,60),w:Math.round(r.width),h:Math.round(r.height),
      x:Math.round(r.left),y:Math.round(r.top),display:cs.display,opacity:cs.opacity,
      svg:!!el.querySelector('svg'),text:String(el.innerText||'').replace(/\\s+/g,' ').trim().slice(0,12)};
  });
  return {editorTag:editor?.tagName||'',editorClass:String(editor?.className||'').slice(0,100),container:true,controls,spans,
    activeTag:document.activeElement?.tagName||'',activeClass:String(document.activeElement?.className||'').slice(0,80),
    docVisible:document.visibilityState};
})()`;

// 平台风控要求「身份验证」时的页面取证：评论提交后抖音会弹一个短信验证码弹窗，
// 同时发布接口回 HTTP 200 + 空体，只在响应头 x-tt-verify-passport-decision 里
// 写明 account_flow=verify。不认这一条就会被误记成 uncertain（待人工核验）。
const VERIFY_JS = `(() => {
  const nodes = Array.from(document.querySelectorAll('[id*="captcha" i],[class*="captcha" i],[id*="verify" i],[class*="verify" i],[class*="passport" i]'));
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) continue;
    const t = String(el.innerText || '').replace(/\\s+/g, ' ').trim();
    if (t && t.length < 400 && (t.includes('验证码') || t.includes('身份验证') || t.includes('完成验证') || t.includes('安全验证'))) return t.slice(0, 140);
  }
  return '';
})()`;
const verifyFromReceipts = entries => (Array.isArray(entries) ? entries : [])
  .map(e => String(e && e.verify || '')).find(v => v.includes('verify') || v.includes('account_flow')) || '';

function stateProbe(action, {feedVideoId} = {}) {
  const e2e = action === "like-video" ? "video-player-digg" : "video-player-collect";
  const negative = action === "like-video" ? "video-player-no-digged" : "video-player-no-collect";
  const positives = action === "like-video" ? ["video-player-digged", "video-player-is-digged"]
    : ["video-player-collected", "video-player-is-collected"];
  return `(() => {
    if(${Boolean(feedVideoId)}) {
      const player=document.querySelector('[data-e2e="feed-active-video"]');
      if(player?.getAttribute('data-e2e-vid')!==${JSON.stringify(feedVideoId || "")})return null;
      const candidates=Array.from(document.querySelectorAll('[data-e2e="${e2e}"]'))
        .map(el=>{
          const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
          if(r.width<8 || r.height<8 || x<=0 || x>=innerWidth || y<=0 || y>=innerHeight)return null;
          const hit=document.elementFromPoint(x,y);
          if(!hit || (hit!==el && !el.contains(hit)))return null;
          const owner=el.closest('[data-e2e-vid]');
          if(owner && owner.getAttribute('data-e2e-vid')!==${JSON.stringify(feedVideoId || "")})return null;
          const state=el.getAttribute('data-e2e-state');
          const already=${JSON.stringify(positives)}.includes(state);
          return already || state===${JSON.stringify(negative)} ? {already,x,y,hit:true,width:innerWidth,height:innerHeight} : null;
        }).filter(Boolean);
      return candidates.length===1 ? candidates[0] : null;
    }
    const states=Array.from(document.querySelectorAll('[data-e2e="${e2e}"]'));
    const els=states.filter(e=>{
      const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      if(r.width<=8 || r.height<=8 || x<=0 || x>=innerWidth || y<=0 || y>=innerHeight)return false;
      const hit=document.elementFromPoint(x,y);
      return hit===e || !!hit && e.contains(hit);
    });
    let el=els.length===1 ? els[0] : null;
    // Landscape detail pages render their visible toolbar below the player.
    // The uniquely identified player control still supplies its actual state.
    if(!el && states.length===1) {
      const shares=Array.from(document.querySelectorAll('[data-e2e="video-share-icon-container"]'));
      if(shares.length!==1)return null;
      const bar=shares[0].parentElement, items=Array.from(bar.children);
      if(items.length!==4 || items[3]!==shares[0] ||
         items[0].querySelector('svg')?.getAttribute('viewBox')!=='0 0 90 94' ||
         items[2].querySelector('svg')?.getAttribute('viewBox')!=='0 0 100 100')return null;
      el=items[${action === "like-video" ? 0 : 2}];
      if(!el.querySelector('[data-popupid]'))return null;
    }
    if(!el)return null;
    el.scrollIntoView({block:'center'});
    const state=(els.length===1?el:states[0]).getAttribute('data-e2e-state');
    const done=${JSON.stringify(positives)}.includes(state);
    if(state!==${JSON.stringify(negative)} && !done)return null;
    const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    if(r.width<8 || r.height<8)return null;
    const hit=document.elementFromPoint(x,y);
    return {already:done,state,x,y,hit:hit===el||el.contains(hit)};
  })()`;
}

async function executeLive(command, io) {
  const scope = scopeFor(command);
  if (!scope) return { ok:false, status:"blocked", code:"live_writes_disabled" };
  let submitted = false;
  let stage = "draft_probe";
  const skipped = code => ({ok:false,status:"skipped",code});
  const active = () => scopeFor(command) && !(io.stopped && io.stopped());
  const identityMatches = async (requireTargetVideo = true, requireDetailRoute = false) => {
    const identity = await io.evaluate(IDENTITY_JS);
    const target = videoIdOf(command.videoUrl);
    // 画面里正在播的那条优先：点「下一个」进来时地址没变，只认地址会永远对不上。
    const urlVideo = videoIdOf(identity?.url);
    const here = String(identity?.videoId || '') || urlVideo;
    // 地址栏已经是目标作品（/video/<id> 或 /note/<id>）时直接算命中：
    // 详情页右侧/下方可能有其它自动播放的视频，STAGE_ID_JS 偶尔会拿到邻条的 id。
    // 关注/私信/分享的目标是「人」，videoUrl 是主页地址：维持原来的口径（地址里没有视频就算对）。
    const videoOk = !requireTargetVideo || (target
      ? ((!!urlVideo && urlVideo === target) || (!requireDetailRoute && here === target))
      : urlVideo === "");
    return !!identity && videoOk &&
      !identity.loginWall && !identity.verify && identity.self.startsWith(scope.nickname + "关注");
  };
  try {
    if(!active())return skipped("scope_expired_or_stopped");
    const urlBefore = io.currentUrl ? io.currentUrl() : "existing-page";
    // A newly created Electron worker has no document ready for script execution.
    // Its empty/about:blank page cannot contain a draft; navigate it first.
    const existingDraft = urlBefore && urlBefore !== "about:blank"
      ? await io.evaluate(DRAFT_STATE_JS)
      : null;
    const isComment = command.type === "post-comment" || command.type === "reply-comment";
    const resumeDraft = !!existingDraft?.hasDraft && isComment && !command.attachmentPath &&
      !command.stickerId && !command.mentionTargets && existingDraft.editorCount === 1 &&
      existingDraft.text === command.text.trim() && !existingDraft.hasAttachment;
    if(existingDraft?.hasDraft && !resumeDraft)return skipped("existing_draft_preserved");
    // 顺序获客已经打开目标视频并读取了评论；独立评论点赞任务直接打开视频链接
    // （以前强制在推荐流里滑最多 20 屏找视频，绝大多数目标根本刷不到）。
    const inPlaceCommentLike = command.type === "like-comment" && scope.mode === "stream";
    // 已经在目标视频页就别再导航：点「下一个」进来、刚读完评论区时页面本来就是它，
    // 重新导航只会把同一个视频整页重刷一遍（用户看到的就是「同一个视频反复加载」）。
    // 后面 identityMatches() 仍会核对当前账号与当前视频，跳过导航不放宽任何门槛。
    const onTarget = !resumeDraft && !!videoIdOf(command.videoUrl) &&
      String(await io.evaluate(CURRENT_VIDEO_JS).catch(() => "")) === videoIdOf(command.videoUrl);
    const activeCommentLikeTarget = inPlaceCommentLike &&
      String(await io.evaluate(ACTIVE_VIDEO_JS).catch(() => "")) === videoIdOf(command.videoUrl);
    if(inPlaceCommentLike && !activeCommentLikeTarget)return skipped("comment_like_current_video_changed");
    stage = "navigation";
    if(!inPlaceCommentLike && !onTarget && !resumeDraft) await io.navigate(command.videoUrl);
    stage = "identity_probe";
    let identity = false;
    for (let i=0;i<45;i++) {
      if (!active()) return skipped("scope_expired_or_stopped");
      identity = await identityMatches(true,resumeDraft).catch(()=>false);
      if(identity)break;
      await io.sleep(1000);
    }
    if(!identity || !active()){
      // 身份核对失败时把现场落日志：以前只回一个 code，分不清是登录墙、账号昵称变了还是脚本异常。
      try{const id=await io.evaluate(IDENTITY_JS).catch(e=>({evalError:String((e&&e.message)||e).slice(0,200)}));
        diagTrace('identity-diag',JSON.stringify({type:command.type,expectNickname:scope.nickname,wantVideo:videoIdOf(command.videoUrl),id,active:!!active()}));}catch(_){}
      return skipped("page_or_account_not_verified");
    }
    if(['post-comment','reply-comment','send-dm','like-video','follow-user','share-profile','share-comment'].includes(command.type)) {
      if(io.phase)io.phase('waiting_preview');
      if(!await ensureActable(io,scope))return skipped('live_preview_not_visible');
      if(!active() || !await identityMatches(true,resumeDraft))return skipped('stopped_or_identity_changed');
      if(io.phase)io.phase('executing');
    }
    if(['follow-user','share-profile','share-comment'].includes(command.type))return await require('./live-social').executeSocial(command,io,{
      scope,active,claim:()=>claimAttempt(scope,command.type,command),
      // 执行器自己发现「按钮在但点不中」时可以再叫一次可交互核验：
      // 后台窗口被判定遮挡时 elementFromPoint 打不中，重新显示后同一段代码就能点中。
      reactable:()=>ensureActable(io,scope)
    });
    if(command.type==='send-dm')return await require('./live-dm').executeDm(command,io,{
      scope,active,claim:()=>claimAttempt(scope,command.type,command)
    });
    if(command.type==='like-comment')return await require('./comment-like').executeCommentLike(command,io,{
      scope,active,identityMatches,claim:()=>claimAttempt(scope,command.type,command)
    });
    if(command.type === "copy-video-link") {
      stage = "clipboard_preservation";
      const before=io.clipboard.read();
      if(!claimAttempt(scope,command.type,command))return skipped("acceptance_attempt_consumed");
      try {
        io.clipboard.write(command.videoUrl);
        if(io.clipboard.readText()!==command.videoUrl)return skipped("clipboard_mismatch");
        return {ok:true,status:"sent_ok",code:"link_copied_verified",url:command.videoUrl};
      } finally {io.clipboard.restore(before);}
    }
    if(command.type === "like-video" || command.type === "favorite-video") {
      const script=stateProbe(command.type),before=await io.evaluate(script);
      if(!before || !before.hit)return skipped("control_not_verified");
      if(before.already)return skipped("already_done");
      if(!active() || !await identityMatches())return skipped("stopped_or_identity_changed");
      if(!claimAttempt(scope,command.type,command))return skipped("acceptance_attempt_consumed");
      submitted=true;
      await io.click(before.x,before.y);
      for(let i=0;i<12;i++) {
        await io.sleep(700);
        const after=await io.evaluate(script);
        if(after?.already) {
          await io.sleep(900);
          const stable=await io.evaluate(script);
          if(stable?.already && await identityMatches())return {ok:true,status:"sent_ok",code:"state_transition_verified"};
        }
      }
      return {ok:false,status:"uncertain",code:"state_not_confirmed"};
    }
    if(!validateComment(command).ok)return skipped("invalid_comment");
    if(command.type === "reply-comment" && !/^\d{6,}$/.test(command.commentId))return skipped("invalid_reply_target");
    const reviewed=scope.reviewedActions?.find(a=>a.type===command.type&&a.videoUrl===command.videoUrl&&
      (a.commentId||'')===(command.commentId||'')&&a.text===command.text);
    if(command.type==='reply-comment' && reviewed) {
      if(!io.readComments)return skipped('reply_reader_unavailable');
      const page=await io.readComments();
      const matches=(page?.comments||[]).filter(c=>c.commentId===command.commentId &&
        c.nickname===reviewed.commentAuthor && c.text===reviewed.sourceText);
      if(matches.length!==1 || !active() || !await identityMatches())return skipped('reply_source_changed_or_missing');
    }
    let editor;
    if(resumeDraft) {
      editor=await io.evaluate(EDITOR_JS);
      if(!editor || !editor.focused || editor.text!==command.text.trim())return skipped("draft_text_mismatch");
    } else {
      let prepared;
      for(let i=0;i<10;i++) {
        if(!active())return skipped('stopped');
        prepared=await io.evaluate(prepareEditor(command.type === "reply-comment" ? command.commentId : "",reviewed));
        if(prepared?.draft||prepared?.found)break;
        await io.sleep(500);
      }
      if(prepared?.draft)return skipped("existing_draft_preserved");
      if(!prepared?.found){
        // 将页面探测结果转换成任务日志能直接解释的原因。
        let error='评论区入口暂不可用：页面未提供可识别的评论区域或输入框';
        try{
          const why=await io.evaluate(`(() => ({url:location.href.slice(0,160),ready:document.readyState,
            editors:document.querySelectorAll('[contenteditable="true"],textarea').length,
            commentContainers:document.querySelectorAll('.comment-input-inner-container').length,
            commentItems:document.querySelectorAll('[data-e2e="comment-item"]').length,
            prepare:${JSON.stringify(prepared || null)}}))()`);
          const url=String(why?.url||'');
          const isVideoPage=/\/video\/|modal_id=/.test(url);
          if(!isVideoPage)error='当前页面不是可确认的视频详情页，评论动作已跳过';
          else if(!Number(why.commentContainers)&&!Number(why.commentItems))error='视频页已打开，但评论区尚未加载或平台未显示评论区';
          else if(Number(why.commentContainers)&&!Number(why.editors))error='评论区已加载，但没有找到可用的评论输入框';
          else error='已检测到评论区内容，但输入框无法唯一确认，已跳过以避免误操作';
          diagTrace('comment-diag',JSON.stringify(why));
        }catch(e){diagTrace('comment-diag-failed',String((e&&e.message)||e).slice(0,160));}
        return skipped("comment_entry_missing",{error});
      }
      await io.click(prepared.x,prepared.y);
      await io.sleep(500);
      editor=await io.evaluate(EDITOR_JS);
      if(!editor)return skipped("comment_editor_missing_or_ambiguous");
      if(editor.text)return skipped("existing_draft_preserved");
      if(command.type === "reply-comment" && !editor.label.includes("回复"))return skipped("reply_context_missing");
      if(command.type === "post-comment" && editor.label.includes("回复"))return skipped("unexpected_reply_context");
      await io.click(editor.x,editor.y);
    }
    let imageUri='';
    if(command.attachmentPath) {
      stage='image_upload';
      if(!io.uploadImage || !active())return skipped('image_upload_unavailable');
      imageUri=await require('./live-media').attachImage(command,io,active);
      if(!imageUri)return skipped('image_upload_not_verified');
      // Upload controls move focus. Restore the exact editor before typing.
      editor=await io.evaluate(EDITOR_JS);
      if(!editor||editor.text)return skipped('image_editor_changed');
      await io.click(editor.x,editor.y);
    }
    await io.evaluate(COMMENT_HOOK_JS);
    const seq=await io.evaluate("window.__commentReceiptSeq || 0");
    const extras=require('./live-comment-extras');
    if(command.stickerId||command.mentionTargets) {
      stage='native_comment_extras';
      if(!await extras.composeExtras(command,io,active))return skipped('native_extras_not_verified');
    }else if(!resumeDraft && !await typeCommentHuman(command.text,io,active))return skipped('stopped_while_typing');
    editor=await io.evaluate(EDITOR_JS);
    if(!editor || !editor.focused || editor.text!==command.text.trim())return skipped("draft_text_mismatch");
    await io.sleep(COMMENT_EDITOR_SETTLE_MS+Math.floor(Math.random()*9001));
    if(!active())return skipped("stopped_before_submit");
    editor=await io.evaluate(EDITOR_JS);
    if(!editor || !editor.focused || editor.text!==command.text.trim())return skipped("draft_changed_before_submit");
    let submit=null;
    for(let waited=0;waited<=COMMENT_SUBMIT_READY_TIMEOUT_MS;waited+=COMMENT_SUBMIT_POLL_MS) {
      if(!active())return skipped("stopped_before_submit");
      editor=await io.evaluate(EDITOR_JS);
      if(!editor || !editor.focused || editor.text!==command.text.trim())return skipped("draft_changed_before_submit");
      submit=await io.evaluate(SUBMIT_JS);
      if(submit)break;
      if(waited<COMMENT_SUBMIT_READY_TIMEOUT_MS)await io.sleep(COMMENT_SUBMIT_POLL_MS);
    }
    if(!submit) {
      try{diagTrace('comment-submit-diag',JSON.stringify(await io.evaluate(SUBMIT_DIAG_JS)));}catch(_){}
      // Do not let a draft typed by this run block every later action. Clear it
      // only when this command typed the exact text into an editor verified empty.
      if(!resumeDraft && !command.attachmentPath && !command.stickerId && !command.mentionTargets &&
         active() && await identityMatches(true)) {
        editor=await io.evaluate(EDITOR_JS).catch(()=>null);
        if(editor?.focused && editor.text===command.text.trim() &&
           await clearCommentEditor(io,active)) {
          return skipped("submit_not_verified_draft_cleared");
        }
      }
      return skipped("submit_not_verified");
    }
    if(!active() || !await identityMatches(true,resumeDraft))return skipped("submit_not_verified");
    if(command.attachmentPath && !require('./live-media').verifyImage(command))return skipped('reviewed_image_changed');
    if((command.stickerId||command.mentionTargets)&&!extras.matchesDraft(await io.evaluate(extras.DRAFT_JS),command))return skipped('native_extras_not_verified');
    const attemptFailure=claimAttemptFailure(scope,command.type,command);
    if(attemptFailure)return skipped(attemptFailure);
    // 提交前先给「页面上已有的同文案评论」拍个快照。
    // 没有这个基线，别人发过同样的模板评论就会被当成「我发出去了」——
    // 用户在 2026-11-19 明确点名过这个假成功隐患。
    const ownBefore = await io.evaluate(ownCommentProbe(command.text,scope.nickname)).catch(()=>null);
    // 点发送前再取一次实时控件：等待循环里的坐标可能已过时（按钮刚显示/布局变化），
    // 点空只会让输入框失焦收起，平台请求一条都不会发出。
    const freshSubmit=await io.evaluate(SUBMIT_JS).catch(()=>null);
    if(freshSubmit)submit=freshSubmit;
    try{diagTrace('comment-submit-ready',JSON.stringify({...submit,cmd:command.type,video:videoIdOf(command.videoUrl),
      docVisible:await io.evaluate('document.visibilityState').catch(()=>''),before:ownBefore,
      dpr:await io.evaluate('devicePixelRatio').catch(()=>0),iw:await io.evaluate('innerWidth').catch(()=>0),ih:await io.evaluate('innerHeight').catch(()=>0)}));}catch(_){}
    submitted=true;
    // 提交点击的落点取证：页面到底收到了哪些指针事件、落在哪个元素上。
    // 真机出现过「点了发送、输入框收起、平台一条请求都没收到」，没有这份记录
    // 分不清是事件没进页面、落点偏了、还是被别的层吃掉。
    try{await io.evaluate(`(() => {
      window.__submitEvents=[];
      if(window.__submitEvtHook)return 1;
      window.__submitEvtHook=true;
      const rec=e=>{try{
        const t=e.target;
        window.__submitEvents.push({t:e.type,tag:t&&t.tagName||'',cls:String((t&&(t.className&&t.className.baseVal!==undefined?t.className.baseVal:t.className))||'').slice(0,40),
          x:Math.round(Number(e.clientX)||0),y:Math.round(Number(e.clientY)||0),trusted:!!e.isTrusted});
        if(window.__submitEvents.length>30)window.__submitEvents.shift();
      }catch(_){}};
      ['pointerdown','mousedown','pointerup','mouseup','click'].forEach(n=>document.addEventListener(n,rec,true));
      return 1;
    })()`);}catch(_){}
    try{diagTrace('comment-submit-geom',JSON.stringify({submit:{x:Math.round(submit.x),y:Math.round(submit.y)},
      iw:await io.evaluate('innerWidth').catch(()=>0),ih:await io.evaluate('innerHeight').catch(()=>0),
      vw:await io.evaluate('visualViewport?visualViewport.width:0').catch(()=>0),
      sy:await io.evaluate('scrollY').catch(()=>0)}));}catch(_){}
    const attemptsBefore = await io.evaluate('(window.__commentAttempts||[]).length').catch(()=>0);
    await io.click(submit.x,submit.y);
    let ownAfter=ownBefore, clickRetried=false, attemptSeen=false;
    const expected={videoId:videoIdOf(command.videoUrl),text:command.text.trim(),commentId:command.commentId||"",imageUri,
      stickerId:command.stickerId||'',mentions:extras.targets(command)};
    // 平台已收到发布请求时多等一会儿：真机实测抖音的发布 XHR 可能十来秒才返回
    // （bfr_f1ea8a8e22c1 点击后 11s 轮询窗口内没有回执，窗口一结束回执才落地）。
    for(let i=0;(i<16 || (attemptSeen && i<30));i++) {
      await io.sleep(700);
      if(!attemptSeen) {
        const sent=await io.evaluate('(window.__commentAttempts||[]).length').catch(()=>0);
        if(Number(sent)>Number(attemptsBefore)) attemptSeen=true;
      }
      const receipts=await io.evaluate(`(window.__commentReceipts||[]).filter(e=>e.seq>${Number(seq)})`).catch(()=>[]);
      const result=classifyCommentReceipts(receipts,expected);
      // 回执带 cid 且视频/文案全对上，就是平台自己认了这次提交，不需要 DOM 再凑一份证据。
      // 旧写法要求「回执 + 页面可见」双证据，评论区虚拟列表一滚走就判 uncertain，
      // 反而把真成功记成待核验。
      if(result==="sent_ok") {
        const seen=await io.evaluate(ownCommentProbe(command.text,scope.nickname)).catch(()=>null);
        return {ok:true,status:"sent_ok",code:"receipt_verified",
          text:command.text.trim(),videoUrl:command.videoUrl,visible:!!seen&&seen.mine>0,...(imageUri?{imageUri}:{})};
      }
      if(result==="sent_fail") {
        const failure=commentFailureDetails(receipts,expected);
        return {ok:false,status:"sent_fail",code:"comment_receipt_failed",...failure,
          // 「平台拒绝这一条」不等于账号被停：运行库里错误码 3002121 出现过 5 次，
          // 每次之后同一账号几分钟内仍能正常发出评论。所以这里只说明本条被拒 +
          // 会冷却后自动恢复，不要再写「本轮写入已停止」误导用户。
          error:`平台拒绝本次评论（HTTP ${failure.platformHttp}，平台错误码 ${failure.platformCode}）；该条不再重试，冷却 5 分钟后自动恢复写入`,
          text:command.text.trim(),videoUrl:command.videoUrl,...(imageUri?{imageUri}:{})};
      }
      // 平台风控要求身份验证：回执是 HTTP 200 + 空体，只在响应头或弹窗里能看出来。
      // 这不是「待核验」而是「平台明确没让发、要人过验证」，记为 failed 并给出可执行的提示，
      // 让用户手动验证后还能重试（uncertain 会把这条永久锁死）。
      const verifyHeader=verifyFromReceipts(receipts);
      const verifyText=verifyHeader||(i>=3&&i%2===1?String(await io.evaluate(VERIFY_JS).catch(()=>'')||''):'');
      if(verifyText){
        try{diagTrace('comment-verify-required',JSON.stringify({video:videoIdOf(command.videoUrl),
          header:verifyHeader.slice(0,200),text:verifyText.slice(0,140)}));}catch(_){}
        return {ok:false,status:"sent_fail",code:"platform_verify_required",
          error:"抖音要求先完成身份验证（短信验证码）才允许评论；请在账号窗口手动完成验证后再重试",
          text:command.text.trim(),videoUrl:command.videoUrl,...(imageUri?{imageUri}:{})};
      }
      // 没回执时轮询页面上的「自己署名 + 同文案」评论：评论区是懒加载的，
      // 提交后列表可能在几秒后才出现新评论，只在最后看一次会漏判成功。
      if(i>=1 && i%2===1) {
        const seen=await io.evaluate(ownCommentProbe(command.text,scope.nickname)).catch(()=>null);
        if(seen && (!ownAfter || seen.mine>ownAfter.mine || seen.total>ownAfter.total)) ownAfter=seen;
        if(seen && (!ownBefore || seen.mine>ownBefore.mine) && seen.mine>0 && !receipts.length) {
          const cleared=await io.evaluate(`(() => { const ed=document.querySelector('.comment-input-inner-container [contenteditable="true"]'); return !ed || !String(ed.innerText||'').trim(); })()`).catch(()=>false);
          if(cleared) return {ok:true,status:"sent_ok",code:"visible_own_comment_verified",
            text:command.text.trim(),videoUrl:command.videoUrl,visible:true,...(imageUri?{imageUri}:{})};
        }
      }
      // 点完约 1.5s 仍停在同一个已聚焦、文案未变且发送按钮仍可点的编辑器上：
      // 多半是点击没落到按钮上（点空会失焦，失焦后不会命中这里）。平台自己有
      // 提交中锁，同一次提交重复触发不会重复发两条，所以只补点一次。
      if(i===2 && !clickRetried && !attemptSeen) {
        const still=await io.evaluate(`(() => {
          const ed=document.activeElement;
          if(!ed || !ed.matches('[contenteditable="true"]'))return null;
          if(!ed.closest('.comment-input-inner-container'))return null;
          const text=String(ed.innerText||'').split(String.fromCharCode(160)).join(' ').trim();
          return text===${JSON.stringify(command.text.trim())}?{text}:null;
        })()`).catch(()=>null);
        if(still) {
          const again=await io.evaluate(SUBMIT_JS).catch(()=>null);
          if(again) {
            clickRetried=true;
            try{diagTrace('comment-submit-retry',JSON.stringify({...again,video:videoIdOf(command.videoUrl)}));}catch(_){}
            await io.click(again.x,again.y);
          }
        }
      }
    }
    // 回执钩子包装的是 window.fetch，只认 URL 里的 /comment/publish|/comment/post。
    // 平台换接口路径、改走 XHR，钩子就永远是空的 —— 真机上已经出现过
    // 「评论其实发出去了、回执却一条没有」，把成功判成 comment_receipt_missing。
    // 所以回执为空时再看一眼页面上到底有没有这段文字：有就是发出去了。
    const ownFinal = await io.evaluate(ownCommentProbe(command.text,scope.nickname)).catch(()=>null);
    if(ownFinal && (!ownAfter || ownFinal.mine>ownAfter.mine || ownFinal.total>ownAfter.total)) ownAfter=ownFinal;
    const editorState = await io.evaluate(`(() => {
      const ed=document.querySelector('[contenteditable="true"],textarea');
      const btn=document.querySelector('[data-e2e="comment-publish"],[data-e2e="comment-submit"]');
      return {self:!!ed, text:ed?String(ed.value||ed.innerText||'').slice(0,60):'',
        btn:!!btn, disabled:!!(btn&&(btn.disabled||btn.getAttribute('aria-disabled')==='true')),
        guard:!!document.querySelector('#captcha_container,[data-e2e="verify-dialog"]'),
        docVisible:document.visibilityState, items:document.querySelectorAll('[data-e2e="comment-item"]').length};
    })()`).catch(()=>null);
    // 判据：①同文案的可见条数比提交前多 ②多出来的那条署名是当前账号。
    // 只满足①不满足② = 页面上多出来的那条是别人发的同款模板，不能算我成功。
    const grew = !!ownBefore && !!ownAfter && ownAfter.total > ownBefore.total;
    const mineGrew = !!ownBefore && !!ownAfter && ownAfter.mine > ownBefore.mine;
    const unmatchedCommentRequests = await io.evaluate('window.__commentUnmatchedRequests || []').catch(()=>[]);
    const submitEvents = await io.evaluate('window.__submitEvents || []').catch(()=>[]);
    const commentAttempts = await io.evaluate('window.__commentAttempts || []').catch(()=>[]);
    const finalReceipts = await io.evaluate(`(window.__commentReceipts||[]).filter(e=>e.seq>${Number(seq)})`).catch(()=>[]);
    try{require('./diag-log').trace('reply-diag',
      JSON.stringify({receipts:Array.isArray(finalReceipts)?finalReceipts.slice(-2):[],before:ownBefore,after:ownAfter,editor:editorState,submit,retried:clickRetried,attemptSeen,
        submitEvents:Array.isArray(submitEvents)?submitEvents.slice(-12):[],
        attempts:Array.isArray(commentAttempts)?commentAttempts.slice(-3):[],
        unmatchedCommentRequests:Array.isArray(unmatchedCommentRequests)?unmatchedCommentRequests.slice(-8):[]}));}catch(_){}
    const lateVerify = verifyFromReceipts(finalReceipts) || String(await io.evaluate(VERIFY_JS).catch(()=>'')||'');
    if(lateVerify){
      try{diagTrace('comment-verify-required',JSON.stringify({video:videoIdOf(command.videoUrl),late:true,text:lateVerify.slice(0,200)}));}catch(_){}
      return {ok:false,status:"sent_fail",code:"platform_verify_required",
        error:"抖音要求先完成身份验证（短信验证码）才允许评论；请在账号窗口手动完成验证后再重试",
        text:command.text.trim(),videoUrl:command.videoUrl,...(imageUri?{imageUri}:{})};
    }
    if(grew && ownAfter.mine > 0) return {ok:true,status:"sent_ok",code:"visible_own_comment_verified",
      text:command.text.trim(),videoUrl:command.videoUrl,visible:true,...(imageUri?{imageUri}:{})};
    if(grew) return {ok:false,status:"uncertain",code:"comment_visible_but_not_own",
      text:command.text.trim(),videoUrl:command.videoUrl,...(imageUri?{imageUri}:{})};
    return {ok:false,status:"uncertain",code:mineGrew?"comment_author_mismatch":"comment_receipt_missing",
      text:command.text.trim(),videoUrl:command.videoUrl,...(imageUri?{imageUri}:{})};
  } catch (error) {
    const detail={stage,name:String(error?.name||'Error'),message:String(error?.message||error).slice(0,300)};
    try{diagTrace('live-exception',JSON.stringify({...detail,type:command.type,videoUrl:command.videoUrl}));}catch(_){}
    return {ok:false,status:submitted?"uncertain":"skipped",code:submitted?"submit_outcome_unknown":stage+"_failed",
      stage:detail.stage,error:detail.message};
  }
}

module.exports={scopeFor,claimAttempt,claimAttemptFailure,ensureActable,executeLive,ownCommentProbe,IDENTITY_JS,CURRENT_VIDEO_JS,ACTIVE_VIDEO_JS,DRAFT_STATE_JS,prepareEditor,EDITOR_JS,SUBMIT_JS,SUBMIT_DIAG_JS,stateProbe};

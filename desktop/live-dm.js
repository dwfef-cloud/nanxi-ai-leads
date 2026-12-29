"use strict";
// Live page adapter, deliberately separate from interaction-dom's offline schema.
// A platform DOM/protocol change produces skipped/uncertain, never fake success.
const {trace}=require('./diag-log');
/**
 * 私信入口定位失败的现场诊断。
 *
 * 为什么需要：收件人主页上「私信」按钮定位不到时只回一句
 * recipient_profile_not_verified，分不清是 页面没到 / 昵称对不上 / 按钮有多个 /
 * 按钮点不中（被遮挡）。2026-11-18 真机就是「关注能成、私信必定 not_verified」，
 * 只凭返回码完全没法判断卡在哪一条。
 *
 * 2026-12-08 补充：diag 以前直接 JSON.stringify(payload)，evaluate 抛错或返回
 * undefined 时日志只有半个 tag，等于没有取证。这里统一兜底成可读字符串。
 */
function diag(tag,payload) {
  let text;
  try{text=JSON.stringify(payload===undefined?null:payload);}catch(_){text='"<unserializable>"';}
  if(typeof text!=='string')text=String(text);
  try{console.error('['+tag+']',text);}catch(_){}
  try{trace(tag,text);}catch(_){}
}
const profileUrl=id=>/^[A-Za-z0-9_-]{6,160}$/.test(String(id||''))?'https://www.douyin.com/user/'+id:'';

// 抖音 PC 私信输入框改过几轮：textarea[placeholder*=消息]、contenteditable（无 role）、
// slate editor、新版的圆角 div 都有出现。只按一种写死会让「编辑器明明在眼前」却判 0 个。
const EDITOR_SEL = [
  'textarea[placeholder*="消息"]','textarea[placeholder*="发送"]',
  'input[placeholder*="消息"]','input[placeholder*="发送"]',
  '[contenteditable="true"]','[contenteditable="plaintext-only"]',
  '[role="textbox"]','[data-slate-editor="true"]'
].join(',');

// 生成期注入到页面脚本里的公共片段：可见性、昵称归一化、可点击坐标。
// norm 去掉空白/零宽字符/标点/emoji，让「程 程程 👍」与「程程」能对上。
const COMMON_JS = `
    const visible=e=>{try{const r=e.getBoundingClientRect();
      const h=typeof innerHeight!=='undefined'?innerHeight:100000;
      return r.width>8&&r.height>8&&r.top>=0&&r.bottom<=h;}catch(_){return false;}};
    const norm=s=>String(s||'').replace(/[\\s\\u200b-\\u200d\\ufeff]/g,'')
      .replace(/[\\p{P}\\p{S}]/gu,'').toLowerCase();
    const point=e=>{if(!e)return null;try{
      if(e.disabled)return null;
      const ga=e.getAttribute?e.getAttribute('aria-disabled'):null;
      if(ga==='true')return null;
      const r=e.getBoundingClientRect();
      if(r.width<8||r.height<8)return null;
      return {x:r.left+r.width/2,y:r.top+r.height/2};
    }catch(_){return null;}};
    const label=e=>String((e.innerText||'')+' '+(e.getAttribute&&e.getAttribute('aria-label')||'')+' '
      +(e.getAttribute&&e.getAttribute('data-e2e')||'')+' '+(e.getAttribute&&e.getAttribute('title')||'')+' '
      +(e.className||'')).toLowerCase();
`;

// 从编辑器向上找私信抽屉。不依赖 class 名：抖音用 CSS Modules 生成的
// componentsRightPanel* 系列。按「右侧抽屉的量级」锁定并取最外层满足者，
// 收件人头部在 inputArea 的兄弟节点里，只取最内层拿不到。
// 2026-12-08：宽度下限放宽到 200（窄抽屉）、高度下限 160；并加一层兜底，
// 避免新版抽屉尺寸变化后 panel 直接为 null。
const PANEL_FIND_JS = `
    let panel=null;
    if(editor)for(let n=editor.parentElement;n&&n!==document.body;n=n.parentElement){
      const pr=n.getBoundingClientRect();
      if(pr.width<200||pr.width>720||pr.height<160)continue;
      panel=n;
    }
    if(!panel&&editor){
      let n=editor;
      for(let i=0;i<5&&n.parentElement&&n.parentElement!==document.body;i++)n=n.parentElement;
      if(n&&n.getBoundingClientRect().width<=960)panel=n;
    }
`;

function profileProbe(command,nickname) {
  return `(() => {
    const expected=${JSON.stringify(command.commentAuthor)},nickname=${JSON.stringify(nickname)};
    if(location.href.split('?')[0]!==${JSON.stringify(profileUrl(command.recipientId))})return null;
    if(document.querySelector('#login-pannel,#captcha_container,[data-e2e="verify-dialog"]'))return null;
    const self=Array.from(document.querySelectorAll('header [class*="userMenuPanel"]')).map(e=>e.textContent||'').join(' ');
    if(!self.startsWith(nickname+'关注'))return null;
    // 昵称带空格/emoji 时精确相等会失败（评论里抓到的昵称常带表情）。
    // 保留精确匹配，另加归一化匹配兜底：去空白/标点/emoji 后互相包含即算同一人。
    const titles=Array.from(document.querySelectorAll('h1,[data-e2e="user-title"]'));
    const plain=s=>String(s||'').replace(/[\\s\\u200b-\\u200d\\ufeff]/g,'').replace(/[\\p{P}\\p{S}]/gu,'').toLowerCase();
    const titleOk=titles.some(e=>{const t=String(e.innerText||'').trim();
      if(t===expected)return true;
      const a=plain(t),b=plain(expected);
      return b.length>=2&&(a===b||a.includes(b)||b.includes(a));});
    if(!titleOk)return null;
    // 抖音主页会同时挂一个 0×0 的隐藏「私信」节点（预置菜单/骨架），
    // 按全局唯一判定会让每一次私信都判 not_verified —— 2026-11-18 真机：
    // dmButtons=[{88×33,hit},{0×0}]，dmCount=2，而「关注」那边只有一个按钮所以一直正常。
    // 这里先按可见尺寸过滤，再要求恰好一个；不放宽成「取第一个」。
    const buttons=Array.from(document.querySelectorAll('button,[role="button"]'))
      .filter(e=>{const r=e.getBoundingClientRect();return r.width>8&&r.height>8;})
      .filter(e=>(e.innerText||'').trim()==='私信');
    if(buttons.length!==1)return null;
    const e=buttons[0],r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);
    return r.width>8&&r.height>8&&!e.disabled&&(hit===e||e.contains(hit))?{x,y}:null;
  })()`;
}
/**
 * 主页上「私信」定位失败时就地取证：把 profileProbe 的每条判据单独打出来。
 * 只读，不改页面。
 */
function dmDiagProbe(command,nickname) {
  return `(() => {
    const expected=${JSON.stringify(command.commentAuthor)},nickname=${JSON.stringify(nickname)};
    const self=Array.from(document.querySelectorAll('header [class*="userMenuPanel"]')).map(e=>e.textContent||'').join(' ');
    const titles=Array.from(document.querySelectorAll('h1,[data-e2e="user-title"]')).map(e=>(e.innerText||'').trim());
    const dm=Array.from(document.querySelectorAll('button,[role="button"]')).filter(e=>(e.innerText||'').trim()==='私信')
      .map(e=>{const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
        const hit=document.elementFromPoint(x,y);
        return {w:Math.round(r.width),h:Math.round(r.height),disabled:!!e.disabled,hit:hit===e||e.contains(hit)};});
    return {
      url:location.href.split('?')[0],
      urlOk:location.href.split('?')[0]===${JSON.stringify(profileUrl(command.recipientId))},
      expectTitle:expected, titles, titleOk:titles.some(t=>t===expected),
      expectSelfPrefix:nickname+'关注', selfOk:self.startsWith(nickname+'关注'),
      self:String(self).slice(0,140),
      dmButtons:dm, dmCount:dm.length,
      ready:document.readyState,
      privateAccount:/私密账号/.test(String(document.body?.innerText||'')),
      loginWall:!!document.querySelector('#login-pannel'),
      verify:!!document.querySelector('#captcha_container,[data-e2e="verify-dialog"]')
    };
  })()`;
}
/**
 * 聊天面板核验失败时的取证（2026-12-08 增强）：逐条把新版页面结构摊开，
 * 编辑器数量、面板尺寸、收件人链接/标题、发送按钮、私密账号标记都留下，
 * 不再出现「日志只有 tag 没有内容」的情况。只读，不发任何内容。
 */
function chatDiagProbe(command,nickname) {
  return `(() => {
    const target=${JSON.stringify(profileUrl(command.recipientId))},name=${JSON.stringify(command.commentAuthor)};
${COMMON_JS}
    const width=typeof innerWidth!=='undefined'?innerWidth:1000;
    const all=Array.from(document.querySelectorAll(${JSON.stringify(EDITOR_SEL)})).filter(visible);
    const right=all.filter(e=>e.getBoundingClientRect().left>width*0.45);
    const editors=right.length===1?right:all;
    const editor=editors.length===1?editors[0]:null;
${PANEL_FIND_JS}
    const pr=panel?panel.getBoundingClientRect():null;
    const links=panel?Array.from(panel.querySelectorAll('a[href*="/user/"]')).filter(visible)
      .map(a=>({href:a.href.split('?')[0],text:(a.innerText||'').trim(),hrefOk:a.href.split('?')[0]===target})):[];
    const er=editor?editor.getBoundingClientRect():null;
    const headers=panel&&er?Array.from(panel.querySelectorAll('*')).filter(visible)
      .filter(e=>{const r=e.getBoundingClientRect();return r.bottom<=er.top+6&&r.top>=pr.top-8;})
      .map(e=>String(e.innerText||e.textContent||'').replace(/\\s+/g,' ').trim())
      .filter(t=>t&&t.length<=60).slice(0,12):[];
    const btns=panel?Array.from(panel.querySelectorAll('button,[role="button"],[data-e2e]')).filter(visible)
      .map(b=>({tag:b.tagName,txt:label(b).slice(0,60),x:Math.round(b.getBoundingClientRect().left)})):[];
    const chain=[];
    if(editor)for(let n=editor.parentElement;n&&n!==document.body&&chain.length<7;n=n.parentElement){
      const r=n.getBoundingClientRect();
      chain.push(Math.round(r.width)+'x'+Math.round(r.height)+'|'+String(n.className||'').slice(0,40));
    }
    return {
      url:location.href.slice(0,120), urlOk:location.href.split('?')[0]===target,
      expectTarget:target, expectName:name,
      editorsTotal:all.length, editorsRight:right.length,
      editorTag:editor?editor.tagName.toLowerCase():'',
      editorPlaceholder:editor?(editor.getAttribute&&editor.getAttribute('placeholder')||editor.getAttribute&&editor.getAttribute('data-placeholder')||''):'',
      panelFound:!!panel, panelSize:pr?(Math.round(pr.width)+'x'+Math.round(pr.height)):'',
      recipientLinks:links.slice(0,6), headerCandidates:headers,
      panelButtons:btns.slice(0,12), ancestorChain:chain,
      panelText:panel?String(panel.innerText||'').replace(/\\s+/g,' ').slice(0,220):'',
      privateAccount:/私密账号/.test(String(document.body?.innerText||'')),
      loginWall:!!document.querySelector('#login-pannel'),
      verify:!!document.querySelector('#captcha_container,[data-e2e="verify-dialog"]')
    };
  })()`;
}

/**
 * 聊天面板核验（2026-12-08 重写）。
 *
 * 旧版三条判据把真机全卡死在 recipient_chat_not_verified：
 *   1) 编辑器只认 textarea/contenteditable[role=textbox]/slate，新版圆角 div 一个都不匹配；
 *   2) 收件人要求「面板内恰好 1 个指向目标的链接」或「精确等于昵称的标题」，
 *      抖音把昵称渲染成带 emoji/空格的普通 span 时必然为 0；
 *   3) 只认 innerText==='发送' 的按钮，新版是粉色圆形上箭头（无文字）。
 * 现在：URL 仍在目标主页 + 面板里没有指向别人的链接 + 有目标昵称/链接证据，
 * 三条同时成立才放行；发送按钮按文字/aria/data-e2e/class 多信号识别，再兜底回车。
 * 安全底线不变：绝不在「消息列表」或别人的会话里发内容。
 */
function chatProbe(command,nickname) {
  return `(() => {
    const target=${JSON.stringify(profileUrl(command.recipientId))},name=${JSON.stringify(command.commentAuthor)};
    if(document.querySelector('#login-pannel,#captcha_container,[data-e2e="verify-dialog"]'))return null;
${COMMON_JS}
    const width=typeof innerWidth!=='undefined'?innerWidth:1000;
    const all=Array.from(document.querySelectorAll(${JSON.stringify(EDITOR_SEL)})).filter(visible);
    // 主页本身可能还有别的 contenteditable（搜索/评论框）：优先锁定右半屏的抽屉编辑器。
    const right=all.filter(e=>e.getBoundingClientRect().left>width*0.45);
    const editors=right.length===1?right:all;
    if(editors.length!==1)return null;
    const editor=editors[0];
${PANEL_FIND_JS}
    if(!panel)return null;
    // 从目标主页点开的私信是同页浮层；URL 变了（例如跳 /chat 消息列表）一律拒绝。
    const urlOk=(typeof location!=='undefined')&&location.href.split('?')[0]===target;
    const links=Array.from(panel.querySelectorAll('a[href*="/user/"]')).filter(visible);
    const wrong=links.filter(a=>a.href.split('?')[0]!==target);
    if(wrong.length)return null;                 // 明显停在别人的会话/列表
    const targetLinks=links.filter(lnk=>{
      if(lnk.href.split('?')[0]!==target)return false;
      const a=norm(lnk.innerText||''),b=norm(name);
      return b.length>=2&&(a===b||a.includes(b)||b.includes(a));
    });
    const er=editor.getBoundingClientRect(),pr=panel.getBoundingClientRect();
    // 头部标题不再限 h1/h2/h3：编辑器上方 160px 内任意可见短文本，归一化后对上昵称即可。
    const headerCandidates=Array.from(panel.querySelectorAll('*')).filter(e=>{
      if(!visible(e))return false;
      const r=e.getBoundingClientRect();
      if(r.bottom>er.top+6||r.top<pr.top-8)return false;
      const t=String(e.innerText||e.textContent||'').replace(/\\s+/g,' ').trim();
      if(!t||t.length>60)return false;
      const a=norm(t),b=norm(name);
      return b.length>=2&&(a===b||a.includes(b)||b.includes(a));
    });
    if(!urlOk||(!targetLinks.length&&!headerCandidates.length))return null;
    // 发送控件必须从编辑器所属的输入区里找，不能从整个面板按最右侧猜，
    // 否则私信面板右侧的其他工具也可能被误认为发送按钮。
    let zone=editor;
    try{for(let i=0;i<4&&zone.parentElement;i++)zone=zone.parentElement;}catch(_){}
    const allBtns=zone&&typeof zone.querySelectorAll==='function'
      ?Array.from(zone.querySelectorAll('button,[role="button"],[data-e2e]')).filter(visible):[];
    let submit=null,fallback=null;
    const named=allBtns.filter(e=>/发送|send|submit/.test(String((e.innerText||'')+' '
        +(e.getAttribute&&e.getAttribute('aria-label')||'')+' '
        +(e.getAttribute&&e.getAttribute('data-e2e')||'')+' '
        +(e.getAttribute&&e.getAttribute('title')||'')).toLowerCase()))
      .sort((a,b)=>b.getBoundingClientRect().left-a.getBoundingClientRect().left);
    if(named.length)submit=point(named[0]);
    if(!submit){
      if(zone&&typeof zone.querySelectorAll==='function'){
        const cands=Array.from(zone.querySelectorAll('button,[role="button"]')).filter(visible)
          .filter(e=>!/表情|图片|文件|emoji|image|file|sticker|folder/i.test(label(e)))
          .sort((a,b)=>b.getBoundingClientRect().left-a.getBoundingClientRect().left);
        if(cands.length)fallback=point(cands[0]);
      }
    }
    const ed=point(editor);
    if(!ed)return null;
    // 2026-12-09（第二轮）：抖音私信编辑器空态常驻一个零宽字符(U+200B)占位，
    // String.trim() 去不掉它 → 旧逻辑误判"草稿非空"，清空后仍与目标文案不等，
    // 每次都被判 dm_draft_or_recipient_changed。这里统一剥离零宽字符再 trim，
    // 让"只有占位符"的编辑器视为真空。
    const draftRaw=String(editor.value==null?(editor.innerText||''):editor.value);
    // 2026-12-11：真机仍读到 len=1 的零宽草稿（原正则只盖 U+200B~U+200D/U+FEFF，
    // 抖音换用 U+2060 WORD JOINER 等其它 Cf 码点后漏网）。改用 \\p{Cf}
    // （Unicode 格式字符：零宽空格/连接符/BOM/方向标记等）一次性全剥再 trim。
    const draft=draftRaw.replace(/\\p{Cf}/gu,'').trim();
    // 占位属性一并留证（有些版本把 placeholder 渲染成文本节点，另一些放属性）。
    const ph=(editor.getAttribute&&(editor.getAttribute('placeholder')||editor.getAttribute('data-placeholder')||''))||'';
    return {draft,
      editor:ed,submit,fallback,sendByEnter:!submit,recipient:true,
      focused:document.activeElement===editor||(editor.contains&&document.activeElement&&editor.contains(document.activeElement)),
      diag:{urlOk,targetLinks:targetLinks.length,headerCandidates:headerCandidates.length,
        wrongLinks:wrong.length,buttons:allBtns.length,
        panelSize:Math.round(pr.width)+'x'+Math.round(pr.height),
        draftLen:draft.length,draftHead:draft.slice(0,40),editorTag:String(editor.tagName||'').toLowerCase(),editorPlaceholder:ph,
        privateAccount:/私密账号/.test(String(document.body&&document.body.innerText||''))}};
  })()`;
}

// 发送后的 DOM 回执：网络 hook 抓不到（接口换路径/WebSocket）时，
// 「草稿清空 + 出现自己发的同文本气泡」也是可信的发送证据。
function domSentProbe(command) {
  return `(() => {
    const text=${JSON.stringify(command.text)};
    const norm=s=>String(s||'').replace(/\\p{Cf}/gu,'').replace(/\\s+/g,' ').trim();
    const expect=norm(text);
    const visible=e=>{try{const r=e.getBoundingClientRect();return r.width>4&&r.height>4&&r.top>=0&&r.bottom<=innerHeight;}catch(_){return false;}};
    // 2026-12-29：抖音私信气泡类名几度改版，旧选择器只覆盖 MessageItem/Bubble/chatItem，
    // 真机出现 draftCleared=true 但 count=0。扩大到常见消息容器命名，并剥离零宽/空白差异；
    // 仍要求「规范化后整段文案完全相等」，绝不做子串/模糊匹配，避免把提示文案误判成已发出。
    const sel='[class*="MessageItem"],[class*="messageItem"],[class*="bubble"],[class*="Bubble"],'
      +'[class*="chatItem"],[class*="chat-msg"],[class*="msg-item"],[class*="im-msg"],'
      +'[data-e2e*="message"],[data-e2e*="im-msg"]';
    const els=Array.from(document.querySelectorAll(sel)).filter(visible);
    const ownCls=e=>/isFromMe|isSelf|mine|self|right|sendByMe/i.test(String(e.className||'')+' '
      +String(e.parentElement&&e.parentElement.className||'')+' '
      +String(e.parentElement&&e.parentElement.parentElement&&e.parentElement.parentElement.className||''));
    const hits=els.filter(e=>{
      const t=norm(e.innerText||e.textContent||'');
      return t===expect&&String(e.innerText||'').length<=expect.length+16;
    });
    const mine=hits.filter(ownCls);
    // 真机偶发「草稿已清空、消息已发出」，但气泡里夹了时间戳 / 已读角标等少量附加文本，
    // 导致整段严格相等失败。仅在「自己的气泡 + 文案完整包含 + 附加字符不超过 14 个」
    // 时放宽，绝不做子串模糊匹配，避免把系统提示文案误判成已发出。
    const mineLoose=els.filter(e=>{
      if(!ownCls(e))return false;
      const t=norm(e.innerText||e.textContent||'');
      return t!==expect&&t.includes(expect)&&(t.length-expect.length)<=14
        &&String(e.innerText||'').length<=expect.length+40;
    });
    return {bubble:hits.length>0,mine:mine.length>0||mineLoose.length>0,count:hits.length+mineLoose.length};
  })()`;
}

// Accept only a JSON send acknowledgement containing the exact text,
// a server message id and status 0. Binary/unknown protocols stay unknown.
// 2026-12-08：抖音把发送接口挪到 imapi / aweme web im 路径，正则同步放宽。
// 2026-12-29：真机出现「草稿已清空但 receiptCount=0」——抖音新版 im 接口路径与
// 响应字段与旧正则不一致。扩大到所有 /web/im/、/imapi/、/im/ 的请求，并兼容
// content/text、message_id/server_message_id、status_code/code 等字段别名；
// 仍要求 HTTP 200 + 成功码 + 服务端消息 ID + 文案完全一致，不做假成功。
const DM_HOOK_JS=`(() => {
  if(window.__leadDmHook)return;window.__leadDmHook=true;window.__leadDmReceipts=[];window.__leadDmSeq=0;
  const relevant=url=>/\\/web\\/im\\//i.test(String(url))
    ||/\\/(?:im|message|imapi|aweme\\/v\\d+\\/web\\/im)[^?]*/i.test(String(url));
  const add=(url,status,body)=>{if(!relevant(url))return;let value;
    try {const b=JSON.parse(body),m=b.message||b.data?.message||b.data?.msg||b.data||{};
      const text=typeof m.text==='string'?m.text:(typeof m.content==='string'?m.content:'');
      value={seq:++window.__leadDmSeq,http:status,
        code:Number.isInteger(b.status_code)?b.status_code:(Number.isInteger(b.code)?b.code:0),
        recipientId:String(m.recipient_sec_uid||m.to_user_id||m.recipient_id||''),
        text:text.slice(0,500),
        messageId:String(m.server_message_id||m.message_id||m.msg_id||'')};}catch(_){return;}
    window.__leadDmReceipts.push(value);if(window.__leadDmReceipts.length>20)window.__leadDmReceipts.shift();};
  const fetch=window.fetch;window.fetch=function(...args){const url=String(args[0]?.url||args[0]||'');
    return fetch.apply(this,args).then(res=>{if(relevant(url))res.clone().text().then(body=>add(url,res.status,body)).catch(()=>{});return res;});};
  const open=XMLHttpRequest.prototype.open,send=XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open=function(method,url,...rest){this.__leadDmUrl=String(url||'');return open.call(this,method,url,...rest);};
  XMLHttpRequest.prototype.send=function(...args){if(relevant(this.__leadDmUrl))this.addEventListener('loadend',()=>{
    try{add(this.__leadDmUrl,this.status,this.responseText);}catch(_){}},{once:true});return send.apply(this,args);};
})()`;
/**
 * 主页同行/竞品识别（2026-12-13）。
 *
 * 用户反馈：截图里「大兵ddb」自己也在做 AI 获客智能体，跟我们是同行，系统却给
 * 他发了私信模板文案。后端的意向判断已经加了一层同行排除，但模型判断有不确定性
 * ——这里在打开主页、点「私信」之前，用主页上写得明明白白的证据再兜一次底：
 * 昵称/简介自称在做同类服务（获客系统、代运营、无人直播、智能体开发…）就直接
 * 不发。宁可少发一条，也不把模板文案发给卖同类服务的同行。
 *
 * 只读不写、不改页面；读不到简介就返回空串，不因为读不到而拦截。
 */
const PEER_RE=/获客系统|获客软件|获客工具|AI获客|ai获客|ai工具|AI工具|智能体开发|智能获客|精准获客|全自动获客|矩阵获客|矩阵引流|截流获客|无限私信|自动挖掘|开发团队|没有中间环节|较同行有优势|代运营|无人直播|数字人|拓客软件|专业获客|获客服务|私域代运营|私域运营|同行交流|同行互|互通有无|自研|招代理|代理加盟|贴牌/i;
function peerProbe(command) {
  return `(() => {
    const title=Array.from(document.querySelectorAll('h1,[data-e2e="user-title"]'))
      .map(e=>String(e.innerText||'').trim()).find(Boolean)||'';
    // 简介在抖音主页是独立节点，类名换过几轮，按 data-e2e + class 双兜。
    const desc=Array.from(document.querySelectorAll(
      '[data-e2e="user-desc"],[data-e2e="user-bio"],[class*="user-desc" i],[class*="signature" i]'))
      .map(e=>String(e.innerText||'').trim()).filter(Boolean).join(' ').slice(0,300);
    const info=Array.from(document.querySelectorAll(
      '[data-e2e="user-info"],[data-e2e="user-info-detail"]'))
      .map(e=>String(e.innerText||'').trim()).join(' ').slice(0,300);
    return {title,desc,info};
  })()`;
}

function classifyDmReceipts(entries,command) {
  for(const e of Array.isArray(entries)?entries:[]) {
    // 收件人由目标主页 URL + chatProbe 双重核验；新版 im 响应可能不带
    // recipient_sec_uid，空值时以文案完全一致 + 服务端消息 ID 作为成功证据。
    if(e.text!==command.text)continue;
    if(e.recipientId&&e.recipientId!==command.recipientId)continue;
    if(e.http===200 && e.code===0 && /^[0-9A-Za-z_-]{6,}$/.test(e.messageId))return 'sent_ok';
    if(Number.isInteger(e.code)&&e.code!==0&&e.http>=200&&e.http<500)return 'sent_fail';
  }
  return 'uncertain';
}
/**
 * 清空私信编辑器草稿（尽力而为，绝不致命）。
 *
 * 2026-12-11 真机取证：日志里 dm-draft-clearing 之后仅 65ms 就回到 catch
 * （比随后的 sleep(120) 还短），运行库 95 条 send-dm 全部 skipped。根因是
 * io.key('A',['control']) 在 Electron sendInputEvent 链路上抛异常（keyCode 'A'
 * 配 control 修饰符在部分版本被判非法 / 视图被回收），整段 try 直接跳到 catch，
 * 连"发没发"都没走到就被记成 dm_page_not_verified。
 *
 * 现在：清空失败不再让整条指令崩掉——
 *   1) 先试 Ctrl+A + Backspace（真机最快，单测也走这条）；
 *   2) 失败再逐字符 Backspace（keyCode 必须是规范名 'Backspace'，旧代码写的
 *      全大写 'BACKSPACE' 是非法 keyCode）；
 *   3) 两条都失败就放弃清空，把判断权交给后面 draft===command.text 的硬校验，
 *      宁可 skip 也绝不把目标文案拼在残留内容后面发出去。
 */
async function clearEditor(io, draftLength) {
  if (typeof io.key !== 'function') return false;
  const errs = [];
  try {
    await io.key('a', ['control']);
    await io.key('Backspace');
    return true;
  } catch (e) { errs.push('ctrl_a:' + String((e && e.message) || e).slice(0, 80)); }
  try {
    const n = Math.min(Math.max(1, Number(draftLength) || 1) + 2, 300);
    for (let d = 0; d < n; d++) await io.key('Backspace');
    return true;
  } catch (e) { errs.push('backspace:' + String((e && e.message) || e).slice(0, 80)); }
  if (errs.length) trace('dm-clear-failed', errs.join(' | '));
  return false;
}
async function executeDm(command,io,guard) {
  let submitted=false;
  // 阶段追踪：真机失败只剩一个 code 时，靠它定位卡在哪一步（2026-12-11 加）。
  let stage='init';
  const skipped=code=>({ok:false,status:'skipped',code});
  try {
    stage='validate';
    const url=profileUrl(command.recipientId);
    if(!url||!command.commentAuthor||typeof command.text!=='string'||command.text!==command.text.trim()||command.text.length<5||command.text.length>200)
      return skipped('invalid_dm_target_or_text');
    if(!guard.active())return skipped('stopped');
    stage='navigate_profile';
    await io.navigate(url);
    let open;
    for(let i=0;i<15;i++) {
      if(!guard.active())return skipped('stopped');
      open=await io.evaluate(profileProbe(command,guard.scope.nickname));
      if(open)break;await io.sleep(500);
    }
    if(!open){
      try{diag('dm-diag',await io.evaluate(dmDiagProbe(command,guard.scope.nickname)));}catch(_){}
      return skipped('recipient_profile_not_verified');
    }
    // 最后一米同行拦截：主页已经把身份摆出来了就别发（2026-12-13）。
    // 探针失败不影响发送——宁可少拦一次，也不能因为读不到简介就整条卡死。
    stage='peer_guard';
    try{
      const who=await io.evaluate(peerProbe(command));
      const hay=[who&&who.title,who&&who.desc,who&&who.info].filter(Boolean).join(' ');
      const hit=who?PEER_RE.exec(hay):null;
      if(hit){
        trace('dm-peer-blocked',JSON.stringify({nickname:String(who.title||'').slice(0,40),
          signature:String(who.desc||'').slice(0,100),hit:hit[0]}));
        return skipped('dm_peer_blocked');
      }
    }catch(e){trace('dm-peer-probe-failed',String((e&&e.message)||e).slice(0,160));}
    if(!guard.active())return skipped('stopped');
    stage='click_dm_entry';
    await io.click(open.x,open.y);
    // 点完「私信」后先留一张现场快照：panelFound=false 时最需要知道的是
    // 「到底没弹出来」还是「弹了别的东西（隐私提示/下载App/权限引导）」。
    try{
      await io.sleep(1200);
      const seen=await io.evaluate(`(() => {
        const out=[];
        for(const e of document.querySelectorAll('body *')){
          const r=e.getBoundingClientRect();if(r.width<80||r.height<40)continue;
          const cs=getComputedStyle(e);
          if(!(cs.position==='fixed'||Number(cs.zIndex)>50))continue;
          if(cs.visibility==='hidden'||cs.display==='none'||Number(cs.opacity)===0)continue;
          const t=(e.innerText||'').replace(/\\s+/g,' ').trim();
          if(!t||t.length>200)continue;
          out.push({tag:e.tagName.toLowerCase(),pos:cs.position,z:cs.zIndex,txt:t.slice(0,120)});
          if(out.length>=6)break;
        }
        return out;
      })()`);
      trace('dm-post-click',JSON.stringify(seen===undefined?null:seen));
    }catch(e){trace('dm-post-click-failed',String((e&&e.message)||e).slice(0,160));}
    const probe=chatProbe(command,guard.scope.nickname);
    const countEditors=()=>io.evaluate(`(() => {
      const s=${JSON.stringify(EDITOR_SEL)};
      const vis=e=>{const r=e.getBoundingClientRect();return r.width>8&&r.height>8&&r.top>=0&&r.bottom<=innerHeight;};
      return Array.from(document.querySelectorAll(s)).filter(vis).length;
    })()`).catch(()=>-1);

    let chat=null, openedEditors=0;
    for(let attempt=0;attempt<3;attempt++) {
      if(!guard.active())return skipped('stopped');
      if(attempt>0) {
        const again=await io.evaluate(profileProbe(command,guard.scope.nickname));
        if(again)open=again;
        await io.sleep(600);
        await io.click(open.x,open.y);
      }
      for(let i=0;i<14;i++) {
        if(!guard.active())return skipped('stopped');
        chat=await io.evaluate(probe);if(chat)break;
        await io.sleep(500);
      }
      if(chat)break;
      openedEditors=Number(await countEditors())||0;
      if(openedEditors>0)break;   // 面板开着只是定位不合格：停止，交给诊断
      trace('dm-click-retry',`attempt=${attempt+1} editors=0`);
    }
    if(!chat?.editor||(!chat.submit&&!chat.fallback&&!chat.sendByEnter)){
      try{diag('dm-chat-diag',await io.evaluate(chatDiagProbe(command,guard.scope.nickname)));}
      catch(e){trace('dm-chat-diag-failed',String((e&&e.message)||e).slice(0,200));}
      trace('dm-chat-giveup',`editors=${openedEditors}`);
      return skipped('recipient_chat_not_verified');
    }
    if(chat.diag)trace('dm-chat-verified',JSON.stringify(chat.diag));
    // 2026-12-09 修复：抖音新版把占位提示渲染成真实文本节点，editor.innerText 非空
    // 被旧版误判成"用户草稿"直接跳过 → 80 条私信无一发出。改为：草稿已等于目标文案
    // 就直接发送；不相等则视为占位/残留，全选清空后重新输入目标文案。
    // 安全底线不变：下方仍严格核验 draft===command.text 且收件人一致才点发送。
    stage='inject_hook';
    await io.evaluate(DM_HOOK_JS);
    const seq=await io.evaluate('window.__leadDmSeq || 0');
    if(!guard.active())return skipped('stopped');
    stage='focus_editor';
    await io.click(chat.editor.x,chat.editor.y);
    await io.sleep(150);
    // 草稿已剥离零宽占位符：只有真实可见文字才算"有草稿"。
    // 有真实残留（且不是本次要发的内容）→ 清空，避免拼在目标文案前面。
    // clearEditor 内部再兜一层：清空本身失败不致命，交给后面的 draft 硬校验。
    if(chat.draft && chat.draft!==command.text) {
      stage='clear_draft';
      trace('dm-draft-clearing',JSON.stringify({len:chat.draft.length,head:String(chat.draft).slice(0,40)}));
      await clearEditor(io,chat.draft.length);
      await io.sleep(120);
    }
    stage='type_text';
    await io.type(command.text);
    // sendInputEvent / insertText 是排队到渲染器的异步动作，立刻 evaluate 可能读到旧 DOM。
    // 轮询最多 ~2.5s，既避开这个竞态，也能容忍编辑器首帧尚未就绪。
    for(let i=0;i<10;i++){
      await io.sleep(250);
      const now=await io.evaluate(probe);
      if(now){
        chat=now;
        if(chat.focused&&chat.draft===command.text)break;
        // 第一次没对上且草稿是"目标文案以外的东西"：再清一次重输，最多一次，绝不重复发。
        if(i===3&&chat.draft!==command.text&&io.key){
          stage='reclear_draft';
          await clearEditor(io,chat.draft.length);await io.sleep(120);
          await io.type(command.text);await io.sleep(250);
        }
      }
    }
    if(!chat?.focused){
      trace('dm-precheck-failed',JSON.stringify({reason:'not_focused',draftLen:(chat&&chat.draft||'').length}));
      return skipped('dm_editor_not_focused');
    }
    if(chat.draft!==command.text){
      trace('dm-precheck-failed',JSON.stringify({reason:'draft_mismatch',expect:command.text.slice(0,50),got:String(chat.draft||'').slice(0,50)}));
      return skipped('dm_draft_mismatch_before_send');
    }
    if(!chat.submit&&!chat.fallback&&!chat.sendByEnter)return skipped('dm_send_control_missing');
    if(!guard.active())return skipped('stopped');
    const sendPoint=chat.submit||chat.fallback||null;
    if(!sendPoint&&!io.key)return skipped('dm_send_control_unavailable');
    if(!guard.claim())return skipped('acceptance_attempt_consumed');
    stage='click_send';
    submitted=true;
    if(sendPoint)await io.click(sendPoint.x,sendPoint.y);
    else await io.key('Enter');
    stage='await_receipt';
    let lastWaitEvidence=null;
    for(let i=0;i<30;i++) {
      await io.sleep(500);
      const receipts=await io.evaluate('(window.__leadDmReceipts||[]).filter(e=>e.seq>'+Number(seq)+')');
      const status=classifyDmReceipts(receipts,command);
      const after=await io.evaluate(probe).catch(()=>null);
      const draftCleared=!!after&&typeof after.draft==='string'&&after.draft==='';
      const bubble=await io.evaluate(domSentProbe(command)).catch(()=>null);
      const seenReceipts=Array.isArray(receipts)?receipts:[];
      lastWaitEvidence={
        attempt:i+1,
        receiptCount:seenReceipts.length,
        receiptStatus:status,
        receiptCandidates:seenReceipts.slice(-5).map(e=>({
          http:Number.isInteger(e.http)?e.http:null,
          code:Number.isInteger(e.code)?e.code:null,
          recipientMatches:e.recipientId===command.recipientId,
          textMatches:e.text===command.text,
          hasServerId:/^[0-9A-Za-z_-]{6,}$/.test(String(e.messageId||''))
        })),
        editorFound:!!after,
        draftCleared,
        bubble:bubble?{mine:!!bubble.mine,visible:!!bubble.bubble,count:Number(bubble.count)||0}:null,
      };
      if(status==='sent_fail')return {ok:false,status,code:'dm_send_rejected',recipientId:command.recipientId};
      if(status==='sent_ok'&&draftCleared)
        return {ok:true,status,code:'dm_server_receipt_and_recipient_verified',recipientId:command.recipientId};
      // 接口换路径/WebSocket 时网络回执抓不到，但草稿已清空且出现自己发的气泡 → 判成功。
      if(draftCleared&&bubble&&(bubble.mine||bubble.bubble))
        return {ok:true,status:'sent_ok',code:'dm_dom_receipt_verified',recipientId:command.recipientId};
      // 点击后不再换一种方式提交：页面状态可能滞后，二次提交会造成重复私信。
    }
    trace('dm-await-timeout',JSON.stringify(lastWaitEvidence));
    return {ok:false,status:'uncertain',code:'dm_receipt_missing_no_retry'};
  } catch(e) {
    // 2026-12-11 真机取证修复：以前这里 catch(_) 静默吞掉一切异常，只回一个
    // dm_page_not_verified，日志里连错误行号都没有，95 条 skipped 全部无法定位。
    // 现在把 stage + 异常名 + 消息落到 dm-exception，返回码也带上阶段，
    // 下次真机失败能直接看出卡在清空/输入/点击/回执哪一步。
    const name=String((e&&e.name)||'Error').slice(0,40);
    const msg=String((e&&e.message)||e).slice(0,200);
    trace('dm-exception',JSON.stringify({stage,name,message:msg,submitted}));
    return {ok:false,status:submitted?'uncertain':'skipped',
      code:submitted?'dm_outcome_unknown':('dm_page_not_verified:'+stage),
      stage,error:{name,message:msg}};
  }
}
module.exports={profileUrl,profileProbe,chatProbe,chatDiagProbe,domSentProbe,peerProbe,PEER_RE,DM_HOOK_JS,classifyDmReceipts,executeDm};

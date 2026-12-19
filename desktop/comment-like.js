"use strict";
// Platform class/state mapping observed in the logged-in desktop and its loaded
// comment component on 2026-11-15. Unknown/ambiguous DOM never triggers a click.
function commentProbe(target) {
  return `(() => {
    const expected=${JSON.stringify(target)};
    const norm=v=>String(v||'').normalize('NFKC').replace(/[\u200b\u200e\u200f\u2060\ufeff]/g,'').replace(/\\s+/g,' ').trim();
    // 评论正文所在元素会随互动变化：作者点了赞，平台会往同一行里追加「作者赞过」角标，
    // 置顶的还会带「置顶」。整段精确比对会在动作做完之后就再也匹配不上（真机踩过：
    // 第一次点赞成功，之后每条重试都报 comment_not_found）。这里先把角标剥掉再比。
    const stripBadges=v=>norm(v).replace(/(?:\\s*(?:作者赞过|作者已赞|置顶|展开|收起))+$/g,'').trim();
    const isSkin=ch=>{const c=ch.codePointAt(0);
      return (c>=0x1F000&&c<=0x1FAFF)||(c>=0x2600&&c<=0x27BF)||c===0xFE0F||c===0x200D||(c>=0x1F3FB&&c<=0x1F3FF);};
    const TRAIL='.,，。!！?？~～、;；:：…-—_"\\u0027“”‘’()（）[]【】';
    // 核心文本：去空白、去结尾表情/标点。平台常把 🙂 渲染成另一张脸或直接省掉，
    // 身份由作者名+编号钉住，正文核心一致即可确认是同一行。
    const core=v=>{
      const s=Array.from(stripBadges(v).replace(/[\\s\\u3000]+/g,''));
      while(s.length&&(isSkin(s[s.length-1])||TRAIL.includes(s[s.length-1])))s.pop();
      return s.join('');
    };
    const sameText=(pageText,expected)=>{
      const a=core(pageText),b=core(expected);
      return !!a&&!!b&&a===b;
    };
    const readRow=row=>{
      const own=s=>Array.from(row.querySelectorAll(s)).filter(e=>e.closest('[data-e2e="comment-item"]')===row);
      const markers=own('[id^="tooltip_"]').filter(e=>/^tooltip_\\d{6,}$/.test(String(e&&e.id||'')));
      let names=own('[data-e2e="comment-username-1"], a[href*="/user/"]');
      if(!names.length)names=own('span[class*="name"]');
      const lines=String(row.innerText||'').split('\\n').map(s=>s.trim()).filter(Boolean);
      // 新版评论项可能既无 comment-username-1、也无 /user/ 链接、也无 name 类名，
      // 昵称只剩在首行（与读评论抽取保持同一档退让）。
      const authors=names.length?names.map(e=>norm(e&&e.innerText).replace(/^@+/,'')):
        [norm(lines[0]||'').replace(/^@+/,'')];
      const info=own('.comment-item-info-wrap')[0];
      const primary=(info&&info.nextElementSibling)||own('[data-e2e="comment-level-1"], [class*="comment-content"], [class*="CommentContent"], p[class*="content"], span[class*="content"]')[0];
      const bodies=[];
      if(primary&&String(primary.innerText||'').trim())bodies.push(String(primary.innerText));
      // 正文元素选择器都没命中时，从整行文本里剔掉昵称/时间/UI 词取最长一行兜底。
      const skip=/^(分享|回复|作者|展开|收起|翻译|举报|赞|作者赞过|作者已赞|\\.{2,3}|…)$/;
      const timeRe=/(\\d+\\s*(分钟|小时|天|周|月|年)前|刚刚|今天|昨天)/;
      const rest=lines.filter(l=>l&&!skip.test(l)&&!authors.includes(norm(l).replace(/^@+/,''))&&
        !/^\\d+$/.test(l)&&!timeRe.test(l));
      if(rest.length)bodies.push(rest.slice().sort((a,b)=>b.length-a.length)[0]);
      return {markers,authors,bodies};
    };
    const wantId=String(expected.commentId||'');
    const wantAuthor=norm(expected.authorName).replace(/^@+/,'');
    const rows=Array.from(document.querySelectorAll('[data-e2e="comment-item"]'));
    const matches=rows.filter(row=>{
      const info=readRow(row);
      const authorOk=info.authors.some(a=>!!a&&(a===wantAuthor||a.includes(wantAuthor)||(a.length>=2&&wantAuthor.includes(a))));
      const bodyOk=info.bodies.some(t=>sameText(t,expected.content));
      // 手填/添加的评论没有平台编号：要求页面上「作者+完整正文」恰好只有一条，歧义不点。
      return (wantId?info.markers.length===1&&info.markers[0].id==='tooltip_'+wantId:true) && authorOk && bodyOk;
    });
    if(matches.length!==1)return {found:false,reason:matches.length?'ambiguous_comment':'comment_not_found'};
    const row=matches[0];
    const controls=Array.from(row.querySelectorAll('[data-e2e="comment-digg"], [data-e2e="comment-like"], [aria-label="点赞"], [aria-label="取消点赞"], .comment-item-stats-container p.VpA2NKl1'))
      .filter(e=>e.closest('[data-e2e="comment-item"]')===row);
    // Prefer one semantic outer control when an icon repeats its parent's label.
    const unique=controls.filter(e=>!controls.some(other=>other!==e && other.contains(e)));
    if(unique.length!==1)return {found:false,reason:'like_control_ambiguous_or_missing'};
    const el=unique[0];
    const read=()=>{
      const pressed=el.getAttribute('aria-pressed'), state=el.getAttribute('data-e2e-state'),label=el.getAttribute('aria-label');
      if(pressed==='true')return true;if(pressed==='false')return false;
      if(['comment-digged','comment-is-digged','liked'].includes(state)||label==='取消点赞')return true;
      if(['comment-no-digged','unliked'].includes(state)||label==='点赞')return false;
      if(el.matches?.('p.VpA2NKl1') &&
         el.closest('.comment-item-stats-container')?.closest('[data-e2e="comment-item"]')===row &&
         el.querySelector('svg.Z4qg7NEM') && el.querySelectorAll('span').length===1)
        return el.classList.contains('tOgCrAK_');
      return null;
    };
    const already=read();
    if(already===null)return {found:false,reason:'like_state_unknown'};
    el.scrollIntoView({block:'center'});
    const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    const hit=document.elementFromPoint(x,y);
    if(r.width<8||r.height<8||r.left<0||r.top<0||r.right>innerWidth||r.bottom>innerHeight||
       !hit||!(hit===el||el.contains(hit))||el.getAttribute('aria-disabled')==='true'||el.disabled)
      return {found:false,reason:'like_control_obscured_or_disabled'};
    return {found:true,already,x,y};
  })()`;
}

const RECEIPT_HOOK = `(() => {
  if(window.__commentLikeHook)return true;
  window.__commentLikeHook=true;window.__commentLikeReceipts=[];window.__commentLikeSeq=0;
  const relevant=url=>{try{const u=new URL(String(url),location.href);return u.hostname==='www.douyin.com' &&
    /^\\/aweme\\/v[0-9]+\\/web\\/comment\\/(digg|like)\\/?$/.test(u.pathname);}catch(_){return false;}};
  const binding=(url,body)=>{
    const query=new URL(String(url),location.href).searchParams;let data=query;
    if(body&&typeof body.get==='function')data=body;
    if(typeof body==='string'){try{data=new URLSearchParams(JSON.parse(body));}catch(_){data=new URLSearchParams(body);}}
    return {comment:String(data.get('cid')||data.get('comment_id')||query.get('cid')||query.get('comment_id')||''),
      action:String(data.get('digg_type')||data.get('action')||query.get('digg_type')||query.get('action')||''),
      video:String(data.get('aweme_id')||query.get('aweme_id')||(/\\/video\\/([0-9]+)/.exec(location.href)||[])[1]||'')};
  };
  const add=(target,status,text)=>{
    let code=null;try{const parsed=JSON.parse(String(text));if(Number.isInteger(parsed.status_code))code=parsed.status_code;}catch(_){}
    window.__commentLikeReceipts.push({seq:++window.__commentLikeSeq,...target,http:status,code});
    if(window.__commentLikeReceipts.length>20)window.__commentLikeReceipts.shift();
  };
  const fetchBefore=window.fetch;
  window.fetch=function(...args){const url=String(args[0]?.url||args[0]||'');const ok=relevant(url);
    const target=ok?binding(url,args[1]?.body):null;
    return fetchBefore.apply(this,args).then(res=>{if(ok)res.clone().text().then(body=>add(target,res.status,body)).catch(()=>{});return res;});};
  const openBefore=XMLHttpRequest.prototype.open,sendBefore=XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open=function(method,url,...rest){this.__commentLikeUrl=String(url);return openBefore.call(this,method,url,...rest);};
  XMLHttpRequest.prototype.send=function(...args){if(relevant(this.__commentLikeUrl)){
    const target=binding(this.__commentLikeUrl,args[0]);this.addEventListener('loadend',()=>{
      try{add(target,this.status,this.responseText);}catch(_){add(target,this.status,'');}},{once:true});}
    return sendBefore.apply(this,args);};
  return true;
})()`;

function receiptStatus(entries, expected) {
  const want=String(expected.commentId||'');
  const matched=Array.isArray(entries)?entries.filter(e=>e && e.video===expected.videoId && e.action==='1' &&
    (want?e.comment===want:/^\d{6,}$/.test(String(e.comment||'')))):[];
  if(!matched.length)return "uncertain";
  const statuses=matched.map(e=>{
    if(!Number.isInteger(e.http)||!Number.isInteger(e.code)||e.http<200||e.http>=500||e.http>=300&&e.http<400)return "uncertain";
    return e.http<300&&e.code===0?"sent_ok":"sent_fail";
  });
  return statuses.every(s=>s===statuses[0])?statuses[0]:"uncertain";
}

/**
 * 评论区展开 / 真实滚动容器定位（与读评论 COMMENT_EXTRACT_JS 同一口径）。
 *
 * 2026-12-19 真机：手填目标评论没有平台编号，只能靠「作者+正文」在已渲染的行里找。
 * 抖音评论区是虚拟列表，只渲染当前视口几屏；旧代码把 scrollTop 设在
 * [data-e2e="comment-list"] 上（它自身 scrollHeight === clientHeight，根本不可滚），
 * 也没有判断面板是否真的展开（文档里常驻 4 个隐藏的 comment-item 骨架，里面没有文字），
 * 于是目标排在后面时永远 comment_not_found（同一视频另一账号恰好首屏命中就成功）。
 * 这里：先确认面板真的可见、没展开才点图标；再顺着 comment-item 的祖先找
 * 「可见、可滚、且真的包着评论项」的容器，一屏一屏往下推。
 */
const READBACK_SEEK_JS = `(dir => {
  const all=Array.from(document.querySelectorAll('[data-e2e="comment-item"]'));
  const rendered=all.filter(e=>String(e&&e.innerText||'').trim().length>2);
  const list=document.querySelector('[data-e2e="comment-list"],[data-e2e="comment-list-container"],div[class*="comment-list"],div[class*="CommentList"]');
  const box=list&&list.getBoundingClientRect?list.getBoundingClientRect():null;
  const vw=window.innerWidth||1280;
  const listShown=!!(box&&box.width>100&&box.height>20&&box.right>0&&box.left<vw);
  const itemShown=all.some(el=>{const r=el.getBoundingClientRect();return r.width>8&&r.height>8&&r.right>0&&r.left<vw;});
  const bodyText=String((document.body&&document.body.innerText)||'');
  const emptyPanel=/(?:全部评论|评论)\\s*[（(]\\s*0\\s*[）)]/.test(bodyText)&&/暂无评论|没有评论|还没有评论/.test(bodyText);
  if(dir==='open'){
    if(listShown||itemShown||emptyPanel)return {opened:false,already:true};
    const icon=document.querySelector('[data-e2e="comment-icon"],[data-e2e="feed-comment-icon"],span[data-e2e*="comment"]');
    if(icon){try{icon.click();}catch(_){}return {opened:true};}
    return {opened:false};
  }
  const shown=el=>{if(!el)return false;const r=el.getBoundingClientRect();return r.width>8&&r.height>8&&r.right>0&&r.left<vw;};
  const canScroll=el=>!!el&&el.scrollHeight>el.clientHeight+20;
  const anchor=list||all[0]||null;
  const boxW=box&&box.width>200?box.width:620;
  const wide=!!(box&&box.width>500);
  const ok=el=>shown(el)&&canScroll(el)&&el.getBoundingClientRect().height>120&&
    (wide||el.getBoundingClientRect().width<=Math.max(boxW+40,620));
  let scroller=null;
  for(let p=anchor&&anchor.parentElement;p&&p!==document.body;p=p.parentElement){
    if(ok(p)&&(!all[0]||p.contains(all[0]))){scroller=p;break;}
  }
  if(!scroller&&anchor){
    const inner=Array.from(anchor.querySelectorAll('*')).find(el=>ok(el)&&(!all[0]||el.contains(all[0])));
    if(inner)scroller=inner;
  }
  if(!scroller&&all[0]){
    const cands=Array.from(document.querySelectorAll('div')).filter(el=>ok(el)&&el.contains(all[0]));
    if(cands.length)cands.sort((a,b)=>a.querySelectorAll('[data-e2e="comment-item"]').length-b.querySelectorAll('[data-e2e="comment-item"]').length);
    if(cands.length)scroller=cands[0];
  }
  if(!scroller&&/\\/video\\/\\d/.test(String(location.pathname||''))&&canScroll(document.scrollingElement))scroller=document.scrollingElement;
  if(!scroller)return {opened:false,scroller:false,scrollTop:null,items:all.length,rendered:rendered.length};
  if(dir==='top')scroller.scrollTop=0;
  else if(dir==='down'){
    const step=Math.max(260,Math.round((scroller.clientHeight||600)*0.85));
    scroller.scrollTop=Math.min(scroller.scrollHeight||0,(scroller.scrollTop||0)+step);
    try{scroller.dispatchEvent(new Event('scroll',{bubbles:true}));}catch(_){}
  }
  return {opened:false,scroller:true,scrollTop:Math.round(scroller.scrollTop||0),
    scrollHeight:Math.round(scroller.scrollHeight||0),clientHeight:Math.round(scroller.clientHeight||0),
    items:all.length,rendered:rendered.length};
})`;

/**
 * 点开折叠的楼中楼。
 *
 * 目标是一条「回复」时，它常被收在「展开 N 条回复」后面 —— 这种情况下
 * commentProbe 只会一直回 comment_not_found，看着像「评论被删了」。
 * 这里只点文案确实是展开的按钮，不碰任何写入口。
 */
const EXPAND_REPLIES_JS = `(() => {
  const expanders = Array.from(document.querySelectorAll('button,[role="button"],span,div'))
    .filter(el => el.offsetParent && /展开\\s*(?:\\d+\\s*条)?\\s*(?:回复|评论)/.test(
      String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()))
    .slice(0, 40);
  expanders.forEach(el => { try { el.click(); } catch (_) {} });
  return expanders.length;
})`;

function commentDiag(target) {
  return `(() => { try {
    const expected = ${JSON.stringify(target)};
    const rows = Array.from(document.querySelectorAll('[data-e2e="comment-item"]'));
    const norm = v => String(v || '').normalize('NFKC').replace(/[\\u200b\\u200e\\u200f\\u2060\\ufeff]/g, '').replace(/\\s+/g, ' ').trim();
    const list = document.querySelector('[data-e2e="comment-list"]');
    const lr = list && list.getBoundingClientRect ? list.getBoundingClientRect() : null;
    let scroller = null;
    for (let p = (list || rows[0]) && (list || rows[0]).parentElement; p && p !== document.body; p = p.parentElement) {
      const r = p.getBoundingClientRect();
      if (r.width > 8 && r.height > 120 && p.scrollHeight > p.clientHeight + 20) {
        const s = getComputedStyle(p);
        if (/(auto|scroll)/.test(String(s.overflowY || ''))) { scroller = p; break; }
      }
    }
    const one = row => {
      const own = s => Array.from(row.querySelectorAll(s)).filter(e => e.closest('[data-e2e="comment-item"]') === row);
      const markers = own('[id^="tooltip_"]').map(e => String(e.id || ''));
      const names = own('[data-e2e="comment-username-1"], a[href*="/user/"], span[class*="name"]').map(e => norm(e.innerText).replace(/^@+/, ''));
      const info = own('.comment-item-info-wrap')[0];
      const bodyEl = (info && info.nextElementSibling) || own('[data-e2e="comment-level-1"], [class*="comment-content"], [class*="CommentContent"]')[0];
      const text = String(row.innerText || '');
      const lines = text.split('\\n').map(s => s.trim()).filter(Boolean);
      const rect = row.getBoundingClientRect();
      return {
        id: markers[0] || '',
        idMatch: markers.includes('tooltip_' + expected.commentId),
        names,
        textLen: norm(text).length,
        textHead: norm(text).slice(0, 40),
        bodyLen: bodyEl ? norm(bodyEl.innerText).length : 0,
        bodyHead: bodyEl ? norm(bodyEl.innerText).slice(0, 40) : '',
        lines: lines.slice(0, 4).map(l => l.slice(0, 30)),
        visible: rect.width > 8 && rect.height > 8 && rect.bottom > 0 && rect.top < (window.innerHeight || 900),
        top: Math.round(rect.top),
      };
    };
    return JSON.stringify({
      url: String(location.href || '').slice(0, 120), visibility: document.visibilityState,
      items: rows.length, rendered: rows.filter(e => String(e.innerText || '').trim().length > 2).length,
      listW: lr ? Math.round(lr.width) : 0, listH: lr ? Math.round(lr.height) : 0,
      scroller: scroller ? { top: Math.round(scroller.scrollTop), height: Math.round(scroller.scrollHeight), client: Math.round(scroller.clientHeight), cls: String(scroller.className || '').slice(0, 40) } : null,
      rows: rows.slice(0, 6).map(one),
    });
  } catch (e) { return JSON.stringify({ error: String((e && e.message) || e).slice(0, 120) }); } })()`;
}

async function executeCommentLike(command, io, {active, identityMatches, claim, scope}) {
  const {videoIdOf}=require('./write-commands');
  const target={commentId:command.commentId,authorName:command.commentAuthor,content:command.text};
  if((target.commentId&&!/^\d{6,}$/.test(target.commentId))||!target.authorName||!target.content)
    return {ok:false,status:'skipped',code:'invalid_comment_target'};
  let submitted=false;
  const skip=code=>({ok:false,status:'skipped',code});
  try {
    if(!active()||!await identityMatches())return skip('stopped_or_identity_changed');
    // 必须在「页面可见」之后才找评论：隐藏窗口里抖音的评论列表不渲染
    // （真机实测：同一页 hidden 时探针恒 comment_not_found，可见后立刻找到）。
    io.phase?.('正在确认评论页可交互');
    if(!await require('./live-platform').ensureActable(io,scope))
      return skip('comment_page_not_visible');
    const probe=commentProbe(target);
    const trace=require('./diag-log').trace;
    // 评论区默认收起、虚拟列表懒加载：先确认面板真的展开并等首批评论渲染出文字，
    // 再沿真正可滚的评论容器一屏一屏往下翻（只等不滚 = 目标排在后面永远找不到）。
    const opened=await io.evaluate(READBACK_SEEK_JS+"('open')").catch(()=>null);
    await io.sleep(opened?.opened?1400:700);
    await io.evaluate(READBACK_SEEK_JS+"('top')").catch(()=>null);
    await io.sleep(400);
    let before;
    let expanded = 0;
    let lastSeek = null;
    for(let i=0;i<24;i++) {
      if(!active()||!await identityMatches())return skip('stopped_or_identity_changed');
      before=await io.evaluate(probe);
      if(before?.found||before?.reason!=='comment_not_found')break;
      // 前两轮先等骨架占位行渲染出文字（真机实测面板刚展开时先出现无字占位）。
      if(i<2){await io.sleep(550);continue;}
      if(i===2 || (i>2 && i%5===2)) {
        // 找了 3 屏还找不到，多半是回复被折叠在「展开 N 条回复」里：
        // 点开一轮再继续找（每次返回点了几个，便于区分「没有折叠」和「点了也没用」）。
        const n = await io.evaluate(EXPAND_REPLIES_JS).catch(()=>0);
        if(Number(n)>0) {
          expanded += Number(n);
          await io.sleep(550);
          continue;
        }
      }
      lastSeek=await io.evaluate(READBACK_SEEK_JS+"('down')").catch(()=>null);
      await io.sleep(i%2?260:480);
    }
    if(!before?.found) {
      // 只报「没找到」看不出是面板没开、列表没渲染，还是正文不匹配 —— 把现场写进壳日志（不截断）。
      const diag = await io.evaluate(commentDiag(target)).catch(() => null);
      if(diag) trace('comment-like-diag', JSON.stringify({
        target:{commentId:target.commentId||'',author:target.authorName,head:String(target.content).slice(0,24)},
        expanded,lastSeek,diag:String(diag).slice(0,2600)}));
      return skip(before?.reason||'comment_not_found');
    }
    if(before.already)return skip('already_liked');
    io.phase?.('已找到准确评论，正在核对页面可点击状态');
    if(!await require('./live-platform').ensureActable(io,scope))
      return skip('live_preview_not_ready');
    if(!active()||!await identityMatches())return skip('stopped_or_identity_changed');
    if(await io.evaluate(RECEIPT_HOOK)!==true)return skip('receipt_hook_unavailable');
    const seq=await io.evaluate('window.__commentLikeSeq || 0');
    const ready=await io.evaluate(probe);
    if(!ready?.found||ready.already||!active()||!await identityMatches())return skip('comment_changed_before_click');
    if(!claim())return skip('acceptance_attempt_consumed');
    submitted=true;
    io.phase?.('正在提交一次点赞并核对平台回执');
    await io.click(ready.x,ready.y);
    let stable=0;
    for(let i=0;i<12;i++) {
      if(!active()||!await identityMatches())return {ok:false,status:'uncertain',code:'stopped_or_identity_changed_after_click'};
      const after=await io.evaluate(probe);
      const receipts=await io.evaluate('(window.__commentLikeReceipts||[]).filter(e=>e.seq>'+Number(seq)+')');
      const status=receiptStatus(receipts,{commentId:command.commentId,videoId:videoIdOf(command.videoUrl)});
      stable=after?.found&&after.already?stable+1:0;
      if(status==='sent_fail'&&stable===0)return {ok:false,status:'sent_fail',code:'comment_like_declined'};
      if(status==='sent_ok'&&stable>=2) {
        io.phase?.('已收到平台回执，且当前页面连续确认目标评论已点赞');
        return {ok:true,status:'sent_ok',code:'comment_like_receipt_and_state_verified'};
      }
      await io.sleep(400);
    }
    return {ok:false,status:'uncertain',code:'comment_like_not_confirmed'};
  } catch(_) {
    return {ok:false,status:submitted?'uncertain':'skipped',code:submitted?'comment_like_outcome_unknown':'comment_like_preparation_failed'};
  }
}

module.exports={commentProbe,READBACK_SEEK_JS,EXPAND_REPLIES_JS,commentDiag,RECEIPT_HOOK,receiptStatus,executeCommentLike};

"use strict";
// Read-only probes. Missing metadata stays null so enabled filters fail closed.
function parseCompactPublishDate(value) {
  const match = String(value || "").match(/(?:于|发布于)\s*(20\d{2})(\d{2})(\d{2})\s*(?:发布|在抖音)/);
  if (!match) return "";
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() + 1 !== Number(month)
      || date.getUTCDate() !== Number(day)) return "";
  return `${year}-${month}-${day}`;
}

function feedElementVisible(element, centerOnly = false) {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle?.(element);
  const top = centerOnly ? window.innerHeight * 0.35 : 0;
  const bottom = centerOnly ? window.innerHeight * 0.65 : window.innerHeight;
  return rect.width > 0 && rect.height > 0 &&
    rect.right > 0 && rect.left < window.innerWidth &&
    rect.bottom > top && rect.top < bottom &&
    (!style || style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0");
}

function verificationVisible(element) {
  const rect = element.getBoundingClientRect();
  if (!(rect.width > 20 && rect.height > 20 && rect.right > 0 && rect.left < window.innerWidth &&
    rect.bottom > 0 && rect.top < window.innerHeight)) return false;
  for (let current = element; current && current !== document.documentElement; current = current.parentElement) {
    const style = window.getComputedStyle?.(current);
    if (style && (style.display === "none" || style.visibility === "hidden" ||
      style.visibility === "collapse" || Number(style.opacity || 1) <= 0.05)) return false;
  }
  return true;
}

const FIND_LIVE_FEED_JS = `Array.from(document.querySelectorAll('[data-e2e="feed-live"]'))
  .find(element => (${feedElementVisible.toString()})(element, true))`;
const CLICK_FEED_NEXT_JS = `(() => {
  const next = Array.from(document.querySelectorAll('[data-e2e="video-switch-next-arrow"]'))
    .find(element => (${feedElementVisible.toString()})(element) &&
      !element.disabled && element.getAttribute('aria-disabled') !== 'true');
  if (!next) return false;
  next.click();
  return true;
})()`;

// 抖音视频详情（点封面 / 点「下一个」进来的浮层）是「上一条 / 当前 / 下一条」
// 三段竖排的滑动容器：上一条已经不播、下一条还没播，但它们的标题、点赞数全在
// 同一个文档里。全页 querySelector 会把邻条的数据读串（真机 2026-11-19：
// 屏幕上播的是 TaroBird，document 里第一个 video-desc 却是上一条 ZCode 的）。
// 所以统一先定位「屏幕中间那条播放器」，再从它所在的 panel（类名 video_<id>）
// 里读标题与计数；panel 认不出来时才退回全页 + 地址。
const STAGE_JS = `
  const vh = window.innerHeight || 900;
  let stage = null;
  for (const v of document.querySelectorAll('video')) {
    const r = v.getBoundingClientRect();
    if (r.height > 60 && r.top < vh * 0.7 && r.top + r.height > vh * 0.3) { stage = v; break; }
  }
  let panel = null, panelId = '', feedId = '';
  if (stage) {
    let el = stage;
    for (let d = 0; el && d < 12; d++, el = el.parentElement) {
      const cls = String(el.className && (el.className.baseVal || el.className) || '');
      const m = /video[_-]([0-9]{6,})/.exec(cls);
      const attrs = ['data-e2e-vid','data-video-id','data-aweme-id','aweme-id','data-id'];
      const attrId = attrs.map(name => String(el.getAttribute?.(name) || ''))
        .find(value => /^[0-9]{6,}$/.test(value));
      if (m || attrId) {
        panelId = (m && m[1]) || attrId;
        panel = el;
        break;
      }
      if (!feedId && el.querySelectorAll) {
        const links = Array.from(el.querySelectorAll('a[href*="/video/"]'));
        const link = links.map(a => /\\/video\\/([0-9]{6,})/.exec(String(a.href || a.getAttribute('href') || '')))
          .find(Boolean);
        if (link) {
          feedId = link[1];
          panel = el;
          break;
        }
      }
    }
  }
  const pathStr = String(location.pathname || '');
  const at = pathStr.indexOf('/video/');
  const urlId = at >= 0 ? String(pathStr.slice(at + 7).split('/')[0] || '') : '';
`;

const VIDEO_METADATA_JS = `(() => {
${STAGE_JS}
  // 2026-12-27：搜索结果浮层的播放器一旦播完会自动播下一条（页面身份随即变成别的视频），
  // 停留/读评论中途核对就判「未能核对目标视频」并整条跳过。给当前画面里这条视频上循环，
  // 让它播完从头重播而不是自动切走。
  if(stage){try{stage.loop=true;}catch(_){}}
  const video = stage || document.querySelector('video');
  const scope = panel || document;
  const text=s=>scope.querySelector(s)?.textContent?.trim()||'';
  // 标题不能只认一个选择器：真机实测有的视频页没有 data-e2e="video-desc"
  // （详情层是另一种布局），页面明明打开了、地址也核对上了，标题却是空字符串，
  // 后端只能记「未读到视频标题」并跳过 —— 用户看到的却是「筛选/AI 把它判掉了」。
  // 这里按「越贴近视频正文越优先」的顺序退让，并回报标题来自哪里。
  const TITLE_SELECTORS=['[data-e2e="video-desc"]','[data-e2e="detail-video-desc"]',
    '[data-e2e="video-title"]','h1'];
  let title='',titleSource='';
  for(const sel of TITLE_SELECTORS){
    const t=text(sel);
    if(t){title=t;titleSource=sel;break;}
  }
  if(!title){
    const meta=document.querySelector('meta[property="og:title"]')?.getAttribute('content')
      ||document.querySelector('meta[name="description"]')?.getAttribute('content')||'';
    const t=String(meta).trim();
    if(t){title=t.slice(0,200);titleSource='meta';}
  }
  const time=scope.querySelector('time[datetime]');
  let publishedText=text('[data-e2e="video-publish-time"]');
  if(!publishedText && !time?.getAttribute('datetime')){
    // Accept ordinary info-panel dates and Douyin's explicit compact phrasing
    // ("于20261029发布在抖音"). Do not treat arbitrary caption dates as publish time.
    const probes=[
      String(scope.querySelector('[data-e2e="video-info"]')?.innerText||'').slice(0,500),
      String(scope.innerText||'').slice(0,1200),
      String(document.querySelector('meta[property="og:title"]')?.getAttribute('content')||'').slice(0,500),
      String(document.title||'').slice(0,500),
    ];
    for(let i=0;i<probes.length;i++){
      const probe=probes[i];
      const compact=(${parseCompactPublishDate.toString()})(probe);
      if(compact){publishedText=compact;break;}
      if(i>0)continue;
      const m=probe.match(/(\\d{4}年\\d{1,2}月\\d{1,2}日|\\d{1,2}月\\d{1,2}日|\\d+\\s*(?:分钟|小时|天|周|个月|年)前|刚刚)/)
        ||probe.match(/(\\d{4}-\\d{1,2}-\\d{1,2})/)
        ||probe.match(/(\\d{1,2}-\\d{1,2})/);
      if(m){publishedText=m[1];break;}
    }
  }
  const count=s=>{const el=scope.querySelector(s);return el?.getAttribute('data-count')||el?.textContent?.trim()||null;};
  // 视频页改版后 data-e2e 计数经常整块消失（只剩图标+数字），此时按 aria-label
  // 上的「点赞 1.2万」兜底。拿不到就返回 null —— 阈值判定会如实写「平台未提供指标」，
  // 不会拿 0 当成绩把视频全跳过。
  const ariaStats=()=>{
    const out={};
    const num=/[0-9]+(?:\.[0-9]+)?[万亿wW]?/;
    for(const el of scope.querySelectorAll('[aria-label]')){
      const label=el.getAttribute('aria-label')||'';
      const m=label.match(num);
      if(!m) continue;
      if(!out.likeCount&&/点赞|喜欢|赞/.test(label)) out.likeCount=m[0];
      else if(!out.commentCount&&/评论/.test(label)) out.commentCount=m[0];
      else if(!out.collectCount&&/收藏/.test(label)) out.collectCount=m[0];
      else if(!out.shareCount&&/分享|转发/.test(label)) out.shareCount=m[0];
    }
    return out;
  };
  const stats=ariaStats();
  return {
    url:location.href,videoId:panelId||feedId||urlId,title,titleSource,
    description:title.slice(0,500),
    author:text('[data-e2e="user-name"]'),
    publishedAt:time?.getAttribute('datetime')||null,
    publishedText:publishedText,
    likeCount:count('[data-e2e="like-count"]')||stats.likeCount||null,
    commentCount:count('[data-e2e="comment-count"]')||stats.commentCount||null,
    collectCount:count('[data-e2e="collect-count"]')||stats.collectCount||null,
    shareCount:count('[data-e2e="share-count"]')||stats.shareCount||null,
    duration:video&&Number.isFinite(video.duration)?video.duration:null,
    playing:!!stage&&!stage.paused&&stage.readyState>=2,currentTime:stage?.currentTime||0,
    ended:!!stage?.ended,readyState:stage?.readyState||0,mediaError:stage?.error?.code||null,
    loginWall:!!document.querySelector('#login-pannel,[data-e2e="login-guide"],.login-mask'),
    verify:Array.from(document.querySelectorAll('#captcha_container,[data-e2e="verify-dialog"]'))
      .some(element => (${verificationVisible.toString()})(element))||/^(?:(?:抖音|douyin)\s*[-_|:：]?\s*)?(?:安全验证|滑动验证|行为验证|验证码|captcha|security verification)(?:\s*[-_|:：]\s*(?:抖音|douyin))?$/i.test(String(document.title||'').trim())
  };
})()`;

// 当前画面里正在播的那条视频（同 STAGE_JS 口径）：切视频时抖音不改地址，
// 只认 location.href 会把「已经切到下一条」误判成「还停在原来那条」，
// 于是又整页加载一遍 —— 用户看到的就是同一个视频反复加载。
const VIDEO_STATE_JS = `(() => {
${STAGE_JS}
  const activeFeed = document.querySelector('[data-e2e="feed-active-video"]');
  const liveFeed = ${FIND_LIVE_FEED_JS};
  const liveRoom = /(^|\\.)live\\.douyin\\.com$/i.test(location.hostname)
    || /\\/(?:live|webcast)(?:\\/|$)/i.test(location.pathname);
  const activeFeedId = String(activeFeed && activeFeed.getAttribute('data-e2e-vid') || '');
  const arrow = document.querySelector('[data-e2e="video-switch-next-arrow"]');
  const panelScope = panel || document.body || document;
  const desc = panelScope.querySelector('[data-e2e="video-desc"]')
    || Array.from(document.querySelectorAll('[data-e2e="video-desc"]')).find(e => {
         const r = e.getBoundingClientRect();
         return r.width > 0 && r.height > 0 && r.top < vh && r.bottom > 0;
       });
  const author = panelScope.querySelector('[data-e2e="video-author-name"], [data-e2e="user-name"]');
  // 浮层关闭后 video 节点还留在文档里（宽高 0 / 被推到视口外）：
  // stageShown=false 用来区分「真的停在这条视频上」和「只剩残留 DOM」。
  const stageShown = (() => {
    if (!stage) return false;
    const r = stage.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    return r.width > 40 && r.height > 40 && r.right > 0 && r.left < vw - 4;
  })();
  const adText = String(panelScope.innerText || '') + ' ' +
    Array.from(document.querySelectorAll('[data-e2e="video-info"]'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8 && r.top < vh && r.bottom > 0;
      }).map(el => String(el.innerText || '')).join(' ');
  const hasAdDisclosure = /(?:^|[\\s·])(?:广告|赞助|商业推广|品牌合作|推广内容)(?:$|[\\s·])/i.test(adText);
  const hasPromoCta = /查看详情|立即咨询|预约咨询|马上预约/.test(adText);
  const hasCommercialCue = /已有.{0,18}(?:用户|客户|人).{0,12}(?:咨询|预约)|(?:卖房|买房|租房|优惠|折扣|下单|购买|招商|加盟|留资)/.test(adText);
  return {
    // 信息流直播卡片可能沿用上一条 /video/ 地址；可见信息流/直播页上没有 feed 编号时，
    // 不回退到旧 URL，否则会把直播卡片误认成仍在旧视频页。
    id: liveFeed || liveRoom ? '' : panelId || (activeFeed ? activeFeedId : feedId || urlId),
    domId: panelId || feedId, urlId,
    url: location.href,
    immersiveFeed: !!(activeFeed || liveFeed),
    liveFeed: !!liveFeed,
    liveRoom,
    hasArrow: !!arrow,
    stageShown,
    title: String((desc && desc.innerText) || '').slice(0, 120),
    author: String((author && author.innerText) || '').slice(0, 60),
    // Strong disclosure labels always qualify. Without one, require both a CTA
    // and commercial copy in this video's visible panel to avoid skipping organic videos.
    isAd: hasAdDisclosure || (hasPromoCta && hasCommercialCue),
    // 发布时间（相对文案）：浮层的 video-info 行常带「3天前」；单遍式靠它做
    // 开屏快判（时间窗筛选），丢了它每条视频都要等 AI 才能筛。
    publishedText: (() => {
      const dedicated = panelScope.querySelector('[data-e2e="video-publish-time"]');
      const timeNode = panelScope.querySelector('time[datetime]');
      if (dedicated && String(dedicated.innerText || dedicated.textContent || '').trim())
        return String(dedicated.innerText || dedicated.textContent).trim();
      if (timeNode && String(timeNode.getAttribute('datetime') || '').trim())
        return String(timeNode.getAttribute('datetime')).trim();
      const info = panelScope.querySelector('[data-e2e="video-info"]');
      const text = String((info && info.innerText) || '');
      const m = text.match(/\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\d+\s*(?:分钟|小时|天|周|个月|年)前|刚刚/)
        || text.match(/\d{4}-\d{1,2}-\d{1,2}/)
        || text.match(/\d{1,2}-\d{1,2}/);
      return m ? m[0] : '';
    })(),
    description: String((desc && desc.innerText) || '').slice(0, 500),
    paused: stage ? !!stage.paused : null,
    verify: Array.from(document.querySelectorAll('#captcha_container,[data-e2e="verify-dialog"]'))
      .some(element => (${verificationVisible.toString()})(element)),
  };
})()`;

// 详情浮层（点封面 / 点「下一个」进来的那种）评论面板默认是收起的：不点评论图标，
// 页面上既没有 comment-list 也没有 comment-item，读到 0 条。视频页则默认展开。
// 这里只回报「开没开 + 该点哪儿」——真实点击必须由主进程 sendInputEvent 完成，
// 脚本里的 element.click() 会被抖音的 React 事件层直接忽略（真机实测）。
const COMMENT_OPEN_JS = `(() => {
${STAGE_JS}
  const vw = window.innerWidth || 1280;
  const visible = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    // 必须整块落在视口里：只判 top < vh 会选中「在视口上方」的图标
    // （真机实测取到 y=-305，点出去什么也没点到，面板一直不开）。
    return r.width > 8 && r.height > 8 && r.right > 0 && r.left < vw - 4 &&
           r.top < vh - 4 && r.bottom > 0;
  };
  const scope = panel || document.body || document;
  const list = document.querySelector('[data-e2e="comment-list"]');
  const items = Array.from(scope.querySelectorAll('[data-e2e="comment-item"]'));
  const shownItems = items.filter(visible).length;
  const scopeText = String(scope.innerText || '');
  const icons = Array.from(document.querySelectorAll('[data-e2e="feed-comment-icon"]')).filter(visible);
  const icon = icons[0];
  const toggle = icon ? (() => {
    const r = icon.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })() : null;
  // 两种布局要分开判：
  //  - 详情浮层：评论在右侧窄栏（~336px），收起时 item 可见数为 0，必须点图标；
  //  - 独立视频页：评论区常驻在视频下方（真机实测 top=920 > 视口 900），
  //    列表宽 880、内容在视口外 —— 这时「可见数为 0」不代表没打开。
  const listWide = !!(list && list.getBoundingClientRect().width > 500);
  const emptyLabel = /暂无评论|没有评论|还没有评论|快来.*评论/.test(scopeText);
  const zeroCommentCount = /(?:全部评论|评论)\\s*[（(]\\s*0\\s*[）)]/.test(scopeText);
  const emptyState = !!(list && visible(list) && items.length === 0) ||
    (emptyLabel && zeroCommentCount) ||
    Array.from(scope.querySelectorAll('[data-e2e*="comment-empty"], [class*="comment-empty"]'))
      .some(el => visible(el) && /暂无评论|没有评论|还没有评论|快来.*评论/.test(String(el.innerText || el.textContent || '')));
  // 浮层关掉之后评论区 DOM 还留在文档里（宽度 0 / 被推到视口外，真机实测
  // comment-list 宽 23px、left 正好等于视口宽度）。只数 DOM 条数会误判
  // 「已经打开」→ 跳过点击 → 后面读到 0 条，用户看到的就是「评论一条没读到」。
  if (shownItems > 0 || (listWide && items.length > 0) || emptyState) {
    return { open: true, empty: emptyState, items: items.length, visibleItems: shownItems, listWide, toggle };
  }
  if (!icon) {
    const anyIcons = document.querySelectorAll('[data-e2e="feed-comment-icon"]').length;
    return { open: false, items: items.length, visibleItems: shownItems, click: null,
      note: items.length ? 'stale-comment-dom' : (anyIcons ? 'icon-offscreen' : 'comment-icon-missing'),
      listShown: visible(list) };
  }
  return { open: false, items: items.length, visibleItems: shownItems,
           click: toggle };
})()`;

function verifiedPage(page,url) {
  const id=value=>/\/video\/(\d{6,})/.exec(String(value||''))?.[1];
  if(!page||page.loginWall||page.verify)return false;
  const target=id(url);
  if(!target)return false;
  // 页面身份：画面里正在播的那条优先（详情浮层不改地址），没有再退回地址。
  return (String(page.videoId||'')||String(id(page.url)||''))===target;
}

function playVideoScript(url) {
  const target=/\/video\/(\d{6,})/.exec(String(url||''))?.[1]||'';
  return `(async () => {
${STAGE_JS}
    if(document.querySelector('#captcha_container,[data-e2e="verify-dialog"],#login-pannel,[data-e2e="login-guide"],.login-mask'))return {ok:false};
    if(!stage || !${JSON.stringify(target)} || (panelId||feedId||urlId)!==${JSON.stringify(target)})return {ok:false};
    try { stage.loop = true; } catch (_) {}
    try { await stage.play(); return {ok:true}; } catch (_) { return {ok:false}; }
  })()`;
}

async function watchVideoPlayback(io,url,seconds) {
  let item=await io.evaluate(VIDEO_METADATA_JS),watchedMs=0,recoveries=0,stalled=0;
  let lastGood=verifiedPage(item,url)?item:null,misses=0;
  const targetMs=seconds*1000;
  const failure=()=>({ok:false,code:'video_playback_unconfirmed',error:'未确认目标视频正在播放（已尝试恢复当前视频）',
    diag:{recoveries,watchedSeconds:Math.floor(watchedMs/1000),playing:!!item?.playing,
      readyState:item?.readyState||0,ended:!!item?.ended,mediaError:item?.mediaError||null}});
  // 目标视频播完那一刻，抖音搜索结果浮层会自动播下一条，画面身份随即变成别的视频。
  // 只要失去身份前最后确认的仍是目标、且已经播到片尾，就视为停留完成，不再误判
  // 「未能核对目标视频」把整条视频跳过（2026-12-27 真机：短于停留时长的视频几乎必挂）。
  const targetFinished=it=>!!it&&(it.ended===true||(Number(it.duration)>0&&
    Number(it.currentTime)>=Number(it.duration)-1));
  while(true){
    if(io.stopped())return {ok:false,stopped:true,error:'视频停留已停止'};
    if(item?.verify){
      if(typeof io.waitForVerification!=='function')
        return {ok:false,needVerify:true,error:'视频页需要人工验证'};
      const resumed=await io.waitForVerification(item);
      if(!resumed?.ok)return {ok:false,stopped:!!resumed?.stopped,error:'视频页验证等待已结束'};
      item=resumed.item;
      continue;
    }
    if(item?.loginWall)return {ok:false,code:'login_required',error:'账号未登录'};
    if(!verifiedPage(item,url)){
      if(targetFinished(lastGood))
        return {ok:true,item:lastGood,diag:{recoveries,
          watchedSeconds:Math.max(Math.floor(watchedMs/1000),Math.floor(Number(lastGood.duration)||0)),
          autoAdvanced:true}};
      // 身份抖动（浮层重排、自动切到下一条前的过渡帧）先重读几次，确认真的不是目标才判失败
      if(++misses<=3){await io.sleep(300);item=await io.evaluate(VIDEO_METADATA_JS);continue;}
      return {ok:false,error:'未能核对目标视频'};
    }
    lastGood=item;misses=0;
    if(watchedMs>=targetMs && (item.playing||item.ended))
      return {ok:true,item,diag:{recoveries,watchedSeconds:Math.floor(watchedMs/1000)}};
    if(!item.playing || stalled>=2){
      if(recoveries>=3)return failure();
      recoveries++;
      await io.evaluate(playVideoScript(url));
      await io.sleep(500);
      item=await io.evaluate(VIDEO_METADATA_JS);
      stalled=0;
      continue;
    }
    const before=Number(item.currentTime),began=io.now();
    await io.sleep(Math.min(1000,Math.max(100,targetMs-watchedMs)));
    item=await io.evaluate(VIDEO_METADATA_JS);
    const after=Number(item?.currentTime);
    const progressed=Number.isFinite(before)&&Number.isFinite(after)&&Math.abs(after-before)>0.01;
    if(verifiedPage(item,url) && progressed && (item.playing||item.ended)){
      watchedMs+=Math.min(1000,Math.max(0,io.now()-began));
      stalled=0;
    }else stalled++;
  }
}
module.exports={VIDEO_METADATA_JS,VIDEO_STATE_JS,COMMENT_OPEN_JS,FIND_LIVE_FEED_JS,CLICK_FEED_NEXT_JS,verifiedPage,verificationVisible,
  parseCompactPublishDate,playVideoScript,watchVideoPlayback};

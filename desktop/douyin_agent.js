/**
 * 真机采集执行器（跑在桌面壳主进程）
 *
 * 为什么必须在壳里做
 * ----------------
 * 采集要读的是**已登录账号**看到的评论，登录态存在 Electron 的 session 里。
 * 后端（Python）碰不到 DOM，所以由后端下发指令、壳执行并把结果回传：
 *   GET  /desktop/command  ← 取一条指令（keyword / videoMax）
 *   POST /desktop/result   → 回传 comments + stats + 诊断
 *
 * 本版能力与边界
 * --------------
 * 指令类型：
 *   collect-comments   搜索关键词 → 逐个视频读评论（评论获客）
 *   search-videos      搜索关键词 → 视频 + 作者（线索采集）
 *   read-comments      指定视频 → 当前评论（监控）
 *   read-author-works  作者主页 → 最近作品（监听主播）
 *   warmup-watch       推荐页真实浏览（滚动/停留），点赞按配额且只点未赞的（养号）
 * 采集指令只读；互动须通过已确认清单及签名范围，始终由用户完成登录。
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { BrowserWindow, WebContentsView, View, net, session } = require("electron");
const { createWorkerSurface } = require("./worker-surface");
const { resolvePartition } = require("./session-partition");
const { classifyDiggReceipts } = require("./write-commands");
const { rejectLiveAction } = require("./action-executor");
const { parseCompactPublishDate, verificationVisible, FIND_LIVE_FEED_JS, CLICK_FEED_NEXT_JS } = require("./leadgen-read");

const BASE = "http://127.0.0.1:8899";
const POLL_MS = 1200;
const VISIBLE_VERIFICATION_JS = `Array.from(document.querySelectorAll('#captcha_container,[data-e2e="verify-dialog"]'))
  .some(el => (${verificationVisible.toString()})(el))`;

// 实例标识：后端按它分开统计取指令次数。多开时能立刻看出
// 「指令被另一个实例拿走了」，而不是对着持续增长的轮询数误判成正常。
const AGENT_ID = "shell-" + process.pid + "-" + Date.now().toString(36).slice(-4);

let timer = null;
// 并发执行模型（2026-11-18）：同一账号的常驻窗口一次只跑一条指令（同账号
// 串行）；不同账号的窗口互不干扰（跨账号并行，吞评检测「所选账号同时运行」
// 依赖它）。inflightAccounts 记账「哪个账号正在跑」。后端派发时同样按账号
// 过滤，这里再加一道防线：万一两边判断有时间差，指令经 /desktop/command-requeue
// 放回队列，不丢、不假成功。
const MAX_PARALLEL = Math.max(1, Math.min(6, Number(process.env.ELECTRON_MAX_PARALLEL_COMMANDS) || 4));
const inflightAccounts = new Set();
let polling = false;
// 当前正在执行的采集视图集合。
// 为什么用集合而不是单个变量：多账号可以并行跑，A 跑完把共享变量清空会让
// B 的循环误判成「已被停止」。stop() 时整体 clear() 即可中断所有账号。
const liveViews = new Set();
// 按账号、视频和动作记录已发出的点击，已确认与待确认均不重复提交。
const warmupAttempted = new Set();

/* --------------------------------------------------------------- 诊断日志 */
/**
 * 埋点写到文件里（_verify/agent.log）。
 * 为什么不只靠 console：主进程的 stdout 在被打包/重定向时可能拿不到，
 * 排查「指令取走了但没回执」这类问题时，光看后端 side 只会看到 results=0，
 * 分不清是壳没收到、页面没执行、还是回传失败。文件日志一路留下才定得了位。
 */
// 实现搬到 diag-log.js：写动作（关注/私信/点赞）的现场诊断要写同一个文件，
// 而它们不该反过来 require 这个十几万行的采集模块。
const { trace, LOG_FILE } = require("./diag-log");

/**
 * 采集窗口全程不主动弹。
 *
 * 为什么：无人值守时段（排期）突然弹出抖音窗口，会打断用户正在做的事，
 * 而且窗口一旦被看见，用户很容易顺手关掉——那会连带毁掉采集。
 * 需要人工处理（验证码）时只发通知，由用户在托盘里自己决定要不要看。
 */
let noticeHandler = null;
function onNotice(cb) {
  noticeHandler = typeof cb === "function" ? cb : null;
}
function notify(title, content) {
  trace("[通知]", title, "|", content);
  if (!noticeHandler) return;
  try { noticeHandler({ title: title, content: content }); } catch (e) { /* 通知失败不影响采集 */ }
}

/* --------------------------------------------------------------- HTTP 小工具 */
/**
 * 直连 session。
 *
 * 本机有个透明代理（HTTP_PROXY=127.0.0.1:49626）。Chromium 网络栈默认可能把
 * 127.0.0.1:8899 也交给代理，所以显式给一个 mode:"direct" 的独立 session，
 * 只用于访问本机桥接。不共享 cookie，也不落缓存。
 */
let directSession = null;
function getDirectSession() {
  if (directSession) return directSession;
  directSession = session.fromPartition("bridge-direct", { cache: false });
  try { directSession.setProxy({ mode: "direct" }); } catch (e) { trace("设置直连失败:", (e && e.message) || e); }
  return directSession;
}

/** 走 Chromium 网络栈发请求（Electron 的 net 模块） */
function requestViaNet(method, urlPath, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    let settled = false;
    let timer = null;
    let clientReq = null;
    const done = (v, why) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // 超时后必须 abort：Chromium 的请求不会自己结束，socket 挂着不放，
      // 后端会为这条连接占一个读取线程。壳每 1.2s 泄漏一条，几分钟就能把
      // 后端线程池占满 —— 那时连 /bridge-info 都超时，看起来像后端挂了。
      if (why) {
        try { clientReq && clientReq.abort(); } catch (e) { /* 已结束 */ }
        trace("net 失败:", method, urlPath, why);
      }
      resolve(v);
    };
    try {
      const req = net.request({
        method,
        url: BASE + urlPath,
        session: getDirectSession(),
        useSessionCookies: false,
      });
      clientReq = req;
      if (data) {
        req.setHeader("Content-Type", "application/json");
        // 不要自己设 Content-Length：Chromium 侧会自己算，手设会直接
        // 报 net::ERR_INVALID_ARGUMENT，POST 全部失败（GET 不受影响）。
      }
      req.on("response", (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try { done(JSON.parse(raw || "{}")); }
          catch (e) { done({}, "响应非 JSON"); }
        });
        res.on("error", (e) => done({}, (e && e.message) || "response-error"));
      });
      req.on("error", (e) => done({}, (e && e.message) || "request-error"));
      req.on("abort", () => done({}, "aborted"));
      // 本机请求正常是几毫秒级；3.5s 已经是非常宽松的上限。
      // 不要设太长：一个卡住的 tick 会占住轮询，期间后端下发的指令全排不上。
      timer = setTimeout(() => done({}, "timeout-3.5s"), 3500);
      if (data) req.write(data);
      req.end();
    } catch (e) {
      done({}, "throw:" + ((e && e.message) || e));
    }
  });
}

/** 走 Node 原生 http（兜底路径） */
function requestViaNodeHttp(method, urlPath, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      BASE + urlPath,
      {
        method,
        agent: false, // 不复用连接：uvicorn keep-alive 到期先关，复用会吃 RST
        headers: data
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }
          : { Connection: "close" },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try { resolve(JSON.parse(raw || "{}")); }
          catch (e) { resolve({}); }
        });
      }
    );
    req.on("error", (e) => {
      trace("node-http 失败:", method, urlPath, (e && e.code) || (e && e.message) || e);
      resolve({});
    });
    req.setTimeout(2500, () => {
      trace("node-http 超时:", method, urlPath);
      req.destroy();
      resolve({});
    });
    if (data) req.write(data);
    req.end();
  });
}

/**
 * 发本机请求：先 Chromium 栈，失败再退回 Node 原生。
 *
 * 为什么不能只用 Node 的 http：壳里一旦打开抖音页面（采集窗口），主进程的
 * Node socket 就收不到本机后端的响应了 —— 实测同一时刻 curl 往返 24ms、后端
 * 也回了 200，但壳这边 8s 都等不到 data，只能 destroy 掉吃 ECONNRESET。
 * 结果就是「指令被取走、轮询数照涨、后端 results 永远是 0」。
 * Chromium 网络栈与页面同栈，压力下仍然稳定，所以让它做首选；Node http 留作兜底。
 */
async function request(method, urlPath, body) {
  const res = await requestViaNet(method, urlPath, body);
  if (res && Object.keys(res).length > 0) return res;
  // net 没拿到东西（或后端真返回空对象），换条路再试一次
  return requestViaNodeHttp(method, urlPath, body);
}

/* ------------------------------------------------------------------ 页面脚本 */
/** 搜索结果页：收集视频链接（滚动加载更多） */
const SEARCH_EXTRACT_JS = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const seen = new Set();
  const out = [];
  const grab = () => {
    document.querySelectorAll('a[href*="/video/"]').forEach(a => {
      const href = a.href || '';
      const m = /\\/video\\/(\\d{6,})/.exec(href);
      if (m && !seen.has(m[1])) {
        seen.add(m[1]);
        const wrap = a.closest('li') || a.parentElement;
        const title = (wrap && (wrap.innerText || '')).replace(/\\s+/g, ' ').trim().slice(0, 80);
        out.push({ videoId: m[1], url: 'https://www.douyin.com/video/' + m[1], title });
      }
    });
  };
  grab();
  for (let i = 0; i < 5; i++) {
    window.scrollBy(0, window.innerHeight * 0.9);
    await sleep(900);
    grab();
    if (out.length >= 24) break;
  }
  let loginWall = !!document.querySelector('#login-pannel, [data-e2e="login-guide"], .login-mask');
  const bodyText = document.body.innerText || '';
  // 抖音新版登录浮层没有上面那些选择器（2026-11-14 真机实锤：文本是
  // 「登录后即可搜索更多精彩视频 / 扫码登录」，任务曾因此「正常完成」但 0 条）。
  // 文本特征兜底：登录引导话术 + 一条视频都没解析到才算登录墙。
  if (!loginWall && out.length === 0) {
    loginWall = /登录后即可搜索|扫码登录\\s*如何扫码|验证码登录\\s*密码登录/.test(bodyText.replace(/\\n+/g, ''));
  }
  const emptyHint = /暂无搜索结果|没找到|无结果/.test(bodyText);
  return { videos: out, loginWall, emptyHint, url: location.href };
})()`;

/** 视频详情页：展开并读取评论区 */
const COMMENT_EXTRACT_JS = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const diag = { selectors: {}, scrolled: 0, vis: document.visibilityState };
  const windowMinutes = __COMMENT_WINDOW_MINUTES__;
  const expandSubComments = __EXPAND_SUB_COMMENTS__;

  // 1) 仅在评论面板确实收起时才点图标。已展开的零评论面板再点一次会被关掉。
  const commentList = document.querySelector('[data-e2e="comment-list"]');
  const listRect = commentList && commentList.getBoundingClientRect();
  const listShown = !!(listRect && listRect.width > 100 && listRect.height > 20 &&
    listRect.right > 0 && listRect.left < (window.innerWidth || 1280));
  const visibleCommentItems = Array.from(document.querySelectorAll('[data-e2e="comment-item"]'))
    .some(el => { const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8 && r.right > 0 && r.left < (window.innerWidth || 1280); });
  const pageText = String(document.body && document.body.innerText || '');
  const emptyCommentPanel = /(?:全部评论|评论)\\s*[（(]\\s*0\\s*[）)]/.test(pageText) &&
    /暂无评论|没有评论|还没有评论/.test(pageText);
  const panelAlreadyOpen = listShown || visibleCommentItems || emptyCommentPanel;
  if (!panelAlreadyOpen) {
    const iconSelectors = [
      '[data-e2e="comment-icon"]',
      '[data-e2e="feed-comment-icon"]',
      'span[data-e2e*="comment"]'
    ];
    for (const sel of iconSelectors) {
      const el = document.querySelector(sel);
      if (el) { try { el.click(); diag.clickedIcon = sel; } catch (e) {} break; }
    }
    await sleep(1200);
  } else {
    diag.commentPanelAlreadyOpen = true;
  }

  if (expandSubComments) {
    const expanders = Array.from(document.querySelectorAll('button,[role="button"],span,div'))
      .filter(el => el.offsetParent && /展开\s*(?:\d+\s*条)?\s*(?:回复|评论)/.test(
        String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()))
      .slice(0, 40);
    for (const el of expanders) {
      try { el.click(); } catch (_) {}
    }
    if (expanders.length) await sleep(700);
    diag.expandedSubComments = expanders.length;
  }

  // 2) 找「真正会滚动」的容器，再增量往下滚，把懒加载的评论滚出来。
  //    2026-11-19 真机取证（video 7659638318140788003）：
  //      [data-e2e="comment-list"] 自身 scrollHeight === clientHeight（802/802），根本不可滚；
  //      真正滚动的是它的祖先 .route-scroll-container（scrollHeight 2452 → 6091）。
  //    旧写法把 scrollTop 设在这个不可滚节点上，二次再 size 到 scrollHeight 也是空转 ——
  //    首屏 6 条之后不再加载，用户在采集窗口里看到的就是「屏幕压根没往下滚」。
  //    增量滚动实测：6 → 16 → 26 → 34 → 37 条，滚到底才能读全。
  const listSelectors = [
    '[data-e2e="comment-list"]',
    '[data-e2e="comment-list-container"]',
    'div[class*="comment-list"]',
    'div[class*="CommentList"]'
  ];
  let list = null;
  for (const sel of listSelectors) {
    const el = document.querySelector(sel);
    diag.selectors[sel] = el ? (el.querySelectorAll('*').length) : 0;
    if (el && !list) list = el;
  }
  const canScroll = (el) => !!el && el.scrollHeight > el.clientHeight + 20;
  // 收起/关闭状态的评论区在文档里还占着节点，但宽高是 0 或被推到视口外。
  // 滚一个不可见的容器等于空转，还会让 diag 看起来「滚过了」。
  const shownBox = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8;
  };
  // 评论面板是右侧窄栏（真机 336px）。比它宽得多的一定是整页/外层滚动容器，
  // 滚那种容器会把详情浮层顶掉（实测浮层宽度直接变 0，评论再也读不到）。
  const panelWidth = (() => {
    const r = list ? list.getBoundingClientRect() : null;
    return r && r.width > 200 ? r.width : 620;
  })();
  // 独立视频页（评论区在视频下方、很宽）与详情浮层（右侧窄栏）的滚动目标不同
  const wideLayout = !!(list && list.getBoundingClientRect().width > 500);
  const isPanelScroller = el => {
    if (!shownBox(el) || !canScroll(el)) return false;
    const r = el.getBoundingClientRect();
    // 独立视频页评论区很宽（真机 880px），整页容器（1280）也算合法滚动目标；
    // 只有浮层窄栏才需要把「整页容器」排除掉，否则滚它会把浮层顶掉。
    if (wideLayout) return r.height > 120;
    return r.width <= Math.max(panelWidth + 40, 620) && r.height > 120;
  };
  const findScroller = () => {
    // 先向上找可滚祖先：评论面板的滚动条挂在列表外层容器上
    for (let p = list; p && p !== document.body; p = p.parentElement) {
      if (isPanelScroller(p)) return p;
    }
    // 再向下找：有的版本把滚动条放在列表内部的 wrapper 上
    if (list) {
      const inner = Array.from(list.querySelectorAll("*")).find(el => isPanelScroller(el));
      if (inner) return inner;
    }
    // 兜底：整页可滚才滚整页 —— 但详情浮层（搜索页上盖一层）不能滚整页：
    // 真机 2026-11-19 实测滚完搜索页，浮层宽度直接变 0（被顶掉），评论再也读不到。
    // 只在独立视频页（/video/<id>）才允许整页兜底。
    const onVideoPage = /\\/video\\/\\d/.test(String(location.pathname || ""));
    if (onVideoPage && canScroll(document.scrollingElement)) return document.scrollingElement;
    return null;
  };
  let scroller = findScroller();
  // 保存进入评论区前的视频位置。独立视频页的评论区位于视频下方，
  // 阅读结束后要回到视频；右侧评论浮层则留在评论面板顶部，不能滚动整页。
  const videoTop = scroller ? scroller.scrollTop : 0;
  // 骨架态：comment-item 节点已经有了，但文本还没渲染（真机实测：面板刚展开时
  // 恰好 2 个空 item）。按「有文字的条数」计数，否则骨架会被当成「读到 2 条且
  // 不再增长」，两轮就退出，结果 count=0，而用户在屏幕上明明看得到评论。
  const rendered = el => String((el && el.innerText) || '').trim().length > 2;
  const itemCount = () => Array.from(document.querySelectorAll('[data-e2e="comment-item"]'))
    .filter(rendered).length;
  // 先等第一批评论出文字（最多 6s）再开始翻阅
  for (let w = 0; w < 15 && itemCount() === 0; w++) await sleep(400);
  // 面板刚展开时尺寸还在动画中，等完文本再确认一次滚动容器
  scroller = scroller || findScroller();
  // 独立视频页的评论区在视频下方（真机实测 top=920 > 视口 900）：
  // 先像人一样把视线落到评论区，再开始逐屏翻。否则「读评论」是在屏幕外空读，
  // 采集窗口里也看不到任何滚动动作。
  if (wideLayout && list) {
    try { list.scrollIntoView({ block: "start" }); } catch (e) {}
    await sleep(700);
    scroller = findScroller() || scroller;
  }
  // 浮层回到评论面板顶部；独立视频页回到阅读评论前的视频位置。
  const commentTop = scroller ? scroller.scrollTop : 0;
  const restoreTop = wideLayout ? videoTop : commentTop;
  const scrollMaxRounds = __COMMENT_SCROLL_ROUNDS__;
  const wantItems = __COMMENT_LIMIT__;
  // thorough：吞评检测专用。按 wantItems 一直滚到读够或评论区到底，
  // 不走下面「瞄一眼/扫一圈/驻足」的真人浏览档位（scan 档默认读 25-30 条就停，
  // 样本评论排在 30 名以后就会被误判成 «疑似吞评»）。
  const THOROUGH = __COMMENT_THOROUGH__;
  const jitter = (min, max) => min + Math.floor(Math.random() * Math.max(1, max - min + 1));
  // 档位（2026-11-20 全网行为数据口径）：真人大多数只扫一眼热评就走——
  // 视线研究实测「每次打开评论区平均只停 2.71 秒、每次会话平均 5.5 次滚动」，
  // 只有评论又多又有看头时才会驻足 20-40 秒。档位按视频评论数定：
  //   <20 条 → 瞄一眼（1-4 秒，首屏看完就走）
  //   20-500 → 扫一圈（8-20 秒，前两屏——平台也把优质热评压在前两屏）
  //   >500 或读不到评论数 → 驻足（20-40 秒，读满本次上限）
  const parseCountText = (t) => {
    const m = /([\d.]+)\s*(万|w|亿)?/i.exec(String(t || ''));
    if (!m) return null;
    const n = parseFloat(m[1]);
    if (!Number.isFinite(n)) return null;
    return Math.round(n * (m[2] === '亿' ? 1e8 : (m[2] ? 1e4 : 1)));
  };
  const railCount = (() => {
    const el = document.querySelector('[data-e2e="comment-count"]');
    if (el) {
      const n = parseCountText(el.getAttribute('data-count') || el.textContent);
      if (n != null) return n;
    }
    for (const node of document.querySelectorAll('[aria-label]')) {
      const label = node.getAttribute('aria-label') || '';
      if (!/评论/.test(label)) continue;
      const n = parseCountText(label);
      if (n != null) return n;
    }
    return null;
  })();
  let tierName = 'scan';
  let stopItems = wantItems;
  let tierBudgetS = jitter(8, 20);
  if (THOROUGH) {
    // 审核口径：评论多的视频也要读到本次上限为止（时间只受 timeout 约束）
    tierName = 'thorough'; stopItems = wantItems; tierBudgetS = 600;
  } else if (railCount != null && railCount < 20) {
    tierName = 'glance'; stopItems = Math.min(wantItems, 8); tierBudgetS = jitter(1, 4);
  } else if (railCount != null && railCount > 500) {
    tierName = 'stay'; tierBudgetS = jitter(20, 40);
  } else {
    stopItems = Math.min(wantItems, jitter(25, 30));
  }
  const browseStartedAt = Date.now();
  diag.browseTier = tierName + (railCount != null ? '@' + railCount : '@unknown');
  diag.browseBudgetS = tierBudgetS;
  // ⚠️ 提取口径取自交付包 douyin_automation_pkg/core.py（2026-09-09 真机修正）：
  //    抖音改版后行首可能是 '...'，直接取第一个非空行会把内容全部提成占位符。
  //    规则：优先内容元素 → 回退取「剔掉昵称/UI 词/时间/纯数字后最长的一行」。
  const SKIP = ['分享', '回复', '作者', '展开', '收起', '翻译', '举报', '赞',
    '作者赞过', '作者已赞', '...', '…'];
  const TIME_RE = /(\\d+分钟前|\\d+小时前|\\d+天前|\\d+周前|\\d+月前|\\d+年前|刚刚|今天|昨天)/;
  const ageMinutes = value => {
    const text = String(value || '');
    if (/刚刚|今天/.test(text)) return 0;
    if (/昨天/.test(text)) return 24 * 60;
    const match = /(\\d+)\\s*(分钟|小时|天|周|月|年)前/.exec(text);
    if (!match) return null;
    const n = Number(match[1]);
    const unit = { '分钟': 1, '小时': 60, '天': 1440, '周': 10080,
      '月': 43200, '年': 525600 }[match[2]];
    return Number.isFinite(n) && unit ? n * unit : null;
  };

  /**
   * 楼中楼是「comment-item 里再嵌一层 comment-item」（2026-11-18 真机实测：
   * 新版没有 comment-level-2 这个标记，也没有「回复 @昵称」文案，
   * 父子关系只能从 DOM 嵌套推）。
   * 不标深度的话，父评论和它的回复会被拍平成两条互不相干的记录，
   * 「谁回复了谁」就永远判不出来 —— watchReplies 卡在这。
   */
  const depthOf = (node) => {
    let d = 0, p = node.parentElement;
    while (p && d < 6) {
      if (p.getAttribute && p.getAttribute('data-e2e') === 'comment-item') d++;
      p = p.parentElement;
    }
    return d;
  };
  const parentItemOf = (node) => {
    let p = node.parentElement;
    while (p) {
      if (p.getAttribute && p.getAttribute('data-e2e') === 'comment-item') return p;
      p = p.parentElement;
    }
    return null;
  };

  const extract = (nodes) => {
    const out = [];
    const idxOf = new Map();
    nodes.forEach((n, i) => idxOf.set(n, i));
    for (const node of nodes.slice(0, __COMMENT_EXTRACT_CAP__)) {
      const raw = node.innerText || '';
      const lines = raw.split('\\n').map(s => s.trim()).filter(Boolean);
      const own = selector => Array.from(node.querySelectorAll(selector))
        .find(e => e.closest('[data-e2e="comment-item"]') === node);
      const info = own('.comment-item-info-wrap');
      const nameEl = own(
          '[data-e2e="comment-username-1"], a[href*="/user/"], span[class*="name"]');
      // 作者徽章会被一起读进昵称（实测「AI学长小马 作者」）。徽章要单独拎出来做
      // isAuthor 标记，昵称里必须剥掉 —— 否则后端按昵称对「谁回复了我」永远对不上。
      const rawName = ((nameEl && nameEl.innerText) || lines[0] || '')
          .replace(/\\s+/g, ' ').trim();
      const isAuthor = /(?:^|\\s)(?:作者赞过|作者已赞|作者)$/.test(rawName);
      const nickname = rawName
          .replace(/\\s*(?:作者赞过|作者已赞|作者)$/, '').trim().slice(0, 40);
      const timeMatch = raw.match(TIME_RE);
      let content = '';
      const cEl = (info && info.nextElementSibling) || own(
          '[data-e2e="comment-level-1"], [class*="comment-content"],' +
          ' [class*="CommentContent"], p[class*="content"], span[class*="content"]');
      if (cEl) content = (cEl.innerText || '').trim();
      if (!content || SKIP.includes(content)) {
        const cands = lines.slice(1).map(l => l.trim()).filter(t => {
          if (!t || SKIP.includes(t)) return false;
          if (/^\\d+$/.test(t)) return false;
          if (timeMatch && t.includes(timeMatch[0])) return false;
          if (t === nickname) return false;
          return true;
        });
        if (cands.length) content = cands.sort((a, b) => b.length - a.length)[0];
      }
      if (content && content.length >= 2) {
        // 内容元素会把 UI 行一起带出来（实测「为什么不用原声␤作者赞过」），
        // 按行剔掉 UI 词再拼，否则「作者赞过」会混进正文被当成回复内容。
        content = content.split('\\n').map(s => s.trim())
            .filter(s => s && !SKIP.includes(s)).join(' ').trim();
        if (!content || SKIP.includes(content)) continue;
        const marker = own('[id^="tooltip_"]');
        const commentId = marker && /^tooltip_(\\d{6,})$/.exec(marker.id);
        const userLink = own('a[href*="/user/"]');
        const userId = userLink && /\\/user\\/([^/?#]+)/.exec(userLink.href);
        // 只声明一次：同一块作用域里再 const 一个同名标识符会让整段注入脚本
        // SyntaxError（Identifier 'publishedText' has already been declared），
        // 表现是「评论一条都读不到，报 Script failed to execute」。
        const publishedText = String(info?.nextElementSibling?.nextElementSibling?.innerText || '').slice(0, 60);
        const age = ageMinutes(publishedText || timeMatch?.[0] || '');
        if (windowMinutes > 0 && (age == null || age > windowMinutes)) {
          diag.timeFiltered = (diag.timeFiltered || 0) + 1;
          continue;
        }
        // 父引用只在本轮读取内有效（同一批 nodes 的下标）：跨轮去重靠子项
        // 自己的 commentId，父下标只用来判「这条回复挂在谁下面」。
        const parentNode = parentItemOf(node);
        // 父评论自身的 commentId：后端判「这条评论作者是否已经回复过」时
        // 用 id 对上父评论，比父下标可靠（虚拟列表跳过空项时下标会漂）。
        let parentCommentId = '';
        if (parentNode) {
          const pmarker = Array.from(parentNode.querySelectorAll('[id^="tooltip_"]'))
            .find(el => el.closest('[data-e2e="comment-item"]') === parentNode);
          const pm = pmarker && /^tooltip_(\\d{6,})$/.exec(pmarker.id);
          if (pm) parentCommentId = pm[1];
        }
        out.push({ nickname: nickname || '未知用户', text: content.slice(0, 300),
          commentId: commentId ? commentId[1] : '', userId: userId ? userId[1] : '',
          publishedText, ageMinutes: age,
          depth: depthOf(node),
          parentIdx: parentNode && idxOf.has(parentNode) ? idxOf.get(parentNode) : -1,
          parentCommentId,
          parentNick: parentNode && idxOf.has(parentNode) ? String(
            ((parentNode.querySelector('[data-e2e="comment-username-1"], a[href*="/user/"]') || {})
              .innerText || '')).replace(/\\s*(?:作者赞过|作者已赞|作者)$/, '').trim().slice(0, 40) : '',
          isAuthor: !!isAuthor });
      }
    }
    return out;
  };

  // 2026-12-19 真机：抖音评论区改为虚拟滚动，滚出视口的 comment-item 会被销毁回收，
  // 旧的「滚动结束后只 extract 当前 DOM」只能读到回顶后残留的首屏 7 条；吞评检测
  // 按 limit=60 核对样本，7 条里没命中就误判「疑似吞评」。改为每滚一屏就把当前
  // 可见评论 extract 后并入累积 Map（按 commentId / 昵称+正文去重），最后返回全量。
  const harvested = new Map();
  const harvestKey = (c) => (c.commentId ? 'id:' + c.commentId
                              : 'tx:' + c.nickname + '|' + c.text);
  const harvest = () => {
    const nodes = Array.from(document.querySelectorAll('[data-e2e="comment-item"]'));
    let added = 0;
    for (const c of extract(nodes)) {
      const k = harvestKey(c);
      if (!harvested.has(k)) { harvested.set(k, c); added += 1; }
    }
    return added;
  };
  let lastCount = itemCount();
  let still = 0;
  let peak = lastCount;
  let pauses = 0;
  diag.itemsFirst = lastCount;
  diag.scrollerCls = scroller ? String(scroller.className || "").slice(0, 60) : "";
  harvest();  // 首屏评论一旦滚起来就被回收，先收一次
  // 人式翻阅（用户 2026-11-19 口径）：不是匀速电机式滚到底，而是
  // 「滚一段 → 停下来看 → 再滚一段 → 再停」，看几屏之后停久一点。
  // 步长和停顿都随机化，避免每轮节奏完全一模一样（那是最容易被识别成脚本的形态）。
  for (let i = 0; i < scrollMaxRounds; i++) {
    if (!scroller) break;
    // 档位时间预算：到点就走，不再恋战（均值 20 秒左右的直接来源）
    if (Date.now() - browseStartedAt > tierBudgetS * 1000) { diag.budgetStop = true; break; }
    const step = jitter(480, 760);
    try { scroller.scrollTop = Math.min(scroller.scrollTop + step, scroller.scrollHeight); } catch (e) {}
    // 有的版本懒加载只监听 scroll（直接改 scrollTop 不会自动派发）
    try { scroller.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (e) {}
    await sleep(jitter(800, 1500));
    // 视线被某条评论「停住」：高赞/有意思的内容会多看 1.5-3 秒（视线研究口径）
    // thorough 审核模式不模拟驻足（200 条要滚几十屏，停顿会把 90s 预算耗光）
    if (!THOROUGH && Math.random() < 0.2) { pauses += 1; await sleep(jitter(1500, 3000)); }
    // 每滚三屏算「看了一段」：停下来多读一会，再继续往下
    if (!THOROUGH && (i + 1) % 3 === 0) { pauses += 1; await sleep(jitter(2000, 3000)); }
    // 追加内容时虚拟列表可能重建容器：每轮重新确认一次
    if (!canScroll(scroller)) scroller = findScroller() || scroller;
    // 每屏都把当前可见评论并入累积集（必须在回翻顶部前抓，回收前留住）。
    // 虚拟列表下 itemCount() 是「当前视口残留数」会恒定在 7-8 条，用它判增长
    // 会连续两轮 still 提前退出；改看累积去重数是否还在涨。
    const added = harvest();
    const now = harvested.size;
    peak = Math.max(peak, now);
    diag.scrolled = i + 1;
    diag.scrollTop = scroller ? Math.round(scroller.scrollTop) : 0;
    diag.scrollHeight = scroller ? scroller.scrollHeight : 0;
    diag.accumulated = now;
    if (now >= stopItems) break;                  // 累积够本轮要的条数就停
    if (added === 0) { still += 1; } else { still = 0; }
    lastCount = Math.max(lastCount, now);
    if (still >= 3) break;                        // 连续三轮没有新评论：真到底了
  }
  diag.itemsPeak = peak;
  diag.readPauses = pauses;
  // 「看得差不多了往上翻」：分几段退回顶部，不是一下跳上去。
  // 主评输入框在面板顶部，上翻顺带把编辑器带回可见区 —— 之后才能留评论。
  let backSteps = 0;
  while (scroller && scroller.scrollTop > restoreTop + 12 && backSteps < 14) {
    backSteps += 1;
    try { scroller.scrollTop = Math.max(restoreTop, scroller.scrollTop - jitter(560, 900)); } catch (e) {}
    try { scroller.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (e) {}
    await sleep(jitter(380, 650));
  }
  if (scroller) { try { scroller.scrollTop = restoreTop; } catch (e) {} await sleep(jitter(220, 420)); }
  diag.backSteps = backSteps;
  diag.videoTop = Math.round(videoTop);
  diag.commentTop = Math.round(commentTop);
  diag.restoredTop = scroller ? Math.round(scroller.scrollTop) : null;

  // 3) 抓评论项：优先 data-e2e 精确项，抓不到内容再退 class 模糊项
  const e2eItems = Array.from(document.querySelectorAll('[data-e2e="comment-item"]'));
  const fuzzyItems = Array.from(document.querySelectorAll(
      'div[class*="comment-item"]:not([class*="avatar"]), div[class*="CommentItem"]'));
  diag.selectors['[data-e2e="comment-item"]'] = e2eItems.length;
  diag.selectors['div[class*="comment-item"]'] = fuzzyItems.length;
  diag.selectors['[data-e2e="comment-level-1"]'] =
      document.querySelectorAll('[data-e2e="comment-level-1"]').length;


  // 回顶后当前视口的评论再并入一次（去重），然后返回整轮累积的全量。
  harvest();
  let comments = Array.from(harvested.values()).slice(0, __COMMENT_EXTRACT_CAP__);
  // 累积集为空：说明 e2e 项都没解析出正文，退回 class 模糊布局再试一次。
  if (!comments.length) {
    comments = extract(fuzzyItems.length ? fuzzyItems
                     : (list ? Array.from(list.children).slice(0, 40) : []));
  }
  diag.accumulated = harvested.size;
  const nodes = e2eItems.length ? e2eItems : fuzzyItems;

  const loginWall = !!document.querySelector('#login-pannel, [data-e2e="login-guide"], .login-mask');
  const caption = (document.querySelector('[data-e2e="video-desc"], h1') || {}).innerText || document.title || '';
  diag.itemCount = nodes.length;
  diag.bodyLen = (document.body.innerText || '').length;
  return { comments, loginWall, caption: String(caption).slice(0, 60), diag, url: location.href };
})()`;

function commentExtractScript(options = {}) {
  const minutes = Number(options.commentWindowMinutes);
  const safeMinutes = Number.isFinite(minutes) ? Math.max(0, Math.min(4320, Math.floor(minutes))) : 0;
  // 滚动轮数与抽取上限跟着本次要的条数走：只取 4 条时没必要滚 10 屏，
  // 要 60 条时又必须多滚几轮（实测 37 条要滚 7 轮）。
  const limit = Math.max(4, Math.min(parseInt(options.limit, 10) || 40, 200));
  const thorough = options.thorough === true;
  // 每屏约 6-8 条：thorough 要 200 条得滚 ~35 轮（上限 40），普通浏览最多 12 轮。
  const maxRounds = thorough ? 40 : 12;
  const rounds = Math.max(5, Math.min(maxRounds, Math.ceil(limit / 5) + 4));
  const cap = Math.min(limit, thorough ? 200 : 120);
  return COMMENT_EXTRACT_JS
    .replace('__COMMENT_WINDOW_MINUTES__', String(safeMinutes))
    .replace('__EXPAND_SUB_COMMENTS__', options.expandSubComments === true ? 'true' : 'false')
    .replace('__COMMENT_THOROUGH__', thorough ? 'true' : 'false')
    .replace('__COMMENT_SCROLL_ROUNDS__', String(rounds))
    .replace('__COMMENT_LIMIT__', String(limit))
    // 模板里 __COMMENT_EXTRACT_CAP__ 出现两处（harvest 与最终返回各一处），
    // 字符串 replace 只换第一处，第二处会留成未定义变量在页面脚本里抛
    // ReferenceError —— 必须用全局替换。
    .replace(/__COMMENT_EXTRACT_CAP__/g, String(cap));
}

/** 搜索结果页：视频 + 作者（线索采集要的是「谁在发什么」，不只是链接） */
const SEARCH_ITEMS_JS = `(async () => {
  const targetLimit = __LEADGEN_SEARCH_LIMIT__;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const linkCount = () => document.querySelectorAll('a[href*="/video/"]').length;

  // 抖音搜索页是 SPA：did-finish-load 只代表 HTML 到了，卡片还在异步渲染。
  // 这里等的是「网格稳定」，不是「出现第一条」——2026-11-19 真机实锤：
  // 任务里同一个关键词有时只解析到 3–5 条，而同一页面手工采样是 26 条，
  // 差别就在抓取时机：links>0 就开抓时首屏还在增量渲染，随后滚动又触发不了
  // 懒加载，连续几轮「没新增」就退出，于是每次拿到的都是同一小段头部结果。
  // 判据：条数连续两次采样不再增长（且已有结果）才算稳定，最多等 12s。
  let waited = 0;
  let prevLinks = -1;
  let stable = 0;
  while (waited < 12000) {
    if (/^(?:(?:抖音|douyin)\s*[-_|:：]?\s*)?(?:安全验证|滑动验证|行为验证|验证码|captcha|security verification)(?:\s*[-_|:：]\s*(?:抖音|douyin))?$/i.test(String(document.title || '').trim())) break;
    const links = linkCount();
    stable = (links === prevLinks && links > 0) ? stable + 1 : 0;
    prevLinks = links;
    if (links > 0 && stable >= 2) break;
    await sleep(600);
    waited += 600;
  }

  const seen = new Set();
  const out = [];
  const clean = (t) => String(t || '').replace(/\\s+/g, ' ').trim();

  /**
   * 找到「这一个视频」的卡片容器。
   * 不能一路往上找带作者链接的节点 —— 搜索结果的外层列表也带作者链接，
   * 一路追上去会把整页文本当成每条的标题（实测 3 条标题完全相同、
   * 作者全空）。这里优先认 li / data-e2e 卡片，找不到就回到最近父节点。
   */
  const cardOf = (a) => {
    let n = a;
    for (let i = 0; i < 8 && n && n !== document.body; i++) {
      const tag = (n.tagName || '').toLowerCase();
      const e2e = (n.getAttribute && n.getAttribute('data-e2e')) || '';
      if (tag === 'li' || /scroll-list-item|video-card|search-result/i.test(e2e)) return n;
      n = n.parentElement;
    }
    return a.parentElement || a;
  };

  const grab = () => {
    document.querySelectorAll('a[href*="/video/"]').forEach(a => {
      const href = a.href || '';
      const m = /\\/video\\/(\\d{6,})/.exec(href);
      if (!m || seen.has(m[1])) return;
      seen.add(m[1]);
      const card = cardOf(a);
      const cardText = clean(card.innerText);
      const userA = card.querySelector('a[href*="/user/"]');
      const userM = userA && /\\/user\\/([^/?#]+)/.exec(userA.href || '');
      const authorId = userM ? userM[1] : '';
      const authorUrl = authorId ? 'https://www.douyin.com/user/' + authorId : '';
      let author = clean((userA && userA.innerText) || '').split('\\n')[0].slice(0, 40);
      // 搜索结果卡片不一定有作者主页链接，但文案里通常带 @昵称。
      // 线索采集要「谁在发」，拿不到就退一步从文案里取。
      if (!author) {
        const at = cardText.match(/@([^\\s#@，,。:：]{1,20})/);
        if (at) author = at[1];
      }
      const descEl = card.querySelector(
        '[data-e2e="video-desc"], [data-e2e="search-card-desc"], p');
      let title = clean((descEl && descEl.innerText) || '');
      if (!title) title = cardText.length && cardText.length <= 240 ? cardText : clean(a.innerText || '');
      const timeNode = card.querySelector('time[datetime]');
      const publishedAt = timeNode && timeNode.getAttribute('datetime') || '';
      const publishNode = card.querySelector(
        '[data-e2e="video-publish-time"], [data-e2e="video-info"], [data-e2e="search-card-info"]');
      const infoText = clean((publishNode && publishNode.innerText) || '');
      const publishedMatch = infoText.match(/(\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\d+\s*(?:分钟|小时|天|周|个月|年)前|刚刚)/)
        || infoText.match(/(\d{4}-\d{1,2}-\d{1,2})/)
        || infoText.match(/(\d{1,2}-\d{1,2})/);
      const compactPublish = (${parseCompactPublishDate.toString()})(cardText);
      const publishedText = compactPublish || (publishedMatch ? publishedMatch[0] : '');
      // 计数兜底：搜索卡常常只有图标 + 数字，文本里没有「点赞」二字。
      // 先看 data-e2e，再看 aria-label（抖音给互动按钮加了「点赞 1.2万」），
      // 最后才用旧的文本正则。三条都落空就留空 —— 后端会去详情页补，
      // 而不是把「没读到」当成「低于阈值」直接跳过。
      const statOf = (names) => {
        for (const n of names) {
          const el = card.querySelector('[data-e2e="' + n + '"]');
          const v = el && (el.getAttribute('data-count') || el.textContent || '').trim();
          if (v && /^[0-9]+(?:\\.[0-9]+)?[万wW亿]?$/.test(v)) return v;
        }
        for (const el of card.querySelectorAll('[aria-label]')) {
          const label = el.getAttribute('aria-label') || '';
          if (!/点赞|喜欢|赞/.test(label)) continue;
          const m = label.match(/[0-9]+(?:\\.[0-9]+)?[万wW亿]?/);
          if (m) return m[0];
        }
        return '';
      };
      const likeCount = statOf(['like-count', 'video-like-count']);
      const likeM = cardText.match(/(\\d+(?:\\.\\d+)?\\s*[万wW]?)\\s*(?:点赞|赞)/);
      const adBadge = card.querySelector('[data-e2e*="ad"], [aria-label*="广告"], [class*="ad-badge"]');
      const adContext = (cardText + ' ' + String((adBadge &&
        (adBadge.innerText || adBadge.getAttribute('aria-label'))) || '')).replace(/\\s+/g, ' ');
      const disclosedAd = /(?:^|[\\s·])(?:广告|赞助|商业推广|品牌合作|推广内容)(?:$|[\\s·])/i.test(adContext);
      const promoCard = /查看详情|立即咨询|预约咨询|马上预约/.test(adContext) &&
        /已有.{0,18}(?:用户|客户|人).{0,12}(?:咨询|预约)|(?:卖房|买房|租房|优惠|折扣|下单|购买|招商|加盟|留资)/.test(adContext);
      out.push({
        videoId: m[1],
        url: 'https://www.douyin.com/video/' + m[1],
        author, authorId, authorUrl,
        title: title.slice(0, 80),
        description: title.slice(0, 500),
        publishedAt,
        publishedText,
        isAd: disclosedAd || promoCard,
      likeText: likeCount || (likeM ? likeM[1] : ''),
      likeCount: likeCount || '',
      commentCount: statOf(['comment-count', 'video-comment-count']),
      collectCount: statOf(['collect-count']),
      shareCount: statOf(['share-count']),
      });
    });
  };
  grab();
  const itemsFirst = out.length;
  // 找真正的滚动容器：搜索页多数情况是整页滚，但列表被包进内部滚动层时
  // window.scrollBy 完全空转（视频详情页就是这样，评论那次已经踩过）。
  // 先向上找可滚祖先，找不到再退回整页。
  const scroller = (() => {
    const first = document.querySelector('a[href*="/video/"]');
    let n = first;
    for (let i = 0; n && i < 10; i++, n = n.parentElement) {
      if (n.scrollHeight > n.clientHeight + 40) return n;
    }
    return document.scrollingElement || document.documentElement;
  })();
  const pageLevel = scroller === document.scrollingElement || scroller === document.documentElement;
  const scrollPos = () => Math.round(pageLevel ? window.scrollY : scroller.scrollTop);
  const scrollToY = (y) => {
    if (pageLevel) window.scrollTo(0, y);
    else scroller.scrollTop = y;
  };
  const stepPx = Math.max(400, Math.round(window.innerHeight * 0.9));
  let stagnant = 0;
  let stoppedBy = "limit";
  let rounds = 0;
  for (let i = 0; i < __LEADGEN_SEARCH_ROUNDS__; i++) {
    rounds = i + 1;
    if (out.length >= targetLimit) { stoppedBy = "limit"; break; }
    const before = out.length;
    const yBefore = scrollPos();
    const hBefore = document.documentElement.scrollHeight;
    scrollToY(yBefore + stepPx);
    // 部分懒加载靠 scroll/wheel 事件触发，只改 scrollTop 不冒泡就永远不加载
    try {
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: stepPx, bubbles: true }));
    } catch (e) {}
    await sleep(900);
    grab();
    const grew = out.length > before || document.documentElement.scrollHeight > hBefore;
    stagnant = grew ? 0 : stagnant + 1;
    if (stagnant >= 3) { stoppedBy = scrollPos() > yBefore ? "no-more" : "scroll-stuck"; break; }
  }
  if (out.length >= targetLimit) stoppedBy = "limit";
  // 读完回顶：搜索页后续可能被复用（同一窗口继续搜别的词），别停在半截
  try { scrollToY(0); } catch (e) {}
  let loginWall = !!document.querySelector('#login-pannel, [data-e2e="login-guide"], .login-mask');
  const bodyText = document.body.innerText || '';
  // 抖音新版登录浮层不带上面那些类名/选择器（2026-11-14 真机实锤：
  // 页面文本是「登录后即可搜索更多精彩视频 / 扫码登录」，选择器全部落空，
  // 任务于是「正常完成」但 0 条）。文本特征兜底：出现登录引导话术且一条视频都没解析到。
  if (!loginWall && out.length === 0) {
    loginWall = /登录后即可搜索|扫码登录\\s*如何扫码|验证码登录\\s*密码登录/.test(bodyText.replace(/\\n+/g, ''));
  }
  const emptyHint = /暂无搜索结果|没找到|无结果/.test(bodyText);
  const verifyHint = /^(?:(?:抖音|douyin)\s*[-_|:：]?\s*)?(?:安全验证|滑动验证|行为验证|验证码|captcha|security verification)(?:\s*[-_|:：]\s*(?:抖音|douyin))?$/i
    .test(String(document.title || '').trim());
  return {
    items: out, loginWall, emptyHint, url: location.href,
    // 诊断：解析到 0 条时靠这几项区分「还在加载 / 被拦 / 真空结果」
    diag: {
      waitedMs: waited,
      videoLinks: linkCount(),
      bodyLen: bodyText.length,
      title: document.title,
      verifyHint,
      loginWall,
      vis: document.visibilityState,
      itemsFirst,
      itemsPeak: out.length,
      rounds,
      stoppedBy,
      scrollY: scrollPos(),
      scrollHeight: document.documentElement.scrollHeight,
      scroller: pageLevel ? "page" : String(scroller.className || scroller.tagName || "").slice(0, 60),
      sample: bodyText.slice(0, 120),
    },
  };
})()`;

/** 作者主页：作品链接（监听主播 / 采集账号作品 / 自动回复浏览自己全部作品 / 批量跟进首作） */
// 2026-12-19：主页作品以前只滚 4 屏、最多 24 条 —— 账号作品一多，后面的作品
// 「浏览不到」，自动回复永远只看最前面几篇。现在按 limit 往下滚：找到真正
// 可滚动的容器（主页网格常包在内部滚动层里，window.scrollBy 滚不动），每屏滚
// 0.9 屏，读够 limit / 连续 3 屏没有新作品且滚不动 / 脚本内部 60s 预算到点才停。
// 2026-12-23（批量跟进首作）：作品列表容器是 [data-e2e="user-post-list"]，旧版全局
// 找 a[href*="/video/"] 抓到的是页脚 footer.user-page-footer 里的推荐视频（别人的作品），
// 作者自己的作品在网格 li 里，链接是 /video/<id> 或 /note/<id>（图文/新版短作品）。
// 现在只认作品列表容器、同时接受 /note/ 与 /video/，并先等列表渲染出来再收集；
// 置顶作品不再直接丢弃，而是带上 pinned 标记交给调用方按配置取舍
// （「过滤置顶视频」开关 + 「只有一个作品时忽略过滤」）。
const AUTHOR_WORKS_JS = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const want = Math.max(1, __AUTHOR_WORKS_LIMIT__);
  const budgetMs = Math.max(5000, __AUTHOR_WORKS_BUDGET_MS__);
  const deadline = Date.now() + budgetMs;
  const listRoot = () => document.querySelector('[data-e2e="user-post-list"]');
  const workAnchors = () => {
    const root = listRoot();
    const scope = root || document;
    const all = Array.from(scope.querySelectorAll('a[href*="/note/"], a[href*="/video/"]'));
    return root ? all.filter(a => root.contains(a)) : all.filter(a => !a.closest('footer, [page-footer]'));
  };
  const parse = (href) => {
    try {
      const u = new URL(href, location.origin);
      if (u.hostname !== 'www.douyin.com' && u.hostname !== 'douyin.com') return null;
      const m = /\\/(video|note)\\/(\\d{6,})\\/?$/.exec(u.pathname);
      if (!m) return null;
      return { kind: m[1], videoId: m[2] };
    } catch (e) { return null; }
  };
  const seen = new Set();
  const out = [];
  const grab = () => {
    for (const a of workAnchors()) {
      const p = parse(a.href || '');
      if (!p || seen.has(p.videoId)) continue;
      seen.add(p.videoId);
      const li = a.closest('li') || a.parentElement || a;
      const text = String(li.innerText || '').replace(/\\s+/g, ' ').trim();
      const img = li.querySelector('img[alt]');
      const alt = img ? String(img.getAttribute('alt') || '').trim() : '';
      const pinned = /置顶/.test(text);
      out.push({
        videoId: p.videoId,
        kind: p.kind,
        url: 'https://www.douyin.com/' + p.kind + '/' + p.videoId,
        title: (alt || text).slice(0, 100),
        pinned,
      });
    }
  };
  // 首屏常常先出骨架/空列表，早读会得到 0 条：等作品列表渲染出来（最多约 9s）
  for (let w = 0; w < 20 && Date.now() < deadline; w++) {
    grab();
    if (out.length >= want) break;
    if (w >= 3 && out.length > 0) break;
    await sleep(450);
  }
  const findScroller = () => {
    const first = workAnchors()[0] || null;
    let n = first;
    for (let i = 0; n && n !== document.body && i < 16; i++, n = n.parentElement) {
      if (n.scrollHeight > n.clientHeight + 40) return n;
    }
    let m = listRoot();
    for (let i = 0; m && m !== document.body && i < 16; i++, m = m.parentElement) {
      if (m.scrollHeight > m.clientHeight + 40) return m;
    }
    return document.scrollingElement || document.documentElement;
  };
  let scroller = findScroller();
  const pageLevel = () => scroller === document.scrollingElement ||
    scroller === document.documentElement || scroller === document.body;
  let stagnant = 0;
  let exhausted = false;
  for (let i = 0; i < 120 && out.length < want && Date.now() < deadline; i++) {
    const before = out.length;
    const hBefore = scroller.scrollHeight;
    const topBefore = pageLevel() ? (window.scrollY || 0) : scroller.scrollTop;
    const step = Math.round((pageLevel() ? (window.innerHeight || 800) : (scroller.clientHeight || 600)) * 0.9);
    if (pageLevel()) window.scrollBy(0, step);
    else scroller.scrollTop = topBefore + Math.max(300, step);
    try { scroller.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (e) {}
    try { window.dispatchEvent(new WheelEvent('wheel', { deltaY: 600, bubbles: true })); } catch (e) {}
    await sleep(750);
    grab();
    const topAfter = pageLevel() ? (window.scrollY || 0) : scroller.scrollTop;
    const moved = topAfter > topBefore + 1;
    const grew = out.length > before || scroller.scrollHeight > hBefore + 20;
    stagnant = (moved || grew) ? 0 : stagnant + 1;
    if (stagnant >= 3) { exhausted = true; break; }
    if (!moved && !grew) scroller = findScroller();
  }
  try {
    if (pageLevel()) window.scrollTo(0, 0); else scroller.scrollTop = 0;
  } catch (e) {}
  const loginWall = !!document.querySelector('#login-pannel, [data-e2e="login-guide"], .login-mask');
  const nameEl = document.querySelector('[data-e2e="user-detail"] h1, h1, [data-e2e="user-title"]');
  const privateAccount = /私密账号|仅朋友可见/.test(String(document.body && document.body.innerText || ''));
  return { items: out, loginWall, privateAccount,
    pinnedSkipped: out.filter(x => x.pinned).length,
    totalSeen: out.length, exhausted,
    author: nameEl ? String(nameEl.innerText || '').trim() : '', url: location.href };
})()`;

function authorWorksScript(options = {}) {
  const limit = Math.max(1, Math.min(parseInt(options.limit, 10) || 12, 200));
  const budget = Math.max(5000, Math.min(parseInt(options.budgetMs, 10) || 60000, 120000));
  return AUTHOR_WORKS_JS
    .replace(/__AUTHOR_WORKS_LIMIT__/g, String(limit))
    .replace(/__AUTHOR_WORKS_BUDGET_MS__/g, String(budget));
}

/** 作者主页轻量只读：只取昵称/私密/登录墙，不滚作品列表（批量跟进 关注/私信/分享 用）。 */
const AUTHOR_PROFILE_JS = `(() => {
  const loginWall = !!document.querySelector('#login-pannel, [data-e2e="login-guide"], .login-mask');
  const verify = !!document.querySelector('#captcha_container, [data-e2e="verify-dialog"]');
  const nameEl = document.querySelector('[data-e2e="user-detail"] h1, h1, [data-e2e="user-title"]');
  const privateAccount = /私密账号|仅朋友可见/.test(String(document.body && document.body.innerText || ''));
  const works = document.querySelectorAll('[data-e2e="user-post-list"] li').length;
  return { loginWall, verify, privateAccount, works,
    author: nameEl ? String(nameEl.innerText || '').trim() : '', url: location.href };
})()`;

// The platform may restart a paused video asynchronously. Keep stopped workers
// paused until another warmup begins or navigation replaces this document.
const WARMUP_STOP_JS = `(() => {
  const commandId = __COMMAND_ID__;
  if (window.__warmupCommandId !== commandId) return false;
  if (window.__warmupReleasePause) window.__warmupReleasePause();
  window.__warmupStop = true;
  const media = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  const originalPlay = media && media.play;
  const held = () => window.__warmupCommandId === commandId && window.__warmupStop;
  const guardedPlay = function (...args) {
    if (held()) { this.pause(); return Promise.resolve(); }
    return originalPlay.apply(this, args);
  };
  const release = () => {
    document.removeEventListener('play', guard, true);
    if (media && media.play === guardedPlay) media.play = originalPlay;
    if (window.__warmupReleasePause === release) delete window.__warmupReleasePause;
  };
  const guard = event => {
    if (!held()) { release(); return; }
    if (event.target && event.target.tagName === 'VIDEO') event.target.pause();
  };
  if (media && typeof originalPlay === 'function') media.play = guardedPlay;
  window.__warmupReleasePause = release;
  document.addEventListener('play', guard, true);
  document.querySelectorAll('video').forEach(v => v.pause());
  return true;
})()`;

/**
 * 视频入口（信息流）：关注 / 推荐两条流是「一屏一条」的竖向轮播，
 * 页面里只有当前这一屏带 data-e2e-vid，拿不到列表。所以只能像真人一样
 * 一屏一屏翻（点右侧下一条箭头），每屏记一遍 id + 标题 + 作者。
 * 只读：不点赞、不关注、不评论。
 */
const FEED_LIST_JS = `(async () => {
  try {
    const limit = __LIMIT__;
    const dwell = __DWELL__;
    // 内部截止时间：推荐流的翻页要等视频起播才换 vid，偶发一次卡十几秒。
    // 以前只有外层 evaluate 的 120s 硬超时 —— 一超时整段脚本作废，返回 0 条，
    // 任务直接被判「读取视频入口失败 / 启动不了」。现在到点就收工，已有条目照常带回。
    const budget = __BUDGET__;
    const t0 = Date.now();
    const over = () => Date.now() - t0 > budget;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      return r.width >= Math.min((window.innerWidth || 1280) * 0.22, 180) &&
        r.height >= Math.min((window.innerHeight || 900) * 0.42, 240) &&
        r.right > 0 && r.left < (window.innerWidth || 1280) &&
        r.bottom > (window.innerHeight || 900) * 0.12 && r.top < (window.innerHeight || 900) * 0.88 &&
        (!style || (style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0.05));
    };
    const idOf = el => {
      if (!el || !el.getAttribute) return '';
      for (const name of ['data-e2e-vid','data-video-id','data-aweme-id','aweme-id','data-id']) {
        const value = String(el.getAttribute(name) || '');
        if (/^\\d{6,}$/.test(value)) return value;
      }
      const cls = String(el.className && (el.className.baseVal || el.className) || '');
      const match = /video[_-](\\d{6,})/.exec(cls);
      return match ? match[1] : '';
    };
    const activeInfo = () => {
      const live = ${FIND_LIVE_FEED_JS};
      if (live) return { root: live, id: '', live: true };
      const marked = document.querySelector('[data-e2e="feed-active-video"]');
      if (marked) {
        let root = marked, id = '';
        for (let el = marked, depth = 0; el && depth < 10; el = el.parentElement, depth++) {
          id = idOf(el) || id;
          if (!id && el.querySelectorAll) {
            const link = Array.from(el.querySelectorAll('a[href*="/video/"]'))
              .map(a => /\\/video\\/(\\d{6,})/.exec(String(a.href || a.getAttribute('href') || '')))
              .find(Boolean);
            if (link) id = link[1];
          }
          if (id) { root = el; break; }
        }
        return { root: marked, id };
      }
      const vw = window.innerWidth || 1280, vh = window.innerHeight || 900;
      const players = Array.from(document.querySelectorAll('video')).filter(visible)
        .sort((a, b) => (Number(!a.paused && a.readyState >= 2) - Number(!b.paused && b.readyState >= 2)) ||
          (b.getBoundingClientRect().width * b.getBoundingClientRect().height -
           a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      const video = players[0];
      if (!video) return null;
      let root = video, id = '';
      for (let el = video, depth = 0; el && depth < 12; el = el.parentElement, depth++) {
        const candidate = idOf(el);
        if (candidate) { root = el; id = candidate; break; }
        if (el.querySelectorAll) {
          const link = Array.from(el.querySelectorAll('a[href*="/video/"]'))
            .map(a => /\\/video\\/(\\d{6,})/.exec(String(a.href || a.getAttribute('href') || '')))
            .find(Boolean);
          if (link) { root = el; id = link[1]; break; }
        }
        root = el;
      }
      const pathId = /\\/video\\/(\\d{6,})/.exec(location.pathname || '');
      id = id || (pathId && pathId[1]) || '';
      return { root, id, video, visiblePlayers: players.length, viewport: { width: vw, height: vh } };
    };
    const active = () => activeInfo()?.root || null;
    const arrow = () => document.querySelector('[data-e2e="video-switch-next-arrow"]');
    // 首页先渲染导航再异步挂视频流，直接找卡片永远是 0 条。
    // 后台窗口偶发渲染慢，等到 30 秒再判「没有流」。
    for (let i = 0; i < 60 && !activeInfo(); i++) await sleep(500);
    if (!activeInfo()) {
      // 兜底：点顶部「推荐」把页面切回推荐流（首页有时落在精选网格页，
      // 那里根本没有 feed-active-video，只能靠导航切回来）。
      const nav = Array.from(document.querySelectorAll('a,div,span'))
        .find(e => /^推荐$/.test(String(e.textContent || '').trim()) && e.offsetParent);
      if (nav) { try { nav.click(); } catch (e) { /* 忽略 */ } await sleep(4000); }
    }
    if (!activeInfo()) {
      return { items: [], error: '未进入视频信息流（可能是登录墙或空推荐）',
               diag: { feed: 0, bodyLen: (document.body.innerText || '').length,
                       href: location.href,
                       activeMarker: !!document.querySelector('[data-e2e="feed-active-video"]'),
                       visiblePlayers: Array.from(document.querySelectorAll('video')).filter(visible).length,
                       loginWall: /扫码登录|登录后查看|请先登录/.test((document.body.innerText || '').slice(0, 3000)) } };
    }
    if (Array.from(document.querySelectorAll('#captcha_container,[data-e2e="verify-dialog"]')).some(el => {
      const r=el.getBoundingClientRect(),s=getComputedStyle(el);
      return r.width>20&&r.height>20&&r.right>0&&r.bottom>0&&r.left<innerWidth&&r.top<innerHeight&&
        s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity)>.05;
    })) {
      return { items: [], verifyHint: true, error: '被安全验证页拦住' };
    }
    const items = [], seen = {};
    let stuck = 0;
    for (let round = 0; round < limit * 4 + 4 && items.length < limit; round++) {
      if (over()) break;
      if (Array.from(document.querySelectorAll('#captcha_container,[data-e2e="verify-dialog"]')).some(el => {
        const r=el.getBoundingClientRect(),s=getComputedStyle(el);
        return r.width>20&&r.height>20&&r.right>0&&r.bottom>0&&r.left<innerWidth&&r.top<innerHeight&&
          s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity)>.05;
      })) {
        return { items: [], verifyHint: true, error: '被安全验证页拦住' };
      }
      const current = activeInfo();
      const box = current && current.root;
      if (!box) break;
      if (current.live) {
        if (!${CLICK_FEED_NEXT_JS}) break;
        // 直播卡片切换后，编号可能晚于箭头动画挂载；等待确认新视频再继续读取。
        for (let wait = 0; wait < 15 && !over(); wait++) {
          await sleep(300);
          const next = activeInfo();
          if (next && !next.live && /^\\d{6,}$/.test(String(next.id || idOf(next.root) || ''))) break;
        }
        continue;
      }
      const vid = String(current.id || idOf(box) || '');
      if (!/^\\d{6,}$/.test(vid)) {
        const diag = { activeMarker: !!document.querySelector('[data-e2e="feed-active-video"]'),
          visiblePlayers: current.visiblePlayers || 1, href: location.href,
          bodyLen: (document.body.innerText || '').length };
        if (!items.length) return { items: [], error: '识别到可见视频，但页面没有提供可核对的视频编号', diag };
        break;
      }
      if (vid && !seen[vid]) {
        seen[vid] = 1;
        // 标题优先取 video-desc（干净正文）；退回到 video-info 时前面会带
        // 「@作者 · 6天前」，下面按这个模式剥掉。
        const desc = box.querySelector('[data-e2e="video-desc"]');
        const info = box.querySelector('[data-e2e="video-info"]');
        let title = desc ? (desc.innerText || '') : (info ? (info.innerText || '') : '');
        title = String(title).replace(/\\s+/g, ' ').trim();
        const cut = title.indexOf('合集：');
        if (cut > 0) title = title.slice(0, cut).trim();
        if (!desc) title = title.replace(/^@[^·]{1,24}·\\s*\\S*?前\\s*/, '').trim();
        const links = Array.from(box.querySelectorAll('a[href*="/user/"]'));
        const who = links.find(a => (a.innerText || '').trim()) || links[0] || null;
        const href = who ? String(who.getAttribute('href') || '') : '';
        // 头像链接里往往只有 <img>，昵称读不到。抖音把「@昵称 · 时间」放在
        // video-info 首行，退一步从这里抠昵称 —— 排除作者要靠它才生效。
        let author = who ? (who.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40) : '';
        if (!author && info) {
          const head = String(info.innerText || '').replace(/\\s+/g, ' ').trim();
          const m = /^@([^\\s·]{1,40})/.exec(head);
          if (m) author = m[1];
        }
        author = String(author || '').replace(/^@+/, '').trim();
        const infoText = String((info && info.innerText) || '');
        const timeNode = (info && info.querySelector?.('time[datetime]')) || box.querySelector('time[datetime]');
        const publishedAt = timeNode && timeNode.getAttribute('datetime') || '';
        const when = infoText.match(/(\\d{4}年\\d{1,2}月\\d{1,2}日|\\d{1,2}月\\d{1,2}日|\\d+\\s*(?:分钟|小时|天|周|个月|年)前|刚刚)/)
          || infoText.match(/(\\d{4}-\\d{1,2}-\\d{1,2})/)
          || infoText.match(/(\\d{1,2}-\\d{1,2})/);
        const adMarker = box.querySelector('[data-e2e*="ad"], [aria-label*="广告"], [class*="ad-badge"]');
        const adContext = (String((info && info.innerText) || '') + ' ' +
          String((adMarker && (adMarker.innerText || adMarker.getAttribute('aria-label'))) || '') + ' ' +
          String(box.innerText || '')).replace(/\\s+/g, ' ');
        const disclosedAd = /(?:^|[\\s·])(?:广告|赞助|商业推广|品牌合作|推广内容)(?:$|[\\s·])/i.test(adContext);
        const promoCard = /查看详情|立即咨询|预约咨询|马上预约/.test(adContext) &&
          /已有.{0,18}(?:用户|客户|人).{0,12}(?:咨询|预约)|(?:卖房|买房|租房|优惠|折扣|下单|购买|招商|加盟|留资)/.test(adContext);
        items.push({
          videoId: vid,
          url: 'https://www.douyin.com/video/' + vid,
          title: title.slice(0, 200),
          description: title.slice(0, 500),
          author,
          authorUrl: href.indexOf('//') === 0 ? 'https:' + href : href,
          publishedAt,
          publishedText: when ? when[0] : '',
          isAd: disclosedAd || promoCard,
        });
        stuck = 0;
      } else {
        // 翻页偶尔不生效（视频还在起播）：同一屏连着 3 次没换就收工，别空转
        stuck += 1;
        if (stuck >= 3) break;
      }
      // 达到本次读取数量就停在当前视频。尤其 limit=1 的单遍流程，
      // 不能先切到下一条再把刚读到的这条重新打开。
      if (items.length >= limit) break;
      const n = arrow();
      if (!n) break;
      // 翻页不是「点一下就到」：视频要起播才换 data-e2e-vid，直接固定等待
      // 经常读到同一条（推荐流尤其慢）。这里轮询到 vid 真的变了为止。
      try { n.click(); } catch (e) { break; }
      await sleep(dwell);
      let moved = false;
      for (let t = 0; t < 8; t++) {
        if (over()) break;
        const now = activeInfo();
        if (now && now.id && String(now.id) !== vid) { moved = true; break; }
        if (t === 3) { try { arrow() && arrow().click(); } catch (e) { /* 忽略 */ } }
        await sleep(700);
      }
      if (!moved) {
        stuck += 1;
        if (stuck >= 2) break;
      }
    }
    return { items, truncated: over() && items.length < limit,
             diag: { items: items.length, budgetMs: budget, elapsedMs: Date.now() - t0,
             activeMarker: !!document.querySelector('[data-e2e="feed-active-video"]'),
             visiblePlayers: Array.from(document.querySelectorAll('video')).filter(visible).length,
             cards: document.querySelectorAll('[data-e2e="feed-item"]').length } };
  } catch (e) { return { items: [], error: String((e && e.message) || e) }; }
})()`;

/**
 * 视频入口（网格页）：喜欢列表 / 话题页是瀑布流卡片，卡片本身就是
 * /video/ 链接，滚动加载即可。卡片正面写的是「点赞数 + 标题」，
 * 所以要把开头那个数字去掉，否则标题会变成「412.8万 下个路口…」。
 */
const GRID_LIST_JS = `(async () => {
  try {
    const limit = __LIMIT__;
    const boxSel = __BOX__;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    let box = null;
    for (let i = 0; i < 20 && !box && boxSel; i++) {
      box = document.querySelector(boxSel);
      if (!box) await sleep(500);
    }
    const root = box || document;
    const items = [], seen = {};
    for (let s = 0; s < 10 && items.length < limit; s++) {
      const links = Array.from(root.querySelectorAll('a[href*="/video/"]'));
      for (const a of links) {
        if (items.length >= limit) break;
        // 页脚「相关推荐」也是 /video/ 链接，混进来会把话题页读成一堆无关视频
        if (a.closest('[data-e2e="page-footer"]')) continue;
        const href = String(a.getAttribute('href') || '');
        const m = /\\/video\\/(\\d{6,})/.exec(href);
        if (!m || seen[m[1]]) continue;
        seen[m[1]] = 1;
        const card = a.closest('li') || a.parentElement || a;
        let title = String((card.innerText || a.innerText || '')).replace(/\\s+/g, ' ').trim();
        title = title.replace(/^[\\d.]+\\s*[万wW]?\\s+/, '').trim();
        items.push({ videoId: m[1], url: 'https://www.douyin.com/video/' + m[1],
                     title: title.slice(0, 200), author: '', authorUrl: '', publishedText: '' });
      }
      if (items.length >= limit) break;
      window.scrollBy(0, 1200);
      await sleep(900);
    }
    return { items, diag: { items: items.length,
             cards: root.querySelectorAll('a[href*="/video/"]').length, boxFound: !!box } };
  } catch (e) { return { items: [], error: String((e && e.message) || e) }; }
})()`;

/** 推荐页：真实浏览（滚动 + 停留），可选点赞；只做被允许的次数，不多点一次 */
const WARMUP_JS = `(async () => {
  // 整段包一层 try：页面里任何一次 DOM 访问抛错，Electron 只会回
  // 「Script failed to execute」，既没有行号也没有原因，只能盲猜。
  try {
  const commandId = window.__warmupCommandId;
  const stopped = () => window.__warmupStop || window.__warmupCommandId !== commandId;
  const checkStopped = () => {
    if (stopped()) throw Object.assign(new Error('已手动停止'), { stopped: true });
  };
  const sleep = async (ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      checkStopped();
      await new Promise(r => setTimeout(r, Math.min(100, until - Date.now())));
    }
    checkStopped();
  };
  const scrolls = Math.max(1, Math.min(__SCROLLS__, 20));
  const dwell = Math.max(400, Math.min(__DWELL__, 60000));
  const deadlineMs = __DEADLINE__;
  const likeMax = Math.max(0, Math.min(__LIKE_MAX__, 5));
  // 页面「养号」设置的是点赞概率（%）。没给概率时退回旧的「每轮上限」语义：
  // likeMax=0 表示不点赞；给了概率则每屏掷一次骰，上限默认等于屏数。
  const likeProb = Math.max(0, Math.min(__LIKE_PROB__, 100));
  const collectProb = __COLLECT_PROB__;
  const shareProb = __SHARE_PROB__;
  const keywords = __TITLE_KEYWORDS__;
  const persona = __HAS_PERSONA__;
  const filtered = keywords.length > 0 || persona;
  const likeCap = likeProb > 0 ? (likeMax > 0 ? likeMax : scrolls) : likeMax;

  // 抖音首页会先渲染导航、再异步挂视频流；精选页甚至没有视频卡片。
  // 不等就直接找点赞按钮，结论永远是「没找到」—— 这里先等视频出现，最多 10s。
  const hasVideo = () => !!document.querySelector('[data-e2e="feed-active-video"], [data-e2e="feed-live"]');
  for (let w = 0; w < 20 && !hasVideo(); w++) await sleep(500);
  if (!hasVideo()) {
    // 兜底：点顶部「推荐」把页面切回推荐流。
    // 只认「推荐」——以前 /^(推荐|精选)$/ 会命中「精选」标签，把页面从推荐流
    // 切到精选页，那里根本没有点赞控件，于是每轮都是「无点赞按钮」。
    const nav = Array.from(document.querySelectorAll('a,div,span'))
      .find(e => /^推荐$/.test(String(e.textContent || '').trim()) && e.offsetParent);
    checkStopped();
    if (nav) { try { nav.click(); } catch (e) {} await sleep(3500); }
  }

  const acts = [];
  const watchedIds = new Set();
  let filteredOut = 0;
  let judgeUnavailable = 0;
  let liked = 0;
  let needDetail = 0; // 骰子中了要点赞，但信息流上没有控件 → 交给详情页
  let unconfirmed = 0; // 连续多少屏没确认视频在播（单屏跳过，连续 3 屏才判失败）
  let liveSkips = 0;
  const activeId = () => document.querySelector('[data-e2e="feed-active-video"]')?.getAttribute('data-e2e-vid') || '';
  const liveCard = () => !!(${FIND_LIVE_FEED_JS});
  let lastVideoId = '';
  const blocker = () => {
    if (${VISIBLE_VERIFICATION_JS}) return '推荐流需要人工验证，养号已停止';
    if (document.querySelector('#login-pannel,[data-e2e="login-guide"],.login-mask')) return '推荐流需要重新登录，养号已停止';
    return '';
  };
  const waitForVideo = async () => {
    const latestStart = deadlineMs ? deadlineMs - (filtered ? 600 : dwell + 600) : Infinity;
    const until = Math.min(Date.now() + 4500, latestStart);
    while (true) {
      checkStopped();
      if (Date.now() > latestStart) return {deadline:true};
      const blocked = blocker();
      if (blocked) return {error:blocked, blocked:true};
      if (liveCard()) return {live:true};
      const active = document.querySelector('[data-e2e="feed-active-video"]');
      const videoId = active?.getAttribute('data-e2e-vid') || '';
      const player = active?.querySelector('video');
      if (videoId && player) return {active, videoId, player};
      if (Date.now() >= until) {
        if (until === latestStart) return {deadline:true};
        return {active, videoId};
      }
      await sleep(Math.min(200, until - Date.now()));
    }
  };
  const waitForSwitch = async (videoId, startedLive, limit) => {
    const until = Math.min(limit, deadlineMs || Infinity);
    while (true) {
      checkStopped();
      if (deadlineMs && Date.now() >= deadlineMs) return {deadline:true};
      const blocked = blocker();
      if (blocked) return {error:blocked, blocked:true};
      const id = activeId();
      const live = liveCard();
      if ((!live && id && id !== videoId && (!startedLive || !watchedIds.has(id))) ||
          (!startedLive && live)) return {moved:true};
      if (Date.now() >= until) return null;
      await sleep(Math.min(200, until - Date.now()));
    }
  };
  const advanceFeed = async (videoId, {startedLive = false, incomplete = false} = {}) => {
    checkStopped();
    if (deadlineMs && Date.now() >= deadlineMs) return {deadline:true};
    const blocked = blocker();
    if (blocked) return {error:blocked, blocked:true};
    if (!startedLive && liveCard()) return {moved:true};
    const arrow = document.querySelector('[data-e2e="video-switch-next-arrow"]');
    if (!startedLive && arrow) {
      try { arrow.click(); } catch (_) { /* 用滚动恢复 */ }
      const result = await waitForSwitch(videoId, startedLive, Date.now() + 4500);
      if (result) return result;
    }
    const strategies = startedLive
      ? ['exit-live', 'next-arrow', 'next-arrow', 'down', 'wheel', 'page-down']
      // 推荐流偶发滚轮切不动（真机 2026-12-19：连续 wheel 都没切成，被判失败）；
      // 补方向键兜底。宿主 recoverSwitch 已支持 down/page-down 发键。
      : ['wheel', 'wheel', 'down', 'wheel', 'page-down'];
    for (let attempt = 0; attempt < strategies.length; attempt++) {
      checkStopped();
      if (deadlineMs && Date.now() >= deadlineMs) return {deadline:true};
      const until = Math.min(Date.now() + 2600, deadlineMs || Infinity);
      window.__warmupSwitchRequest = { videoId, startedLive, incomplete,
        strategy:strategies[attempt], attempt:attempt + 1, until };
      try {
        const result = await waitForSwitch(videoId, startedLive, until);
        if (result) return result;
      } finally {
        window.__warmupSwitchRequest = null;
      }
    }
    return {error:startedLive
      ? '按退出直播、下一条、方向键和滚轮恢复后仍未确认新视频，养号已停止'
      : '切换后未检测到新视频，滚动恢复后仍未确认切换，养号已停止'};
  };
  for (let i = 1; i <= scrolls; i++) {
    checkStopped();
    if (deadlineMs && Date.now() + (filtered ? 600 : dwell + 600) > deadlineMs) break;
    // 2026-12-19：研判服务不可用（模型欠费等）时本屏走「普通浏览、不互动」兜底，
    // 不计入筛掉数、也不误点赞，避免账号空转 0 浏览。每屏重置。
    let judgeDegraded = false;
    const entry = await waitForVideo();
    if (entry.deadline) break;
    if (entry.error) return {actions:acts,liked:0,...entry};
    if (entry.live) {
      if (++liveSkips > 3) return {actions:acts,liked:0,error:'连续遇到直播内容且无法恢复视频流，养号已停止'};
      const result = await advanceFeed(lastVideoId, {startedLive:true});
      if (result.deadline) break;
      if (result.error) return {actions:acts,liked:0,...result};
      i--;
      continue;
    }
    const {active, videoId, player} = entry;
    if (!active) {
      return {actions:acts,liked:0,error:'未进入可验证的视频推荐流，不把网格页滚动计入浏览'};
    }
    liveSkips = 0;
    if (!videoId || !player) {
      if (++unconfirmed >= 3) {
        return {actions:acts,liked:0,error:'连续 3 屏无法核实视频编号或播放器，养号已停止'};
      }
      const result = await advanceFeed(videoId, {incomplete:true});
      if (result.deadline) break;
      if (result.error) return {actions:acts,liked:0,...result};
      i--;
      continue;
    }
    lastVideoId = videoId;
    const readyVideo = () => activeId() === videoId && !liveCard() &&
      document.querySelector('[data-e2e="feed-active-video"]')?.querySelector('video') === player;
    const readTitle = () => String(active.querySelector(
      '[data-e2e="video-desc"], [data-e2e="detail-video-desc"], [data-e2e="video-title"]')?.innerText || '').trim();
    let title = readTitle();
    if (filtered) {
      const titleUntil = Math.min(Date.now() + 1200, deadlineMs || Infinity);
      while (!title && readyVideo() && !blocker() && Date.now() < titleUntil) {
        await sleep(Math.min(100, titleUntil - Date.now()));
        title = readTitle();
      }
      const normalized = title.normalize('NFKC').toLowerCase();
      let matched = keywords.some(word => {
        // 英文缩写要按词匹配，避免「AI」命中「train」里的两个字母。
        for (let at = normalized.indexOf(word); at >= 0; at = normalized.indexOf(word, at + 1)) {
          const adjacent = (left, right) => /[a-z0-9]/.test(left || '') && /[a-z0-9]/.test(right || '');
          if (!adjacent(normalized[at - 1], word[0]) &&
              !adjacent(word[word.length - 1], normalized[at + word.length])) return true;
        }
        return false;
      });
      if (!matched && persona && title) {
        const until = Math.min(Date.now() + 5800, deadlineMs || Infinity);
        const judge = {videoId, title:title.slice(0, 500), until};
        window.__warmupJudgeRequest = judge;
        try {
          while (!judge.done && readyVideo() && !blocker() && Date.now() < until) {
            await sleep(Math.min(100, until - Date.now()));
          }
          judgeDegraded = judge.degraded === true;
          matched = judge.matched === true;
          if (typeof judge.matched !== 'boolean' && !judgeDegraded) judgeUnavailable++;
        } finally {
          window.__warmupJudgeRequest = null;
        }
      }
      // 研判服务不可用时，不把视频筛掉；当作普通视频浏览，只是不做互动。
      if (judgeDegraded) matched = true;
      if (!matched || !readyVideo() || watchedIds.has(videoId)) {
        if (!matched) filteredOut++;
        const result = await advanceFeed(videoId, {incomplete:true});
        if (result.deadline) break;
        if (result.error) return {actions:acts,liked:0,filteredOut,judgeUnavailable,...result};
        continue;
      }
    }
    window.__warmupProgress = { phase: 'watching', videoId, startedAt: Date.now() };
    if (!window.__warmupFirstVideoAt) window.__warmupFirstVideoAt = Date.now();
    const began = Date.now();
    if (filtered && player.currentTime > 0.25) {
      try { player.currentTime = 0; } catch (_) {}
    }
    if (player.paused) { try { player.play()?.catch(() => {}); } catch (_) {} }
    const playbackStart = player.currentTime;
    let watchComplete = false;
    if (filtered && playbackStart <= 0.25) {
      let previous = playbackStart;
      let forward = false;
      let progressedAt = Date.now();
      while (readyVideo() && Date.now() - progressedAt < 8000 &&
             (!deadlineMs || Date.now() < deadlineMs)) {
        if (blocker()) break;
        const position = player.currentTime;
        const duration = player.duration;
        const nearEnd = Number.isFinite(duration) && duration > 0 &&
          previous >= duration - Math.min(0.8, duration / 3);
        if (player.readyState >= 2 && forward &&
            (player.ended || (nearEnd && position < previous))) {
          watchComplete = true;
          break;
        }
        if (position > previous) { forward = true; progressedAt = Date.now(); }
        previous = position;
        await sleep(Math.min(100, deadlineMs ? Math.max(0, deadlineMs - Date.now()) : 100));
      }
    } else if (!filtered) {
      await sleep(dwell);
    }
    if (deadlineMs && Date.now() >= deadlineMs && filtered && !watchComplete) break;
    const sameVideo = readyVideo();
    const played = filtered ? watchComplete : player.readyState >= 2 && !player.paused &&
      (player.currentTime > playbackStart + 0.1 || player.currentTime < playbackStart);
    if (!sameVideo || liveCard() || !played || watchedIds.has(videoId)) {
      // 一屏没确认播放就整轮失败太重：后台窗口偶发自动播放被拒、视频刚好播完，
      // 都会让 2 分钟的养号在第 4 屏就中断（真机连续两次撞上）。
      // 这里跳过这一屏、多等一拍再切下一条；连续 3 屏都确认不了才判本轮失败。
      // 期间一屏都不计入浏览数，不伪造数据。
      unconfirmed += 1;
      if (unconfirmed >= 3) {
        return {actions:acts,liked:0,error:'连续 3 屏都没确认视频在播放，停止本轮'};
      }
      const result = await advanceFeed(videoId);
      if (result.deadline) break;
      if (result.error) return {actions:acts,liked:0,...result};
      continue;
    }
    unconfirmed = 0;
    watchedIds.add(videoId);
    // 研判服务不可用时只浏览不互动：没有 AI 确认人设匹配，就不冒险点赞/收藏/转发。
    // 视频照样计入浏览数、时长照样推进，账号不再空转。
    const canInteract = !judgeDegraded;
    const like = canInteract && needDetail < likeCap && (likeProb === 0 || Math.random() * 100 < likeProb);
    if (like) needDetail++;
    const likeNote = judgeDegraded ? 'judge-unavailable' :
      like ? 'unconfirmed' : likeCap === 0 ? 'not-attempted' :
        needDetail >= likeCap ? 'cap-reached' : 'skip-by-probability';
    const action = { round: i, videoId, dwellMs: Date.now() - began, like: likeNote,
      watchComplete, caption: title.slice(0, 50) };
    acts.push(action);
    const collect = canInteract && collectProb > 0 && Math.random() * 100 < collectProb;
    const copy = canInteract && shareProb > 0 && Math.random() * 100 < shareProb;
    if ((like || collect || copy) && !blocker()) {
      const until = Math.min(Date.now() + 6500, deadlineMs || Infinity);
      const request = {videoId, like, collect, copy, until};
      window.__warmupActionRequest = request;
      try {
        while (!request.result && Date.now() < until) await sleep(Math.min(100, until - Date.now()));
        if (like && request.result?.like) {
          action.like = request.result.like;
          if (action.like === 'liked') liked++;
        }
        if (collect) action.collection = request.result?.collection || 'unconfirmed';
        if (copy) action.linkCopy = request.result?.linkCopy || 'unconfirmed';
      } finally {
        window.__warmupActionRequest = null;
      }
    }
    if (deadlineMs && Date.now() + 600 > deadlineMs) break;
    const result = await advanceFeed(videoId);
    if (result.deadline) break;
    if (result.error) return {actions:acts,liked:0,...result};
  }
  const loginWall = !!document.querySelector('#login-pannel, [data-e2e="login-guide"], .login-mask');
  // 点赞按钮找不到时，把页面上真实存在的 data-e2e 带回去：
  // 否则后端只能写"没找到按钮"，没法判断是选择器过期还是页面类型不对。
  let probe = null;
  if ((likeProb > 0 || likeMax > 0) && liked === 0 && needDetail > 0) {
    const names = Array.from(document.querySelectorAll('[data-e2e]'))
      .map(e => String(e.getAttribute('data-e2e') || '')).filter(Boolean);
    // 把页面上所有像按钮的元素摊出来：抖音精选页的点赞控件没有 data-e2e，
    // 只看 data-e2e 会一直得出"没有按钮"的错误结论。
    const buttons = Array.from(document.querySelectorAll(
      'button, [role="button"], [class*="like"], [class*="Like"], [class*="praise"], [class*="digg"]'))
      .slice(0, 24)
      .map(e => ({
        tag: e.tagName,
        cls: String(e.className || '').slice(0, 56),
        aria: String(e.getAttribute('aria-label') || '').slice(0, 16),
        title: String(e.getAttribute('title') || '').slice(0, 16),
        text: String(e.innerText || '').trim().slice(0, 10),
      }));
    probe = {
      url: location.href,
      title: String(document.title || "").slice(0, 60),
      videoCount: document.querySelectorAll('video').length,
      e2e: Array.from(new Set(names)).slice(0, 30),
      buttons,
      bodyLen: (document.body ? document.body.innerText.length : 0),
      // 精选页/推荐流是单页应用：卡片未必是 <a href="/video/...">，
      // 所以要把「所有带视频地址的锚点」和「页面自己的 data-e2e 名」摊出来，
      // 才能判断该点哪儿进详情页，而不是一直卡在「没解析到视频链接」。
      anchors: Array.from(document.querySelectorAll('a'))
        .map(a => String(a.getAttribute('href') || ''))
        .filter(h => h.indexOf('/video') >= 0 || h.indexOf('modal_id') >= 0)
        .slice(0, 8),
      e2eAll: Array.from(new Set(names)).slice(0, 60),
      // 卡片结构样本：精选页没有 /video/ 锚点，只能靠这段 HTML 判断
      // 「点击该落在哪个节点上」，否则点一次没反应就只能干瞪眼。
      cardHtml: (() => {
        const v = Array.from(document.querySelectorAll('video')).find(x => x.offsetParent);
        if (!v) return '';
        let p = v;
        for (let k = 0; k < 4 && p.parentElement; k++) p = p.parentElement;
        return String(p.outerHTML || '').slice(0, 700);
      })(),
    };
  }
  return { actions: acts, liked, filteredOut, judgeUnavailable, loginWall, probe,
           url: location.href };
  } catch (e) {
    return { actions: [], liked: 0, error: String((e && e.message) || e).slice(0, 300),
             stopped: !!e.stopped,
             stack: String((e && e.stack) || "").slice(0, 400), url: location.href };
  }
})()`;

/* ------------------------------------------------------------------ 视图管理 */
/**
 * 采集用的窗口。
 *
 * 账号只持有一个原生 WebContentsView，登录、大屏与执行器共用 webContents。
 * 大屏收起后挂回常驻隐藏窗口；始终有宿主，避免未挂载视图停止渲染。
 *
 * 多账号：每个账号一个 partition（cookie/登录态各存各的），一个账号一个常驻窗口。
 * 单账号场景走默认 session —— 现有登录态就在那里，不能平白让用户重扫一次。
 */
function createWorkerWindow(accountId) {
  // resolvePartition（而非 partitionOf）：存量账号的登录态在默认 session，
  // 直接按 id 开新分区会把人「隔」下线 —— 登录墙 0 条（2026-11-14 真机实锤）。
  const partition = resolvePartition(accountId);
  const webPreferences = {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    backgroundThrottling: false, // 后台窗口不节流定时器/动画
    spellcheck: false,
  };
  if (partition) webPreferences.partition = partition; // 不设 = 默认 session
  const win = createWorkerSurface({BrowserWindow, WebContentsView, View, webPreferences});
  // 页面里抛的错只会反映成 "Script failed to execute"，真实原因在渲染进程控制台。
  win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
    const lv = Number(level);
    if (lv >= 2 || /error|uncaught/i.test(String(message))) {
      trace("页面控制台:", String(message).slice(0, 300),
            `line=${line}`, String(sourceId || "").slice(0, 90));
    }
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    trace("渲染进程退出:", (details && details.reason) || "unknown",
          "exit=" + ((details && details.exitCode) ?? ""));
  });
  // 抖音的卡片是「点开就 new tab」的：不接管的话，详情页开在我们看不见的新窗口里，
  // 当前页面一点变化都没有 —— 表现就是「点了卡片但页面里没出现点赞控件」。
  // 这里直接把新窗口的地址在同一窗口里打开，点击才能真的进到视频详情页。
  win.webContents.setWindowOpenHandler(({ url }) => {
    trace("页面请求新窗口:", String(url || "").slice(0, 120));
    if (/^https?:\/\/([a-z0-9-]+\.)?douyin\.com\//i.test(String(url || ""))) {
      setTimeout(() => { win.loadURL(url).catch(() => {}); }, 50);
    }
    return { action: "deny" };
  });
  const { blockNonWebNavigation, installProtocolGuard } = require("./external-url");
  win.webContents.on("will-navigate", blockNonWebNavigation);
  win.webContents.on("will-redirect", blockNonWebNavigation);
  installProtocolGuard(win.webContents);
  trace(`采集窗口已创建（账号 ${accountId || "default"} / ${partition || "默认会话"}）`);
  return win;
}

/** 关掉采集窗口（BrowserWindow 没有 webContents.destroy，要整窗销毁） */
function closeWorker(win) {
  try {
    win.destroy();
  } catch (e) {}
}

/* ------------------------------------------------- 直播采集专用窗口（可见但屏幕外） */
/**
 * 直播页只有在「可见」状态下才渲染聊天区：隐藏窗口里 document.hidden=true，
 * 抖音直播页的虚拟列表永远是空的，采集结果是「已读 0 条」，看起来像坏了。
 *
 * 所以直播采集单独用一个窗口：移到屏幕外（-20000）、不抢焦点、不进任务栏，
 * 页面照常渲染但用户看不到。按账号复用，避免每次采集重建窗口把登录态/指纹打乱。
 */
const liveWindows = new Map(); // 账号 key -> 直播采集窗口

function getLiveWindow(accountId) {
  const key = accountKey(accountId);
  const existing = liveWindows.get(key);
  if (existing && !existing.isDestroyed()) return existing;
  const partition = resolvePartition(accountId);
  const webPreferences = {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    backgroundThrottling: false,
    spellcheck: false,
  };
  if (partition) webPreferences.partition = partition;
  const win = new BrowserWindow({
    show: true,               // 必须可见，否则页面不渲染聊天区
    x: -20000, y: -20000,     // 放到屏幕外，用户看不到
    width: 1280, height: 900,
    skipTaskbar: true,        // 不进任务栏
    focusable: false,         // 不抢焦点
    frame: false,
    hasShadow: false,
    webPreferences,
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const { blockNonWebNavigation, installProtocolGuard } = require("./external-url");
  win.webContents.on("will-navigate", blockNonWebNavigation);
  win.webContents.on("will-redirect", blockNonWebNavigation);
  installProtocolGuard(win.webContents);
  trace(`直播采集窗口已创建（账号 ${accountId || "default"} / ${partition || "默认会话"}）`);
  liveWindows.set(key, win);
  return win;
}

function closeLiveWindows() {
  for (const win of liveWindows.values()) {
    try { win.destroy(); } catch (e) { /* 已销毁 */ }
  }
  liveWindows.clear();
}

/* ------------------------------------- 直播查看窗（真·可见，供人工核对控件） */
/**
 * 「点赞入口 / 福袋抽奖到底在不在页面上」这类问题只能人眼看。
 * 采集窗口虽然 show:true，但位置在屏幕外（-20000），用户看不见；
 * 这里单独开一个**正常摆在屏幕内**的窗口：有系统标题栏、可拖动缩放、可手动点击。
 *
 * 与采集窗口刻意分开（不复用 liveWindows）：
 *   1) 人工点来点去会打乱采集节奏，两者共用会互相干扰；
 *   2) 采集窗口 focusable:false，用户点不动；
 *   3) 用户关掉查看窗时不能连带把正在跑的采集窗口销毁。
 */
const inspectWindows = new Map(); // 账号 key -> 直播查看窗

function getInspectWindow(accountId) {
  const key = accountKey(accountId) || "default";
  const existing = inspectWindows.get(key);
  if (existing && !existing.isDestroyed()) return existing;
  const partition = resolvePartition(accountId);
  const webPreferences = {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    backgroundThrottling: false,
    spellcheck: false,
  };
  if (partition) webPreferences.partition = partition;
  let bounds = { x: 80, y: 60, width: 1280, height: 860 };
  try {
    const { screen } = require("electron");
    const area = screen.getPrimaryDisplay().workArea;
    const width = Math.min(1320, Math.max(960, Math.round(area.width * 0.7)));
    const height = Math.min(900, Math.max(660, Math.round(area.height * 0.88)));
    bounds = { x: Math.round(area.x + (area.width - width) / 2), y: area.y + 8,
      width, height };
  } catch (e) { /* 拿不到屏幕尺寸就用默认值 */ }
  const win = new BrowserWindow({
    ...bounds,
    show: true,
    frame: true,
    resizable: true,
    skipTaskbar: false,
    focusable: true,
    autoHideMenuBar: true,
    title: "抖音直播间 · 人工核对",
    webPreferences,
  });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const { blockNonWebNavigation, installProtocolGuard } = require("./external-url");
  win.webContents.on("will-navigate", blockNonWebNavigation);
  win.webContents.on("will-redirect", blockNonWebNavigation);
  installProtocolGuard(win.webContents);
  win.on("closed", () => inspectWindows.delete(key));
  trace(`直播查看窗口已创建（账号 ${accountId || "default"} / ${partition || "默认会话"}）`);
  inspectWindows.set(key, win);
  return win;
}

// 控件雷达：把视口内「像按钮的小元素」全部吐出来（含纯图标按钮）。
// 抖音直播间的点赞/福袋多是没文字、没 aria-label 的 icon，只能靠坐标+尺寸认。
const INSPECT_CONTROLS_JS = `(() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  const seen = new Set();
  const items = [];
  const alive = (el) => {
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05
      && s.pointerEvents !== 'none';
  };
  const nameOf = (el) => {
    const c = el.className;
    return String(typeof c === 'string' ? c : (c && c.baseVal) || '').slice(0, 60);
  };
  for (const el of document.querySelectorAll('button,[role="button"],[data-e2e],a,div,span,i,svg,img')) {
    const r = el.getBoundingClientRect();
    if (r.width < 18 || r.height < 18 || r.width > 200 || r.height > 200) continue;
    if (r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh) continue;
    if (!alive(el)) continue;
    if (el.querySelectorAll('*').length > 8) continue;   // 跳过容器，只留叶子控件
    const key = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)].join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    const tag = el.tagName.toLowerCase();
    items.push({
      tag,
      cls: nameOf(el),
      e2e: el.getAttribute('data-e2e') || '',
      label: (el.getAttribute('aria-label') || el.getAttribute('title') || '').slice(0, 20),
      txt: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 20),
      icon: tag === 'svg' || !!el.querySelector('svg'),
      x: Math.round(r.left), y: Math.round(r.top),
      w: Math.round(r.width), h: Math.round(r.height),
    });
    if (items.length >= 140) break;
  }
  const body = (document.body && document.body.innerText) || '';
  const m = /([0-9][0-9,.\\s]*[万亿]?)\\s*本场点赞/.exec(body);
  const hit = (re) => items.filter((i) => re.test(i.txt + i.label + i.e2e + i.cls))
    .map((i) => ({ txt: i.txt, label: i.label, e2e: i.e2e, x: i.x, y: i.y, w: i.w, h: i.h }));
  return {
    url: location.href, title: document.title, vw, vh, bodyLen: body.length,
    likeCountText: m ? m[1] : '',
    flags: {
      hasLikeText: /本场点赞/.test(body),
      hasLucky: /福袋|抽奖|幸运/.test(body),
      needsLogin: /需先登录|请先登录|登录后参与/.test(body),
      hasPlayer: !!document.querySelector('[data-e2e="living-container"],.living-container,video'),
    },
    likeCandidates: hit(/赞|like|digg/i),
    luckyCandidates: hit(/福袋|抽奖|幸运|lucky/i),
    items,
  };
})()`;

/** 打开直播间（真可见窗口）→ 扫描控件 → 截图存档。只读，不点任何东西。 */
async function inspectLiveUi(cmd) {
  const url = String(cmd.liveUrl || "").trim();
  if (!url) return { ok: false, error: "缺少直播间地址" };
  const view = getInspectWindow(cmd.accountId);
  const notes = [];
  await loadPage(view, url, Math.max(1500, Number(cmd.waitMs) || 9000));
  await new Promise((r) => setTimeout(r, 2500));
  let first = null;
  try {
    first = await evaluate(view, INSPECT_CONTROLS_JS, 20000);
  } catch (e) {
    // 直播页常见 did-finish-load 不来 / 页面还没稳定：停掉再试一次
    try { view.webContents.stop(); } catch (_) { /* 无进行中的加载 */ }
    await new Promise((r) => setTimeout(r, 1200));
    try {
      first = await evaluate(view, INSPECT_CONTROLS_JS, 20000);
    } catch (e2) {
      return { ok: false, error: "页面脚本执行失败：" + String((e2 && e2.message) || e2).slice(0, 160) };
    }
  }
  // 悬停播放器中部：不少版本把工具栏（含点赞）藏在 hover 里
  let hover = null;
  try {
    const sc = await viewScale(view);
    const vp = (await evaluate(view, "({ w: innerWidth, h: innerHeight })", 6000)) || { w: 1600, h: 900 };
    view.webContents.sendInputEvent({ type: "mouseMove",
      x: Math.round(vp.w * 0.42 * sc.x), y: Math.round(vp.h * 0.55 * sc.y) });
    await new Promise((r) => setTimeout(r, 1200));
    hover = await evaluate(view, INSPECT_CONTROLS_JS, 20000).catch(() => null);
  } catch (e) {
    notes.push("hover:" + String((e && e.message) || e).slice(0, 80));
  }
  const keyOf = (i) => [i.tag, i.x, i.y, i.w, i.h, i.e2e, i.label].join("|");
  const before = new Set(((first && first.items) || []).map(keyOf));
  const added = ((hover && hover.items) || []).filter((i) => !before.has(keyOf(i)));
  let shot = "";
  try {
    const image = await view.webContents.capturePage();
    shot = path.join(__dirname, "_verify", "live-inspect-" + Date.now() + ".png");
    fs.writeFileSync(shot, image.toPNG());
  } catch (e) {
    notes.push("shot:" + String((e && e.message) || e).slice(0, 60));
  }
  try { view.show(); view.focus(); } catch (e) { /* 无窗口管理器时忽略 */ }
  return { ok: true, url: view.webContents.getURL(), shot,
    first, hoverAdded: added, note: notes.join("；") };
}

/**
 * 常驻采集窗口（按账号分池）。
 *
 * 为什么不再「每次指令新建一个窗口」：抖音会按窗口/指纹判断风险，
 * 一次采集一个全新窗口，第二次开始就大概率被丢到「验证码中间页」
 * （实测：第一次拿到 3 条真数据，紧接着再跑就只有 videoLinks=0、bodyLen=4）。
 * 复用同一个窗口后 cookie、UA、设备指纹都稳定，才像正常用户在浏览。
 * 内存代价是一个隐藏窗口（百兆级），换来的是采集可用性。
 *
 * 为什么按账号分：不同账号的 cookie 不能混在同一个 session 里，否则
 * A 的登录态会被 B 覆盖，多账号等于摆设。
 */
const workers = new Map(); // 账号 key -> 常驻原生执行页面（带后台宿主）
let lastWorkerKey = "default";

function accountKey(accountId) {
  const id = String(accountId || "").trim();
  return id || "default";
}

function getWorker(accountId) {
  const key = accountKey(accountId);
  const cur = workers.get(key);
  if (cur && !cur.isDestroyed()) {
    lastWorkerKey = key;
    return cur;
  }
  if (cur) cur.destroy();
  const win = createWorkerWindow(key);
  workers.set(key, win);
  lastWorkerKey = key;
  return win;
}

/** 释放全部常驻窗口（只在停止执行器时调用） */
function releaseWorker() {
  for (const win of workers.values()) closeWorker(win);
  workers.clear();
}

/**
 * 把采集窗口弹到前台，等人处理验证。
 *
 * 为什么必须弹：验证只能人对着页面做，窗口藏在后台等于让整条任务无限空等，
 * 用户只看到「卡住了」却找不到该点哪里。拦截本身不代过、不绕过，只是把
 * 需要人处理的那一页直接摆出来。
 * 只弹不发：不点、不输入、不刷新，页面停在验证页原样等人。
 */
function popForVerify(accountId, where) {
  // 调用方可能传账号 id，也可能直接把 surface 传进来（验证拦截都发生在拿着
  // 这个 surface 干活的地方），两种都认。
  let key = "";
  for (const [k, w] of workers) {
    if (w && (w === accountId || w.view === accountId)) { key = k; break; }
  }
  if (!key) key = accountKey(typeof accountId === "string" ? accountId : lastWorkerKey);
  const win = workers.get(key);
  if (!win || win.isDestroyed()) {
    // 没有常驻窗口时退到最近用过的那个：被拦的账号通常就是它。
    const fallback = workers.get(lastWorkerKey);
    if (!fallback || fallback.isDestroyed()) return false;
    try {
      const shown = typeof fallback.showForVerification === "function"
        ? fallback.showForVerification()
        : (fallback.setSkipTaskbar(false), fallback.show(), fallback.focus(), true);
      if (shown) trace(`验证拦截${where ? "（" + where + "）" : ""}：采集窗口已显示，账号 ${lastWorkerKey}`);
      return !!shown;
    } catch (_) { return false; }
  }
  try {
    const shown = typeof win.showForVerification === "function"
      ? win.showForVerification()
      : (win.setSkipTaskbar(false), win.show(), win.focus(), true);
    if (shown) trace(`验证拦截${where ? "（" + where + "）" : ""}：采集窗口已显示，账号 ${key}`);
    return !!shown;
  } catch (e) {
    trace("验证弹窗失败:", String((e && e.message) || e));
    return false;
  }
}

function notifyVerificationRequired(where, popped) {
  const location = where ? `「${where}」` : "当前页面";
  const message = popped
    ? `采集在${location}被抖音安全验证拦下。验证页已在独立采集窗口显示，请手动完成验证；任务会检测验证解除后继续。`
    : `采集在${location}被抖音安全验证拦下，但自动显示采集窗口失败。请从桌面客户端托盘菜单选择“显示采集窗口”，再手动完成验证。`;
  notify("抖音要求安全验证", message);
}

/**
 * 页面被风控拦到验证页时的统一处理。
 *
 * 合规边界：不代过验证、不破解、不绕过——只把「需要人处理」这件事告诉用户，
 * 并把原因回传，让任务日志写清楚是被拦了，而不是「采到 0 条」。
 * 窗口直接弹到前台（2026-11-18 用户要求）：以前藏在后台 + 托盘提示，
 * 用户看到通知还得自己去托盘找窗口，验证这步本来就只能当场做，藏起来没意义。
 */
function verifyBlocked(view, diag, where) {
  const popped = popForVerify(view, where);
  notifyVerificationRequired(where, popped);
  return {
    ok: false,
    needVerify: true,
    popped,
    diag: diag || {},
    error: popped
      ? `抖音要求安全验证（${where}）：请在采集窗口完成验证后任务自动继续`
      : `抖音要求安全验证（${where}）：自动显示采集窗口失败，请从托盘菜单手动打开`,
  };
}

/**
 * 执行页面脚本（带超时）。
 * 为什么必须带超时：executeJavaScript 在页面卡住时**永不 resolve**
 * （验证码中间页、被拦的导航、渲染进程挂起都会这样），而 tick 的取指循环
 * 会卡在 await 处不前进 → 该账号的槽位永远占着，后端给它的后续指令全石沉大海，
 * 表现为「点开始没反应 / 采集超时」。这里用 race 保证任何情况都会返回。
 */
function evaluate(view, code, timeoutMs = 45000) {
  // 页面里抛错时 Electron 只会回一句 "Script failed to execute …"，看不出哪一行、
  // 也分不清是被拦、页面被冻结还是脚本自身问题。这里在注入代码外再包一层
  // try/catch，把真实错误当成返回值带回来，日志里才追得下去。
  const wrapped = `(async () => {
    try { return await (${code}); }
    catch (e) {
      return { __evalError: String((e && (e.stack || e.message)) || e) };
    }
  })()`;
  let timer = null;
  return Promise.race([
    view.webContents.executeJavaScript(wrapped, true).then((res) => {
      if (res && typeof res === "object" && res.__evalError) {
        throw new Error("页面脚本异常：" + String(res.__evalError).slice(0, 400));
      }
      return res;
    }),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`页面脚本执行超时（${Math.round(timeoutMs / 1000)}s）`)),
        timeoutMs);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

async function loadPage(view, url, waitMs, reload = false) {
  // 非 http(s) 地址直接忽略：导航到「9-」这类文字只会 ERR_INVALID_URL，页面停在空白页。
  if (!/^https?:\/\/[^\s]+$/i.test(String(url || "").trim())) {
    trace("跳过无效地址:", String(url || "").slice(0, 80));
    return false;
  }
  trace("加载页面:", url);
  return new Promise((resolve) => {
    let done = false;
    const finish = (why) => {
      if (done) return;
      done = true;
      trace("页面就绪:", why, String(url).slice(0, 70));
      setTimeout(resolve, waitMs);
    };
    view.webContents.once("did-finish-load", () => finish("did-finish-load"));
    view.webContents.once("did-fail-load", (_e, code, desc) => finish("did-fail-load:" + code + " " + desc));
    if(reload)view.webContents.reloadIgnoringCache();
    else view.webContents.loadURL(url).catch((e) => finish("loadURL-err:" + ((e && e.message) || e)));
    setTimeout(() => finish("timeout-guard"), waitMs + 8000); // 兜底，避免卡死
  });
}

/* 搜索入口：默认「综合」(type=general)，设置页「搜索入口」选「视频」才切 type=video。
   2026-12-28：此前写死 type=video，抖音搜索页默认落在「视频」tab；用户要求从「综合」入口进。 */
function searchTypeOf(cmd) {
  const fmt = String(cmd && (cmd.searchFormat != null ? cmd.searchFormat : cmd.searchTab) || "0").trim();
  return fmt === "1" ? "video" : "general";
}

/* --------------------------------------------------------------- 采集主流程 */
async function collectComments(cmd) {
  const keyword = String(cmd.keyword || "").trim();
  const videoMax = Math.max(1, Math.min(parseInt(cmd.videoMax, 10) || 6, 20));
  if (!keyword) return { ok: false, error: "指令缺少关键词" };

  const view = getWorker(cmd.accountId);
  liveViews.add(view);
  const stats = { videos: 0, comments: 0, keyword };
  const notes = [];
  const diag = {};
  try {
    const searchUrl = `https://www.douyin.com/search/${encodeURIComponent(keyword)}?type=${searchTypeOf(cmd)}`;
    await loadPage(view, searchUrl, 3500);
    const found = await evaluate(view, SEARCH_EXTRACT_JS, 45000);
    diag.search = { videos: (found.videos || []).length, loginWall: found.loginWall, empty: found.emptyHint };
    if (found.loginWall) {
      return {
        ok: false, loginWall: true,
        error: "抖音账号未登录（搜索页弹出登录墙）。请到「账号池」找到该账号重新登录，登录后任务会自动恢复采集",
      };
    }
    const videos = (found.videos || []).slice(0, videoMax);
    if (!videos.length) {
      return { ok: true, comments: [], stats, note: "搜索页未找到视频", diag };
    }

    const comments = [];
    const seen = new Set();
    for (const v of videos) {
      if (!liveViews.has(view)) break; // 已被 stop 释放
      await loadPage(view, v.url, 3200);
      const page = await evaluate(view, commentExtractScript(cmd), 90000);
      stats.videos += 1;
      diag["v" + v.videoId] = page.diag || {};
      if (page.loginWall) {
        notes.push("中途出现登录墙，已停止");
        break;
      }
      for (const c of page.comments || []) {
        const key = `${c.nickname}|${c.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        comments.push({ ...c, videoId: v.videoId, videoUrl: v.url,
          caption: page.caption || v.title || "" });
      }
      await new Promise((r) => setTimeout(r, 1200)); // 视频之间留间隔
    }
    stats.comments = comments.length;
    if (!comments.length) {
      notes.push("视频页没读到评论：可能评论区未展开或选择器需要按真实 DOM 校准");
    }
    return { ok: true, comments, stats, diag, note: notes.join("；") };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), stats, diag };
  } finally {
    // 窗口常驻，不在这里销毁（见 getWorker）
    liveViews.delete(view);
  }
}

/* ------------------------------------------------- 搜索视频 / 读评论 / 浏览 */
async function withView(waitMs, fn, accountId) {
  // 复用常驻窗口，不再每次新建（见 getWorker 的说明）
  const view = getWorker(accountId);
  liveViews.add(view);
  try {
    return await fn(view);
  } finally {
    liveViews.delete(view);
    // 指令结束（含超时/手动停止）后无条件收回 parking：验证弹窗可能中途把独立窗
    // 弹到前台、而 finally 里的 hideQuiet 因为 owner 被大屏抢走不会 hide。
    // 兜底清掉白壳/置顶/标记，避免「执行页没隐藏、一直卡在屏幕上」（2026-12-20）。
    if (typeof view.forceHideParking === "function") {
      try { view.forceHideParking(); } catch (_) {}
    }
  }
}

async function locateCommentLikeTarget(view, targetId, active) {
  if (!/^\d{6,}$/.test(String(targetId || "")))
    return { ok: false, code: "invalid_target_video" };
  const { VIDEO_STATE_JS } = require("./leadgen-read");
  const recommendUrl = "https://www.douyin.com/?recommend=1&from_nav=1";
  const isRecommendUrl = value => {
    try {
      const url = new URL(String(value || ""));
      return url.hostname === "www.douyin.com" && url.pathname === "/" &&
        url.searchParams.get("recommend") === "1";
    } catch (_) { return false; }
  };
  const read = () => evaluate(view, VIDEO_STATE_JS, 10000).catch(() => null);
  if (!isRecommendUrl(view.webContents.getURL())) {
    await loadPage(view, recommendUrl, 3500);
  }

  let state = null;
  for (let i = 0; i < 20; i++) {
    if (!active()) return { ok: false, code: "stopped" };
    state = await read();
    if (state && state.verify) return { ok: false, code: "verification_required" };
    if (state && state.immersiveFeed) break;
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  if (!state || !state.immersiveFeed)
    return { ok: false, code: "recommend_feed_not_ready" };

  // Browse only the recommendation feed. Never open the target URL as a fallback.
  for (let page = 0; page <= 20; page++) {
    if (!active()) return { ok: false, code: "stopped" };
    state = await read();
    if (state && state.verify) return { ok: false, code: "verification_required" };
    if (!state || !state.immersiveFeed)
      return { ok: false, code: "recommend_feed_lost" };
    if (String(state.id || "") === String(targetId))
      return { ok: true, videoId: String(targetId), page };
    if (page === 20) break;
    const previousId = String(state.id || "");
    const shown = typeof view.isShown === "function" && view.isShown();
    const temporarilyShown = !shown && typeof view.showQuiet === "function" && view.showQuiet();
    try {
      const scale = await viewScale(view);
      const vp = scale && scale.vp;
      if (!vp || !view.webContents || typeof view.webContents.sendInputEvent !== "function")
        return { ok: false, code: "recommend_feed_scroll_unavailable" };
      view.webContents.sendInputEvent({ type: "mouseWheel",
        x: Math.round(vp.w * 0.48 * scale.x), y: Math.round(vp.h * 0.5 * scale.y),
        deltaY: Math.round(vp.h * 0.72), wheelTicksY: 4, canScroll: true });
      for (let attempt = 0; attempt < 14; attempt++) {
        if (!active()) return { ok: false, code: "stopped" };
        await new Promise(resolve => setTimeout(resolve, 250));
        const next = await read();
        if (next && next.verify) return { ok: false, code: "verification_required" };
        if (next && next.immersiveFeed && String(next.id || "") !== previousId) {
          state = next;
          break;
        }
      }
    } finally {
      if (temporarilyShown && typeof view.hideQuiet === "function") view.hideQuiet();
    }
  }
  return { ok: false, code: "target_not_found_in_recommend_feed" };
}

/* ------------------------------------------------------------ DOM 采样（只读） */
/**
 * 采样脚本：把「这个页面的结构长什么样」如实带回来，供写选择器用。
 *
 * 为什么需要它：直播监控、群成员、首作互动这些采集器只能靠真实 DOM 校准。
 * 以前靠猜类名（.comment-item、.chat-item 之类）写选择器，线上全落空，
 * 日志只剩「读到 0 条」，分不清是页面没渲染、被风控拦了还是选择器压根不对。
 *
 * 只读：不点、不输入、不发请求，纯遍历 document。
 */
const SAMPLE_DOM_JS = `(() => {
  const out = { title: document.title || "", url: location.href, readyState: document.readyState };
  const bodyText = (document.body && document.body.innerText) || "";
  out.bodyLen = bodyText.length;
  out.loginWall = /扫码登录|登录后查看|请先登录/.test(bodyText.slice(0, 4000));
  const cls = (el) => String((el.className && el.className.baseVal !== undefined
    ? el.className.baseVal : el.className) || "").trim().slice(0, 90);
  const e2e = (el) => el.getAttribute && el.getAttribute("data-e2e") || "";

  // 1) data-e2e 标记：抖音自己的测试锚点，比类名稳。
  const e2es = [];
  document.querySelectorAll("[data-e2e]").forEach((el) => {
    if (e2es.length >= 160) return;
    const t = (el.innerText || "").replace(/\\s+/g, " ").trim();
    e2es.push({ tag: el.tagName.toLowerCase(), e2e: e2e(el), cls: cls(el), text: t.slice(0, 60) });
  });
  out.e2e = e2es;

  // 2) 可滚动容器：聊天/评论流一定是可滚动且子节点多的那个。
  const scrollers = [];
  document.querySelectorAll("div,ul,section,main").forEach((el) => {
    if (el.scrollHeight - el.clientHeight > 40 && el.children.length >= 3) {
      scrollers.push({ tag: el.tagName.toLowerCase(), cls: cls(el), e2e: e2e(el),
        scrollH: el.scrollHeight, clientH: el.clientHeight, children: el.children.length,
        text: (el.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 50) });
    }
  });
  out.scrollers = scrollers.slice(0, 12);

  // 3) 「同构子节点」容器：一个父节点下面挂着 N 个结构相同的子节点，
  //    评论流、聊天流、礼物提示都是这个形状。按子节点数量排序最像的排前面。
  const groups = new Map();
  document.querySelectorAll("div,ul,li,section").forEach((el) => {
    if (el.children.length < 6) return;
    const sig = Array.from(el.children).slice(0, 4).map((c) =>
      c.tagName + "." + cls(c).split(/\\s+/)[0]).join("|");
    if (!sig || sig === "|||") return;
    const key = sig;
    const hit = groups.get(key) || { sig: key, count: 0, parentCls: cls(el), parentE2e: e2e(el),
      childTag: el.children[0].tagName.toLowerCase(), childCls: cls(el.children[0]),
      sample: [] };
    const n = el.children.length;
    if (n > hit.count) {
      hit.count = n; hit.parentCls = cls(el); hit.parentE2e = e2e(el);
      hit.childTag = el.children[0].tagName.toLowerCase();
      hit.childCls = cls(el.children[0]);
    }
    if (hit.sample.length < 3) {
      hit.sample.push(Array.from(el.children).slice(-2)
        .map((c) => (c.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 70)));
    }
    groups.set(key, hit);
  });
  out.rows = Array.from(groups.values()).sort((a, b) => b.count - a.count).slice(0, 10);

  // 4) 末尾若干条叶子文本 + 它的祖先链：用来认清「一条消息」由哪几段组成
  //    （昵称 / 正文 / 等级牌 / 时间），以及各段的类名。
  const chain = (el) => {
    const parts = [];
    let p = el;
    for (let i = 0; i < 7 && p && p !== document.body; i++) {
      parts.unshift(p.tagName.toLowerCase() + (cls(p) ? "." + cls(p).split(/\\s+/).slice(0, 2).join(".") : ""));
      p = p.parentElement;
    }
    return parts.join(" > ");
  };
  const leaves = [];
  const all = document.querySelectorAll("span,div,p,a,li");
  for (let i = all.length - 1; i >= 0 && leaves.length < 70; i--) {
    const el = all[i];
    if (el.children.length !== 0) continue;
    const t = (el.innerText || "").replace(/\\s+/g, " ").trim();
    if (!t || t.length > 90) continue;
    leaves.push({ text: t.slice(0, 80), chain: chain(el) });
  }
  out.leaves = leaves;
  return out;
})()`;

/**
 * 只读 DOM 采样。
 * cmd.url 给了就先跳过去；cmd.script 给了就跑那段脚本（返回值原样带回），
 * 否则跑内置的结构采样。任何情况下都不点、不输入、不写。
 */
async function sampleDom(cmd) {
  const waitMs = Math.max(800, Math.min(parseInt(cmd.waitMs, 10) || 6000, 30000));
  return withView(600, async (view) => {
    // 采样必须采「真渲染出来的页面」：worker 窗口默认是隐藏的，而抖音的列表 / 弹层
    // 在 document.hidden 时压根不渲染 —— 采回来的是空骨架，照着它校准选择器必然错。
    // 只读通道同样需要可见渲染，所以这里统一先 showQuiet（屏幕内 + opacity 0，不抢焦点）。
    if (cmd.visible !== false && typeof view.showQuiet === "function") {
      try { view.showQuiet(); } catch (_) { /* 无窗口管理器时按原样采样 */ }
      await new Promise((r) => setTimeout(r, 350));
    }
    if (cmd.url) await loadPage(view, String(cmd.url), waitMs);
    else await new Promise((r) => setTimeout(r, waitMs));
    // 可选：在页面坐标 (clickX, clickY) 上做一次**真实**鼠标点击，再跑 script。
    // 为什么不用脚本里的 element.click()：抖音是 React + 自研事件层，
    // 脚本合成的 MouseEvent（isTrusted=false）会被直接忽略 —— 精选页点赞踩过这个坑
    // （点了三下 URL 没变、也没有新窗口请求）。顶栏「通知 / 消息」这类弹层同样只认
    // Chromium 输入管道，所以这里走 sendInputEvent。
    if (cmd.clickX != null && cmd.clickY != null) {
      await clickPoint(view, cmd.clickX, cmd.clickY,
                     { wait: Math.max(300, Number(cmd.clickWait) || 1800) });
    }
    const code = String(cmd.script || "").trim() || SAMPLE_DOM_JS;
    const data = await evaluate(view, code, Math.max(8000, waitMs + 8000));
    const pageUrl = view.webContents.getURL();
    if (cmd.script) return { ok: true, url: pageUrl, data };
    return { ok: true, url: pageUrl, ...data };
  }, cmd.accountId);
}

/* ------------------------------------------------------------ 直播监控采集 */
/**
 * 直播间聊天区读取（只读，不点、不输入、不发弹幕）。
 *
 * 直播间 DOM 的类名是带 hash 的（如 `S3vewJ9R Ij9il8sm webcast-chatroom___list`），
 * 但 `webcast-chatroom___*` 这段 BEM 前缀是稳定的，所以按「前缀 + 结构」定位，
 * 不写死 hash 类名，改版后不至于整片采集落空。
 *
 * 返回状态（live / ended / login_required / unknown）与最近若干条事件：
 *   comment 评论、enter 进房、like 点赞、follow 关注、gift 礼物。
 * 后端只把 comment 当线索，其余只计数。
 */
const LIVE_EVENTS_JS = `(() => {
  const out = { title: document.title || "", url: location.href };
  const body = (document.body && document.body.innerText) || "";
  const head = body.slice(0, 4000);
  out.roomTitle = String(out.title || "").replace(/\\s*-\\s*抖音直播\\s*$/, "").trim();
  const list = document.querySelector('[class*="webcast-chatroom___list"]');
  const itemsBox = document.querySelector('[class*="webcast-chatroom___items"]') || list;
  const ended = /直播已结束|已下播|直播结束|主播已离开/.test(head);
  const onAir = !!document.querySelector('[data-e2e="living-container"], .living-container, video');
  const loginWall = /登录后(参与|查看|发表)评论|请先登录/.test(head);
  out.status = ended ? "ended"
    : (loginWall && !itemsBox) ? "login_required"
    : (itemsBox || onAir) ? "live" : "unknown";
  out.listFound = !!list;
  out.itemCount = 0;
  const events = [];
  // 聊天区是虚拟列表：___list > 定位层 > 真正的消息列表 > 消息项。
  // 先沿「单子节点」往下走到出现多个兄弟的那一层（真正的行容器）；
  // 不行再退回按 ___item 前缀找（注意排除 ___items 容器）。
  const pickItems = (root) => {
    if (!root) return [];
    let node = root;
    for (let i = 0; i < 6 && node; i++) {
      if (node.children.length > 1) return Array.from(node.children);
      node = node.firstElementChild;
    }
    const direct = Array.from(root.querySelectorAll('[class*="___item"]'))
      .filter((el) => String(el.className || "").indexOf("___items") < 0);
    if (direct.length) return direct;
    return root ? Array.from(root.children) : [];
  };
  if (itemsBox) {
    const src = pickItems(itemsBox);
    out.itemCount = src.length;
    let lastKey = "";
    for (const el of src.slice(-60)) {
      const raw = (el.innerText || "").replace(/\\s+/g, " ").trim();
      if (!raw) continue;
      const cls = String(el.className || "");
      const nickEl = el.querySelector('[class*="___nickname"]') ||
        el.querySelector('[class*="___user-name"]') || el.querySelector('[class*="nickname"]');
      const textEl = el.querySelector('[class*="___content"]') ||
        el.querySelector('[class*="___content-with-emoji"]') || el.querySelector('[class*="content"]');
      let nickname = nickEl ? (nickEl.innerText || "").trim() : "";
      let content = textEl ? (textEl.innerText || "").trim() : "";
      if (!nickname || !content) {
        const parts = raw.split(/[:：]/);
        if (!nickname) nickname = (parts[0] || "").trim();
        if (!content) content = parts.slice(1).join("：").trim() || raw;
      }
      let kind = "comment";
      if (/___member|___enter|__enter/i.test(cls) || /(来了|进入了?直播间|加入直播间)/.test(raw)) kind = "enter";
      else if (/关注了主播|关注了你/.test(raw)) kind = "follow";
      else if (/(为主播)?点赞/.test(raw)) kind = "like";
      else if (/送出|赠送|礼物/.test(raw) && /送/.test(raw)) kind = "gift";
      else if (/^欢迎(来到|大家)|欢迎来到直播间/.test(raw)) kind = "system";
      if (kind !== "comment") { nickname = nickname || ""; content = raw; }
      // 用户标识：建单侧「用户类型 / 粉丝数量」筛选要按人去主页核对，弹幕行
      // 里的 data-uid / data-user-id 是唯一可靠锚点，没有就只能保留并提示无法核对
      const uidEl = el.matches('[data-uid],[data-user-id]') ? el
        : el.querySelector('[data-uid],[data-user-id]');
      const uid = uidEl ? (uidEl.getAttribute('data-uid') || uidEl.getAttribute('data-user-id') || '') : '';
      // 虚拟列表会把同一条消息渲染成相邻两份，按相邻去重（保留用户后续真的重复发言）
      const sig = kind + "|" + nickname + "|" + content;
      if (sig === lastKey) continue;
      lastKey = sig;
      events.push({ kind, uid: String(uid || '').slice(0, 64),
        nickname: String(nickname).slice(0, 40),
        content: String(content).slice(0, 300), raw: raw.slice(0, 300) });
    }
  }
  out.events = events.map((it) => Object.assign({}, it, {
    key: (it.kind + "|" + it.nickname + "|" + it.content).slice(0, 140),
  }));
  return out;
})()`;

// 调试采样：只在 cmd.debug 时执行，用来现场核对聊天行的用户标识与可点控件
// （直播间的点赞 / 关注 / 福袋按钮没有稳定的 data-e2e，必须按实际 DOM 校准）。
const LIVE_DEBUG_JS = `(() => {
  const itemsBox = document.querySelector('[class*="webcast-chatroom___items"]');
  const list = document.querySelector('[class*="webcast-chatroom___list"]');
  const host = itemsBox || list;
  let rows = [];
  if (host) {
    let n = host;
    for (let i = 0; i < 6 && n; i++) { if (n.children.length > 1) { rows = Array.from(n.children); break; } n = n.firstElementChild; }
  }
  const out = { rowCount: rows.length, rows: [], controls: [],
    loginHint: /需先登录|请先登录|登录后参与/.test((document.body && document.body.innerText) || "") };
  for (const el of rows.slice(-3)) {
    out.rows.push({
      html: el.innerHTML.slice(0, 700),
      links: Array.from(el.querySelectorAll("a[href]")).map((a) => a.getAttribute("href")).slice(0, 4),
      dataAttrs: Array.from(el.querySelectorAll("*[data-uid],*[data-user-id],[data-e2e]"))
        .slice(0, 6)
        .map((n) => (n.getAttribute("data-e2e") || "") + "|" + (n.getAttribute("data-uid") || n.getAttribute("data-user-id") || "")),
    });
  }
  document.querySelectorAll('[data-e2e],button,[role="button"],[class*="like"],[class*="Like"],[class*="lucky"],[class*="Lucky"]').forEach((el) => {
    if (out.controls.length > 40) return;
    const r = el.getBoundingClientRect();
    if (r.width < 8) return;
    const txt = (el.innerText || "").replace(/\\s+/g, " ").trim();
    const e2e = el.getAttribute("data-e2e") || "";
    const label = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (!/赞|关注|福袋|抽奖|参与|领取/.test(txt + e2e + label)) return;
    out.controls.push({ e2e, cls: String(el.className || "").slice(0, 44),
      txt: txt.slice(0, 14), label: label.slice(0, 14),
      x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
  });
  return out;
})()`;

// 控件雷达：把右侧工具栏/操作区里「可点的小图标」全部报出来。
// 直播间的点赞、福袋很多是纯图标按钮（没有文字也没有 aria-label），
// 只能按位置和尺寸定位，先看清实际布局再写选择器。
const LIVE_POINTERS_JS = `(() => {
  const out = [];
  document.querySelectorAll("div,button,span").forEach((el) => {
    if (out.length > 60) return;
    const cs = getComputedStyle(el);
    if (cs.cursor !== "pointer") return;
    const r = el.getBoundingClientRect();
    if (r.width < 16 || r.width > 120 || r.height < 16 || r.height > 120) return;
    if (r.left < 600) return;
    if (el.children.length > 2) return;
    out.push({ cls: String(el.className || "").slice(0, 46), tag: el.tagName,
      txt: (el.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 12),
      x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
      svg: el.querySelectorAll("svg").length });
  });
  return { pointers: out };
})()`;

// 用户卡片探测：点一条聊天行的昵称，看弹出层里有没有「私信」入口和用户主页链接。
// 私信必须拿到能定位到人的标识（sec_uid / 主页链接），拿不到就只能放弃这条路径。
const LIVE_CLICK_NICK_JS = `(() => {
  const itemsBox = document.querySelector('[class*="webcast-chatroom___items"]');
  const list = document.querySelector('[class*="webcast-chatroom___list"]');
  const host = itemsBox || list;
  let rows = [];
  if (host) { let n = host; for (let i = 0; i < 6 && n; i++) { if (n.children.length > 1) { rows = Array.from(n.children); break; } n = n.firstElementChild; } }
  // 从最后一条往前找：必须是一条「昵称：内容」的真人发言（末尾常有系统提示行）
  let row = null, target = null;
  for (let i = rows.length - 1; i >= 0 && !row; i--) {
    const el = rows[i];
    const t = (el.innerText || "").replace(/\\s+/g, " ").trim();
    if (!t.includes("：") && !t.includes(":")) continue;
    row = el;
    for (const cand of el.querySelectorAll("span,div,a")) {
      const ct = (cand.innerText || "").replace(/\\s+/g, " ").trim();
      if (!ct || ct.length > 24 || ct.includes("：")) continue;
      if (getComputedStyle(cand).cursor !== "pointer") continue;
      target = cand; break;
    }
  }
  if (!row) return { ok: false, reason: "no-comment-row" };
  const box = (target || row).getBoundingClientRect();
  return { ok: true, x: box.left + Math.min(box.width / 2, 30), y: box.top + box.height / 2,
    picked: target ? (target.innerText || "").trim().slice(0, 20) : "(row)" };
})()`;

const LIVE_POPUP_DUMP_JS = `(() => {
  const out = { links: [], buttons: [], text: "" };
  document.querySelectorAll('a[href*="/user/"]').forEach((a) => {
    if (out.links.length < 8) out.links.push(a.getAttribute("href"));
  });
  document.querySelectorAll('button,[role="button"],[class*="card"],[class*="Card"]').forEach((el) => {
    const t = (el.innerText || "").replace(/\\s+/g, " ").trim();
    if (!t || t.length > 12 || out.buttons.length > 20) return;
    const r = el.getBoundingClientRect();
    if (r.width < 8) return;
    out.buttons.push({ txt: t, cls: String(el.className || "").slice(0, 34) });
  });
  out.text = ((document.body && document.body.innerText) || "").replace(/\\s+/g, " ").slice(-260);
  return out;
})()`;

/**
 * 主播主页 → 开播检测（监控主播直播用）。
 * 主播开播时主页会出现 live.douyin.com/<webRid> 的入口链接 + 「直播中」标记；
 * 两个证据任一成立才算开播，链接缺失时退回只认标记（点进直播间的路径交给壳跟随跳转）。
 */
const AUTHOR_LIVE_JS = `(() => {
  let roomUrl = "";
  for (const a of document.querySelectorAll('a[href*="live.douyin.com"], a[href*="/live/"]')) {
    const href = String(a.getAttribute('href') || '');
    const m = /live\\.douyin\\.com\\/(\\d{6,})/.exec(href) || /\\/live\\/(\\d{6,})/.exec(href);
    if (m) { roomUrl = 'https://live.douyin.com/' + m[1]; break; }
  }
  let liveBadge = false;
  for (const el of document.querySelectorAll('[class*="live"], [data-e2e], span, div')) {
    const t = (el.innerText || '').trim();
    if (t === '直播中' || t === '正在直播') {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) { liveBadge = true; break; }
    }
  }
  let nickname = "";
  for (const sel of ['[data-e2e="user-info"] [class*="nickname"]', 'h1', '[class*="nickname"]']) {
    const el = document.querySelector(sel);
    const t = (el && el.innerText || '').trim();
    if (t && t.length <= 30) { nickname = t; break; }
  }
  return { isLive: !!(roomUrl || liveBadge), roomUrl, liveBadge, nickname, url: location.href };
})()`;

/**
 * 直播监控：逐个直播间打开并读取聊天区。
 *
 * 为什么不用采集工人窗口（getWorker）：工人窗口是隐藏的，`document.hidden=true`
 * 时抖音直播页不渲染聊天区 —— 实测同一房间在隐藏窗口里 chatroom 列表永远是空的，
 * 「已读 0 条」会被误判成采集器坏了。这里单独开一个「屏幕外但可见」的窗口：
 * 坐标 -20000、skipTaskbar、focusable:false，页面照常渲染，又不打扰用户。
 *
 * 监控主播直播（author_live）：authorUrls 传的是主播主页链接。先开主页检测是否
 * 开播 —— 开播则解析出直播间地址并入本轮采集；未开播回 status:"not_live"，
 * 由后端记「主播未开播」后跳过（下轮检查间隔由任务配置决定）。
 */
async function readLiveEvents(cmd) {
  const authors = (Array.isArray(cmd.authorUrls) ? cmd.authorUrls : [])
    .map((u) => (typeof u === "string" ? u : (u && u.url) || ""))
    .map((u) => String(u || "").trim())
    .filter(Boolean).slice(0, 8);
  const urls = (Array.isArray(cmd.liveUrls) ? cmd.liveUrls : [])
    .map((u) => (typeof u === "string" ? u : (u && u.url) || ""))
    .map((u) => String(u || "").trim())
    .filter(Boolean).slice(0, 5);
  if (!urls.length && !authors.length) return { ok: false, error: "缺少直播间地址" };
  const view = getLiveWindow(cmd.accountId);
  const rooms = [];
  const notes = [];
  liveViews.add(view);
  try {
    // 先解析主播主页：开播的并入 urls 一起读，未开播的直接回 not_live
    const liveAuthors = [];
    for (const authorUrl of authors) {
      if (!liveViews.has(view) || view.isDestroyed()) throw new Error("直播采集已停止");
      await loadPage(view, authorUrl, 9000);
      let info = null;
      try {
        info = await evaluate(view, AUTHOR_LIVE_JS, 15000);
      } catch (first) {
        try { view.webContents.stop(); } catch (e) { /* 无进行中的加载 */ }
        await new Promise((r) => setTimeout(r, 1200));
        try {
          info = await evaluate(view, AUTHOR_LIVE_JS, 15000);
        } catch (second) {
          notes.push("主播主页读取失败：" + String((second && second.message) || second));
          rooms.push(Object.assign({ url: authorUrl, finalUrl: view.webContents.getURL(),
            status: "not_live", note: "主页读取失败，按未开播处理" }, {}));
          continue;
        }
      }
      if (info && info.isLive && info.roomUrl) {
        liveAuthors.push(info.roomUrl);
      } else {
        rooms.push(Object.assign({ url: authorUrl, finalUrl: view.webContents.getURL(),
          status: "not_live",
          nickname: (info && info.nickname) || "",
          note: info && info.isLive ? "检测到直播中但未取到直播间地址" : "主播未开播" }, {}));
      }
    }
    for (const url of urls.concat(liveAuthors)) {
      if (!liveViews.has(view) || view.isDestroyed()) throw new Error("直播采集已停止");
      await loadPage(view, url, 9000);
      let data = null;
      try {
        data = await evaluate(view, LIVE_EVENTS_JS, 20000);
      } catch (first) {
        // 页面还在 provisional load 时 executeJavaScript 会一直排队：停掉再试一次
        try { view.webContents.stop(); } catch (e) { /* 无进行中的加载 */ }
        await new Promise((r) => setTimeout(r, 1200));
        try {
          data = await evaluate(view, LIVE_EVENTS_JS, 20000);
        } catch (second) {
          notes.push(String(url).slice(0, 60) + "：" + String((second && second.message) || second));
        }
      }
      if (cmd.debug) {
        try {
          const dbg = await evaluate(view, LIVE_DEBUG_JS, 15000);
          const ptr = await evaluate(view, LIVE_POINTERS_JS, 15000).catch(() => null);
          data = Object.assign({}, data, { debug: Object.assign({}, dbg, ptr || {}) });
          if (cmd.debug === "shot") {
            // 截图存档：用于现场核对控件位置（只读，不改页面状态）
            try {
              const image = await view.webContents.capturePage();
              const file = path.join(__dirname, "_verify", "live-shot-" + Date.now() + ".png");
              require("fs").writeFileSync(file, image.toPNG());
              data.debug.shot = file;
            } catch (e) {
              data.debug.shot = "failed: " + String((e && e.message) || e).slice(0, 60);
            }
          }
          if (cmd.debug === "popup") {            const pick = await evaluate(view, LIVE_CLICK_NICK_JS, 15000);
            if (pick && pick.ok) {
              const sc = await viewScale(view);
              const point = { x: Math.round(pick.x * sc.x), y: Math.round(pick.y * sc.y) };
              for (const type of ["mouseMove", "mouseDown", "mouseUp"])
                view.webContents.sendInputEvent({ type, ...point, button: "left", clickCount: 1 });
              await new Promise((r) => setTimeout(r, 2600));
              data.debug.popup = Object.assign({ picked: pick.picked },
                await evaluate(view, LIVE_POPUP_DUMP_JS, 15000).catch(() => null));
            } else {
              data.debug.popup = { error: (pick && pick.reason) || "click-failed" };
            }
          }
        } catch (e) { /* 调试信息拿不到不影响采集 */ }
      }
      rooms.push(Object.assign({ url, finalUrl: view.webContents.getURL() }, data || {}));
    }
    return { ok: true, rooms, note: notes.join("；") };
  } finally {
    liveViews.delete(view);
  }
}

/* ------------------------------------------------------------ 群成员采集 */
/**
 * 监控群成员：打开抖音消息页 → 按群名找到群聊 → 设置 → 完整成员面板读取。
 *
 * DOM 链路（2026-11-17 真机侦察，AI智能体教师交流群(4)）：
 *   会话条目 conversationConversationItem{wrapper,rowArea2}（虚拟列表，找不到要滚动）
 *   → 右侧「设置」tab（semi-tabs-tab，文本=「设置」）
 *   → GroupParticipantsoverviewheaderArea（「群聊成员 N/上限」）
 *   → GroupParticipantsdetailparticipantsArea：
 *       detailitemcontainer{ detailitemtitle「群主/管理员(N人)」|「群成员(N人)」,
 *                            detailitemitem「昵称 [群主|管理员]」 }
 * 会话点击必须用完整 mouse 事件序列（mouseover→mousedown→mouseup→click），
 * el.click() 在该页面不生效（同直播间昵称卡片）。
 */
function groupMembersJs(name) {
  return `(async () => {
  const GROUP_NAME = ${JSON.stringify(name)};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dispatch = (el) => {
    const rect = el.getBoundingClientRect();
    for (const type of ["mouseover", "mousedown", "mouseup", "click"])
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window,
        clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }));
  };
  const findConversation = () => {
    for (const el of document.querySelectorAll(
        '[class*="conversationConversationItemrowArea2"], [class*="conversationConversationItemwrapper"]')) {
      if ((el.innerText || "").includes(GROUP_NAME)) return el;
    }
    return null;
  };
  // 虚拟列表：群会话不在视口时逐屏滚动左栏找（最多 10 屏，防呆）
  let item = findConversation();
  if (!item) {
    let scrollBox = null;
    for (const el of document.querySelectorAll('[class*="onversation"], [class*="essionList"]')) {
      if (el.scrollHeight > el.clientHeight + 80) { scrollBox = el; break; }
    }
    for (let i = 0; i < 10 && !item; i++) {
      if (scrollBox) scrollBox.scrollTop += 420;
      await sleep(500);
      item = findConversation();
    }
  }
  if (!item) return { found: false, reason: "会话列表里没有找到该群（虚拟列表滚动后仍未命中）" };
  item.scrollIntoView({ block: "center" });
  await sleep(500);
  dispatch(item);
  await sleep(2500);
  // 群名标题确认真的切过去了（防止点错成普通会话）
  let opened = false;
  for (const el of document.querySelectorAll('[class*="RightPanelHeadertitle"]')) {
    if ((el.innerText || "").includes(GROUP_NAME)) { opened = true; break; }
  }
  if (!opened) return { found: false, reason: "点击后右侧会话标题未出现群名" };
  // 「设置」tab
  let settingTab = null;
  for (const el of document.querySelectorAll('[class*="semi-tabs-tab"]')) {
    if ((el.innerText || "").trim() === "设置") { settingTab = el; break; }
  }
  if (!settingTab) return { found: true, reason: "没找到设置入口", members: [] };
  settingTab.click();
  await sleep(2200);
  // 「群聊成员 N/上限」概览头部 → 完整成员面板
  const header = document.querySelector('[class*="GroupParticipantsoverviewheaderArea"]')
    || document.querySelector('[class*="GroupParticipantsoverviewdescription"]');
  if (!header) return { found: true, reason: "没找到群成员入口", members: [] };
  dispatch(header);
  await sleep(2500);
  // 读完整成员面板：按 detailitemcontainer 分组，title 里有身份分组名
  const members = [];
  let currentRole = "member";
  for (const box of document.querySelectorAll('[class*="detailitemcontainer"]')) {
    const title = (box.querySelector('[class*="detailitemtitle"]') || {}).innerText || "";
    if (/群主/.test(title)) currentRole = "owner";
    else if (/管理员/.test(title)) currentRole = "admin";
    else if (/群成员/.test(title)) currentRole = "member";
    for (const it of box.querySelectorAll('[class*="detailitemitem"]')) {
      const text = (it.innerText || "").replace(/\\s+/g, " ").trim();
      if (!text) continue;
      let role = currentRole;
      let nick = text;
      const m = /^(.*?)\\s*(群主|管理员)$/u.exec(text);
      if (m) { nick = m[1].trim(); role = m[2] === "群主" ? "owner" : "admin"; }
      if (!nick || nick === "邀请") continue;
      if (members.some((x) => x.nickname === nick)) continue;
      members.push({ nickname: nick, role });
    }
  }
  // 关掉成员面板（点头部右上角关闭图标），避免影响下一个群
  const detailHeader = document.querySelector('[class*="GroupParticipantsdetailheaderArea"]');
  if (detailHeader) {
    const closeBtn = detailHeader.querySelector('svg, [class*="semi-icon"], [class*="close"]');
    if (closeBtn) { dispatch(closeBtn); await sleep(800); }
  }
  const countText = ((document.querySelector('[class*="GroupParticipantsoverviewcount"]') || {}).innerText || "").trim();
  return { found: true, members, countText };
})()`;
}

async function readGroupMembers(cmd) {
  const names = (Array.isArray(cmd.groupNames) ? cmd.groupNames : [])
    .map((g) => (typeof g === "string" ? g : (g && (g.name || g.groupName || g.title)) || ""))
    .map((g) => String(g || "").trim())
    .filter(Boolean).slice(0, 20);
  if (!names.length) return { ok: false, error: "缺少群名" };
  // 与直播采集同款「屏幕外但可见」窗口：消息页虚拟列表在隐藏窗口可能不渲染
  const view = getLiveWindow(cmd.accountId);
  liveViews.add(view);
  const groups = [];
  const notes = [];
  try {
    await loadPage(view, "https://www.douyin.com/chat?isPopup=1", 10000);
    const login = await evaluate(view, LOGIN_STATE_JS, 10000).catch(() => null);
    if (login && login.loginWall && !login.loggedIn) {
      return { ok: false, error: "需要登录才能读群聊：请在该账号窗口登录后重试" };
    }
    for (const name of names) {
      if (!liveViews.has(view) || view.isDestroyed()) break;
      let data = null;
      try {
        data = await evaluate(view, groupMembersJs(name), 45000);
      } catch (first) {
        try { view.webContents.stop(); } catch (e) { /* 无进行中的加载 */ }
        await new Promise((r) => setTimeout(r, 1200));
        try {
          data = await evaluate(view, groupMembersJs(name), 45000);
        } catch (second) {
          notes.push(`群「${name}」读取失败：${String((second && second.message) || second)}`);
          groups.push({ name, found: false, members: [], note: "读取失败" });
          continue;
        }
      }
      const row = Object.assign({ name }, data || {});
      groups.push(row);
    }
    return { ok: true, groups, note: notes.join("；") };
  } finally {
    liveViews.delete(view);
  }
}

/* ------------------------------------------------------------ 私信读取（自动回复） */
/**
 * 自动回复的监听源之一：私信。
 *
 * 为什么不能靠「轮询接口」：抖音私信没有公开的 HTTP 接口，未读数与消息正文
 * 只在已登录会话的页面里。壳能拿到登录态，所以读动作放在壳里做、后端只收结构化结果。
 *
 * DOM 依据（2026-11-17 真机采样，账号 1794886618996）：
 *   会话列表  [data-e2e="conversation-item"]
 *             标题 .conversationConversationItemtitle（注意：*ItemtitleWrapper 也命中 * 选择器，必须精确类名）
 *             时间 .ConversationItemTagNextToTitletimeStr
 *             摘要 .ConversationItemHinttextBox
 *   消息面板  .messageMessageListlist > .messageMessageBoxmessageBox（每条）
 *             正文 .MessageItemTextbubbleTextContent
 *             方向 .MessageItemTextisFromMe（有=我发的；没有=对方）
 *             时间 .MessageBoxTimetimeLayout
 *   输入框    .editor-kit-container[contenteditable="true"]（宽 772，可见）
 *
 * 列表是虚拟列表：只渲染视口附近，滚动才能把首屏外的会话带出来。
 */
const DM_CHAT_URL = "https://www.douyin.com/chat?isPopup=1";

/** 会话列表：按滚动屏数累积去重，返回 昵称/时间/摘要/头像数（头像数>1 说明是群）。 */
function dmConversationsJs(scrollScreens) {
  return `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cls = (el) => String((el.className && el.className.baseVal !== undefined
    ? el.className.baseVal : el.className) || "").trim();
  const has = (el, name) => cls(el).split(/\\s+/).includes(name);
  const byClass = (root, name) => [...root.querySelectorAll("*")].filter((e) => has(e, name));
  const read = (it) => {
    const t = byClass(it, "conversationConversationItemtitle")[0];
    const tm = byClass(it, "ConversationItemTagNextToTitletimeStr")[0];
    const pv = byClass(it, "ConversationItemHinttextBox")[0];
    const avatars = it.querySelectorAll('[class*="avatar"] img, [class*="Avatar"] img').length;
    return {
      title: t ? (t.innerText || "").trim() : "",
      time: tm ? (tm.innerText || "").trim() : "",
      preview: pv ? (pv.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 80) : "",
      avatarImgs: avatars,
    };
  };
  const isFolderTitle = (t) => t.indexOf("陌生人消息") === 0 || t.indexOf("陌生人的消息") === 0;
  const seen = new Map();
  const collect = () => {
    for (const it of document.querySelectorAll('[data-e2e="conversation-item"]')) {
      const row = read(it);
      // 「陌生人消息」是折叠入口那一格，不是某个人的会话：当会话返回会被当成
      // 找不到的会话反复重试（还会挡住后面的陌生人会话）。
      if (!row.title || isFolderTitle(row.title)) continue;
      const key = row.title + "|" + row.time + "|" + row.preview;
      if (!seen.has(key)) seen.set(key, row);
    }
  };
  const dispatchClick = (el) => {
    const rect = el.getBoundingClientRect();
    for (const type of ["mouseover", "mousedown", "mouseup", "click"])
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window,
        clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }));
  };
  // 抖音把还没互相关注的人发来的私信折叠在会话列表的「陌生人消息」一格里，
  // 只读 [data-e2e="conversation-item"] 根本看不到里面藏着的人（2026-12-19 真机：
  // 截图里「陌生人消息」未读红点就挂在会话列表，但读出来的 22 个会话里没有它）。
  // 找到这一格就点开，等子会话渲染后再收集；没这格或点不开时保持原行为。
  const openStrangerFolder = () => {
    for (const el of document.querySelectorAll("div, li, button, a, span")) {
      const text = (el.innerText || "").trim();
      const isStranger = text.indexOf("陌生人消息") === 0 || text.indexOf("陌生人的消息") === 0;
      if (!isStranger) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 80 || rect.width > 520 || rect.height < 28 || rect.height > 140) continue;
      if (rect.top < 0 || rect.top > (window.innerHeight || 800)) continue;
      let childHas = false;
      for (const c of el.children) {
        const ct = (c.innerText || "").trim();
        if (ct.indexOf("陌生人消息") === 0 || ct.indexOf("陌生人的消息") === 0) { childHas = true; break; }
      }
      if (childHas) continue;
      dispatchClick(el);
      return true;
    }
    return false;
  };
  collect();
  let strangerOpened = false;
  if (openStrangerFolder()) {
    strangerOpened = true;
    await sleep(1600);
    collect();
    // 折叠层展开后子会话可能分批渲染：再等一拍收一次，避免只收到前几条。
    await sleep(700);
    collect();
  }
  let box = null;
  for (const el of document.querySelectorAll('[class*="conversationConversationList"], [class*="onversation"]')) {
    if (el.scrollHeight > el.clientHeight + 40) { box = el; break; }
  }
  for (let i = 0; i < ${scrollScreens} && box; i++) {
    box.scrollTop += 380;
    await sleep(450);
    collect();
  }
  if (box) box.scrollTop = 0;
  return { url: location.href, conversations: [...seen.values()], scrolled: !!box,
           strangerOpened };
})()`;
}

/**
 * 群聊列表：会话列表里逐行判定「是不是群」，按滚动屏数累积去重。
 *
 * 判定依据（2026-11-18 真机采样，账号 1794886618996）：
 *   群会话头像  <img class="commonConversationIconnoDrag">（IM 群图标），行内没有 .semi-avatar；
 *   单聊头像    <span class="semi-avatar …-img">，行内 .semi-avatar 恰好 1 个。
 * 另有标题带成员数的形式「群名(305)」作为兜底信号。
 * 三条任一命中即算群；信号都带回读取结果，判错时能看出是哪条生效的。
 */
function groupConversationsJs(scrollScreens) {
  return `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cls = (el) => String((el.className && el.className.baseVal !== undefined
    ? el.className.baseVal : el.className) || "").trim();
  const has = (el, name) => cls(el).split(/\\s+/).includes(name);
  const byClass = (root, name) => [...root.querySelectorAll("*")].filter((e) => has(e, name));
  const read = (it) => {
    const t = byClass(it, "conversationConversationItemtitle")[0];
    const tm = byClass(it, "ConversationItemTagNextToTitletimeStr")[0];
    const pv = byClass(it, "ConversationItemHinttextBox")[0];
    const title = t ? (t.innerText || "").trim() : "";
    const groupIcon = !!it.querySelector('img[class*="commonConversationIcon"]');
    const semiAvatar = it.querySelectorAll(".semi-avatar").length;
    const countSuffix = /\\(\\d+\\)\\s*$/.test(title);
    return {
      name: title,
      time: tm ? (tm.innerText || "").trim() : "",
      preview: pv ? (pv.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 80) : "",
      groupIcon,
      semiAvatar,
      countSuffix,
      // 只认「群图标」与「标题带成员数」：semi-avatar 缺失也可能是头像还没渲染
      // （懒加载），单靠它会把未渲染的单聊误判成群聊。
      isGroup: groupIcon || countSuffix,
    };
  };
  const seen = new Map();
  const seenAll = new Map();
  const collect = () => {
    for (const it of document.querySelectorAll('[data-e2e="conversation-item"]')) {
      const row = read(it);
      if (!row.name) continue;
      if (!seenAll.has(row.name)) seenAll.set(row.name, row);
      if (!row.isGroup) continue;
      if (!seen.has(row.name)) seen.set(row.name, row);
    }
  };
  // 列表是虚拟列表：首屏外的会话要滚动才会渲染
  for (let i = 0; i < 30; i++) {
    if (document.querySelector('[data-e2e="conversation-item"]')) break;
    await sleep(500);
  }
  collect();
  let box = null;
  for (const el of document.querySelectorAll('[class*="conversationConversationList"], [class*="onversation"]')) {
    if (el.scrollHeight > el.clientHeight + 40) { box = el; break; }
  }
  for (let i = 0; i < ${scrollScreens} && box; i++) {
    box.scrollTop += 380;
    await sleep(450);
    collect();
  }
  if (box) box.scrollTop = 0;
  const rows = [...document.querySelectorAll('[data-e2e="conversation-item"]')].length;
  return { url: location.href, groups: [...seen.values()],
           all: [...seenAll.values()].slice(0, 60), rows, scrolled: !!box };
})()`;
}

async function readGroupList(cmd) {
  const view = getLiveWindow(cmd.accountId);
  liveViews.add(view);
  try {
    await loadPage(view, DM_CHAT_URL, 9000);
    const login = await evaluate(view, LOGIN_STATE_JS, 10000).catch(() => null);
    if (login && login.loginWall && !login.loggedIn) {
      return { ok: false, error: "需要登录才能读群聊：请在该账号窗口登录后重试" };
    }
    const screens = Math.max(0, Math.min(parseInt(cmd.scrollScreens, 10) || 6, 10));
    const data = await evaluate(view, groupConversationsJs(screens), 45000);
    const groups = (data && data.groups) || [];
    return { ok: true, url: (data && data.url) || "", groups,
      all: (data && data.all) || [],
      rows: (data && data.rows) || 0,
      note: groups.length ? "" : "会话列表里没有识别到群聊：确认账号已加入群聊，或页面还没渲染完" };
  } finally {
    liveViews.delete(view);
  }
}

/** 单个会话：打开 → 读最近 limit 条文本消息（系统卡片不计入）。 */
function dmThreadJs(title, limit) {
  return `(async () => {
  const TITLE = ${JSON.stringify(title)};
  const LIMIT = ${limit};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cls = (el) => String((el.className && el.className.baseVal !== undefined
    ? el.className.baseVal : el.className) || "").trim();
  const has = (el, name) => cls(el).split(/\\s+/).includes(name);
  const byClass = (root, name) => [...root.querySelectorAll("*")].filter((e) => has(e, name));
  const dispatch = (el) => {
    const rect = el.getBoundingClientRect();
    for (const type of ["mouseover", "mousedown", "mouseup", "click"])
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window,
        clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }));
  };
  // 会话列表异步渲染：刚导航过来时列表还是空的，先等最多 15 秒
  for (let i = 0; i < 30; i++) {
    if (document.querySelector('[data-e2e="conversation-item"]')) break;
    await sleep(500);
  }
  const find = () => {
    for (const it of document.querySelectorAll('[data-e2e="conversation-item"]')) {
      const t = byClass(it, "conversationConversationItemtitle")[0];
      if (t && (t.innerText || "").trim() === TITLE) return it;
    }
    return null;
  };
  const findBox = () => {
    for (const el of document.querySelectorAll('[class*="conversationConversationList"], [class*="onversation"]')) {
      if (el.scrollHeight > el.clientHeight + 40) return el;
    }
    return null;
  };
  let box = findBox();
  let item = find();
  if (!item) {
    for (let i = 0; i < 10 && !item; i++) {
      if (box) box.scrollTop += 420;
      await sleep(500);
      item = find();
    }
  }
  if (!item && box) box.scrollTop = 0;
  if (!item) {
    // 陌生人私信被折在「陌生人消息」一格里：点开后重找（找不到就照旧报未命中）。
    // 该格的真实可点元素可能是行容器或内层文本节点，取面积最小的候选点击，
    // 避免点到包住整个列表的父容器。
    const folderCands = [];
    for (const el of document.querySelectorAll("div, li, button, a, span")) {
      const text = (el.innerText || "").trim();
      const isStranger = text.indexOf("陌生人消息") === 0 || text.indexOf("陌生人的消息") === 0;
      if (!isStranger) continue;
      if (el.querySelector('[data-e2e="conversation-item"]')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 60 || rect.width > 520 || rect.height < 24 || rect.height > 140) continue;
      if (rect.top < 0 || rect.top > (window.innerHeight || 800)) continue;
      let childHas = false;
      for (const c of el.children) {
        const ct = (c.innerText || "").trim();
        if (ct.indexOf("陌生人消息") === 0 || ct.indexOf("陌生人的消息") === 0) { childHas = true; break; }
      }
      if (childHas) continue;
      folderCands.push({ el, area: rect.width * rect.height });
    }
    folderCands.sort((a, b) => a.area - b.area);
    if (folderCands.length) {
      dispatch(folderCands[0].el);
      await sleep(1800);
      item = find();
      box = findBox();
      for (let i = 0; i < 12 && !item; i++) {
        if (box) box.scrollTop += 420;
        await sleep(500);
        item = find();
      }
      // 折叠层里可能在底部才渲染目标：再把列表滚回顶部找一轮
      if (!item && box) {
        box.scrollTop = 0;
        await sleep(500);
        item = find();
      }
    }
  }
  if (!item) return { found: false, title: TITLE, reason: "会话列表里没有找到该会话（滚动后仍未命中）" };
  item.scrollIntoView({ block: "center" });
  await sleep(400);
  dispatch(item);
  await sleep(2600);
  const headTitle = [...document.querySelectorAll('[class*="RightPanelHeadertitle"]')]
    .map((e) => (e.innerText || "").trim()).filter(Boolean);
  const opened = headTitle.some((t) => t === TITLE || t.indexOf(TITLE) === 0);
  // 群聊判定（2026-11-17 真机校准）：群会话右侧标题带成员数「群名(305)」，
  // 且面板有 groupTabs/groupTabPane（聊天/公告/收藏/设置）、群公告卡片。
  // 三条任一命中即判群 —— 自动回复默认不碰群聊，误判成单聊会往 300 人群里发话术。
  const isGroup = !!document.querySelector(
      '[class*="componentsRightPanelgroupTabs"], [class*="groupTabPane"], [class*="MessageItemGroupNotice"]')
    || /\\(\\d+\\)\\s*$/.test(headTitle[0] || "");
  const list = document.querySelector('[class*="messageMessageListlist"]') || document;
  const boxes = [...list.querySelectorAll('[class*="messageMessageBoxmessageBox"]')];
  const messages = [];
  for (const b of boxes) {
    const body = b.querySelector('[class*="MessageItemTextbubbleTextContent"]');
    if (!body) continue;
    const timeEl = b.querySelector('[class*="MessageBoxTimetimeLayout"]');
    const text = (body.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 500);
    if (!text) continue;
    messages.push({
      time: timeEl ? (timeEl.innerText || "").trim() : "",
      fromMe: !!b.querySelector('[class*="MessageItemTextisFromMe"]'),
      text,
    });
  }
  // 页面 DOM 是「新在上、旧在下」（真机核对：刚发的消息出现在列表最前面）。
  // 这里统一翻成「旧 → 新」，后端只用 messages[-1] 判最后一句是谁说的。
  messages.reverse();
  // 对方主页标识：会话面板里跳主页的 /user/<sec_uid> 锚点。关键词规则勾了
  // 「关注用户」时后端要用它下发 follow-user；读不到就为空，后端会跳过关注
  // （不按昵称猜人）。先在右侧面板里找，找不到再全页兜底一次。
  let uid = '';
  const panel = document.querySelector('[class*="RightPanel"]');
  const scanAnchors = (root) => {
    for (const a of root.querySelectorAll('a[href*="/user/"]')) {
      const m = String(a.href || '').match(/\\/user\\/([^/?#]+)/);
      if (m && m[1]) { uid = m[1]; return true; }
    }
    return false;
  };
  if (!panel || !scanAnchors(panel)) scanAnchors(document);
  return { found: true, title: TITLE, opened, isGroup, headTitle, uid,
    messages: messages.slice(-LIMIT), total: messages.length, url: location.href };
})()`;
}

async function readDmConversations(cmd) {
  const view = getLiveWindow(cmd.accountId);
  liveViews.add(view);
  try {
    await loadPage(view, DM_CHAT_URL, 9000);
    const login = await evaluate(view, LOGIN_STATE_JS, 10000).catch(() => null);
    if (login && login.loginWall && !login.loggedIn) {
      return { ok: false, error: "需要登录才能读私信：请在该账号窗口登录后重试" };
    }
    const screens = Math.max(0, Math.min(parseInt(cmd.scrollScreens, 10) || 0, 8));
    const data = await evaluate(view, dmConversationsJs(screens), 45000);
    const list = (data && data.conversations) || [];
    return { ok: true, url: (data && data.url) || "", conversations: list,
      strangerOpened: !!(data && data.strangerOpened),
      note: list.length ? "" : "私信会话列表为空：可能是该账号没有会话，或页面还没渲染完" };
  } finally {
    liveViews.delete(view);
  }
}

async function readDmThreads(cmd) {
  const titles = (Array.isArray(cmd.titles) ? cmd.titles : [])
    .map((t) => String(t || "").trim()).filter(Boolean).slice(0, 8);
  if (!titles.length) return { ok: false, error: "缺少会话名（titles）" };
  const limit = Math.max(4, Math.min(parseInt(cmd.limit, 10) || 20, 60));
  const view = getLiveWindow(cmd.accountId);
  liveViews.add(view);
  const threads = [];
  const notes = [];
  try {
    await loadPage(view, DM_CHAT_URL, 9000);
    const login = await evaluate(view, LOGIN_STATE_JS, 10000).catch(() => null);
    if (login && login.loginWall && !login.loggedIn) {
      return { ok: false, error: "需要登录才能读私信：请在该账号窗口登录后重试" };
    }
    for (const title of titles) {
      if (!liveViews.has(view) || view.isDestroyed()) break;
      try {
        threads.push(await evaluate(view, dmThreadJs(title, limit), 45000));
      } catch (first) {
        // 页面卡住时停一次再试：虚拟列表偶发长时间不 idle
        try { view.webContents.stop(); } catch (e) { /* 无进行中的加载 */ }
        await new Promise((r) => setTimeout(r, 1200));
        try {
          threads.push(await evaluate(view, dmThreadJs(title, limit), 45000));
        } catch (second) {
          const why = String((second && second.message) || second || "").slice(0, 120);
          notes.push(`会话「${title}」读取失败：${why}`);
          threads.push({ found: false, title, reason: why ? `读取失败：${why}` : "读取失败" });
        }
      }
    }
    return { ok: true, threads, note: notes.join("；") };
  } finally {
    liveViews.delete(view);
  }
}

/* ------------------------------------------------------------ 登录状态检测 */
/**
 * 账号登录态检测（只读，供账号池「检测账号 / 状态同步」用）。
 *
 * 两层判定：
 *  1) Cookie 层：账号分区里有没有 sessionid / sid_guard 等 session cookie ——
 *     没有就直接判未登录，不导航（快，且不惊动页面）。
 *  2) 页面层：有 session cookie 也不一定有效（登出后可能残留 / 过期），
 *     打开抖音首页看有没有登录墙，没有才算真登录。
 *
 * 为什么必须走壳：cookie 在 Electron session（含 httpOnly）里，后端读不到；
 * 页面层的登录墙标记也只有真浏览器里才有。
 */
/**
 * 账号数据采样：只读个人主页的公开计数（关注 / 粉丝 / 获赞 / 作品）。
 *
 * 为什么不用固定选择器：抖音主页改版频繁，data-e2e 有时有有时没有。
 * 这里走三层退让：data-e2e 锚点 → 「关注/粉丝/获赞」文本邻近节点 → 整页文本正则。
 * 三个都拿不到就如实返回空值，绝不把 0 当成「这个账号真的 0 粉丝」。
 */
const ACCOUNT_STATS_JS = `(() => {
  const text = (document.body && document.body.innerText) || '';
  const pick = (sels) => {
    for (const s of sels) {
      const el = document.querySelector(s);
      const v = el && (el.getAttribute('data-count') || el.textContent || '').trim();
      if (v && /^[0-9]+(\\.[0-9]+)?[万wW亿]?$/.test(v)) return v;
    }
    return '';
  };
  const near = (label) => {
    const nodes = [...document.querySelectorAll('div,span,p')].filter(
      el => el.children.length === 0 && (el.innerText || '').trim() === label);
    for (const el of nodes) {
      const box = el.parentElement;
      if (!box) continue;
      const nums = (box.innerText || '').match(/[0-9]+(\\.[0-9]+)?[万wW亿]?/g) || [];
      const other = nums.filter(n => n !== label);
      if (other.length) return other[1] || other[0];
      const sib = el.nextElementSibling;
      const t = sib && (sib.innerText || '').trim();
      if (t && /^[0-9]+(\\.[0-9]+)?[万wW亿]?$/.test(t)) return t;
    }
    return '';
  };
  const fromText = (label) => {
    const m = text.match(new RegExp(label + '\\\\s*[:：]?\\\\s*([0-9]+(?:\\\\.[0-9]+)?[万wW亿]?)'));
    return m ? m[1] : '';
  };
  const nickname = (document.querySelector('[data-e2e="user-name"]')
    || document.querySelector('h1'))?.textContent?.trim() || '';
  const idMatch = text.match(/抖音号\\\\s*[:：]?\\\\s*([A-Za-z0-9_.-]{2,40})/);
  return {
    url: location.href,
    nickname,
    douyinId: idMatch ? idMatch[1] : '',
    following: pick(['[data-e2e="following-count"]']) || near('关注') || fromText('关注'),
    followers: pick(['[data-e2e="fans-count"]', '[data-e2e="followers-count"]']) || near('粉丝') || fromText('粉丝'),
    likes: pick(['[data-e2e="like-count"]', '[data-e2e="total-like"]']) || near('获赞') || fromText('获赞'),
    works: pick(['[data-e2e="work-count"]']) || near('作品') || fromText('作品'),
    loginWall: /扫码登录|登录后查看|请先登录/.test(text.slice(0, 3000)),
    textLen: text.length,
  };
})()`;

const LOGIN_STATE_JS = `(() => {
  const loginWall = !!document.querySelector('#login-pannel, [data-e2e="login-guide"], .login-mask, [class*="login-guide"]');
  // 顶栏出现「登录」按钮 = 未登录；出现头像/昵称 = 已登录。两个证据都拿，取并集。
  let loginButton = false;
  for (const el of document.querySelectorAll('button,span,div,a')) {
    const t = (el.innerText || '').trim();
    if ((t === '登录' || t === '登录/注册') && el.children.length <= 2) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.width < 160 && r.height > 0 && r.height < 60) { loginButton = true; break; }
    }
  }
  let avatar = false;
  for (const el of document.querySelectorAll('[class*="avatar"], img[class*="avatar"]')) {
    const r = el.getBoundingClientRect();
    if (r.width > 18 && r.height > 18 && r.top >= 0 && r.top < 120) { avatar = true; break; }
  }
  const nickname = (document.querySelector('[data-e2e="user-name"]')
    || document.querySelector('header [class*="nickname"]')
    || document.querySelector('[class*="user-info"] [class*="name"]'))?.textContent?.trim() || '';
  return { loginWall, loginButton, avatar, nickname,
           loggedIn: !loginWall && (avatar || !loginButton) };
})()`;

/**
 * 读账号公开数据（关注/粉丝/获赞/作品）。
 *
 * 走的是这个账号自己的分区：默认账号落在默认 session，其余账号落在
 * persist:douyin-<id>，所以读到的必须是「这个账号」的主页，不会串号。
 */
async function readAccountStats(cmd) {
  return withView(2500, async (view) => {
    const url = String(cmd.profileUrl || "https://www.douyin.com/user/self");
    await loadPage(view, url, 4200);
    let stats = await evaluate(view, ACCOUNT_STATS_JS, 15000).catch(() => null);
    if (!stats) return { ok: false, error: "主页读取超时（可能被风控或网络异常）" };
    if (stats.loginWall) {
      return { ok: false, code: "login_required", error: "该账号未登录，读不到主页数据", diag: stats };
    }
    // 主页计数是异步渲染的：一次拿不全就刷一次再读
    if (!stats.followers && !stats.likes) {
      await loadPage(view, url, 4000, true);
      stats = await evaluate(view, ACCOUNT_STATS_JS, 15000).catch(() => stats);
    }
    const filled = ["following", "followers", "likes", "works"].filter(k => stats && stats[k]);
    if (!filled.length) {
      return { ok: false, error: "页面上没有读到关注/粉丝/获赞计数（选择器需按真机校准）",
               diag: { url: stats.url, textLen: stats.textLen, nickname: stats.nickname } };
    }
    return { ok: true, ...stats };
  }, cmd.accountId);
}

async function checkLogin(cmd) {
  const accountId = String(cmd.accountId || "");
  const { session } = require("electron");
  const partition = resolvePartition(accountId);
  const ses = partition ? session.fromPartition(partition) : session.defaultSession;
  let hasSessionCookie = false;
  let cookieNote = "";
  try {
    const cookies = await ses.cookies.get({});
    const names = new Set(cookies.map((c) => c.name));
    hasSessionCookie = ["sessionid", "sid_guard", "sid_ucp_virtual"].some((n) => names.has(n));
    cookieNote = `session cookie: ${hasSessionCookie ? "有" : "无"}`;
  } catch (e) {
    cookieNote = "cookie 读取失败：" + String((e && e.message) || e).slice(0, 120);
  }
  if (!hasSessionCookie) {
    return { ok: true, loggedIn: false, note: cookieNote, diag: { partition: partition || "default" } };
  }
  // cookie 层过了，再用真页面确认（否则「登录了但状态没同步」会换成「残留 cookie 假在线」）
  return withView(500, async (view) => {
    const url = view.webContents.getURL();
    if (!/douyin\.com/.test(url)) await loadPage(view, "https://www.douyin.com/", 3200);
    else await new Promise((r) => setTimeout(r, 1200));
    const st = await evaluate(view, LOGIN_STATE_JS, 12000);
    const loginWall = !!(st && st.loginWall);
    if (loginWall && cmd.reloadOnWall !== false) {
      // 页面可能停在旧状态：强制刷新一次再判，避免「窗口还停在登录页」误判
      await loadPage(view, "https://www.douyin.com/", 3200, true);
      const st2 = await evaluate(view, LOGIN_STATE_JS, 12000);
      return { ok: true, loggedIn: !!(st2 && st2.loggedIn), nickname: (st2 && st2.nickname) || '', note: cookieNote,
               diag: { partition: partition || "default", page: st2 || null, firstPage: st } };
    }
    return { ok: true, loggedIn: !!(st && st.loggedIn), nickname: (st && st.nickname) || '', note: cookieNote,
             diag: { partition: partition || "default", page: st || null } };
  }, accountId);
}

/* --------------------------------------------- 搜索联想词（采集关键词扩词） */
/**
 * 搜索联想词：在搜索框里输入一个词，读下拉联想列表。
 *
 * 背景：页面「采集关键词」弹窗（Settings 里的 keyword-collector）是前端早就做好
 * 的功能，它按「关键词+a」到「关键词+z」逐次查询、收集联想词去重。但后端 6 个
 * keyword-collector-* 通道此前一个都没注册，按钮点了必失败。本指令补的是最底下
 * 那一段：从真实页面里把联想下拉读回来。
 *
 * 为什么必须真实键盘：联想下拉由 React 事件层触发，脚本 setValue / dispatch
 * 合成 input 事件（isTrusted=false）不会弹出浮层 —— 和点赞同源的坑。所以走
 * showForCheck（可见 + 短暂置顶，躲开 DWM 遮挡判定）+ clickPoint + insertText。
 */
const SUGGEST_INPUT_JS = `(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (!r || r.width < 40 || r.height < 14) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0.1;
  };
  const hint = (el) => ((el.getAttribute && el.getAttribute("data-e2e")) || "") + " " +
    ((el.getAttribute && (el.getAttribute("placeholder") || el.getAttribute("aria-label"))) || "") + " " +
    String(el.className || "");
  const cands = Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]')).filter(vis);
  if (!cands.length) return { found: false, diag: { inputs: 0, title: document.title || "" } };
  const scored = cands.map((el) => {
    const r = el.getBoundingClientRect();
    const e2e = String((el.getAttribute && el.getAttribute("data-e2e")) || "");
    return { el, score: (/search|搜索/i.test(hint(el)) ? 10 : 0)
      + (e2e === "searchbar-input" ? 20 : 0) + (r.top < window.innerHeight * 0.4 ? 2 : 0) };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score < 5) {
    return { found: false, diag: { inputs: cands.length,
      sample: cands.slice(0, 4).map((el) => ({ tag: el.tagName, hint: hint(el).trim().slice(0, 60) })) } };
  }
  const el = best.el;
  const r = el.getBoundingClientRect();
  el.setAttribute("data-wb-suggest-input", "1");
  return { found: true, x: r.left + r.width / 2, y: r.top + r.height / 2,
    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    info: { tag: el.tagName, hint: hint(el).trim().slice(0, 80) } };
})()`;

/**
 * 读下拉联想列表。
 * 定位思路：不猜类名（抖音这套类名会漂移），改成「几何判据」——
 * 浮层贴着输入框底边、宽度接近输入框、里面挂着若干行短文本。
 * 取「行数最多」的那个容器，再按文本去重，保留最短的内层节点。
 */
const SUGGEST_READ_JS = `(() => {
  const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const box = document.querySelector('[data-wb-suggest-input="1"]');
  if (!box) return { items: [], diag: { error: "输入框锚点丢失（页面已跳转？）" } };
  const ir = box.getBoundingClientRect();
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (!r || r.width < 60 || r.height < 10) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0.05;
  };
  const cands = [];
  document.querySelectorAll("div,ul,section").forEach((el) => {
    if (!vis(el)) return;
    const r = el.getBoundingClientRect();
    if (r.top < ir.bottom - 14 || r.top > ir.bottom + 48) return;
    // 必须和输入框左对齐：真机取证发现顶部导航栏（精选/推荐/…）高度 484、
    // 子节点 21 个，几何上完全满足「宽 + 高」，只有 x 对不齐。少了这一条
    // 就会把整条导航当成联想词返回。
    if (Math.abs(r.left - ir.left) > Math.max(36, ir.width * 0.28)) return;
    if (r.width < ir.width * 0.5 || r.width > ir.width * 2.4) return;
    if (r.height < 26 || r.height > 760) return;
    const text = norm(el.innerText);
    if (!text || text.length > 800) return;
    cands.push({ el, r, text, kids: el.children.length, cls: String(el.className || "").slice(0, 80) });
  });
  cands.sort((a, b) => (b.kids - a.kids) || (b.text.length - a.text.length));
  const best = cands[0] || null;
  const items = [];
  if (best) {
    const rows = Array.from(best.el.querySelectorAll("li, [role='option'], div, span"))
      .filter((el) => vis(el) && norm(el.innerText));
    const seen = new Map();
    for (const el of rows) {
      const t = norm(el.innerText);
      if (!t || t.length > 60) continue;
      const prev = seen.get(t);
      if (!prev || norm(prev.innerText).length > t.length) seen.set(t, el);
    }
    for (const t of seen.keys()) items.push(t);
  }
  return { items, diag: {
    candidates: cands.length,
    top: cands.slice(0, 3).map((c) => ({ cls: c.cls, kids: c.kids, h: Math.round(c.r.height), text: c.text.slice(0, 90) })),
    picked: best ? best.cls : null,
    e2e: Array.from(document.querySelectorAll("[data-e2e]"))
      .map((el) => String(el.getAttribute("data-e2e") || ""))
      .filter((v) => /suggest|search/i.test(v)).slice(0, 12),
    visibility: document.visibilityState || "",
  } };
})()`;

async function suggestKeywords(cmd) {
  const keyword = String(cmd.keyword || "").trim();
  if (!keyword) return { ok: false, error: "指令缺少关键词" };
  return withView(3000, async (view) => {
    // 采集要连查 26 次。每次重新 loadPage 白等 3 秒以上，26 条就是 1 分半的纯等待，
    // 所以允许后端传 reuse：当前页已经是抖音首页就直接复用，只在第一次加载。
    const here = String((view.webContents && view.webContents.getURL && view.webContents.getURL()) || "");
    const reusable = cmd.reuse !== false && /^https:\/\/www\.douyin\.com\/?(\?|$)/.test(here);
    if (!reusable) await loadPage(view, "https://www.douyin.com/", 3200);
    const quick = await evaluate(view, `(() => ({ title: document.title || "",
      bodyLen: ((document.body && document.body.innerText) || "").length }))()`, 8000).catch(() => null);
    if (quick && /^(?:(?:抖音|douyin)\s*[-_|:：]?\s*)?(?:安全验证|滑动验证|行为验证|验证码|captcha|security verification)(?:\s*[-_|:：]\s*(?:抖音|douyin))?$/i.test(String(quick.title || '').trim())) return verifyBlocked(view, quick, "搜索页");

    // 联想下拉只在「真正可见」的页面里弹；opacity:0 的窗口会被 DWM 判遮挡，
    // 可信输入直接丢。先 showForCheck（可见 + 短暂置顶），读完整页再让位。
    const shown = typeof view.showForCheck === "function" ? view.showForCheck()
      : (typeof view.showQuiet === "function" ? view.showQuiet() : false);
    try {
      await new Promise((r) => setTimeout(r, 450));
      let vis = await evaluate(view, "document.visibilityState", 5000).catch(() => "");
      if (String(vis) !== "visible") {
        // 一次重试：冷启动首帧经常还没被系统认成可见
        try { view.show(); view.focus(); } catch (e) { /* 无窗口管理器时忽略 */ }
        await new Promise((r) => setTimeout(r, 600));
        vis = await evaluate(view, "document.visibilityState", 5000).catch(() => "");
      }
      const box = await evaluate(view, SUGGEST_INPUT_JS, 8000).catch(() => null);
      if (!box || !box.found) return { ok: false, error: "未找到搜索输入框", diag: box || {} };

      await clickPoint(view, box.x, box.y, { wait: 450 });
      // 清掉可能残留的上一次输入，否则会拼成「获客a获客b」
      const key = (keyCode, modifiers = []) => {
        view.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
        view.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      };
      key("A", ["control"]);
      await new Promise((r) => setTimeout(r, 120));
      key("Backspace");
      await new Promise((r) => setTimeout(r, 200));
      view.webContents.insertText(keyword);
      await new Promise((r) => setTimeout(r, 1100));

      const read = await evaluate(view, SUGGEST_READ_JS, 12000)
        .catch((e) => ({ items: [], diag: { error: String((e && e.message) || e) } }));
      const value = await evaluate(view, `(() => { const el = document.querySelector('[data-wb-suggest-input="1"]');
        return el ? String(el.value || el.textContent || "") : ""; })()`, 5000).catch(() => "");
      const items = (read.items || []).filter((t) => t && t !== keyword);
      return { ok: true, keyword, items, inputValue: value,
               diag: { ...(read.diag || {}), input: box.info, rect: box.rect, visibility: String(vis) },
               note: items.length ? "" : "输入后没读到联想下拉（浮层未渲染，或页面有遮挡）" };
    } finally {
      if (typeof view.releaseTopmost === "function") view.releaseTopmost();
      if (shown && typeof view.hideQuiet === "function") {
        await new Promise((r) => setTimeout(r, 200));
        view.hideQuiet();
      }
    }
  }, cmd.accountId);
}

const SEARCH_FILTERS = {
  searchSort: {heading: ["排序依据", "排序方式", "排序"], values: {"0": "综合排序", "1": "最新发布", "2": "最多点赞"}},
  searchPublishTime: {heading: ["发布时间"], values: {"0": "不限", "1": "一天内", "2": "一周内", "3": "半年内"}},
  searchDuration: {heading: ["视频时长"], values: {"0": "不限", "1": "1分钟以下", "2": "1-5分钟", "3": "5分钟以上"}},
  searchScope: {heading: ["搜索范围", "范围"], values: {"0": "不限", "1": "关注的人", "2": "最近看过", "3": "还未看过"}},
  // 2026-12-29：searchFormat 现在是「搜索入口」(0=综合 / 1=视频)，已由搜索 URL 的
  // type=general|video 表达；抖音筛选面板里没有「内容形式 / 视频」选项，
  // 不能再当筛选按钮点，否则选「视频」会报「筛选项"视频"未找到」并停止整轮。
};

const SEARCH_FILTER_OPTION_JS = `(headingLabels, optionLabel, action) => {
  const visible = el => {
    const r=el.getBoundingClientRect(), s=getComputedStyle(el);
    return r.width>0&&r.height>0&&r.right>0&&r.bottom>0&&r.left<innerWidth&&r.top<innerHeight&&
      s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity||1)>.05;
  };
  const exactText = el => String(el.innerText||el.textContent||'').trim();
  const headings = Array.from(document.querySelectorAll('button,[role="button"],li,label,div,span'))
    .filter(el=>visible(el)&&headingLabels.includes(exactText(el)))
    .map(el=>{const r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};});
  const options = Array.from(document.querySelectorAll('button,[role="button"],li,label,div,span'))
    .filter(el=>visible(el)&&exactText(el)===optionLabel)
    .map(el=>{
      const r=el.getBoundingClientRect(), style=getComputedStyle(el);
      const cls=String(el.className&&(el.className.baseVal||el.className)||'');
      let active=el.getAttribute('aria-selected')==='true'||el.getAttribute('aria-pressed')==='true'||
        el.getAttribute('aria-checked')==='true'||/(^|[-_ ])(active|selected|checked|current)([-_ ]|$)/i.test(cls);
      const bg=style.backgroundColor.match(/[\\d.]+/g)||[];
      const fg=style.color.match(/[\\d.]+/g)||[];
      active=active||(bg.length>=3&&Number(bg[0])>150&&Number(bg[1])<140&&Number(bg[2])<180&&Number(bg[3]??1)>.2)||
        (fg.length>=3&&Number(fg[0])>150&&Number(fg[1])<110&&Number(fg[2])<160);
      let node=el;
      for(let i=0;i<3&&node&&!active;i++,node=node.parentElement){
        const parentClass=String(node.className&&(node.className.baseVal||node.className)||'');
        active=/(^|[-_ ])(active|selected|checked|current)([-_ ]|$)/i.test(parentClass);
      }
      return {el,x:r.left+r.width/2,y:r.top+r.height/2,area:r.width*r.height,active,
        clickable:el.matches('button,[role="button"],li,label,a')||el.hasAttribute('onclick')||el.getAttribute('tabindex')==='0',
        color:style.color,background:style.backgroundColor};
    });
  if(!headings.length)return {found:false};
  options.sort((a,b)=>{
    const dy=p=>Math.min(...headings.map(h=>Math.abs(p.y-h.y)));
    return dy(a)-dy(b)||Number(b.clickable)-Number(a.clickable)||a.area-b.area;
  });
  const option=options[0];
  if(!option||Math.min(...headings.map(h=>Math.abs(option.y-h.y)))>48)return {found:false};
  if(action==='click'){try{option.el.click();}catch(_){}}
  return {found:true,x:option.x,y:option.y,area:option.area,active:option.active,clickable:option.clickable,color:option.color,background:option.background};
}`;

const SEARCH_FILTER_BUTTON_JS = `(action) => {
  // 真实抖音里「筛选」下拉菜单渲染在按钮同一个 span 子树内：菜单一展开，按钮的
  // innerText 就变成「筛选 排序依据 …」整串文本，按 innerText==='筛选' 会再也找不着。
  // 所以改成找内容恰为「筛选」的文本节点，用 Range 取这段文字自己的位置。
  const found=[];
  const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
  let node;
  while((node=walker.nextNode())){
    if(String(node.textContent||'').trim()!=='筛选')continue;
    const el=node.parentElement; if(!el)continue;
    const style=getComputedStyle(el);
    if(style.display==='none'||style.visibility==='hidden'||Number(style.opacity||1)<=.05)continue;
    const range=document.createRange(); range.selectNodeContents(node);
    const rect=Array.from(range.getClientRects()).find(r=>r.width>4&&r.height>4);
    if(!rect||rect.right<=0||rect.bottom<=0||rect.left>=innerWidth||rect.top>=innerHeight)continue;
    const holder=el.closest('[tabindex="0"],button,[role="button"],a')||el;
    found.push({el,x:rect.left+rect.width/2,y:rect.top+rect.height/2,area:rect.width*rect.height,
      clickable:holder.matches('button,[role="button"],a')||holder.hasAttribute('onclick')||holder.getAttribute('tabindex')==='0'});
  }
  const els=found.sort((a,b)=>Number(b.clickable)-Number(a.clickable)||a.area-b.area);
  if(!els.length)return {count:0,best:null,clicked:false};
  const hit=els[0];
  if(action==='click'){try{hit.el.click();}catch(_){}}
  return {count:els.length,clicked:action==='click',best:{x:hit.x,y:hit.y,area:hit.area,clickable:hit.clickable,tag:hit.el.tagName}};
}`;

const SEARCH_FILTER_DIAG_JS = `() => {
  const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&r.right>0&&r.bottom>0&&r.left<innerWidth&&r.top<innerHeight&&s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity||1)>.05;};
  const txt=el=>String(el.innerText||el.textContent||'').trim();
  const heads=['发布时间','搜索范围','范围','排序','综合排序'];
  const optsText=['不限','一天内','一周内','半年内','关注的人','最近看过','还未看过'];
  const seen=new Set(),hits=[];
  for(const el of Array.from(document.querySelectorAll('button,[role="button"],a,div,span'))){
    if(!visible(el))continue;
    const t=txt(el);
    if(t&&t.length<=8&&(heads.includes(t)||optsText.includes(t))&&!seen.has(t)){seen.add(t);hits.push(t);}
  }
  let btnCount=0;
  const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
  let node;
  while((node=walker.nextNode())){
    if(String(node.textContent||'').trim()!=='筛选')continue;
    const el=node.parentElement; if(!el||!visible(el))continue;
    const range=document.createRange(); range.selectNodeContents(node);
    if(Array.from(range.getClientRects()).some(r=>r.width>4&&r.height>4))btnCount++;
  }
  return {vis:document.visibilityState,hidden:!!document.hidden,focus:document.hasFocus(),title:String(document.title||'').slice(0,40),onSearch:location.pathname.startsWith('/search/'),btnCount,heads:heads.filter(x=>hits.includes(x)),options:optsText.filter(x=>hits.includes(x)),verify:/验证|captcha/i.test(String(document.title||''))};
}`;

async function applyLeadgenSearchFilters(view, cmd, wait) {
  const applied=[];
  const sleep=ms=>wait(new Promise(resolve=>setTimeout(resolve,ms)));
  const diagText=async () => {
    const d=await evaluate(view,`(${SEARCH_FILTER_DIAG_JS})()`,6000).catch(()=>null);
    if(!d)return "页面诊断读取失败";
    const bits=[`页面${d.vis}${d.focus?'':'/无焦点'}`,`标题「${d.title||'空'}」`,`筛选按钮${d.btnCount}个`];
    if(d.heads.length)bits.push(`可见分组:${d.heads.join('/')}`);
    if(d.options.length)bits.push(`可见选项:${d.options.join('/')}`);
    if(d.verify)bits.push("疑似安全验证页");
    return bits.join("，");
  };
  for(const field of Object.keys(SEARCH_FILTERS)){
    const setting=SEARCH_FILTERS[field], value=String(cmd[field]??"0"), label=setting.values[value];
    if(!label)return {ok:false,error:"搜索筛选值无效，请重新保存任务配置"};
    // 默认「不限 / 综合排序」不需要点：过去每次都把 5 组逐个点成「不限」，
    // 既拖慢还可能把用户选中的其他筛选冲掉。
    if(value==="0")continue;
    const find=()=>evaluate(view,`(${SEARCH_FILTER_OPTION_JS})(${JSON.stringify(setting.heading)},${JSON.stringify(label)})`,8000).catch(()=>null);
    const waitOption=async(ms)=>{
      const deadline=Date.now()+ms;
      let last=null;
      for(;;){
        last=await find();
        if(last&&last.found)return last;
        if(Date.now()>=deadline)return last;
        await sleep(200);
      }
    };
    const button=()=>evaluate(view,`(${SEARCH_FILTER_BUTTON_JS})("info")`,6000).catch(()=>null);
    // 打开筛选菜单并等选项渲染。真机实测（2026-12-19）：页面加载后的第一次鼠标
    // 点击经常被吞掉（document.hasFocus()=false，首击只把窗口激活），第二次点同一
    // 位置菜单才展开；所以必须重试真实点击，不能点一次就断言筛选项不存在。
    const openMenu=async(initialWait)=>{
      let opt=await waitOption(initialWait);
      if(opt&&opt.found)return {opt,how:"already"};
      let b=null;
      for(let attempt=1;attempt<=3;attempt++){
        b=await button();
        if(!b||!b.best)return {opt:null,how:"no-button",b};
        await clickPoint(view,b.best.x,b.best.y,{wait:120});
        opt=await waitOption(1300);
        if(opt&&opt.found)return {opt,how:"mouse"+attempt,b};
      }
      // 真实鼠标连点三次都没展开时才退回页内 DOM click()（真实抖音会忽略合成事件，仅作兜底）
      await evaluate(view,`(${SEARCH_FILTER_BUTTON_JS})("click")`,5000).catch(()=>null);
      opt=await waitOption(800);
      if(opt&&opt.found)return {opt,how:"dom",b};
      return {opt:null,how:"not-open",b};
    };
    const opened=await openMenu(400);
    if(!opened.opt){
      const diag=await diagText();
      trace("搜索筛选未找到选项:",label,"how="+opened.how,diag);
      return {ok:false,error:`抖音搜索筛选项“${label}”未找到；已停止本轮，未忽略筛选（${diag}）`};
    }
    let opt=opened.opt;
    if(!opt.active){
      let confirmed=false;
      for(let attempt=0;attempt<2&&!confirmed;attempt++){
        if(attempt===0){
          await clickPoint(view,opt.x,opt.y,{wait:150});
        }else{
          // 鼠标点击没生效（页面遮挡时可信事件会被丢弃）：页内 DOM click() 选项兜底
          await evaluate(view,`(${SEARCH_FILTER_OPTION_JS})(${JSON.stringify(setting.heading)},${JSON.stringify(label)},"click")`,5000).catch(()=>null);
        }
        await sleep(400);
        // 菜单选中后可能收起、也可能保持展开：统一按「选项还在不在、是否高亮」核对
        const recheck=await openMenu(350);
        if(recheck.opt&&recheck.opt.active){confirmed=true;opt=recheck.opt;break;}
        if(recheck.opt)opt=recheck.opt;
      }
      if(!confirmed){
        const diag=await diagText();
        trace("搜索筛选未能确认生效:",label,diag);
        return {ok:false,error:`未能确认抖音已应用“${label}”筛选；已停止本轮，未忽略筛选（${diag}）`};
      }
    }
    applied.push(`${setting.heading[0]}：${label}`);
  }
  if(applied.length){
    view.webContents.sendInputEvent({type:"keyDown",keyCode:"ESC"});
    view.webContents.sendInputEvent({type:"keyUp",keyCode:"ESC"});
    await wait(new Promise(resolve=>setTimeout(resolve,250)));
  }
  return {ok:true,applied};
}

/** 搜索关键词，拿回视频 + 作者（线索采集） */
async function searchVideos(cmd) {
  const keyword = String(cmd.keyword || "").trim();
  const limit = Math.max(1, Math.min(parseInt(cmd.limit, 10) || 12, 200));
  if (!keyword) return { ok: false, error: "指令缺少关键词" };
  return withView(3500, async (view) => {
    const { createCommandControl, waitForManualVerification } = require("./command-control");
    const control = createCommandControl({
      check: () => request("GET", "/desktop/command-status/" + encodeURIComponent(cmd.id || "")),
      interrupt: async () => {
        liveViews.delete(view);
        try { view.webContents.stop(); } catch (_) { /* stop may race with page completion */ }
      },
    });
    const wait = pending => control.wait(pending);
    const isVerificationTitle = title => /^(?:(?:抖音|douyin)\s*[-_|:：]?\s*)?(?:安全验证|滑动验证|行为验证|验证码|captcha|security verification)(?:\s*[-_|:：]\s*(?:抖音|douyin))?$/i
      .test(String(title || '').trim());
    const url = `https://www.douyin.com/search/${encodeURIComponent(keyword)}?type=${searchTypeOf(cmd)}`;
    const searchPath = "/search/" + encodeURIComponent(keyword);
    const readVerificationState = () => wait(evaluate(view, `(() => ({
      title: document.title || '', url: location.href,
      verify: Array.from(document.querySelectorAll('#captcha_container,[data-e2e="verify-dialog"]')).some(el => {
        const r=el.getBoundingClientRect(),s=getComputedStyle(el);
        return r.width>20&&r.height>20&&r.right>0&&r.bottom>0&&r.left<innerWidth&&r.top<innerHeight&&
          s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity)>.05;
      }) ||
        /^(?:(?:抖音|douyin)\s*[-_|:：]?\s*)?(?:安全验证|滑动验证|行为验证|验证码|captcha|security verification)(?:\s*[-_|:：]\s*(?:抖音|douyin))?$/i.test(String(document.title || '').trim())
    }))()`, 5000)).catch(error => {
      if (error?.code === "COMMAND_STOPPED") throw error;
      const title = String(view.webContents.getTitle?.() || "");
      return {title, url: String(view.webContents.getURL?.() || ""),
        verify: isVerificationTitle(title), unavailable: true};
    });
    const waitForVerificationIfNeeded = async state => {
      if (!state?.verify && !state?.unavailable) return state;
      const result = await waitForManualVerification({
        readState: readVerificationState,
        wait: ms => wait(new Promise(resolve => setTimeout(resolve, ms))),
        stopped: () => control.stopped || !liveViews.has(view),
        onRequired: state => {
          if (state?.verify) {
            const popped = popForVerify(view, "搜索页");
            notifyVerificationRequired("搜索页", popped);
            trace("搜索页需要人工验证：保持当前页面等待用户完成，不刷新、不导航");
          } else {
            notify("采集页面暂不可读", "当前页面尚未恢复响应，采集已暂停导航；页面恢复后会继续。也可以手动停止任务。");
            trace("搜索页面暂不可读：暂停导航并等待页面恢复");
          }
        },
      });
      control.check();
      return result.state || null;
    };
    // 搜索结果同样是懒加载：窗口 hidden 时首屏只渲染几张卡片且不再追加
    // （2026-11-19 真机对比：hidden 3–5 条 vs 安静显示 26 条）。
    // 用户正在看采集画面时不动它，只在没人看时安静显示（opacity 0，不抢焦点）。
    const watchable = typeof view.isShown === "function" ? !!view.isShown() : false;
    const shown = !watchable && typeof view.showQuiet === "function" ? !!view.showQuiet() : false;
    if (shown) await new Promise((r) => setTimeout(r, 350));
    try {
    try {
      // 新拉起的常驻窗口还停在 about:blank：这时页面脚本不可读是正常的，
      // 直接交给下面的 loadPage 打开搜索页；否则会被误判成「采集页面暂不可读」
      // 而停在等待恢复里，直到整条指令超时。
      const beforeUrl = String((view.webContents && view.webContents.getURL && view.webContents.getURL()) || "");
      let current = beforeUrl && beforeUrl !== "about:blank" ? await readVerificationState() : null;
      if (current && (current.verify || current.unavailable)) {
        current = await waitForVerificationIfNeeded(current);
        control.check();
      }
    } catch (error) {
      if (error?.code === "COMMAND_STOPPED") return { ok: false, stopped: true, error: error.message };
      throw error;
    }
    await wait(loadPage(view, url, 3200));

    // 关键词搜索节奏（2026-12-21）：像人一样，打开搜索页（等同在搜索框输入关键词）
    // 后先停 5 秒等结果刷出来，确认结果页真的渲染出来了，最后才点筛选。
    // 以前加载一返回就点筛选：页面还停在「发现更多精彩视频」骨架页或标题为空，
    // 筛选菜单打不开，被误报成“筛选项未找到”，整轮关键词白停。
    const sleep = ms => wait(new Promise(resolve => setTimeout(resolve, ms)));
    const probe = () => wait(evaluate(view, `(() => ({ title: document.title || "", url: location.href,
      links: document.querySelectorAll('a[href*="/video/"]').length,
      text: (document.body && document.body.innerText || "").slice(0, 800) }))()`, 8000)).catch((error) => {
      if (error?.code === "COMMAND_STOPPED") throw error;
      return null;
    });
    // 刷出来的判据只看「搜索页地址 + 真出了视频卡片（或明确的空结果/未登录提示）」。
    // 不能要求标题非空：2026-12-21 真机探针实测结果页 document.title 就是空串，
    // 但页面上已有 26 张视频卡片、正文完整。
    const isReadyPage = s => !!s && s.url.includes(searchPath) &&
      (s.links > 0 || /暂无搜索结果|登录后即可搜索|扫码登录/.test(String(s.text || "")));
    await sleep(5000);
    const searchWaitStart = Date.now();
    const searchWaitDeadline = searchWaitStart + 50000;
    let quick = null, ready = false, reloaded = false;
    while (Date.now() < searchWaitDeadline && liveViews.has(view)) {
      quick = await probe();
      if (quick && isVerificationTitle(quick.title)) {
        const state = await waitForVerificationIfNeeded({ ...quick, verify: true });
        if (state?.url && !state.url.includes(searchPath)) await wait(loadPage(view, url, 3200));
        continue;
      }
      if (!quick) {
        const state = await readVerificationState();
        if (state?.verify || state?.unavailable) {
          const resumed = await waitForVerificationIfNeeded(state);
          if (resumed?.url && !resumed.url.includes(searchPath)) await wait(loadPage(view, url, 3200));
          continue;
        }
      }
      if (isReadyPage(quick)) { ready = true; break; }
      // 停 5 秒后还是标题为空 / 搜索落地骨架页：再等；过了 12 秒仍没刷出来就整页重载一次、
      // 重载后再等 5 秒。总等待封顶 50 秒，留出读取结果的预算，别把整条指令拖过 180 秒。
      if (!reloaded && Date.now() - searchWaitStart > 12000) {
        reloaded = true;
        trace("搜索页 5 秒内未刷出结果，重载一次:", keyword, "title=" + ((quick && quick.title) || "空"));
        await wait(loadPage(view, url, 3200, true));
        await sleep(5000);
        continue;
      }
      await sleep(1000);
    }
    if (!ready) {
      const diag = quick
        ? `页面标题「${quick.title || '空'}」，视频卡片 ${quick.links} 个`
        : "页面脚本暂时不可读";
      return { ok: false, diag: quick || {}, needVerify: false,
               error: `抖音搜索页未刷出结果（关键词“${keyword}”，等待后${diag}）；未进行筛选` };
    }
    const filters=await applyLeadgenSearchFilters(view,cmd,wait);
    if(!filters.ok)return filters;
    // 点选筛选后结果列表会重新加载：停 1.5 秒让列表稳定，再让提取脚本去读
    await sleep(1500);

    // SPA navigation can outlive did-finish-load's timeout guard. Observe the
    // requested search page before running its extraction script; a slow load
    // is not evidence of a CAPTCHA and must not be reported as one.
    let readyDeadline = Date.now() + 60000;
    let readiness = null;
    while (Date.now() < readyDeadline && liveViews.has(view)) {
      readiness = await wait(evaluate(view, `(() => ({
        url: location.href, title: document.title || '',
        links: document.querySelectorAll('a[href*="/video/"]').length,
        text: (document.body && document.body.innerText || '').slice(0, 800),
        verify: Array.from(document.querySelectorAll('#captcha_container,[data-e2e="verify-dialog"]')).some(el => {
          const r=el.getBoundingClientRect(),s=getComputedStyle(el);
          return r.width>20&&r.height>20&&r.right>0&&r.bottom>0&&r.left<innerWidth&&r.top<innerHeight&&
            s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity)>.05;
        })
      }))()`, 5000)).catch((error) => {
        if (error?.code === "COMMAND_STOPPED") throw error;
        return null;
      });
      if (readiness && (readiness.verify || isVerificationTitle(readiness.title))) {
        const state = await waitForVerificationIfNeeded({ ...readiness, verify: true });
        if (state?.url && !state.url.includes(searchPath)) await wait(loadPage(view, url, 3200));
        readyDeadline = Date.now() + 60000;
        continue;
      }
      if (!readiness) {
        const state = await readVerificationState();
        if (state?.verify || state?.unavailable) {
          const resumed = await waitForVerificationIfNeeded(state);
          if (resumed?.url && !resumed.url.includes(searchPath)) await wait(loadPage(view, url, 3200));
          readyDeadline = Date.now() + 60000;
          continue;
        }
      }
      if (readiness && readiness.url.includes(searchPath) &&
          (readiness.links > 0 || /暂无搜索结果|登录后即可搜索|扫码登录/.test(readiness.text))) break;
      await wait(new Promise(resolve => setTimeout(resolve, 1000)));
    }
    let page;
    try {
      // 滚动轮数按目标条数给：每轮约 900ms，够读到 limit 就提前退出
      const rounds = Math.min(40, Math.max(8, Math.ceil(limit / 4) + 6));
      page = await wait(evaluate(view, SEARCH_ITEMS_JS
        .replace('__LEADGEN_SEARCH_LIMIT__', String(limit))
        .replace('__LEADGEN_SEARCH_ROUNDS__', String(rounds)), 75000));
    } catch (e) {
      if (e?.code === "COMMAND_STOPPED") return { ok: false, stopped: true, error: e.message };
      const state = await readVerificationState();
      if (state?.verify || state?.unavailable) {
        const resumed = await waitForVerificationIfNeeded(state);
        if (resumed?.url && !resumed.url.includes(searchPath)) await wait(loadPage(view, url, 3200));
        page = await wait(evaluate(view, SEARCH_ITEMS_JS
          .replace('__LEADGEN_SEARCH_LIMIT__', String(limit))
          .replace('__LEADGEN_SEARCH_ROUNDS__', String(rounds)), 75000));
      } else {
      // 大脚本超时也要给出可读原因，而不是干巴巴一句超时
      return {
        ok: false,
        diag: quick || {},
        error: `搜索页加载或读取超时（${(e && e.message) || e}），未确认搜索结果；未发现验证码证据`,
        needVerify: false,
      };
      }
    }
    if (page.loginWall) return { ok: false, error: "抖音账号未登录（检测到登录墙）", loginWall: true };
    while (page.diag && page.diag.verifyHint) {
      const state = await waitForVerificationIfNeeded(await readVerificationState() || {verify: true});
      if (state?.url && !state.url.includes(searchPath)) await wait(loadPage(view, url, 3200));
      page = await wait(evaluate(view, SEARCH_ITEMS_JS
        .replace('__LEADGEN_SEARCH_LIMIT__', String(limit))
        .replace('__LEADGEN_SEARCH_ROUNDS__', String(rounds)), 75000));
    }
    if (page.loginWall) return { ok: false, error: "抖音账号未登录（检测到登录墙）", loginWall: true };
    if (page.diag && page.diag.verifyHint) return verifyBlocked(view, page.diag, "搜索页");
    const items = (page.items || []).slice(0, limit);
    return {
      ok: true, items, keyword, diag: page.diag || {},
      note: items.length ? "" : (page.emptyHint ? "搜索无结果"
              : (page.diag && page.diag.verifyHint) ? "被安全验证页拦住，请在壳里手动过一次验证"
              : "搜索页未解析到视频卡片"),
    };
    } finally {
      control.close();
      if (shown && typeof view.hideQuiet === "function") {
        await new Promise((r) => setTimeout(r, 200));
        view.hideQuiet();
      }
    }
  }, cmd.accountId);
}

/**
 * 视频入口：关注流 / 推荐流 / 喜欢列表 / 话题页 → 视频清单（只读）。
 *
 * 四种入口在页面结构上是两类：关注、推荐是竖向一屏一条的信息流（只能翻页取），
 * 喜欢、话题是瀑布流卡片（滚一滚就有链接）。所以这里分两条路走，但对外只暴露
 * 一个指令，后端不必关心页面长什么样。
 */
async function readSourceVideos(cmd) {
  const source = String(cmd.source || "").trim();
  const keyword = String(cmd.keyword || "").trim();
  const limit = Math.max(1, Math.min(parseInt(cmd.limit, 10) || 12, 30));
  const FEED = { follow: "https://www.douyin.com/follow",
                 recommend: "https://www.douyin.com/?recommend=1&from_nav=1" };
  const GRID = { like: { url: "https://www.douyin.com/user/self?showTab=like",
                         box: '[data-e2e="user-like-list"]' },
                 hashtag: { url: "", box: "" } };
  if (!FEED[source] && !GRID[source]) {
    return { ok: false, error: "不支持的视频来源：" + (source || "空") };
  }
  if (source === "hashtag") {
    if (!keyword) return { ok: false, error: "话题来源缺少关键词" };
    GRID.hashtag.url = "https://www.douyin.com/hashtag/" + encodeURIComponent(keyword);
    // 网页版话题页对普通账号经常只回一个错误页 + 页脚推荐位，正文里没有视频列表。
    // 先按话题页读；读不到就退回「话题关键词搜索」，并在 note 里说明走了哪条路。
    GRID.hashtag.box = '[data-e2e="hashtag-video-list"], [data-e2e="scroll-list"]';
  }
  if (FEED[source]) {
    return withView(4000, async (view) => {
      await loadPage(view, FEED[source], 3500);
      // 抓取脚本自带 85s 预算，到点带着已抓到的条目返回；
      // evaluate 的外层超时放宽到 180s（含首次空流重载重试），
      // 免得一次翻页卡顿就把整轮判成「读取入口失败」。
      const budget = 85000;
      const runFeed = () => evaluate(view, FEED_LIST_JS
        .replace("__LIMIT__", String(limit))
        .replace("__DWELL__", String(source === "follow" ? 1600 : 2100))
        .replace("__BUDGET__", String(budget)), 180000);
      let page = await runFeed();
      // 只对真正的空白骨架重载一次；精选网格、登录墙或可见但未识别的
      // 播放器都不能靠反复 loadURL 修好，重载只会让画面回到同一页。
      const diag = page.diag || {};
      const blankSkeleton = !(page.items || []).length && !!page.error &&
        !diag.loginWall && !diag.activeMarker && !diag.visiblePlayers && Number(diag.bodyLen || 0) < 1200;
      if (blankSkeleton) {
        await loadPage(view, FEED[source], 4000, true);
        page = await runFeed();
      }
      if (page.verifyHint) return verifyBlocked(view, { verifyHint: true }, "视频流页");
      if (page.error) return { ok: false, error: page.error, diag: page.diag || {} };
      const items = (page.items || []).filter(i => /^\d{6,}$/.test(String(i.videoId || "")));
      // 部分结果也算成功：宁可先跑手上这几条，也不要把「翻页慢」判成「启动失败」。
      // note 会随回执带回页面/日志，用户知道为什么条数少了。
      const note = items.length
        ? (page.truncated
            ? `信息流翻页超过 ${Math.round(budget / 1000)} 秒，只拿到 ${items.length}/${limit} 条；可减少视频数量或稍后重试`
            : "")
        : "信息流没有翻到可用的视频（可能停在直播或空推荐）";
      return { ok: true, source, url: view.webContents.getURL(), items,
               truncated: !!page.truncated, diag: page.diag || {}, note };
    }, cmd.accountId);
  }
  const cfg = GRID[source];
  return withView(3500, async (view) => {
    await loadPage(view, cfg.url, 4000);
    // 喜欢列表要先等 tab 激活才渲染卡片；等不到就空扫一遍，把诊断带回去
    const page = await evaluate(view, GRID_LIST_JS
      .replace("__LIMIT__", String(limit))
      .replace("__BOX__", JSON.stringify(cfg.box || "")), 120000);
    if (page.error) return { ok: false, error: page.error };
    const items = (page.items || []).filter(i => /^\d{6,}$/.test(String(i.videoId || "")));
    if (source === "hashtag" && !items.length) {
      // 话题页没有真列表：改成「#话题」搜索，至少拿到平台按话题匹配的视频。
      // 这是降级路径，note 里写清楚，避免用户以为读的就是话题页本身。
      const found = await searchVideos({ keyword: "#" + keyword, limit, accountId: cmd.accountId });
      if (found.ok === false) {
        // 话题搜索本身失败（验证码 / 未登录 / 超时）：如实报出去，
        // 不要写成「话题里没有视频」——那是完全不同的两件事。
        return { ok: false, diag: page.diag || {},
                 error: "话题页没有视频列表，话题搜索也没成功：" + (found.error || "未知原因") };
      }
      const alt = (found.items || []).filter(i => /^https:\/\/www\.douyin\.com\/video\/\d{6,}$/.test(i.url || ""));
      return { ok: true, source, url: view.webContents.getURL(),
               items: alt.map(i => ({ ...i, videoId: (/\/video\/(\d{6,})/.exec(i.url) || [])[1] || "" })),
               diag: { ...(page.diag || {}), fallback: "search" },
               note: alt.length ? "话题页未返回视频列表，已改用话题关键词搜索"
                                : "话题页与话题搜索都没读到视频" };
    }
    return { ok: true, source, url: view.webContents.getURL(), items,
             diag: page.diag || {},
             note: items.length ? "" : (source === "like"
               ? "喜欢列表没有读到视频：可能未登录或列表为空"
               : "话题页没有读到视频卡片") };
  }, cmd.accountId);
}

/**
 * 推荐页扫描（吞评检测「推荐页随机评论」专用）：像真人一样逐屏翻推荐流，
 * 每屏读当前视频的评论数徽标，收集评论数少于上限的视频。
 * 只读：不点赞、不关注、不评论 —— 发表评论由后端签名指令单独下发。
 *
 * 评论数徽标的位置：feed 右侧操作栏的评论图标（feed-comment-icon / comment-icon），
 * 数字通常是图标的兄弟节点，沿父层向上找第一个「纯数字或 N万」的文本。
 * 读不到数字的视频不计入候选（没法核实 <200，宁可少收不硬凑）。
 */
const RECOMMEND_SCAN_JS = `(async () => {
  try {
    const want = __COUNT__;
    const maxComments = __MAX_COMMENTS__;
    const maxRounds = __MAX_ROUNDS__;
    const dwell = __DWELL__;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const active = () => document.querySelector('[data-e2e="feed-active-video"]');
    const arrow = () => document.querySelector('[data-e2e="video-switch-next-arrow"]');
    // 首页先渲染导航再异步挂视频流（与 FEED_LIST_JS 同坑），等 30 秒
    for (let i = 0; i < 60 && !active(); i++) await sleep(500);
    if (!active()) {
      const nav = Array.from(document.querySelectorAll('a,div,span'))
        .find(e => /^推荐$/.test(String(e.textContent || '').trim()) && e.offsetParent);
      if (nav) { try { nav.click(); } catch (e) {} await sleep(4000); }
    }
    if (!active()) {
      return { ok: false, items: [], error: '未进入推荐视频流（可能是登录墙或空推荐）',
               diag: { loginWall: /扫码登录|登录后查看|请先登录/.test((document.body.innerText || '').slice(0, 3000)),
                       href: location.href } };
    }
    if (${VISIBLE_VERIFICATION_JS}) {
      return { ok: false, items: [], verifyHint: true, error: '被安全验证页拦住' };
    }
    const parseCount = (t) => {
      const s = String(t || '').replace(/[,，\\s]/g, '');
      const m = /^([\\d.]+)(万|w|W)?$/.exec(s);
      if (!m) return null;
      const n = parseFloat(m[1]);
      if (!isFinite(n) || n < 0) return null;
      return Math.round(n * (m[2] ? 10000 : 1));
    };
    const readCommentCount = (box) => {
      const nodes = box.querySelectorAll('[data-e2e="feed-comment-icon"], [data-e2e="comment-icon"], span[data-e2e*="comment"]');
      for (const el of nodes) {
        let cur = el;
        for (let up = 0; up < 4 && cur; up++, cur = cur.parentElement) {
          const text = String(cur.innerText || '').trim();
          // 徽标容器里只有「图标(无字) + 数字」；带别的正文说明爬过头了
          if (text.length <= 12) {
            const n = parseCount(text);
            if (n !== null) return n;
          }
        }
      }
      return null;
    };
    const items = [], seen = {};
    let skippedBusy = 0, skippedUnreadable = 0, stuck = 0;
    for (let round = 0; round < maxRounds && items.length < want; round++) {
      const box = active();
      if (!box) break;
      const vid = String(box.getAttribute('data-e2e-vid') || '');
      if (vid && !seen[vid]) {
        seen[vid] = 1;
        const n = readCommentCount(box);
        if (n === null) {
          skippedUnreadable += 1;
        } else if (n >= maxComments) {
          skippedBusy += 1;
        } else {
          const desc = box.querySelector('[data-e2e="video-desc"]');
          const info = box.querySelector('[data-e2e="video-info"]');
          let title = desc ? (desc.innerText || '') : (info ? (info.innerText || '') : '');
          title = String(title).replace(/\s+/g, ' ').trim();
          const cut = title.indexOf('合集：');
          if (cut > 0) title = title.slice(0, cut).trim();
          if (!desc) title = title.replace(/^@[^·]{1,24}·\s*\S*?前\s*/, '').trim();
          items.push({
            videoId: vid,
            videoUrl: 'https://www.douyin.com/video/' + vid,
            commentCount: n,
            title: title.slice(0, 200),
          });
        }
        stuck = 0;
      } else {
        stuck += 1;
        if (stuck >= 3) break;
      }
      const next = arrow();
      if (!next) break;
      // 翻页要等视频起播才换 data-e2e-vid（与 FEED_LIST_JS 同解）
      try { next.click(); } catch (e) { break; }
      await sleep(dwell);
      let moved = false;
      for (let t = 0; t < 8; t++) {
        const now = active();
        if (now && String(now.getAttribute('data-e2e-vid') || '') !== vid) { moved = true; break; }
        if (t === 3) { try { arrow() && arrow().click(); } catch (e) {} }
        await sleep(700);
      }
      if (!moved) {
        stuck += 1;
        if (stuck >= 2) break;
      }
    }
    return { ok: true, items,
             diag: { visited: Object.keys(seen).length, skippedBusy, skippedUnreadable,
                     enough: items.length >= want } };
  } catch (e) { return { ok: false, items: [], error: String((e && e.message) || e) }; }
})()`;

/* ------------------------------------------------- 搜索用户 / 关注列表（只读） */
/**
 * 用户搜索结果页（/search/<关键词>?type=user）→ 用户卡片清单。
 *
 * 真机 2026-12-25 采样（账号 1797608253172）：
 *   卡片容器 div.search-result-card
 *   主页链接 a[href*="/user/MS4w..."]（卡片本身常是 <a> 包着外层）
 *   昵称在卡片文本第一行（或 [class*="Yyd3Q8Ck"]）
 *   元信息 span：`抖音号: xxx`、`N万获赞`、`N万粉丝`（父容器把三项拼在一起，必须按 span 精确匹配）
 *   简介 p、认证徽章 [data-e2e="badge-role-name"] / 文本「认证徽章」
 */
const SEARCH_USERS_JS = `(async () => {
  try {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const limit = __LIMIT__;
    const deadline = Date.now() + 32000;
    const collect = () => {
      const out = [];
      const seen = {};
      for (const card of Array.from(document.querySelectorAll('div.search-result-card, div[class*="search-result-card"]'))) {
        const link = card.matches('a[href*="/user/"]') ? card : card.querySelector('a[href*="/user/"]');
        const href = link ? String(link.getAttribute('href') || '') : '';
        const m = /\\/user\\/([A-Za-z0-9_-]{6,})/.exec(href);
        if (!m || seen[m[1]]) continue;
        const lines = String(card.innerText || '').split(/\\n+/).map(s => s.trim()).filter(Boolean);
        if (!lines.length) continue;
        let nickname = lines[0] || '';
        if (/^认证徽章$/.test(nickname) && lines[1]) nickname = lines[1];
        let uniqueId = '', followers = '', likes = '', signature = '';
        for (const sp of Array.from(card.querySelectorAll('span'))) {
          const t = String(sp.innerText || '').trim();
          if (!t || t.length > 60) continue;
          if (!uniqueId && /^抖音号[:：]?\\s*\\S+$/.test(t)) uniqueId = t.replace(/^抖音号[:：]?\\s*/, '');
          else if (!followers && /^[\\d.]+\\s*[万亿wW]?\\s*粉丝$/.test(t)) followers = t;
          else if (!likes && /^[\\d.]+\\s*[万亿wW]?\\s*获赞$/.test(t)) likes = t;
        }
        const pTexts = Array.from(card.querySelectorAll('p')).map(p => String(p.innerText || '').replace(/\\s+/g, ' ').trim())
          .filter(t => t && !/抖音号|获赞|粉丝/.test(t));
        signature = pTexts.sort((a, b) => b.length - a.length)[0] || '';
        const verified = lines.includes('认证徽章') || !!card.querySelector('[data-e2e="badge-role-name"]');
        const btn = Array.from(card.querySelectorAll('button')).find(b => /关注/.test(b.innerText || ''));
        const followState = btn ? String(btn.innerText || '').trim() : '';
        if (!nickname || /^认证徽章$/.test(nickname)) continue;
        seen[m[1]] = 1;
        out.push({ secUid: m[1], profileUrl: 'https://www.douyin.com/user/' + m[1],
                   nickname: nickname.slice(0, 60), uniqueId: uniqueId.slice(0, 40),
                   followers: followers.slice(0, 20), likes: likes.slice(0, 20),
                   signature: signature.slice(0, 200), verified, followState });
        if (out.length >= limit) break;
      }
      return out;
    };
    let items = [];
    for (let round = 0; round < 8 && Date.now() < deadline; round++) {
      items = collect();
      if (items.length >= limit) break;
      window.scrollBy(0, 1200);
      await sleep(900);
    }
    const body = String((document.body && document.body.innerText) || '');
    return { items: items.slice(0, limit),
             loginWall: /扫码登录|登录后查看|请先登录/.test(body.slice(0, 3000)),
             verifyHint: ${VISIBLE_VERIFICATION_JS},
             diag: { items: items.length, cards: document.querySelectorAll('div.search-result-card').length,
                     href: location.href } };
  } catch (e) { return { items: [], error: String((e && e.message) || e) }; }
})()`;

function searchUsersJs(limit) {
  return SEARCH_USERS_JS.replace("__LIMIT__", String(limit));
}

async function searchUsers(cmd) {
  const keywords = (Array.isArray(cmd.keywords) ? cmd.keywords : [cmd.keyword || ""])
    .map(k => String(k || "").trim()).filter(Boolean).slice(0, 8);
  const limit = Math.max(1, Math.min(parseInt(cmd.limit, 10) || 20, 100));
  if (!keywords.length) return { ok: false, error: "指令缺少搜索关键词" };
  return withView(3500, async (view) => {
    const watchable = typeof view.isShown === "function" ? !!view.isShown() : false;
    const shown = !watchable && typeof view.showQuiet === "function" ? !!view.showQuiet() : false;
    if (shown) await new Promise((r) => setTimeout(r, 350));
    try {
      const all = [];
      const notes = [];
      const seen = {};
      for (const kw of keywords) {
        if (!liveViews.has(view)) break;
        const url = `https://www.douyin.com/search/${encodeURIComponent(kw)}?type=user`;
        await loadPage(view, url, 3400);
        let page = null;
        for (let i = 0; i < 18; i++) {
          page = await evaluate(view, searchUsersJs(limit), 40000).catch(() => null);
          if (page && (page.verifyHint || page.loginWall || (page.items || []).length)) break;
          await new Promise((r) => setTimeout(r, 700));
        }
        if (page && page.verifyHint) return { ok: false, needVerify: true, error: "搜索用户页需要人工验证" };
        if (page && page.loginWall) return { ok: false, loginWall: true, error: "抖音账号未登录（检测到登录墙）" };
        if (!page || page.error) {
          notes.push(`关键词「${kw}」搜索用户失败：${(page && page.error) || "页面未返回结果"}`);
          continue;
        }
        let added = 0;
        for (const it of page.items || []) {
          if (!it || !it.secUid || seen[it.secUid]) continue;
          seen[it.secUid] = 1;
          all.push({ ...it, keyword: kw });
          added += 1;
        }
        notes.push(`关键词「${kw}」读到 ${added} 个用户`);
        if (all.length >= limit * keywords.length) break;
      }
      return { ok: true, items: all, note: notes.join("；") };
    } finally {
      if (shown && typeof view.hideQuiet === "function") {
        await new Promise((r) => setTimeout(r, 180));
        view.hideQuiet();
      }
    }
  }, cmd.accountId);
}

/**
 * 当前账号关注列表（个人主页 → 点「关注」数字 → 弹层）。
 *
 * 真机 2026-12-25 采样：
 *   入口 [data-e2e="user-info-follow"]（点击走真实输入事件才打开弹层）
 *   弹层：tab「关注 (N)」，条目列表是虚拟滚动，滚动容器 scrollHeight>clientHeight
 *   每条：头像/昵称链接 a[href*="/user/MS4w"]，按钮文案「已关注」/「相互关注」/「关注」
 *   「相互关注」在真机上就是按钮文案（不是额外标签）
 */
const FOLLOWING_LIST_JS = `(async () => {
  try {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const limit = __LIMIT__;
    const mutualOnly = __MUTUAL__;
    let root = null;
    for (let i = 0; i < 34; i++) {
      const all = Array.from(document.querySelectorAll('*'));
      const leaf = all.find(el => el.children.length === 0 && /^关注\\s*\\(\\d+\\)/.test(String(el.innerText || '').trim()));
      if (leaf) {
        for (let p = leaf, step = 0; p && step < 9; p = p.parentElement, step++) {
          if (p.querySelectorAll('a[href*="/user/"]').length >= 2) { root = p; break; }
        }
      }
      if (root) break;
      await sleep(350);
    }
    if (!root) return { items: [], error: '关注列表弹层未打开', diag: { href: location.href } };
    const btnTexts = new Set(['已关注','相互关注','互相关注','移除','确认移除','取消','关注','回关']);
    const items = [];
    const seen = {};
    const itemRoots = () => {
      const set = new Set();
      for (const a of Array.from(root.querySelectorAll('a[href*="/user/"]'))) {
        let p = a;
        for (let i = 0; i < 8 && p && p !== root; i++, p = p.parentElement) {
          if (p.querySelector('button') && String(p.innerText || '').length < 300) { set.add(p); break; }
        }
      }
      return Array.from(set);
    };
    const read = () => {
      for (const card of itemRoots()) {
        const link = card.querySelector('a[href*="/user/"]');
        const href = link ? String(link.getAttribute('href') || '') : '';
        const m = /\\/user\\/([A-Za-z0-9_-]{6,})/.exec(href);
        if (!m || seen[m[1]]) continue;
        const anchors = Array.from(card.querySelectorAll('a[href*="/user/"]'))
          .map(a => String(a.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
        let nickname = anchors.slice().sort((a, b) => b.length - a.length)[0] || '';
        if (nickname.length > 60) nickname = nickname.slice(0, 60);
        const lines = String(card.innerText || '').split(/\\n+/).map(s => s.trim()).filter(Boolean);
        if (!nickname && lines.length) nickname = lines.find(t => !btnTexts.has(t)) || '';
        const sigLines = lines.filter(t => t !== nickname && !btnTexts.has(t) && t.length <= 120);
        const signature = sigLines.join(' ').slice(0, 200);
        const mutual = /相互关注|互相关注/.test(String(card.innerText || ''));
        seen[m[1]] = 1;
        if (!nickname) continue;
        if (mutualOnly && !mutual) continue;
        items.push({ secUid: m[1], profileUrl: 'https://www.douyin.com/user/' + m[1],
                     nickname: nickname.slice(0, 60), signature, mutual });
        if (items.length >= limit) break;
      }
    };
    read();
    let scroller = null;
    let best = 0;
    for (const el of Array.from(root.querySelectorAll('*'))) {
      const diff = (el.scrollHeight || 0) - (el.clientHeight || 0);
      if (diff > 40 && el.querySelectorAll('a[href*="/user/"]').length >= 2 && diff > best) {
        scroller = el; best = diff;
      }
    }
    for (let round = 0; round < 60 && items.length < limit && scroller; round++) {
      const beforeCount = Object.keys(seen).length;
      const beforeTop = scroller.scrollTop;
      scroller.scrollTop = scroller.scrollHeight;
      await sleep(850);
      read();
      if (Object.keys(seen).length === beforeCount && scroller.scrollTop === beforeTop) break;
    }
    return { items: items.slice(0, limit),
             diag: { items: items.length, scanned: Object.keys(seen).length, scroller: !!scroller } };
  } catch (e) { return { items: [], error: String((e && e.message) || e) }; }
})()`;

async function readFollowing(cmd) {
  const limit = Math.max(1, Math.min(parseInt(cmd.limit, 10) || 200, 500));
  const mutualOnly = cmd.mutualOnly === true;
  return withView(3500, async (view) => {
    const watchable = typeof view.isShown === "function" ? !!view.isShown() : false;
    const shown = !watchable && typeof view.showQuiet === "function" ? !!view.showQuiet() : false;
    if (shown) await new Promise((r) => setTimeout(r, 350));
    try {
      await loadPage(view, "https://www.douyin.com/user/self", 3600);
      const login = await evaluate(view, LOGIN_STATE_JS, 10000).catch(() => null);
      if (login && login.loginWall && !login.loggedIn) {
        return { ok: false, loginWall: true, error: "抖音账号未登录（检测到登录墙）" };
      }
      let rect = null;
      for (let i = 0; i < 14 && !rect; i++) {
        rect = await evaluate(view, `(() => {
          const el = document.querySelector('[data-e2e="user-info-follow"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8 || r.top < 0 || r.left < 0) return null;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`, 8000).catch(() => null);
        if (!rect) await new Promise((r) => setTimeout(r, 700));
      }
      if (!rect) return { ok: false, error: "页面上没有找到「关注」入口（可能未登录或主页未渲染）" };
      await clickPoint(view, rect.x, rect.y, { wait: 2200 });
      const page = await evaluate(view, FOLLOWING_LIST_JS
        .replace("__LIMIT__", String(limit))
        .replace("__MUTUAL__", JSON.stringify(mutualOnly)), 120000);
      if (!page || typeof page !== "object") return { ok: false, error: "关注列表读取脚本无返回" };
      if (page.error) return { ok: false, error: page.error, diag: page.diag || {} };
      const items = page.items || [];
      return { ok: true, items, mutualOnly, diag: page.diag || {},
               note: items.length ? "" : (mutualOnly ? "关注列表里没有读到相互关注的用户" : "关注列表为空或未渲染") };
    } finally {
      if (shown && typeof view.hideQuiet === "function") {
        await new Promise((r) => setTimeout(r, 180));
        view.hideQuiet();
      }
    }
  }, cmd.accountId);
}

/** 推荐页扫描：收集评论数少于上限的候选视频（吞评检测「推荐页随机评论」） */
async function recommendScan(cmd) {
  const want = Math.max(1, Math.min(parseInt(cmd.count, 10) || 5, 100));
  const maxComments = Math.max(1, Math.min(parseInt(cmd.maxComments, 10) || 200, 10000));
  const dwell = Math.max(600, Math.min(parseInt(cmd.dwellMs, 10) || 1800, 8000));
  const script = RECOMMEND_SCAN_JS
    .replace('__COUNT__', JSON.stringify(want))
    .replace('__MAX_COMMENTS__', JSON.stringify(maxComments))
    .replace('__MAX_ROUNDS__', JSON.stringify(Math.max(want * 8, 60)))
    .replace('__DWELL__', JSON.stringify(dwell));
  return withView(4000, async (view) => {
    await loadPage(view, "https://www.douyin.com/?recommend=1&from_nav=1", 3000);
    const res = await evaluate(view, script, 240000);
    if (!res || typeof res !== "object") {
      return { ok: false, items: [], error: "推荐页扫描脚本无返回" };
    }
    const items = (res.items || []).filter(i => /^https:\/\/www\.douyin\.com\/video\/\d{6,}$/.test(i.videoUrl || ""));
    return { ...res, items,
             url: view.webContents.getURL(),
             note: items.length ? "" : "推荐页没有扫到符合条件的视频（评论数低于上限且数字可读）" };
  }, cmd.accountId);
}

// 详情浮层（点封面 / 点「下一个」进来的那种）评论面板默认是收起的：
// 不点评论图标，页面上既没有 comment-list 也没有 comment-item，读到 0 条。
// 视频页则默认展开。这里没开就点开，跟人点评论一个动作。
/** 读取指定视频的评论（监控 / 线索采集） */
async function readComments(cmd) {
  const { VIDEO_STATE_JS } = require("./leadgen-read");
  const urls = Array.isArray(cmd.videoUrls) ? cmd.videoUrls
    : (cmd.videoUrl ? [cmd.videoUrl] : []);
  // perVideoLimit：「每条视频最多读多少条评论」（线索采集的 maxCommentsPerVideo）。
  // 不传时保持旧语义：limit 是整批视频的总上限。传了以后 limit 只是总量放大后的
  // 兜底（每条视频独立截断），否则第一条视频读满就把后面几条全 break 掉了。
  const perVideo = Math.max(0, Math.min(parseInt(cmd.perVideoLimit, 10) || 0, 200));
  const limit = Math.max(4, Math.min(parseInt(cmd.limit, 10) || 40, perVideo > 0 ? 1200 : 200));
  // 自己作品「每篇停留」：自动回复逐篇读评论区时按页面设置的随机区间停留（毫秒；0=不停留）。
  // 不传这两个字段的调用方（监控/评论获客）保持原行为，不额外等待。
  const stayLo = Math.max(0, Math.min(parseInt(cmd.ownWorkDwellMinMs, 10) || 0, 180000));
  const stayHi = Math.max(stayLo, Math.min(parseInt(cmd.ownWorkDwellMaxMs, 10) || stayLo, 180000));
  const pickOwnWorkStay = () => stayHi <= 0 ? 0
    : Math.round(stayLo + Math.random() * Math.max(0, stayHi - stayLo));
  if (!urls.length) return { ok: false, error: "指令缺少视频地址" };
  // 每个地址先校验：非 http(s) 链接（例如把分享文案文字片段「9-」误当地址）直接报错。
  // 以前会把它交给 loadPage：ERR_INVALID_URL 后页面停在空白页（嵌入画面黑屏），
  // 还要等到 90 秒脚本超时才失败。
  for (const item of urls) {
    const text = String(item || "").trim();
    if (!/^https?:\/\/[^\s]+$/i.test(text)) {
      const sample = text.slice(0, 60);
      trace("read-comments 地址无效:", sample);
      return { ok: false, error: `视频地址无效：${sample}（请粘贴视频链接或分享文案里的 https 链接）` };
    }
  }
  return withView(3200, async (view) => {
    const out = [];
    const diag = {};
    // 评论区是懒加载的：parking 窗口隐藏时 document.visibilityState=hidden，
    // 抖音不会追加下一屏评论，滚动完全白做（2026-11-19 真机：hidden 时恒定 6 条，
    // 安静显示后同一页 6→16→26→34→37）。
    // 但用户正在「查看采集画面」里盯着的时候不能再 showQuiet —— 那会把窗口压成
    // opacity 0，用户眼里就是「画面突然没了」。所以只在没被看见时才安静显示。
    const watchable = typeof view.isShown === "function" ? !!view.isShown() : false;
    const shown = !watchable && typeof view.showQuiet === "function" ? !!view.showQuiet() : false;
    if (shown) await new Promise((r) => setTimeout(r, 350));
    try {
      for (const url of urls.slice(0, 12)) {
        if (!liveViews.has(view)) break;
        const targetId = /\/video\/(\d{6,})/.exec(String(url || ""))?.[1] || "";
        // 当前画面是哪条视频：点「下一个」/点封面进来的是详情浮层，抖音不改地址，
        // 只认 URL 会以为「没进到目标视频」，于是又整页加载一遍——用户看到的
        // 就是同一个视频反复加载。
        let here = await evaluate(view, VIDEO_STATE_JS, 8000).catch(() => null);
        if (here && here.verify) return { ok: false, error: "当前页需要人工验证", needVerify: true };
        if (here && here.loginWall) return { ok: false, error: "抖音账号未登录（检测到登录墙）", loginWall: true };
        // 切换信息流视频后，活动视频标记可能短暂指向上一帧。仅在沉浸流里
        // 等待有限次数重新读取身份，确认仍不匹配就让后端跳过这一条。
        for (let retry = 0; retry < 5 && (!here || (here.immersiveFeed &&
             String(here.id || "") !== targetId)); retry++) {
          if (!liveViews.has(view)) return { ok: false, stopped: true, error: "已停止读取评论" };
          await new Promise((r) => setTimeout(r, 300));
          here = await evaluate(view, VIDEO_STATE_JS, 8000).catch(() => null);
          if (here && (here.verify || here.loginWall)) break;
        }
        let currentId = String((here && here.id) || "");
        let immersiveFeed = !!(here && here.immersiveFeed);
        if (here && here.verify) return { ok: false, error: "当前页需要人工验证", needVerify: true };
        if (here && here.loginWall) return { ok: false, error: "抖音账号未登录（检测到登录墙）", loginWall: true };
        // 浮层关掉后视频节点还留在 DOM 里（宽高为 0），只比 id 会误判「已经在这条
        // 视频上」→ 不去重新打开 → 评论图标点不到 → 读到 0 条。必须同时要求画面可见。
        let reusedCurrentPage = !!targetId && targetId === currentId && here.stageShown !== false;
        if (immersiveFeed && !reusedCurrentPage) {
          // 停留期间目标视频播完后，抖音搜索浮层会自动播下一条，画面身份随之变成别的视频
          // （真机 2026-12-27：停留比视频长就整条被判「无法核验」跳过）。这里不放弃：
          // 按目标地址重新打开单条视频页——详情页不会自动切走，评论照常读。
          await loadPage(view, url, 2800);
          here = await evaluate(view, VIDEO_STATE_JS, 8000).catch(() => null);
          if (here && here.verify) return { ok: false, error: "当前页需要人工验证", needVerify: true };
          if (here && here.loginWall) return { ok: false, error: "抖音账号未登录（检测到登录墙）", loginWall: true };
          currentId = String((here && here.id) || "");
          if (targetId && currentId === targetId && here.stageShown !== false) {
            reusedCurrentPage = true; // 已加载到目标视频详情页，不再重复 loadPage
            immersiveFeed = false;    // 现已是单条详情页，按详情页流程读评论
          } else {
            return { ok: false, code: "video_identity_unconfirmed", comments: out, diag,
              error: "沉浸式视频流中的当前视频与目标视频无法核对；按地址重开目标视频后仍未确认",
              navigation: "reopened-target-video",
              currentVideoId: currentId || null, targetVideoId: targetId || null };
          }
        }
        if (!reusedCurrentPage) await loadPage(view, url, 2800);
        // 浮层里评论面板是收起的：点开再读，否则永远是 0 条。
        // 必须用主进程真实鼠标点击（脚本 click 会被 React 事件层忽略）。
        const readPanel = () => evaluate(view, require("./leadgen-read").COMMENT_OPEN_JS, 8000)
          .catch(() => null);
        // 浮层刚打开时图标还在滑入动画里，第一次取到的坐标可能点空。
        // 这里最多点两次，每次点完重新取坐标；仍打不开就按 0 条如实返回。
        await new Promise((r) => setTimeout(r, 600));
        let panelState = await readPanel();
        // 视频详情页是客户端渲染：did-finish-load 时评论区/评论图标可能还没挂上。
        // 以前只等 2 秒（4×500ms）就判「面板没开」→ 走下面的重载兜底，同一条视频整页
        // 加载两遍：用户看到同一窗口反复黑一下再出来（一直在闪），单条视频耗时也翻倍
        // （真机 2026-12-25：3 账号×10 视频每条都加载了 2 次）。这里改成耐心等水合。
        for (let w = 0; w < 25 && (!panelState || (!panelState.open && !panelState.click)); w++) {
          if (!liveViews.has(view)) return { ok: false, stopped: true, error: "已停止读取评论" };
          await new Promise((r) => setTimeout(r, 400));
          panelState = await readPanel();
        }
        for (let attempt = 0; attempt < 2 && panelState && !panelState.open; attempt++) {
          if (!panelState.click) break;
          try { await clickPoint(view, panelState.click.x, panelState.click.y, { wait: 2000 }); }
          catch (_) { break; }
          await new Promise((r) => setTimeout(r, 700));
          panelState = await readPanel();
        }
        // 浮层已经被顶掉（评论 DOM 还在但不可见、评论图标也点不到）：
        // 重新打开这条视频，再按「点图标」的流程走一遍。不重来一次的话
        // 会读到那几条残留 DOM，把「面板没开」当成「这条视频只有 2 条评论」。
        if (panelState && !panelState.open && !panelState.click) {
          // 浮层场景（地址还是 /search/...）：只把页面滚回顶部等图标出现，
          // 绝不 loadPage —— 重新加载等于「又把目标视频网址输一遍」，
          // 正是用户明确否掉的做法。
          const isOverlay = /\/search\//.test(String(view.webContents.getURL() || ""));
          if (isOverlay) {
            await evaluate(view, "window.scrollTo(0,0);document.documentElement.scrollTop=0;true", 5000)
              .catch(() => false);
            for (let w = 0; w < 6 && panelState && !panelState.open && !panelState.click; w++) {
              await new Promise((r) => setTimeout(r, 500));
              panelState = await readPanel();
            }
            if (panelState && !panelState.open && panelState.click) {
              try { await clickPoint(view, panelState.click.x, panelState.click.y, { wait: 2000 }); }
              catch (_) {}
              await new Promise((r) => setTimeout(r, 700));
              panelState = await readPanel();
            }
          }
          // 真读不到（浮层已被顶掉 / 图标就是不出来）：详情页可按地址恢复，
          // 但沉浸流必须留在当前页面，不能悄悄跳成视频详情页。
          if (!immersiveFeed && panelState && !panelState.open && !panelState.click) {
            await loadPage(view, url, 2800);
            await new Promise((r) => setTimeout(r, 800));
            panelState = await readPanel();
            if (panelState && !panelState.open && panelState.click) {
              try { await clickPoint(view, panelState.click.x, panelState.click.y, { wait: 2000 }); }
              catch (_) {}
              await new Promise((r) => setTimeout(r, 700));
              panelState = await readPanel();
            }
          }
        }
        if (immersiveFeed && (!panelState || !panelState.open)) {
          return { ok: false, code: "comment_panel_unconfirmed", comments: out, diag,
            error: "沉浸式视频流内未能确认评论区已展开；为保持当前页面，未跳转到视频详情页",
            navigation: "preserved-immersive-feed",
            currentVideoId: currentId || null, targetVideoId: targetId || null };
        }
        if (panelState) diag[targetId || url] = { ...(diag[targetId || url] || {}),
          panel: { open: !!panelState.open, items: panelState.items,
                   visibleItems: panelState.visibleItems, note: panelState.note || "",
                   click: panelState.click || null } };
        // 90s：人式翻阅要「滚一段停一下、每三屏多停一会、再分段往上翻」，
        // 60 条上限时实测约 30s，留够余量给慢网络下的懒加载。
        // thorough（吞评检测）要滚几十屏读满 200 条，90s 不够，放宽到 240s
        const extractTimeout = cmd.thorough === true ? 240000 : 90000;
        let page = await evaluate(view, commentExtractScript({ ...cmd, limit: perVideo > 0 ? perVideo : limit }), extractTimeout);
        // 兜底：窗口明明 show 了但被别的窗口盖住（远程桌面 / 息屏唤醒常见），
        // Chromium 仍判 hidden，懒加载照样不触发。这时短暂真显示 + 置顶逼它认一帧，
        // 重读一次；置顶立即还回去，不挡用户。
        if (page && page.diag && page.diag.vis === "hidden") {
          try { if (typeof view.showForCheck === "function") view.showForCheck(); } catch (_) {}
          await new Promise((r) => setTimeout(r, 450));
          try { if (typeof view.releaseTopmost === "function") view.releaseTopmost(); } catch (_) {}
          page = await evaluate(view, commentExtractScript({ ...cmd, limit: perVideo > 0 ? perVideo : limit }), extractTimeout);
        }
        if (immersiveFeed) {
          const panelAfterRead = await readPanel();
          if (panelAfterRead && panelAfterRead.open && panelAfterRead.toggle) {
            try { await clickPoint(view, panelAfterRead.toggle.x, panelAfterRead.toggle.y, { wait: 900 }); }
            catch (_) { /* 下一步会再次核对评论面板和视频身份 */ }
          }
        }
        const videoId = targetId;
        diag[videoId || url] = { ...(page.diag || {}), ...(diag[videoId || url] || {}),
          navigation: reusedCurrentPage ? "reused-current-video" : "loaded-target-video",
          currentVideoId: currentId || null };
        if (page.loginWall) return { ok: false, error: "抖音账号未登录（检测到登录墙）", loginWall: true };
        const before = out.length;
        const videoCap = Math.max(0, Math.min(perVideo > 0 ? perVideo : limit, limit - before));
        for (const c of page.comments || []) {
          if (out.length - before >= videoCap) break;
          out.push({ ...c, videoId, videoUrl: url, caption: page.caption || "" });
          if (out.length >= limit) break;
        }
        // 停留：像真人看完这条作品再切下一篇；任务停止/画面关闭时立刻退出等待。
        const stayMs = pickOwnWorkStay();
        if (stayMs > 0) {
          const until = Date.now() + stayMs;
          while (Date.now() < until) {
            if (!liveViews.has(view)) return { ok: false, stopped: true, error: "已停止读取评论" };
            await new Promise((r) => setTimeout(r, Math.min(400, Math.max(1, until - Date.now()))));
          }
          if (!liveViews.has(view)) return { ok: false, stopped: true, error: "已停止读取评论" };
        }
        if (out.length >= limit) break;
        await new Promise((r) => setTimeout(r, 900));
      }
    } finally {
      if (shown && typeof view.hideQuiet === "function") { try { view.hideQuiet(); } catch (_) {} }
    }
    return { ok: true, comments: out, diag,
             note: out.length ? "" : "视频页没读到评论：评论区可能未展开或选择器需按当前页面校准" };
  }, cmd.accountId);
}

/* ----------------------------------------- 人式浏览：点封面进视频 / 点「下一个」 */
// 2026-11-19 用户口径：正常人是「输关键词 → 点进一条视频看评论区 → 留言 → 点下一个」，
// 不是每条都把目标视频网址重新输一遍；同一个视频也不该被反复加载。
// 所以这里只做两件事：点搜索结果里的封面进视频、点平台自己的「下一个」切换控件。
// 不构造推荐流、不点右侧「相关推荐」（那会把页面带去跟关键词无关的内容）。
// 状态探针（认画面里正在播的那条）在 leadgen-read.js 里，和视频元数据读法同源。

/** 点「下一个」：切换成功后回新视频的地址/标题；地址跟不跟变只作诊断 */
async function nextVideo(cmd) {
  const { VIDEO_STATE_JS, COMMENT_OPEN_JS } = require("./leadgen-read");
  return withView(1200, async (view) => {
    const readState = () => evaluate(view, VIDEO_STATE_JS, 10000).catch(() => null);
    const clickNextArrow = () => evaluate(view, CLICK_FEED_NEXT_JS, 8000).catch(() => false);
    const waitForVideo = async (previousId, attempts = 10, detectLive = false) => {
      let state = null;
      for (let i = 0; i < attempts; i++) {
        if (!liveViews.has(view)) return { stopped: true };
        await new Promise((resolve) => setTimeout(resolve, 300));
        state = await readState();
        if (state && state.verify) return { verify: true, state };
        if (detectLive && (state?.liveFeed || state?.liveRoom)) return { live: true, state };
        if (state && state.id && (!previousId || state.id !== previousId)) return { state };
      }
      return { state };
    };
    const scrollFeed = async (strategy = "wheel") => {
      const shown = typeof view.isShown === "function" ? !!view.isShown() : false;
      const temporarilyShown = !shown && typeof view.showQuiet === "function" && !!view.showQuiet();
      try {
        if (strategy !== "wheel") {
          const keyCode = strategy === "page-down" ? "PAGEDOWN" : "DOWN";
          view.webContents.sendInputEvent({ type: "keyDown", keyCode });
          view.webContents.sendInputEvent({ type: "keyUp", keyCode });
          return { temporarilyShown };
        }
        const scale = await viewScale(view);
        const vp = scale && scale.vp;
        if (!vp || !view.webContents || typeof view.webContents.sendInputEvent !== "function") {
          if (temporarilyShown && typeof view.hideQuiet === "function") view.hideQuiet();
          return null;
        }
        view.webContents.sendInputEvent({ type: "mouseWheel",
          x: Math.round(vp.w * 0.48 * scale.x), y: Math.round(vp.h * 0.5 * scale.y),
          deltaY: Math.round(vp.h * 0.72), wheelTicksY: 4, canScroll: true });
        return { temporarilyShown };
      } catch (_) {
        if (temporarilyShown && typeof view.hideQuiet === "function") view.hideQuiet();
        return null;
      }
    };
    const recoverNonVideo = async (initial, previousId = "") => {
      if (!cmd.feedRecovery) return { ok: false, nonVideo: true,
        error: "当前不在视频页，未启用信息流恢复" , diag: initial };
      if (!initial || initial.verify) return { ok: false, needVerify: !!(initial && initial.verify),
        nonVideo: true, error: initial && initial.verify ? "当前页需要人工验证" : "当前页面读不到状态",
        diag: initial };

      let state = initial;
      const onDouyin = /^https?:\/\/(?:www\.)?douyin\.com\//i.test(String(state.url || ""))
        || /^https?:\/\/live\.douyin\.com\//i.test(String(state.url || ""));
      if (!onDouyin) return { ok: false, nonVideo: true, error: "当前页面不是抖音信息流，停止恢复",
        diag: state };

      // 直播间常作为覆盖页打开：先按平台常规返回键关闭覆盖，再回信息流跳过直播卡片。
      if (state.liveRoom) {
        try {
          view.webContents.sendInputEvent({ type: "keyDown", keyCode: "ESC" });
          view.webContents.sendInputEvent({ type: "keyUp", keyCode: "ESC" });
        } catch (_) { /* 后续仍尝试页面内恢复 */ }
        const returned = await waitForVideo(previousId, 6);
        if (returned.stopped) return { ok: false, stopped: true, error: "已停止" };
        if (returned.verify) return { ok: false, needVerify: true, nonVideo: true,
          error: "退出直播间时遇到人工验证", diag: returned.state };
        if (returned.state?.id && returned.state.id !== previousId) {
          return { ok: true, videoId: String(returned.state.id),
            videoUrl: "https://www.douyin.com/video/" + returned.state.id,
            navigation: "live-room-return", recoveredFromNonVideo: true,
            title: returned.state.title || "", author: returned.state.author || "",
            description: returned.state.description || "",
            publishedText: returned.state.publishedText || "", url: returned.state.url,
            diag: { recoveredFrom: "live-room", afterId: returned.state.id } };
        }
        state = returned.state || state;
      }

      // 优先使用播放器的下一条，再尝试方向键和滚动；
      // 每步都必须重新核验视频编号，未核验成功就交由后端退避后继续恢复。
      const strategies = ["next-arrow", "next-arrow", "down", "wheel", "page-down"];
      for (let attempt = 0; attempt < strategies.length; attempt++) {
        if (!liveViews.has(view)) return { ok: false, stopped: true, error: "已停止" };
        const strategy = strategies[attempt];
        const scroll = strategy === "next-arrow"
          ? (state?.immersiveFeed && await clickNextArrow() ? {} : null)
          : await scrollFeed(strategy);
        if (!scroll) continue;
        let moved;
        try { moved = await waitForVideo(previousId, 8); }
        finally {
          if (scroll.temporarilyShown && typeof view.hideQuiet === "function") view.hideQuiet();
        }
        if (moved.stopped) return { ok: false, stopped: true, error: "已停止" };
        if (moved.verify) return { ok: false, needVerify: true, nonVideo: true,
          error: "跳过非视频内容时遇到人工验证", diag: moved.state };
        if (moved.state?.id && moved.state.id !== previousId) {
          return { ok: true, videoId: String(moved.state.id),
            videoUrl: "https://www.douyin.com/video/" + moved.state.id,
            navigation: "non-video-recovery-" + strategy, recoveredFromNonVideo: true,
            title: moved.state.title || "", author: moved.state.author || "",
            description: moved.state.description || "",
            publishedText: moved.state.publishedText || "", isAd: !!moved.state.isAd, url: moved.state.url,
            diag: { recoveredFrom: state.liveRoom ? "live-room" : "non-video-feed-item",
              strategy, attempts: attempt + 1, afterId: moved.state.id } };
        }
        state = moved.state || state;
      }
      return { ok: false, nonVideo: true, error: "尝试跳过直播或非视频内容后仍未确认新视频",
        diag: state };
    };
    let before = await evaluate(view, VIDEO_STATE_JS, 12000).catch(() => null);
    if (!before) return { ok: false, error: "当前页面读不到状态，未点「下一个」" };
    if (before.verify) return { ok: false, needVerify: true, error: "当前页需要人工验证", diag: before };
    if (!before.id) return recoverNonVideo(before);
    if (before.immersiveFeed) {
      const panel = await evaluate(view, COMMENT_OPEN_JS, 8000).catch(() => null);
      if (panel && panel.open) {
        if (!panel.toggle) return { ok: false, error: "评论面板仍打开但找不到收起入口，未滚动视频流", diag: before };
        try { await clickPoint(view, panel.toggle.x, panel.toggle.y, { wait: 800 }); }
        catch (_) { return { ok: false, error: "评论面板未能收起，未滚动视频流", diag: before }; }
        before = await evaluate(view, VIDEO_STATE_JS, 10000).catch(() => null);
        if (!before || before.verify || !before.immersiveFeed || !before.id) {
          return { ok: false, error: "收起评论区后无法确认仍在沉浸式视频流", diag: before };
        }
      }
    }
    const clicked = before.hasArrow && await clickNextArrow();
    let scrolled = false;
    let temporarilyShown = false;
    if (!clicked && before.immersiveFeed) {
      const watchable = typeof view.isShown === "function" ? !!view.isShown() : false;
      temporarilyShown = !watchable && typeof view.showQuiet === "function" && !!view.showQuiet();
      const scale = await viewScale(view);
      const vp = scale && scale.vp;
      if (!vp || !view.webContents || typeof view.webContents.sendInputEvent !== "function") {
        if (temporarilyShown && typeof view.hideQuiet === "function") view.hideQuiet();
        return { ok: false, error: "无法向沉浸式视频流发送滚动操作", diag: before };
      }
      try {
        view.webContents.sendInputEvent({ type: "mouseWheel",
          x: Math.round(vp.w * 0.48 * scale.x), y: Math.round(vp.h * 0.5 * scale.y),
          deltaY: Math.round(vp.h * 0.72), wheelTicksY: 4, canScroll: true });
        scrolled = true;
      } catch (error) {
        if (temporarilyShown && typeof view.hideQuiet === "function") view.hideQuiet();
        return { ok: false, error: "沉浸式视频流滚动失败：" + String(error && error.message || error), diag: before };
      }
    }
    if (!clicked && !scrolled) return { ok: false, error: "当前页没有可用的视频流切换控件", diag: before };
    let moved;
    try {
      moved = await waitForVideo(before.id, 40, !!cmd.feedRecovery);
    } finally {
      if (temporarilyShown && typeof view.hideQuiet === "function") view.hideQuiet();
    }
    const after = moved.state;
    if (moved.stopped) return { ok: false, stopped: true, error: "已停止" };
    if (moved.verify) return { ok: false, needVerify: true, error: "切换时遇到人工验证", diag: after };
    if (moved.live) return recoverNonVideo(after, before.id);
    if (!after?.id || after.id === before.id)
      return { ok: false, error: "切换后未检测到新视频", diag: { before, after } };
    // 画面先换、标题后到：真机上刚切过去时 desc 还是上一条的文案（2026-11-19 实测），
    // 直接读会把上一条标题记到下一条头上。多等几拍，等标题真的变了再回。
    let settled = after;
    for (let i = 0; i < 6; i++) {
      const now = String((settled && settled.title) || "").trim();
      if (now && now !== String(before.title || "").trim()) break;
      await new Promise((r) => setTimeout(r, 350));
      const next = await evaluate(view, VIDEO_STATE_JS, 8000).catch(() => null);
      if (next && next.id === after.id) settled = next;
    }
    const id = String(after.id);
    const urlChanged = String(after.urlId || "") === id;
    return { ok: true, videoId: id, videoUrl: "https://www.douyin.com/video/" + id,
             navigation: scrolled ? "feed-wheel" : "next-arrow",
             title: (settled && settled.title) || "", author: (settled && settled.author) || "",
             description: (settled && settled.description) || "",
             isAd: !!(settled && settled.isAd),
             publishedText: (settled && settled.publishedText) || "",
             url: after.url, urlChanged,
             diag: { beforeId: before.id, afterId: id, urlChanged,
                     domChanged: !!after.domId && after.domId !== before.domId,
                     titleSettled: String((settled && settled.title) || "") !== String(before.title || "") } };
  }, cmd.accountId);
}

/**
 * 进入指定视频：当前页已经是它就直接复用；否则先在搜索结果里点它的封面
 * （人点卡片），点不到再退回按地址打开。两种情况都不会重复加载同一个视频。
 */
async function openVideo(cmd) {
  const { VIDEO_STATE_JS } = require("./leadgen-read");
  const status = /\/video\/(\d{6,})/.exec(String(cmd.videoUrl || ""));
  if (!status) return { ok: false, error: "视频地址无效" };
  const id = status[1];
  return withView(1500, async (view) => {
    const cur = await evaluate(view, VIDEO_STATE_JS, 10000).catch(() => null);
    if (cur && cur.verify) return { ok: false, needVerify: true, error: "当前页需要人工验证", diag: cur };
    // 只剩残留 DOM 时（浮层已关、节点宽高 0）不能算「已经在这条视频上」，
    // 否则直接返回 reused，评论面板永远点不开。
    if (cur && cur.id === id && cur.stageShown !== false) {
      return { ok: true, videoId: id, videoUrl: cmd.videoUrl, mode: "reused-current-video",
               isAd: cur.isAd === true, diag: { url: cur.url } };
    }
    if (cur && cur.id === id && cur.stageShown === false) {
      // 浮层被关掉了：按地址重新打开这条视频（最稳，等同于用户点进来）
      await loadPage(view, cmd.videoUrl, 2800);
      const back = await evaluate(view, VIDEO_STATE_JS, 10000).catch(() => null);
      return { ok: !!(back && back.id === id && back.stageShown !== false), videoId: id,
               videoUrl: cmd.videoUrl, mode: "reopened-after-close",
               title: (back && back.title) || "", isAd: !!(back && back.isAd),
               url: (back && back.url) || "" };
    }
    // 搜索结果页：点这条视频的封面进去（相当于用户手点），不用重新输网址。
    const clicked = await evaluate(view, `(() => {
      const links = Array.from(document.querySelectorAll('a[href*="/video/${id}"]'))
        .filter(e => e.offsetParent !== null);
      if (!links.length) return false;
      const card = links[0];
      card.scrollIntoView({ block: 'center' });
      try { card.click(); return true; } catch (e) { return false; }
    })()`, 8000).catch(() => false);
    if (clicked) {
      for (let i = 0; i < 30; i++) {
        if (!liveViews.has(view)) return { ok: false, stopped: true, error: "已停止" };
        await new Promise((r) => setTimeout(r, 300));
        const now = await evaluate(view, VIDEO_STATE_JS, 10000).catch(() => null);
        if (now && now.verify) return { ok: false, needVerify: true, error: "进入视频时遇到人工验证" };
        if (now && now.id === id) {
          return { ok: true, videoId: id, videoUrl: cmd.videoUrl, mode: "clicked-card",
                   title: now.title || "", isAd: now.isAd === true, url: now.url };
        }
      }
    }
    if (cmd.preserveSearch) {
      return { ok: false, videoId: id, videoUrl: cmd.videoUrl,
        error: "关键词结果页未找到可核验的视频卡片；为保留搜索任务，未打开视频详情地址" };
    }
    // 点不到（不在搜索结果页 / 卡片没渲染）：按地址打开，保证任务不中断。
    await loadPage(view, cmd.videoUrl, 2800);
    const after = await evaluate(view, VIDEO_STATE_JS, 10000).catch(() => null);
    return { ok: !!(after && after.id === id), videoId: id, videoUrl: cmd.videoUrl,
             mode: "loaded-url", url: (after && after.url) || "",
             isAd: !!(after && after.isAd),
             error: after && after.id === id ? undefined : "打开后未确认停在目标视频" };
  }, cmd.accountId);
}

/**
 * 图文作品（/note/<id>）没有 <video>，watchVideoPlayback 会一直等「播放进度」。
 * 但用户口径是「进入博主的（首）作品浏览」：图文作品同样要真的打开、停留够钟点，
 * 再去做点赞/收藏。这里按作品页核对 id、停留计时（出现验证码则暂停计时等人工）。
 */
const NOTE_PAGE_STATE_JS = `(() => {
  const m=/\\/note\\/(\\d{6,})/.exec(String(location.pathname||''));
  const meta=document.querySelector('meta[property="og:title"]')?.getAttribute('content')||document.title||'';
  const desc=document.querySelector('meta[name="description"]')?.getAttribute('content')||'';
  const imgs=Array.from(document.querySelectorAll('img')).filter(el=>{const r=el.getBoundingClientRect();return r.width>120&&r.height>120&&r.top<innerHeight&&r.bottom>0;}).length;
  const verify=Array.from(document.querySelectorAll('#captcha_container,[data-e2e="verify-dialog"]')).some(el=>{const r=el.getBoundingClientRect();return r.width>20&&r.height>20&&r.right>0&&r.top<innerHeight&&r.bottom>0;});
  const loginWall=!!document.querySelector('#login-pannel,[data-e2e="login-guide"],.login-mask');
  return {url:location.href,id:m?m[1]:'',title:String(meta).trim().slice(0,200),description:String(desc).trim().slice(0,300),images:imgs,textLen:String(document.body&&document.body.innerText||'').length,verify,loginWall};
})()`;

async function inspectLeadgenNote(cmd) {
  return withView(1000, async (view) => {
    const { createCommandControl } = require('./command-control');
    const control = createCommandControl({
      check: () => request('GET', '/desktop/command-status/' + encodeURIComponent(cmd.id || '')),
      interrupt: async () => { liveViews.delete(view); try { view.webContents.stop(); } catch (_) {} },
    });
    const wait = (p) => control.wait(p);
    const targetId = (/\/note\/(\d{6,})/.exec(String(cmd.videoUrl || '')) || [])[1] || '';
    const sleep = (ms) => wait(new Promise((resolve) => setTimeout(resolve, ms)));
    const readState = () => wait(evaluate(view, NOTE_PAGE_STATE_JS, 8000)).catch((error) => {
      if (error && error.code === 'COMMAND_STOPPED') throw error;
      return { url: '', id: '', title: '', images: 0, textLen: 0, verify: false, loginWall: false, unavailable: true };
    });
    try {
      const here = await readState().catch(() => null);
      const reused = !!(here && String(here.id || '') === targetId);
      if (!reused) await wait(loadPage(view, cmd.videoUrl, 2500));
      let item = null;
      for (let i = 0; i < 16 && liveViews.has(view); i++) {
        item = await readState();
        if (item && item.verify) {
          trace('图文作品页需要人工验证，等待用户完成后继续浏览');
          for (let k = 0; k < 600 && liveViews.has(view); k++) {
            await sleep(1000);
            const st = await readState();
            if (st && !st.verify) { item = st; break; }
            item = st || item;
          }
          if (item && item.verify) return { ok: false, error: '作品页验证等待已结束', diag: { pageVerified: false, verify: true } };
        }
        if (item && item.loginWall) return { ok: false, error: '账号未登录' };
        if (item && String(item.id || '') === targetId && (item.textLen > 0 || item.images > 0 || item.title)) break;
        await sleep(500);
      }
      if (!item || String(item.id || '') !== targetId)
        return { ok: false, error: '未能核对目标作品', diag: { pageVerified: false, url: item && item.url } };
      let seconds = 0;
      if (cmd.type === 'watch-video') {
        seconds = Number(cmd.seconds);
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) return { ok: false, error: '停留时间无效' };
      }
      const targetMs = Math.round(seconds * 1000);
      let watchedMs = 0;
      let tick = 0;
      while (watchedMs < targetMs) {
        const step = Math.min(1000, targetMs - watchedMs);
        await sleep(step);
        if (control.stopped || !liveViews.has(view)) return { ok: false, stopped: true, error: '作品浏览已停止' };
        watchedMs += step;
        if (++tick % 4 === 0) {
          const st = await readState();
          if (st && st.verify) {
            trace('图文作品页出现验证码，暂停停留计时等待人工完成');
            for (let k = 0; k < 600; k++) {
              if (control.stopped || !liveViews.has(view)) return { ok: false, stopped: true, error: '作品页验证等待已结束' };
              await sleep(1000);
              const s2 = await readState();
              if (s2 && !s2.verify) break;
            }
          } else if (st && String(st.id || '') !== targetId) {
            return { ok: false, error: '作品页已跳离目标作品', diag: { pageVerified: false, url: st.url } };
          }
        }
      }
      return { ok: true, diag: { pageVerified: true, note: true, watchedSeconds: Math.round(watchedMs / 1000), images: Number(item.images || 0), title: item.title || '' } };
    } catch (error) {
      if (error && error.code === 'COMMAND_STOPPED') return { ok: false, stopped: true, error: error.message };
      throw error;
    } finally {
      control.close();
    }
  }, cmd.accountId);
}

async function inspectLeadgenVideo(cmd) {
  const {VIDEO_METADATA_JS,VIDEO_STATE_JS,verifiedPage,watchVideoPlayback}=require('./leadgen-read');
  if(/^https:\/\/www\.douyin\.com\/note\/\d{6,}$/.test(String(cmd.videoUrl||''))) return inspectLeadgenNote(cmd);
  if(!/^https:\/\/www\.douyin\.com\/video\/\d{6,}$/.test(cmd.videoUrl||''))
    return {ok:false,error:'视频地址无效'};
  return withView(1000,async view=>{
    const {createCommandControl,waitForManualVerification}=require('./command-control');
    const control=createCommandControl({
      check:()=>request('GET','/desktop/command-status/'+encodeURIComponent(cmd.id||'')),
      interrupt:async()=>{
        liveViews.delete(view);
        try{view.webContents.stop();}catch(_){}
        await evaluate(view,"document.querySelector('video')?.pause()",1500).catch(()=>{});
      }
    });
    const wait=p=>control.wait(p);
    const readPageState=()=>wait(evaluate(view,VIDEO_METADATA_JS,8000)).catch(error=>{
      if(error?.code==='COMMAND_STOPPED')throw error;
      const title=String(view.webContents.getTitle?.()||'');
      return {title,verify:/^(?:(?:抖音|douyin)\s*[-_|:：]?\s*)?(?:安全验证|滑动验证|行为验证|验证码|captcha|security verification)(?:\s*[-_|:：]\s*(?:抖音|douyin))?$/i.test(title.trim()),unavailable:true};
    });
    const waitForVerification=async label=>{
      const result=await waitForManualVerification({
        readState:readPageState,
        wait:ms=>wait(new Promise(resolve=>setTimeout(resolve,ms))),
        stopped:()=>control.stopped||!liveViews.has(view),
        onRequired:state=>{
          if(state?.verify){
            const popped=popForVerify(view,label);
            notifyVerificationRequired(label,popped);
            trace(label+'需要人工验证：保持当前页面等待用户完成，不刷新、不导航');
          }else{
            notify('采集页面暂不可读','当前视频页面尚未恢复响应，采集已暂停导航；页面恢复后会继续。也可以手动停止任务。');
            trace(label+'暂不可读：暂停导航并等待页面恢复');
          }
        },
      });
      control.check();
      return result.ok?result.state:null;
    };
    const resumeIfVerification=async item=>{
      if(!item?.verify)return item;
      return waitForVerification('视频页');
    };
    try {
    // 不重复加载同一个视频：点「下一个」进来、刚读完评论区、或刚执行完动作时，
    // 当前页已经停在目标视频上，再 loadURL 一次只会整页重刷（用户看到的就是
    // 「同一个视频反复加载」）。只有真不在目标页时才导航。
    const targetId=/\/video\/(\d{6,})/.exec(String(cmd.videoUrl||''))?.[1]||'';
    const hereState=await evaluate(view,VIDEO_STATE_JS,8000).catch(()=>null);
    const hereId=String((hereState&&hereState.id)||'');
    const reused=!!targetId&&targetId===hereId;
    if(!reused)await wait(loadPage(view,cmd.videoUrl,2500));
    let item;
    let tries=0;
    let reloaded=false;
    // Some Douyin detail pages finish navigation before their video metadata is
    // rendered. Retry one read-only navigation, but never loop indefinitely.
    for(let round=0;round<2&&liveViews.has(view);round++){
      for(let i=0;i<20&&liveViews.has(view);i++){
        tries++;
        try {
          item=await wait(evaluate(view,VIDEO_METADATA_JS,8000));
        } catch (error) {
          if(error?.code==='COMMAND_STOPPED') throw error;
          // 页面脚本偶发 8 秒不响应（切屏/解码/大量并发时容易发生）：不直接判整轮失败，
          // 隔 800ms 再试一次，直到用完这次的轮询次数。
          if(i<19){ await wait(new Promise(resolve=>setTimeout(resolve,800))); continue; }
          throw error;
        }
        if(item?.verify){
          item=await resumeIfVerification(item);
          if(!item)return {ok:false,stopped:true,error:'视频页验证等待已停止',diag:{tries,reloaded}};
          continue;
        }
        if(item?.loginWall)return {ok:false,error:'账号未登录',diag:{tries,reloaded}};
        if(verifiedPage(item,cmd.videoUrl)&&item.title)break;
        await wait(new Promise(resolve=>setTimeout(resolve,500)));
      }
      if(verifiedPage(item,cmd.videoUrl)&&item.title)break;
      if(round===0&&liveViews.has(view)){
        reloaded=true;
        await wait(loadPage(view,cmd.videoUrl,2500));
      }
    }
    // 回执必须带诊断：以前「页面打开了但读不到标题」只回 ok + 空 title，
    // 后端只能说「未读到视频标题」，用户根本不知道是页面没渲染完还是选择器变了。
    const meta={tries,titleMissing:!String(item?.title||'').trim(),titleSource:String(item?.titleSource||''),
      navigation:reused?'reused-current-video':'loaded-target-video',reloaded};
    if(!verifiedPage(item,cmd.videoUrl))
      return {ok:false,error:'未能核对目标视频',
        diag:{...meta,pageVerified:false,verify:!!item?.verify,loginWall:!!item?.loginWall}};
    if(cmd.type==='watch-video'){
      const seconds=Number(cmd.seconds);
      if(!Number.isFinite(seconds)||seconds<0||seconds>3600)return {ok:false,error:'停留时间无效'};
      control.check();
      const watched=await watchVideoPlayback({
        evaluate:code=>wait(evaluate(view,code,8000)),
        sleep:ms=>wait(new Promise(resolve=>setTimeout(resolve,ms))),
        waitForVerification:async()=>{
          const resumed=await waitForVerification('视频页');
          return resumed?{ok:true,item:resumed}:{ok:false,stopped:true};
        },
        stopped:()=>!liveViews.has(view),now:()=>Date.now()
      },cmd.videoUrl,seconds);
      if(!watched.ok)return {...watched,diag:{...meta,...watched.diag}};
      item=watched.item;
      meta.playback=watched.diag;
    }
    return {ok:true,item,diag:{...meta,pageVerified:true}};
    }catch(error){
      if(error?.code==='COMMAND_STOPPED')return {ok:false,stopped:true,error:error.message};
      throw error;
    }finally{control.close();}
  },cmd.accountId);
}

async function inspectLeadgenSocial(cmd) {
  return withView(1000,async view=>{
    const {createCommandControl}=require('./command-control');
    const control=createCommandControl({check:()=>request('GET','/desktop/command-status/'+encodeURIComponent(cmd.id||'')),
      interrupt:async()=>{liveViews.delete(view);try{view.webContents.stop();}catch(_){}}});
    const wait=p=>control.wait(p);
    const io={
      evaluate:code=>wait(evaluate(view,code,8000)),
      navigate:url=>wait(loadPage(view,url,1800)),
      sleep:ms=>wait(new Promise(resolve=>setTimeout(resolve,ms))),
      stopped:()=>!liveViews.has(view),
      readComments:()=>wait(evaluate(view,commentExtractScript(cmd),90000)),
      hasDraft:()=>view.webContents.getURL()==='about:blank'?false:wait(evaluate(view,
        "Array.from(document.querySelectorAll('[contenteditable=true],textarea')).some(e=>(e.value||e.innerText||'').trim()) || Array.from(document.querySelectorAll('input[type=file]')).some(e=>e.files?.length>0)",8000)),
      click:async(x,y)=>{
        control.check();const sc=await viewScale(view);control.check();
        const point={x:Math.round(x*sc.x),y:Math.round(y*sc.y),button:'left',clickCount:1};
        for(const type of ['mouseMove','mouseDown','mouseUp'])view.webContents.sendInputEvent({type,...point});
      },
      type:text=>{control.check();return view.webContents.insertText(text);},
      key:async(keyCode,modifiers=[])=>{control.check();for(const type of ['keyDown','keyUp'])view.webContents.sendInputEvent({type,keyCode,modifiers});}
    };
    try {
      const social=require('./live-social');
      return cmd.type==='inspect-profile'?await social.inspectProfile(cmd,io):cmd.type==='inspect-comment-extras'?
        await require('./live-comment-extras').inspectExtras(cmd,io):await social.inspectShareTargets(cmd,io);
    }catch(error){if(error?.code==='COMMAND_STOPPED')return {ok:false,stopped:true,error:'已停止准备'};throw error;}
    finally{control.close();}
  },cmd.accountId);
}

/** 作者主页最近作品（监听主播） */
async function readAuthorWorks(cmd) {
  const urls = Array.isArray(cmd.authorUrls) ? cmd.authorUrls
    : (cmd.authorUrl ? [cmd.authorUrl] : []);
  const limit = Math.max(1, Math.min(parseInt(cmd.limit, 10) || 12, 200));
  if (!urls.length) return { ok: false, error: "指令缺少作者主页地址" };
  return withView(3200, async (view) => {
    const { createCommandControl } = require("./command-control");
    const control = createCommandControl({
      check: () => request("GET", "/desktop/command-status/" + encodeURIComponent(cmd.id || "")),
      interrupt: async () => {
        liveViews.delete(view);
        try { view.webContents.stop(); } catch (_) { /* stop may race with page completion */ }
      },
    });
    const wait = pending => control.wait(pending);
    const out = [];
    let author = "";
    try {
      for (const url of urls.slice(0, 6)) {
        control.check();
        if (!liveViews.has(view)) break;
        await wait(loadPage(view, url, 2800));
        control.check();
        // 读全部作品要一边滚一边收集：脚本内部预算 60s，外层留到 100s（只读 12 条时保持 45s）
        const collectMs = limit > 24 ? 100000 : 45000;
        const page = await wait(evaluate(view, authorWorksScript({ ...cmd, limit }), collectMs));
        control.check();
        if (page.loginWall) return { ok: false, error: "抖音账号未登录（检测到登录墙）", loginWall: true };
        author = author || page.author || "";
        for (const it of page.items || []) {
          control.check();
          // 「排除置顶」：AUTHOR_WORKS_JS 已给每条打 pinned 标记，这里按设置过滤
          if (cmd.excludePinned && it.pinned) continue;
          out.push({ ...it, author, authorUrl: url });
          if (out.length >= limit) return { ok: true, items: out, author };
        }
      }
      return { ok: true, items: out, author, note: out.length ? "" : "主页未解析到作品" };
    } catch (error) {
      if (error?.code === "COMMAND_STOPPED") return { ok: false, stopped: true, error: error.message };
      throw error;
    } finally {
      control.close();
    }
  }, cmd.accountId);
}

/** 作者主页轻量只读：批量跟进 关注/私信/分享 需要真实昵称做身份核对（线索里的昵称可能脱敏） */
async function readAuthorProfile(cmd) {
  const url = String(cmd.authorUrl || "").trim();
  if (!/^https:\/\/www\.douyin\.com\/user\/[A-Za-z0-9_-]{6,160}$/.test(url)) return { ok: false, error: "指令缺少作者主页地址" };
  return withView(3200, async (view) => {
    const { createCommandControl } = require("./command-control");
    const control = createCommandControl({
      check: () => request("GET", "/desktop/command-status/" + encodeURIComponent(cmd.id || "")),
      interrupt: async () => {
        liveViews.delete(view);
        try { view.webContents.stop(); } catch (_) { /* stop may race with page completion */ }
      },
    });
    const wait = pending => control.wait(pending);
    try {
      control.check();
      await wait(loadPage(view, url, 2400));
      control.check();
      let page = null;
      for (let i = 0; i < 16; i++) {
        page = await wait(evaluate(view, AUTHOR_PROFILE_JS, 8000)).catch(() => null);
        control.check();
        if (page && (page.loginWall || page.verify || page.author)) break;
        await new Promise((r) => setTimeout(r, 400));
      }
      if (page && page.loginWall) return { ok: false, loginWall: true, error: "抖音账号未登录（检测到登录墙）" };
      if (!page || !page.author) return { ok: false, error: "主页昵称未读取到", ...(page || {}) };
      return { ok: true, ...page, authorUrl: url };
    } catch (error) {
      if (error?.code === "COMMAND_STOPPED") return { ok: false, stopped: true, error: error.message };
      throw error;
    } finally {
      control.close();
    }
  }, cmd.accountId);
}

/* ------------------------------------------------- 互动通知（只读） */
/**
 * 抖音网页版没有独立的互动通知页（/notifications 实测 404），互动通知是顶栏
 * 一个弹层。真机实测（2026-11-17，账号 1794886618996）弹层里有三类：
 *   1. 「<昵称> 赞了你的作品」——多人赞会聚合成「等 N 人赞了你的作品」
 *   2. 「<昵称> 关注了你」，行内直接带「回关」按钮
 *   3. 「<昵称> 赞了你的评论」
 * 这三类正好是「作品点赞 / 新增关注」两个自动回应策略的事件源。
 *
 * 这个通道只读：打开自己的主页 → 点顶栏「通知」→ 把弹层里的行结构化返回。
 * 不点「回关」、不点任何写动作 —— 写动作由后端按签名作用域单独下发。
 *
 * 必须真实点击：弹层是 React 组件，脚本 dispatch 的 MouseEvent 不触发
 * （和精选页点赞同一个坑），要走 webContents.sendInputEvent。
 */
const NOTICE_BUTTON_JS = `(() => {
  const n = v => String(v || '').replace(/\\s+/g, ' ').trim();
  for (const el of Array.from(document.querySelectorAll('li,div,span'))) {
    if (n(el.innerText) !== '通知') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.width > 160 || r.top > 100) continue;   // 顶栏那颗，不是正文里出现的字
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }
  return null;
})()`;

// 通知行文案 → 动作类型。顺序有意义：「等 N 人赞了你的作品」要先于「赞了你的作品」。
const NOTICE_KINDS = `[
  [/等\\\\s*\\\\d+\\\\s*人赞了你的作品/, 'like_work'],
  [/赞了你的作品/, 'like_work'],
  [/赞了你的评论/, 'like_comment'],
  [/回复了你的评论/, 'reply_comment'],
  [/评论了你的作品/, 'comment_work'],
  [/关注了你/, 'follow']
]`;

const NOTICE_LIST_JS = `(() => {
  const n = v => String(v || '').replace(/\\s+/g, ' ').trim();
  const KINDS = ${NOTICE_KINDS};
  const hasKind = t => KINDS.some(([re]) => re.test(t));
  // 时间必须「整段就是一个时间」，否则整行里任何含数字的片段都会被当成时间。
  const TIME_EXACT = /^\\s*(\\d{1,2}:\\d{2}|昨天|前天|\\d+天前|\\d+小时前|\\d+分钟前|星期[一二三四五六日天]|\\d{1,2}-\\d{1,2}|\\d{4}-\\d{1,2}-\\d{1,2})\\s*$/;
  const TIME_G = /(\\d{1,2}:\\d{2}|昨天|前天|\\d+天前|\\d+小时前|\\d+分钟前|星期[一二三四五六日天]|\\d{1,2}-\\d{1,2}|\\d{4}-\\d{1,2}-\\d{1,2})/g;
  // 昵称后面会粘关系标签：「XX 粉丝」「XX 在线」「XX 3小时前在线」，要剥掉。
  // 行尾还会粘按钮文案（「关注」「回关」…）：内容层爬升时按钮会把这几层带进来。
  const REL_TAG = /\\s*(粉丝|朋友|互相关注|回关你|正在直播|在线|刚刚|本周新关注|已关注|已请求|回关|关注|\\d+\\s*(?:小时|分钟)前在线)\\s*$/;
  // 通知行右侧的动作按钮：这些词整段出现在一个叶子上才算按钮，不是文案的一部分。
  const BTN_WORDS = ['回关', '关注', '已关注', '互相关注', '已请求'];
  const BTN_TAIL = /(?:^|\\s)(回关|关注|已关注|互相关注|已请求)$/;
  const body = n(document.body && document.body.innerText);
  if (/扫码登录|登录后查看/.test(body.slice(0, 3000))) return { loginWall: true, items: [] };

  const items = [];
  const seen = new Set();
  for (const el of Array.from(document.querySelectorAll('div'))) {
    const t = n(el.innerText);
    if (!t || t.length > 120 || !hasKind(t)) continue;
    // 只认「最小」容器：子元素里已经有同关键词的是外层壳，跳过
    if (Array.from(el.children || []).some(c => hasKind(n(c.innerText)))) continue;
    const hit = KINDS.find(([re]) => re.test(t));
    const kind = hit[1];

    // 内容层 = 昵称 + 文案 + 时间（不含右侧动作按钮）；整行 = 内容层再往上一层。
    // 实测层级：文案 → 内容层 → 内容层包装 → 整行(带按钮) → 列表项。
    // 只认「回关」会漏掉按钮显示「关注」的行（对方已关注我、我还没回关），
    // 那层里会把按钮文字吃进昵称 —— 实测出现过「XXX 关注」。
    let content = el;
    for (let i = 0; i < 3 && content.parentElement; i++) {
      const pt = n(content.parentElement.innerText);
      if (BTN_TAIL.test(pt) || pt.length > 120) break;
      content = content.parentElement;
    }
    // 整行只再往上一层（实测那层才带动作按钮）。再往上会吃到相邻行，
    // 甚至吃到「今天 / 昨天 / 更早」这类分组标题 —— 之前时间全变成「昨天」就是这个。
    let row = content;
    if (content.parentElement) {
      const pt = n(content.parentElement.innerText);
      if (pt.length <= 170) row = content.parentElement;
    }
    const r = row.getBoundingClientRect();
    if (r.width < 120) continue;                      // 侧栏里的字不算通知行

    // 按钮状态：回关 / 关注 → 还没关注对方，可以回关；已关注 / 互相关注 / 已请求 → 跳过。
    let followState = '';
    for (const node of Array.from(row.querySelectorAll('*'))) {
      if (node.children.length) continue;
      const nt = n(node.innerText);
      if (BTN_WORDS.includes(nt)) { followState = nt; break; }
    }
    const rowText = n(row.innerText);
    if (seen.has(rowText)) continue;
    seen.add(rowText);

    // 时间取「内容层里整段就是时间」的叶子：行内显示 18:18，分组标题才是「昨天」，
    // 在整行文本里 match 会把分组标题误当时间。
    let timeText = '';
    for (const node of Array.from(content.querySelectorAll('*'))) {
      if (node.children.length) continue;
      const nt = n(node.innerText);
      if (TIME_EXACT.test(nt)) { timeText = nt; break; }
    }
    // 昵称 = 内容层文本砍掉「文案 + 时间」
    let nickname = n(content.innerText)
      .replace(new RegExp(hit[0].source), ' ').replace(TIME_G, ' ')
      .replace(/\\s+/g, ' ').trim();
    for (let i = 0; i < 3; i++) {
      const stripped = nickname.replace(REL_TAG, '').trim();
      if (stripped === nickname) break;
      nickname = stripped;
    }
    // 聚合行「等 N 人赞了你的作品」前面挂的是最后一个人，保留但把前缀剥干净
    const aggregated = /等\\s*(\\d+)\\s*人/.exec(rowText);
    const img = row.querySelector('img');
    // 回关要落到「哪个人」，只有昵称不够（重名、改过名都对不上）。
    // 头像/昵称通常是 /user/<sec_uid> 的锚点，先认 href；退化再认 data-* 属性。
    // 取不到就留空 —— 空 uid 的回关一律不做，绝不按昵称猜人。
    const uidOf = (el) => {
      if (!el) return '';
      const link = el.matches && el.matches('a[href*="/user/"]') ? el : el.querySelector('a[href*="/user/"]');
      const href = link ? String(link.getAttribute('href') || link.href || '') : '';
      const hit = /\\/user\\/([A-Za-z0-9_-]{6,160})/.exec(href);
      if (hit) return hit[1];
      const attr = el.querySelector('[data-uid],[data-user-id],[data-sec-uid]');
      if (!attr) return '';
      const v = String(attr.getAttribute('data-uid') || attr.getAttribute('data-user-id')
        || attr.getAttribute('data-sec-uid') || '').trim();
      return /^[A-Za-z0-9_-]{6,160}$/.test(v) ? v : '';
    };
    const userId = uidOf(row) || uidOf(content);
    items.push({
      kind, nickname: nickname.slice(0, 40), text: rowText.slice(0, 160),
      timeText, userId, followState,
      aggregatedFrom: aggregated ? Number(aggregated[1]) : 0,
      // 「回关」「关注」两种按钮都表示「我还没关注他」；这两个字决定回关能不能做。
      canFollowBack: followState === '回关' || followState === '关注',
      hasAvatar: !!(img && img.src),
      y: Math.round(r.top),
      // 取不到 uid 时把结构线索带回去（只给标签名和类名前 18 字，不带正文），
      // 下次改版能一眼看出是「锚点没了」还是「换成 data 属性了」。
      diagUid: userId ? '' : Array.from(row.querySelectorAll('*')).slice(0, 40)
        .map(e => e.tagName.toLowerCase() + (e.getAttribute('href') ? '[href]' : '')
          + (e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\\s+/)[0].slice(0, 18) : ''))
        .join(' '),
    });
  }
  items.sort((a, b) => a.y - b.y);
  return { items };
})()`;

// 弹层里的滚动容器：右侧、可纵向滚动、且里面装着通知行。
const NOTICE_SCROLL_JS = `(() => {
  let best = null;
  for (const d of Array.from(document.querySelectorAll('div,ul'))) {
    if (d.scrollHeight - d.clientHeight < 60) continue;
    const r = d.getBoundingClientRect();
    if (r.left < innerWidth * 0.45 || r.width < 200) continue;
    if (!best || d.scrollHeight > best.scrollHeight) best = d;
  }
  if (!best) return { found: false };
  best.scrollTop = best.scrollHeight;
  return { found: true, scrollHeight: best.scrollHeight, scrollTop: best.scrollTop };
})()`;

async function readInteractionNotices(cmd) {
  const limit = Math.max(1, Math.min(parseInt(cmd.limit, 10) || 40, 120));
  const scrolls = Math.max(0, Math.min(parseInt(cmd.scrolls, 10) || 0, 15));
  const url = String(cmd.url || "https://www.douyin.com/user/self");
  return withView(2500, async (view) => {
    // 弹层只在页面可见时渲染：隐藏窗口下连「通知」都点不开（document.hidden）。
    if (typeof view.showQuiet === "function") {
      try { view.showQuiet(); } catch (_) { /* 无窗口管理器时按原样尝试 */ }
      await new Promise((r) => setTimeout(r, 350));
    }
    await loadPage(view, url, 9000);
    const state = await evaluate(view, "document.visibilityState", 6000).catch(() => "");
    const button = await evaluate(view, NOTICE_BUTTON_JS, 8000).catch(() => null);
    if (!button) return { ok: false, error: "没找到顶栏「通知」入口（页面未登录或已改版）",
                          visibility: state };
    await clickPoint(view, button.x, button.y, { wait: 2200 });

    const out = [];
    let diag = {};
    for (let i = 0; i <= scrolls; i++) {
      if (!liveViews.has(view)) break;
      const page = await evaluate(view, NOTICE_LIST_JS, 15000).catch(() => null);
      if (page && page.loginWall) return { ok: false, error: "抖音账号未登录", loginWall: true };
      const items = (page && page.items) || [];
      diag = { ...diag, [i]: items.length };
      for (const it of items) {
        if (out.length >= limit) break;
        if (out.some((x) => x.text === it.text)) continue;
        out.push(it);
      }
      if (out.length >= limit || !scrolls) break;
      const scrolled = await evaluate(view, NOTICE_SCROLL_JS, 8000).catch(() => null);
      if (!scrolled || !scrolled.found) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return { ok: true, items: out, diag, visibility: state,
             note: out.length ? "" : "通知弹层里没读到互动行（可能没有新通知）" };
  }, cmd.accountId);
}

/**
 * CSS 像素 → 窗口 DIP 的换算系数。
 *
 * 为什么需要：Windows 显示缩放 150%/165% 时，页面里的 getBoundingClientRect 报的是
 * CSS px（实测 innerWidth=2115），而 webContents.sendInputEvent 收的是 DIP
 * （窗口只有 1280 宽）。直接把 CSS 坐标传进去 = 整体放大 1.65 倍，鼠标落在
 * 窗口外 —— 真机表现就是「卡片勉强点得开（偏差小）／点赞永远 click-no-effect
 * （按钮在右侧，偏出更多）」。
 */
async function viewScale(view) {
  try {
    const vp = await evaluate(view, "({ w: window.innerWidth || 1, h: window.innerHeight || 1 })",
      8000);
    const box = view.getContentBounds ? view.getContentBounds() : null;
    if (vp && box && vp.w > 1 && box.width > 1) {
      const sx = box.width / vp.w;
      const sy = box.height / vp.h;
      if (sx > 0.2 && sx < 5 && sy > 0.2 && sy < 5) return { x: sx, y: sy, vp, box };
    }
  } catch (e) { /* 拿不到就按 1:1 */ }
  return { x: 1, y: 1, vp: null, box: null };
}

/**
 * 在页面坐标 (x, y) 上做一次真实鼠标点击。
 *
 * 为什么不用脚本里的 element.click()：抖音是 React + 自研事件层，脚本合成的
 * MouseEvent（isTrusted=false）会被直接忽略 —— 精选页点赞踩过（点三下 URL 没变、
 * 也没有新窗口请求），顶栏「通知」弹层同样只认 Chromium 输入管道。
 * 前提是页面已经处于可见渲染状态（showQuiet），否则 Chromium 会丢掉可信事件。
 */
async function clickPoint(view, x, y, opts = {}) {
  const sc = (await viewScale(view)) || { x: 1, y: 1 };
  const px = Math.round(Number(x) * sc.x);
  const py = Math.round(Number(y) * sc.y);
  const fire = (type) => view.webContents.sendInputEvent(
    { type, x: px, y: py, button: "left", clickCount: 1 });
  fire("mouseMove");
  await new Promise((r) => setTimeout(r, 160));
  fire("mouseDown");
  await new Promise((r) => setTimeout(r, 80));
  fire("mouseUp");
  await new Promise((r) => setTimeout(r, Math.max(300, Number(opts.wait) || 1200)));
  return { x: px, y: py };
}

/**
 * 视频页写动作的「可点击帧」核验（monitor / 自动回复模式）。
 *
 * live-platform 里那道 ensureLivePreview 等的是审核台面板里渲染出首帧，
 * 直播预告和人工审核流程成立；自动回复没有那块面板，但底层约束一模一样：
 * 页面停在隐藏窗口里时 document.visibilityState=hidden，
 * Chromium 会丢弃 sendInputEvent 的可信鼠标事件（真机实测 0/0/0）。
 * 所以这里给一个等价核验：把采集页安静显示出来（屏幕内 + opacity 0 + 不抢焦点），
 * 再用双 requestAnimationFrame 确认页面真的渲染了一帧。两者都成立才算可点击。
 */
async function visibleForAction(view) {
  if (!view || (view.isDestroyed && view.isDestroyed())) return false;
  const shown = typeof view.showQuiet === "function" ? view.showQuiet() : false;
  if (!shown) { trace("可交互核验：采集页无法显示（showQuiet=false）"); return false; }
  try { view.webContents.focus?.(); } catch (_) { /* 焦点拿不到不算失败，看渲染结果 */ }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitPainted = async (rounds) => {
    let seen = "";
    for (let i = 0; i < rounds; i++) {
      const painted = await evaluate(view, `new Promise(resolve => {
        if (document.visibilityState !== 'visible' || document.readyState === 'loading')
          return resolve(document.visibilityState + '/' + document.readyState);
        let done = false;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          done = true; resolve(document.visibilityState === 'visible' && document.readyState !== 'loading');
        }));
        setTimeout(() => { if (!done) resolve('rAF-timeout/' + document.visibilityState); }, 800);
      })`, 5000).catch((e) => "error:" + String((e && e.message) || e).slice(0, 80));
      if (painted === true) return { ok: true, seen };
      seen = String(painted);
      await sleep(150);
    }
    return { ok: false, seen };
  };
  const quiet = await waitPainted(10);
  if (quiet.ok) return true;
  // 安静显示（opacity 0）或主窗被别的程序盖住时，DWM 仍会把页面判成 occluded
  // （真机 2026-12-23：批量跟进每条动作都回 live_preview_not_visible，
  // 页面 hidden/complete；主窗明明开着，只是被前台窗口遮住了）。
  // 退到既有的「可见 + 短暂置顶」核验档：核验过一帧立刻还掉置顶，
  // 页面保持显示（再隐藏/压暗又会变回 hidden，可信点击会被丢弃）。
  if (typeof view.showForCheck === "function") {
    let lifted = false;
    try { lifted = view.showForCheck(); } catch (_) { lifted = false; }
    if (lifted) {
      await sleep(500);
      const real = await waitPainted(14);
      if (real.ok) {
        try { if (typeof view.releaseTopmost === "function") view.releaseTopmost(); } catch (_) {}
        return true;
      }
      // 置顶后仍被判遮挡（主窗最小化 / 被其它置顶窗压住）：最后一档把宿主窗真正
      // 显示出来（show() 会激活窗口），拿到可见帧后立刻还掉置顶。可信输入必须
      // 落在 visible 的页面上，宁可闪一下主窗也不能把点击丢进 hidden 页面。
      try { if (typeof view.show === "function") view.show(); } catch (_) {}
      await sleep(600);
      const shown = await waitPainted(14);
      try { if (typeof view.releaseTopmost === "function") view.releaseTopmost(); } catch (_) {}
      if (shown.ok) return true;
      // 最后一档：把执行页挪到独立的可见窗口并激活（人工验证那套路径）。
      // 真机 2026-12-23：主窗失焦后大屏会把视图摘回隐藏停靠窗，此时页面仍可能
      // 被 DWM 判成 occluded（isVisible=1 但 visibilityState=hidden）。短暂弹窗
      // 拿一帧可见页面后照常执行；指令结束由 withView 的 forceHideParking 收回。
      if (typeof view.showForVerification === "function") {
        let popped = false;
        try { popped = view.showForVerification(); } catch (_) { popped = false; }
        if (popped) {
          await sleep(350);
          const real2 = await waitPainted(16);
          if (real2.ok) return true;
          trace("可交互核验失败（独立窗显示后仍不可见）：", real2.seen);
        }
      }
      const nativeState = () => {
        try { return "isVisible=" + (view.isVisible && view.isVisible() ? 1 : 0) + " isShown=" + (view.isShown && view.isShown() ? 1 : 0); } catch (_) { return "nativeState=err"; }
      };
      trace("可交互核验失败（置顶并激活窗口后仍不可见）：", shown.seen || real.seen, nativeState());
      if (typeof view.hideQuiet === "function") { try { view.hideQuiet(); } catch (_) {} }
      return false;
    }
  }
  // 非采集互动不允许把执行窗口弹到屏幕上；后台页面不可见时就停止本次动作。
  trace("可交互核验失败（保持后台，不弹窗）：", quiet.seen);
  if (typeof view.hideQuiet === "function") { try { view.hideQuiet(); } catch (_) {} }
  return false;
}

function desktopClipboard() {
  const { clipboard } = require("electron");
  return {
    read: () => {
      if (clipboard.availableFormats().some(format =>
        !["text/plain", "text/html", "text/rtf", "image/png", "image/bmp"].includes(format))) {
        throw new Error("Unsupported clipboard formats must be preserved");
      }
      return {text:clipboard.readText(),html:clipboard.readHTML(),rtf:clipboard.readRTF(),image:clipboard.readImage()};
    },
    write: text => clipboard.writeText(text),
    readText: () => clipboard.readText(),
    restore: saved => clipboard.write({text:saved.text,html:saved.html,rtf:saved.rtf,
      ...(saved.image.isEmpty()?{}:{image:saved.image})}),
  };
}

function sendWarmupAdvanceScroll(view, width, height) {
  view.webContents.sendInputEvent({type:"mouseWheel", x:Math.round(width * 0.48),
    y:Math.round(height * 0.5), deltaY:Math.round(height * 0.72),
    wheelTicksY:4, canScroll:true});
}

async function warmupWatch(cmd) {
  const scrolls = Math.max(1, Math.min(parseInt(cmd.scrolls, 10) || 6, 20));
  const deadlineMs = Math.max(0, Number(cmd.deadlineMs) || 0);
  // 上限跟页面设置一致到 60s：页面「视频停留」可设 1~60 秒，压到 30s 会让 40-60 秒的设置失真
  const dwell = Math.max(400, Math.min(parseInt(cmd.dwellMs, 10) || 1800, 60000));
  const likeMax = Math.max(0, Math.min(parseInt(cmd.likeMax, 10) || 0, 5));
  const likeProb = Math.max(0, Math.min(parseFloat(cmd.likeProbability) || 0, 100));
  const collectProb = Math.max(0, Math.min(Number(cmd.collectProbability) || 0, 100));
  const shareProb = Math.max(0, Math.min(Number(cmd.shareProbability) || 0, 100));
  const keywords = (Array.isArray(cmd.titleKeywords) ? cmd.titleKeywords : [])
    .map(word => String(word).normalize("NFKC").toLowerCase().trim()).filter(Boolean);
  const persona = !!(cmd.persona && Object.keys(cmd.persona).length);
  const filtered = keywords.length > 0 || persona;
  const writesBlocked = !String(cmd.accountId || "").trim();
  return withView(4000, async (view) => {
    const { createCommandControl } = require("./command-control");
    const commandId = String(cmd.id || "offline-warmup");
    const commandTag = JSON.stringify(commandId);
    let judgeSvcLogged = false;  // 研判服务不可用原因只记一次，避免刷屏
    let reportedVideo = "";
    let watching = false;
    let judging = false;
    let acting = false;
    const runJudgment = async () => {
      if (judging) return;
      judging = true;
      try {
        const pending = await evaluate(view, `(() => {
          const req = window.__warmupJudgeRequest;
          if (!req || req.sent || Date.now() >= req.until || window.__warmupStop ||
              window.__warmupCommandId !== ${commandTag} ||
              document.querySelector('[data-e2e="feed-active-video"]')?.getAttribute('data-e2e-vid') !== req.videoId)
            return null;
          req.sent = true;
          return req;
        })()`, 900).catch(() => null);
        if (!watching || !pending || control.stopped) return;
        const { videoId, title, until } = pending;
        const verdict = await request("POST", "/desktop/warmup-judge", {id:commandId, videoId, title});
        if (!watching || control.stopped) return;
        // 2026-12-19：研判服务不可用（模型欠费/密钥失效等）单独标记，让页面走
        // 「无研判兜底」而不是把每条视频都跳过；首次原因写日志，避免静默空转。
        const svcUnavailable = !!(verdict && verdict.serviceUnavailable);
        if (svcUnavailable && !judgeSvcLogged) {
          judgeSvcLogged = true;
          trace("研判服务不可用：", String(verdict.reason || "未知原因").slice(0, 200),
                "——养号将按「普通浏览、不互动」兜底，请到模型设置检查余额/密钥");
        }
        await evaluate(view, `(() => {
          const req = window.__warmupJudgeRequest;
          if (window.__warmupCommandId === ${commandTag} && req?.videoId === ${JSON.stringify(videoId)} &&
              req.until === ${until} && Date.now() < req.until) {
            req.matched = ${JSON.stringify(typeof verdict?.matched === "boolean" ? verdict.matched : null)};
            req.degraded = ${svcUnavailable ? "true" : "false"};
            req.done = true;
          }
        })()`, 900).catch(() => null);
      } finally {
        judging = false;
      }
    };
    const runActionsOnce = async () => {
      const pending = await evaluate(view, `(() => {
        const request = window.__warmupActionRequest;
        if (!request || request.sent || Date.now() >= request.until || window.__warmupStop ||
            window.__warmupCommandId !== ${commandTag}) return null;
        request.sent = true;
        return request;
      })()`, 1000).catch(() => null);
      if (!watching || !pending || !/^\d{6,}$/.test(pending.videoId)) return;
      const { videoId, until } = pending;
      const current = `window.__warmupCommandId === ${commandTag} &&
        !window.__warmupStop && Date.now() < ${until} &&
        window.__warmupActionRequest?.videoId === ${JSON.stringify(videoId)} &&
        !(${FIND_LIVE_FEED_JS}) &&
        !document.querySelector('#captcha_container,[data-e2e="verify-dialog"],#login-pannel,[data-e2e="login-guide"],.login-mask') &&
        document.querySelector('[data-e2e="feed-active-video"]')?.getAttribute('data-e2e-vid') === ${JSON.stringify(videoId)}`;
      const active = () => watching && !control.stopped && Date.now() < until;
      const probe = script => active()
        ? evaluate(view, `(() => (${current}) ? (${script}) : null)()`, 950).catch(() => null)
        : null;
      const result = {};
      const shown = (pending.like || pending.collect) && !writesBlocked && !view.isShown?.() && !!view.showQuiet?.();
      const interact = async (type, outcomes) => {
        if (writesBlocked) return outcomes.blocked;
        if (!active()) return outcomes.unconfirmed;
        const state = require("./live-platform").stateProbe(type, { feedVideoId: videoId });
        const before = await probe(state);
        if (before?.already) return outcomes.already;
        if (!before?.hit) return outcomes.missing;
        const latest = await request("GET", "/desktop/command-status/" + encodeURIComponent(commandId));
        if (latest?.cancelled !== false || !active()) return outcomes.unconfirmed;
        const point = await probe(state);
        if (point?.already) return outcomes.already;
        if (!point?.hit || !active()) return outcomes.unconfirmed;
        const bounds = view.getContentBounds?.();
        const event = { x: Math.round(point.x * (bounds?.width || point.width) / point.width),
          y: Math.round(point.y * (bounds?.height || point.height) / point.height), button: "left", clickCount: 1 };
        const key = JSON.stringify([accountKey(cmd.accountId), videoId, type]);
        if (warmupAttempted.has(key)) return outcomes.unconfirmed;
        warmupAttempted.add(key);
        if (warmupAttempted.size > 5000) warmupAttempted.delete(warmupAttempted.values().next().value);
        for (const eventType of ["mouseMove", "mouseDown", "mouseUp"]) {
          view.webContents.sendInputEvent({type:eventType, ...event});
        }
        let confirmed = false;
        for (let attempt = 0; attempt < 8 && active(); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 250));
          const after = await probe(state);
          if (after?.already && confirmed) return outcomes.success;
          confirmed = !!after?.already;
        }
        return outcomes.unconfirmed;
      };
      try {
        if (pending.copy) {
          result.linkCopy = writesBlocked ? "blocked" : "unconfirmed";
          if (!writesBlocked && shareProb && await probe("true") && active()) {
            try {
              const clipboard = desktopClipboard();
              // 同步完成快照、写入、回读和还原，避免同一主进程内的账号相互覆盖。
              const before = clipboard.read();
              const url = "https://www.douyin.com/video/" + videoId;
              let copied = false;
              try {
                clipboard.write(url);
                copied = clipboard.readText() === url;
              } finally {
                clipboard.restore(before);
              }
              if (copied) result.linkCopy = "copied";
            } catch (_) { /* 无法保留原剪贴板内容或核验写入时，不计成功 */ }
          }
        }
        if (pending.like && (likeProb || likeMax)) result.like = await interact("like-video", {
          blocked:"write-blocked", unconfirmed:"unconfirmed", missing:"no-button",
          already:"already-liked", success:"liked",
        });
        if (pending.collect && collectProb) result.collection = await interact("favorite-video", {
          blocked:"blocked", unconfirmed:"unconfirmed", missing:"control_missing",
          already:"already", success:"collected",
        });
      } finally {
        if (shown) view.hideQuiet?.();
        await evaluate(view, `(() => {
          const request = window.__warmupActionRequest;
          if (window.__warmupCommandId === ${commandTag} && request?.videoId === ${JSON.stringify(videoId)} &&
              request.until === ${until}) request.result = ${JSON.stringify(result)};
        })()`, 950).catch(() => null);
      }
    };
    // 互动核验（找点赞/收藏控件、等确认）可能要几秒；不能让它堵住控制循环——
    // 页面切屏请求只等 2.6 秒，被堵住就会误判「切换后未检测到新视频」把号停掉。
    const runActions = async () => {
      if (acting) return;
      acting = true;
      try { await runActionsOnce(); } finally { acting = false; }
    };
    const recoverSwitch = async () => {
      const point = await evaluate(view, `(() => {
        const pending = window.__warmupSwitchRequest;
        if (!pending || pending.sent || Date.now() >= pending.until || window.__warmupStop ||
            window.__warmupCommandId !== ${commandTag} ||
            document.querySelector('#captcha_container,[data-e2e="verify-dialog"],#login-pannel,[data-e2e="login-guide"],.login-mask')) return null;
        const active = document.querySelector('[data-e2e="feed-active-video"]');
        const id = active?.getAttribute('data-e2e-vid') || '';
        const live = !!(${FIND_LIVE_FEED_JS});
        if (pending.startedLive ? !live : (live || !active || id !== pending.videoId)) return null;
        pending.sent = true;
        return {width:window.innerWidth, height:window.innerHeight, startedLive:pending.startedLive,
          incomplete:pending.incomplete, strategy:pending.strategy, attempt:pending.attempt};
      })()`, 1500).catch(() => null);
      if (!watching || !point || point.width < 2 || point.height < 2) return;
      const bounds = view.getContentBounds?.();
      const width = bounds?.width || point.width;
      const height = bounds?.height || point.height;
      const shown = !view.isShown?.() && !!view.showQuiet?.();
      try {
        if (point.strategy === "exit-live") {
          view.webContents.sendInputEvent({type:"keyDown", keyCode:"ESC"});
          view.webContents.sendInputEvent({type:"keyUp", keyCode:"ESC"});
        } else if (point.strategy === "next-arrow") {
          await evaluate(view, CLICK_FEED_NEXT_JS, 2500).catch(() => false);
        } else if (point.strategy === "down" || point.strategy === "page-down") {
          const keyCode = point.strategy === "down" ? "DOWN" : "PAGEDOWN";
          view.webContents.sendInputEvent({type:"keyDown", keyCode});
          view.webContents.sendInputEvent({type:"keyUp", keyCode});
        } else {
          sendWarmupAdvanceScroll(view, width, height);
        }
        const reason = point.startedLive ? "养号跳过直播" : point.incomplete ? "养号跳过加载不完整的视频" : "养号切换等待超时";
        trace(reason + "，恢复方式 " + point.strategy + "（第 " + point.attempt + " 次）:", commandId);
        if (shown) await new Promise(resolve => setTimeout(resolve, 400));
      } finally {
        if (shown) view.hideQuiet?.();
      }
    };
    const control = createCommandControl({
      check: async () => {
        const status = await request("GET", "/desktop/command-status/" + encodeURIComponent(commandId));
        if (status?.cancelled) return status;
        if (!/^https:\/\//.test(view.webContents.getURL()) || view.webContents.isLoadingMainFrame()) return status;
        if (watching && persona) void runJudgment().catch(() => {});
        // 切屏优先：先把页面的滚动/方向键请求发出去，再并行处理互动核验
        if (watching) await recoverSwitch().catch(error => {
          trace("养号滚动恢复失败:", String(error?.message || error).slice(0, 100));
        });
        if (watching && (likeProb || likeMax || collectProb || shareProb)) void runActions().catch(error => {
          trace("养号互动核验失败:", String(error?.message || error).slice(0, 100));
        });
        const progress = await evaluate(view, `(() => {
          const current = document.querySelector('[data-e2e="feed-active-video"]');
          const video = current && current.querySelector('video');
          if (window.__warmupCommandId !== ${commandTag} || window.__warmupStop ||
              !video || window.__warmupProgress?.videoId !== current.getAttribute('data-e2e-vid') ||
              video.paused || video.readyState < 2 || video.currentTime < 0.1) return null;
          return {videoId:current.getAttribute('data-e2e-vid'), firstVideoAt:window.__warmupFirstVideoAt};
        })()`, 1500).catch(() => null);
        if (progress?.videoId && progress.videoId !== reportedVideo) {
          reportedVideo = progress.videoId;
          trace("养号进入视频:", commandId, progress.videoId, "firstVideoAt=" + progress.firstVideoAt);
          await request("POST", "/desktop/warmup-progress", {id:commandId, videoId:progress.videoId});
        }
        return status;
      },
      interrupt: async () => {
        trace("养号收到停止:", commandId);
        try { view.webContents.stop(); } catch (_) {}
        await evaluate(view, WARMUP_STOP_JS.replace('__COMMAND_ID__', JSON.stringify(commandId)), 1500).catch(() => {});
      },
    });
    try {
    const wait = pending => control.wait(pending);
    const url = cmd.url || "https://www.douyin.com/?recommend=1&from_nav=1";
    const ready = /^https:\/\//.test(view.webContents.getURL()) ? await wait(evaluate(view, `({
      url:location.href, feed:!!document.querySelector('[data-e2e="feed-active-video"], [data-e2e="feed-live"]')
    })`, 2500).catch(() => null)) : null;
    control.check();
    // Keep the actual feed between rounds. Reloading resets video playback and
    // used to send the preview back to the grid repeatedly.
    if (cmd.url ? ready?.url !== url : !ready?.feed) await wait(loadPage(view, url, 600));
    control.check();
    // 注入自检：先跑一句最小脚本。整段养号脚本一旦注入失败，Electron 只会回
    // 「Script failed to execute」，分不清是页面挂了还是脚本本身的问题。
    // 窗口刚建/正在加载时执行会超时，所以重试 3 次再下结论（别把「还没准备好」
    // 记成「养号失败」）。
    let pingOk = false;
    let pingErr = "";
    for (let attempt = 0; attempt < 3 && !pingOk; attempt++) {
      try {
        await wait(evaluate(view, "({ ping: 1, href: location.href })", 6000));
        pingOk = true;
      } catch (e) {
        control.check();
        pingErr = String((e && e.message) || e);
        await wait(new Promise((r) => setTimeout(r, 500)));
      }
    }
    if (!pingOk) {
      trace("注入自检失败:", pingErr, "| url=", String(view.webContents.getURL()).slice(0, 80));
      return { ok: false, error: "页面无法执行脚本：" + pingErr };
    }
    // 点赞接口监听：页面每次 loadPage 都会清空，所以每轮都在跑养号脚本前挂一次
    control.check();
    await wait(evaluate(view, `(() => {
      if (window.__warmupReleasePause) window.__warmupReleasePause();
      window.__warmupCommandId = ${commandTag};
      window.__warmupStop = false;
      window.__warmupSwitchRequest = null;
      window.__warmupActionRequest = null;
      window.__warmupJudgeRequest = null;
      window.__warmupFirstVideoAt = 0;
      window.__warmupProgress = {phase:'opening', startedAt:Date.now()};
      return true;
    })()`, 3000));
    const js = WARMUP_JS
      .replace("__SCROLLS__", String(scrolls))
      .replace("__DWELL__", String(dwell))
      .replace("__LIKE_MAX__", String(likeMax))
      .replace("__LIKE_PROB__", String(likeProb))
      .replace("__COLLECT_PROB__", String(collectProb))
      .replace("__SHARE_PROB__", String(shareProb))
      .replace("__TITLE_KEYWORDS__", () => JSON.stringify(keywords))
      .replace("__HAS_PERSONA__", String(persona))
      .replace("__DEADLINE__", String(deadlineMs));
    let page;
    const timeUntilDeadline = deadlineMs ? Math.max(1000, deadlineMs - Date.now() + 1000) : Infinity;
    // 不限流一轮的真实耗时 = scrolls × (停留 + 切屏余量) + 首屏加载余量；以前写死 230s，
    // 「停留 40-60 秒 × 6 屏」一轮要 4~5 分钟，脚本本身正常也会被提前掐掉。
    // 估算比后端 runners._warmup_round_timeout 少 20s，保证壳的报错能先回传。
    const evaluationMs = filtered ? Math.min(8 * 60 * 60 * 1000 + 1000, timeUntilDeadline) :
      Math.min(scrolls * (dwell + 9000) + 90000, timeUntilDeadline);
    watching = true;
    try {
      page = await wait(evaluate(view, js, evaluationMs));
    } finally {
      watching = false;
    }
    control.check();
    if (page.stopped) return {ok:false,stopped:true,error:"已手动停止"};
    if (page.loginWall) return { ok: false, error: "抖音账号未登录（检测到登录墙）", loginWall: true };
    if (page.error) {
      trace("养号脚本报错:", page.error, page.stack || "");
      if (!page.actions?.length) return { ok: false, error: "页面脚本报错：" + page.error, url: page.url };
    }
    const acts = page.actions || [];
    const liked = acts.filter(action => action.like === "liked").length;
    return {ok:true, actions:acts, liked, filteredOut:page.filteredOut || 0,
      judgeUnavailable:page.judgeUnavailable || 0, likePath:liked ? "feed" : null,
      ...(page.error ? {browseError:page.error} : {}), probe:page.probe || null, url:page.url};
    } catch (error) {
      if (error?.code === "COMMAND_STOPPED") return {ok:false,stopped:true,error:error.message};
      throw error;
    } finally { control.close(); }
  }, cmd.accountId);
}

/**
 * 跑一条直播间的写动作（点赞 / 关注主播 / 抽奖 / 关注观众 / 私信观众）。
 *
 * 用直播采集那个「屏幕外可见窗口」：隐藏窗口里抖音不渲染聊天区，
 * 也就点不到弹幕昵称、点不动点赞。动作前后的状态由 live-room.js 自己复核。
 */
async function runLiveRoomAction(cmd) {
  const liveRoom = require("./live-room");
  const view = getLiveWindow(cmd.accountId);
  liveViews.add(view);
  try {
    await loadPage(view, cmd.videoUrl, 9000);
    await new Promise((r) => setTimeout(r, 2200));
    const scale = await viewScale(view);
    const io = {
      evaluate: (code) => evaluate(view, code, 15000),
      click: async (x, y) => {
        if (!liveViews.has(view) || view.isDestroyed()) throw new Error("直播动作已停止");
        const point = { x: Math.round(x * scale.x), y: Math.round(y * scale.y),
          button: "left", clickCount: 1 };
        for (const type of ["mouseMove", "mouseDown", "mouseUp"])
          view.webContents.sendInputEvent({ type, ...point });
      },
      dblclick: async (x, y) => {
        if (!liveViews.has(view) || view.isDestroyed()) throw new Error("直播动作已停止");
        const point = { x: Math.round(x * scale.x), y: Math.round(y * scale.y),
          button: "left", clickCount: 2 };
        for (const type of ["mouseMove", "mouseDown", "mouseUp"])
          view.webContents.sendInputEvent({ type, ...point });
      },
      hover: async (x, y) => {
        if (!liveViews.has(view) || view.isDestroyed()) throw new Error("直播动作已停止");
        view.webContents.sendInputEvent({ type: "mouseMove",
          x: Math.round(x * scale.x), y: Math.round(y * scale.y) });
      },
      key: async (keyCode) => {
        for (const type of ["keyDown", "keyUp"])
          view.webContents.sendInputEvent({ type, keyCode });
      },
      type: (text) => view.webContents.insertText(String(text || "")),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      stopped: () => !liveViews.has(view) || view.isDestroyed(),
    };
    const result = await liveRoom.execute(cmd, io);
    trace("直播动作:", cmd.type, cmd.commentAuthor || cmd.videoUrl, "→", result.code || result.status);
    return require("./leadgen-extensions").describeResult(result);
  } catch (e) {
    return { ok: false, status: "uncertain", code: "live_action_exception",
      error: String((e && e.message) || e).slice(0, 120) };
  } finally {
    liveViews.delete(view);
  }
}

/* ------------------------------------------------------------------- 轮询 */
/** 上报结果；失败重试一次，最终仍失败时把原因写进日志（这是唯一会丢结果的点） */
async function report(id, payload, attempt = 0) {
  trace("回传结果:", id, payload.ok ? "ok" : (payload.error || ""), "attempt=" + attempt);
  const res = await request("POST", "/desktop/result", { id, ...payload });
  // 后端回 {"success":true}；空对象 = 请求失败/超时
  if (res && Object.keys(res).length === 0 && attempt < 1) {
    await new Promise((r) => setTimeout(r, 600));
    return report(id, payload, attempt + 1);
  }
  if (!res || Object.keys(res).length === 0) {
    trace("结果上报最终失败（后端未响应）:", id);
  }
  return res;
}

/**
 * 跑一条指令。
 *
 * 这里最重要的纪律：**任何分支都必须回传一条结果**。
 * 以前 run() 抛错会经 Promise.race 直接 reject，被 catch 吞成一行 warn，
 * 后端于是永远等不到回执（表现为「指令取走了、结果不回来、240s 超时」）。
 * 现在把异常在这一层就转成 {ok:false,error}，保证下游一定能 POST 出去。
 */
async function runCommand(cmd) {
  const started = Date.now();
  // 系统设置类壳侧任务（清缓存 / 清闲置分区）：不属于任何账号，也不碰采集窗口，
  // 所以放在 workerRunIds 记账之前处理，避免把任务级 runId 记到默认账号上。
  if (cmd.type === "shell-task") {
    return await require("./system-settings").handleShellCommand(cmd);
  }
  workerRunIds.set(accountKey(cmd.accountId), String(cmd.runId || ""));
  // 自动回复任务开始时主动把执行画面弹到实况大屏（2026-12-19）。
  // 只读轻量命令：不碰页面、不写作用域、不安全门禁，只让页面侧 focusLiveTask
  // 把该账号执行视图挂到大屏并把主窗切到「实况大屏」导航项。
  if (cmd.type === "focus-automation") {
    const done = typeof liveDashboardHooks?.focus === "function"
      ? liveDashboardHooks.focus(cmd) : false;
    return { ok: !!done, code: done ? "dashboard_focus_requested" : "dashboard_hook_unavailable" };
  }
  try {
    // 直播间动作走自己的执行器：目标是 live.douyin.com/<roomId>，没有 videoId，
    // 与「视频页动作」那套（live-platform）不是同一条路径。
    const liveRoom = require("./live-room");
    if (liveRoom.isLiveAction(cmd)) return await runLiveRoomAction(cmd);
    const live = require("./live-platform");
    if (live.scopeFor(cmd)) {
      const view = getWorker(cmd.accountId);
      liveViews.add(view);
      try {
        const result = await live.executeLive(cmd, {
          currentUrl: () => view.webContents.getURL(),
          evaluate: code => evaluate(view, code, 8000),
          readComments: () => evaluate(view, commentExtractScript(cmd), 90000),
          navigate: url => loadPage(view, url, 1800),
          reload: () => loadPage(view, cmd.videoUrl, 1800, true),
          sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
          stopped: () => !liveViews.has(view),
          ensureLivePreview: () => liveDashboardHooks?.ready(cmd, () => !liveViews.has(view)) ?? false,
          // 自动回复/监控（monitor）没有审核台面板，等的不是首帧而是一帧可见渲染，
          // 否则每个动作都会在最后一步被判 live_preview_not_*。
          ensureActionable: () => visibleForAction(view),
          locateCommentLikeTarget: targetId => locateCommentLikeTarget(view, targetId,
            () => liveViews.has(view) && !!live.scopeFor(cmd)),
          phase: phase => liveDashboardHooks?.phase(cmd, phase),
          click: async (x,y) => {
            if(!liveViews.has(view)||!live.scopeFor(cmd))throw new Error("Live command stopped or authorization expired");
            const sc=await viewScale(view);
            if(!liveViews.has(view)||!live.scopeFor(cmd))throw new Error("Live command stopped or authorization expired");
            const point={x:Math.round(x*sc.x),y:Math.round(y*sc.y),button:"left",clickCount:1};
            // 与 clickPoint 同一节奏：先 hover 一帧再按下/抬起。三条事件同一 tick 连发时，
            // 抖音按钮（尤其评论发送图标）偶发收不到 click —— 输入框失焦收起、请求一条没发。
            view.webContents.sendInputEvent({type:"mouseMove",...point});
            await new Promise((r)=>setTimeout(r,90));
            if(!liveViews.has(view)||!live.scopeFor(cmd))throw new Error("Live command stopped or authorization expired");
            view.webContents.sendInputEvent({type:"mouseDown",...point});
            await new Promise((r)=>setTimeout(r,70));
            view.webContents.sendInputEvent({type:"mouseUp",...point});
          },
          type: text => view.webContents.insertText(text),
          key:async(keyCode,modifiers=[])=>{
            if(!liveViews.has(view)||!live.scopeFor(cmd))throw Error('Live command stopped');
            for(const type of ['keyDown','keyUp'])view.webContents.sendInputEvent({type,keyCode,modifiers});
          },
          captureQr:async rect=>require('./profile-qr').captureQr(view.webContents,rect,await viewScale(view),
            ()=>liveViews.has(view)&&!!live.scopeFor(cmd)),
          uploadImage: (command,selector) => require('./live-media').uploadImage(view.webContents,command,selector,
            ()=>liveViews.has(view)&&!!live.scopeFor(cmd)),
          clipboard: desktopClipboard(),
        });
        return require('./leadgen-extensions').describeResult(result);
      } finally { liveViews.delete(view); }
    }
    const gated = rejectLiveAction(cmd);
    if (gated) return gated;
    if (cmd.type === "send-dm-chat") {
      // 自动回复的私信发送：目标不是某个视频里的人，而是私信列表里的某个会话，
      // 所以不走 live-platform / live-room 那两条路由（它们都要求视频或直播间地址）。
      // 2026-12-19：改用 getWorker 共用 surface（大屏挂的就是它），不再用屏幕外
      // 独立窗口 —— 这样私信会话在实况大屏里可见。surface 默认 park 在隐藏宿主，
      // 所以用 visibleForAction 先安静显示并等一帧，可信点击才进得去页面。
      const view = getWorker(cmd.accountId);
      liveViews.add(view);
      try {
        await loadPage(view, DM_CHAT_URL, 9000);
        const actionable = await visibleForAction(view);
        if (!actionable) return { ok: false, status: "skipped", code: "dm_view_not_visible" };
        const io = {
          evaluate: (code, ms) => evaluate(view, code, ms || 20000),
          click: async (x, y) => {
            const sc = await viewScale(view);
            const point = { x: Math.round(x * sc.x), y: Math.round(y * sc.y), button: "left", clickCount: 1 };
            for (const type of ["mouseMove", "mouseDown", "mouseUp"]) {
              view.webContents.sendInputEvent({ type, ...point });
            }
          },
          type: (text) => view.webContents.insertText(text),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          stopped: () => !liveViews.has(view) || view.isDestroyed(),
        };
        return await require("./autoreply-dm").send(cmd, io);
      } finally {
        liveViews.delete(view);
        if (typeof view.hideQuiet === "function") { try { view.hideQuiet(); } catch (_) {} }
      }
    }
    if (cmd.type === "sample-dom") return await sampleDom(cmd);
    if (cmd.type === "check-login") return await checkLogin(cmd);
    if (cmd.type === "read-account-stats") return await readAccountStats(cmd);
    if (cmd.type === "collect-comments") return await collectComments(cmd);
    if (cmd.type === "search-videos") return await searchVideos(cmd);
    if (cmd.type === "suggest-keywords") return await suggestKeywords(cmd);
    if (cmd.type === "read-source-videos") return await readSourceVideos(cmd);
    if (cmd.type === "search-users") return await searchUsers(cmd);
    if (cmd.type === "read-following") return await readFollowing(cmd);
    if (cmd.type === "read-comments") return await readComments(cmd);
    if (cmd.type === "open-video") return await openVideo(cmd);
    if (cmd.type === "next-video") return await nextVideo(cmd);
    if (cmd.type === "recommend-scan") return await recommendScan(cmd);
    if (cmd.type === "inspect-video" || cmd.type === "watch-video") return await inspectLeadgenVideo(cmd);
    if (["inspect-profile","inspect-share-targets","inspect-comment-extras"].includes(cmd.type)) return await inspectLeadgenSocial(cmd);
    if (cmd.type === "read-author-works") return await readAuthorWorks(cmd);
    if (cmd.type === "read-author-profile") return await readAuthorProfile(cmd);
    if (cmd.type === "read-interaction-notices") return await readInteractionNotices(cmd);
    if (cmd.type === "read-live-events") return await readLiveEvents(cmd);
    if (cmd.type === "read-group-members") return await readGroupMembers(cmd);
    if (cmd.type === "read-group-list") return await readGroupList(cmd);
    // 手动兜底：验证拦截已经会自动弹窗，这里留给「用户自己想把窗口叫出来」的场景
    // （托盘菜单同一个入口），也用于验收脚本核对弹窗确实生效。
    if (cmd.type === "show-worker") return showWorker(cmd.accountId);
    if (cmd.type === "read-dm-conversations") return await readDmConversations(cmd);
    if (cmd.type === "read-dm-threads") return await readDmThreads(cmd);
    if (cmd.type === "inspect-live-ui") return await inspectLiveUi(cmd);
    if (cmd.type === "warmup-watch") return await warmupWatch(cmd);
    if (cmd.type === "publish-submit" || cmd.type === "open-work-publish-view") {
      // 作品发布：真的把本地素材传给创作者中心，或在可视频道里打开同一页面。
      // 用账号自己的常驻窗口，登录态与「账号池里那个账号」必须是同一个分区。
      return await withView(3000, async (view) => {
        const io = {
          view,
          evaluate: (code, ms) => evaluate(view, code, ms || 15000),
          loadPage: (url, wait) => loadPage(view, url, wait || 6000),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          stopped: () => !liveViews.has(view),
        };
        const publisher = require("./work-publish");
        if (cmd.type === "open-work-publish-view") {
          await io.loadPage("https://creator.douyin.com/creator-micro/content/manage", 6000);
          const probe = await io.evaluate(publisher.PROBE_JS, 8000).catch(() => null);
          if (probe && probe.loginWall) {
            return { ok: false, code: "login_required",
              error: "该账号未登录创作者中心，发布画面无法创建" };
          }
          return { ok: true, url: (probe && probe.url) || "", note: "已打开发布画面" };
        }
        return await publisher.submit(cmd, io);
      }, cmd.accountId);
    }
    if (cmd.type === "stop") {
      // 停任务时把直播采集窗口也收掉：它是「可见」窗口，放着会一直占着一个渲染进程
      closeLiveWindows();
      return { ok: true, note: "已停止" };
    }
    return { ok: false, error: "未知指令类型: " + cmd.type };
  } catch (e) {
    const message = String((e && e.message) || e);
    trace("指令执行出错:", cmd.type, message);
    return {
      ok: false,
      error: message,
      elapsedMs: Date.now() - started,
      // 让后端/验收脚本能分辨「页面没执行」和「执行了但没数据」
      stage: /超时/.test(message) ? "evaluate-timeout" : "exception",
    };
  }
}

async function tick() {
  if (polling) return;
  polling = true;
  try {
    while (inflightAccounts.size < MAX_PARALLEL) {
      const res = await request("GET", "/desktop/command?agent=" + encodeURIComponent(AGENT_ID));
      const cmd = res && res.command;
      if (!cmd || !cmd.id) {
        // 空响应有两种：队列真空，或者请求本身失败（看 trace 里的 HTTP 失败行）
        if (!res || !("command" in res)) trace("取指令响应异常（无 command 字段）");
        return;
      }
      trace("收到指令:", cmd.type, cmd.keyword || cmd.videoUrls || cmd.id);

      // 两类指令要求「全场只剩它在跑」：
      // - shell-task：清缓存等系统任务，不属于任何账号；
      // - copy-video-link：剪贴板是整机共享的，read/write/restore 必须独占，
      //   两个账号并发读写会把对方的链接串掉。
      if ((cmd.type === "shell-task" || cmd.type === "copy-video-link") && inflightAccounts.size > 0) {
        await request("POST", "/desktop/command-requeue", { id: cmd.id }).catch(() => {});
        return; // 等在跑的结束，下个 tick 再取
      }
      const key = accountKey(cmd.accountId);
      if (inflightAccounts.has(key)) {
        // 同账号串行：后端已按账号过滤，这里是最后一道防线
        await request("POST", "/desktop/command-requeue", { id: cmd.id }).catch(() => {});
        return;
      }
      inflightAccounts.add(key);
      runOne(cmd); // 不等待：槽位空着就继续取下一条（不同账号并行）
    }
  } catch (e) {
    trace("轮询异常:", (e && e.message) || e);
  } finally {
    polling = false;
  }
}

/** 跑一条已占槽的指令并在收尾时释放账号槽位（无论成败）。 */
async function runOne(cmd) {
  const key = accountKey(cmd.accountId);
  try {
    let result, hardTimer;
    let hardTimeoutMs=cmd.type==='watch-video' && Number.isFinite(Number(cmd.seconds))
      ? Math.max(6*60*1000,(Math.max(0,Math.min(3600,Number(cmd.seconds)))+120)*1000) : 6*60*1000;
    if (cmd.type === "inspect-video" || cmd.type === "watch-video") hardTimeoutMs = 8 * 60 * 60 * 1000;
    if (cmd.type === "search-videos") hardTimeoutMs = 8 * 60 * 60 * 1000;
    // 一次读多条视频的评论（线索采集按 perVideoLimit 批量下发）比旧场景慢，
    // 但必须略小于后端 browser.TIMEOUTS 的 600s，让壳先给出可读的失败原因。
    if (cmd.type === "read-comments") hardTimeoutMs = Math.max(hardTimeoutMs, 9 * 60 * 1000);
    if (cmd.type === "warmup-watch" && (cmd.titleKeywords?.length || cmd.persona?.aiRole || cmd.persona?.aiPrompt || cmd.persona?.aiGoal)) {
      const remainingMs = Math.min(8 * 60 * 60 * 1000, Number(cmd.deadlineMs) - Date.now());
      if (remainingMs > 0) hardTimeoutMs = Math.max(hardTimeoutMs, remainingMs + 20000);
    }
    try {
      result = await Promise.race([
        runCommand(cmd),
        new Promise((resolve) => {hardTimer=setTimeout(
          () => resolve({
            ok: false,
            stage: "hard-timeout",
            error: "单条指令执行超时，已放弃（避免轮询被占死）",
          }),
          hardTimeoutMs);}),
      ]);
    } catch (e) {
      // runCommand 自己已兜住异常，走到这里只能是 race 机制本身出问题
      result = { ok: false, error: String((e && e.message) || e), stage: "race" };
    } finally {clearTimeout(hardTimer);}

    // 统一兜底：任何分支只要判定「需要人工验证」，就把采集窗口弹到前台。
    // 视频页 / 用户主页 / 直播那些执行器各自返回 needVerify，不经过 verifyBlocked，
    // 只靠各自弹窗会漏；这里按账号再兜一次，重复弹同一个窗口无副作用。
    if (result && result.needVerify) popForVerify(cmd.accountId, result.error || "");

    await report(cmd.id, result);
    trace("指令完成:", cmd.id, result.ok ? "ok" : result.error);
  } catch (e) {
    trace("指令执行异常:", cmd.id, (e && e.message) || e);
  } finally {
    inflightAccounts.delete(key);
  }
}

function start() {
  if (timer) return;
  getDirectSession(); // 预热：让 setProxy({mode:"direct"}) 在第一次轮询前生效
  timer = setInterval(tick, POLL_MS);
  trace("真机采集执行器已启动（轮询 " + POLL_MS + "ms，实例 " + AGENT_ID + "）");
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  liveViews.clear(); // 中断所有账号正在跑的循环
  releaseWorker();   // 常驻采集窗口在这里统一释放
}

/**
 * 把常驻采集窗口显示出来（托盘菜单用）。
 * 只用于「抖音要求人工验证」这类必须用户亲手处理的场合；平时采集全程后台。
 * 复用同一个窗口，登录态与指纹不变，处理完直接关掉（只是隐藏）即可继续采。
 */
function showWorker(accountId) {
  // 不指定账号时显示最近用过的那个：多账号下用户点「显示采集窗口」
  // 想看的多半是刚刚被拦下的那一个。
  const key = accountKey(accountId || lastWorkerKey);
  const w = getWorker(key);
  try {
    w.setSkipTaskbar(false);
    w.show();
    w.focus();
    trace(`采集窗口已临时显示（账号 ${key}，供人工处理）`);
    return { ok: true, account: key, visible: w.isVisible ? w.isVisible() : null };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * 只读状态：某个账号的采集窗口此刻在哪一页、是否正在跑任务。
 *
 * 只给桌面壳的实况大屏用（同进程直调），不联网、不写库、不改变采集行为。
 * 页面常驻但可能处于指令间隔；busy 只说明当前指令占用，不代表任务结束。
 */
let liveDashboardHooks = null;
const workerRunIds = new Map();
function setLiveDashboardHooks(hooks) { liveDashboardHooks = hooks; }

function liveState(accountId) {
  const key = accountKey(accountId);
  const w = workers.get(key);
  if (!w || w.isDestroyed()) return null;
  let url = "";
  try { url = w.webContents.getURL() || ""; } catch (e) { url = ""; }
  return {
    account: key,
    url: /^https?:\/\//i.test(url) ? url : "",
    busy: liveViews.has(w),
    runId: workerRunIds.get(key) || "",
  };
}

function currentUrl(accountId) {
  const st = liveState(accountId);
  return st ? st.url : "";
}

/**
 * 列出当前所有常驻执行页（只读，给桌面壳实况大屏认领用）。
 * 大屏/壳重启后 autoViews 是空的，前端的卡片只在「已有画面」的账号上铺开，
 * 光靠前端自己永远补不出第一张视图；壳拿这份清单就能把正在跑的账号页挂上大屏。
 */
function listWorkers() {
  const out = [];
  for (const [key, w] of workers) {
    if (!w || w.isDestroyed()) continue;
    let url = "";
    try { url = w.webContents.getURL() || ""; } catch (e) { url = ""; }
    out.push({
      accountId: key,
      url: /^https?:\/\//i.test(url) ? url : "",
      busy: liveViews.has(w),
      runId: workerRunIds.get(key) || "",
    });
  }
  return out;
}

async function captureWorkerFrame(accountId) {
  const key = accountKey(accountId), runId = workerRunIds.get(key) || "";
  const worker = workers.get(key);
  if (!worker || worker.isDestroyed()) return null;
  // Capturing an uncommitted/blank window can stall its first navigation on
  // Windows. Let the real page finish loading before requesting pixels.
  if (!/^https:\/\//.test(worker.webContents.getURL()) || worker.webContents.isLoadingMainFrame()) return null;
  const image = await worker.webContents.capturePage();
  // A new run may acquire the same account while the native capture is pending.
  if (workers.get(key) !== worker || (workerRunIds.get(key) || "") !== runId) return null;
  if (image.isEmpty()) throw new Error("执行窗口暂未产生画面");
  return { image: "data:image/jpeg;base64," + image.resize({width:1120}).toJPEG(65).toString("base64"),
           capturedAt: Date.now(), busy: liveViews.has(worker), runId };
}

module.exports = { start, stop, onNotice, showWorker, liveState, currentUrl, listWorkers, captureWorkerFrame, setLiveDashboardHooks, getWorkerSurface:getWorker };

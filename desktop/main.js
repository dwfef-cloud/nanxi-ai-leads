/**
 * desktop-shell/main.js —— 红豆铺AI获客 桌面壳
 *
 * 职责（对标原版阿里山的 Electron 形态）：
 *  1. 启动时确保本机桥接服务（127.0.0.1:8899）在跑，不在则用南溪 venv 自动拉起；
 *  2. BrowserWindow 加载界面（/ui/），数据通道由页面自身 fetch 完成；
 *  3. 创作聚合 / 消息聚合：按页面请求用 **BrowserView** 原生嵌抖音页
 *     （creator.douyin.com 创作中心 / www.douyin.com），边界实时跟随 .creator-host/.chat-host；
 *  4. 登录/实况大屏与 douyin_agent 共用账号原生执行页，收起时移回后台宿主；
 *     视图状态通过 view-status 推回页面，驱动「加载中 → ready」。
 *
 * 页面操作沿用各业务执行器既有的账号、准确目标与次数授权；
 * 嵌入/收起页面本身不触发任务，不扩大真实写操作范围，不代登录或验证码。
 *  - 抖音页内新开的第三方页面转到系统浏览器打开。
 */
const {
  app, BrowserWindow, BrowserView, ipcMain, shell, dialog, session,
  Tray, Menu, nativeImage, Notification,
} = require("electron");
const path = require("path");
const { trace } = require("./diag-log");
const http = require("http");
const net = require("net");
const fs = require("fs");
const { spawn, execFileSync } = require("child_process");
const { classifyWindowUrl, blockNonWebNavigation, installProtocolGuard } = require("./external-url");
const { applyViewBounds, cssToViewBounds, setAutomationLayout } = require("./live-preview");
const { observeEmbeddedPage, initializeLoginPage } = require("./worker-surface");
// 作品发布「作品素材」：读取AI平台「我的作品」并把勾选的成片下载到本机作品库。
const ggaiWorks = require("./ggai-works");
// 系统设置（缩放 / 静音 / 系统代理 / 硬件加速 / 实况自动收起 / 链接打开方式）。
// 硬件加速必须在 app ready 之前决定，所以这里立刻按设置文件应用一次。
const systemSettings = require("./system-settings");
systemSettings.applyBoot(app);
// 开发环境从短生命周期终端启动时，父进程可能先关闭 stdout/stderr。
// EPIPE 若无监听会成为主进程异常并阻塞 Electron 的计时器与指令轮询。
for (const stream of [process.stdout, process.stderr]) {
  if (stream) stream.on("error", (error) => {
    if (error.code !== "EPIPE") throw error;
  });
}
// 账号 → session partition。与采集执行器共用同一份规则：
// 登录视图和采集窗口必须落在同一个分区，否则「界面里登录的号」和
// 「采集用的号」会变成两个不同的浏览器身份。
const { partitionOf, resolvePartition, setDefaultLoginHint } = require("./session-partition");

/**
 * 本机桥接必须绕过代理 —— 一行开关，但少了它采集就整条废掉。
 *
 * 壳如果继承了环境里的 HTTP_PROXY（很多开发机、企业网络、CI 沙箱都会设），
 * Chromium 会把 http://127.0.0.1:8899 也交给代理转发：页面加载直接
 * ERR_CONNECTION_RESET，net 请求全部超时，表现成「界面空白 / 采集点了没反应」。
 * `<-loopback>` 是 Chromium 的保留规则，含义是「把本机回环排除在代理之外」，
 * 不影响用户访问外网要不要走代理。
 */
app.commandLine.appendSwitch("proxy-bypass-list", "<-loopback>");

/**
 * 实况大屏 · 线索采集共用账号原生页 —— 本机 CDP 调试端口。
 *
 * 线索采集（MediaCrawler）不再自己另开浏览器窗口/截图：它通过这个端口连上壳，
 * 认领实况大屏里该账号的原生执行页（WebContentsView）并直接驱动它，大屏卡片
 * 展示的就是采集器正在操作的同一个页面。只监听 127.0.0.1；多账号并行时每个
 * 账号一页，靠页面上的 __NANXI_ACCOUNT_ID__ 标记各自认领。端口可用环境变量覆盖。
 */
app.commandLine.appendSwitch("remote-debugging-port", String(process.env.NANXI_SHELL_CDP_PORT || "9333"));
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");

// Windows 的系统通知必须带 AppUserModelId，否则 Notification.isSupported() 为真
// 但弹不出来（静默失败）。必须在 app ready 之前设置。
if (process.platform === "win32") app.setAppUserModelId("com.nanxi.lead-desktop");

/**
 * 单实例锁 —— 必须的，不是洁癖。
 *
 * 采集指令是「取走即出队」的：GET /desktop/command 拿到哪条，队列里就没哪条了。
 * 同时开两个壳时，后端的指令可能被**另一个实例**取走；那边页面卡住不回传，
 * 这边就一直等回执 —— 表现是「点了开始没反应，等了四分钟才超时」。
 * 排期任务同理，两个实例会各跑一遍，线索账本重复写。
 * 所以第二个实例直接退出，把第一个窗口唤到前台。
 */
if (!app.requestSingleInstanceLock()) {
  console.warn("[desktop-shell] 已有实例在运行，本实例退出（同一时刻只允许一个壳驱动采集）");
  trace("启动即退出：单实例锁被已有壳占用", "pid=" + process.pid);
  app.exit(0);
}
// 2026-12-21：启动/退出原因必须落盘。之前用户看到「启动就立马退出」，主进程 console 在快捷方式下全丢，
// agent.log 里一个字都没有，分不清是崩溃、单实例退出还是被别处调了 quit。
trace("壳进程启动", "pid=" + process.pid, "argv=" + JSON.stringify(process.argv.slice(1)));

// 后端与桌面壳同包分发（nanxi-ai-leads/backend）。按壳自身位置解析，整个目录
// 拷到任何路径都能跑；只有需要指向别处的后端实例时才用 BRIDGE_BACKEND_DIR 覆盖。
const BACKEND_DIR = process.env.BRIDGE_BACKEND_DIR || path.resolve(__dirname, "..", "backend");
const BRIDGE_BASE = "http://127.0.0.1:8899";
const BRIDGE_BIND_HOST = process.env.LEADS_BRIDGE_HOST || "127.0.0.1";
const UI_URL = BRIDGE_BASE + "/ui/";
// 作品发布「我的作品」读登录态时，需要在隐藏窗口里加载本机宿主页（同站点分区），地址在这里补上
ggaiWorks.configure({ uiBase: UI_URL });
const APP_DATA_DIR = process.env.DATA_DIR || (app.isPackaged
  ? path.join(app.getPath("userData"), "data")
  : path.resolve(BACKEND_DIR, "..", "data"));
try { fs.mkdirSync(APP_DATA_DIR, { recursive: true }); } catch (_) {}
process.env.DATA_DIR = APP_DATA_DIR;
/* 版本号单一来源：主进程把 package.json 的 version 落到运行库，后端 _version 读取后回给前端。
   这样「关于」弹窗显示的版本永远和安装包一致，升级只需改 package.json。 */
try {
  fs.writeFileSync(path.join(APP_DATA_DIR, "runtime-version.json"),
    JSON.stringify({ version: app.getVersion(), updatedAt: Date.now() }), "utf-8");
} catch (_) {}
process.env.LEADS_PROFILE_QR_ROOT=path.join(app.isPackaged?APP_DATA_DIR:path.resolve(__dirname,'..'),'用户主页二维码');
const PYTHON = (() => {
  // 安装包使用可搬迁的 Python 运行时；开发模式继续使用项目虚拟环境。
  if (app.isPackaged) {
    const bundledPy = path.join(process.resourcesPath, "python-runtime", "python.exe");
    if (fs.existsSync(bundledPy)) return bundledPy;
  }
  const venvPy = path.join(BACKEND_DIR, ".venv", "Scripts", "python.exe");
  if (fs.existsSync(venvPy)) return venvPy;
  return process.platform === "win32" ? "python" : "python3";
})();

// Separate from developer acceptance scopes; only native confirmation fills
// this session's exact-comment scope. The backend and worker inherit the path.
const commentLikeDataDir = APP_DATA_DIR;
const commentLikeScopePath = path.join(commentLikeDataDir, 'acceptance',
  `desktop-comment-like-${process.pid}-${require('crypto').randomBytes(8).toString('hex')}.json`);
process.env.LEADS_COMMENT_LIKE_SCOPE = commentLikeScopePath;
const commentLikeDb = process.env.LEADS_DB_PATH || path.join(commentLikeDataDir, 'lead_system.db');
const leadgenScopePath = path.join(commentLikeDataDir, 'acceptance',
  `desktop-leadgen-${process.pid}-${require('crypto').randomBytes(8).toString('hex')}.json`);
process.env.LEADS_LEADGEN_SCOPE = leadgenScopePath;
process.env.LEADS_LEADGEN_SCOPE_DIR = leadgenScopePath + '.accounts';
const {createCommentLikeLauncher} = require('./comment-like-launcher');
function commentLikeHelper(args) {
  return new Promise((resolve, reject) => require('child_process').execFile(PYTHON,
    [path.join(BACKEND_DIR, 'tools', 'prepare_comment_like_scope.py'), '--db', commentLikeDb, '--check-history', ...args],
    {cwd:BACKEND_DIR,windowsHide:true,encoding:'utf8',timeout:15000}, (error, stdout) => {
      let value; try { value = JSON.parse(stdout); } catch (_) {}
      if (!error && value?.success) resolve(value);
      else reject(Error(value?.error && !/^[A-Za-z]/.test(value.error) ? value.error :
        '请先读取视频评论并明确选择一条真实主评，以及一个已登录的执行账号'));
    }));
}
function commentLikeIpc(channel, payload, timeout = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (reason, error, publicMessage = reason, metadata = {}) => {
      if (settled) return;
      settled = true;
      try {
        const logPath = path.join(APP_DATA_DIR, "logs", "desktop-ipc.log");
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.appendFileSync(logPath, JSON.stringify({
          time: new Date().toISOString(), channel, reason,
          ...(metadata.httpStatus ? { httpStatus: metadata.httpStatus } : {}),
          ...(error && error.code ? { errorCode: error.code } : {}),
        }) + "\n", "utf8");
      } catch (_) { /* 诊断日志不可写时不影响 IPC 返回 */ }
      reject(Error(publicMessage));
    };
    const req = http.request(BRIDGE_BASE + '/ipc/' + channel,
      {method:'POST',headers:{'Content-Type':'application/json'}}, res => {
        let body='';res.on('data',data=>body+=data);res.on('end',()=>{
          if (settled) return;
          let packet;
          try { packet=JSON.parse(body); }
          catch (error) {
            fail("invalid_json", error, `本地服务响应无法解析（HTTP ${res.statusCode || 0}）`,
              { httpStatus: res.statusCode });
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            fail("http_status", null, `本地服务请求失败（HTTP ${res.statusCode}）`,
              { httpStatus: res.statusCode });
            return;
          }
          if (!packet || packet.success !== true) {
            fail("backend_error", null, packet?.error || '本地服务处理请求失败',
              { httpStatus: res.statusCode });
            return;
          }
          settled = true;
          resolve(packet.data);
        });
      });
    req.on('error',error=>fail("connection_error", error, '本地服务连接失败'));
    req.setTimeout(timeout,()=>{
      fail("timeout", null, '启动响应超时，请检查任务状态，不要重复提交');
      req.destroy();
    });
    req.end(JSON.stringify({args:[payload]}));
  });
}
const launchCommentLike = createCommentLikeLauncher({
  runtime:()=>commentLikeIpc('get-comment-like-runtime',{}),
  preview:taskId=>commentLikeHelper(['--task-id',taskId,'--preview']),
  prepare:async(taskId,binding)=>{
    const output=commentLikeScopePath+'.'+require('crypto').randomBytes(8).toString('hex')+'.approved';
    return (await commentLikeHelper(['--task-id',taskId,'--output',output,'--expected-binding',binding])).scopeFile;
  },
  activate:file=>{fs.copyFileSync(file,commentLikeScopePath+'.next');fs.renameSync(commentLikeScopePath+'.next',commentLikeScopePath);},
  start:async(taskId,selected)=>{
    const result=await commentLikeIpc('start-comment-like-live',{taskId,executionMode:'live'});
    if(result?.success)emitLiveDashboard('live-dashboard-focus',{
      taskId,runId:result.runId,accountId:selected.accountId});
    return result;
  },
});

const launchLeadgen = require('./leadgen-launcher').createLeadgenLauncher({
  cleanup:payload=>commentLikeIpc('cancel-leadgen-prepared',payload),
  runtime:()=>commentLikeIpc('get-runtime-status',{}),
  prepare:payload=>new Promise((resolve,reject)=>{
    const output=leadgenScopePath+'.'+require('crypto').randomBytes(8).toString('hex')+'.approved';
    require('child_process').execFile(PYTHON,[path.join(BACKEND_DIR,'tools','prepare_live_stream_scope.py'),
      '--db',commentLikeDb,'--payload-json',JSON.stringify(payload),'--output',output],
      {cwd:BACKEND_DIR,windowsHide:true,encoding:'utf8',timeout:15000},(error,stdout)=>{
        let value;try{value=JSON.parse(stdout);}catch(_){}
        if(!error&&value?.success)resolve(value);else reject(Error(value?.error||'任务配置校验失败'));
      });
  }),
  activate:async(file, taskPayload)=>{
    const selected=JSON.parse(fs.readFileSync(file,'utf8'));
    const result=await commentLikeIpc('activate-leadgen-scope',{scope:selected,taskPayload});
    if(!result?.success)throw Error(result?.error||'顺序任务授权失败，未启动');
  },
  start:async(payload,prepared)=>{
    const result=await commentLikeIpc('start-task',payload);
    if(!result?.success)await commentLikeIpc('cancel-leadgen-prepared',payload);
    if(result?.success)emitLiveDashboard('live-dashboard-focus',{
      taskId:payload.leadgenTaskId,runId:payload.taskId,accountId:payload.accountId});
    return result;
  }
});

function emitLiveDashboard(channel,payload){
  if(win&&!win.isDestroyed())win.webContents.send('view-status',{channel,payload});
}

require('./douyin_agent').setLiveDashboardHooks({
  // 自动回复任务开始时主动把执行画面弹到实况大屏（2026-12-19）。
  // 页面侧 installLiveDashboard() 已侦听 live-dashboard-focus → focusLiveTask →
  // activeKey=dashboard + 展开画面 + 定位账号卡片，复用养号/获客同一条成熟链路。
  focus:(cmd)=>{
    if(!cmd||!cmd.accountId)return false;
    emitLiveDashboard('live-dashboard-focus',{
      taskId:cmd.leadgenTaskId||cmd.taskId||'',runId:cmd.runId||'',accountId:cmd.accountId});
    return true;
  },
  phase:(cmd,phase)=>emitLiveDashboard('live-dashboard-phase',{
    runId:cmd.runId,taskId:cmd.leadgenTaskId,accountId:cmd.accountId,phase}),
  ready:async(cmd,stopped)=>{
    if(!cmd.runId)return false;
    const {waitForVisiblePreview}=require('./live-dashboard');
    return waitForVisiblePreview({now:Date.now,stopped,
      sleep:ms=>new Promise(resolve=>setTimeout(resolve,ms)),
      frame:async()=>{
        if(!win||win.isDestroyed()||!win.isVisible()||win.isMinimized())return null;
        const entry=resolveAutoView('entity_'+cmd.accountId).entry;
        if(!entry?.attached||!entry.surface)return null;
        const visible=await win.webContents.executeJavaScript(
          'document.visibilityState==="visible" && !!document.querySelector(".dashboard-view")').catch(()=>false);
        const agent=require('./douyin_agent');
        const observed=visible && await observeEmbeddedPage(entry,agent.liveState(cmd.accountId),win,()=>agent.liveState(cmd.accountId));
        return {visible:observed && entry.__displayedRunId===cmd.runId,capturedAt:entry.__displayedFrameAt||0};
      }});
  }
});

/* ---------------------------------------------------------------- 后端自举 */

// 端口是否有人监听（TCP 层，不看 HTTP 语义）。
// 为什么要两层：以前只看 HTTP /bridge-info 且超时 1.5s，后端在跑采集/写库时
// 稍一忙就判「掉线」→ 再 spawn 一个 uvicorn → 新进程抢走 8899，旧进程的
// accept 立刻失效（WinError 64），于是「掉线 → 拉起 → 再掉线」自我循环。
function portOpen(timeout = 800) {
  return new Promise((resolve) => {
    let done = false;
    const sock = net.connect({ host: "127.0.0.1", port: 8899 });
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) { /* 已经关了 */ }
      resolve(ok);
    };
    sock.setTimeout(timeout);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

async function bridgeUp() {
  if (await portOpen()) return true;   // 有人在监听就算活着，别去打扰它
  return new Promise((resolve) => {
    const req = http.get(BRIDGE_BASE + "/bridge-info", (res) => {
      resolve(res.statusCode === 200);
      res.resume();
    });
    req.on("error", () => resolve(false));
    req.setTimeout(4000, () => { req.destroy(); resolve(false); });
  });
}

// 正在拉起中的后端：看门狗每 10s 调一次，桥接启动期（uvicorn 起来要几秒）里
// bridgeUp() 会持续为 false。没有这把锁时，每次巡检都会再 spawn 一个 uvicorn，
// 几个进程同时抢 8899 → 互相把对方顶掉，表现是「后端反复掉线、日志里排期执行器
// 启动了好几次」。同一个进程内只允许有一次拉起在飞。
let backendSpawn = null;
// 自己拉起的后端进程（复用已有后端时为 null）。退出时只收自己拉起的那个，
// 不误杀用户手动 `python -m uvicorn` 起的实例。
let backendProc = null;

async function ensureBackend() {
  if (await bridgeUp()) return { started: false };
  if (backendSpawn) return backendSpawn;
  backendSpawn = (async () => {
    try {
      return await spawnBackend();
    } finally {
      backendSpawn = null;
    }
  })();
  return backendSpawn;
}

async function spawnBackend() {
  if (await bridgeUp()) return { started: false };
  try {
    // 后端的 stdout/stderr 必须落盘：以前是 stdio:"ignore"，后端启动失败时
    // 壳只显示「已自动拉起」然后整页数据空白，日志里一个字都没有。
    const logDir = path.join(APP_DATA_DIR, "logs");
    try { fs.mkdirSync(logDir, { recursive: true }); } catch (e) { /* 只读目录就放弃日志 */ }
    // 启动前给日志瘦身：uvicorn.out.log 记的是每次长轮询，十几小时就能涨到 200MB。
    // 曾经把 C 盘写到只剩 0.3GB，SQLite 写入报 OperationalError（database or disk is full），
    // 正在跑的探索任务直接「顺序浏览失败（OperationalError）」停掉。
    const rotateLog = (file, maxBytes) => {
      try {
        if (fs.statSync(file).size > maxBytes) {
          try { fs.unlinkSync(file + ".1"); } catch (e) { /* 没有旧备份 */ }
          fs.renameSync(file, file + ".1");
        }
      } catch (e) { /* 文件不存在就算了 */ }
    };
    rotateLog(path.join(logDir, "uvicorn.out.log"), 30 * 1024 * 1024);
    rotateLog(path.join(logDir, "uvicorn.err.log"), 5 * 1024 * 1024);
    const outFd = (() => {
      try { return fs.openSync(path.join(logDir, "uvicorn.out.log"), "a"); }
      catch (e) { return "ignore"; }
    })();
    const errFd = (() => {
      try { return fs.openSync(path.join(logDir, "uvicorn.err.log"), "a"); }
      catch (e) { return "ignore"; }
    })();
    backendProc = spawn(
      PYTHON,
      ["-m", "uvicorn", "bridge_server:app", "--host", BRIDGE_BIND_HOST, "--port", "8899"],
      {
        cwd: BACKEND_DIR,
        stdio: ["ignore", outFd, errFd],
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
          PYTHONIOENCODING: "utf-8",
          ...(app.isPackaged ? {
            // 不内置离线体验授权：客户机必须用发行方后台签发的 ALS- 密钥激活（远程校验）。
            // 发行方域名：客户机默认远程校验 ALS 授权、并把 /api/platform/* 反代到集中式平台服务；
            // 本机已显式设同名环境变量时优先（发行方本机想强制本地平台可设 PLATFORM_REMOTE_BASE=local）。
            ADMIN_SERVER_URL: process.env.ADMIN_SERVER_URL || "https://doudouai.top",
            PLATFORM_REMOTE_BASE: process.env.PLATFORM_REMOTE_BASE || "https://doudouai.top",
          } : {}),
        },
      });
    // 不 unref：壳退出时要能顺手收掉自己拉起的后端。
    // 以前是 `.unref()`，壳关了后端还活着 —— 排期照样到点触发，但没有执行器，
    // 于是每条都静默 skipped，看起来像「跑了一整晚什么都没干」。
    backendProc.on("exit", (code) => {
      console.info("[desktop-shell] 后端退出 code=" + code);
      backendProc = null;
    });
  } catch (e) {
    return { started: false, error: String(e) };
  }
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await bridgeUp()) return { started: true };
  }
  return { started: false, error: `后端 30s 内未就绪（日志：${path.join(APP_DATA_DIR, "logs", "uvicorn.err.log")}）` };
}

/* ------------------------------------------------------------ 视图（BrowserView） */

/**
 * 收掉自己拉起的后端。
 *
 * 为什么必须做：后端子进程以前是 unref 的孤儿。壳关掉后它继续跑排期线程，
 * 但没有采集执行器 → 每条排期都「到点了、没做事」。用户看到执行历史里全是
 * skipped，只会以为系统坏了。所以壳退出 = 后端一起退。
 * 复用外部已存在的后端时 backendProc 为 null，不动它（那是用户自己起的）。
 */
function stopBackend() {
  const proc = backendProc;
  backendProc = null;
  if (!proc || proc.exitCode !== null) return false;
  try {
    if (process.platform === "win32") {
      // python 启动后可能再派生解释器子进程，只 kill 父进程会留残，
      // /T 连整棵子进程树一起收。
      execFileSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"],
        { windowsHide: true, stdio: "ignore", timeout: 3000 });
    } else {
      proc.kill("SIGTERM");
    }
    return true;
  } catch (e) {
    try { proc.kill(); } catch (e2) { /* 已退出 */ }
    return false;
  }
}

const KIND_HOST = { creator: ".creator-host", chat: ".chat-host" };
const KIND_URL = {
  creator: "https://creator.douyin.com/creator-micro/home",
  // 抖音官方网页版消息页（isPopup=1 为无站点导航的嵌入形态，与消息聚合区域匹配）
  chat: "https://www.douyin.com/chat?isPopup=1",
};
const KIND_EVENT = { creator: "creator-view-status", chat: "chat-view-status" };

let win = null;
/** kind → Map(viewKey → { view, visible }) */
const views = { creator: new Map(), chat: new Map() };
const activeKey = { creator: null, chat: null };
let boundsTimer = null;
/** 后端看门狗定时器（app.whenReady 中启动） */
let watchdogTimer = null;

/** 账号登录等自动化视图：viewKey → { view, attached, bounds }（坐标由页面主动推送） */
const autoViews = new Map();
let dashboardPageActive = false;
/* 实况大屏离页兜底（2026-12-19 修正）：
   之前误把 update-automation-bounds 当成「大屏每 40ms 推一次的心跳」做 3s 超时收起，
   实际大屏只在坐标变化时才推该通道（静止时几秒不发一条）→ 用户正看着大屏也被判超时，
   8 个原生画面全部 detach、整屏变黑，片刻后下次坐标刷新又挂回来，反复黑屏（真机 02:42 录屏实锤）。
   改为直接问页面：主窗 DOM 里还有没有可见的「实况大屏」工作区卡片。仍在 → 不动；
   确实不在了（SPA 切走、且 set-dashboard-active(false) 那条通知丢失/迟到）→ 才收起。
   页面执行异常/超时（如主线程忙）返回 null，按「未知」处理不改状态，避免误伤。 */
const DASHBOARD_ALIVE_JS = "(() => { try {" +
  " const titles = Array.from(document.querySelectorAll('.workspace-card .card-title'));" +
  " const el = titles.find(e => String((e && e.textContent) || '').trim() === '实况大屏');" +
  " return !!(el && el.isConnected && el.getClientRects().length);" +
  " } catch (_) { return null; } })()";
const DASHBOARD_PROBE_INTERVAL_MS = 1200;
let dashboardProbeAt = 0;
let dashboardProbeBusy = false;

/* ------------------------------------ 实况视图 key 归一 + 自愈（大屏黑屏根因） */
/**
 * 页面有两套 viewKey，含义不同、拼法也不同：
 *
 *   - **账号级**：登录弹窗 / `init-automation-view` 用 `douyin_<账号id>`；
 *   - **任务级**：实况大屏按任务只推坐标，用 `entity_<账号id>` /
 *     `monitor_<账号id>` / `publish_<账号id>`。
 *
 * 以前只做精确匹配：大屏推 `entity_123` → `autoViews.get("entity_123")` 取不到
 * （表里只有 `douyin_123`）→ 直接 return「view not inited」→ 原生视图从没挂上去。
 * 页面里那块 `.window-content / .popup-body` 是写死的 `#000` 占位底色，
 * 于是用户看到的就是「实况大屏永远一片黑」（真机实锤，2026-11-14）。
 *
 * 同一个账号在同一个 session partition 里只该有一份抖音页，所以各前缀都归到
 * 账号 id 上：先精确命中，再按账号后缀找，最后按需补建。
 */
const AUTO_VIEW_KEY_RE = /^([a-z]+)_(.+)$/;
const AUTO_VIEW_PREFIXES = ["entity", "monitor", "publish", "douyin", "dy", "creator", "chat"];

function viewKeyAccount(key) {
  const m = AUTO_VIEW_KEY_RE.exec(String(key || ""));
  if (!m || !AUTO_VIEW_PREFIXES.includes(m[1])) return "";
  return m[2];
}

function resolveAutoView(key) {
  const k = String(key || "");
  for(const [savedKey,entry] of autoViews){
    if(entry.view.webContents.isDestroyed())autoViews.delete(savedKey);
  }
  const hit = autoViews.get(k);
  if (hit) return { key: k, entry: hit };
  const acc = viewKeyAccount(k);
  if (!acc) return { key: k, entry: null };
  for (const [avKey, entry] of autoViews) {
    if (viewKeyAccount(avKey) === acc) return { key: avKey, entry };
  }
  return { key: k, entry: null };
}

/** 建一个账号级抖音视图（登录弹窗与实况大屏共用同一条路径）。 */
function createAutoView(viewKey, accountId) {
  const surface = require('./douyin_agent').getWorkerSurface(accountId);
  const view = surface.view;
  const entry = { view, surface, attached: false, bounds: null, accountId: String(accountId || ""), manualAccountView: false };
  autoViews.set(viewKey, entry);
  // 给这页打上账号标记：线索采集（MediaCrawler）连本机调试端口后按标记认领自己账号的页，
  // 避免多账号并行时认错页。每次导航后 dom-ready 重新写（页面跳转后 window 上的标记会丢）。
  const wc = view.webContents;
  // 「已出画面」判据：这页真正加载完成过 https 页面（空页/about:blank/兜底页不算），
  // 实况大屏据此只为有真实画面的账号铺窗口卡片，恢复态/白板不再出现黑框。
  const markReady = () => {
    if (wc.isDestroyed()) return;
    try { entry.__ready = wc.getURL().startsWith("https://"); } catch (_) { entry.__ready = false; }
  };
  markReady();
  wc.on("did-finish-load", markReady);
  wc.on("did-navigate", markReady);
  wc.on("did-navigate-in-page", markReady);
  const tagAccount = () => {
    if (wc.isDestroyed()) return;
    try {
      wc.executeJavaScript("window.__NANXI_ACCOUNT_ID__=" + JSON.stringify(String(entry.accountId || "")) + ";", true)
        .catch(() => {});
    } catch (_) { /* 页面尚未就绪，dom-ready 会再来一次 */ }
  };
  wc.on("dom-ready", tagAccount);
  tagAccount();
  return entry;
}

function initializeAutoView(entry, requestedUrl, forceReload = false) {
  if (entry.__initPending) return entry.__initPending;
  const agent = require('./douyin_agent');
  const state = agent.liveState(entry.accountId);
  // 批量跟进/采集指令正占着这个账号的窗口（同一个 webContents）：这时大屏不要
  // 抢着加载登录页。两边同时 loadURL 会互相 abort：命令侧读到空白/兜底页
  // （真机 2026-12-23：read-author-profile 读不到昵称、整窗停在「页面加载失败」）。
  if (state && state.busy) {
    diagLive("登录页初始化让位给执行中的指令", entry.accountId);
    return Promise.resolve({ success: true, loaded: false, deferred: true, url: state.url || "" });
  }
  let timer;
  const pending = Promise.race([
    initializeLoginPage(entry.surface, state, requestedUrl, forceReload),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("登录页面加载超时")), 20000);
      timer.unref?.();
    }),
  ]).then(loaded => {
    const url = entry.view.webContents.getURL();
    if (!/^https:\/\//.test(url)) {
      // 指令占用窗口时地址可能还在 about:blank / 上一页：不能判失败去加载兜底页，
      // 那会把执行器刚发起的导航 abort 掉。等空闲后下一轮自愈再来。
      let cur = null;
      try { cur = agent.liveState(entry.accountId); } catch (_) {}
      if ((cur && cur.busy) || entry.view.webContents.isLoadingMainFrame()) {
        diagLive("登录页初始化让位给执行中的指令", entry.accountId, "url=", String(url).slice(0, 60));
        return { success: false, deferred: true, url };
      }
      throw new Error("登录页面没有成功打开");
    }
    if (loaded) diagLive("登录页初始化完成", entry.accountId, "url=", url.slice(0, 80));
    return { success: true, loaded, url };
  }).catch(async error => {
    const message = String((error && error.message) || error || "未知错误");
    // 被执行器的导航抢占（ERR_ABORTED）或窗口正被指令占用：不要用兜底页覆盖正在执行的页面。
    let cur = null;
    try { cur = agent.liveState(entry.accountId); } catch (_) {}
    if ((cur && cur.busy) || /ERR_ABORTED/.test(message)) {
      diagLive("登录页初始化让位给执行中的指令", entry.accountId, message);
      return { success: false, deferred: true, error: message };
    }
    diagLive("登录页初始化失败", entry.accountId, message);
    const html = "<!doctype html><meta charset=\"utf-8\"><title>页面加载失败</title>" +
      "<style>body{margin:0;background:#111827;color:#e5e7eb;font:16px sans-serif;display:grid;place-items:center;min-height:100vh}" +
      "main{max-width:520px;padding:32px;text-align:center}p{color:#9ca3af;line-height:1.7}button{padding:9px 16px;border:0;border-radius:6px;background:#2563eb;color:white;cursor:pointer}</style>" +
      "<main><h3>登录页面暂时无法加载</h3><p>请检查网络或该账号的代理设置，然后重试。</p>" +
      "<button onclick=\"location.href='https://www.douyin.com/'\">重新加载</button></main>";
    const fallbackUrl = "data:text/html;charset=utf-8," + encodeURIComponent(html);
    entry.view.webContents.__allowedInternalDataUrl = fallbackUrl;
    try {
      await entry.view.webContents.loadURL(fallbackUrl);
    } catch (fallbackError) {
      diagLive("登录页兜底界面加载失败", entry.accountId,
        String((fallbackError && fallbackError.message) || fallbackError || "未知错误"));
    } finally {
      if (entry.view.webContents.__allowedInternalDataUrl === fallbackUrl) {
        delete entry.view.webContents.__allowedInternalDataUrl;
      }
    }
    return { success: false, error: message, url: entry.view.webContents.getURL() };
  }).finally(() => {
    clearTimeout(timer);
    if (entry.__initPending === pending) entry.__initPending = null;
  });
  entry.__initPending = pending;
  return pending;
}

/**
 * 大屏自动认领「正在运行的执行页」（2026-12-28）。
 *
 * 卡点：前端只为 livePicture 为真的账号铺窗口卡片，而 livePicture 要壳先有
 * 该账号的 autoViews 条目（ready/capturedAt）——壳启动后 autoViews 是空的，
 * 登录弹窗 / init-automation-view 也没走过，于是「任务在跑、大屏一片空」，
 * 连「打开画面」按钮都是禁用态。执行器的常驻执行页本来就是同一个 webContents，
 * 这里直接把它登记成账号级视图，前端下一轮轮询（1s）就会铺卡片并推坐标挂载。
 */
function adoptRunningWorkerViews() {
  let agent = null;
  try { agent = require("./douyin_agent"); } catch (e) { return; }
  if (typeof agent.listWorkers !== "function") return;
  for (const worker of agent.listWorkers()) {
    if (!worker || !worker.accountId || worker.accountId === "default") continue;
    if (!worker.url) continue;
    if (!worker.busy && !worker.runId) continue;
    const key = `douyin_${worker.accountId}`;
    if (resolveAutoView(key).entry) continue;
    createAutoView(key, worker.accountId);
    diagLive("大屏认领执行页", key, "busy=", !!worker.busy, "url=", String(worker.url).slice(0, 80));
  }
}

/** 自愈：大屏只推坐标、`init-automation-view` 因故没发（或壳重启过）时补建视图。 */
function ensureAutoViewFor(viewKey) {
  const acc = viewKeyAccount(String(viewKey || ""));
  if (!acc) return null;
  const key = `douyin_${acc}`;
  const existing = autoViews.get(key);
  if (existing) {
    if (!existing.view.webContents.isDestroyed() && !/^https:\/\//.test(existing.view.webContents.getURL())) {
      void initializeAutoView(existing);
    }
    return existing;
  }
  const entry = createAutoView(key, acc);
  void initializeAutoView(entry).then(result => {
    if (result.success && result.loaded) diagLive("自愈初始化完成", key, "url=", result.url.slice(0, 80));
  });
  diagLive("自愈补建视图", viewKey, "→", key, "url=", entry.view.webContents.getURL());
  return entry;
}

/* ---------------------------- 原生执行页的可见性确认，不再采样/镜像画面 */
let liveFollowTimer = null;

async function syncLiveFollow() {
  if (!win || win.isDestroyed()) return;
  let agent = null;
  try { agent = require("./douyin_agent"); } catch (e) { return; }
  if (typeof agent.liveState !== "function") return;
  for (const [key, entry] of autoViews) {
    if (!entry.attached || !entry.accountId) continue;
    if (entry.view.webContents.isDestroyed()) continue;
    let st = null;
    try { st = agent.liveState(entry.accountId); } catch (e) { continue; }
    await observeEmbeddedPage(entry, st, win, () => agent.liveState(entry.accountId));
  }
}

function startLiveFollow() {
  if (liveFollowTimer) return;
  liveFollowTimer = setInterval(syncLiveFollow, 400);
}

/* ------------------------------------------------ 实况视图诊断日志（可取证） */
// 打包后 __dirname 在只读的 app.asar 内，写不进去会静默丢失证据；
// 统一落到 %APPDATA%/nanxi-desktop-shell/_verify（与 diag-log.js 同目录）。
const DIAG_DIR = path.join(process.env.APPDATA || path.join(require("os").homedir(), "AppData", "Roaming"),
  "nanxi-desktop-shell", "_verify");

function diagLive(...parts) {
  const line = new Date().toISOString() + "  " + parts.map((p) => String(p)).join(" ");
  try {
    fs.mkdirSync(DIAG_DIR, { recursive: true });
    const file = path.join(DIAG_DIR, "live-view.log");
    let size = 0;
    try { size = fs.statSync(file).size; } catch (e) { /* 还没有文件 */ }
    if (size > 512 * 1024) fs.writeFileSync(file, ""); // 只留最近一段，别无限长
    fs.appendFileSync(file, line + "\n");
  } catch (e) { /* 诊断失败不影响主流程 */ }
}

function protectRemoteView(webContents) {
  webContents.setWindowOpenHandler(({ url }) => {
    const action = classifyWindowUrl(url);
    if (action === "allow") return { action: "allow" };
    if (action === "external") setImmediate(() => {
      shell.openExternal(url).catch((error) => {
        console.warn("[desktop-shell] 无法打开外部网页:", error.message);
      });
    });
    return { action: "deny" };
  });
  webContents.on("will-navigate", blockNonWebNavigation);
  webContents.on("will-redirect", blockNonWebNavigation);
  installProtocolGuard(webContents);
  // 抖音的嵌入页偶尔把“回到主界面”绑定到 window.close()；BrowserView
  // 没有 opener 时该调用不会关闭视图，用户会被卡在视频页。补一个页面级
  // 返回兜底：优先回退历史，无法回退时回到抖音首页；Escape 由上层窗口处理。
  webContents.on("dom-ready", () => {
    const fallback = `(() => {
      if (window.__NANXI_RETURN_FALLBACK__) return;
      window.__NANXI_RETURN_FALLBACK__ = true;
      const goBack = () => {
        try {
          if (history.length > 1) { history.back(); return; }
          location.href = 'https://www.douyin.com/';
        } catch (_) {}
      };
      const close = window.close;
      window.close = function () { goBack(); };
      document.addEventListener('click', (event) => {
        const el = event.target && event.target.closest && event.target.closest('button,a,[role="button"]');
        const text = String(el && (el.innerText || el.textContent) || '').trim();
        if (text === '回到主界面' || text === '返回主界面') {
          event.preventDefault();
          event.stopPropagation();
          goBack();
        }
      }, true);
      void close;
    })();`;
    webContents.executeJavaScript(fallback, true).catch(() => {});
  });
}

function attachAuto(entry) {
  if (!entry.view.webContents.isDestroyed()) {
    entry.view.webContents.setAudioMuted(!!systemSettings.get().allViewsMuted);
  }
  if (win && !win.isDestroyed()) {
    // 执行器为人工验证把页面弹到独立 parking 窗时，绝不能被大屏 400ms 的坐标刷新
    // 抢回去：否则验证页从独立窗消失、独立窗变白壳，用户也没法过验证（2026-12-20）。
    // 此时把入口标记为已摘下，等 forceHideParking 后由下一轮坐标刷新自然挂回。
    if (entry.surface?.isPoppedForVerify?.()) {
      entry.attached = false;
      return;
    }
    // 执行器可能为了人机验证把同一个 surface 临时挪回 parking（或原宿主已换）；
    // 只看 entry.attached 会误判「已挂载」，大屏于是只剩黑底。以原生层实际宿主为准。
    if (entry.attached && entry.surface?.isAttachedTo && !entry.surface.isAttachedTo(win)) {
      entry.attached = false;
    }
    if (!entry.attached) {
      // 没坐标就先给 1×1：BrowserView 默认铺满整个窗口，会盖住页面变「黑屏 + 点不动」。
      if (!entry.bounds) entry.view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
      entry.surface.attachTo(win);
      entry.__appliedBounds = null; // parking reset the origin; apply the host rectangle again
      entry.attached = true;
    }
  }
  applyViewBounds(entry, win && !win.isDestroyed() ? win.webContents.getZoomFactor() : 1);
}

function detachAuto(entry) {
  if (win && !win.isDestroyed() && entry.attached) {
    entry.surface.park();
  }
  entry.attached = false;
  if (!entry.view.webContents.isDestroyed()) {
    entry.view.webContents.setAudioMuted(true);
  }
}

function sendStatus(kind, payload) {
  if (win && !win.isDestroyed()) {
    win.webContents.send("view-status", { channel: KIND_EVENT[kind], payload });
  }
}

function parseArgs(argsJson) {
  try {
    const args = JSON.parse(argsJson || "[]");
    const first = Array.isArray(args) ? args[0] : args;
    if (first && typeof first === "object") return first;
    if (typeof first === "string" && first) return { accountId: first };
  } catch (e) { /* 落到默认 */ }
  return {};
}

function viewKeyOf(kind, payload, useActive = false) {
  return String(payload.viewKey || (payload.accountId ? "douyin_" + payload.accountId :
    (useActive && activeKey[kind]) || kind + "_default"));
}

function hostRect(kind) {
  return win.webContents
    .executeJavaScript(
      `(() => { const el = document.querySelector(${JSON.stringify(KIND_HOST[kind])});` +
      ` if (!el) return null; const r = el.getBoundingClientRect();` +
      ` if (r.width < 4 || r.height < 4) return null;` +
      /* 宿主被保留在 DOM（组件 KeepAlive 缓存）但已被其它模块面板盖住时，
         BrowserView 是原生图层会浮在 DOM 之上——单看 rect 会误判为宿主仍在。
         用命中测试确认宿主确实在最上层可见：多点取样，任一命中落在宿主内即视为可见；
         全部落在宿主外（被方案库/其它 pane 覆盖）则返回 null 让 syncBounds 收起视图。 */
      ` var pts = [[0.5,0.5],[0.25,0.3],[0.75,0.3],[0.25,0.75],[0.75,0.75]];` +
      ` var visible = false;` +
      ` for (var i = 0; i < pts.length; i++) {` +
      `   var px = r.x + r.width * pts[i][0], py = r.y + r.height * pts[i][1];` +
      `   var hit = document.elementFromPoint(px, py);` +
      `   if (hit && (hit === el || el.contains(hit))) { visible = true; break; }` +
      ` }` +
      ` if (!visible) return null;` +
      ` return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; })()`,
      true
    )
    .catch(() => null);
}

/** 实况大屏离页兜底：以页面真实 DOM 为准（见 DASHBOARD_ALIVE_JS 注释），不是定时心跳。 */
async function probeDashboardStillOpen() {
  if (!win || win.isDestroyed() || dashboardProbeBusy) return;
  const attached = [...autoViews.values()].filter(e => e.attached && !e.manualAccountView);
  if (!attached.length) return;
  const now = Date.now();
  if (now - dashboardProbeAt < DASHBOARD_PROBE_INTERVAL_MS) return;
  dashboardProbeAt = now;
  dashboardProbeBusy = true;
  try {
    let timer;
    const alive = await Promise.race([
      win.webContents.executeJavaScript(DASHBOARD_ALIVE_JS, true).catch(() => null),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 800); }),
    ]).finally(() => clearTimeout(timer));
    if (alive !== false) return; // true=大屏仍在；null=页面暂不可探测（忙/正在切换）→ 不误伤
    if (!win || win.isDestroyed()) return;
    let parked = 0;
    for (const entry of autoViews.values()) {
      if (!entry.attached || entry.manualAccountView) continue;
      try { detachAuto(entry); parked += 1; } catch (e) { /* 单个视图失败不影响其它 */ }
    }
    if (parked) {
      dashboardPageActive = false;
      diagLive("实况大屏已不在当前页面，自动收起漂浮画面", parked);
    }
  } finally { dashboardProbeBusy = false; }
}

async function syncBounds() {
  if (!win || win.isDestroyed()) return;
  void probeDashboardStillOpen();
  const hostZoom = win.webContents.getZoomFactor();
  for (const entry of autoViews.values()) applyViewBounds(entry, hostZoom);
  for (const kind of Object.keys(views)) {
    const key = activeKey[kind];
    if (!key) continue;
    const entry = views[kind].get(key);
    if (!entry || !entry.visible) continue;
    const rect = await hostRect(kind);
    // A modal/account switch may hide this view while hostRect is awaiting IPC.
    if (!win || win.isDestroyed() || activeKey[kind] !== key || !entry.visible) continue;
    if (!rect) { // 宿主不在页面上（路由切走了）→ 收起视图
      win.removeBrowserView(entry.view);
      entry.attached = false;
      continue;
    }
    if (!entry.attached) {
      win.addBrowserView(entry.view);
      entry.attached = true;
    }
    entry.view.setBounds(cssToViewBounds(rect, hostZoom));
  }
}

function showView(kind, viewKey) {
  for (const [k, entry] of views[kind]) {
    if (k === viewKey) continue;
    if (entry.attached && win && !win.isDestroyed()) win.removeBrowserView(entry.view);
    entry.attached = false;
    entry.visible = false;
  }
  activeKey[kind] = viewKey;
  const entry = views[kind].get(viewKey);
  if (entry) {
    entry.visible = true;
    if (kind === "creator" && entry.profileSync) entry.profileSync();
  }
  syncBounds();
}

function installChatZoomWheel(entry, viewKey) {
  entry.view.webContents.on("zoom-changed", (event, direction) => {
    event.preventDefault();
    const current = entry.view.webContents.getZoomFactor();
    const delta = direction === "in" ? 0.1 : -0.1;
    const zoomFactor = Math.max(0.5, Math.min(2,
      Math.round((current + delta) * 10) / 10));
    if (zoomFactor === current) return;
    entry.view.webContents.setZoomFactor(zoomFactor);
    if (win && !win.isDestroyed()) {
      win.webContents.send("view-status", {
        channel: "chat-view-zoom-changed", payload: { viewKey, zoomFactor },
      });
    }
  });
}

function ensureView(kind, viewKey) {
  let entry = views[kind].get(viewKey);
  if (entry) return entry;
  // 多账号隔离：chat/creator 视图必须用账号自己的 session partition。
  // 以前不带 partition → 所有账号共用默认 session 的登录态，
  // 消息聚合切换账号永远显示默认分区里登录的那个账号的私信（真机实锤 2026-11-17）。
  // 分区解析与采集窗口/登录视图同一套（resolvePartition），保证身份一致。
  const accountId = viewKeyAccount(viewKey);
  const partition = accountId ? resolvePartition(accountId) : null;
  const webPreferences = {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    spellcheck: false,
  };
  if (partition) webPreferences.partition = partition;
  const view = new BrowserView({ webPreferences });
  protectRemoteView(view.webContents);
  view.webContents.loadURL(KIND_URL[kind]).catch(() => {});
  entry = { view, visible: false, attached: false, accountId: String(accountId || "") };
  if (kind === "chat") installChatZoomWheel(entry, viewKey);
  views[kind].set(viewKey, entry);
  if (kind === "creator") attachProfileSync(entry, viewKey);
  return entry;
}

/* ---------------------------------------------------- 创作者中心资料采集（只读） */

/** 从创作者中心首页 header 读取本人账号资料：昵称 / 抖音号 / 关注 / 粉丝指数 / 获赞。
 *  与阿里山原版一致：登录态存在时每次打开创作者中心刷新一次；读不到就跳过。 */
const PROFILE_SCRAPE_JS = `(() => {
  try {
    let host = null;
    for (const el of document.querySelectorAll("body *")) {
      const t = el.innerText || "";
      if (t.includes("抖音号") && (t.includes("粉丝指数") || t.includes("获赞"))) {
        if (!host || t.length < host.innerText.length) host = el;
      }
    }
    if (!host) return null;
    const text = host.innerText || "";
    const douyinId = (text.match(/抖音号[：:]\\s*([A-Za-z0-9_.-]+)/) || [])[1] || "";
    const following = (text.match(/关注\\s*([\\d.]+[万亿]?)/) || [])[1] || "";
    const followers = (text.match(/粉丝指数\\s*([\\d.]+[万亿]?)/) || [])[1] || "";
    const likes = (text.match(/获赞\\s*([\\d.]+[万亿]?)/) || [])[1] || "";
    let nickname = "";
    for (const line of text.split("\\n")) {
      const s = line.trim();
      if (!s || s.includes("抖音号") || /^(关注|粉丝|获赞|要表|私信|回复)/.test(s) ||
          /^[\\d.]+\\s*$/.test(s)) continue;
      nickname = s; break;
    }
    nickname = (nickname || "").replace(/[▾▼▽▸>]+$/, "").trim();
    // 本人头像：只读页头（top<200）已展示的那张图（img 或 avatar 元素的背景图），不额外发请求
    let avatar = "";
    try {
      const cands = [];
      const pushUrl = (raw, score, w, top) => {
        let u = String(raw || "").trim();
        if (!u || u.startsWith("data:") || u.startsWith("blob:")) return;
        if (u.startsWith("//")) u = "https:" + u;
        else if (u.startsWith("http://")) u = "https://" + u.slice(7);
        if (u.slice(0, 8).toLowerCase() !== "https://") return;
        cands.push({ u: u.slice(0, 800), score, w, top });
      };
      for (const img of document.querySelectorAll("img")) {
        const r = img.getBoundingClientRect();
        if (!r || r.width < 20 || r.width > 120 || r.height < 20 || r.height > 120 || r.top < 0 || r.top > 200) continue;
        const cs = getComputedStyle(img);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.1) continue;
        const src = img.currentSrc || img.src || "";
        const ctx = String(img.className || "") + " " + String(img.getAttribute("alt") || "") + " " +
          String(img.id || "") + " " + String((img.parentElement && img.parentElement.className) || "");
        let score = 0;
        if (/douyinpic|byteimg|aweme|douyin[.]com/i.test(src)) score += 2;
        if (/avatar|头像/i.test(ctx)) score += 3;
        if (score > 0) pushUrl(src, score, r.width, r.top);
      }
      for (const el of document.querySelectorAll('[class*="avatar" i], [id*="avatar" i]')) {
        const r = el.getBoundingClientRect();
        if (!r || r.width < 20 || r.width > 120 || r.top < 0 || r.top > 200) continue;
        const bg = getComputedStyle(el).backgroundImage || "";
        const m = bg.match(/url[(]["']?([^"')]+)["']?[)]/);
        if (m) pushUrl(m[1], 4, r.width, r.top);
      }
      cands.sort((a, b) => (b.score - a.score) || (b.w - a.w) || (a.top - b.top));
      if (cands.length) avatar = cands[0].u;
    } catch (e) {}
    return { nickname, douyinId, following, followers, likes, avatar };
  } catch (e) { return null; }
})()`;

/** viewKey（douyin_<accountId>）去重防抖 + 回传后端 */
const profileSyncedAt = new Map();
let profileBatchBusy = false;
const profileBatchRetryIds = new Set();

function bridgeJson(pathname, payload) {
  return new Promise((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : "";
    const req = http.request(BRIDGE_BASE + pathname, {
      method: payload ? "POST" : "GET",
      headers: payload ? {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      } : {},
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error("bridge returned HTTP " + res.statusCode));
          return;
        }
        try { resolve(JSON.parse(raw)); }
        catch (error) { reject(error); }
      });
    });
    req.setTimeout(10_000, () => req.destroy(new Error("bridge request timed out")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function syncAllAccountProfiles(missingOnly = false, accountIds = null) {
  if (profileBatchBusy) {
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!profileBatchBusy) {
          clearInterval(timer);
          resolve();
        }
      }, 100);
    });
    return syncAllAccountProfiles(missingOnly, accountIds);
  }
  profileBatchBusy = true;
  let synced = 0;
  let skipped = 0;
  const accountFilter = Array.isArray(accountIds)
    ? new Set(accountIds.map((id) => String(id)))
    : null;
  try {
    const result = await bridgeJson("/accounts/api/list");
    const accounts = Array.isArray(result.items) ? result.items : [];
    for (const account of accounts) {
      const accountId = String(account.id || "");
      if (!accountId || account.platform !== "douyin" ||
          (accountFilter && !accountFilter.has(accountId)) ||
          (missingOnly && String(account.nickname || "").trim() &&
            String(account.avatar || "").trim() &&
            !profileBatchRetryIds.has(accountId))) continue;

      let view = null;
      try {
        const partition = resolvePartition(accountId);
        const accountSession = partition ? session.fromPartition(partition) : session.defaultSession;
        const cookies = await accountSession.cookies.get({});
        const cookieNames = new Set(cookies.map((cookie) => cookie.name));
        if (!["sessionid", "sid_guard", "sid_ucp_virtual"].some((name) => cookieNames.has(name))) {
          skipped += 1;
          continue;
        }

        const webPreferences = {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          spellcheck: false,
        };
        if (partition) webPreferences.partition = partition;
        view = new BrowserView({ webPreferences });
        protectRemoteView(view.webContents);

        let loadTimer;
        await Promise.race([
          view.webContents.loadURL(KIND_URL.creator),
          new Promise((_, reject) => {
            loadTimer = setTimeout(() => reject(new Error("creator page load timed out")), 30_000);
          }),
        ]).finally(() => clearTimeout(loadTimer));

        let profile = null;
        // 昵称和头像都拿到才收手（老账号已经同步过昵称、只缺头像，也能借批量同步补齐）
        for (let attempt = 0; attempt < 8 && !(profile && profile.nickname && profile.avatar); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (view.webContents.isDestroyed() ||
              !/creator\.douyin\.com/.test(view.webContents.getURL())) break;
          profile = await view.webContents.executeJavaScript(PROFILE_SCRAPE_JS, true);
        }
        if (!profile?.nickname) {
          skipped += 1;
          profileBatchRetryIds.add(accountId);
          continue;
        }
        await bridgeJson("/api/accounts/profile-sync", { accountId, ...profile });
        profileBatchRetryIds.delete(accountId);
        synced += 1;
      } catch (error) {
        skipped += 1;
        profileBatchRetryIds.add(accountId);
        console.warn("[desktop-shell] 账号昵称同步跳过:", accountId,
          String((error && error.message) || error).slice(0, 120));
      } finally {
        if (view && !view.webContents.isDestroyed()) view.webContents.destroy();
      }
    }
    console.info("[desktop-shell] 批量账号昵称同步完成：成功", synced, "跳过", skipped);
    return { success: true, synced, skipped };
  } catch (error) {
    console.warn("[desktop-shell] 批量账号昵称同步暂不可用：",
      String((error && error.message) || error).slice(0, 160));
    return { success: false, synced, skipped };
  } finally {
    profileBatchBusy = false;
  }
}

function startAccountProfileBatchSync() {
  void syncAllAccountProfiles();
  const timer = setInterval(() => void syncAllAccountProfiles(true), 30 * 60 * 1000);
  timer.unref?.();
}

function attachProfileSync(entry, viewKey) {
  const accountId = String(viewKey).replace(/^douyin_/, "");
  const run = async (delayMs) => {
    await new Promise((r) => setTimeout(r, delayMs));
    try {
      const wc = entry.view.webContents;
      if (wc.isDestroyed() || !/creator\.douyin\.com/.test(wc.getURL())) return;
      const profile = await wc.executeJavaScript(PROFILE_SCRAPE_JS, true);
      if (!profile || !profile.nickname) return;
      const last = profileSyncedAt.get(viewKey) || 0;
      const sig = JSON.stringify(profile);
      if (sig === profileSyncedAt.get("sig:" + viewKey) && Date.now() - last < 3600e3) return;
      profileSyncedAt.set(viewKey, Date.now());
      profileSyncedAt.set("sig:" + viewKey, sig);
      const req = http.request(BRIDGE_BASE + "/api/accounts/profile-sync", {
        method: "POST", headers: { "Content-Type": "application/json" },
      }, () => {});
      req.on("error", () => {});
      req.end(JSON.stringify({ accountId, ...profile }));
      console.info("[desktop-shell] 账号资料已同步:", accountId, profile.nickname,
        "粉丝指数", profile.followers);
    } catch (e) { /* 页面尚未就绪等情况：静默跳过 */ }
  };
  entry.view.webContents.on("did-finish-load", () => run(2500));
  entry.view.webContents.on("did-navigate", () => run(2500));
  entry.profileSync = () => run(1500); // 视图重新显示时也可触发（SPA 已加载的情况）
}

function startBoundsLoop() {
  if (boundsTimer) return;
  boundsTimer = setInterval(syncBounds, 400);
}

/* ------------------------------------------------ 系统设置：实况画面自动收起 */
/**
 * 「后台自动关闭实况画面（30 秒）」：窗口失焦 30 秒后把已挂载的实况视图摘下，
 * 回到窗口时再挂回去。实况是原生图层，摘掉后不再解码/合成，省电也省显存；
 * 采集本身在独立窗口里跑，不受影响。
 */
let previewIdleTimer = null;
function installBackgroundPreviewGuard() {
  if (!win || win.isDestroyed()) return;
  win.on("blur", () => {
    if (previewIdleTimer) clearTimeout(previewIdleTimer);
    previewIdleTimer = setTimeout(() => {
      previewIdleTimer = null;
      if (!systemSettings.get().backgroundPreviewAutoClose) return;
      if (!win || win.isDestroyed() || win.isFocused()) return;
      let closed = 0;
      for (const entry of autoViews.values()) {
        if (!entry.attached) continue;
        try {
          detachAuto(entry);
          entry.__autoClosed = true;
          closed += 1;
        } catch (e) { /* 单个视图失败不影响其它 */ }
      }
      if (closed) console.info("[system-settings] 应用在后台超过 30 秒，已收起实况画面:", closed);
    }, 30000);
  });
  win.on("focus", () => {
    if (previewIdleTimer) { clearTimeout(previewIdleTimer); previewIdleTimer = null; }
    if (!dashboardPageActive) {
      for (const entry of autoViews.values()) entry.__autoClosed = false;
      return;
    }
    for (const entry of autoViews.values()) {
      if (!entry.__autoClosed) continue;
      entry.__autoClosed = false;
      try { attachAuto(entry); } catch (e) { /* 页面已销毁 */ }
    }
  });
}

/** 系统设置运行期生效：缩放 / 静音 / 默认会话代理，按设置文件变化自动应用。 */
function installSystemSettingsWatcher() {
  return systemSettings.startWatcher({
    windows: () => [win, ...sourceWindows].filter((w) => w && !w.isDestroyed()),
    views: () => [
      ...[...views.creator.values()].map((entry) => entry.view),
      ...[...views.chat.values()].map((entry) => entry.view),
      ...[...autoViews.values()].map((entry) => entry.view),
    ],
    // 缩放变化后原生视图要按新 zoom 重新对齐（applyViewBounds 用主窗口 zoom 换算）
    onApplied: () => { try { syncBounds(); } catch (e) { /* 窗口未就绪 */ } },
  });
}

function handleViewChannel(channel, argsJson) {
  if (updater) {
    const updateResult = updater.handleChannel(channel, argsJson);
    if (updateResult !== undefined) return updateResult;
  }
  if (channel === "get-live-dashboard-frames") {
    adoptRunningWorkerViews();
    const views=[...autoViews.entries()]
      .filter(([,entry])=>!entry.view.webContents.isDestroyed())
      .map(([viewKey,entry])=>({viewKey,accountId:entry.accountId,
        runId:entry.__displayedRunId||'',capturedAt:entry.__displayedFrameAt||0,
        attached:!!entry.attached,ready:!!entry.__ready}));
    return {views,frames:Object.fromEntries(views
      .filter(view=>view.runId && view.capturedAt)
      .map(view=>[view.runId,view.capturedAt]))};
  }
  if (channel === "get-view-layout") {
    return { hostZoom: win.webContents.getZoomFactor(), contentSize: win.getContentSize(),
      views: [...autoViews.values()].filter(entry => entry.attached).map(entry => ({
        cssBounds: entry.bounds, nativeBounds: entry.view.getBounds(),
        preview: false, contentMode:'native-worker', presentation:entry.surface.getPresentation(),webContentsId:entry.view.webContents.id,
        zoom: entry.view.webContents.getZoomFactor(),
      })) };
  }
  if (channel === "get-chat-view-zoom" || channel === "set-chat-view-zoom") {
    const payload = parseArgs(argsJson);
    const viewKey = String(payload.viewKey || activeKey.chat || "");
    const entry = views.chat.get(viewKey);
    if (!entry || entry.view.webContents.isDestroyed()) {
      return { success: false, message: "消息窗口尚未打开", viewKey };
    }
    if (channel === "get-chat-view-zoom") {
      return { success: true, viewKey, zoomFactor: entry.view.webContents.getZoomFactor() };
    }
    const zoomFactor = Number(payload.zoomFactor);
    if (!Number.isFinite(zoomFactor) || zoomFactor < 0.5 || zoomFactor > 2) {
      return { success: false, message: "聊天缩放范围为 50% 到 200%" };
    }
    entry.view.webContents.setZoomFactor(zoomFactor);
    return { success: true, viewKey, zoomFactor };
  }
  if (channel === "open-url" || channel === "lead-comment-interact") {
    return openLeadSource(channel, argsJson);
  }
  if (channel === "open-offline-test") return openOfflineTest();
  const m = /^(open|reload|destroy)-(creator|chat)-view$/.exec(channel);
  const attachM = /^set-(creator|chat)-view-attached$/.exec(channel);
  if (m) {
    const [, action, kind] = m;
    const payload = parseArgs(argsJson);
    const viewKey = viewKeyOf(kind, payload, action !== "open");
    const entry = action === "open" ? ensureView(kind, viewKey) : views[kind].get(viewKey);
    if (!entry) return { success: action === "destroy", mode: "browser-view", viewKey,
      code: kind === "chat" ? "CHAT_VIEW_NOT_OPEN" : "CREATOR_VIEW_NOT_OPEN",
      message: kind === "chat" ? "消息窗口尚未打开" : "创作窗口尚未打开" };
    if (action === "open") {
      showView(kind, viewKey);
      sendStatus(kind, { viewKey, status: "ready", mode: "browser-view" });
      return { success: true, mode: "browser-view", viewKey, message: "BrowserView 已挂载，抖音页面由桌面壳原生嵌入，系统不做代操作" };
    }
    if (action === "reload") {
      entry.view.webContents.reload();
      sendStatus(kind, { viewKey, status: "ready", mode: "browser-view" });
      return { success: true, mode: "browser-view", viewKey };
    }
    // destroy
    if (entry.attached && win && !win.isDestroyed()) win.removeBrowserView(entry.view);
    entry.attached = false;
    entry.visible = false;
    if (activeKey[kind] === viewKey) activeKey[kind] = null;
    sendStatus(kind, { viewKey, status: "destroyed", mode: "browser-view" });
    return { success: true, mode: "browser-view", viewKey };
  }
  if (attachM) {
    const [, kind] = attachM;
    const payload = parseArgs(argsJson);
    const viewKey = viewKeyOf(kind, payload, true);
    const entry = views[kind].get(viewKey);
    const attached = payload.attached !== false && payload.attached !== "false";
    if (entry) {
      entry.visible = attached;
      if (attached) { showView(kind, viewKey); } else if (entry.attached && win && !win.isDestroyed()) {
        win.removeBrowserView(entry.view);
        entry.attached = false;
        // Temporary modal hiding retains the selected account for restoration.
      }
    }
    return { success: true, mode: "browser-view", viewKey, attached };
  }
  /* 账号登录弹窗：页面先 init-automation-view 建 BrowserView（登录页=www.douyin.com），
     再以约 100ms 频率 update-automation-bounds 把 .login-view-container 坐标推过来。 */
  if (channel === "init-automation-view") {
    const payload = parseArgs(argsJson);
    const accountId = String(payload.accountId || "").trim();
    const viewKey = String(payload.viewKey || `${payload.platform || "douyin"}_${accountId || "default"}`);
    // 已按账号建过就复用（可能是大屏先自愈建过，或另一条任务同一个号）
    const resolved = resolveAutoView(viewKey);
    let entry = resolved.entry;
    if (!entry) {
      entry = createAutoView(viewKey, accountId);
      diagLive("init 新建视图", viewKey, "account=", accountId || "default",
        "url=", payload.url || "https://www.douyin.com");
    }
    entry.manualAccountView = payload.manualAccountView === true;
    return initializeAutoView(entry, payload.url, payload.forceReload === true).then(result => ({
      success: result.success,
      mode: "browser-view",
      viewKey,
      key: resolved.key,
      error: result.error,
    }));
  }
  if (channel === "update-automation-bounds") {
    const payload = parseArgs(argsJson);
    const viewKey = String(payload.viewKey || "");
    const entry = resolveAutoView(viewKey).entry;
    if (!dashboardPageActive && !entry?.manualAccountView) {
      return {
        success: true,
        mode: "browser-view",
        viewKey,
        hidden: true,
        note: "dashboard inactive",
      };
    }
    // 大屏发的是任务级 key（entity_/monitor_/publish_），视图是账号级的 → 归一后再找。
    // 未登记时取该账号现有执行页面，禁止为大屏另开平台页。
    const resolved = resolveAutoView(viewKey);
    const target = entry || ensureAutoViewFor(viewKey);
    if (!target) return { success: true, mode: "browser-view", viewKey, note: "view not inited" };
    const b = payload.bounds || {};
    if (!b.width || !b.height || b.width <= 2 || b.height <= 2) {
      if (entry) entry.manualAccountView = false;
      detachAuto(target); // 弹窗关闭时页面会推 1×1
      return { success: true, mode: "browser-view", viewKey, hidden: true };
    }
    // Keep the original CSS rectangle so zoom changes never compound rounding.
    if (!['x', 'y', 'width', 'height'].every(key => Number.isFinite(b[key]))) {
      return { success: false, message: "无效的视频窗口坐标" };
    }
    const attach = () => {
      setAutomationLayout(target, payload);
      attachAuto(target);
      if (!target.__logged) { // 每个视图只记一次，避免 400ms 频率刷日志
        target.__logged = true;
        diagLive("视图已挂载", viewKey, "→", resolved.key, JSON.stringify(target.bounds),
          "url=", target.view.webContents.getURL().slice(0, 80), "partition=", resolvePartition(target.accountId) || "默认");
      }
      return { success: true, mode: "browser-view", viewKey, key: resolved.key, attached: true };
    };
    return target.__initPending ? target.__initPending.then(attach) : attach();
  }
  if (channel === "focus-automation-view") {
    // 大屏把某个窗口提到最前：BrowserView 是原生图层，页面里的层级由壳决定。
    if (!dashboardPageActive) {
      return { success: true, mode: "browser-view", note: "dashboard inactive" };
    }
    const payload = parseArgs(argsJson);
    const viewKey = String(payload.viewKey || "");
    const entry = resolveAutoView(viewKey).entry || ensureAutoViewFor(viewKey);
    if (!entry) return { success: true, mode: "browser-view", viewKey, note: "view not inited" };
    try {
      if (payload.bringToFront !== false) {
        entry.surface.bringToFront();
      }
    } catch (e) { /* 旧版 Electron 没有该 API：忽略 */ }
    return { success: true, mode: "browser-view", viewKey };
  }
  if (channel === "set-account-detail-mode") {
    return { success: true, mode: "browser-view" };
  }
  if (channel === "set-dashboard-active") {
    let rawArgs = [];
    try { rawArgs = JSON.parse(argsJson || "[]"); } catch (e) { /* 保持空 */ }
    if (!Array.isArray(rawArgs)) rawArgs = [rawArgs];
    dashboardPageActive = rawArgs[0] === true;
    if (dashboardPageActive) adoptRunningWorkerViews();
    diagLive("大屏激活状态", dashboardPageActive, "views=", autoViews.size);
    if (!dashboardPageActive) {
      for (const entry of autoViews.values()) {
        detachAuto(entry);
        entry.__autoClosed = false;
      }
    }
    return { success: true, mode: "browser-view", dashboardActive: dashboardPageActive };
  }
  if (channel === "set-views-visible") {
    let rawArgs = [];
    try { rawArgs = JSON.parse(argsJson || "[]"); } catch (e) { /* 保持空 */ }
    if (!Array.isArray(rawArgs)) rawArgs = [rawArgs];
    const visible = rawArgs[0] !== false && dashboardPageActive;
    const keys = Array.isArray(rawArgs[1]) ? rawArgs[1].map(String) : null;
    const layouts = rawArgs[2]?.boundsByViewKey;
    if (visible && keys && layouts) {
      for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(layouts,key)) continue;
        const entry=resolveAutoView(key).entry || ensureAutoViewFor(key);
        if(entry)setAutomationLayout(entry, layouts[key]);
      }
    }
    const hasDashboardLayouts = visible && Array.isArray(keys) && layouts && typeof layouts === "object";
    for (const [k, entry] of autoViews) {
      const selected = !keys || keys.some(key => key === k || resolveAutoView(key).entry === entry);
      const hasLayout = !hasDashboardLayouts || keys.some(key =>
        (key === k || resolveAutoView(key).entry === entry) &&
        Object.prototype.hasOwnProperty.call(layouts,key) &&
        layouts[key]?.bounds && ['x','y','width','height'].every(field => Number.isFinite(layouts[key].bounds[field])) &&
        layouts[key].bounds.width > 2 && layouts[key].bounds.height > 2);
      const want = visible && selected && hasLayout;
      if (want) attachAuto(entry); else detachAuto(entry);
    }
    if (!keys || !visible) {
      for (const kind of Object.keys(views)) {
        for (const [k, entry] of views[kind]) {
          const shouldShow = visible && k === activeKey[kind];
          entry.visible = shouldShow;
          if (!shouldShow && entry.attached && win && !win.isDestroyed()) {
            win.removeBrowserView(entry.view);
            entry.attached = false;
          }
        }
      }
      syncBounds();
    }
    return { success: true, mode: "browser-view" };
  }
  return { success: true, mode: "browser-view", message: "通道已在桌面壳本地处理" };
}

const sourceWindows = new Set();
async function openLeadSource(channel, argsJson) {
  let payload;
  try { const args=JSON.parse(argsJson || '[]');payload=Array.isArray(args)?args[0]:args; }
  catch (_) { return {ok:false,success:false,reason:"来源参数无效"}; }
  if(typeof payload==='string')payload={url:payload};
  const url=String(payload?.url || '');
  if(classifyWindowUrl(url)!=='allow')return {ok:false,success:false,reason:"来源必须是抖音公开网页"};
  // 设置页「手动点击链接的打开方式」：browser=电脑默认浏览器，account=软件账号窗口。
  // 只有手动打开来源（open-url）受此设置影响；线索评论定位必须留在壳内窗口。
  if(channel==='open-url' && systemSettings.get().manualLinkOpenMode==='browser'){
    try{ await shell.openExternal(url); return {ok:true,success:true,via:'system-browser'}; }
    catch(e){ return {ok:false,success:false,reason:"无法调用系统浏览器："+((e&&e.message)||e)}; }
  }
  const partition=resolvePartition(String(payload?.accountId || ''));
  const source=new BrowserWindow({width:1280,height:900,show:true,title:"线索来源 · 红豆铺AI获客",
    webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false,
      ...(partition?{partition}:{})}});
  sourceWindows.add(source);source.on('closed',()=>sourceWindows.delete(source));
  protectRemoteView(source.webContents);
  const loaded=source.loadURL(url).catch(()=>false);
  if(channel==='open-url')return {ok:true,success:true};
  await Promise.race([loaded,new Promise(r=>setTimeout(r,15000))]);
  const target=payload?.locateComment || {};
  if(!target.nickname || !target.content)return {ok:false,reason:"缺少原评论信息，来源窗口已打开"};
  const script=`(() => {
    const wanted=${JSON.stringify({nickname:target.nickname,content:target.content})};
    const rows=Array.from(document.querySelectorAll('[data-e2e="comment-item"]'));
    const matches=rows.filter(row=>{
      const info=Array.from(row.querySelectorAll('.comment-item-info-wrap'))
        .find(e=>e.closest('[data-e2e="comment-item"]')===row);
      const name=info?.querySelector('a[href*="/user/"]')?.innerText?.trim();
      return name===wanted.nickname && info?.nextElementSibling?.innerText?.trim()===wanted.content.trim();
    });
    if(matches.length!==1)return false;
    matches[0].scrollIntoView({block:'center'});matches[0].style.outline='2px solid #4f8cff';return true;
  })()`;
  for(let i=0;i<15 && !source.isDestroyed();i++) {
    const found=await source.webContents.executeJavaScript(script).catch(()=>false);
    if(found)return {ok:true,success:true,replyClicked:false};
    await new Promise(r=>setTimeout(r,500));
  }
  return {ok:false,success:false,reason:"来源已打开，未找到唯一匹配的原评论，请在窗口内核对"};
}

/* ------------------------------------------------------------------- 托盘 */
/**
 * 常驻形态：关窗 ≠ 退出。
 *
 * 采集是「后台轮询 + 隐藏采集窗」在跑，跟主窗口显不显示没关系。所以关窗只隐藏，
 * 托盘留着，排期和采集继续；只有托盘菜单「退出」才真正停（并顺手收掉后端）。
 * 不做这一步的话，`window-all-closed → app.quit()` 会让用户以为「只是关了窗口」，
 * 实际整条自动化已经停了。
 */
let tray = null;
let isQuitting = false;
let trayBalloonShown = false;

function showMainWindow(pane) {
  if (!win || win.isDestroyed()) {
    createWindow(pane);
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (pane) {
    // 执行历史是注入式浮层，用 query 触发它自己打开（不改 bundle 路由）
    try { win.loadURL(UI_URL + "?pane=" + encodeURIComponent(pane)); } catch (e) {}
  }
}

function quitApp() {
  isQuitting = true;
  try {
    const site = (new Error().stack || "").split("\n").map((s) => s.trim()).find((s) => s && !s.includes("quitApp") && s.includes("main.js"));
    trace("收到退出请求 quitApp", "pid=" + process.pid, "调用点=" + (site || "未知"));
  } catch (_) {}
  app.quit();
}

/* 自动更新（壳侧）：前端更新弹窗的通道/事件契约见 desktop/updater.js 头注释。
   清单地址默认 https://doudouai.top/download/latest.json，可用 LEADS_UPDATE_MANIFEST_URL 覆盖。 */
let updater = null;
let patchUpdater = null;
try {
  // 更新包默认下载到软件当前安装目录下的 updates（与安装位置保持一致）；
  // 若安装目录不可写（例如装在 Program Files），自动回退到 userData/updates。
  const installDir = path.dirname(process.execPath);
  let updatesDir = path.join(installDir, "updates");
  try {
    fs.mkdirSync(updatesDir, { recursive: true });
    const probe = path.join(updatesDir, ".writable-" + process.pid);
    fs.writeFileSync(probe, "1");
    fs.unlinkSync(probe);
  } catch (_) {
    updatesDir = path.join(app.getPath("userData"), "updates");
  }
  patchUpdater = require("./patch-updater").createPatchUpdater({
    app,
    updatesDir: updatesDir,
    resourcesDir: process.resourcesPath,
    log: (...args) => console.info("[patch-updater]", ...args),
    sendEvent: (channel, payload) => {
      if (win && !win.isDestroyed()) win.webContents.send("view-status", { channel, payload });
    },
    // backend 文件覆盖后重启后端进程；看门狗会确保在 10s 内拉起。
    onBackendRestart: async () => {
      try {
        stopBackend();
        await ensureBackend();
        console.info("[patch-updater] 后端已重启");
      } catch (e) { console.warn("[patch-updater] 后端重启失败:", (e && e.message) || e); }
    },
    // ui 文件覆盖后通知页面刷新（前端据 patch-applied 事件自行 reload）。
    onUiReload: () => {
      console.info("[patch-updater] ui 文件已更新，通知页面刷新");
    },
  });

  updater = require("./updater").createUpdater({
    app,
    getWindow: () => win,
    dataDir: APP_DATA_DIR,
    updatesDir: updatesDir,
    onQuitRequested: () => quitApp(),
    patchUpdater: patchUpdater,
    log: (...args) => console.info("[desktop-updater]", ...args),
  });
} catch (e) {
  console.warn("[desktop-updater] 初始化失败:", (e && e.message) || e);
}

function installExitMenu() {
  const appMenu = Menu.getApplicationMenu();
  const fileMenu = appMenu?.items.find((item) => item.label === "File" || item.label === "文件")?.submenu;
  const exitItem = Menu.buildFromTemplate([
    { label: "退出（停止采集与排期）", click: () => quitApp() },
  ]).items[0];
  if (fileMenu) {
    fileMenu.append(exitItem);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "文件", submenu: [exitItem] },
  ]));
}

/**
 * 桌面通知。优先系统通知（Win10/11 会在通知中心留痕，用户错过也能回看），
 * 失败再退回托盘气泡。托盘图标不闪、不弹窗——常驻的打扰必须最小。
 */
function notifyUser(title, content) {
  if (Notification.isSupported()) {
    try {
      new Notification({ title: title, body: content, silent: false }).show();
      return true;
    } catch (e) { /* 落到气泡 */ }
  }
  try {
    tray.displayBalloon({ title: title, content: content, iconType: "warning" });
    return true;
  } catch (e) {
    return false;
  }
}

function createTray() {
  if (tray) return tray;
  let img = nativeImage.createFromPath(path.join(__dirname, "assets", "icon.png"));
  if (img.isEmpty()) img = nativeImage.createEmpty();
  try {
    tray = new Tray(img);
  } catch (e) {
    console.warn("[desktop-shell] 托盘创建失败:", (e && e.message) || e);
    return null;
  }
  tray.setToolTip("红豆铺AI获客 · 后台常驻中（采集与排期继续运行）");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开主界面", click: () => showMainWindow() },
    { label: "执行历史", click: () => showMainWindow("history") },
    { type: "separator" },
    {
      label: "显示采集窗口（抖音要求人工验证时用）",
      click: () => {
        try { require("./douyin_agent").showWorker(); } catch (e) { /* 执行器未加载 */ }
      },
    },
    { type: "separator" },
    { label: "退出（停止采集与排期）", click: () => quitApp() },
  ]));
  tray.on("click", () => showMainWindow());
  tray.on("double-click", () => showMainWindow());
  console.info("[desktop-shell] 托盘图标已就绪（关窗后仍常驻）");
  return tray;
}

/* ------------------------------------------------------------------- 窗口 */

let offlineWindow = null;
async function openOfflineTest() {
  if (offlineWindow && !offlineWindow.isDestroyed()) {
    offlineWindow.show(); offlineWindow.focus();
    return { success: true, mode: "offline" };
  }
  const testWindow = new BrowserWindow({
    width: 1180, height: 850, minWidth: 650, minHeight: 600, show: false,
    parent: win || undefined, title: "离线测试 · 红豆铺AI获客", backgroundColor: "#0b101b",
    webPreferences: { partition: "offline-testing", contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  offlineWindow = testWindow;
  testWindow.setMenu(null);
  testWindow.on("closed", () => { if (offlineWindow === testWindow) offlineWindow = null; });
  testWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  testWindow.webContents.on("will-navigate", (event, url) => {
    if (url !== BRIDGE_BASE + "/ui/offline.html") event.preventDefault();
  });
  try {
    await testWindow.loadURL(BRIDGE_BASE + "/ui/offline.html");
    testWindow.show();
    return { success: true, mode: "offline" };
  } catch (_) {
    testWindow.destroy();
    return { success: false, error: "离线面板加载失败，请检查本地服务" };
  }
}

/* ------------------------------------------------------------ AI平台 内嵌页外观统一 */
/* 「视频创作 / 探店视频 / 数字人」三个标签直接内嵌 ggai.quantv.com 的对应功能页。
   它的页面自带左侧全局导航栏、右上角积分/会员/设置工具条、右下角「联系客服」浮窗
   （用户要求去掉），配色是中性炭黑 + 青色主色。跨源 iframe 里页面脚本碰不到它，
   所以由主进程用 webFrameMain.executeJavaScript 往该帧注入：隐藏那三块 + 把它的
   --app-* / --ch-* 颜色变量重映射成主系统的深海军蓝（#04101f / #0a2542 / #2e7dff）。 */
const GGAI_FRAME_RE = /^https?:\/\/([a-z0-9-]+\.)?ggai\.quantv\.com\//i;
const GGAI_THEME_JS = "(function () {\n  var _h = '';\n  try { _h = location.hostname || ''; } catch (e) {}\n  if (!/(^|\\.)ggai\\.quantv\\.com$/i.test(_h)) return '';\n  var STYLE_ID = 'nb-navy-theme';\n  /* 就绪判定：覆盖样式已生成到足够大（含全部重映射规则+强制块）且 body 已存在，宿主据此才把 iframe 露出来 */\n  function _nbReady() {\n    var st = document.getElementById(STYLE_ID);\n    return !!(st && st.textContent && st.textContent.length > 20000 && document.body);\n  }\n  if (window.__nbNavyTheme && window.__nbNavyTheme.applied) {\n    if (_nbReady()) return 'nb-navy-ok';\n    try { window.__nbNavyTheme.apply(); } catch (e) {}\n    return _nbReady() ? 'nb-navy-ok' : '';\n  }\n\n  function hexToRgb(h) {\n    h = String(h || '').trim();\n    if (h.charAt(0) === '#') h = h.slice(1);\n    if (h.length === 3 || h.length === 4) {\n      h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2] + (h.length === 4 ? h[3] + h[3] : '');\n    }\n    if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(h)) return null;\n    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16),\n      h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];\n  }\n  function rgbToHsl(r, g, b) {\n    r /= 255; g /= 255; b /= 255;\n    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), h = 0, s = 0, l = (mx + mn) / 2;\n    if (mx !== mn) {\n      var d = mx - mn;\n      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);\n      if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);\n      else if (mx === g) h = (b - r) / d + 2;\n      else h = (r - g) / d + 4;\n      h *= 60;\n    }\n    return [h, s, l];\n  }\n  function hslToRgb(h, s, l) {\n    h = ((h % 360) + 360) % 360 / 360;\n    function f(p, q, t) {\n      if (t < 0) t += 1; if (t > 1) t -= 1;\n      if (t < 1 / 6) return p + (q - p) * 6 * t;\n      if (t < 1 / 2) return q;\n      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;\n      return p;\n    }\n    if (s === 0) return [Math.round(l * 255), Math.round(l * 255), Math.round(l * 255)];\n    var q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;\n    return [Math.round(f(p, q, h + 1 / 3) * 255), Math.round(f(p, q, h) * 255), Math.round(f(p, q, h - 1 / 3) * 255)];\n  }\n  function mix(a, b, t) {\n    t = Math.max(0, Math.min(1, t));\n    return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];\n  }\n  function rgbaStr(c, a) {\n    a = Math.round(Math.max(0, Math.min(1, a)) * 1000) / 1000;\n    if (a >= 1) return 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')';\n    return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';\n  }\n\n  /* 中性灰 → 深海军蓝阶梯（与主系统 #04101f / #0a2542 / #0c2b4c / #10345c 同源） */\n  var DARK_RAMP = [\n    [0.00, [4, 16, 31], 0.50],\n    [0.055, [6, 23, 45], 0.68],\n    [0.085, [10, 37, 66], 0.80],\n    [0.12, [12, 43, 76], 0.86],\n    [0.18, [16, 52, 92], 0.92],\n    [0.26, [22, 62, 106], 1.00],\n    [0.40, [30, 78, 128], 1.00]\n  ];\n  var LIGHT_A = [168, 200, 240], LIGHT_B = [255, 255, 255];\n\n  /* 深色表面阶梯：中性深灰 → 深海军蓝实色表面（#04101f → #0a2542 → #0c2b4c → #0e3359 …），一律不透明 */\n  var SURF_RAMP = [[0.00, [4, 16, 31]], [0.055, [6, 23, 45]], [0.085, [10, 37, 66]], [0.12, [12, 43, 76]],\n    [0.18, [16, 52, 92]], [0.26, [22, 62, 106]], [0.42, [30, 78, 128]], [0.62, [44, 98, 148]]];\n  function surfRamp(l) {\n    var i = 0;\n    while (i < SURF_RAMP.length - 2 && l > SURF_RAMP[i + 1][0]) i++;\n    var a = SURF_RAMP[i], b = SURF_RAMP[i + 1];\n    var t = (l - a[0]) / (b[0] - a[0] || 1);\n    return mix(a[1], b[1], Math.max(0, Math.min(1, t)));\n  }\n\n  /* 颜色重映射：中性（低饱和）灰 → 海军蓝；AI平台 青色系（160~205°）→ 主系统蓝 #2e7dff 家族；\n     其余有彩色（红/绿/黄等语义色）保持不动。返回 null 表示原样保留。 */\n  function remapColor(rgb, alpha, mode) {\n    var hsl = rgbToHsl(rgb[0], rgb[1], rgb[2]);\n    var h = hsl[0], s = hsl[1], l = hsl[2];\n    if (s < 0.30) {\n      if (alpha < 0.995) {\n        /* 浅色半透明 → 蓝白发丝；深色但较实（alpha>=.5，多是卡片底/渐变端点）→ 按表面阶梯落成海军蓝；很淡的深色（遮罩/阴影）仍压暗 */\n        if (l > 0.5) return rgbaStr([150, 190, 238], Math.min(1, alpha * 1.25));\n        if (mode === 'bg' && alpha >= 0.5) return rgbaStr(surfRamp(l), alpha);\n        return rgbaStr([2, 10, 24], alpha);\n      }\n      if (mode === 'bg') {\n        if (l < 0.62) {\n          /* 背景：任何中性深/中灰都落进深海军蓝表面阶梯（实色，和主系统面板 #0a2542 一致） */\n          return rgbaStr(surfRamp(l), 1);\n        }\n        return rgbaStr(mix(LIGHT_A, LIGHT_B, (l - 0.62) / 0.38), 1);\n      }\n      if (mode === 'text') {\n        if (l >= 0.42) return rgbaStr(mix(LIGHT_A, LIGHT_B, (l - 0.42) / 0.55), 1);\n        if (l >= 0.2) return rgbaStr(mix([110, 148, 196], LIGHT_A, (l - 0.2) / 0.22), 1);\n        return rgbaStr(mix([10, 28, 52], [30, 62, 104], l / 0.2), 1);\n      }\n      /* border / 其他：不透明浅灰边框压成蓝调发丝线；深灰走海军蓝阶梯 */\n      if (l >= 0.5) return rgbaStr([120, 180, 255], 0.22);\n      var j = 0;\n      while (j < DARK_RAMP.length - 2 && l > DARK_RAMP[j + 1][0]) j++;\n      var da = DARK_RAMP[j], db = DARK_RAMP[j + 1];\n      var dt = (l - da[0]) / (db[0] - da[0] || 1);\n      return rgbaStr(mix(da[1], db[1], dt), da[2] + (db[2] - da[2]) * Math.max(0, Math.min(1, dt)));\n    }\n    if (h >= 160 && h <= 205) {\n      var nl = Math.max(0.36, Math.min(0.72, l * 1.06 + 0.04));\n      var ns = Math.max(0.55, Math.min(1, s));\n      return rgbaStr(hslToRgb(218, ns, nl), alpha);\n    }\n    return null;\n  }\n\n  var HEX_RE = /#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/g;\n  var RGB_RE = /rgba?\\(\\s*([0-9.]+)\\s*[,\\s]\\s*([0-9.]+)\\s*[,\\s]\\s*([0-9.]+)(?:\\s*[,/]\\s*([0-9.]+%?))?\\s*\\)/g;\n\n  function transformValue(text, mode) {\n    if (!text) return text;\n    return text.replace(HEX_RE, function (m) {\n      var v = hexToRgb(m);\n      if (!v) return m;\n      var out = remapColor(v, v[3], mode);\n      return out == null ? m : out;\n    }).replace(RGB_RE, function (m, r, g, b, a) {\n      r = +r; g = +g; b = +b;\n      if (!isFinite(r) || !isFinite(g) || !isFinite(b)) return m;\n      var al = 1;\n      if (a !== undefined) {\n        if (a.charAt(a.length - 1) === '%') al = parseFloat(a) / 100;\n        else al = parseFloat(a);\n      }\n      var out = remapColor([r, g, b], al, mode);\n      return out == null ? m : out;\n    });\n  }\n\n  function propMode(prop) {\n    if (prop === 'color' || prop === '-webkit-text-fill-color' || prop === 'caret-color' ||\n        prop === 'text-decoration-color' || prop === 'fill' || prop === 'stroke') return 'text';\n    if (prop.indexOf('background') === 0) return 'bg';\n    return 'line';\n  }\n\n  /* 逐条声明重映射，按属性语义区分（文字色走亮蓝白、背景走海军蓝表面、边框走蓝调发丝） */\n  function transformStyle(style) {\n    if (!style || !style.length) return null;\n    var out = [];\n    var changed = false;\n    for (var i = 0; i < style.length; i++) {\n      var prop = style[i];\n      var val = style.getPropertyValue(prop);\n      var pri = style.getPropertyPriority(prop);\n      var nv;\n      if (prop.indexOf('--') === 0) {\n        nv = transformValue(val, 'bg');\n      } else {\n        nv = transformValue(val, propMode(prop));\n      }\n      if (nv !== val) changed = true;\n      out.push(prop + ':' + nv + (pri ? ' !' + pri : ''));\n    }\n    return changed ? out.join(';') : null;\n  }\n\n  /* 遍历全部样式规则（含 @media/@supports/@layer/嵌套），把声明里的颜色重映射后按原选择器\n     在原层叠位置之后重新输出一份：同特异性下后者覆盖前者；类名里带 #101118 这类选择器文本\n     原样保留，只改声明部分。只输出真正发生变化的规则以控制体积。 */\n  function collectRules() {\n    var out = [];\n    function walk(ruleList, wrappers) {\n      for (var i = 0; i < ruleList.length; i++) {\n        var rule = ruleList[i];\n        if (!rule) continue;\n        var isStyle = rule.type === 1 || (rule.style && rule.selectorText);\n        if (isStyle) {\n          var sel = rule.selectorText || '';\n          var decl = transformStyle(rule.style);\n          if (sel && decl) out.push({ sel: sel, decl: decl, wrappers: wrappers });\n          continue;\n        }\n        if (rule.cssRules && rule.cssRules.length) {\n          var w = wrappers;\n          if (rule.type === 4) w = wrappers.concat(['@media ' + (rule.conditionText || rule.media && rule.media.mediaText || '')]);\n          else if (rule.type === 12) w = wrappers.concat(['@supports (' + (rule.conditionText || '') + ')']);\n          else if (rule.type === 10) w = wrappers.concat(['@layer ' + (rule.name || '')]);\n          walk(rule.cssRules, w);\n        }\n      }\n    }\n    for (var s = 0; s < document.styleSheets.length; s++) {\n      var sheet = document.styleSheets[s];\n      try {\n        if (sheet.ownerNode && sheet.ownerNode.id === STYLE_ID) continue;\n        var rs = sheet.cssRules;\n        if (rs) walk(rs, []);\n      } catch (e) {}\n    }\n    return out;\n  }\n\n  function buildCss() {\n    var rules = collectRules();\n    var parts = [];\n    /* 按外层包装分组，减少重复输出 */\n    var grouped = {};\n    for (var i = 0; i < rules.length; i++) {\n      var r = rules[i];\n      var key = r.wrappers.join('\\u0001');\n      (grouped[key] = grouped[key] || []).push(r.sel + '{' + r.decl + '}');\n    }\n    Object.keys(grouped).forEach(function (key) {\n      var body = grouped[key].join('');\n      if (!key) { parts.push(body); return; }\n      var ws = key.split('\\u0001');\n      var open = ws.map(function (w) { return w + '{'; }).join('');\n      parts.push(open + body + ws.map(function () { return '}'; }).join(''));\n    });\n\n    /* 应用级令牌与页面壳层强制覆盖 */\n    parts.push(\n      ':root{'\n      + '--app-bg:#04101f !important;--app-surface:#0a2542 !important;--app-surface-2:#0c2b4c !important;'\n      + '--app-border:rgba(120,180,255,.16) !important;--app-sidebar-border:rgba(120,180,255,.16) !important;'\n      + '--app-text:#e8f1ff !important;--app-text-muted:#9fc0e8 !important;'\n      + '--app-toolbar-bg:rgba(10,37,66,.86) !important;--app-toolbar-border:rgba(120,180,255,.18) !important;'\n      + '--app-sidebar-bg:#0a2542 !important;--app-sidebar-hover:#12345e !important;'\n      + '--app-sidebar-nav-hover-bg:#12345e !important;--app-sidebar-nav-active-bg:#12345e !important;'\n      + '--app-sidebar-active-bg:#12345e !important;--app-sidebar-text:#d6e7fa !important;'\n      + '--app-sidebar-nav-text:#d6e7fa !important;--app-sidebar-text-muted:#9fc0e8 !important;'\n      + '--c-primary-8:rgba(46,125,255,.08) !important;--c-primary-10:rgba(46,125,255,.10) !important;'\n      + '--c-primary-12:rgba(46,125,255,.12) !important;--c-primary-15:rgba(46,125,255,.15) !important;'\n      + '--c-primary-20:rgba(46,125,255,.20) !important;--c-primary-25:rgba(46,125,255,.25) !important;'\n      + '--c-primary-30:rgba(46,125,255,.30) !important;--c-primary-50:rgba(46,125,255,.55) !important;'\n      + '}'\n      + 'html,body{background:#04101f !important;color-scheme:dark}'\n      /* 仍隐藏的：左侧图标导航栏 / 右上角积分·会员·设置工具条 / 右下角悬浮「联系客服」 */\n      + 'aside.app-sidebar,.app-sidebar,.app-top-toolbar,.floating-customer-service{display:none !important}'\n      /* AI平台 工作区自带的「返回视频创作 + 标题」顶栏（视频创作 / 探店视频）整条去掉，主区撑满高度 */\n      + '.image-workspace-theme>header{display:none !important}'\n      + '.image-workspace-theme>main{height:100vh !important;max-height:100vh !important}'\n      /* 视频创作的「场景分类」栏保留，整栏用 flex order 挪到工作区最右边，分隔线换到左侧 */\n      + 'main>aside.video-workspace-preset-sidebar{border-color:rgba(120,180,255,.16) !important}'\n      + 'html:not(.theme-light) .image-workspace-theme main>aside.video-workspace-preset-sidebar.video-workspace-preset-sidebar{background:#0a2542 !important}'\n      + 'html:not(.theme-light) .image-workspace-theme main>aside.video-workspace-preset-sidebar.video-workspace-preset-sidebar>div:first-child{background:transparent !important;border-color:rgba(120,180,255,.14) !important}'\n      /* 去掉侧栏后工作区铺满，底色用主系统同一条深海军蓝渐变；各工作区自身的不透明黑底让位给渐变 */\n      + '.app-shell{background:linear-gradient(180deg,#0d2f56 0%,#0a2542 42%,#04101f 100%) fixed !important}'\n      + '.app-content{background:transparent !important;width:100% !important}'\n      + '.image-workspace-theme.ai-video-workspace,.video-workspace-theme.ai-video-workspace,'\n      + 'html:not(.theme-light) body .image-workspace-theme.ai-video-workspace,html:not(.theme-light) body .image-workspace-theme.video-workspace-theme{background:transparent !important}'\n      + '.digital-human-workspace-root{background:transparent !important}'\n      + '.digital-human-workspace-root .ws-tab-active{background:#2e7dff !important;color:#fff !important}'\n      + '.digital-human-workspace-root .dh-btn-outline{background:rgba(46,125,255,.10) !important;border-color:rgba(120,180,255,.28) !important;color:#d6e7fa !important}'\n      + '.digital-human-workspace-root .dh-btn-outline:hover:not(:disabled){background:rgba(46,125,255,.20) !important;border-color:rgba(120,180,255,.55) !important;color:#fff !important}'\n      + '.digital-human-workspace-root .dh-auto-mode-btn{background:rgba(46,125,255,.16) !important;border-color:rgba(46,125,255,.5) !important;color:#e8f1ff !important}'\n      + '::-webkit-scrollbar{width:8px;height:8px}'\n      + '::-webkit-scrollbar-thumb{background:rgba(120,180,255,.28);border-radius:8px}'\n      + '::-webkit-scrollbar-track{background:transparent}'\n    );\n    return parts.join('\\n');\n  }\n\n  function externalSheetCount() {\n    var n = 0;\n    for (var i = 0; i < document.styleSheets.length; i++) {\n      var sh = document.styleSheets[i];\n      if (sh.ownerNode && sh.ownerNode.id === STYLE_ID) continue;\n      n++;\n    }\n    return n;\n  }\n\n  var lastCss = '';\n  var lastSheetCount = -1;\n  function refresh(force) {\n    try {\n      var count = externalSheetCount();\n      if (!force && count === lastSheetCount && document.getElementById(STYLE_ID)) return;\n      var css = buildCss();\n      lastSheetCount = count;\n      if (css === lastCss && document.getElementById(STYLE_ID)) return;\n      lastCss = css;\n      var old = document.getElementById(STYLE_ID);\n      if (old) {\n        if (old.textContent !== css) old.textContent = css;\n      } else {\n        var st = document.createElement('style');\n        st.id = STYLE_ID;\n        st.textContent = css;\n        (document.head || document.documentElement).appendChild(st);\n      }\n    } catch (e) {}\n  }\n\n  window.__nbNavyTheme = { applied: true, apply: function () { refresh(true); } };\n  refresh(true);\n  try { document.addEventListener('DOMContentLoaded', function () { refresh(true); }); } catch (e) {}\n  try { window.addEventListener('load', function () { refresh(true); }); } catch (e) {}\n  [1200, 3500].forEach(function (ms) { setTimeout(function () { refresh(true); }, ms); });\n\n  /* 页面是 SPA：路由切换/懒加载可能把样式节点删掉或追加新样式表，定时检查（未变化不重建） */\n  try {\n    setInterval(function () {\n      if (!document.getElementById(STYLE_ID) || externalSheetCount() !== lastSheetCount) refresh(true);\n    }, 500);\n  } catch (e) {}\n  return _nbReady() ? 'nb-navy-ok' : '';\n})();\n";

/* AI平台 三个内嵌页共用同一套带内容哈希的 SPA 资源（cdn.quantv.com/site/models/front/assets/…）。
   源站只给 Cache-Control: max-age=300，过 5 分钟再进页面就要把所有资源逐个回源校验，慢网下首屏要等好几秒。
   文件名带内容哈希、内容一变文件名必变，所以这里改成长期强缓存：第二次以后进入数字人 / 探店 / 视频创作
   直接读本地磁盘缓存。入口 HTML 与接口不在这个路径下，保持原样。 */
function installGgaiAssetCache() {
  try {
    session.defaultSession.webRequest.onHeadersReceived(
      { urls: ["https://cdn.quantv.com/site/models/front/assets/*"] },
      (details, callback) => {
        try {
          const h = details.responseHeaders || {};
          for (const k of Object.keys(h)) {
            if (k.toLowerCase() === "cache-control") delete h[k];
          }
          h["Cache-Control"] = ["public, max-age=2592000, immutable"];
          callback({ responseHeaders: h });
        } catch (e) { callback({}); }
      }
    );
  } catch (e) {
    console.warn("[desktop-shell] 设置AI平台 资源缓存策略失败:", (e && e.message) || e);
  }
}

function startGgaiThemeWatch(target) {
  if (!target || target.isDestroyed()) return;
  /* 主题只往每个帧注入到「就绪」一次（done 记住 进程:路由|URL），之后不再每 200ms 把整段脚本丢进渲染进程。
     三个AI平台 页现在会在后台同时预热，若继续空转轮询，重复执行会和页面自己的启动脚本抢主线程。
     帧发生新的文档导航 / 加载完成时清空 done 重新注入（脚本自身幂等，重复发送 ggai-themed 宿主也只是重复移除 pending）。 */
  const done = new Set();
  const inflight = new Set();
  const tick = () => {
    if (!target || target.isDestroyed()) return;
    let frames = [];
    try { frames = target.webContents.mainFrame.framesInSubtree || []; } catch (e) { return; }
    for (const f of frames) {
      let u = "";
      try { u = f.url || ""; } catch (e) { continue; }
      if (!GGAI_FRAME_RE.test(u)) continue;
      let id = "";
      try { id = (f.processId || 0) + ":" + (f.routingId || 0); } catch (e) {}
      if (!id) continue;
      const key = id + "|" + u;
      if (done.has(key) || inflight.has(key)) continue;
      inflight.add(key);
      try {
        f.executeJavaScript(GGAI_THEME_JS, true).then((r) => {
          inflight.delete(key);
          if (r !== "nb-navy-ok" || done.has(key)) return;
          done.add(key);
          try {
            let p = "";
            try { p = new URL(u).pathname || ""; } catch (e) {}
            if (!target.isDestroyed() && target.webContents && !target.webContents.isDestroyed()) {
              target.webContents.send("ggai-themed", { url: u, path: p });
            }
          } catch (e) {}
        }).catch(() => { inflight.delete(key); });
      } catch (e) { inflight.delete(key); }
    }
  };
  const kick = () => { done.clear(); setTimeout(tick, 30); };
  setInterval(tick, 200);
  try {
    const wc = target.webContents;
    wc.on("did-start-navigation", (_e, _url, isInPlace) => { if (!isInPlace) done.clear(); });
    wc.on("did-frame-navigate", kick);
    wc.on("did-frame-finish-load", kick);
    wc.on("dom-ready", kick);
    wc.on("render-process-gone", () => { done.clear(); inflight.clear(); });
  } catch (e) {}
  tick();
}

async function createWindow(pane) {
  win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1120,
    minHeight: 700,
    show: false,
    backgroundColor: "#0b0e14",
    title: "红豆铺AI获客（本地桌面版）",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload 需要 require('electron') 以挂桥
    },
  });

  // 主窗 UI 的报错必须留痕：页面白屏时只看 loadURL 成功与否会误判「正常」，
  // renderer 里抛的异常只有这里能看到（worker 窗口已有「页面控制台」转发）。
  win.webContents.on("console-message", (_e, _level, message, line, sourceId) => {
    trace("主窗控制台:", String(message).slice(0, 400),
          "@", String(sourceId || "").split("/").pop() + ":" + line);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    trace("主窗渲染进程退出:", details.reason, details.exitCode);
  });
  /* 主窗整页重载（刷新 / 崩溃恢复 / 白屏重载）后前端路由归零：之前挂在窗口上的
     自动视图（实况大屏 / 账号登录弹窗）没人负责摘，会一直漂在所有页面上面盖住
     内容（2026-12-19 真机：预加载脚本没成功加载时，离开大屏的 detach 调用根本
     到不了壳，4 个实况小窗就一直浮在 IP 定位 / 方案库上）。重载一开始就统一摘回
     parking，由新页面按需重新挂载；同时把大屏激活态归零。 */
  win.webContents.on("did-start-navigation", (_e, _url, isInPlace, isMainFrame) => {
    if (isInPlace === true || isMainFrame === false) return;
    dashboardPageActive = false;
    let detached = 0;
    for (const entry of autoViews.values()) {
      if (!entry.attached) continue;
      try { detachAuto(entry); entry.__autoClosed = false; detached += 1; } catch (err) { /* ignore */ }
    }
    if (detached) diagLive("主窗重载，收起自动视图", detached);
  });

  await win.loadURL(pane ? UI_URL + "?pane=" + encodeURIComponent(pane) : UI_URL);
  win.show();

  /* 关窗只隐藏：常驻采集与排期不因为「看不见界面」而停。
     只有托盘「退出」/ before-quit 才放行真正的关闭。 */
  win.on("close", (e) => {
    if (isQuitting) return;
    e.preventDefault();
    win.hide();
    if (!trayBalloonShown) {
      trayBalloonShown = true;
      notifyUser("红豆铺AI获客 仍在后台运行",
        "采集与定时排期会继续执行。要完全退出，请右键托盘图标选择「退出」。");
    }
  });
  startBoundsLoop();
  startLiveFollow();
  startGgaiThemeWatch(win);
  // Login and dashboard now reuse the execution surface; no spare platform tab.

  /* 验证模式：--capture 截两张图（界面 / BrowserView 抖音页）后退出 */  if (process.argv.includes("--capture")) {
    const outDir = path.join(__dirname, "_verify");
    fs.mkdirSync(outDir, { recursive: true });
    const shot = async (wc, name) => {
      try {
        const img = await wc.capturePage();
        fs.writeFileSync(path.join(outDir, name), img.toPNG());
        console.info("[desktop-shell] 截图完成:", name);
      } catch (e) {
        console.warn("[desktop-shell] 截图失败:", name, e);
      }
    };
    await new Promise((r) => setTimeout(r, 6000));
    await shot(win.webContents, "1-ui.png");
    // 进入创作聚合页，让页面自己触发 open-creator-view → 主进程建 BrowserView
    const clicked = await win.webContents.executeJavaScript(
      `(() => { const all = [...document.querySelectorAll('*')].filter(e => e.textContent.trim() === '创作聚合' && e.children.length <= 1);` +
      ` const el = all[all.length - 1]; if (!el) return 'not-found';` +
      ` (el.closest('a,[role=button],li,.menu-item,div') || el).click(); return 'clicked'; })()`,
      true
    ).catch((e) => "err:" + e);
    console.info("[desktop-shell] 点击创作聚合:", clicked);
    await new Promise((r) => setTimeout(r, 5000));
    const key = activeKey.creator;
    console.info("[desktop-shell] creator 视图:", key, [...views.creator.keys()]);
    if (key && views.creator.get(key)) {
      await new Promise((r) => setTimeout(r, 9000));
      await shot(views.creator.get(key).view.webContents, "2-browserview-creator.png");
    } else {
      console.warn("[desktop-shell] 创作视图未创建（页面可能未触发 open-creator-view）");
    }
    app.quit();
    return;
  }

  win.on("closed", () => { win = null; });
}

/* 2026-12-10：Electron 33 的 senderFrame.url 在主窗带 query / 导航 / iframe
   时序下会指向子 frame 或为空，导致从评论获客页发起的真机启动被误判成「非法
   来源」，UI 上反复弹「请从桌面客户端的评论获客页面启动」。改用更稳定的
   webContents.getURL()（主 frame URL），senderFrame.url 仅作兜底。
   核心安全边界 sender===win.webContents 不变：只有注入 preload.js 的主窗
   才能调用本通道；其它窗口（线索来源 / 离线测试）都没有桌面桥。 */
function uiSourceOk(_event, channel) {
  if (!win || !_event || _event.sender !== win.webContents) return false;
  let url = '';
  try { url = String((_event.sender.getURL && _event.sender.getURL()) || ''); } catch (_) {}
  if (!url.startsWith(UI_URL)) {
    try { url = String((_event.senderFrame && _event.senderFrame.url) || ''); } catch (_) {}
  }
  if (!url.startsWith(UI_URL)) {
    trace('view-invoke 来源拒绝', channel, 'url=' + url.slice(0, 160));
    return false;
  }
  return true;
}

ipcMain.handle("desktop:view-invoke", (_event, channel, argsJson) => {
  if(channel==='open-profile-qr-directory') {
    if(!uiSourceOk(_event,'open-profile-qr-directory'))
      return {success:false,error:'请从桌面设置打开二维码目录'};
    const directory=require('./profile-qr').rootDirectory();
    fs.mkdirSync(directory,{recursive:true});
    return shell.openPath(directory).then(error=>{if(error)throw Error('二维码目录无法打开');return {success:true};});
  }
  if(channel === 'start-leadgen-real') {
    if(!uiSourceOk(_event,'start-leadgen-real'))
      return {success:false,error:'请从桌面客户端的评论获客页面启动'};
    return launchLeadgen(parseArgs(argsJson));
  }
  if(channel === 'start-comment-like-real') {
    if(!uiSourceOk(_event,'start-comment-like-real'))
      return {success:false,error:'请从桌面客户端的评论点赞页面启动'};
    return launchCommentLike(parseArgs(argsJson).taskId);
  }
  if(channel === 'sync-account-profiles') {
    if(!uiSourceOk(_event,'sync-account-profiles'))
      return {success:false,error:'请从桌面账号管理页面触发昵称同步'};
    const payload = parseArgs(argsJson) || {};
    const accountIds = Array.isArray(payload.accountIds) ? payload.accountIds.map(String) : [];
    return syncAllAccountProfiles(true, accountIds).then(async (summary) => {
      const result = await bridgeJson("/accounts/api/list");
      const wanted = new Set(accountIds);
      return {
        success: summary.success,
        synced: summary.synced,
        skipped: summary.skipped,
        accounts: (Array.isArray(result.items) ? result.items : [])
          .filter((account) => wanted.has(String(account.id))),
      };
    }).catch((error) => ({
      success: false,
      error: String((error && error.message) || error).slice(0, 160),
    }));
  }
  if(channel === 'ggai-my-works' || channel === 'ggai-download-work') {
    if(!uiSourceOk(_event, channel))
      return {success:false,error:'请从桌面客户端的作品发布页面操作'};
    const payload = parseArgs(argsJson) || {};
    if (channel === 'ggai-my-works') return ggaiWorks.listWorks(win, payload);
    return ggaiWorks.downloadWork(win, payload);
  }
  return handleViewChannel(String(channel || ""), argsJson);
});

app.whenReady().then(async () => {
  installExitMenu();
  installGgaiAssetCache();
  // 第二实例被锁挡住后，把已在运行的那个窗口唤到前台
  app.on("second-instance", () => { trace("收到第二实例启动：把已有主窗唤到前台"); showMainWindow(); });
  // 探测默认 session 是否有抖音登录 cookie，喂给分区绑定：
  // 有 → 存量账号继续绑默认分区（老登录态不丢）；没有 → 新账号各开独立分区。
  // cookies.get 是异步的，指令到达前通常已完成；未完成时按「有登录态」处理更安全。
  try {
    const all = await session.defaultSession.cookies.get({});
    setDefaultLoginHint(all.some((c) => /douyin\.com$/i.test(c.domain || "")));
  } catch (e) { /* 探测失败保持初始 hint=true，对存量更安全 */ }
  const boot = await ensureBackend();
  console.info("[desktop-shell] 桥接服务：", boot.started ? "已自动拉起" : boot.error ? "复用失败：" + boot.error : "已在运行");
  if (!boot.started && boot.error) {
    dialog.showErrorBox("红豆铺AI获客", "本地数据服务启动失败：\n" + boot.error + "\n\n可手动运行：python bridge.py start");
  }
  // 后端看门狗：运行期每 10s 探测一次桥接，掉线即自动补拉。
  // 壳此后端只保证「启动时在跑」；若后端进程中途意外退出（被误杀/异常崩溃），
  // 壳内整页数据源会静默失联，用户只能重启壳。看门狗把自愈收敛到 10s 内。
  let watchdogBusy = false;
  watchdogTimer = setInterval(async () => {
    if (watchdogBusy) return;
    watchdogBusy = true;
    try {
      if (!(await bridgeUp())) {
        console.warn("[desktop-shell] 看门狗：桥接掉线，自动补拉后端…");
        const reborn = await ensureBackend();
        console.info("[desktop-shell] 看门狗补拉：", reborn.started ? "成功" : reborn.error ? "失败：" + reborn.error : "无需（已在运行）");
      }
    } finally {
      watchdogBusy = false;
    }
  }, 10_000);
  // 允许手动停止看门狗（调试后端时避免反复拉起）：desktop 后端通道里置 backendWatchdog=off
  ipcMain.handle("desktop:watchdog", (_e, on) => {
    if (on === "off" && watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
    if (on === "on" && !watchdogTimer) { /* 简化：重开需重启壳 */ }
    return { watchdog: watchdogTimer ? "on" : "off" };
  });
  // 托盘先建：窗口一显示用户就可能点 X，那时必须已经有地方「接住」它。
  createTray();
  try {
    // 采集窗口全程不弹。需要人工过验证时，执行器不再把窗口怼到用户脸上，
    // 而是走这里发一条托盘气泡；用户看到再自己决定要不要打开采集窗口。
    require("./douyin_agent").onNotice((msg) => {
      console.warn("[desktop-shell] 执行器通知:", msg.title, msg.content);
      notifyUser(msg.title || "红豆铺AI获客", msg.content || "");
    });
  } catch (e) { /* 执行器未加载 */ }
  // 真机执行器必须在建窗**之前**拉起：
  // 以前它排在 await createWindow() 之后，建窗一旦抛错（BrowserView / 加载失败 /
  // 上一次异常退出留下的锁），整个 whenReady 回调就中断，执行器永远不启动——
  // 表现是「应用开着、后端却收不到任何 /desktop/command 轮询」，采集点了没反应。
  // 执行器只依赖后端 HTTP，不依赖窗口，先起它没有任何副作用。
  try {
    require("./douyin_agent").start();
  } catch (e) {
    console.warn("[desktop-shell] 执行器启动失败:", (e && e.message) || e);
  }
  try {
    await createWindow();
  } catch (e) {
    console.error("[desktop-shell] 建窗失败:", (e && e.stack) || e);
    dialog.showErrorBox("红豆铺AI获客", "界面加载失败：\n" + ((e && e.message) || e) +
      "\n\n后端与采集执行器仍在运行，可关闭后重新打开应用。");
  }
  startAccountProfileBatchSync();
  try { if (updater) updater.start(); } catch (e) {
    console.warn("[desktop-updater] 启动检查失败:", (e && e.message) || e);
  }
  // 系统设置：实况自动收起 + 缩放/静音/代理的运行期生效
  try {
    installBackgroundPreviewGuard();
    installSystemSettingsWatcher();
  } catch (e) {
    console.warn("[desktop-shell] 系统设置应用失败:", (e && e.message) || e);
  }

  // 验收用开关：SHELL_AUTO_QUIT_MS=N 时，N 毫秒后走一次**正常退出**路径。
  // 存在的意义：托盘点「退出」没法在自动化里点，但「退出必须收掉后端」这件事
  // 必须被真机验证过，否则孤儿后端会让排期空转一整夜。平时不设该变量，零影响。
  const autoQuitMs = parseInt(process.env.SHELL_AUTO_QUIT_MS || "0", 10);
  if (autoQuitMs > 0) {
    setTimeout(() => {
      console.info("[desktop-shell] 验收：自动触发正常退出");
      quitApp();
    }, autoQuitMs);
  }
});

app.on("window-all-closed", () => {
  // 常驻模式：关窗只是隐藏，进程要继续活着跑采集与排期。
  // 只有拿不到托盘（图标资源坏了等极端情况）才退回「关窗即退出」，
  // 否则会留下一个看不见、又杀不掉的僵尸进程。
  trace("window-all-closed", "tray=" + !!tray, "isQuitting=" + isQuitting);
  if (!tray) app.quit();
});

app.on("before-quit", () => {
  trace("before-quit 开始退出清理", "pid=" + process.pid);
  isQuitting = true;
  // 增量更新：若 asar 有变更，在退出阶段替换（此时主进程即将释放文件句柄），
  // 替换成功后 relaunch 让新主进程代码生效。pending 标记被消费后不会重复重启。
  let asarUpdated = false;
  try {
    if (patchUpdater && patchUpdater.hasPendingAsar()) {
      const r = patchUpdater.finalizeAsar();
      asarUpdated = !!(r && r.replaced);
      console.info("[patch-updater] finalizeAsar:", JSON.stringify(r));
    }
  } catch (e) { console.warn("[patch-updater] finalizeAsar 异常:", (e && e.message) || e); }

  try {
    require("./douyin_agent").stop();
  } catch (e) { /* 忽略 */ }
  // 后端跟着一起收：留孤儿后端会让排期在「没有执行器」的状态下空转到天亮。
  const killed = stopBackend();
  console.info("[desktop-shell] 退出：" + (killed ? "已停止后端" : "后端由外部启动，保留"));
  trace("before-quit 后端处理完成", killed ? "已停止后端" : "后端由外部启动，保留");
  if (tray) {
    try { tray.destroy(); } catch (e) { /* 忽略 */ }
    tray = null;
  }
  if (asarUpdated) {
    try { app.relaunch(); } catch (e) { console.warn("[patch-updater] relaunch 失败:", (e && e.message) || e); }
  }
});

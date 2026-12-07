const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { render } = require("./check_warmup_js");

const source = fs.readFileSync(path.resolve(__dirname, "../douyin_agent.js"), "utf8");
const scrollStart = source.indexOf("function sendWarmupAdvanceScroll(");
const scrollEnd = source.indexOf("\nasync function warmupWatch(", scrollStart);
const sendWarmupAdvanceScroll = Function(
  `${source.slice(scrollStart, scrollEnd)}; return sendWarmupAdvanceScroll;`
)();

async function runWarmup(deadline, {grid=false, frozen=false, stopAfterMs=0, scrolls=1,
  initialLive=false, switchDelayMs=0, arrowStuck=false, wheelMoves=false, verifyAfterClick=false,
  collectProb=0, shareProb=0, likeProb=100, rolls=[], receipt={like:"no-button"}, secondPlayerDelay=0,
  liveAfterFirst=false, secondIdDelay=0, keywords=[], persona=false, verdict=null, titles=[]}={}) {
  const code = render("WARMUP_JS")
    .replace("__SCROLLS__", String(scrolls))
    .replace("__DWELL__", "400")
    .replace("__LIKE_MAX__", "0")
    .replace("__LIKE_PROB__", String(likeProb))
    .replace("__COLLECT_PROB__", String(collectProb))
    .replace("__SHARE_PROB__", String(shareProb))
    .replace("__TITLE_KEYWORDS__", JSON.stringify(keywords))
    .replace("__HAS_PERSONA__", String(persona))
    .replace("__DEADLINE__", String(deadline));
  let currentId = initialLive ? null : "7400000000000000001";
  const started=Date.now();
  let now=started;
  let nextAt=Infinity;
  let enterLiveAt=Infinity;
  let idReadyAt=started;
  let playerReadyAt=started;
  let newId=7400000000000000001n;
  let verify=false;
  let playbackAt=started;
  const player={paused:false,readyState:4,duration:2,
    get currentTime(){return frozen?0:(now-playbackAt)/1000;},
    set currentTime(value){playbackAt=now-value*1000;},
    get ended(){return this.currentTime>=this.duration;}};
  const active={getAttribute:()=>now>=idReadyAt ? currentId : null,querySelector:selector=>
    selector==='video' ? (now>=playerReadyAt ? player : null) : {innerText:titles[Number(newId-7400000000000000001n)] || 'test'}};
  let switches=0;
  let wheels=0;
  const requests=[];
  const judgments=[];
  const liveCard={getBoundingClientRect:()=>({width:500,height:800,left:0,right:500,top:0,bottom:800})};
  const next={click(){
    switches++;
    if(verifyAfterClick) verify=true;
    if(liveAfterFirst && switches===1) enterLiveAt=now+switchDelayMs;
    else if(!arrowStuck) nextAt=now+switchDelayMs;
  }};
  const document = {
    body: { innerText: "" },
    querySelector(selector) {
      if (selector.includes('feed-active-video')) return grid || !currentId ? null : active;
      if (selector.includes('feed-live')) return !grid && !currentId ? {} : null;
      if (selector.includes('video-switch-next-arrow')) return next;
      if (selector.includes('captcha_container')) return verify ? {} : null;
      if (selector.startsWith("[data-e2e=\"video-desc\"]")) return { innerText: "test" };
      return null;
    },
    querySelectorAll(selector) {
      return selector.includes('feed-live') && !grid && !currentId ? [liveCard] : [];
    },
  };
  const window = { innerHeight: 800, innerWidth: 500 };
  const location = { href: "https://www.douyin.com/?recommend=1" };
  let lastRequest;
  let lastAction;
  function tick(callback, ms) {
    now+=ms;
    if(stopAfterMs && now-started>=stopAfterMs) window.__warmupStop=true;
    const request=window.__warmupSwitchRequest;
    if(!window.__warmupStop && request && request!==lastRequest) {
      lastRequest=request;
      if(request.strategy === "wheel") {
        wheels++;
        if(wheelMoves) nextAt=now+100;
      } else if(request.strategy === "next-arrow") {
        switches++;
        if(!arrowStuck) nextAt=now+switchDelayMs;
      } else if((request.strategy === "down" || request.strategy === "page-down") && wheelMoves) {
        nextAt=now+100;
      }
    }
    const action=window.__warmupActionRequest;
    if(action && action!==lastAction) {
      lastAction=action;
      requests.push({...action, at:now-playbackAt});
      if(receipt) action.result=receipt;
    }
    const judge=window.__warmupJudgeRequest;
    if(judge && !judge.done) {
      judgments.push(judge.videoId);
      judge.matched=verdict;
      judge.done=true;
    }
    if(now>=enterLiveAt) {
      currentId=null;
      enterLiveAt=Infinity;
    }
    if(now>=nextAt) {
      currentId=String(++newId);
      playbackAt=now;
      playerReadyAt=now+(newId===7400000000000000002n ? secondPlayerDelay : 0);
      idReadyAt=now+(newId===7400000000000000002n ? secondIdDelay : 0);
      nextAt=Infinity;
    }
    queueMicrotask(callback);
  }
  const math=Object.create(Math);
  math.random=()=>rolls.shift() ?? 0;
  const result=await new Function("document", "window", "location", "Date", "setTimeout", "Math",
    `return ${code}`)(document, window, location, {now:()=>now}, tick, math);
  return {...result,switches,wheels,requests,judgments};
}

test("warmup recovery scrolls down to advance the recommendation feed", () => {
  let input;
  sendWarmupAdvanceScroll({webContents:{sendInputEvent:event=>{input=event;}}},500,800);
  assert.equal(input.type,"mouseWheel");
  assert.equal(input.deltaY,576);
  assert.equal(input.wheelTicksY,4);
});

test("a delayed recommendation switch still lets warmup watch screen two", async () => {
  const result = await runWarmup(Date.now()+30000,{scrolls:2,switchDelayMs:3300});
  assert.equal(result.error,undefined);
  assert.equal(result.actions.length,2);
  assert.equal(result.wheels,0);
});

test("a new recommendation ID can arrive before the second player mounts", async () => {
  const result = await runWarmup(Date.now()+30000,{scrolls:2,secondPlayerDelay:1200});
  assert.equal(result.error,undefined);
  assert.deepEqual(result.actions.map(action=>action.videoId), ["7400000000000000001","7400000000000000002"]);
  assert.equal(result.wheels,0);
});

test("a recommendation without a player advances by arrow without consuming a watch", async () => {
  const result = await runWarmup(Date.now()+30000,{scrolls:2,secondPlayerDelay:Infinity,wheelMoves:true});
  assert.equal(result.error,undefined);
  assert.deepEqual(result.actions.map(action=>action.videoId), ["7400000000000000001","7400000000000000003"]);
  assert.equal(result.wheels,0);
  assert.equal(result.switches,3);
});

test("after a live card, use the shared leadgen recovery order and wait for the new player", async () => {
  const result = await runWarmup(Date.now()+30000,{
    scrolls:2,liveAfterFirst:true,wheelMoves:true,secondIdDelay:300,secondPlayerDelay:1800});
  assert.equal(result.error,undefined);
  assert.deepEqual(result.actions.map(action=>action.videoId), ["7400000000000000001","7400000000000000002"]);
  assert.equal(result.wheels,0);
  assert.equal(result.switches,3);
});

test("a stale recommendation arrow falls back to one scroll and verifies new videos", async () => {
  const result = await runWarmup(Date.now()+30000,{scrolls:2,arrowStuck:true,wheelMoves:true});
  assert.equal(result.error,undefined);
  assert.equal(new Set(result.actions.map(action=>action.videoId)).size,2);
  assert.equal(result.wheels,2);
});

test("a stuck feed exits with a bounded recovery and preserves the verified screen", async () => {
  const result = await runWarmup(Date.now()+30000,{scrolls:4,arrowStuck:true});
  assert.equal(result.actions.length,1);
  assert.equal(result.switches,1);
  assert.equal(result.wheels,1);
  assert.match(result.error,/滚动恢复后仍未确认/u);
});

test("a live card is skipped with the next arrow and is not counted as a video", async () => {
  const result = await runWarmup(Date.now()+30000,{initialLive:true,scrolls:1,wheelMoves:true});
  assert.equal(result.error,undefined);
  assert.equal(result.actions.length,1);
  assert.equal(result.wheels,0);
  assert.equal(result.switches,2, "the live card and watched video each use the visible arrow");
});

test("a stuck live card tries the full bounded recovery sequence, then exits", async () => {
  const result = await runWarmup(Date.now()+60000,{initialLive:true,arrowStuck:true,collectProb:100,shareProb:100});
  assert.equal(result.actions.length,0);
  assert.equal(result.switches,2);
  assert.equal(result.wheels,1);
  assert.equal(result.requests.length,0);
  assert.match(result.error,/退出直播、下一条、方向键和滚轮恢复/);
});

test("collect and copy draw independently and record only their own receipt", async () => {
  const result = await runWarmup(Date.now()+30000,{scrolls:2,collectProb:20,shareProb:20,
    likeProb:0,rolls:[0.10,0.50,0.50,0.10],receipt:{collection:"collected",linkCopy:"copied"}});
  assert.deepEqual(result.requests.map(r=>[r.collect,r.copy]), [[true,false],[false,true]]);
  assert.deepEqual(result.actions.map(a=>[a.collection,a.linkCopy]), [["collected",undefined],[undefined,"copied"]]);
});

test("a missing receipt never counts as a successful action", async () => {
  const result = await runWarmup(Date.now()+30000,{collectProb:100,shareProb:100,receipt:null});
  assert.equal(result.actions[0].collection,"unconfirmed");
  assert.equal(result.actions[0].linkCopy,"unconfirmed");
});

test("a verify screen stops the switch without issuing a scroll", async () => {
  const result = await runWarmup(Date.now()+30000,{arrowStuck:true,verifyAfterClick:true});
  assert.equal(result.actions.length,1);
  assert.equal(result.wheels,0);
  assert.match(result.error,/人工验证/u);
});

test("stopping during the switch wait prevents recovery scrolls", async () => {
  const result = await runWarmup(Date.now()+30000,{arrowStuck:true,stopAfterMs:900});
  assert.equal(result.stopped,true);
  assert.equal(result.switches,1);
  assert.equal(result.wheels,0);
});

test("reaching the deadline during a switch preserves the watched screen", async () => {
  const result = await runWarmup(Date.now()+2200,{scrolls:3,arrowStuck:true});
  assert.equal(result.error,undefined);
  assert.equal(result.actions.length,1);
  assert.equal(result.wheels,0);
});

test("offline warmup does not count an unverified in-feed like", async () => {
  const result = await runWarmup(Date.now() + 10000);
  assert.equal(result.liked, 0);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].like, "no-button");
});

test("keyword OR persona gates completion and the exact video receives the like roll", async () => {
  const options={scrolls:2,keywords:["coze"],persona:true,titles:["CoZe 工作流","第二条"],
    likeProb:20,rolls:[0.1,0.9],receipt:{like:"liked"},wheelMoves:true};
  const result=await runWarmup(Date.now()+30000,{...options,verdict:true});
  assert.equal(result.error,undefined);
  assert.deepEqual(result.judgments,["7400000000000000002"]);
  assert.deepEqual(result.actions.map(action=>action.like),["liked","skip-by-probability"]);
  assert.ok(result.actions.every(action=>action.watchComplete));
  assert.deepEqual(result.requests.map(request=>request.videoId),["7400000000000000001"]);
  assert.ok(result.requests[0].at>=2000);
  const rejected=await runWarmup(Date.now()+30000,{...options,verdict:false});
  assert.equal(rejected.filteredOut,1);
  assert.equal(rejected.actions.length,1);
  const unknown=await runWarmup(Date.now()+30000,{...options,verdict:null});
  assert.equal(unknown.judgeUnavailable,1);
  assert.equal(unknown.requests.length,1);
});

test("zero like percent produces no action request in normal browsing", async () => {
  const result=await runWarmup(Date.now()+10000,{likeProb:0});
  assert.equal(result.actions.length,1);
  assert.equal(result.requests.length,0);
});

test("offline warmup starts no new screen after deadline", async () => {
  const result = await runWarmup(Date.now() - 1);
  assert.equal(result.liked, 0);
  assert.deepEqual(result.actions, []);
});

test("grid autoplay and a frozen player never count as watched feed videos",async()=>{
  const grid=await runWarmup(Date.now()+30000,{grid:true});
  assert.equal(grid.actions.length,0);assert.match(grid.error,/推荐流/);
  // 单屏静帧只跳过、不算浏览、不整轮失败：后台窗口偶发自动播放被拒很常见，
  // 一屏没确认就中断整轮会让 2 分钟的养号在第 4 屏就死掉（真机连续撞上两次）。
  const frozen=await runWarmup(Date.now()+10000,{frozen:true});
  assert.equal(frozen.actions.length,0);
  assert.equal(frozen.liked,0);
  assert.equal(frozen.error,undefined);
});

test("three frozen screens in a row stop the round instead of looping forever",async()=>{
  const r=await runWarmup(Date.now()+60000,{frozen:true,scrolls:3});
  assert.equal(r.actions.length,0);
  assert.equal(r.liked,0);
  assert.match(String(r.error||""),/连续 3 屏/);
});

test('stop during dwell or opening starts no further video and records no false watch', async()=>{
  for(const grid of [false,true]) {
    const began=Date.now();
    const result=await runWarmup(Date.now()+30000,{grid,stopAfterMs:40});
    assert.equal(result.stopped,true);
    assert.equal(result.actions.length,0);
    assert.equal(result.switches,0);
    assert.ok(Date.now()-began<1000,'停止不应等到停留或加载时长用完');
  }
});

test("comment extractor stays syntactically valid after template evaluation",()=>{
  // 2026-11-16 真机：COMMENT_EXTRACT_JS 里 publishedText 被 const 声明两次，
  // 整段注入脚本 SyntaxError，表现是「评论一条读不到 / Script failed to execute」，
  // 而当时没有任何测试会去求值这个模板。这里补上：模板求值后必须是合法 JS。
  const code=render("COMMENT_EXTRACT_JS")
    .replace(/__COMMENT_WINDOW_MINUTES__/g,"0")
    .replace(/__EXPAND_SUB_COMMENTS__/g,"false");
  assert.doesNotThrow(()=>new Function("return "+code));
});

test("comment browsing restores the standalone video page position",()=>{
  const code=render("COMMENT_EXTRACT_JS")
    .replace(/__COMMENT_WINDOW_MINUTES__/g,"0")
    .replace(/__EXPAND_SUB_COMMENTS__/g,"false")
    .replace(/__COMMENT_SCROLL_ROUNDS__/g,"6")
    .replace(/__COMMENT_LIMIT__/g,"40")
    .replace(/__COMMENT_EXTRACT_CAP__/g,"40");
  assert.match(code,/const videoTop = scroller \? scroller\.scrollTop : 0;/);
  assert.match(code,/const restoreTop = wideLayout \? videoTop : commentTop;/);
  assert.match(code,/scroller\.scrollTop = restoreTop/);
});

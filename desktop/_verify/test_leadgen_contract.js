const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),vm=require('node:vm');
const live=require('../live-platform'),{createLeadgenLauncher}=require('../leadgen-launcher');
const video='https://www.douyin.com/video/7400000000000000001';
const other='https://www.douyin.com/video/7400000000000000002';
function sign(scope,action){
  const cmd={...action,accountId:scope.accountId,leadgenTaskId:scope.leadgenTaskId,scopeId:scope.scopeId,deadlineAt:Date.now()+60000};
  const fields=['type','accountId','leadgenTaskId','videoUrl','commentId','text','scopeId','deadlineAt'];
  if(cmd.type==='like-comment')fields.push('commentAuthor');
  if(['reply-comment','send-dm'].includes(cmd.type))fields.push('commentAuthor','recipientId');
  cmd.acceptanceSignature=crypto.createHmac('sha256',scope.secret).update(JSON.stringify(fields.map(k=>String(cmd[k]||'')))).digest('hex');
  return cmd;
}
test('each approved target has its own durable attempt; changing exact text is rejected',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leadgen-targets-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const actions=[video,other].map((videoUrl,i)=>({type:'post-comment',videoUrl,text:'已核对的测试评论正文'+i}));
  const scope={secret:'x'.repeat(40),scopeId:'plan',accountId:'a',leadgenTaskId:'t',nickname:'账号',
    expiresAt:Date.now()/1000+60,actions:{'post-comment':2},videoUrls:[video,other],reviewedActions:actions};
  const file=path.join(dir,'approved.json');fs.writeFileSync(file,JSON.stringify(scope));
  for(const action of actions){
    const cmd=sign(scope,action),approved=live.scopeFor(cmd,file);
    assert.ok(approved);
    assert.ok(live.claimAttempt(approved,cmd.type,cmd));
    assert.equal(live.claimAttempt(live.scopeFor(cmd,file),cmd.type,cmd),false);
    assert.equal(live.scopeFor(sign(scope,{...action,text:'没有确认的替代正文'}),file),null);
  }
});
test('stream scope signs runtime-discovered targets and consumes each target once',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leadgen-stream-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const scope={mode:'stream',secret:'x'.repeat(40),scopeId:'stream',accountId:'a',leadgenTaskId:'t',nickname:'账号',
    expiresAt:Date.now()/1000+60,actions:{'post-comment':2},interactionLimit:2,videoUrls:['*']};
  const file=path.join(dir,'stream.json');fs.writeFileSync(file,JSON.stringify(scope));
  const action={type:'post-comment',videoUrl:video,text:'按视频和讨论区生成的测试评论'};
  const cmd=sign(scope,action),authorized=live.scopeFor(cmd,file);
  assert.ok(authorized);assert.ok(live.claimAttempt(authorized,cmd.type,cmd));
  assert.equal(live.claimAttempt(live.scopeFor(cmd,file),cmd.type,cmd),false);
  const next=sign(scope,{...action,videoUrl:other,text:'另一条评论'});
  assert.ok(live.claimAttempt(live.scopeFor(next,file),next.type,next));
  const over=sign(scope,{...action,videoUrl:'https://www.douyin.com/video/7400000000000000003',text:'超出上限'});
  assert.equal(live.claimAttempt(live.scopeFor(over,file),over.type,over),false);
});
test('per-account scope routing keeps both accounts and dedicated comment-like scope isolated',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leadgen-accounts-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const previous=process.env.LEADS_LEADGEN_SCOPE_DIR;process.env.LEADS_LEADGEN_SCOPE_DIR=dir;
  t.after(()=>{if(previous===undefined)delete process.env.LEADS_LEADGEN_SCOPE_DIR;else process.env.LEADS_LEADGEN_SCOPE_DIR=previous;});
  const commands=[];
  for(const account of ['a','b']){
    const action={type:'post-comment',videoUrl:video,text:'已确认的单条测试正文'};
    const scope={secret:'x'.repeat(40),scopeId:account,accountId:account,leadgenTaskId:'t',nickname:'测试账号',
      expiresAt:Date.now()/1000+60,actions:{'post-comment':1},videoUrls:[video],reviewedActions:[action]};
    fs.writeFileSync(path.join(dir,crypto.createHash('sha256').update(account).digest('hex')+'.json'),JSON.stringify(scope));
    commands.push(sign(scope,action));
  }
  assert.ok(commands.every(cmd=>live.scopeFor(cmd)));
  assert.equal(live.scopeFor({...commands[0],accountId:'b'}),null);
});
test('an unrelated running account does not block preparing another account',async()=>{
  const payload={taskId:'run',accountId:'b'};
  const start=createLeadgenLauncher({runtime:async()=>({busy:true,active:[{accountId:'a'}]}),
    prepare:async()=>({success:true,payload,scopeFile:'file'}),
    activate:async()=>{},start:async()=>({success:true})});
  assert.equal((await start(payload)).success,true);
});
test('invalid configuration and old desktop never reach native preview or start',async()=>{
  for(const version of [undefined,2,3,4]){
    const calls=[];
    const window={ipcRenderer:{invoke(){}},location:{search:''},localStorage:{getItem:()=>null},
      __DESKTOP_SHELL__:true,__desktopShell:{leadgenReal:true,leadgenPlanVersion:version,
        viewInvoke:()=>{throw Error('must not prepare or send');}}};
    const fetch=async url=>{calls.push(url);return {ok:true,json:async()=>({success:true,
      data:{success:false,errors:['互动上限无效']}})};};
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../../ui/live-bridge.js'),'utf8'),
      {window,fetch,URLSearchParams,Map,Set,console:{info(){},warn(){}}});
    const result=await window.ipcRenderer.invoke('start-task',{taskMode:'interaction',taskId:'t',accountId:'a'});
    assert.equal(result.success,false);
    assert.equal(calls.length,version===4?1:0);
  }
});
test('video main comment bridge displays the public video ID parsed from its URL',async()=>{
  const window={ipcRenderer:{invoke(){}},location:{search:''},localStorage:{getItem:()=>null}};
  const fetch=async()=>({ok:true,json:async()=>({success:true,data:{success:true,items:[
    {videoKey:'opaque-hash',videoUrl:video,videoTitle:'作品标题'},
    {videoKey:'opaque-hash-2',videoUrl:'https://www.douyin.com/video/7400000000000000002?from=test'}
  ]}})});
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../../ui/live-bridge.js'),'utf8'),
    {window,fetch,URLSearchParams,Map,Set,console:{info(){},warn(){}}});
  const result=await window.ipcRenderer.invoke('get-video-main-comments',{page:1,pageSize:20});
  assert.equal(result.items[0].videoId,'7400000000000000001');
  assert.equal(result.items[0].title,'作品标题');
  assert.equal(result.items[1].videoId,'7400000000000000002');
});
test('history video bridge maps saved publish timestamps to the table contract',async()=>{
  const window={ipcRenderer:{invoke(){}},location:{search:''},localStorage:{getItem:()=>null}};
  const fetch=async()=>({ok:true,json:async()=>({success:true,data:{success:true,total:2,items:[
    {title:'绝对时间',createTime:'2026-11-21T10:30:00+08:00',publishedText:'昨天'},
    {title:'平台原文',createTime:'',publishedText:'3天前'}
  ]}})});
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../../ui/live-bridge.js'),'utf8'),
    {window,fetch,URLSearchParams,Map,Set,console:{info(){},warn(){}}});
  const result=await window.ipcRenderer.invoke('get-processed-videos-page',{page:1,pageSize:20});
  assert.equal(result.items[0].publishTimeMs,Date.parse('2026-11-21T10:30:00+08:00'));
  assert.equal(result.items[0].publishTimeText,'昨天');
  assert.equal(result.items[1].publishTimeMs,0);
  assert.equal(result.items[1].publishTimeText,'3天前');
});
test('history video publish-time renderer never labels platform publish text as collection time',()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../../ui/assets/videoHistoryPublishTime-BzXcbCh7.js'),'utf8')
    .replace('export{u as f};','module.exports=u;');
  const module={exports:null};
  vm.runInNewContext(source,{module,Date,Number,String});
  assert.equal(module.exports({publishTimeMs:0,publishTimeText:'3天前'}),'3天前');
  assert.equal(module.exports({publishTimeMs:0,publishTimeText:''}),'未获取');
  assert.equal(module.exports({publishTimeMs:Date.parse('2026-11-21T10:30:00+08:00')}),'2026-11-21 10:30');
});
test('actual frontend keyword parser and serializer retain separators and quoted phrases',()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../../ui/assets/index-1pPBwPwk.js'),'utf8');
  const context=vm.createContext({});
  vm.runInContext(source.slice(source.indexOf('function Rc('),source.indexOf('function CW('))+
    source.slice(source.indexOf('function Bx('),source.indexOf('function OW(')),context);
  assert.equal(JSON.stringify(context.Rc('智能体、工作流；开发;咨询，智能体')),JSON.stringify(['智能体','工作流','开发','咨询']));
  const serialized=context.Fx({keywordSyntax:'quoted',accountKeywords:{a:'"AI agent",工作流'}},'a');
  assert.equal(serialized,'"AI agent"，工作流');
  assert.equal(JSON.stringify(context.Bx(serialized,'quoted')),JSON.stringify(['AI agent','工作流']));
  assert.equal(JSON.stringify(context.Bx('"AI agent"、工作流；开发;咨询','quoted')),JSON.stringify(['AI agent','工作流','开发','咨询']));
});
test('read-only video probes reject a different video, login wall and verification',()=>{
  const {VIDEO_METADATA_JS,verifiedPage,parseCompactPublishDate}=require('../leadgen-read');
  assert.doesNotThrow(()=>new Function('return '+VIDEO_METADATA_JS));
  assert.equal(parseCompactPublishDate('作品标题 - 作者于20261029发布在抖音，已经收获了581万赞'),'2026-10-29');
  assert.equal(parseCompactPublishDate('发布于20261122在抖音'),'2026-11-22');
  assert.equal(parseCompactPublishDate('于20261340发布在抖音'),'');
  assert.equal(parseCompactPublishDate('视频描述里提到20261029'),'');
  assert.ok(verifiedPage({url:video},video));
  assert.equal(verifiedPage({url:other},video),false);
  assert.equal(verifiedPage({url:video,verify:true},video),false);
  assert.equal(verifiedPage({url:video,loginWall:true},video),false);
  // 详情浮层点「下一个」不改地址：只认画面里正在播的那条（videoId），地址只是兜底
  assert.ok(verifiedPage({url:'https://www.douyin.com/search/AI?type=video',videoId:'7400000000000000001'},video));
  assert.equal(verifiedPage({url:video,videoId:'7400000000000000002'},video),false);
});

test('playback targets the visible middle video and never the retained previous video',async()=>{
  const reader=require('../leadgen-read');
  let firstPlays=0,targetPlays=0;
  const panel={className:'video_7400000000000000001',getAttribute:()=>null};
  const first={getBoundingClientRect:()=>({left:0,top:-900,width:1000,height:850}),play:async()=>{firstPlays++;}};
  const current={parentElement:panel,paused:true,readyState:4,
    getBoundingClientRect:()=>({left:0,top:0,width:1000,height:850}),play:async()=>{targetPlays++;}};
  const document={title:'抖音',querySelectorAll:s=>s==='video'?[first,current]:[],querySelector:()=>null};
  const context={document,window:{innerHeight:900,innerWidth:1280},location:{href:video,pathname:'/video/7400000000000000001'}};
  assert.equal((await vm.runInNewContext(reader.playVideoScript(video),context)).ok,true);
  assert.equal(targetPlays,1);assert.equal(firstPlays,0);
  assert.equal((await vm.runInNewContext(reader.playVideoScript(other),context)).ok,false);
  assert.equal(targetPlays,1);
});

test('playback recovers a paused or ended target with bounded attempts and verifies advancing time',async()=>{
  const reader=require('../leadgen-read');
  for(const mode of ['paused','ended','buffering','frozen','wrong-video','verify','stop']){
    let now=0,plays=0,clock=0,paused=true;
    const read=()=>({url:video,videoId:mode==='wrong-video'?'7400000000000000002':'7400000000000000001',
      title:'离线视频',playing:!paused,currentTime:clock,ended:mode==='ended'&&paused,verify:mode==='verify'});
    const io={now:()=>now,stopped:()=>mode==='stop',sleep:async ms=>{now+=ms;if(!paused&&mode!=='frozen')clock+=ms/1000;},
      evaluate:async script=>{if(script===reader.VIDEO_METADATA_JS)return read();
        assert.equal(script,reader.playVideoScript(video));plays++;paused=mode==='buffering'&&plays<2;return {ok:true};}};
    const result=await reader.watchVideoPlayback(io,video,2);
    assert.equal(result.ok,['paused','ended','buffering'].includes(mode),mode);
    assert.ok(plays<=3,mode);
    if(['wrong-video','verify','stop'].includes(mode))assert.equal(plays,0,mode);
    if(mode==='frozen')assert.equal(result.code,'video_playback_unconfirmed');
    assert.ok(now<15000,mode);
  }
});

test('target video that ends mid-stay counts as watched even when the search feed auto-advances',async()=>{
  const reader=require('../leadgen-read');
  // 2026-12-27 真机：停留时长比视频长时，视频播完抖音搜索浮层自动播下一条，
  // 之前立刻判「未能核对目标视频」并把整条视频跳过。现在已播到片尾即视为停留完成。
  let now=0,clock=0,advanced=false;
  const io={now:()=>now,stopped:()=>false,
    sleep:async ms=>{now+=ms;if(!advanced)clock+=ms/1000;if(clock>=1)advanced=true;},
    evaluate:async script=>{
      if(script!==reader.VIDEO_METADATA_JS)return {ok:true};
      return advanced
        ? {url:'https://www.douyin.com/search/x?type=video',videoId:'7400000000000000009',
           title:'下一条推荐',playing:true,currentTime:0.2,duration:30,ended:false}
        : {url:'https://www.douyin.com/search/x?type=video',videoId:'7400000000000000001',
           title:'目标视频',playing:true,currentTime:clock,duration:1,ended:false};
    }};
  const result=await reader.watchVideoPlayback(io,video,3);
  assert.equal(result.ok,true);
  assert.equal(result.diag.autoAdvanced,true);
  assert.ok(result.diag.watchedSeconds>=1);
});

test('metadata probe pins the visible target video to loop so it cannot auto-advance mid-stay',()=>{
  const {VIDEO_METADATA_JS}=require('../leadgen-read');
  const panel={className:'video_7400000000000000001',getAttribute:()=>null,querySelector:()=>null,querySelectorAll:()=>[]};
  const stage={parentElement:panel,loop:false,paused:false,readyState:4,currentTime:1,duration:20,
    getBoundingClientRect:()=>({left:0,top:0,width:1000,height:850})};
  const document={title:'抖音',querySelectorAll:s=>s==='video'?[stage]:[],querySelector:()=>null};
  vm.runInNewContext(VIDEO_METADATA_JS,{document,window:{innerHeight:900,innerWidth:1280},
    location:{href:video,pathname:'/video/7400000000000000001'},URL,Number,Array,Math,String});
  assert.equal(stage.loop,true);
});

test('video playback waits in place for manual verification and resumes the remaining watch',async()=>{
  const reader=require('../leadgen-read');
  let now=0,clock=0,reads=0,verificationWaits=0;
  const result=await reader.watchVideoPlayback({
    now:()=>now,stopped:()=>false,
    sleep:async ms=>{now+=ms;clock+=ms/1000;},
    waitForVerification:async()=>{
      verificationWaits++;
      return {ok:true,item:{url:video,videoId:'7400000000000000001',title:'离线视频',
        playing:true,currentTime:clock,verify:false}};
    },
    evaluate:async script=>{
      assert.equal(script,reader.VIDEO_METADATA_JS);
      reads++;
      return reads===1
        ? {url:video,videoId:'7400000000000000001',title:'离线视频',verify:true}
        : {url:video,videoId:'7400000000000000001',title:'离线视频',
          playing:true,currentTime:clock,verify:false};
    }},video,1);
  assert.equal(result.ok,true);
  assert.equal(verificationWaits,1);
  assert.equal(reads,2);
  assert.equal(now,1000);
});

test('empty visible comment panel is a valid opened state, not a failed toggle',()=>{
  const {COMMENT_OPEN_JS}=require('../leadgen-read');
  const list={innerText:'',getBoundingClientRect:()=>({left:900,top:50,width:300,height:500,right:1200,bottom:550})};
  const document={querySelector:selector=>selector==='[data-e2e="comment-list"]'?list:null,
    querySelectorAll:()=>[],title:'抖音'};
  const result=vm.runInNewContext(COMMENT_OPEN_JS,{document,window:{innerHeight:800,innerWidth:1280},
    location:{pathname:'/video/7400000000000000001',hostname:'www.douyin.com'},String,Array,Math});
  assert.equal(result.open,true);
  assert.equal(result.empty,true);
  assert.equal(result.items,0);
  const textOnlyDocument={innerText:'评论\n全部评论(0)\n暂无评论',querySelector:()=>null,querySelectorAll:()=>[]};
  const textOnly=vm.runInNewContext(COMMENT_OPEN_JS,{document:textOnlyDocument,
    window:{innerHeight:800,innerWidth:1280},location:{pathname:'/video/7400000000000000001',hostname:'www.douyin.com'},
    String,Array,Math});
  assert.equal(textOnly.open,true,'explicit zero-comment empty state is recognized without comment items');
  assert.equal(textOnly.empty,true);
});

test('video metadata probe extracts Chinese publish dates from the info panel',()=>{
  const {VIDEO_METADATA_JS}=require('../leadgen-read');
  const document={title:'抖音',querySelectorAll:()=>[],querySelector:selector=>
    selector==='[data-e2e="video-info"]'?{innerText:'作品信息 10月24日'}:null};
  const result=vm.runInNewContext(VIDEO_METADATA_JS,{document,window:{innerHeight:900},
    location:{href:video,pathname:'/video/7400000000000000001'},URL,Number,Array,Math,String});
  assert.equal(result.publishedText,'10月24日');
});

test('video metadata probe parses Douyin compact published-date wording',()=>{
  const {VIDEO_METADATA_JS}=require('../leadgen-read');
  const document={title:'半分静.于20261029发布在抖音，已经收获了581.4万个喜欢',
    querySelectorAll:()=>[],querySelector:()=>null};
  const result=vm.runInNewContext(VIDEO_METADATA_JS,{document,window:{innerHeight:900},
    location:{href:video,pathname:'/video/7400000000000000001'},URL,Number,Array,Math,String});
  assert.equal(result.publishedText,'2026-10-29');
});

test('video metadata does not mistake a date in the caption for publish time',()=>{
  const {VIDEO_METADATA_JS}=require('../leadgen-read');
  const caption={innerText:'纪念 2020-01-01 的那一天',textContent:'纪念 2020-01-01 的那一天'};
  const document={title:'抖音',querySelectorAll:()=>[],querySelector:selector=>
    selector==='[data-e2e="video-desc"]'?caption:null};
  const result=vm.runInNewContext(VIDEO_METADATA_JS,{document,window:{innerHeight:900},
    location:{href:video,pathname:'/video/7400000000000000001'},URL,Number,Array,Math,String});
  assert.equal(result.description,caption.innerText);
  assert.equal(result.publishedText,'');
});

test('video state recognizes a visible ad badge outside the player panel text',()=>{
  const {VIDEO_STATE_JS}=require('../leadgen-read');
  const info={innerText:'@火山引擎 · 4天前 广告',getBoundingClientRect:()=>({left:850,top:100,width:300,height:24,bottom:124})};
  const panel={className:'video_7400000000000000001',parentElement:null,
    getAttribute:()=>null,querySelector:selector=>selector==='[data-e2e="video-info"]'?info:null,
    querySelectorAll:()=>[]};
  const video={parentElement:panel,getBoundingClientRect:()=>({left:200,top:60,width:500,height:700})};
  const document={querySelectorAll:selector=>selector==='video'?[video]:
      selector==='[data-e2e="video-info"]'?[info]:[],
    querySelector:()=>null};
  const result=vm.runInNewContext(VIDEO_STATE_JS,{document,window:{innerHeight:900,innerWidth:1280},
    location:{href:'https://www.douyin.com/video/7400000000000000001',pathname:'/video/7400000000000000001',hostname:'www.douyin.com'},
    String,Array,Math});
  assert.equal(result.isAd,true);
});

test('video state recognizes a Douyin promo card without inspecting video frames',()=>{
  const {VIDEO_STATE_JS}=require('../leadgen-read');
  const panel={className:'video_7400000000000000001',innerText:'已有999+用户咨询预约 深圳卖房新方式，快速卖房，不压价！ 查看详情',
    parentElement:null,getAttribute:()=>null,querySelector:()=>null,querySelectorAll:()=>[]};
  const video={parentElement:panel,getBoundingClientRect:()=>({left:200,top:60,width:500,height:700})};
  const document={querySelectorAll:selector=>selector==='video'?[video]:[],querySelector:()=>null};
  const result=vm.runInNewContext(VIDEO_STATE_JS,{document,window:{innerHeight:900,innerWidth:1280},
    location:{href:'https://www.douyin.com/video/7400000000000000001',pathname:'/video/7400000000000000001',hostname:'www.douyin.com'},
    String,Array,Math});
  assert.equal(result.isAd,true);
});

test('video state does not mistake a live feed card for the stale video URL',()=>{
  const {VIDEO_STATE_JS}=require('../leadgen-read');
  const staleId='7400000000000000001';
  const activeFeed={getAttribute:name=>name==='data-e2e-vid'?staleId:null};
  const liveFeed={getBoundingClientRect:()=>({left:200,top:60,right:900,bottom:760,width:700,height:700})};
  const player={className:'video_'+staleId,getBoundingClientRect:liveFeed.getBoundingClientRect,querySelector:()=>null};
  const document={title:'抖音',innerText:'直播中',
    querySelector:selector=>selector==='[data-e2e="feed-active-video"]'?activeFeed:
      selector==='[data-e2e="feed-live"]'?liveFeed:null,
    querySelectorAll:selector=>selector==='[data-e2e="feed-live"]'?[liveFeed]:selector==='video'?[player]:[]};
  const page={document,window:{innerHeight:900,innerWidth:1280},
    location:{href:'https://www.douyin.com/video/7400000000000000001',
      pathname:'/video/7400000000000000001',hostname:'www.douyin.com'},String,Array};
  const result=vm.runInNewContext(VIDEO_STATE_JS,page);
  assert.equal(result.id,'');
  assert.equal(result.domId,staleId,'The adjacent player can still expose the previous video ID');
  assert.equal(result.liveFeed,true);
  assert.equal(result.immersiveFeed,true);
  liveFeed.getBoundingClientRect=()=>({left:200,top:850,right:900,bottom:1550,width:700,height:700});
  assert.equal(vm.runInNewContext(VIDEO_STATE_JS,page).id,staleId,'A neighboring live card does not block the current video');
});

test('next video uses the feed arrow again when the first advance lands on a live card',async()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../douyin_agent.js'),'utf8');
  const next=source.slice(source.indexOf('async function nextVideo(cmd)'),source.indexOf('async function openVideo(cmd)'));
  const {VIDEO_STATE_JS,COMMENT_OPEN_JS,CLICK_FEED_NEXT_JS}=require('../leadgen-read');
  const feedUrl='https://www.douyin.com/?recommend=1';
  const beforeId='7400000000000000001', afterId='7400000000000000002';
  const view={webContents:{sendInputEvent(){throw Error('The player arrow should move the feed');}}};
  let arrowClicks=0, stateReads=0;
  const result=await vm.runInNewContext(next+'\nnextVideo({feedRecovery:true})',{
    require:()=>({VIDEO_STATE_JS,COMMENT_OPEN_JS}),
    CLICK_FEED_NEXT_JS,
    withView:(_delay,run)=>run(view),
    liveViews:new Set([view]),
    setTimeout:done=>done(),
    evaluate:async(_view,script)=>{
      if(script===VIDEO_STATE_JS){
        stateReads++;
        if(arrowClicks===0)return {id:beforeId,url:feedUrl,immersiveFeed:true,hasArrow:true};
        if(arrowClicks===1)return {id:'',url:feedUrl,immersiveFeed:true,liveFeed:true,hasArrow:true};
        return {id:afterId,url:feedUrl,immersiveFeed:true,hasArrow:true,title:'下一条视频'};
      }
      if(script===COMMENT_OPEN_JS)return {open:false};
      arrowClicks++;
      return true;
    }
  });
  assert.equal(result.videoId,afterId);
  assert.equal(arrowClicks,2);
  assert.ok(stateReads<10,'Live cards enter recovery as soon as the page recognizes them');
});

test('search recovery cannot open a detail URL',()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../douyin_agent.js'),'utf8');
  const openStart=source.indexOf('async function openVideo(cmd)');
  const openEnd=source.indexOf('async function inspectLeadgenVideo(cmd)',openStart);
  const open=source.slice(openStart,openEnd);
  assert.match(open,/if \(cmd\.preserveSearch\)[\s\S]*未打开视频详情地址[\s\S]*按地址打开/);
});

test('live dashboard bottom bar localizes actions and separates task total time from phase timing',async()=>{
  let listener,tick,status,clock=0,stylesheet;
  const element=()=>({dataset:{},children:[],isConnected:true,className:'',
    classList:{contains:()=>false},setAttribute(){},
    appendChild(child){this.children.push(child);if(child.className==='task-countdown-status')status=child;},
    insertAdjacentElement(_where,child){status=child;},
    get textContent(){return this._textContent!==undefined?this._textContent:this.children.map(child=>child.textContent||'').join('');},
    set textContent(value){this._textContent=String(value);}});
  const sidebar=element();
  const container=element();
  container.parentElement=sidebar;
  container.classList.contains=name=>name==='sidebar-body';
  const document={head:{appendChild(node){stylesheet=node.textContent;}},documentElement:{},
    createElement:element,querySelectorAll:()=>[container]};
  const window={addEventListener:(_name,callback)=>{listener=callback;},
    setInterval:callback=>{tick=callback;return 1;},clearInterval(){}};
  class MutationObserver{observe(){}}
  class FakeDate extends Date{static now(){return clock;}}
  const formatter = fs.readFileSync(path.resolve(__dirname,'../../ui/assets/LeadgenLogText.js'));
  const {localizeLeadgenLog} = await import('data:text/javascript;base64,' + formatter.toString('base64'));
  const countdown = fs.readFileSync(path.resolve(__dirname,'../../ui/task-countdown.js'),'utf8');
  vm.runInNewContext(countdown.replace(/^import [^\n]*\n/m,''),
    {document,window,MutationObserver,Map,WeakMap,Date:FakeDate,String,Math,Number,localizeLeadgenLog});
  clock=1000;
  listener({detail:{channel:'entity-leadgen-task-event',payload:{type:'started',taskId:'task-record',
    runTaskId:'run',startedAt:clock,ts:clock}}});
  assert.equal(status.dataset.active,'true');
  assert.ok(sidebar.children.includes(status),'countdown is a sibling below the scrolling log');
  assert.match(stylesheet,/background:var\(--card-30/);
  assert.match(stylesheet,/color:var\(--text-secondary/);
  assert.match(stylesheet,/\.task-countdown-status\[data-active=false\]\{display:none\}/);
  assert.match(stylesheet,/\.task-countdown-next\{[^}]*white-space:normal/);
  assert.doesNotMatch(stylesheet,/\.task-countdown-next\{[^}]*text-overflow:ellipsis/);
  assert.match(status.textContent,/任务总时长00:00:00本阶段已耗时00:00/);
  clock=6000;
  tick();
  assert.match(status.textContent,/任务总时长00:00:05本阶段已耗时00:05/);
  listener({detail:{channel:'automation-data',payload:{type:'current-action',taskId:'run',payload:{
    action:'正在执行视频互动：reply-comment'}}}});
  assert.match(status.textContent,/正在执行视频互动：回复评论/);
  clock=7000;
  tick();
  assert.match(status.textContent,/任务总时长00:00:06本阶段已耗时00:01/);
  listener({detail:{channel:'automation-data',payload:{type:'countdown',taskId:'run',payload:{
    active:true,startedAt:1000,action:'当前视频停留结束后浏览评论区',remainingSeconds:15,paused:false}}}});
  assert.match(status.textContent,/正在浏览视频 · 下一步：读取评论.*剩余倒计时15 秒/);
  clock=8000;
  tick();
  assert.match(status.textContent,/任务总时长00:00:07剩余倒计时14 秒/);
  listener({detail:{channel:'automation-data',payload:{type:'countdown',taskId:'run',payload:{
    active:true,startedAt:1000,action:'执行下一项互动操作',remainingSeconds:9,paused:false}}}});
  assert.match(status.textContent,/互动间隔等待 · 下一步：执行下一项互动.*剩余倒计时9 秒/);
  clock=11000;
  listener({detail:{channel:'entity-leadgen-task-event',payload:{type:'paused',taskId:'task-record',
    runTaskId:'run',ts:clock}}});
  clock=14000;
  tick();
  assert.match(status.textContent,/任务总时长00:00:13已暂停时长00:03/);
  listener({detail:{channel:'entity-leadgen-task-event',payload:{type:'resumed',taskId:'task-record',
    runTaskId:'run',ts:clock}}});
  clock=16000;
  listener({detail:{channel:'entity-leadgen-task-event',payload:{type:'finished',taskId:'task-record',
    runTaskId:'run',status:'completed',ts:clock}}});
  assert.match(status.textContent,/任务总时长00:00:15完成时间/);
  clock=20000;
  tick();
  assert.match(status.textContent,/任务总时长00:00:15完成时间/,'finished total time stays frozen');
});

test('dashboard countdown stays bound to its account while another account updates',async()=>{
  const dashboard=fs.readFileSync(path.resolve(__dirname,'../../ui/assets/Dashboard-QPICGlrw.js'),'utf8');
  assert.match(dashboard,/"data-countdown-task-id": nt\(O\.value\)\?\.taskId \|\| nt\(O\.value\)\?\.runId/);
  let listener,tick,clock=1000;
  const element=(name)=>({dataset:{},children:[],isConnected:true,className:name,
    classList:{contains:value=>value===name},setAttribute(){},
    appendChild(child){this.children.push(child);},
    insertAdjacentElement(_where,child){this.children.push(child);},
    get textContent(){return this._textContent!==undefined?this._textContent:this.children.map(child=>child.textContent||'').join('');},
    set textContent(value){this._textContent=String(value);}});
  const containerA=element('sidebar-body'),containerB=element('sidebar-body');
  containerA.dataset.countdownTaskId='task-a';
  containerB.dataset.countdownTaskId='task-b';
  containerA.parentElement=element('sidebar');
  containerB.parentElement=element('sidebar');
  const document={head:{appendChild(){}},documentElement:{},createElement:()=>element(''),
    querySelectorAll:()=>[containerA,containerB]};
  const window={addEventListener:(_name,callback)=>{listener=callback;},
    setInterval:callback=>{tick=callback;return 1;},clearInterval(){}};
  class MutationObserver{observe(){}}
  class FakeDate extends Date{static now(){return clock;}}
  const formatter=fs.readFileSync(path.resolve(__dirname,'../../ui/assets/LeadgenLogText.js'));
  const {localizeLeadgenLog}=await import('data:text/javascript;base64,'+formatter.toString('base64'));
  const source=fs.readFileSync(path.resolve(__dirname,'../../ui/task-countdown.js'),'utf8');
  vm.runInNewContext(source.replace(/^import [^\n]*\n/m,''),
    {document,window,MutationObserver,Map,WeakMap,Date:FakeDate,String,Math,Number,localizeLeadgenLog});
  const send=(taskId,remainingSeconds)=>listener({detail:{channel:'automation-data',payload:{
    type:'countdown',taskId,ts:clock,payload:{active:true,startedAt:1000,
      action:'执行下一项互动操作',remainingSeconds,paused:false}}}});
  for(const [taskId,runId,accountId] of [['task-a','run-a','account-a'],['task-b','run-b','account-b']])
    listener({detail:{channel:'entity-leadgen-task-event',payload:{type:'started',taskId:`task-${accountId}`,
      runTaskId:taskId,runId,accountId,startedAt:1000,ts:1000}}});
  send('task-a',100);
  send('task-b',200);
  const statusFor=container=>container.parentElement.children.find(child=>child.className==='task-countdown-status');
  assert.match(statusFor(containerA).textContent,/剩余倒计时100 秒/);
  assert.match(statusFor(containerB).textContent,/剩余倒计时200 秒/);
  clock=6000;
  send('task-b',190);
  tick();
  assert.match(statusFor(containerA).textContent,/剩余倒计时95 秒/);
  assert.match(statusFor(containerB).textContent,/剩余倒计时190 秒/);
});

test('leadgen frequency label remains interaction interval',()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../../ui/leadgen-ad-skip-option.js'),'utf8');
  assert.match(source,/互动间隔/);
  assert.match(source,/点赞、评论、私信等操作之间的间隔；建议180秒以上/);
  assert.doesNotMatch(source,/textContent\.trim\(\) === "互动间隔 \(秒\)"[\s\S]*视频间隔/);
});

test('feed reader recognizes sponsored markers and promo cards, but not a lone details CTA',async()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../douyin_agent.js'),'utf8');
  const start=source.indexOf('const FEED_LIST_JS = `')+'const FEED_LIST_JS = `'.length;
  const end=source.indexOf('`;',start);
  assert.ok(start>0&&end>start,'feed page script is present');
  const {FIND_LIVE_FEED_JS,CLICK_FEED_NEXT_JS}=require('../leadgen-read');
  const template=vm.runInNewContext('`'+source.slice(start,end)+'`',{FIND_LIVE_FEED_JS,CLICK_FEED_NEXT_JS});
  const run=async({videoHeight,videoWidth,videoId,ad=false,promo=false,loneCta=false,liveFirst=false,
    liveDelayPolls=0,stuckLive=false}={})=>{
    let arrowClicks=0;
    let liveVisible=liveFirst;
    let livePolls=0;
    const attrs=videoId?{'data-aweme-id':videoId}:{};
    const box={className:'feed-video-panel',innerText:promo?'已有999+用户咨询预约 深圳卖房新方式，快速卖房，不压价！ 查看详情':
        loneCta?'普通生活分享 查看详情':'测试视频标题 3天前',parentElement:null,
      getAttribute:name=>attrs[name]||null,
      getBoundingClientRect:()=>({left:260,top:80,width:400,height:650,right:660,bottom:730}),
      querySelector:selector=>selector==='[data-e2e="video-info"]'&&ad?{innerText:'@火山引擎 · 4天前 广告'}:null,
      querySelectorAll:()=>[]};
    const player={paused:false,readyState:4,className:'',parentElement:box,
      getAttribute:()=>null,
      getBoundingClientRect:()=>({left:280,top:90,width:videoWidth,height:videoHeight,
        right:280+videoWidth,bottom:90+videoHeight})};
    const liveCard={getBoundingClientRect:box.getBoundingClientRect};
    const arrow={click(){arrowClicks++;},getAttribute:()=>null,getBoundingClientRect:box.getBoundingClientRect};
    const document={body:{innerText:'推荐视频页面正文 '.repeat(400)},
      querySelector:selector=>selector.includes('video-switch-next-arrow')?arrow:null,
      querySelectorAll:selector=>selector==='video'?[player]:
        selector==='[data-e2e="feed-live"]'&&liveVisible?[liveCard]:
        selector==='[data-e2e="video-switch-next-arrow"]'?[arrow]:[]};
    const script=template.replace('__LIMIT__','1').replace('__DWELL__','1').replace('__BUDGET__','1000');
    const result=await vm.runInNewContext(script,{document,location:{href:'https://www.douyin.com/jingxuan',pathname:'/jingxuan'},
      window:{innerWidth:1280,innerHeight:900,getComputedStyle:()=>({display:'block',visibility:'visible',opacity:'1'})},
      Date,URL,Array,Number,String,Math,Promise,setTimeout:fn=>{
        fn();
        if(arrowClicks&&!stuckLive&&liveVisible&&++livePolls>=liveDelayPolls)liveVisible=false;
        return 0;}});
    return {result,arrowClicks};
  };
  const active=await run({videoHeight:600,videoWidth:360,videoId:'7400000000000000012'});
  assert.equal(active.result.items.length,1);
  assert.equal(active.result.items[0].videoId,'7400000000000000012');
  const sponsored=await run({videoHeight:600,videoWidth:360,videoId:'7400000000000000014',ad:true});
  assert.equal(sponsored.result.items[0].isAd,true);
  const promoCard=await run({videoHeight:600,videoWidth:360,videoId:'7400000000000000015',promo:true});
  assert.equal(promoCard.result.items[0].isAd,true,'CTA plus commercial copy is recognized');
  const organicCta=await run({videoHeight:600,videoWidth:360,videoId:'7400000000000000016',loneCta:true});
  assert.equal(organicCta.result.items[0].isAd,false,'a lone details CTA is not enough to classify an ad');
  assert.equal(active.arrowClicks,0,'limit=1 must not advance before returning the current video');
  const liveStart=await run({videoHeight:600,videoWidth:360,videoId:'7400000000000000020',liveFirst:true});
  assert.equal(liveStart.arrowClicks,1,'The initial live card uses the player arrow');
  assert.deepEqual(Array.from(liveStart.result.items,item=>item.videoId),['7400000000000000020']);
  const delayedLive=await run({videoHeight:600,videoWidth:360,videoId:'7400000000000000021',liveFirst:true,liveDelayPolls:4});
  assert.equal(delayedLive.result.items[0].videoId,'7400000000000000021',
    'A delayed live-card transition is confirmed before collection continues');
  assert.equal(delayedLive.arrowClicks,1);
  const stuckLive=await run({videoHeight:600,videoWidth:360,videoId:'7400000000000000022',liveFirst:true,stuckLive:true});
  assert.equal(stuckLive.result.items.length,0);
  assert.equal(stuckLive.arrowClicks,8,'A stuck live card stays within the feed scan retry bound');
  const grid=await run({videoHeight:120,videoWidth:240,videoId:'7400000000000000013'});
  assert.equal(grid.result.items.length,0);
  assert.equal(grid.result.diag.visiblePlayers,0);
  assert.match(grid.result.error,/未进入视频信息流/);
  const readerStart=source.indexOf('async function readSourceVideos(cmd)');
  const reader=source.slice(readerStart,source.indexOf('const RECOMMEND_SCAN_JS',readerStart));
  assert.match(reader,/const blankSkeleton[\s\S]*diag\.bodyLen[^;]*< 1200/);
  assert.match(reader,/!diag\.loginWall && !diag\.activeMarker && !diag\.visiblePlayers/);
});

test('activation failure cleans prepared state without starting a task',async()=>{
  const calls=[],payload={taskId:'run',accountId:'a'};
  const launcher=createLeadgenLauncher({runtime:async()=>({active:[]}),
    preview:async()=>({success:true,...payload,proposalId:'p',binding:'b',actions:[{type:'post-comment'}]}),
    confirm:async()=>true,prepare:async()=>({payload,scopeFile:'file'}),
    activate:async()=>{throw Error('failed to activate');},
    cleanup:async p=>calls.push(p),start:async()=>assert.fail('must not start')});
  assert.equal((await launcher(payload)).success,false);
  assert.deepEqual(calls,[payload]);
});

test('large approval lists do not open blocking dialogs during launch',async()=>{
  const {reviewPages,confirmPlan}=require('../leadgen-review');
  const actions=Array.from({length:100},(_,i)=>({type:'post-comment',keyword:'工作流',title:'离线标题',videoUrl:video,
    text:'测试正文'+i+'文'.repeat(195)}));
  const selected={nickname:'离线账号',actions,configSummary:['上限100']};
  const pages=reviewPages(selected);
  assert.ok(pages.length>1&&pages.every(page=>page.length<=12000));
  assert.ok(actions.every(a=>pages.some(page=>page.includes(a.text))));
  let calls=0;
  assert.equal(await confirmPlan(selected,async()=>{calls++;}),true);
  assert.equal(calls,0);
  assert.equal(await confirmPlan({...selected,actions:[]},async()=>{calls++;}),false);
});

test('the actual long video watch receives cancellation outside the serial command queue',async()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../douyin_agent.js'),'utf8');
  const start=source.indexOf('async function inspectLeadgenVideo(cmd)');
  const end=source.indexOf('/** 作者主页',start);
  const view={webContents:{stop(){stopped=true;}}};
  let playing=false,stopped=false,paused=false;
  const liveViews=new Set([view]);
  const context=vm.createContext({liveViews,setTimeout,Date,Number,
    withView:async(_,fn)=>fn(view),loadPage:async()=>{},
    evaluate:async(_,code)=>{
      if(code.includes('await stage.play()')){playing=true;return {ok:true};}
      if(code.includes('?.pause()')){paused=true;return;}
      return {url:video,title:'离线视频',playing};
    },
    request:async()=>({cancelled:playing}),
    require:name=>name==='./command-control'?{createCommandControl:options=>
      require('../command-control').createCommandControl({...options,intervalMs:5})}:require('../leadgen-read')});
  vm.runInContext(source.slice(start,end),context);
  const began=Date.now();
  const result=await context.inspectLeadgenVideo({id:'offline',type:'watch-video',videoUrl:video,seconds:3600,accountId:'a'});
  assert.equal(result.stopped,true);
  assert.ok(stopped&&paused&&!liveViews.has(view));
  assert.ok(Date.now()-began<500);
});

test('video verification retries one read-only navigation after metadata timeout',async()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../douyin_agent.js'),'utf8');
  const start=source.indexOf('async function inspectLeadgenVideo(cmd)');
  const end=source.indexOf('/** 作者主页',start);
  const view={webContents:{stop(){}}};
  let metadataReads=0,reloads=0;
  const liveViews=new Set([view]);
  const reader=require('../leadgen-read');
  const context=vm.createContext({liveViews,setTimeout:(fn)=>{queueMicrotask(fn);},Date,Number,String,
    withView:async(_,fn)=>fn(view),loadPage:async()=>{reloads++;},
    evaluate:async(_view,code)=>{
      if(code===reader.VIDEO_STATE_JS)return {id:'740000000000000001',url:video};
      if(code===reader.VIDEO_METADATA_JS){
        metadataReads++;
        return metadataReads<=20?null:{id:'740000000000000001',url:video,title:'离线视频'};
      }
      return null;
    },
    request:async()=>({cancelled:false}),require:name=>name==='./command-control'?
      {createCommandControl:options=>require('../command-control').createCommandControl({...options,intervalMs:5})}:
      name==='./leadgen-read'?reader:require(name)});
  vm.runInContext(source.slice(start,end),context);
  const result=await context.inspectLeadgenVideo({id:'offline',type:'inspect-video',videoUrl:video,accountId:'a'});
  assert.equal(result.ok,true);
  assert.equal(result.diag.reloaded,true);
  assert.equal(result.diag.tries,21);
  assert.ok(reloads<=2);
});

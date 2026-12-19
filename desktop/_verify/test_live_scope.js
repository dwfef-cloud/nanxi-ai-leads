const assert=require("node:assert/strict");
const test=require("node:test");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const crypto=require("node:crypto");
const live=require("../live-platform");
const {classifyCommentReceipts}=require("../write-commands");
const vm=require("node:vm");

test("reviewed main comments reject a signed but unapproved text",t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"leads-reviewed-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"scope.json"),video="https://www.douyin.com/video/7400000000000000001";
  const text="定制开发时，固定工作流和自主规划应该如何选择？";
  const scope={secret:"x".repeat(40),scopeId:"reviewed",accountId:"a",leadgenTaskId:"t",nickname:"测试账号",
    expiresAt:Date.now()/1000+60,videoUrls:[video],actions:{"post-comment":1},reviewedComments:[{videoUrl:video,text}]};
  const signed=value=>{
    const command={type:"post-comment",accountId:"a",leadgenTaskId:"t",videoUrl:video,
      text:value,commentId:"",scopeId:"reviewed",deadlineAt:Date.now()+60000};
    command.acceptanceSignature=crypto.createHmac("sha256",scope.secret)
      .update(JSON.stringify([command.type,"a","t",video,"",value,"reviewed",String(command.deadlineAt)])).digest("hex");
    return command;
  };
  fs.writeFileSync(file,JSON.stringify(scope));
  assert.ok(live.scopeFor(signed(text),file));
  assert.equal(live.scopeFor(signed("换一条评论也不能发送"),file),null);
  for(const malformed of [null,{},[],[{videoUrl:video,text:"另一条评论"}]]) {
    fs.writeFileSync(file,JSON.stringify({...scope,reviewedComments:malformed}));
    assert.equal(live.scopeFor(signed(text),file),null);
  }
});

test("landscape toolbar uses authoritative state and rejects ambiguous layouts",()=>{
  let state="video-player-no-collect", ambiguous=false;
  const hidden={getBoundingClientRect:()=>({width:0,height:0}),getAttribute:()=>state};
  const items=["0 0 90 94","0 0 99 99","0 0 100 100",""].map(box=>({
    querySelector:s=>s==='svg'?{getAttribute:()=>box}: {},
    scrollIntoView(){},getBoundingClientRect:()=>({left:10,top:20,width:40,height:30}),
    contains:hit=>hit===items[2]
  }));
  items[3].parentElement={children:items};
  const document={querySelectorAll:s=>s.includes('share-icon')?(ambiguous?[items[3],items[3]]:[items[3]]):[hidden],
    elementFromPoint:()=>items[2]};
  const probe=()=>vm.runInNewContext(live.stateProbe("favorite-video"),{document});
  assert.equal(probe().already,false);assert.equal(probe().hit,true);
  state="video-player-collected";assert.equal(probe().already,true);
  state="video-player-is-collected";assert.equal(probe().already,true);
  ambiguous=true;assert.equal(probe(),null);
});

test('offscreen comment editors do not hide the current editor or its draft',()=>{
  const active={innerText:'',getAttribute:()=>'',getBoundingClientRect:()=>({left:20,top:200,right:420,bottom:240,width:400,height:40})};
  const offscreen={...active,innerText:'其他视频的草稿',getBoundingClientRect:()=>({left:20,top:1200,right:420,bottom:1240,width:400,height:40})};
  const document={querySelectorAll:()=>[offscreen,active],activeElement:active,getElementById:()=>null,elementFromPoint:()=>active};
  const probe=()=>vm.runInNewContext(live.EDITOR_JS,{document,innerWidth:1280,innerHeight:900});
  assert.equal(probe()?.focused,true);
  assert.equal(probe()?.text,'');
  active.innerText='当前草稿';assert.equal(probe()?.text,'当前草稿');
  document.elementFromPoint=()=>null;assert.equal(probe(),null);
});

test('a visible video control remains usable when neighboring panels retain hidden controls',()=>{
  const hidden={getBoundingClientRect:()=>({left:10,top:1200,right:50,bottom:1230,width:40,height:30})};
  const control={getBoundingClientRect:()=>({left:10,top:20,right:50,bottom:50,width:40,height:30}),
    getAttribute:()=> 'video-player-no-digged',scrollIntoView(){},contains:hit=>hit===control};
  let controls=[hidden,control];
  const document={querySelectorAll:()=>controls,elementFromPoint:()=>control};
  const probe=()=>vm.runInNewContext(live.stateProbe('like-video'),{document,innerWidth:1280,innerHeight:900});
  assert.equal(probe()?.already,false);assert.equal(probe()?.hit,true);
  controls=[control,control];assert.equal(probe(),null);
});

test('lazy comment input activates the writing area instead of the larger toolbar',()=>{
  const content={tagName:'DIV',getAttribute:()=>null,scrollIntoView(){},
    getBoundingClientRect:()=>({left:20,top:200,right:420,bottom:240,width:400,height:40})};
  const toolbar={...content,getBoundingClientRect:()=>({left:20,top:250,right:820,bottom:310,width:800,height:60})};
  const container={...toolbar,querySelectorAll:s=>s.includes('placeholder')?[]:s==='.comment-mainContent'?[content]:[toolbar,content]};
  const document={querySelector:()=>null,querySelectorAll:s=>s==='.comment-input-inner-container'?[container]:[],
    elementFromPoint:(_x,y)=>y<240?content:toolbar};
  const result=vm.runInNewContext(live.prepareEditor(''),{document,innerWidth:1280,innerHeight:900});
  assert.equal(result.found,true);assert.equal(result.y,220);
});

test('observed collapsed comment prompt opens the editor without clicking its media toolbar',()=>{
  const leaf={tagName:'SPAN',childElementCount:0,innerText:'留下你的精彩评论吧',
    closest:()=>null,scrollIntoView(){},getBoundingClientRect:()=>({left:1104,top:1657,right:1269,bottom:1693,width:165,height:36})};
  const toolbar={...leaf,innerText:'发送',closest:()=>toolbar};
  const container={querySelectorAll:s=>s==='span,div,p'?[leaf,toolbar]:[],
    getBoundingClientRect:()=>({left:1088,top:1649,right:1392,bottom:1701,width:304,height:52})};
  let nodes=[container],hit=leaf;
  const document={querySelector:()=>null,querySelectorAll:s=>s==='.comment-input-inner-container'?nodes:[],elementFromPoint:()=>hit};
  const probe=()=>vm.runInNewContext(live.prepareEditor(''),{document,innerWidth:1408,innerHeight:1715});
  assert.equal(probe().found,true);assert.ok(probe().x<1277);
  hit=null;assert.equal(probe().found,false);
  hit=leaf;nodes=[container,container];assert.equal(probe().found,false);
  nodes=[container];leaf.innerText='发送';assert.equal(probe().found,false);
});

test('unlabeled comment submit icon is accepted only as a unique visible wrapped SVG control',()=>{
  const rect={left:720,top:300,right:760,bottom:340,width:40,height:40};
  const icon={innerText:'',textContent:'',disabled:false,getAttribute:()=>null,
    getBoundingClientRect:()=>rect,querySelector:s=>s==='svg'?{}:null,contains:hit=>hit===icon,
    matches:()=>true};
  const container={querySelectorAll:s=>s==='.commentInput-right-ct > div > span:last-child'?[icon]:[]};
  const editor={closest:()=>container,matches:s=>s==='[contenteditable="true"]'};
  const document={activeElement:editor,elementFromPoint:()=>icon};
  const probe=()=>vm.runInNewContext(live.SUBMIT_JS,{document,innerWidth:1280,innerHeight:900});
  const found=probe();assert.equal(found?.x,740);assert.equal(found?.y,320);
  const otherIcon={...icon,getBoundingClientRect:()=>({...rect,left:800,right:840}),contains:hit=>hit===otherIcon};
  container.querySelectorAll=()=>[icon,otherIcon];assert.equal(probe(),null);
  container.querySelectorAll=()=>[icon];
  icon.querySelector=()=>null;assert.equal(probe(),null);
});

test("scope signatures bind all action fields; single attempt survives reloading",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"leads-scope-"));
  const file=path.join(dir,"scope.json");
  const video="https://www.douyin.com/video/7400000000000000001";
  const scope={secret:"x".repeat(40),scopeId:"one",accountId:"a",leadgenTaskId:"t",nickname:"测试账号",
    expiresAt:Date.now()/1000+60,videoUrls:[video],actions:{"post-comment":1}};
  fs.writeFileSync(file,JSON.stringify(scope));
  const command={type:"post-comment",accountId:"a",leadgenTaskId:"t",videoUrl:video,
    text:"先明确工作流的输入和输出",commentId:"",scopeId:"one",deadlineAt:Date.now()+60000};
  command.acceptanceSignature=crypto.createHmac("sha256",scope.secret)
    .update(JSON.stringify([command.type,"a","t",video,"",command.text,"one",String(command.deadlineAt)])).digest("hex");
  assert.ok(live.scopeFor(command,file));
  for(const key of ["type","accountId","leadgenTaskId","videoUrl","commentId","text","scopeId","deadlineAt"])
    assert.equal(live.scopeFor({...command,[key]:"other"},file),null);
  assert.equal(live.claimAttempt({...scope,file},"post-comment"),true);
  assert.equal(live.claimAttempt(live.scopeFor(command,file),"post-comment"),false);
  assert.equal(live.claimAttemptFailure(live.scopeFor(command,file),"post-comment",command),"target_attempt_consumed");
  scope.expiresAt=0;fs.writeFileSync(file,JSON.stringify(scope));
  assert.equal(live.scopeFor(command,file),null);
});

test("stream claim failures distinguish action, total and repeated-target limits",t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"leads-stream-claims-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"scope.json");
  const scope={file,scopeId:"claims",mode:"stream",actions:{"post-comment":2,"like-video":2},interactionLimit:3};
  const command=(type,video,text)=>({type,videoUrl:video,text});
  const first=command("post-comment","https://www.douyin.com/video/7400000000000000001","首条主评正文");
  assert.equal(live.claimAttemptFailure(scope,"post-comment",first),"");
  assert.equal(live.claimAttemptFailure(scope,"post-comment",first),"target_attempt_consumed");

  const actionLimited={...scope,file:path.join(dir,"action-limit.json"),scopeId:"action-limit",
    actions:{"post-comment":1},interactionLimit:3};
  assert.equal(live.claimAttemptFailure(actionLimited,"post-comment",first),"");
  assert.equal(live.claimAttemptFailure(actionLimited,"post-comment",
    command("post-comment","https://www.douyin.com/video/7400000000000000002","另一条主评正文")),"action_limit_consumed");

  const totalLimited={...scope,file:path.join(dir,"total-limit.json"),scopeId:"total-limit",
    actions:{"post-comment":2,"like-video":2},interactionLimit:1};
  assert.equal(live.claimAttemptFailure(totalLimited,"post-comment",first),"");
  assert.equal(live.claimAttemptFailure(totalLimited,"like-video",
    command("like-video","https://www.douyin.com/video/7400000000000000003","")),"interaction_limit_consumed");
});

test("observed live page probes compile and root parent zero is a main comment",()=>{
  for(const script of [live.IDENTITY_JS,live.prepareEditor(""),live.prepareEditor("123456"),
    live.EDITOR_JS,live.SUBMIT_JS,live.SUBMIT_DIAG_JS,live.stateProbe("like-video"),live.stateProbe("favorite-video")])
    assert.doesNotThrow(()=>new Function("return "+script));
  const receipt={status:200,targetVideoId:"7400000000000000001",targetCommentId:"0",
    body:JSON.stringify({status_code:0,comment:{cid:"c1",aweme_id:"7400000000000000001",reply_id:"0",text:"正文一致"}})};
  assert.equal(classifyCommentReceipts([receipt],{videoId:"7400000000000000001",commentId:"",text:"正文一致"}),"sent_ok");
  assert.equal(classifyCommentReceipts([receipt],{videoId:"7400000000000000001",commentId:"123456",text:"正文一致"}),"uncertain");
});

test("fresh blank worker navigates before probing and restores clipboard after copy",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"leads-blank-worker-"));
  const file=path.join(dir,"scope.json"),video="https://www.douyin.com/video/7400000000000000001";
  const scope={secret:"x".repeat(40),scopeId:"blank",accountId:"a",leadgenTaskId:"t",nickname:"测试账号",
    expiresAt:Date.now()/1000+60,videoUrls:[video],actions:{"copy-video-link":1}};
  fs.writeFileSync(file,JSON.stringify(scope));
  const previous=process.env.LEADS_LIVE_ACCEPTANCE_SCOPE;process.env.LEADS_LIVE_ACCEPTANCE_SCOPE=file;
  t.after(()=>{if(previous===undefined)delete process.env.LEADS_LIVE_ACCEPTANCE_SCOPE;else process.env.LEADS_LIVE_ACCEPTANCE_SCOPE=previous;});
  const command={type:"copy-video-link",accountId:"a",leadgenTaskId:"t",videoUrl:video,scopeId:"blank",deadlineAt:Date.now()+60000};
  command.acceptanceSignature=crypto.createHmac("sha256",scope.secret)
    .update(JSON.stringify([command.type,"a","t",video,"","","blank",String(command.deadlineAt)])).digest("hex");
  let navigated=false,clipboard="original user text",restored=false;
  const io={currentUrl:()=>"",navigate:async url=>{assert.equal(url,video);navigated=true;},
    evaluate:async()=>{assert.ok(navigated,"cannot execute a draft probe on a blank worker");
      return {url:video,loginWall:false,verify:false,self:"测试账号关注"};},sleep:async()=>{},
    clipboard:{read:()=>clipboard,write:value=>{clipboard=value;},readText:()=>clipboard,
      restore:value=>{clipboard=value;restored=true;}}};
  const result=await live.executeLive(command,io);
  assert.equal(result.status,"sent_ok");assert.ok(restored);assert.equal(clipboard,"original user text");
  assert.equal((await live.executeLive(command,io)).code,"acceptance_attempt_consumed");
});

test("comment like locates its authorized video in the recommendation feed and never opens its URL",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"leads-comment-like-feed-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"scope.json"),video="https://www.douyin.com/video/7400000000000000001";
  const scope={secret:"x".repeat(40),scopeId:"feed",accountId:"a",leadgenTaskId:"t",nickname:"测试账号",
    expiresAt:Date.now()/1000+60,videoUrls:[video],actions:{"like-comment":1},
    commentTargets:[{videoUrl:video,commentId:"123456789",authorName:"作者",content:"准确正文"}]};
  fs.writeFileSync(file,JSON.stringify(scope));
  const previous=process.env.LEADS_LIVE_ACCEPTANCE_SCOPE;process.env.LEADS_LIVE_ACCEPTANCE_SCOPE=file;
  t.after(()=>{if(previous===undefined)delete process.env.LEADS_LIVE_ACCEPTANCE_SCOPE;else process.env.LEADS_LIVE_ACCEPTANCE_SCOPE=previous;});
  const command={type:"like-comment",accountId:"a",leadgenTaskId:"t",videoUrl:video,commentId:"123456789",
    text:"准确正文",commentAuthor:"作者",scopeId:"feed",deadlineAt:Date.now()+60000};
  command.acceptanceSignature=crypto.createHmac("sha256",scope.secret)
    .update(JSON.stringify([command.type,"a","t",video,command.commentId,command.text,"feed",String(command.deadlineAt),command.commentAuthor])).digest("hex");
  let located="",navigated="";
  const io={currentUrl:()=>"https://www.douyin.com/?recommend=1&from_nav=1",
    evaluate:async code=>code.includes("let videoId")
      ? {url:"https://www.douyin.com/?recommend=1&from_nav=1",videoId:"7999999999999999999",
          loginWall:false,verify:false,self:"测试账号关注"}
      : false,
    navigate:async url=>{navigated=url;},
    locateCommentLikeTarget:async id=>{located=id;return {ok:false,code:"target_not_found_in_recommend_feed"};},
    sleep:async()=>{},ensureLivePreview:async()=>true};
  const result=await live.executeLive(command,io);
  assert.equal(result.code,"target_not_found_in_recommend_feed");
  assert.equal(located,"7400000000000000001");
  assert.equal(navigated,"");
  assert.equal(live.claimAttempt(live.scopeFor(command,file),"like-comment",command),true,
    "a target-not-found result must not consume the one-time write attempt");
});

test("leadgen comment likes use the current video without switching to the recommendation feed", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leads-stream-comment-like-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scopeFile = path.join(dir, "scope.json");
  const videoId = "7400000000000000001";
  const videoUrl = `https://www.douyin.com/video/${videoId}`;
  const searchUrl = "https://www.douyin.com/search/example";
  const scope = { mode: "stream", secret: "x".repeat(40), scopeId: "stream", accountId: "a",
    leadgenTaskId: "t", nickname: "测试账号", expiresAt: Date.now() / 1000 + 60,
    videoUrls: ["*"], actions: { "like-comment": 2 }, interactionLimit: 2 };
  fs.writeFileSync(scopeFile, JSON.stringify(scope));
  const command = { type: "like-comment", accountId: "a", leadgenTaskId: "t", videoUrl,
    commentId: "123456789", text: "准确正文", commentAuthor: "作者", scopeId: "stream",
    deadlineAt: Date.now() + 60000, scopeFile };
  command.acceptanceSignature = crypto.createHmac("sha256", scope.secret)
    .update(JSON.stringify([command.type, "a", "t", videoUrl, command.commentId, command.text, "stream",
      String(command.deadlineAt), command.commentAuthor])).digest("hex");

  let visibleId = videoId;
  let commentProbes = 0;
  let moves = 0;
  const io = { currentUrl: () => searchUrl, sleep: async () => {}, ensureActionable: async () => true,
    navigate: async () => { moves++; },
    locateCommentLikeTarget: async () => { moves++; return { ok: false, code: "unexpected_feed_navigation" }; },
    evaluate: async code => {
      if (code === live.IDENTITY_JS) return { url: searchUrl, videoId: visibleId, self: "测试账号关注" };
      if (code.includes("let videoId")) return visibleId;
      if (code.includes("const expected=")) {
        commentProbes++;
        return { found: true, already: true };
      }
      return false;
    },
    click: async () => assert.fail("this regression must never write") };

  assert.equal((await live.executeLive(command, io)).code, "already_liked");
  assert.equal(commentProbes, 1);
  visibleId = "";
  assert.equal((await live.executeLive(command, io)).code, "comment_like_current_video_changed");
  assert.equal(commentProbes, 1);
  assert.equal(moves, 0);
  assert.equal(fs.existsSync(path.join(dir, "attempts")), false);
});

test("multi-account comment-like scope bundle is discovered and sliced per account",t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"leads-multi-scope-"));
  const previous=process.env.LEADS_COMMENT_LIKE_SCOPE;
  t.after(()=>{
    if(previous===undefined)delete process.env.LEADS_COMMENT_LIKE_SCOPE;
    else process.env.LEADS_COMMENT_LIKE_SCOPE=previous;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const video="https://www.douyin.com/video/7400000000000000001";
  const secret="x".repeat(40);
  const commentTargets=[{videoUrl:video,commentId:"123456789",authorName:"作者甲",content:"想了解工作流"}];
  const scope={secret,version:2,leadgenTaskId:"task-multi",expiresAt:Date.now()/1000+60,accounts:{
    a:{scopeId:"scope-a",nickname:"账号甲",videoUrls:[video],actions:{"like-comment":1},commentTargets},
    b:{scopeId:"scope-b",nickname:"账号乙",videoUrls:[video],actions:{"like-comment":1},commentTargets},
  }};
  const file=path.join(dir,"multi.json");
  fs.writeFileSync(file,JSON.stringify(scope));
  process.env.LEADS_COMMENT_LIKE_SCOPE=file;
  const signed=(account,scopeId=scope.accounts[account]?.scopeId||"missing")=>{
    const command={type:"like-comment",accountId:account,leadgenTaskId:"task-multi",videoUrl:video,
      commentId:"123456789",text:"想了解工作流",scopeId,
      commentAuthor:"作者甲",deadlineAt:Date.now()+60000};
    const fields=["type","accountId","leadgenTaskId","videoUrl","commentId","text","scopeId","deadlineAt","commentAuthor"];
    command.acceptanceSignature=crypto.createHmac("sha256",secret)
      .update(JSON.stringify(fields.map(key=>String(command[key]||"")))).digest("hex");
    return command;
  };
  const foundA=live.scopeFor(signed("a"));
  assert.ok(foundA);
  assert.equal(foundA.accountId,"a");assert.equal(foundA.nickname,"账号甲");assert.equal(foundA.file,file);
  const foundB=live.scopeFor(signed("b"));
  assert.ok(foundB);assert.equal(foundB.scopeId,"scope-b");assert.equal(foundB.nickname,"账号乙");
  assert.equal(live.scopeFor({...signed("a"),scopeId:"scope-b"}),null);
  assert.equal(live.scopeFor(signed("c")),null);
});

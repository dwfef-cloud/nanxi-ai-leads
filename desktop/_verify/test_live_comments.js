const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),vm=require('node:vm');
const live=require('../live-platform'),{COMMENT_HOOK_JS}=require('../write-commands');
const extras=require('../live-comment-extras'),{classifyCommentReceipts}=require('../write-commands');
const {signatureFields}=require('../leadgen-extensions');
const video='https://www.douyin.com/video/7400000000000000001';
function setup(t,type,options={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'live-comment-flow-')),file=path.join(dir,'scope.json');
  const action={type,videoUrl:video,text:'关于工作流的输入输出，可以具体说说吗？',keyword:'工作流',
    ...(type==='reply-comment'?{commentId:'123456789',commentAuthor:'潜客',sourceText:'工作流怎么做'}:{})};
  const scope={secret:'x'.repeat(40),scopeId:dir,accountId:'account',leadgenTaskId:'task',nickname:'执行账号',
    expiresAt:Date.now()/1000+60,actions:{[type]:1},videoUrls:[video],reviewedActions:[action]};
  fs.writeFileSync(file,JSON.stringify(scope));
  const old=process.env.LEADS_LEADGEN_SCOPE;process.env.LEADS_LEADGEN_SCOPE=file;
  t.after(()=>{if(old===undefined)delete process.env.LEADS_LEADGEN_SCOPE;else process.env.LEADS_LEADGEN_SCOPE=old;fs.rmSync(dir,{recursive:true,force:true});});
  const command={...action,accountId:'account',leadgenTaskId:'task',scopeId:scope.scopeId,deadlineAt:Date.now()+60000};
  const fields=['type','accountId','leadgenTaskId','videoUrl','commentId','text','scopeId','deadlineAt',
    ...(type==='reply-comment'?['commentAuthor','recipientId']:[])];
  const sign=c=>({...c,acceptanceSignature:crypto.createHmac('sha256',scope.secret).update(JSON.stringify(fields.map(k=>String(c[k]||'')))).digest('hex')});
  let text=options.draftText||'',submits=0,typed=0,probes=0,submitProbes=0,navigations=0;
  const events=[];
  const receipt={seq:1,status:200,targetVideoId:'7400000000000000001',targetCommentId:action.commentId||'0',
    body:JSON.stringify({status_code:0,comment:{cid:'987654321',aweme_id:'7400000000000000001',reply_id:action.commentId||'0',text:action.text}})};
  // ownCommentProbe：提交前拍基线、提交后看增量。用调用次数区分两次采样，
  // 便于模拟「别人发过同样文案」（before=1/mine=0，after 不增长）与
  // 「自己发成功」（before=0，after 多出一条 mine=1）。
  const ownProbe=()=>{probes+=1;return probes===1?(options.ownBefore||{total:0,mine:0}):(options.ownAfter||{total:0,mine:0});};
  const io={currentUrl:()=>options.currentUrl||'',navigate:async()=>{navigations++;},sleep:async ms=>{events.push(['sleep',ms]);},stopped:()=>false,
    ensureLivePreview:async()=>!options.previewHidden,
    readComments:async()=>({comments:[{commentId:action.commentId,nickname:options.changedAuthor?'另一个人':action.commentAuthor,text:action.sourceText}]}),
    type:async value=>{text+=value;typed++;events.push(['type',value]);},click:async(x)=>{if(x===30){submits++;events.push(['submit']);}},evaluate:async code=>{
      if(code===live.IDENTITY_JS)return {url:options.identityUrl||video,videoId:options.identityVideoId||'',loginWall:false,verify:false,self:'执行账号关注'};
      if(code===live.CURRENT_VIDEO_JS)return options.currentRouteVideoId||'';
      if(code===live.DRAFT_STATE_JS)return {editorCount:options.draftText?1:0,text:options.draftText||'',hasDraft:!!options.draftText,hasAttachment:false};
      if(code===live.prepareEditor(action.commentId||'',action)||code.includes('const id =')&&code.includes('comment-input-inner-container'))return {found:true,x:10,y:10};
      if(code===live.EDITOR_JS)return {text,focused:true,label:type==='reply-comment'?'回复 潜客':'留下评论',x:20,y:20};
      if(code===COMMENT_HOOK_JS)return true;
      if(code==='window.__commentReceiptSeq || 0')return 0;
      if(code===live.SUBMIT_JS){submitProbes++;return submitProbes>(options.submitNotReadyProbes||0)?{x:30,y:30}:null;}
      if(code===live.SUBMIT_DIAG_JS)return {container:true,controls:[]};
      if(code.startsWith('(window.__commentReceipts'))return options.missingReceipt?[]:[options.declined?
        {...receipt,body:JSON.stringify({status_code:2105})}:receipt];
      if(code.includes('comment-username-1'))return ownProbe();
      if(code.includes("[data-e2e=\"comment-item\"]"))return true;
      throw Error('Unexpected probe');
    }};
  return {run:()=>live.executeLive(sign(command),io),state:()=>({typed,submits,probes,navigations,events}),command,sign,file,io};
}
for(const type of ['post-comment','reply-comment']) {
  test(type+' uses live adapter, exact approved text and platform acknowledgement',async t=>{
    const f=setup(t,type);assert.equal((await f.run()).status,'sent_ok');assert.equal(f.state().submits,1);
    const sendIndex=f.state().events.findIndex(([event])=>event==='submit');
    const typingEnd=f.state().events.map(([event],i)=>event==='type'?i:-1).filter(i=>i).at(-1);
    const pause=f.state().events.slice(typingEnd+1,sendIndex).find(([event,ms])=>event==='sleep'&&ms>=1000);
    assert.ok(pause&&pause[1]<=10000);
    assert.equal(f.state().typed>1,true);
    assert.equal((await f.run()).code,'existing_draft_preserved');assert.equal(f.state().submits,1);
  });
}
test('reply target author change stops before typing and before consuming an attempt',async t=>{
  const f=setup(t,'reply-comment',{changedAuthor:true});assert.equal((await f.run()).code,'reply_source_changed_or_missing');
  assert.equal(f.state().typed,0);assert.equal(f.state().submits,0);
});
test('hidden live screen prevents real comment submission',async t=>{
  const f=setup(t,'post-comment',{previewHidden:true});assert.equal((await f.run()).code,'live_preview_not_visible');
  assert.equal(f.state().typed,0);assert.equal(f.state().submits,0);
});

test('search preview with the target video id is not treated as the detail route',async t=>{
  const f=setup(t,'post-comment',{currentUrl:'https://www.douyin.com/search/workflow?type=video',
    identityUrl:'https://www.douyin.com/search/workflow?type=video',identityVideoId:'7400000000000000001'});
  const result=await f.run();
  assert.equal(f.state().navigations,1);
  assert.equal(result.status,'sent_ok');
  assert.equal(f.state().submits,1);
});

test('current video guard accepts only a detail URL, not an active search preview',()=>{
  const preview={getBoundingClientRect:()=>({height:500,top:200}),parentElement:{className:'video_7400000000000000001'}};
  const probe=url=>vm.runInNewContext(live.CURRENT_VIDEO_JS,{location:new URL(url),window:{innerHeight:900},
    document:{querySelectorAll:()=>[preview]}});
  assert.equal(probe('https://www.douyin.com/search/workflow?type=video'),'');
  assert.equal(probe(video),'7400000000000000001');
});

test('matching approved draft resumes submission, unrelated drafts remain untouched',async t=>{
  const matching=setup(t,'post-comment',{currentUrl:video,draftText:'关于工作流的输入输出，可以具体说说吗？'});
  assert.equal((await matching.run()).status,'sent_ok');
  assert.equal(matching.state().typed,0);assert.equal(matching.state().submits,1);
  const unrelated=setup(t,'post-comment',{currentUrl:video,draftText:'用户自己的草稿'});
  assert.equal((await unrelated.run()).code,'existing_draft_preserved');
  assert.equal(unrelated.state().typed,0);assert.equal(unrelated.state().submits,0);
});

test('comment draft waits for the send control to become verifiable, then sends immediately',async t=>{
  const f=setup(t,'post-comment',{submitNotReadyProbes:3});
  assert.equal((await f.run()).status,'sent_ok');
  const events=f.state().events,sendIndex=events.findIndex(([event])=>event==='submit');
  const tail=events.slice(sendIndex-4,sendIndex);
  assert.ok(tail[0][0]==='sleep'&&tail[0][1]>=1000&&tail[0][1]<=10000);
  assert.deepEqual(tail.slice(1),[['sleep',250],['sleep',250],['sleep',250]]);
  assert.equal(f.state().submits,1);
});

test('send control fallback finds a visible enabled label when the old selector changes',()=>{
  const makeControl=disabled=>({innerText:'发送',textContent:'发送',disabled,childElementCount:0,
    getAttribute:name=>name==='aria-disabled'&&disabled?'true':null,
    getBoundingClientRect:()=>({width:40,height:20,left:100,top:100,right:140,bottom:120}),
    closest:()=>null,contains:()=>false});
  const probe=disabled=>{
    const button=makeControl(disabled),container={querySelectorAll:selector=>
      selector==='.commentInput-right-ct > div > span:last-child'?[]:
      selector==='span,div'?[]:[button]};
    const editor={matches:()=>true,closest:()=>container};
    return vm.runInNewContext(live.SUBMIT_JS,{document:{activeElement:editor,elementFromPoint:()=>button},
      innerWidth:800,innerHeight:800,Set,Array,String});
  };
  const hit=JSON.parse(JSON.stringify(probe(false)));
  assert.equal(hit.x,120);assert.equal(hit.y,110);assert.equal(hit.source,'named');
  assert.equal(probe(true),null);
});

test('send control accepts an in-composer wrapper as the hit-tested click target',()=>{
  const span={innerText:'发送',textContent:'发送',childElementCount:0,disabled:false,
    getAttribute:()=>null,getBoundingClientRect:()=>({width:40,height:20,left:100,top:100,right:140,bottom:120}),
    contains:()=>false,matches:()=>false};
  const wrapper={contains:el=>el===span,matches:selector=>selector.includes('.commentInput-right-ct')};
  const container={contains:el=>el===wrapper||el===span,querySelectorAll:selector=>
    selector==='.commentInput-right-ct > div > span:last-child'?[span]:
    selector==='span,div'?[span]:[]};
  const editor={matches:()=>true,closest:()=>container};
  const result=JSON.parse(JSON.stringify(vm.runInNewContext(live.SUBMIT_JS,{document:{activeElement:editor,elementFromPoint:()=>wrapper},
    innerWidth:800,innerHeight:800,Set,Array,String})));
  assert.equal(result.x,120);assert.equal(result.y,110);assert.equal(result.source,'preferred');
});

test('video-like also waits for the verified visible live screen',async t=>{
  const f=setup(t,'like-video',{previewHidden:true});
  assert.equal((await f.run()).code,'live_preview_not_visible');
  assert.equal(f.state().typed,0);assert.equal(f.state().submits,0);
});
test('missing live receipt stays uncertain and cannot be submitted again',async t=>{
  const f=setup(t,'post-comment',{missingReceipt:true});assert.equal((await f.run()).status,'uncertain');
  assert.equal(f.state().submits,1);assert.notEqual((await f.run()).status,'sent_ok');assert.equal(f.state().submits,1);
});

test('comment hook records only safe metadata for an unrecognized publish route',async()=>{
  class FakeXHR {
    addEventListener(_name,callback){this.onLoadEnd=callback;}
    open(method,url){this.method=method;this.url=url;}
    send(){this.status=202;this.responseText='{"status_code":0}';this.onLoadEnd();}
  }
  const window={fetch:async()=>({status:202,clone:()=>({text:async()=>'{"status_code":0}'})})};
  vm.runInNewContext(COMMENT_HOOK_JS,{window,XMLHttpRequest:FakeXHR,URL,URLSearchParams,
    location:{href:video},JSON,String});
  await window.fetch('https://www.douyin.com/aweme/v1/comment/create/?token=private',
    {method:'POST',body:'private comment body'});
  const xhr=new FakeXHR();xhr.open('POST','https://www.douyin.com/aweme/v1/comment/submit/?token=private');xhr.send('{}');
  const rows=JSON.parse(JSON.stringify(window.__commentUnmatchedRequests));
  assert.deepEqual(rows,[
    {method:'POST',path:'/aweme/v1/comment/create/',status:202},
    {method:'POST',path:'/aweme/v1/comment/submit/',status:202},
  ]);
});

test('explicit comment rejection explains the platform code and never resubmits',async t=>{
  const f=setup(t,'post-comment',{declined:true}),result=await f.run();
  assert.equal(result.status,'sent_fail');assert.equal(result.code,'comment_receipt_failed');
  assert.equal(result.platformCode,2105);assert.equal(result.platformHttp,200);
  assert.match(result.error,/平台拒绝.*2105/);
  await f.run();assert.equal(f.state().submits,1);
});
test('someone else posted the same template text: not a success without a receipt',async t=>{
  // 页面上本来就有一条同文案、署别人的名；提交后条数没增长（或增长也仍是别人发的）
  const f=setup(t,'post-comment',{missingReceipt:true,
    ownBefore:{total:1,mine:0},ownAfter:{total:1,mine:0}});
  const result=await f.run();
  assert.equal(result.status,'uncertain');assert.notEqual(result.code,'visible_own_comment_verified');
});
test('missing receipt but my own new comment shows up: verified by text plus account',async t=>{
  const f=setup(t,'post-comment',{missingReceipt:true,
    ownBefore:{total:0,mine:0},ownAfter:{total:1,mine:1}});
  const result=await f.run();
  assert.equal(result.status,'sent_ok');assert.equal(result.code,'visible_own_comment_verified');assert.equal(result.visible,true);
});
test('new matching comment from another account still refuses to claim success',async t=>{
  // 提交后确实多了一条，但署名不是执行账号 —— 不能算我发出的
  const f=setup(t,'post-comment',{missingReceipt:true,
    ownBefore:{total:0,mine:0},ownAfter:{total:1,mine:0}});
  const result=await f.run();
  assert.equal(result.status,'uncertain');assert.equal(result.code,'comment_visible_but_not_own');
});
test('even correctly signed replacement text is rejected by worker review contract',t=>{
  const f=setup(t,'reply-comment');assert.equal(live.scopeFor(f.sign({...f.command,text:'换掉已确认正文'}),f.file),null);
  assert.equal(live.scopeFor(f.sign({...f.command,commentAuthor:'另一个作者'}),f.file),null);
});

test('unverified native GIF or mention never degrades into and sends plain text',async t=>{
  const f=setup(t,'post-comment');
  const targets=[{query:'AI助手',id:'user_123456',name:'AI助手'}];
  const command={...f.command,text:'@AI助手 关于工作流的输入输出，可以具体说说吗？',commentBody:'关于工作流的输入输出，可以具体说说吗？',
    mentionPosition:'before',mentionTargets:JSON.stringify(targets),stickerId:'gif_123456',stickerName:'点头',stickerUrl:'https://cdn.example/gif.webp'};
  const scope=JSON.parse(fs.readFileSync(f.file,'utf8'));scope.reviewedActions=[command];fs.writeFileSync(f.file,JSON.stringify(scope));
  const signed={...command,accountId:'account',leadgenTaskId:'task',scopeId:scope.scopeId,deadlineAt:Date.now()+60000};
  signed.acceptanceSignature=crypto.createHmac('sha256',scope.secret).update(JSON.stringify(signatureFields(signed,
    ['type','accountId','leadgenTaskId','videoUrl','commentId','text','scopeId','deadlineAt']).map(k=>String(signed[k]||'')))).digest('hex');
  const compose=extras.composeExtras;
  extras.composeExtras=async()=>false;
  const io={...f.io,ensureLivePreview:async()=>true,evaluate:async code=>code.includes('contenteditable')&&code.includes('textarea')&&code.includes('data-e2e=comment-sticker-preview')?false:f.io.evaluate(code)};
  try{assert.equal((await live.executeLive(signed,io)).code,'native_extras_not_verified');
    assert.equal(f.state().submits,0);assert.equal(f.state().typed,0);}
  finally{extras.composeExtras=compose;}
});

test('GIF receipt must be a platform-selected sticker ID; HTTP text-only success stays uncertain',()=>{
  const target={videoId:'7400000000000000001',commentId:'',text:'评论正文',stickerId:'gif_123456'};
  const make=sticker=>[{status:200,targetVideoId:target.videoId,targetCommentId:'0',body:JSON.stringify({status_code:0,
    comment:{cid:'987654321',aweme_id:target.videoId,reply_id:'0',text:target.text,...(sticker?{sticker_id:sticker}:{})}})}];
  assert.equal(classifyCommentReceipts(make(''),target),'uncertain');
  assert.equal(classifyCommentReceipts(make('gif_other'),target),'uncertain');
  assert.equal(classifyCommentReceipts(make('gif_123456'),target),'sent_ok');
});

function editorDom({containers=[],editors=[],main=[],placeholders=[],prompts=[],hit=null}={}){
  const rect={width:300,height:50,left:10,top:10,right:310,bottom:60};
  const node=extra=>({innerText:'',className:'',childElementCount:0,offsetParent:{},closest:()=>null,
    contains:()=>false,scrollIntoView:()=>{},getBoundingClientRect:()=>rect,...extra});
  const container=node({contains:el=>el===hit||containers.includes(el),querySelectorAll:selector=>
    selector==='.comment-mainContent'?main:selector==='[data-e2e="comment-placeholder"],[class*="comment-input-placeholder"]'?placeholders:
    selector==='span,div,p'?prompts:[]});
  const document={querySelectorAll:selector=>selector==='.comment-input-inner-container'?containers.length?containers:[container]:
    selector==='.comment-input-inner-container [contenteditable="true"]'?editors:
    selector==='.comment-input-inner-container input[type="file"]'?[]:[],querySelector:()=>null,
    elementFromPoint:()=>hit};
  return {document,container};
}

test('comment entry accepts the new unlabelled prompt inside the unique empty composer',()=>{
  const prompt={innerText:'说点什么',childElementCount:0,closest:()=>null,scrollIntoView:()=>{},
    getBoundingClientRect:()=>({width:300,height:50,left:10,top:10})};
  const {document}=editorDom({prompts:[prompt],hit:prompt});
  const result=vm.runInNewContext(live.prepareEditor(''),{document,innerWidth:800,innerHeight:800,JSON,String});
  assert.equal(result.found,true);assert.equal(result.x,160);assert.equal(result.y,35);
});

test('comment entry tolerates an in-composer overlay but never clicks the send area',()=>{
  const overlay={tagName:'DIV',className:'input-decoration',closest:()=>null};
  const main={innerText:'',className:'comment-mainContent',contains:()=>false,scrollIntoView:()=>{},
    getBoundingClientRect:()=>({width:300,height:50,left:10,top:10})};
  const {document}=editorDom({main:[main],hit:overlay});
  const result=vm.runInNewContext(live.prepareEditor(''),{document,innerWidth:800,innerHeight:800,JSON,String});
  assert.equal(result.found,true,JSON.stringify(result));assert.equal(result.fallback,true);
  overlay.closest=selector=>selector==='.commentInput-right-ct'?{}:null;
  const blocked=vm.runInNewContext(live.prepareEditor(''),{document,innerWidth:800,innerHeight:800,JSON,String});
  assert.equal(blocked.found,false);assert.equal(blocked.reason,'click_target_occluded');
});

test('comment entry reports why it refused instead of a generic missing code',()=>{
  const rect=()=>({width:300,height:50,left:10,top:10});
  const a={getBoundingClientRect:rect},b={getBoundingClientRect:rect};
  const {document}=editorDom({containers:[a,b]});
  const result=vm.runInNewContext(live.prepareEditor(''),{document,innerWidth:800,innerHeight:800,JSON,String});
  assert.equal(result.found,false);assert.equal(result.reason,'container_not_unique');assert.equal(result.containers,2);
});

const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {commentProbe,RECEIPT_HOOK,receiptStatus,executeCommentLike}=require('../comment-like');
const live=require('../live-platform');
const VIDEO='https://www.douyin.com/video/7400000000000000001';
const command={type:'like-comment',accountId:'a',videoUrl:VIDEO,commentId:'123456789',commentAuthor:'作者',text:'想了解工作流'};

function fixture(options={}) {
  let liked=!!options.already,clicks=0,stopped=false,claimed=0,probes=0,reloads=0,seeked=0,downs=0;
  const row={querySelectorAll(selector){
    if(selector.startsWith('[id^='))return [marker];
    if(selector.startsWith('[data-e2e="comment-username'))return options.fallbackAuthor||options.textOnly?[]:[name];
    if(selector==='span[class*="name"]')return options.textOnly?[]:(options.fallbackAuthor?[name]:[]);
    if(selector==='.comment-item-info-wrap')return options.textOnly?[]:[{...own,nextElementSibling:body}];
    if(selector.includes('comment-level-1')||selector.includes('comment-content'))return options.textOnly?[]:[body];
    if(selector.startsWith('[data-e2e="comment-digg')){const other={...control,contains:e=>e===other};return options.ambiguousControl?[control,other]:[control];}
    return [];
  }};
  const own={closest:()=>row};
  const marker={...own,id:'tooltip_'+(options.wrongComment?'999999999':command.commentId)};
  const name={...own,innerText:options.wrongAuthor?'别人':'作者'};
  const body={...own,innerText:options.wrongText?'不同正文':options.badge?command.text+' 作者赞过':options.emoji?command.text+' 😊':command.text};
  row.innerText=options.textOnly?[options.wrongAuthor?'别人':'作者',body.innerText,'2小时前','回复','分享'].join('\n'):'';
  const control={...own,contains:e=>e===control,scrollIntoView(){},
    matches:s=>options.platformDom && s==='p.VpA2NKl1',
    classList:{contains:s=>s==='tOgCrAK_' && liked},
    closest:s=>s==='.comment-item-stats-container'?{closest:()=>row}:row,
    querySelector:s=>options.platformDom&&!options.missingIcon&&s==='svg.Z4qg7NEM'?{}:null,
    querySelectorAll:s=>s==='span'?[{}]:[],
    getAttribute:key=>key==='aria-pressed'?(options.unknownState||options.platformDom?null:String(liked)):key==='aria-disabled'?String(!!options.disabled):null,
    getBoundingClientRect:()=>({left:100,top:200,width:40,height:30,right:140,bottom:230})};
  const document={querySelectorAll:()=>options.ambiguousRow?[row,row]:options.missing?[]:[row],elementFromPoint:()=>options.obscured?null:control};
  const window={fetch:async()=>({status:options.http||200,clone:()=>({text:async()=>JSON.stringify({status_code:options.declined?1:0})})})};
  class XMLHttpRequest {
    open(){}
    addEventListener(_name,callback){this.callback=callback;}
    send(){this.status=options.http||200;this.responseText=JSON.stringify({status_code:options.declined?1:0});this.callback?.();}
  }
  const context=vm.createContext({document,window,innerWidth:1280,innerHeight:900,URL,URLSearchParams,XMLHttpRequest,location:{href:VIDEO}});
  const evaluate=async code=>{
    if(code===RECEIPT_HOOK&&options.noHook)return false;
    if(code.includes('const expected=')) {
      probes++;
      if(options.changeBeforeClick&&probes===2)liked=true;
      if(options.stopBeforeClick&&probes===2)stopped=true;
    }
    if(code.startsWith('(dir =>')) {seeked++;if(code.includes("('down')"))downs++;return {opened:false,scrollTop:0};}
    if(code.includes('const expected=')&&options.hiddenUntilScrolls&&seeked<options.hiddenUntilScrolls)
      return {found:false,reason:'comment_not_found'};
    return vm.runInContext(code,context);
  };
  const io={evaluate,sleep:async()=>{},reload:async()=>{reloads++;if(options.lostAfterRefresh||options.delayedLikeAfterRefresh)liked=false;if(options.stopDuringRefresh)stopped=true;if(options.throwDuringRefresh)throw Error('reload failed');},click:async()=>{
    clicks++;
    if(options.throwAfterClick)throw new Error('lost transport');
    if(!options.noState&&!options.declined)liked=true;
    if(options.stopAfterClick)stopped=true;
    if(!options.noReceipt){
      const url='https://'+(options.receiptHost||'www.douyin.com')+'/aweme/v1/web/comment/digg/';
      const body=new URLSearchParams({cid:options.receiptComment||command.commentId,
        digg_type:options.unlike?'0':'1',aweme_id:options.receiptVideo||VIDEO.split('/').pop()});
      if(options.xhr){const request=new XMLHttpRequest();request.open('POST',url);request.send(body);}
      else await window.fetch(url,{body});
      await Promise.resolve();await Promise.resolve();
    }
  }};
  io.ensureLivePreview=async()=>true;
  return {io,context,clicks:()=>clicks,claimed:()=>claimed,reloads:()=>reloads,seeked:()=>seeked,downs:()=>downs,options:{active:()=>!stopped,
    identityMatches:async()=>!options.wrongAccount,claim:()=>{claimed++;return !options.consumed;}}};
}

test('comment DOM probe validates exact row, author, full text, state and hit target',async()=>{
  const f=fixture();assert.equal((await f.io.evaluate(commentProbe({commentId:command.commentId,authorName:command.commentAuthor,content:command.text}))).already,false);
  for(const options of [{wrongComment:true},{wrongAuthor:true},{wrongText:true},{ambiguousRow:true},{ambiguousControl:true},{unknownState:true},{obscured:true},{disabled:true}]){
    const sample=fixture(options);const result=await executeCommentLike(command,sample.io,sample.options);
    assert.equal(result.status,'skipped',JSON.stringify(options));assert.equal(sample.clicks(),0);
  }
});

test('comment author fallback still requires the exact comment ID, author and text',async()=>{
  const f=fixture({fallbackAuthor:true});
  assert.equal((await executeCommentLike(command,f.io,f.options)).status,'sent_ok');
  for(const options of [{fallbackAuthor:true,wrongAuthor:true},{fallbackAuthor:true,wrongComment:true},{fallbackAuthor:true,wrongText:true}]){
    const f=fixture(options);assert.equal((await executeCommentLike(command,f.io,f.options)).status,'skipped');
    assert.equal(f.clicks(),0);
  }
});
test('comment-like requires both stable state and bound successful receipt',async()=>{
  const f=fixture();const result=await executeCommentLike(command,f.io,f.options);
  assert.equal(result.status,'sent_ok');assert.equal(f.clicks(),1);assert.equal(f.claimed(),1);
  assert.equal(result.code,'comment_like_receipt_and_state_verified');assert.equal(f.reloads(),0);
  assert.equal(f.context.window.__commentLikeReceipts[0].comment,command.commentId);
});

test('missing or failed first visible frame never claims or clicks',async()=>{
  for(const ready of [undefined,async()=>false,async()=>{throw Error('preview disconnected');}]){
    const f=fixture();f.io.ensureLivePreview=ready;
    const result=await executeCommentLike(command,f.io,f.options);
    assert.equal(result.status,'skipped');assert.equal(f.clicks(),0);assert.equal(f.claimed(),0);
  }
});
test('successful receipt without same-page liked state is uncertain and never refreshes or retries',async()=>{
  const f=fixture({noState:true});
  const result=await executeCommentLike(command,f.io,f.options);
  assert.equal(result.status,'uncertain');assert.equal(f.clicks(),1);assert.equal(f.claimed(),1);
  assert.equal(result.code,'comment_like_not_confirmed');assert.equal(f.reloads(),0);
});
test('observed platform DOM uses the verified selected class and preserves existing likes',async()=>{
  const f=fixture({platformDom:true});
  assert.equal((await executeCommentLike(command,f.io,f.options)).status,'sent_ok');
  assert.equal(f.clicks(),1);
  for(const options of [{platformDom:true,already:true},{platformDom:true,missingIcon:true}]){
    const sample=fixture(options);
    assert.equal((await executeCommentLike(command,sample.io,sample.options)).status,'skipped');
    assert.equal(sample.clicks(),0);
  }
});
test('XHR receipts follow the same exact-target contract as fetch',async()=>{
  const f=fixture({xhr:true});assert.equal((await executeCommentLike(command,f.io,f.options)).status,'sent_ok');
  for(const options of [{xhr:true,receiptComment:'77777777'},{xhr:true,unlike:true},{receiptHost:'evil.invalid'}]){
    const f=fixture(options);assert.equal((await executeCommentLike(command,f.io,f.options)).status,'uncertain');
  }
});
test('existing likes, changed rows, wrong account and failed hook never submit',async()=>{
  for(const options of [{already:true},{changeBeforeClick:true},{wrongAccount:true},{noHook:true},{consumed:true},{stopBeforeClick:true}]){
    const f=fixture(options);assert.equal((await executeCommentLike(command,f.io,f.options)).status,'skipped');assert.equal(f.clicks(),0);
  }
});
test('missing evidence, wrong targets, unlike receipts and stops are uncertain',async()=>{
  for(const options of [{noReceipt:true},{noState:true},{receiptComment:'888888888'},{receiptVideo:'888888888'},
    {unlike:true},{http:503},{throwAfterClick:true},{stopAfterClick:true}]){
    const f=fixture(options);const result=await executeCommentLike(command,f.io,f.options);
    assert.equal(result.status,'uncertain',JSON.stringify(options));assert.equal(f.clicks(),1);
  }
});
test('explicit decline and conflicting receipts cannot count success',async()=>{
  const f=fixture({declined:true});assert.equal((await executeCommentLike(command,f.io,f.options)).status,'sent_fail');
  const receipt={comment:command.commentId,video:VIDEO.split('/').pop(),action:'1',http:200,code:0};
  assert.equal(receiptStatus([receipt,{...receipt,code:1}],{commentId:command.commentId,videoId:receipt.video}),'uncertain');
  assert.equal(receiptStatus([{...receipt,code:true}],{commentId:command.commentId,videoId:receipt.video}),'uncertain');
});
test('monitor scope waits on the visible render frame instead of the review panel',async()=>{
  const monitor={mode:'monitor',nickname:'测试账号',secret:'x'.repeat(40),scopeId:'s',expiresAt:Date.now()/1000+60,
    accountId:'a',leadgenTaskId:'t',videoUrls:['*'],actions:{'like-comment':100}};
  // 审核台面板不存在：ensureLivePreview 永远 false，但采集页可见帧核验通过 → 必须真的点下去。
  const ok=fixture();ok.io.ensureLivePreview=async()=>false;ok.io.ensureActionable=async()=>true;
  const result=await executeCommentLike(command,ok.io,{...ok.options,scope:monitor});
  assert.equal(result.status,'sent_ok');assert.equal(ok.clicks(),1);
  // 可见帧核验不通过 → 不点、不消耗尝试。
  for(const actionable of [async()=>false,async()=>{throw Error('page hidden');},undefined]){
    const f=fixture();f.io.ensureLivePreview=async()=>false;f.io.ensureActionable=actionable;
    const skipped=await executeCommentLike(command,f.io,{...f.options,scope:monitor});
    assert.equal(skipped.code,'comment_page_not_visible');assert.equal(f.clicks(),0);assert.equal(f.claimed(),0);
  }
  // 人工确认路径（非 monitor）仍然只认审核台首帧，不会被可见帧绕过。
  const reviewed=fixture();reviewed.io.ensureLivePreview=async()=>false;reviewed.io.ensureActionable=async()=>true;
  const blocked=await executeCommentLike(command,reviewed.io,{...reviewed.options,scope:{...monitor,mode:'review'}});
  assert.equal(blocked.code,'comment_page_not_visible');assert.equal(reviewed.clicks(),0);
});
test('like-added badge on the same row never hides an already matched comment',async()=>{
  // 作者点赞后平台会往这一行追加「作者赞过」，正文因此变长；
  // 整段精确比对会让后续每条重试都报 comment_not_found（真机踩过）。
  const f=fixture({badge:true});
  const result=await executeCommentLike(command,f.io,f.options);
  assert.equal(result.status,'sent_ok');assert.equal(f.clicks(),1);
  // 正文确实不同时仍然要拒绝。
  const wrong=fixture({wrongText:true});
  assert.equal((await executeCommentLike(command,wrong.io,wrong.options)).status,'skipped');
});
test('live scope binds exact comment and author and a single durable attempt',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'comment-like-scope-')),file=path.join(dir,'scope.json');
  const scope={secret:'x'.repeat(40),scopeId:'one-comment',expiresAt:Date.now()/1000+60,
    accountId:'a',nickname:'测试账号',leadgenTaskId:'t',videoUrls:[VIDEO],actions:{'like-comment':1},
    commentTargets:[{videoUrl:VIDEO,commentId:command.commentId,authorName:command.commentAuthor,content:command.text}]};
  fs.writeFileSync(file,JSON.stringify(scope));
  const cmd={...command,leadgenTaskId:'t',scopeId:scope.scopeId,deadlineAt:Date.now()+60000};
  const fields=['type','accountId','leadgenTaskId','videoUrl','commentId','text','scopeId','deadlineAt','commentAuthor'];
  cmd.acceptanceSignature=crypto.createHmac('sha256',scope.secret).update(JSON.stringify(fields.map(k=>String(cmd[k]||'')))).digest('hex');
  assert.ok(live.scopeFor(cmd,file));
  for(const field of ['commentId','commentAuthor','text','videoUrl'])assert.equal(live.scopeFor({...cmd,[field]:'changed'},file),null);
  const accepted=live.scopeFor(cmd,file);assert.equal(live.claimAttempt(accepted,'like-comment'),true);assert.equal(live.claimAttempt(accepted,'like-comment'),false);
  delete scope.commentTargets;fs.writeFileSync(file,JSON.stringify(scope));assert.equal(live.scopeFor(cmd,file),null);
});

test('live batch scope authorizes and claims each exact comment only once',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'comment-like-batch-scope-')),file=path.join(dir,'scope.json');
  const targets=[
    {videoUrl:VIDEO,commentId:'123456789',authorName:'作者',content:'第一条'},
    {videoUrl:VIDEO,commentId:'987654321',authorName:'另一位作者',content:'第二条'},
  ];
  const scope={secret:'x'.repeat(40),scopeId:'two-comments',expiresAt:Date.now()/1000+60,
    accountId:'a',nickname:'测试账号',leadgenTaskId:'t',videoUrls:[VIDEO],actions:{'like-comment':2},commentTargets:targets};
  fs.writeFileSync(file,JSON.stringify(scope));
  const fields=['type','accountId','leadgenTaskId','videoUrl','commentId','text','scopeId','deadlineAt','commentAuthor'];
  const commands=targets.map(target=>{
    const cmd={type:'like-comment',accountId:'a',leadgenTaskId:'t',videoUrl:VIDEO,commentId:target.commentId,
      text:target.content,scopeId:scope.scopeId,deadlineAt:Date.now()+60000,commentAuthor:target.authorName};
    cmd.acceptanceSignature=crypto.createHmac('sha256',scope.secret).update(JSON.stringify(fields.map(k=>String(cmd[k]||'')))).digest('hex');
    return cmd;
  });
  const accepted=commands.map(cmd=>live.scopeFor(cmd,file));
  assert.ok(accepted.every(Boolean));
  assert.equal(live.claimAttempt(accepted[0],'like-comment',commands[0]),true);
  assert.equal(live.claimAttempt(accepted[0],'like-comment',commands[0]),false);
  assert.equal(live.claimAttempt(accepted[1],'like-comment',commands[1]),true);
  assert.equal(live.claimAttempt(accepted[1],'like-comment',commands[1]),false);
  assert.equal(live.claimAttempt(accepted[0],'like-comment',commands[1]),false);
});

test('text-only new comment DOM and emoji rendering differences still match author and content',async()=>{
  // 2026-12-19 真机：新版评论项没有 info-wrap / comment-username-1，昵称与正文只在整行文本里；
  // 平台把 🙂 渲染成 😊（或结尾标点不同），整段字符串比对会一直不命中。
  const emoji=(options={})=>{const f=fixture({textOnly:true,...options});return f;};
  for(const options of [{textOnly:true},{textOnly:true,emoji:true},{textOnly:true,badge:true}]){
    const f=fixture(options);const result=await executeCommentLike(command,f.io,f.options);
    assert.equal(result.status,'sent_ok',JSON.stringify(options));assert.equal(f.clicks(),1);
  }
  const f=emoji();assert.equal((await executeCommentLike({...command,text:'想了解工作流'},f.io,f.options)).status,'sent_ok');
  for(const options of [{textOnly:true,wrongAuthor:true},{textOnly:true,wrongText:true}]){
    const bad=fixture(options);assert.equal((await executeCommentLike(command,bad.io,bad.options)).status,'skipped');
    assert.equal(bad.clicks(),0);
  }
  // 真正的正文不同不能因为去掉尾部表情而被放过。
  const bad=fixture({textOnly:true});bad.context.window;const wrong={...command,text:'想了解完全不同的东西'};
  const res=await executeCommentLike(wrong,bad.io,bad.options);assert.equal(res.status,'skipped');assert.equal(bad.clicks(),0);
});

test('virtual-list comment hidden below the fold is found by opening and scrolling the real scroller',async()=>{
  // 目标评论排在首屏之外：旧逻辑滚的是不可滚的 comment-list，滚不动就一直 comment_not_found。
  for(const hiddenUntilScrolls of [5,8,10]){
    const f=fixture({hiddenUntilScrolls});
    const result=await executeCommentLike(command,f.io,f.options);
    assert.equal(result.status,'sent_ok',String(hiddenUntilScrolls));
    assert.equal(f.clicks(),1);
    assert.ok(f.downs()>0,'must scroll the comment container');
  }
});

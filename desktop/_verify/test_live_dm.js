const test=require('node:test'),assert=require('node:assert/strict');
const dm=require('../live-dm');
const command={type:'send-dm',recipientId:'MS4wLjAB_target',commentAuthor:'潜客',text:'你好，关于工作流的问题可以交流。'};
function fixture(options={}) {
  let draft=options.draft||'',seq=0,claimed=0,clicks=0;const keys=[];
  const receipt={seq:1,http:200,code:0,recipientId:command.recipientId,text:command.text,messageId:'123456789'};
  const io={navigate:async()=>{},sleep:async()=>{},click:async()=>{clicks++;if(clicks===3){draft='';seq=1;}},
    // Ctrl+A + Backspace 模拟全选清空；enter 不做内容变更。
    // keyThrows 用于复现 2026-12-11 真机：sendInputEvent 抛错导致整条私信 65ms 崩掉。
    key:async(k,mods)=>{
      keys.push(String(k));
      if(options.keyThrows)throw new Error('Live command stopped');
      if(String(k).toUpperCase()==='A'&&mods&&mods.length)draft='';
    },
    type:async text=>{draft=text;},evaluate:async script=>{
      if(options.hookThrows&&script===dm.DM_HOOK_JS)throw new Error('Execution context destroyed');
      if(script===dm.profileProbe(command,'测试账号'))return options.profileMissing?null:{x:1,y:2};
      // 主页同行探针：默认给一个干净主页，peer 选项用来模拟同行。
      if(script===dm.peerProbe(command)){
        if(options.peerThrows)throw new Error('Execution context destroyed');
        return options.peer||{title:'潜客',desc:'做女装六年，想解决流量问题',info:''};
      }
      if(script===dm.chatProbe(command,'测试账号'))return options.wrongRecipient?null:
        {editor:{x:2,y:3},submit:{x:3,y:4},draft,focused:!options.unfocused};
      if(script.includes("Array.from(document.querySelectorAll(s)).filter(vis).length"))return 1;
      if(script==='window.__leadDmSeq || 0')return 0;
      if(script.startsWith('(window.__leadDmReceipts'))return options.receipts||[receipt];
    }};
  const guard={scope:{nickname:'测试账号'},active:()=>!options.stopped,claim:()=>{claimed++;return !options.consumed;}};
  return {run:()=>dm.executeDm(command,io,guard),state:()=>({claimed,clicks,seq,keys})};
}
test('DM requires exact fresh server acknowledgement and cleared draft in same recipient panel',async()=>{
  const f=fixture();const result=await f.run();assert.equal(result.status,'sent_ok');assert.equal(f.state().claimed,1);
});
test('unknown protocol or different recipient, text or missing server id stays uncertain without retry',async()=>{
  for(const receipts of [[],[{http:200,code:0,recipientId:'other',text:command.text,messageId:'123456789'}],
    [{http:200,code:0,recipientId:command.recipientId,text:'different',messageId:'123456789'}],
    [{http:200,code:0,recipientId:command.recipientId,text:command.text,messageId:''}]]) {
    const f=fixture({receipts});assert.equal((await f.run()).status,'uncertain');assert.equal(f.state().clicks,3);
    assert.equal(f.state().claimed,1);
  }
});
test('uncertain DM result never submits a second time with Enter',async()=>{
  const f=fixture({receipts:[]});
  const result=await f.run();
  assert.equal(result.status,'uncertain');
  assert.ok(!f.state().keys.includes('Enter'));
});
test('DM rejects missing identity, wrong recipient, stop and consumed attempts',async()=>{
  for(const options of [{profileMissing:true},{wrongRecipient:true},
    {stopped:true},{unfocused:true},{consumed:true}]) {
    const f=fixture(options);assert.equal((await f.run()).status,'skipped');assert.ok(f.state().clicks<3);
  }
});
// 2026-12-09：抖音把占位提示渲染成真实文本节点，旧版误判成草稿直接跳过，
// 导致所有私信发不出去。新版应清空占位/残留内容后正常发出。
test('DM clears placeholder/prefilled draft and still sends with verified receipt',async()=>{
  for(const placeholder of ['发送消息给 潜客','说点什么...','@潜客 ']) {
    const f=fixture({draft:placeholder});
    const result=await f.run();
    assert.equal(result.status,'sent_ok',`draft=${placeholder}`);
    assert.equal(f.state().claimed,1);
  }
});
test('DM explicit rejection is recorded as failure, not success',async()=>{
  const f=fixture({receipts:[{http:200,code:7,recipientId:command.recipientId,text:command.text}]});
  assert.equal((await f.run()).status,'sent_fail');
});
test('live probes are valid with hostile names, and no offline fake conversation attributes are imported',()=>{
  const hostile={...command,commentAuthor:'<script>"\\\n</script>'};
  for(const code of [dm.profileProbe(hostile,'账号'),dm.chatProbe(hostile,'账号'),dm.DM_HOOK_JS])
    assert.doesNotThrow(()=>new Function('return '+code));
  assert.equal(dm.profileUrl('../wrong'),'');
  assert.ok(!dm.chatProbe(command,'账号').includes('data-conversation-id'));
});

// 2026-12-09：抖音私信编辑器空态常驻零宽字符(U+200B)占位，trim() 去不掉，
// 曾被误判成真实草稿。chatProbe 必须把它归一化为空，且保留真实文字不变。
test('chatProbe strips zero-width placeholder so empty editor reads as no draft',()=>{
  const vm=require('node:vm');
  const rect=()=>({left:400,top:100,width:200,height:40,bottom:140});
  const link={getBoundingClientRect:rect,href:dm.profileUrl(command.recipientId),innerText:command.commentAuthor};
  const submit={getBoundingClientRect:()=>({left:200,top:400,width:80,height:40,bottom:440}),innerText:'发送',disabled:false,getAttribute:()=>null,contains:()=>true,className:''};
  const panel={getBoundingClientRect:()=>({left:300,top:0,width:350,height:500,bottom:500}),
    querySelectorAll:sel=>sel==='button,[role="button"],[data-e2e]'?[submit]:sel==='a[href*="/user/"]'?[link]:[]};
  const middle={parentElement:panel,getBoundingClientRect:rect,className:''};
  const inner={parentElement:middle,getBoundingClientRect:rect,className:''};
  const makeEditor=(text)=>({parentElement:inner,getBoundingClientRect:rect,innerText:text,tagName:'DIV',
    getAttribute:()=>null,contains:()=>true,className:''});
  const document={body:{innerText:''},activeElement:null,querySelector:()=>null,
    elementFromPoint:(x,y)=>y>100?submit:editor0,
    querySelectorAll:sel=>sel.startsWith('header ')?[{textContent:'测试账号关注'}]:[editor0]};
  let editor0=makeEditor('\u200b');
  const run=()=>vm.runInNewContext(dm.chatProbe(command,'测试账号'),{document,innerHeight:1000,innerWidth:1000,
    location:{href:dm.profileUrl(command.recipientId)}});
  let r=run();assert.ok(r);assert.equal(r.draft,'','零宽占位符应归一化为空');
  document.documentElement=null;
  editor0=makeEditor('\u200b你好\u200b');document.activeElement=editor0;
  r=run();assert.ok(r);assert.equal(r.draft,'你好','真实文字保留，零宽字符剥离');
  // 2026-12-11：抖音换用 U+2060 WORD JOINER 等其它 Cf 码点后，老正则 U+200B~U+200D
  // 漏网，真机读到 len=1 的"草稿"。\p{Cf} 必须把这些也剥成空。
  editor0=makeEditor('\u2060\u200c\u200f\ufeff');document.activeElement=editor0;
  r=run();assert.ok(r);assert.equal(r.draft,'','U+2060/U+200C/U+200F/BOM 等 Cf 码点全部剥离');
  editor0=makeEditor('\u2060目标文案\u200b');document.activeElement=editor0;
  r=run();assert.ok(r);assert.equal(r.draft,'目标文案','Cf 包裹的真实文案完整保留');
});

test('recipient identity must be in the active chat header, never just a contacts sidebar',()=>{
  const vm=require('node:vm');
  const rect=()=>({left:0,top:0,width:100,height:40,bottom:40});
  let headerTarget=true;
  const link={getBoundingClientRect:rect,href:dm.profileUrl(command.recipientId),innerText:command.commentAuthor};
  const header={getBoundingClientRect:rect,querySelectorAll:()=>headerTarget?[link]:[]};
  const submit={getBoundingClientRect:()=>({left:200,top:400,width:80,height:40,bottom:440}),innerText:'发送',disabled:false,getAttribute:()=>null,contains:()=>true};
  const panel={getBoundingClientRect:()=>({left:0,top:0,width:350,height:500,bottom:500}),
    querySelectorAll:selector=>selector==='button,[role="button"]'?[submit]:selector==='a[href*="/user/"]'&&headerTarget?[link]:[]};
  const middle={parentElement:panel,getBoundingClientRect:rect};
  const inner={parentElement:middle,getBoundingClientRect:rect};
  const editor={parentElement:inner,getBoundingClientRect:rect,innerText:'',getAttribute:()=>null,contains:()=>true};
  const body={};panel.parentElement=body;
  const document={body,activeElement:editor,querySelector:()=>null,elementFromPoint:(x,y)=>y>100?submit:editor,
    querySelectorAll:selector=>selector.startsWith('header ')?[{textContent:'测试账号关注'}]:[editor]};
  const probe=()=>vm.runInNewContext(dm.chatProbe(command,'测试账号'),{
    document,innerHeight:1000,location:{href:dm.profileUrl(command.recipientId)}});
  assert.ok(probe());
  headerTarget=false;assert.equal(probe(),null);
  headerTarget=true;assert.ok(probe());
  headerTarget=false;assert.equal(probe(),null);
});

test('live DM hook records only reduced confirmation fields from fresh relevant responses',async()=>{
  const vm=require('node:vm');
  const body={status_code:0,message:{recipient_sec_uid:command.recipientId,text:command.text,server_message_id:'123456789',secret:'must-not-retain'}};
  const window={fetch:async()=>({status:200,clone:()=>({text:async()=>JSON.stringify(body)})})};
  function XHR(){}XHR.prototype.open=function(){};XHR.prototype.send=function(){};
  vm.runInNewContext(dm.DM_HOOK_JS,{window,XMLHttpRequest:XHR});
  await window.fetch('https://www.douyin.com/im/message/send');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(window.__leadDmReceipts.length,1);
  assert.equal(dm.classifyDmReceipts(window.__leadDmReceipts,command),'sent_ok');
  assert.ok(!JSON.stringify(window.__leadDmReceipts).includes('must-not-retain'));
  await window.fetch('https://www.douyin.com/other/read');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(window.__leadDmReceipts.length,1);
});

// 2026-12-11 真机回归：sendInputEvent 的 io.key 在真机上会抛异常（视图被回收/keyCode
// 非法）。旧版 chatProbe 没剥到新的零宽占位符(U+2060 等)，进入清空块后 io.key 抛错，
// 整条指令 65ms 内直接跳到 catch → 95 条私信全 skipped。现在清空失败必须尽力而为：
// key 抛错时既不能崩掉整条指令，也不能把目标文案拼在残留草稿后面发出去。
test('DM survives io.key throwing while clearing placeholder draft (no 65ms abort)',async()=>{
  const f=fixture({draft:'\u2060说点什么...',keyThrows:true});
  const result=await f.run();
  // 不崩、不超时；因草稿清不掉且无法覆盖，安全策略是 skip 而非发错。
  assert.ok(['skipped','uncertain','sent_ok'].includes(result.status),`status=${result.status}`);
  assert.ok(!String(result.code).startsWith('dm_page_not_verified:'),`不应是未分类的页面异常: ${result.code}`);
});

// 2026-12-11：真机失败再也不能只剩一个 dm_page_not_verified。任何未捕获异常都必须
// 带上 stage 与 error 字段落到返回结果，让 agent.log 里能直接定位卡在哪一步。
test('unhandled exception returns stage and error details instead of a bare code',async()=>{
  const f=fixture({hookThrows:true});
  const result=await f.run();
  assert.equal(result.status,'skipped');
  assert.ok(result.stage,String(result.stage),'必须带 stage');
  assert.ok(result.error&&result.error.message,String(result.error&&result.error.message),'必须带 error.message');
  assert.ok(String(result.code).startsWith('dm_page_not_verified:'),`code 应含阶段: ${result.code}`);
});

// 2026-12-13 用户反馈：主页那位自己也在做 AI 获客智能体，是同行，系统却发了私信。
// 主页简介/昵称把身份写明了就不发——连「私信」按钮都不点，更不输入任何文字。
test('DM is blocked before clicking when the profile itself is a peer/competitor',async()=>{
  for(const peer of [
    {title:'大兵ddb',desc:'AI获客系统 | 全自动跑客户 | 可先用后付',info:''},
    {title:'某代运营团队',desc:'专注私域代运营，欢迎同行交流',info:''},
    {title:'曜垣科技',desc:'智能体开发 / 企业定制',info:''},
  ]) {
    const f=fixture({peer});
    const result=await f.run();
    assert.equal(result.status,'skipped',`${peer.title} 应被跳过`);
    assert.equal(result.code,'dm_peer_blocked',`${peer.title} 应判同行: ${result.code}`);
    assert.equal(f.state().clicks,0,'不能点开私信面板');
  }
});
test('real merchant profile is still allowed to receive the DM',async()=>{
  const f=fixture({peer:{title:'甜一点',desc:'女装店主，坚持直播6个月，流量还是差',info:''}});
  const result=await f.run();
  assert.equal(result.status,'sent_ok');
});
test('peer probe failure does not block a legitimate send',async()=>{
  // 探针抛错时按「读不到简介」处理，继续发送，不能因为取证失败整条卡死。
  const f=fixture({peerThrows:true});
  const result=await f.run();
  assert.equal(result.status,'sent_ok');
});

const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {waitForVisiblePreview}=require('../live-dashboard');

test('first-frame gate rejects stale, hidden, stopped and disconnected previews',async()=>{
  for(const scenario of ['stale','hidden','stopped','ready']){
    let time=1000;
    const result=await waitForVisiblePreview({now:()=>time,stopped:()=>scenario==='stopped',
      sleep:async ms=>{time+=ms;},frame:async()=>({visible:scenario!=='hidden',capturedAt:scenario==='stale'?999:time})},{timeoutMs:500});
    assert.equal(result,scenario==='ready',scenario);
  }
});

test('dashboard projection keeps actual run identities and never invents preview cards',async()=>{
  const code=fs.readFileSync(path.resolve(__dirname,'../../ui/assets/LiveDashboardModel.js'),'utf8');
  const {projectLiveCards,projectExecutionCards,liveStatusText,preferredDashboardLogId}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
  const current={mode:'live',taskKind:'comment_like',taskId:'t',runId:'new',accountId:'a',startedAt:200,
    status:'failed',isSessionFinished:true,stats:{commentLikeSuccess:0,commentLikeUncertain:1}};
  const items=[{...current,runId:'old',startedAt:100},{...current,mode:'offline',runId:'offline',startedAt:300},current];
  const cards=projectLiveCards(items);assert.equal(cards.length,2);assert.equal(cards[0].runId,'new');
  assert.notEqual(cards[0].id,cards[1].id);
  assert.equal(cards[0].displayStats.commentLikeStats.success,0);assert.equal(liveStatusText(cards[0]),'结果待核验');
  assert.equal(projectLiveCards(items,new Set(['new'])).length,1);
  assert.equal(projectLiveCards([current],new Set(),new Set(['new'])).length,0);
  assert.equal(liveStatusText({...current,status:'completed',stats:{commentLikeSkipped:1}}),'未执行');
  const accounts=[{id:'a',name:'同名账号',nickname:'甲'}, {id:'b',name:'同名账号',nickname:'乙'}];
  const runs=[
    {kind:'entity',taskId:'task-1',runId:'run-1',accountId:'a',stats:{leads:2},logs:[{message:'甲的日志'}]},
    {kind:'entity',taskId:'task-1',runId:'run-2',accountId:'b',stats:{leads:3},logs:[{message:'乙的日志'}]},
    {kind:'leadgen',taskId:'task-2',runId:'run-3',accountId:'a',stats:{videos:4},logs:[{message:'甲的另一次运行'}]},
  ];
  const projected=projectExecutionCards(runs,accounts,['entity_a','entity_b','entity_unused'],[],[
    {viewKey:'entity_a',accountId:'a',runId:'task-1'},
    {viewKey:'entity_b',accountId:'b',runId:'task-1'},
  ]);
  assert.equal(projected.length,3);
  assert.equal(new Set(projected.map(card=>card.id)).size,3);
  assert.deepEqual(projected.map(card=>card.logs[0].message),['甲的日志','乙的日志','甲的另一次运行']);
  assert.deepEqual(projected.map(card=>card.displayStats.entityStats.collected),[2,3,0]);
  assert.equal(projected[0].viewKey,'entity_a');
  assert.equal(projected[1].viewKey,'entity_b');
  assert.equal(projected[2].viewKey,'douyin_a');
  assert.equal(projected.find(card=>card.viewKey==='entity_unused'),undefined);
  const logCards=[{id:'old-run',isSessionFinished:true},{id:'active-run',isSessionFinished:false}];
  assert.equal(preferredDashboardLogId(logCards,'old-run'),'active-run');
  assert.equal(preferredDashboardLogId(logCards,null),'active-run');
  assert.equal(preferredDashboardLogId(logCards,'active-run'),'active-run');
  assert.equal(preferredDashboardLogId([{id:'finished',isSessionFinished:true}],'finished'),null);
});

test('multi-account comment-like run projects one live card per account',async()=>{
  const code=fs.readFileSync(path.resolve(__dirname,'../../ui/assets/LiveDashboardModel.js'),'utf8');
  const {projectLiveCards}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
  const base={mode:'live',taskKind:'comment_like',taskId:'t',runId:'run-1',startedAt:200,status:'running',isSessionFinished:false};
  const items=['a','b','c'].map((accountId,index)=>({...base,accountId,nickname:'账号'+accountId,
    viewKey:'entity_'+accountId,stats:{commentLikePlanned:4,commentLikeProcessed:3-index}}));
  const cards=projectLiveCards(items);
  assert.equal(cards.length,3);
  assert.deepEqual(cards.map(card=>card.accountId),['a','b','c']);
  assert.equal(new Set(cards.map(card=>card.id)).size,3);
  assert.equal(new Set(cards.map(card=>card.viewKey)).size,3);
  assert.deepEqual(cards.map(card=>card.displayStats.commentLikeStats.processed),[3,2,1]);
  assert.equal(projectLiveCards(items,new Set(),new Set(['run-1:a'])).length,2);
  assert.equal(projectLiveCards(items,new Set(),new Set(['run-1'])).length,0);
});

const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {setAutomationLayout,applyViewBounds}=require('../live-preview');
const layoutModule=()=>import('data:text/javascript;base64,'+Buffer.from(fs.readFileSync(path.resolve(__dirname,'../../ui/assets/LiveDashboardLayout.js'),'utf8')).toString('base64'));

test('single-account layout fills space and sidebar resizing restores the same page dimensions',async()=>{
  const {dashboardGrid,dashboardPageZoom,defaultDashboardPreviewScope}=await layoutModule();
  assert.equal(defaultDashboardPreviewScope(null),'all');
  assert.equal(defaultDashboardPreviewScope('current'),'all');
  assert.equal(defaultDashboardPreviewScope('all'),'all');
  assert.equal(defaultDashboardPreviewScope('invalid'),'all');
  const full={width:1188,height:489},narrow={width:830,height:489};
  assert.deepEqual(dashboardGrid(full,1),[{x:6,y:6,width:1176,height:477}]);
  assert.deepEqual(dashboardGrid(narrow,1),[{x:6,y:6,width:818,height:477}]);
  assert.equal(dashboardPageZoom(dashboardGrid(full,1)[0]),477/800);
  assert.deepEqual(dashboardGrid(full,1),[{x:6,y:6,width:1176,height:477}]);
});

test('multi-account grids fit without overlaps at each column boundary and with sidebar open',async()=>{
  const {dashboardGrid}=await layoutModule();
  for(const width of [1188,830])for(const count of [2,4,5,9,10,16,30]){
    const cells=dashboardGrid({x:264,y:374,width,height:489},count);
    assert.equal(cells.length,count);
    assert.equal(new Set(cells.map(c=>c.x)).size,count<=4?2:count<=9?3:4);
    for(const [i,cell] of cells.entries()){
      assert.ok(cell.x>=264&&cell.y>=374&&cell.x+cell.width<=264+width&&cell.y+cell.height<=863);
      for(const other of cells.slice(i+1))assert.ok(cell.x+cell.width<=other.x||other.x+other.width<=cell.x||
        cell.y+cell.height<=other.y||other.y+other.height<=cell.y);
    }
  }
});

test('task entry points preserve the dashboard preview scope',()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../../ui/assets/Dashboard-QPICGlrw.js'),'utf8');
  const focusedTask=source.split('function focusDashboardTask()')[1].split('oe(() => [liveDashboard.focus')[0];
  const openedCard=source.split('function Bn(e)')[1].split('function Vn(e)')[0];
  assert.match(focusedTask,/pt\(\)/);
  assert.match(openedCard,/pt\(\)/);
  assert.equal(/pt\(["']current["']\)/.test(focusedTask+openedCard),false);
});

test('stop all batch tasks sends the displayed run IDs',()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../../ui/assets/Dashboard-QPICGlrw.js'),'utf8');
  assert.match(source,/await ye\("stop-batch-action",\s*\{\s*runIds:\s*m\.batchRuntimeRuns\.map\(\(run\)\s*=>\s*run\.runId\)/);
  assert.match(source,/await xn\(\);\s*\}\s*,\s*\}\);/);
});

test('leadgen log display and copy share Chinese wording for live and saved messages', async () => {
  const assets = path.resolve(__dirname, '../../ui/assets');
  const read = file => fs.readFileSync(path.join(assets, file), 'utf8');
  const code = Buffer.from(read('LeadgenLogText.js')).toString('base64');
  const { localizeLeadgenLog, localizeLeadgenLogRow } = await import('data:text/javascript;base64,' + code);
  const samples = [
    ['post-comment：skipped · existing_draft_or_editor_missing', '发表主评：已跳过 · 评论区已有草稿，或未找到评论输入框'],
    ['post-comment：skipped · comment_editor_missing_or_ambiguous', '发表主评：已跳过 · 未能唯一定位当前画面的评论输入框，未输入或发送'],
    ['post-comment：sent_fail · comment_receipt_failed', '发表主评：失败 · 平台拒绝了本次评论，该条不再重试，冷却 5 分钟后自动恢复写入'],
    ['like-comment：skipped · target_not_found_in_recommend_feed', '评论点赞：已跳过 · 在推荐流中未找到目标视频'],
    ['post-comment：sent_ok · receipt_verified', '发表主评：成功 · 已核验平台回执'],
    ['like-comment：skipped · future_code', '评论点赞：已跳过 · 系统未提供可显示的详细原因'],
    ['正在执行视频互动：like-video', '正在执行视频互动：视频点赞'],
    ['下一次互动间隔 29 秒', '下一次互动间隔 29 秒'],
    ['关键词「WorkBuddy、post-comment」', '关键词「WorkBuddy、post-comment」'],
  ];
  for (const [message, expected] of samples) {
    const raw = { msg: message, time: '21:43:47', level: 'normal' };
    assert.deepEqual(localizeLeadgenLogRow(raw), { ...raw, msg: expected });
    assert.equal(raw.msg, message);
    assert.equal(localizeLeadgenLog(expected), expected);
  }

  const dashboard = read('Dashboard-QPICGlrw.js');
  const drawer = read('LeadgenTasks-CjivisWF.js');
  assert.match(dashboard, /function Lt\(e\)[\s\S]*?logRows\(card, e\)\.map\(localizeLeadgenLogRow\)/);
  assert.match(dashboard, /function Wt\(e\)[\s\S]*?logRows\(e\).*\.map\(localizeLeadgenLogRow\)/);
  assert.match(drawer, /getTaskLogs\(ee\.value\.id\)\.map\(localizeLeadgenLogRow\)/);
  assert.match(drawer, /Cn\(Re\.value,/);
});

test('dashboard selects an active task log instead of keeping a finished run selected', () => {
  const dashboard = fs.readFileSync(path.resolve(__dirname, '../../ui/assets/Dashboard-QPICGlrw.js'), 'utf8');
  assert.match(dashboard, /preferredDashboardLogId\(b\.value, O\.value\)/);
  assert.match(dashboard, /if \(e && preferred !== O\.value\)/);
});

test('every task key uses a full native page and separate bounds and zoom per account',()=>{
  const entries=[];
  for(const [index,key] of ['douyin_a','entity_b','monitor_c','publish_d'].entries()){
    let mode='video',native,zoom;
    const entry={attached:true,surface:{setPresentation:value=>{mode=value;},setPageZoom:value=>{zoom=value;}},
      view:{setBounds:value=>{native=value;},webContents:{getURL:()=> 'https://fixture.invalid/video'}}};
    const bounds={x:264+index*200,y:374,width:194,height:230};
    assert.equal(setAutomationLayout(entry,{viewKey:key,bounds}),true);applyViewBounds(entry,1.25);
    assert.equal(mode,'page');assert.equal(zoom,.25);assert.equal(native.x,Math.round(bounds.x*1.25));
    entries.push(entry);
  }
  const saved={...entries[1].bounds};setAutomationLayout(entries[0],{bounds:{x:0,y:0,width:1176,height:477}});
  assert.deepEqual(entries[1].bounds,saved);
  assert.equal(setAutomationLayout(entries[0],{bounds:{x:NaN,y:0,width:20,height:30}}),false);
  assert.equal(setAutomationLayout(entries[0],{bounds:{x:0,y:0,width:1,height:1}}),false);
});

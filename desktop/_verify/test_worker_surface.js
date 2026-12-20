const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createWorkerSurface,initializeLoginPage,observeEmbeddedPage}=require('../worker-surface');
const {blockNonWebNavigation}=require('../external-url');

class Host extends EventEmitter {
  constructor(options={}){super();this.options=options;this.children=[];this.size=[1280,900];this.dead=false;this.visible=!!options.show;this.opacity=1;this.contentView=new NativeView();}
  isDestroyed(){return this.dead;}isVisible(){return this.visible;}isMinimized(){return false;}
  setContentSize(w,h){this.size=[w,h];this.emit('resize');}getContentSize(){return this.size;}
  setMenuBarVisibility(){}setAlwaysOnTop(){}moveTop(){}restore(){}setBounds(b){this.homeBounds={...b};}getBounds(){return this.homeBounds||{x:0,y:0,width:1280,height:900};}
  setSkipTaskbar(){}setOpacity(value){this.opacity=value;}getOpacity(){return this.opacity;}hide(){this.visible=false;}show(){this.visible=true;}focus(){}destroy(){this.dead=true;}
}
class NativeView {
  constructor(){this.children=[];this.bounds={x:0,y:0,width:0,height:0};}
  addChildView(view){this.children=this.children.filter(v=>v!==view);this.children.push(view);}
  removeChildView(view){this.children=this.children.filter(v=>v!==view);}
  setBackgroundColor(){}
  setBounds(bounds){this.bounds={...bounds};}getBounds(){return {...this.bounds};}
}
class Page extends NativeView {
  constructor(options){super();this.webContents={options,dead:false,url:'https://fixture.invalid/video',zoom:1,on:()=>{},
    getZoomFactor(){return this.zoom;},setZoomFactor(z){this.zoom=z;},
    isDestroyed(){return this.dead;},close(){this.dead=true;},loadURL(url){this.url=url;return Promise.resolve();},
    getURL(){return this.url;},isLoadingMainFrame:()=>false,executeJavaScript:async()=>true,focus(){}};}
  setBounds(bounds){this.bounds={...bounds};}getBounds(){return {...this.bounds};}
}
const make=()=>createWorkerSurface({BrowserWindow:Host,WebContentsView:Page,View:NativeView,webPreferences:{partition:'persist:a'}});
test('initializing the dashboard never replaces an idle or busy execution page with homepage',async()=>{
  for(const busy of [false,true]){
    const surface=make();
    assert.equal(await initializeLoginPage(surface,{busy}),false);
    assert.equal(surface.webContents.url,'https://fixture.invalid/video');surface.destroy();
  }
});
test('login opens a blank page once, and explicit navigation cannot interrupt a running command',async()=>{
  const surface=make();surface.webContents.url='about:blank';
  assert.equal(await initializeLoginPage(surface,{busy:false}),true);
  assert.equal(surface.webContents.url,'https://www.douyin.com/');
  assert.equal(await initializeLoginPage(surface,{busy:false}),false);
  assert.equal(await initializeLoginPage(surface,{busy:false},'https://www.douyin.com/',true),true);
  assert.equal(await initializeLoginPage(surface,{busy:true},'https://fixture.invalid/login'),false);
  assert.equal(surface.webContents.url,'https://www.douyin.com/');surface.destroy();
});
test('self-healed dashboard views initialize blank pages only while the account is idle',async()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../main.js'),'utf8');
  const start=source.indexOf('function initializeAutoView(');
  const end=source.indexOf('\n/* ---------------------------- 原生执行页',start);
  assert.ok(start>=0&&end>start,'auto view initialization must remain testable');
  for(const busy of [false,true]){
    const surface=make();surface.webContents.url='about:blank';
    const entry={surface,accountId:'account-a',view:{webContents:{getURL:()=>surface.webContents.getURL(),isDestroyed:()=>false}}};
    const diagnostics=[];
    const context={autoViews:new Map(),viewKeyAccount:key=>String(key).replace(/^[a-z]+_/,''),
      createAutoView:()=>entry,initializeLoginPage,setTimeout,clearTimeout,
      require:()=>({liveState:accountId=>({accountId,busy})}),
      diagLive:(...parts)=>diagnostics.push(parts)};
    vm.runInNewContext(source.slice(start,end),context);
    assert.equal(context.ensureAutoViewFor('entity_account-a'),entry);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(surface.webContents.url,busy?'about:blank':'https://www.douyin.com/');
    if(!busy)assert.ok(diagnostics.some(parts=>parts[0]==='自愈初始化完成'));
    surface.destroy();
  }
});
test('concurrent auto-view initialization is shared and load failures get a visible fallback page',async()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../main.js'),'utf8');
  const start=source.indexOf('function initializeAutoView(');
  const end=source.indexOf('\n/** 自愈：',start);
  assert.ok(start>=0&&end>start,'auto view initializer must remain testable');
  let finishLoad,calls=0;
  const diagnostics=[];
  let url='about:blank';
  const entry={accountId:'account-a',surface:{},view:{webContents:{
    getURL:()=>url,
    loadURL:async target=>{url=target;},
  }}};
  const context={initializeLoginPage:()=>{calls++;return new Promise(resolve=>{finishLoad=resolve;});},
    require:()=>({liveState:()=>({busy:false})}),diagLive:(...parts)=>diagnostics.push(parts),setTimeout,clearTimeout};
  vm.runInNewContext(source.slice(start,end),context);
  const first=context.initializeAutoView(entry);
  const second=context.initializeAutoView(entry);
  assert.equal(first,second);
  assert.equal(calls,1);
  url='https://www.douyin.com/';finishLoad(true);
  assert.equal((await first).success,true);

  const failedEntry={accountId:'account-b',surface:{},view:{webContents:{
    getURL:()=>url,
    loadURL:async target=>{url=target;},
  }}};
  context.initializeLoginPage=async()=>{throw new Error('network down');};
  const failed=await context.initializeAutoView(failedEntry);
  assert.equal(failed.success,false);
  assert.match(url,/^data:text\/html/);
  assert.ok(diagnostics.some(parts=>parts[0]==='登录页初始化失败'));
});
test('only the exact main-process fallback data URL bypasses remote navigation blocking',()=>{
  const approved='data:text/html,internal-fallback',sender={__allowedInternalDataUrl:approved};
  let prevented=false;
  blockNonWebNavigation({url:approved,sender,preventDefault:()=>{prevented=true;}},approved);
  assert.equal(prevented,false);
  assert.equal(sender.__allowedInternalDataUrl,undefined);
  prevented=false;
  blockNonWebNavigation({url:'data:text/html,untrusted',sender,preventDefault:()=>{prevented=true;}},'data:text/html,untrusted');
  assert.equal(prevented,true);
});
test('dashboard, background and login share one account page without a navigation',()=>{
  const surface=make(),page=surface.webContents,host=new Host({show:true});
  assert.equal(page.options.webPreferences.partition,'persist:a');
  for(let i=0;i<4;i++){
    surface.attachTo(host);assert.equal(surface.webContents,page);assert.equal(host.contentView.children.length,1);
    surface.view.setBounds({x:260,y:370,width:820,height:477});surface.park();
    assert.equal(host.contentView.children.length,0);assert.deepEqual(surface.getContentBounds(),{x:0,y:0,width:820,height:477});
    assert.equal(page.url,'https://fixture.invalid/video');assert.equal(page.dead,false);
  }
  surface.destroy();assert.equal(page.dead,true);
});
test('manual verification moves the existing page into a visible full-size window',()=>{
  const surface=make(),host=new Host({show:true});
  surface.attachTo(host);
  surface.view.setBounds({x:260,y:370,width:420,height:240});
  assert.equal(surface.isAttachedTo(host),true);
  assert.equal(surface.showForVerification(),true);
  assert.equal(surface.isAttachedTo(host),false);
  assert.equal(host.contentView.children.length,0);
  assert.deepEqual(surface.getContentBounds(),{x:0,y:0,width:1280,height:900});
  assert.equal(surface.isShown(),true);
  assert.equal(surface.webContents.url,'https://fixture.invalid/video');
  surface.destroy();
});
test('different accounts keep separate page instances and detach independently',()=>{
  const a=make(),b=make(),host=new Host({show:true});a.attachTo(host);b.attachTo(host);
  assert.notEqual(a.webContents,b.webContents);a.park();assert.equal(b.isAttachedTo(host),true);
  a.destroy();assert.equal(b.isDestroyed(),false);b.destroy();
});

test('a late player probe cannot resize the parked execution viewport',async()=>{
  const surface=make(),host=new Host({show:true});surface.attachTo(host);
  surface.view.setBounds({x:260,y:300,width:820,height:477});
  let resolveProbe;
  surface.webContents.executeJavaScript=()=>new Promise(resolve=>{resolveProbe=resolve;});
  surface.setPresentation('video');
  const before=surface.getContentBounds(),zoom=surface.webContents.getZoomFactor();
  surface.park();
  resolveProbe({viewport:{width:1280,height:900},rect:{x:240,y:140,width:640,height:360},reason:'current_video'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(surface.getContentBounds(),before);
  assert.equal(surface.webContents.getZoomFactor(),zoom);
  surface.destroy();
});
test('closing a temporary platform window hides it without destroying the page',()=>{
  const hosts=[];
  class SavedHost extends Host{constructor(options){super(options);hosts.push(this);}}
  const surface=createWorkerSurface({BrowserWindow:SavedHost,WebContentsView:Page,View:NativeView,webPreferences:{}}),parking=hosts[0];let prevented=false;
  surface.show();parking.emit('close',{preventDefault:()=>{prevented=true;}});
  assert.equal(prevented,true);assert.equal(parking.visible,false);assert.equal(surface.isDestroyed(),false);
  surface.destroy();assert.equal(parking.dead,true);
});
test('destroy also releases a host after the page has already closed',()=>{
  const hosts=[];
  class SavedHost extends Host{constructor(options){super(options);hosts.push(this);}}
  const surface=createWorkerSurface({BrowserWindow:SavedHost,WebContentsView:Page,View:NativeView,webPreferences:{}}),parking=hosts[0];surface.webContents.close();surface.destroy();
  assert.equal(parking.dead,true);surface.destroy();
});
test('verification pop is flagged and forceHideParking fully hides it regardless of host',()=>{
  const hosts=[];
  class SavedHost extends Host{constructor(options){super(options);hosts.push(this);}}
  const surface=createWorkerSurface({BrowserWindow:SavedHost,WebContentsView:Page,View:NativeView,webPreferences:{}}),parking=hosts[0];
  assert.equal(surface.isPoppedForVerify(),false);
  assert.equal(surface.showForVerification(),true);
  assert.equal(surface.isPoppedForVerify(),true);
  assert.equal(parking.visible,true);assert.equal(parking.opacity,1);
  // 模拟大屏把宿主抢回主窗：owner 已不是 parking，旧的 hideQuiet 不会 hide。
  const dashboard=new Host({show:true});surface.attachTo(dashboard);
  surface.forceHideParking();
  assert.equal(surface.isPoppedForVerify(),false);
  assert.equal(parking.visible,false);
  assert.equal(parking.opacity,1);
  surface.destroy();
});
test('native readiness rejects hidden, stale, detached, loading and changed pages',async()=>{
  for(const mode of ['ready','hidden','stale','detached','loading','navigated','unpainted']){
    const surface=make(),host=new Host({show:true});surface.attachTo(host);
    const entry={surface,view:surface.view,attached:true};
    const state={runId:'r'},latest={runId:'r'};
    surface.webContents.executeJavaScript=async()=>{
      if(mode==='stale')latest.runId='next';
      if(mode==='detached')surface.park();
      if(mode==='navigated')surface.webContents.url='https://fixture.invalid/other';
      return mode!=='unpainted';
    };
    if(mode==='loading')surface.webContents.isLoadingMainFrame=()=>true;
    if(mode==='hidden')host.visible=false;
    assert.equal(await observeEmbeddedPage(entry,state,host,()=>latest),mode==='ready',mode);
    assert.equal(entry.__displayedRunId,mode==='ready'?'r':undefined,mode);
    surface.destroy();
  }
});

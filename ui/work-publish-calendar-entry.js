/**
 * work-publish-calendar-entry.js —— 「作品发布」排期日历视图（注入式，不改编译 bundle）
 *
 * 目标：保留原生页头（作品发布 + 批量删除 / 刷新 / 新建任务），把下方任务表格换成
 * 账号 × 日期的月历排期；需要管理操作时切右上「列表」回到原生表格（勾选、详情、编辑、
 * 启停、删除完全沿用原逻辑）。新建 / 编辑弹窗仍走原生 .publish-edit-page。
 *
 * 注入方式：
 *  - 在 .work-publish-view 内、.tasks-toolbar 之后插入 #wpcal-root；
 *  - body.wpcal-cal 时隐藏原生 .table-container、显示日历；
 *  - 点击「列表」→ 移除 body.wpcal-cal，露出原生表格；切回「日历」再加回来；
 *  - 点「新建任务」→ 程序化点击原生工具栏里的「新建任务」按钮，Vue 会渲染
 *    .publish-edit-page（此时 .tasks-toolbar 消失），本脚本自动隐藏日历；
 *    保存 / 返回后工具栏回来，再自动恢复日历并刷新数据。
 *
 * 数据：window.ipcRenderer.invoke("get-work-publish-tasks") 与 "get-account-pool"
 * （与原生页面同一通道，经 live-bridge 转发到本机 8899 后端），不新增接口、不改存储。
 */
(function () {
  "use strict";
  if (window.__WP_CAL_ENTRY__) return;
  var params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1") return;

  var ROOT_ID = "wpcal-root";
  var P = "wpcal-";

  /* ============================== 样式 ============================== */
  var style = document.createElement("style");
  style.id = "wpcal-style";
  style.textContent = [
    /* 布局接管：body.wpcal-cal 表示日历视图激活 */
    "#" + ROOT_ID + "{flex:1 1 auto;min-height:0;display:none;flex-direction:column;overflow:auto;scrollbar-width:thin}",
    "body.wpcal-cal #" + ROOT_ID + "{display:flex}",
    "body.wpcal-cal .work-publish-view > .table-container{display:none!important}",
    /* 列表视图下的「日历 / 列表」切换条：日历根节点被隐藏后，仍要能切回日历 */
    "#" + ROOT_ID + "," + "#wpcal-listbar{scrollbar-width:thin}",
    "#wpcal-listbar{display:none;flex:none;align-items:center;justify-content:flex-end;gap:10px;padding:0 2px 10px}",
    "body.wpcal-list #wpcal-listbar{display:flex}",
    ".wpcal-listbar-tip{font-size:11.5px;color:var(--wpc-muted);white-space:nowrap}",
    "#wpcal-listbar .wpcal-view-toggle{padding:3px;border-radius:10px}",
    "#wpcal-listbar .wpcal-view-toggle button{padding:6px 14px;font-size:12.5px;border-radius:7px}",
    "#" + ROOT_ID + " ::-webkit-scrollbar{width:8px;height:8px}",
    "#" + ROOT_ID + " ::-webkit-scrollbar-thumb{background:rgba(120,180,255,.18);border-radius:8px}",
    "#" + ROOT_ID + " *{box-sizing:border-box}",

    /* 令牌（取自设计稿，页面本身就是深海军蓝主题） */
    "#wpcal-root,#wpcal-listbar,.wpcal-dmask,.wpcal-drawer,.wpcal-mask,.wpcal-toast{",
    "--wpc-primary:#2e7dff;--wpc-primary-soft:rgba(46,125,255,.16);",
    "--wpc-text:#ffffff;--wpc-text2:#d6e7fa;--wpc-dim:#9fc0e8;--wpc-muted:#7798bf;",
    "--wpc-line1:rgba(120,180,255,.10);--wpc-line2:rgba(120,180,255,.16);--wpc-line3:rgba(120,180,255,.24);",
    "--wpc-ov04:rgba(120,180,255,.05);--wpc-ov07:rgba(120,180,255,.07);--wpc-ov12:rgba(120,180,255,.12);--wpc-ov16:rgba(120,180,255,.16);",
    "}",
    "#wpcal-root,#wpcal-listbar,.wpcal-drawer,.wpcal-mask,.wpcal-toast{font-family:inherit;color:var(--wpc-text2);font-size:13px}",

    /* 卡片 */
    ".wpcal-card{display:flex;flex-direction:column;flex:1;min-height:600px;overflow:hidden;",
    "background:rgba(10,37,66,.62);border:1px solid var(--wpc-line2);border-radius:14px;",
    "box-shadow:0 12px 34px rgba(0,0,0,.25)}",

    /* 工具栏 */
    ".wpcal-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 14px;border-bottom:1px solid var(--wpc-line1)}",
    ".wpcal-tl,.wpcal-tr{display:flex;align-items:center;gap:7px;flex-wrap:wrap}",
    ".wpcal-icon-btn{width:28px;height:28px;border-radius:8px;border:1px solid var(--wpcal-line2,var(--wpc-line2));background:var(--wpc-ov04);color:var(--wpc-dim);font-size:16px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}",
    ".wpcal-icon-btn:hover{background:var(--wpc-ov12);color:#fff}",
    ".wpcal-month-title{font-size:16.5px;font-weight:700;color:#fff;margin:0 4px;letter-spacing:.01em;min-width:104px}",
    ".wpcal-mini-btn{height:28px;padding:0 11px;border-radius:8px;border:1px solid var(--wpc-line2);background:var(--wpc-ov04);color:var(--wpc-text2);font-size:12px;cursor:pointer}",
    ".wpcal-mini-btn:hover{background:var(--wpc-ov12)}",
    ".wpcal-month-sum{font-size:11.5px;color:var(--wpc-muted);margin-left:6px;white-space:nowrap}",
    ".wpcal-month-sum b{color:var(--wpc-text2);font-weight:600}",
    ".wpcal-unsched{height:28px;display:inline-flex;align-items:center;gap:6px;padding:0 10px;border-radius:8px;border:1px solid rgba(255,181,71,.30);background:rgba(255,181,71,.08);color:#ffcf8a;font-size:11.5px;cursor:pointer}",
    ".wpcal-unsched i{width:6px;height:6px;border-radius:50%;background:#ffb547;flex:none}",
    ".wpcal-unsched b{font-weight:700;color:#ffe2b8}",
    ".wpcal-unsched:hover{background:rgba(255,181,71,.14)}",
    ".wpcal-legend{display:flex;align-items:center;gap:3px;padding:2px 4px;border-left:1px solid var(--wpc-line1);margin:0 2px 0 6px}",
    ".wpcal-lg{display:inline-flex;align-items:center;gap:5px;border:1px solid transparent;background:transparent;color:var(--wpc-dim);font-size:11px;padding:3px 7px;border-radius:999px;white-space:nowrap;cursor:pointer;transition:.15s}",
    ".wpcal-lg i{width:7px;height:7px;border-radius:50%;flex:none}",
    ".wpcal-lg:hover{background:var(--wpc-ov07)}",
    ".wpcal-lg.on{background:var(--wpc-ov07);border-color:var(--wpc-line2);color:var(--wpc-text2)}",
    ".wpcal-lg:not(.on){opacity:.42}",
    ".wpcal-lg:not(.on) i{filter:grayscale(1)}",
    ".wpcal-dropdown{position:relative}",
    ".wpcal-select-btn{height:28px;display:inline-flex;align-items:center;gap:6px;padding:0 10px;border-radius:8px;border:1px solid var(--wpc-line2);background:var(--wpc-ov04);color:var(--wpc-text2);font-size:12px;cursor:pointer}",
    ".wpcal-select-btn:hover{background:var(--wpc-ov12)}",
    ".wpcal-caret{font-size:10px;color:var(--wpc-muted);margin-left:2px}",
    ".wpcal-acct-dots{display:inline-flex}",
    ".wpcal-acct-dots i{width:9px;height:9px;border-radius:50%;display:inline-block;margin-left:-2px;border:1px solid #0a2542}",
    ".wpcal-acct-dots i:first-child{margin-left:0}",
    ".wpcal-drop-panel{position:absolute;right:0;top:34px;width:252px;max-height:340px;overflow:auto;z-index:40;padding:6px;background:#0c2a4c;border:1px solid var(--wpc-line3);border-radius:11px;box-shadow:0 18px 40px rgba(0,0,0,.5)}",
    ".wpcal-drop-item{display:flex;align-items:center;gap:8px;width:100%;padding:7px 8px;border-radius:8px;border:0;background:transparent;color:var(--wpc-text2);font-size:12.5px;text-align:left;cursor:pointer}",
    ".wpcal-drop-item:hover{background:var(--wpc-ov07)}",
    ".wpcal-drop-item .ck{width:14px;height:14px;border-radius:4px;border:1px solid var(--wpc-line3);flex:none;display:inline-flex;align-items:center;justify-content:center;font-size:10px;color:#04101f;background:transparent}",
    ".wpcal-drop-item.on .ck{background:var(--wpc-primary);border-color:var(--wpc-primary)}",
    ".wpcal-drop-item .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".wpcal-drop-item .ct{font-size:11px;color:var(--wpc-muted);flex:none}",
    ".wpcal-drop-sep{height:1px;background:var(--wpc-line1);margin:5px 4px}",
    ".wpcal-view-toggle{display:inline-flex;padding:2px;border-radius:9px;border:1px solid var(--wpc-line2);background:var(--wpc-ov04)}",
    ".wpcal-view-toggle button{border:0;background:transparent;color:var(--wpc-muted);font-size:11.5px;padding:4px 10px;border-radius:7px;cursor:pointer}",
    ".wpcal-view-toggle button.on{background:var(--wpc-primary-soft);color:#8ec0ff;font-weight:600}",

    /* 星期栏 */
    ".wpcal-weekdays{display:grid;grid-template-columns:repeat(7,1fr);border-bottom:1px solid var(--wpc-line1);flex:none}",
    ".wpcal-weekdays div{padding:9px 0 8px;text-align:center;font-size:12px;color:var(--wpc-dim);letter-spacing:.02em;border-right:1px solid var(--wpc-line1)}",
    ".wpcal-weekdays div:last-child{border-right:0}",
    ".wpcal-weekdays div.wk{color:var(--wpc-muted)}",

    /* 月历网格 */
    ".wpcal-grid-wrap{position:relative;flex:1;min-height:0;display:flex;flex-direction:column}",
    ".wpcal-grid{display:grid;grid-template-columns:repeat(7,1fr);grid-template-rows:repeat(6,minmax(92px,1fr));flex:1;min-height:0}",
    ".wpcal-cell{min-height:0;border-right:1px solid var(--wpc-line1);border-bottom:1px solid var(--wpc-line1);padding:5px 6px 4px;position:relative;cursor:pointer;transition:background .12s;min-width:0;overflow:hidden}",
    ".wpcal-cell:nth-child(7n){border-right:0}",
    ".wpcal-cell:nth-last-child(-n+7){border-bottom:0}",
    ".wpcal-cell:hover{background:rgba(120,180,255,.035)}",
    ".wpcal-cell.other{background:rgba(4,16,31,.18)}",
    ".wpcal-cell.other .wpcal-dnum{color:rgba(159,192,232,.34)}",
    ".wpcal-cell.other .wpcal-chip{opacity:.62}",
    ".wpcal-cell.today{background:linear-gradient(180deg,rgba(46,125,255,.16),rgba(46,125,255,.06));box-shadow:inset 0 0 0 1px rgba(46,125,255,.48)}",
    ".wpcal-cell.selected{box-shadow:inset 0 0 0 1px rgba(63,216,255,.55)}",
    ".wpcal-cell-head{display:flex;align-items:center;gap:6px;height:22px;margin-bottom:2px}",
    ".wpcal-dnum{font-size:13.5px;font-weight:600;color:var(--wpc-text2);width:22px;height:22px;line-height:22px;text-align:center;border-radius:50%;flex:none;font-variant-numeric:tabular-nums}",
    ".wpcal-cell.today .wpcal-dnum{background:var(--wpc-primary);color:#fff;font-weight:700;box-shadow:0 0 0 3px rgba(46,125,255,.22),0 0 14px rgba(46,125,255,.55)}",
    ".wpcal-today-tag{font-size:10px;color:#8ec0ff;padding:1px 6px;border-radius:999px;background:rgba(46,125,255,.18)}",
    ".wpcal-cell-cnt{margin-left:auto;font-size:10.5px;color:var(--wpc-muted);font-variant-numeric:tabular-nums}",
    ".wpcal-chips{display:flex;flex-direction:column;gap:3px}",

    /* 排期条 */
    ".wpcal-chip{display:flex;align-items:center;gap:5px;height:21px;padding:0 5px;border-radius:6px;background:var(--wpc-ov07);border:1px solid transparent;min-width:0;transition:background .12s,border-color .12s}",
    ".wpcal-chip:hover{background:var(--wpc-ov16);border-color:var(--wpc-line2)}",
    ".wpcal-chip .av{width:14px;height:14px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;font-size:8.5px;font-weight:800;color:#04101f}",
    ".wpcal-chip .nm{flex:1;min-width:0;font-size:11px;color:var(--wpc-text2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".wpcal-chip .tm{font-size:10px;color:#8fb0d8;font-variant-numeric:tabular-nums;flex:none}",
    ".wpcal-chip .sd{width:6px;height:6px;border-radius:50%;flex:none}",
    ".wpcal-chip.st-fail{background:rgba(255,107,107,.10);border-color:rgba(255,107,107,.26)}",
    ".wpcal-chip.st-fail .nm{color:#ffc2c2}",
    ".wpcal-chip.st-pub .nm{color:#bfe9d4}",
    ".wpcal-chip.st-pubing{background:rgba(46,125,255,.16);border-color:rgba(46,125,255,.35)}",
    ".wpcal-dot-pulse{animation:wpcal-pulse 1.3s ease-in-out infinite}",
    "@keyframes wpcal-pulse{0%,100%{box-shadow:0 0 0 0 rgba(46,125,255,.55)}50%{box-shadow:0 0 0 4px rgba(46,125,255,0)}}",
    ".wpcal-more-btn{border:0;background:transparent;padding:1px 5px;line-height:1.2;margin-top:0;border-radius:5px;align-self:flex-start;color:#7db3ff;font-size:10.5px;text-align:left;cursor:pointer}",
    ".wpcal-more-btn:hover{background:var(--wpc-ov07);color:#a5cbff}",

    /* 空月提示 */
    ".wpcal-empty-month{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:rgba(4,16,31,.78);z-index:5}",
    ".wpcal-empty-month .em-ico{font-size:26px;opacity:.6;color:var(--wpc-dim)}",
    ".wpcal-empty-month b{color:var(--wpc-text2);font-size:14px;font-weight:600}",
    ".wpcal-empty-month span{color:var(--wpc-muted);font-size:12px}",
    ".wpcal-empty-month .em-btns{display:flex;gap:8px;margin-top:4px}",
    ".wpcal-empty-month .wpcal-em-new{height:28px;font-size:12px}",

    /* 通用按钮 */
    ".wpcal-btn{height:32px;padding:0 13px;border-radius:8px;border:1px solid var(--wpc-line3);background:rgba(10,37,66,.55);color:var(--wpc-text2);font-size:12.5px;display:inline-flex;align-items:center;justify-content:center;gap:5px;cursor:pointer;transition:.15s}",
    ".wpcal-btn:hover{background:var(--wpc-ov12)}",
    ".wpcal-btn.primary{background:linear-gradient(180deg,#3d8bff,#2e7dff);border-color:rgba(120,180,255,.5);color:#fff;font-weight:600;box-shadow:0 4px 14px rgba(46,125,255,.35)}",
    ".wpcal-btn.primary:hover{filter:brightness(1.08)}",
    ".wpcal-btn.danger{background:rgba(255,107,107,.16);border-color:rgba(255,107,107,.45);color:#ffb3b3;font-weight:600}",
    ".wpcal-btn.danger:hover{background:rgba(255,107,107,.26)}",
    ".wpcal-btn[disabled]{opacity:.45;cursor:not-allowed}",

    /* 日详情抽屉 */
    ".wpcal-dmask{position:fixed;inset:0;background:rgba(2,10,22,.42);z-index:900;opacity:0;pointer-events:none;transition:opacity .18s}",
    ".wpcal-dmask.show{opacity:1;pointer-events:auto}",
    ".wpcal-drawer{position:fixed;top:0;right:0;bottom:0;width:396px;max-width:92vw;z-index:910;background:linear-gradient(180deg,#0c2a4d 0%,#08203c 100%);border-left:1px solid var(--wpc-line3);box-shadow:-20px 0 50px rgba(0,0,0,.5);transform:translateX(100%);transition:transform .2s ease;display:flex;flex-direction:column}",
    ".wpcal-drawer.show{transform:translateX(0)}",
    ".wpcal-dw-head{padding:16px 18px 12px;border-bottom:1px solid var(--wpc-line1);flex:none}",
    ".wpcal-dw-top{display:flex;align-items:center;gap:8px}",
    ".wpcal-dw-date{font-size:16.5px;font-weight:700;color:#fff}",
    ".wpcal-dw-wd{font-size:12px;color:var(--wpc-muted)}",
    ".wpcal-dw-today{font-size:10px;color:#8ec0ff;background:rgba(46,125,255,.18);padding:1px 7px;border-radius:999px}",
    ".wpcal-dw-close{margin-left:auto;width:26px;height:26px;border-radius:8px;border:1px solid var(--wpc-line2);background:var(--wpc-ov04);color:var(--wpc-dim);font-size:14px;line-height:1;cursor:pointer;padding:0}",
    ".wpcal-dw-close:hover{background:var(--wpc-ov12);color:#fff}",
    ".wpcal-dw-stats{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}",
    ".wpcal-dw-stat{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:7px;background:var(--wpc-ov04);border:1px solid var(--wpc-line1);font-size:11px;color:var(--wpc-dim)}",
    ".wpcal-dw-stat i{width:6px;height:6px;border-radius:50%}",
    ".wpcal-dw-stat b{color:#fff;font-weight:600}",
    ".wpcal-dw-body{flex:1;overflow-y:auto;padding:12px 14px 18px}",
    ".wpcal-dw-body::-webkit-scrollbar{width:6px}",
    ".wpcal-dw-body::-webkit-scrollbar-thumb{background:rgba(120,180,255,.18);border-radius:6px}",
    ".wpcal-dw-group{margin-bottom:14px}",
    ".wpcal-dw-ghead{display:flex;align-items:center;gap:7px;padding:2px 4px 7px;font-size:12px;color:var(--wpc-dim)}",
    ".wpcal-dw-ghead .av{width:20px;height:20px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:800;color:#04101f;flex:none}",
    ".wpcal-dw-ghead b{color:#fff;font-weight:600}",
    ".wpcal-dw-ghead .nick{font-size:11px;color:var(--wpc-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px}",
    ".wpcal-dw-ghead .cnt{margin-left:auto;font-size:11px;color:var(--wpc-muted);flex:none}",
    ".wpcal-dw-item{display:flex;gap:10px;padding:9px 10px;border-radius:10px;background:var(--wpc-ov04);border:1px solid var(--wpc-line1);margin-bottom:6px;cursor:pointer;transition:.12s}",
    ".wpcal-dw-item:hover{background:var(--wpc-ov07);border-color:var(--wpc-line2)}",
    ".wpcal-dw-time{flex:none;width:44px;text-align:center;font-size:12px;font-weight:600;color:#bfe0ff;font-variant-numeric:tabular-nums;padding-top:1px}",
    ".wpcal-dw-main{flex:1;min-width:0}",
    ".wpcal-dw-title{font-size:12.5px;color:#eaf3ff;line-height:1.45;margin-bottom:4px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-all}",
    ".wpcal-dw-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:10.5px;color:var(--wpc-muted)}",
    ".wpcal-dw-err{color:#ff9d9d;font-size:10.5px;margin-top:3px;word-break:break-all}",
    ".wpcal-dw-tip{margin-top:4px;padding:8px 10px;border-radius:9px;border:1px dashed var(--wpc-line2);font-size:11px;color:var(--wpc-muted);line-height:1.6}",
    ".wpcal-dw-foot{padding:10px 16px;border-top:1px solid var(--wpc-line1);display:flex;gap:8px;flex:none}",
    ".wpcal-dw-foot .wpcal-btn{flex:1}",
    ".wpcal-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;background:var(--wpc-ov07);border:1px solid var(--wpc-line2);white-space:nowrap}",
    ".wpcal-pill.p1{padding:1px 7px;font-size:10.5px}",
    ".wpcal-pill i{width:6px;height:6px;border-radius:50%;flex:none}",

    /* 批量删除弹窗 */
    ".wpcal-mask{position:fixed;inset:0;background:rgba(2,10,22,.55);z-index:940;display:flex;align-items:center;justify-content:center;padding:24px}",
    ".wpcal-mask[hidden]{display:none!important}",
    ".wpcal-modal{width:560px;max-width:94vw;max-height:82vh;display:flex;flex-direction:column;background:linear-gradient(180deg,#0c2a4d 0%,#08203c 100%);border:1px solid var(--wpc-line3);border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,.6);color:var(--wpc-text2)}",
    ".wpcal-modal-head{display:flex;align-items:center;padding:15px 18px 10px;font-size:15px;color:#fff}",
    ".wpcal-modal-head b{font-weight:700}",
    ".wpcal-modal-tip{padding:0 18px 10px;font-size:11.5px;color:var(--wpc-muted);line-height:1.6;flex:none}",
    ".wpcal-modal-body{flex:1;overflow:auto;padding:0 14px 8px}",
    ".wpcal-bd-item{display:flex;align-items:center;gap:9px;padding:9px 10px;border-radius:10px;border:1px solid var(--wpc-line1);background:var(--wpc-ov04);margin-bottom:6px;cursor:pointer}",
    ".wpcal-bd-item:hover{background:var(--wpc-ov07);border-color:var(--wpc-line2)}",
    ".wpcal-bd-item input{accent-color:#2e7dff;width:14px;height:14px;flex:none;margin:0}",
    ".wpcal-bd-item .nmm{flex:1;min-width:0;color:#eaf3ff;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".wpcal-bd-item .mt{font-size:11px;color:var(--wpc-muted);flex:none}",
    ".wpcal-bd-empty{padding:26px 0;text-align:center;color:var(--wpc-muted);font-size:12.5px}",
    ".wpcal-modal-foot{display:flex;align-items:center;gap:8px;padding:12px 16px;border-top:1px solid var(--wpc-line1);flex:none}",
    ".wpcal-modal-sel{margin-right:auto;font-size:12px;color:var(--wpc-dim)}",

    /* toast */
    ".wpcal-toast{position:fixed;left:50%;bottom:34px;transform:translate(-50%,14px);z-index:980;opacity:0;pointer-events:none;background:#0e3057;border:1px solid var(--wpc-line3);color:#eaf3ff;font-size:12.5px;padding:9px 16px;border-radius:10px;box-shadow:0 14px 34px rgba(0,0,0,.45);transition:.2s;max-width:80vw}",
    ".wpcal-toast.show{opacity:1;transform:translate(-50%,0)}"
  ].join("\n");
  document.documentElement.appendChild(style);

  /* ============================== 常量 ============================== */
  var STATUS = {
    published: { label: "已发布", color: "#49e0a0", grp: "pub" },
    ready: { label: "就绪", color: "#4b93ff", grp: "ready" },
    wait_time: { label: "等待定时", color: "#3fd8ff", grp: "time" },
    waiting_time: { label: "等待定时", color: "#3fd8ff", grp: "time" },
    scheduled: { label: "已提交定时", color: "#3fd8ff", grp: "time" },
    queued: { label: "排队", color: "#3fd8ff", grp: "time" },
    submitting: { label: "提交中", color: "#3fd8ff", grp: "time" },
    publishing: { label: "发布中", color: "#2e7dff", grp: "time", pulse: true },
    uncertain: { label: "待确认", color: "#ffb547", grp: "uncertain" },
    failed: { label: "失败", color: "#ff6b6b", grp: "fail" },
    missed: { label: "已错过定时", color: "#ff6b6b", grp: "fail" },
    draft: { label: "草稿", color: "#7798bf", grp: "other" },
    awaiting_edit: { label: "待编辑", color: "#ffb547", grp: "other" }
  };
  var LEGEND = [
    { grp: "ready", label: "就绪", color: "#4b93ff" },
    { grp: "time", label: "定时", color: "#3fd8ff" },
    { grp: "pub", label: "已发布", color: "#49e0a0" },
    { grp: "uncertain", label: "待确认", color: "#ffb547" },
    { grp: "fail", label: "失败", color: "#ff6b6b" }
  ];
  var TASK_STATUS = {
    draft: { label: "草稿", color: "#7798bf" },
    ready: { label: "就绪", color: "#4b93ff" },
    waiting: { label: "等待定时", color: "#3fd8ff" },
    running: { label: "运行中", color: "#2e7dff" },
    stopped: { label: "已停止", color: "#ffb547" },
    done: { label: "已完成", color: "#49e0a0" },
    missed: { label: "已错过定时", color: "#ff6b6b" }
  };
  var WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  var HUE_PALETTE = [152, 214, 268, 28, 328, 190, 110, 250, 8, 300];
  var DONE_STATES = ["published", "uncertain", "failed", "publishing", "queued", "submitting", "scheduled"];
  var UNSCHED_EXCLUDE = ["published", "uncertain", "failed", "publishing", "queued", "submitting", "scheduled", "waiting_time"];

  /* ============================== 状态 ============================== */
  var now0 = new Date();
  var state = {
    year: now0.getFullYear(),
    month: now0.getMonth(),
    acct: {},
    acctCount: 0,
    legend: {},
    view: "cal",
    tasks: [],
    accounts: [],
    events: [],
    accMap: {},
    unscheduled: 0,
    loaded: false,
    loading: false,
    drawerDate: null
  };
  LEGEND.forEach(function (l) { state.legend[l.grp] = true; });

  var rootEl = null;
  var listBarEl = null;
  var overlayEl = null;
  var lastActive = false;
  var repairTimer = null;
  var refreshTimer = null;

  /* ============================== 小工具 ============================== */
  function $(id) { return document.getElementById(id); }
  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function ymd(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function hm(d) { return pad(d.getHours()) + ":" + pad(d.getMinutes()); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function hueOf(str) {
    var s = String(str || "");
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return HUE_PALETTE[h % HUE_PALETTE.length];
  }
  function avStyle(hue) { return "background:hsl(" + hue + " 60% 54%);color:#04101f"; }
  function initialOf(name) {
    var n = String(name || "").trim();
    return n ? n.charAt(0) : "?";
  }
  function todayStr() { return ymd(new Date()); }
  function toast(msg) {
    var t = $("wpcal-toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove("show"); }, 2400);
  }
  function invoke(channel, payload) {
    return new Promise(function (resolve, reject) {
      try {
        if (!window.ipcRenderer || !window.ipcRenderer.invoke) { reject(new Error("ipc unavailable")); return; }
        Promise.resolve(window.ipcRenderer.invoke(channel, payload)).then(resolve, reject);
      } catch (e) { reject(e); }
    });
  }

  /* ============================== 数据 ============================== */
  function parseRunAt(sched) {
    if (!sched || !sched.enabled) return 0;
    var v = Number(sched.runAt || 0);
    if (!isFinite(v) || v <= 0) return 0;
    if (v < 1e12) v *= 1000;  /* 兼容秒级时间戳 */
    return Math.floor(v);
  }
  function parseTimestamp(value) {
    if (value == null || value === "") return 0;
    var raw = String(value).trim();
    var numeric = Number(raw);
    if (isFinite(numeric) && numeric > 0) {
      if (numeric < 1e12) numeric *= 1000;  /* 兼容秒级时间戳 */
      return Math.floor(numeric);
    }
    var parsed = Date.parse(raw);
    return isFinite(parsed) ? parsed : 0;
  }
  function immediateRunAt(it, task) {
    var defaults = task && task.planDefaults;
    if (!defaults || String(defaults.mode || "") !== "immediate") return 0;
    var candidates = [
      it && it.publishedAt,
      it && it.submittedAt,
      it && it.startedAt,
      task && task.startedAt,
      it && it.createdAt,
      task && task.createdAt,
      task && task.updatedAt
    ];
    for (var i = 0; i < candidates.length; i++) {
      var ms = parseTimestamp(candidates[i]);
      if (ms > 0) return ms;
    }
    return 0;
  }
  function effRunAt(it, task) {
    var t = parseRunAt(it && it.schedule);
    if (t) return t;
    t = parseRunAt(task && task.schedule);
    if (t) return t;
    return immediateRunAt(it, task);
  }
  function classify(it, task) {
    var s = String((it && it.status) || "draft");
    if (task && String(task.status) === "missed" &&
        ["ready", "draft", "waiting_time", "scheduled", "awaiting_edit", "queued"].indexOf(s) >= 0) {
      return "missed";
    }
    if (s === "ready" && task && String(task.status) === "waiting") return "wait_time";
    if (STATUS[s]) return s;
    return "ready";
  }
  function buildEvents() {
    var list = [];
    var pool = {};
    (state.accounts || []).forEach(function (a) { if (a && a.id != null) pool[String(a.id)] = a; });
    (state.tasks || []).forEach(function (task) {
      if (!task || typeof task !== "object") return;
      var items = Array.isArray(task.items) ? task.items : [];
      items.forEach(function (it, idx) {
        if (!it || typeof it !== "object") return;
        var ms = effRunAt(it, task);
        var d = ms > 0 ? new Date(ms) : null;
        var accId = String(it.accountId || "");
        var acc = pool[accId] || {};
        var accName = it.accountName || acc.name || acc.nickname || accId || "未指定账号";
        var nick = acc.nickname || "";
        list.push({
          id: String(task.id || "") + ":" + String(it.id != null ? it.id : idx),
          ms: ms,
          date: d ? ymd(d) : "",
          time: d ? hm(d) : "",
          accId: accId || accName,
          accName: accName,
          nick: nick,
          hue: hueOf(accId || accName),
          st: classify(it, task),
          taskId: String(task.id || ""),
          taskName: task.name || "未命名任务",
          title: it.title || it.description || "(未填标题)",
          err: it.error || "",
          en: it
        });
      });
    });
    state.events = list;
    var un = 0;
    list.forEach(function (e) {
      if (e.ms > 0) return;
      if (UNSCHED_EXCLUDE.indexOf(e.st) >= 0) return;
      un++;
    });
    state.unscheduled = un;
    var map = {};
    list.forEach(function (e) {
      if (!map[e.accId]) map[e.accId] = { id: e.accId, name: e.accName, nick: e.nick, hue: e.hue };
    });
    state.accMap = map;
  }
  function load() {
    if (state.loading) return;
    state.loading = true;
    Promise.all([
      invoke("get-work-publish-tasks").catch(function () { return null; }),
      invoke("get-account-pool").catch(function () { return null; })
    ]).then(function (res) {
      state.loading = false;
      if (Array.isArray(res[0])) state.tasks = res[0];
      if (Array.isArray(res[1])) state.accounts = res[1];
      state.loaded = true;
      buildEvents();
      renderAll();
    }, function () {
      state.loading = false;
    });
  }

  /* ============================== 过滤 ============================== */
  function matchFilters(e) {
    if (state.acctCount > 0 && !state.acct[e.accId]) return false;
    var g = STATUS[e.st].grp;
    if (g !== "other" && !state.legend[g]) return false;
    return true;
  }
  function itemsOn(dateStr) {
    return state.events.filter(function (e) { return e.date === dateStr && matchFilters(e); })
      .sort(function (a, b) {
        if (a.ms !== b.ms) return a.ms - b.ms;
        return String(a.accName).localeCompare(String(b.accName));
      });
  }

  /* ============================== 根节点与覆盖层 ============================== */
  function buildRoot() {
    var root = document.createElement("div");
    root.id = ROOT_ID;
    root.innerHTML =
      '<div class="wpcal-card">' +
        '<div class="wpcal-toolbar">' +
          '<div class="wpcal-tl">' +
            '<button type="button" class="wpcal-icon-btn" id="wpcal-prevM" title="上个月">‹</button>' +
            '<button type="button" class="wpcal-icon-btn" id="wpcal-nextM" title="下个月">›</button>' +
            '<div class="wpcal-month-title" id="wpcal-monthTitle"></div>' +
            '<button type="button" class="wpcal-mini-btn" id="wpcal-todayBtn">今天</button>' +
            '<span class="wpcal-month-sum" id="wpcal-monthSum"></span>' +
          '</div>' +
          '<div class="wpcal-tr">' +
            '<button type="button" class="wpcal-unsched" id="wpcal-unschedBtn" title="尚无发布时间的条目不会出现在日历上"><i></i>未排期 <b id="wpcal-unschedCnt">0</b> 篇</button>' +
            '<div class="wpcal-legend" id="wpcal-legend" title="点击可按状态筛选"></div>' +
            '<div class="wpcal-dropdown">' +
              '<button type="button" class="wpcal-select-btn" id="wpcal-acctBtn"><span class="wpcal-acct-dots" id="wpcal-acctDots"></span><span id="wpcal-acctBtnTxt">全部账号</span><span class="wpcal-caret">▾</span></button>' +
              '<div class="wpcal-drop-panel" id="wpcal-acctPanel" hidden></div>' +
            '</div>' +
            '<div class="wpcal-view-toggle" id="wpcal-viewToggle">' +
              '<button type="button" data-view="cal" class="on">日历</button>' +
              '<button type="button" data-view="list">列表</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="wpcal-weekdays">' +
          '<div class="wk">周日</div><div>周一</div><div>周二</div><div>周三</div><div>周四</div><div>周五</div><div class="wk">周六</div>' +
        '</div>' +
        '<div class="wpcal-grid-wrap">' +
          '<div class="wpcal-grid" id="wpcal-grid"></div>' +
          '<div class="wpcal-empty-month" id="wpcal-emptyMonth" hidden>' +
            '<div class="em-ico">▦</div>' +
            '<b id="wpcal-emTitle">暂无排期</b>' +
            '<span>切换月份查看其它排期，或新建一条发布计划</span>' +
            '<div class="em-btns">' +
              '<button type="button" class="wpcal-mini-btn" id="wpcal-emToday">回到今天</button>' +
              '<button type="button" class="wpcal-btn primary wpcal-em-new" id="wpcal-emNew">＋ 新建任务</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
    return root;
  }
  function buildOverlays() {
    var box = document.createElement("div");
    box.id = "wpcal-overlay";
    box.innerHTML =
      '<div class="wpcal-dmask" id="wpcal-dmask"></div>' +
      '<aside class="wpcal-drawer" id="wpcal-drawer">' +
        '<div class="wpcal-dw-head">' +
          '<div class="wpcal-dw-top">' +
            '<span class="wpcal-dw-date" id="wpcal-dwDate"></span>' +
            '<span class="wpcal-dw-wd" id="wpcal-dwWd"></span>' +
            '<span class="wpcal-dw-today" id="wpcal-dwToday">今天</span>' +
            '<button type="button" class="wpcal-dw-close" id="wpcal-dwClose">×</button>' +
          '</div>' +
          '<div class="wpcal-dw-stats" id="wpcal-dwStats"></div>' +
        '</div>' +
        '<div class="wpcal-dw-body" id="wpcal-dwBody"></div>' +
        '<div class="wpcal-dw-foot">' +
          '<button type="button" class="wpcal-btn" id="wpcal-dwNew">＋ 在此日新建任务</button>' +
          '<button type="button" class="wpcal-btn" id="wpcal-dwClose2">关闭</button>' +
        '</div>' +
      '</aside>' +
      '<div class="wpcal-mask" id="wpcal-bdMask" hidden>' +
        '<div class="wpcal-modal">' +
          '<div class="wpcal-modal-head"><b>选择要删除的任务</b><button type="button" class="wpcal-dw-close" id="wpcal-bdClose">×</button></div>' +
          '<div class="wpcal-modal-tip">一条任务可能跨多天排期，这里按「任务」删除（不是只删当天那一篇）。</div>' +
          '<div class="wpcal-modal-body" id="wpcal-bdBody"></div>' +
          '<div class="wpcal-modal-foot">' +
            '<span class="wpcal-modal-sel" id="wpcal-bdSel">已选 0 个</span>' +
            '<button type="button" class="wpcal-btn" id="wpcal-bdCancel">取消</button>' +
            '<button type="button" class="wpcal-btn danger" id="wpcal-bdOk" disabled>删除选中</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="wpcal-toast" id="wpcal-toast"></div>';
    return box;
  }

  /* ============================== 事件绑定（只绑一次） ============================== */
  var bound = false;
  function bindEvents() {
    if (bound) return;
    if (!rootEl || !rootEl.isConnected || !overlayEl || !overlayEl.isConnected) return;
    bound = true;

    $("wpcal-prevM").onclick = function () { shiftMonth(-1); };
    $("wpcal-nextM").onclick = function () { shiftMonth(1); };
    $("wpcal-todayBtn").onclick = goToday;
    $("wpcal-emToday").onclick = goToday;
    $("wpcal-emNew").onclick = function () { nativeNew(); };
    $("wpcal-unschedBtn").onclick = function () {
      setView("list");
      toast("已切到列表视图，未排期的 " + state.unscheduled + " 篇无发布时间，不进日历");
    };
    $("wpcal-acctBtn").onclick = function (e) {
      e.stopPropagation();
      var p = $("wpcal-acctPanel");
      var willShow = p.hidden;
      renderAcctPanel();
      p.hidden = !willShow;
    };
    $("wpcal-viewToggle").addEventListener("click", function (e) {
      var b = e.target.closest && e.target.closest("button[data-view]");
      if (!b) return;
      setView(b.getAttribute("data-view"));
    });
    /* 列表视图下的切换条（#wpcal-listbar）由 ensureListBar 创建时单独绑事件 */

    /* 抽屉 */
    $("wpcal-dwClose").onclick = closeDrawer;
    $("wpcal-dwClose2").onclick = closeDrawer;
    $("wpcal-dmask").onclick = closeDrawer;
    $("wpcal-dwNew").onclick = function () {
      var ds = state.drawerDate;
      closeDrawer();
      nativeNew();
      if (ds) toast("已打开新建任务；发布时间可在编排里自行设置");
    };

    /* 批量删除弹窗 */
    $("wpcal-bdClose").onclick = closeBatchModal;
    $("wpcal-bdCancel").onclick = closeBatchModal;
    $("wpcal-bdMask").addEventListener("click", function (e) {
      if (e.target === this) closeBatchModal();
    });
    $("wpcal-bdBody").addEventListener("change", function () {
      var n = document.querySelectorAll("#wpcal-bdBody input[type=checkbox]:checked").length;
      $("wpcal-bdSel").textContent = "已选 " + n + " 个";
      $("wpcal-bdOk").disabled = n === 0;
    });
    $("wpcal-bdOk").onclick = doBatchDelete;

    document.addEventListener("click", function (e) {
      var p = $("wpcal-acctPanel");
      if (p && !p.hidden && e.target && e.target.closest && !e.target.closest(".wpcal-dropdown")) p.hidden = true;
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { closeDrawer(); closeBatchModal(); }
    });
  }

  /* ============================== 工具栏 / 筛选渲染 ============================== */
  function renderLegend() {
    var box = $("wpcal-legend");
    if (!box) return;
    box.innerHTML = "";
    LEGEND.forEach(function (l) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "wpcal-lg" + (state.legend[l.grp] ? " on" : "");
      b.innerHTML = '<i style="background:' + l.color + '"></i>' + l.label;
      b.title = "点击筛选/取消「" + l.label + "」";
      b.onclick = function (e) {
        e.stopPropagation();
        state.legend[l.grp] = !state.legend[l.grp];
        renderAll();
      };
      box.appendChild(b);
    });
  }
  function renderAcctBtn() {
    var dots = $("wpcal-acctDots"), txt = $("wpcal-acctBtnTxt");
    if (!dots) return;
    dots.innerHTML = "";
    var keys = Object.keys(state.accMap);
    var picked = Object.keys(state.acct).filter(function (k) { return state.acct[k]; });
    var show = picked.length ? picked : keys;
    show.slice(0, 4).forEach(function (k) {
      var a = state.accMap[k];
      if (!a) return;
      var i = document.createElement("i");
      i.style.background = "hsl(" + a.hue + " 60% 54%)";
      dots.appendChild(i);
    });
    txt.textContent = picked.length === 0 ? "全部账号"
      : picked.length === 1 ? String((state.accMap[picked[0]] || {}).name || picked[0])
      : "已选 " + picked.length + " 个账号";
  }
  function renderAcctPanel() {
    var p = $("wpcal-acctPanel");
    if (!p) return;
    var keys = Object.keys(state.accMap);
    var picked = Object.keys(state.acct).filter(function (k) { return state.acct[k]; });
    var ym = state.year + "-" + pad(state.month + 1);
    var html = "";
    html += '<button type="button" class="wpcal-drop-item' + (picked.length === 0 ? " on" : "") + '" data-acct="__all__">' +
      '<span class="ck">' + (picked.length === 0 ? "✓" : "") + '</span><span class="nm">全部账号</span><span class="ct">' + keys.length + '</span></button>' +
      '<div class="wpcal-drop-sep"></div>';
    keys.forEach(function (k) {
      var a = state.accMap[k];
      var cnt = state.events.filter(function (e) {
        return e.accId === k && e.date.slice(0, 7) === ym && matchFilters(e);
      }).length;
      html += '<button type="button" class="wpcal-drop-item' + (picked.indexOf(k) >= 0 ? " on" : "") + '" data-acct="' + esc(k) + '">' +
        '<span class="ck">' + (picked.indexOf(k) >= 0 ? "✓" : "") + '</span>' +
        '<span class="av" style="width:16px;height:16px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:9px;font-weight:800;flex:none;' + avStyle(a.hue) + '">' + esc(initialOf(a.name)) + '</span>' +
        '<span class="nm">' + esc(a.name) + (a.nick ? '<span style="color:var(--wpc-muted);font-size:10.5px"> · ' + esc(a.nick) + '</span>' : '') + '</span>' +
        '<span class="ct">' + cnt + ' 篇</span></button>';
    });
    if (!keys.length) {
      html += '<div style="padding:8px 10px;font-size:11.5px;color:var(--wpc-muted)">暂无账号排期</div>';
    }
    p.innerHTML = html;
    Array.prototype.forEach.call(p.querySelectorAll("[data-acct]"), function (b) {
      b.onclick = function (e) {
        e.stopPropagation();
        var k = b.getAttribute("data-acct");
        if (k === "__all__") {
          state.acct = {}; state.acctCount = 0;
        } else {
          state.acct[k] = !state.acct[k];
          state.acctCount = Object.keys(state.acct).filter(function (x) { return state.acct[x]; }).length;
          if (state.acctCount === 0) state.acct = {};
        }
        renderAll();
        p.hidden = false;
        renderAcctPanel();
      };
    });
  }

  /* ============================== 月历渲染 ============================== */
  function shiftMonth(delta) {
    var d = new Date(state.year, state.month + delta, 1);
    state.year = d.getFullYear();
    state.month = d.getMonth();
    closeDrawer();
    renderAll();
  }
  function goToday() {
    var n = new Date();
    state.year = n.getFullYear();
    state.month = n.getMonth();
    renderAll();
  }
  function renderGrid() {
    var y = state.year, m = state.month;
    $("wpcal-monthTitle").textContent = y + "年" + (m + 1) + "月";
    var first = new Date(y, m, 1);
    var startIdx = first.getDay();
    var startDate = new Date(y, m, 1 - startIdx);
    var grid = $("wpcal-grid");
    grid.innerHTML = "";
    var total = 0, accts = {};
    var today = todayStr();
    for (var i = 0; i < 42; i++) {
      var d = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i);
      var ds = ymd(d);
      var inMonth = d.getMonth() === m && d.getFullYear() === y;
      var cell = document.createElement("div");
      cell.className = "wpcal-cell" + (inMonth ? "" : " other") + (ds === today ? " today" : "") +
        (state.drawerDate === ds ? " selected" : "");
      cell.setAttribute("data-date", ds);

      var head = document.createElement("div");
      head.className = "wpcal-cell-head";
      var dn = document.createElement("span");
      dn.className = "wpcal-dnum";
      dn.textContent = String(d.getDate());
      head.appendChild(dn);
      if (ds === today) {
        var tg = document.createElement("span");
        tg.className = "wpcal-today-tag";
        tg.textContent = "今天";
        head.appendChild(tg);
      }
      var list = itemsOn(ds);
      if (inMonth) {
        list.forEach(function (e) { total++; accts[e.accId] = 1; });
      }
      if (list.length) {
        var cnt = document.createElement("span");
        cnt.className = "wpcal-cell-cnt";
        cnt.textContent = list.length + " 篇";
        head.appendChild(cnt);
      }
      cell.appendChild(head);

      var chips = document.createElement("div");
      chips.className = "wpcal-chips";
      /* 单元格高度有限：<=3 条全显示；>3 条显示 2 条 + 「+N 更多」（保证不撑破单元格） */
      var showN = list.length > 3 ? 2 : list.length;
      list.slice(0, showN).forEach(function (ev) {
        var s = STATUS[ev.st];
        var chip = document.createElement("div");
        chip.className = "wpcal-chip st-" + ev.st;
        chip.title = ev.accName + (ev.nick ? "（" + ev.nick + "）" : "") + "\n" + ev.time + " · " + s.label +
          "\n" + ev.title + "\n任务：" + ev.taskName;
        chip.innerHTML = '<span class="av" style="' + avStyle(ev.hue) + '">' + esc(initialOf(ev.accName)) + '</span>' +
          '<span class="nm">' + esc(ev.accName) + '</span>' +
          '<span class="tm">' + esc(ev.time) + '</span>' +
          '<span class="sd' + (s.pulse ? " wpcal-dot-pulse" : "") + '" style="background:' + s.color + '"></span>';
        chip.onclick = function (e) { e.stopPropagation(); openDrawer(ds); };
        chips.appendChild(chip);
      });
      if (list.length > 3) {
        var more = document.createElement("button");
        more.type = "button";
        more.className = "wpcal-more-btn";
        more.textContent = "+" + (list.length - showN) + " 更多";
        more.onclick = function (e) { e.stopPropagation(); openDrawer(ds); };
        chips.appendChild(more);
      }
      cell.appendChild(chips);
      cell.onclick = openDrawerForCell;
      grid.appendChild(cell);
    }
    $("wpcal-monthSum").innerHTML = total
      ? "本月 <b>" + total + "</b> 篇排期 · <b>" + Object.keys(accts).length + "</b> 个账号" : "";
    var prefix = y + "-" + pad(m + 1);
    var hasMonth = state.events.some(function (e) { return e.date.slice(0, 7) === prefix; });
    var em = $("wpcal-emptyMonth");
    if (!hasMonth) {
      em.hidden = false;
      $("wpcal-emTitle").textContent = y + "年" + (m + 1) + "月 暂无排期";
    } else {
      em.hidden = true;
    }
    $("wpcal-unschedCnt").textContent = String(state.unscheduled);
  }
  function openDrawerForCell() {
    var ds = this.getAttribute("data-date");
    if (ds) openDrawer(ds);
  }

  /* ============================== 抽屉 ============================== */
  function openDrawer(ds) {
    var list = itemsOn(ds);
    state.drawerDate = ds;
    var parts = ds.split("-");
    var d = new Date(+parts[0], +parts[1] - 1, +parts[2]);
    $("wpcal-dwDate").textContent = (d.getMonth() + 1) + "月" + d.getDate() + "日";
    $("wpcal-dwWd").textContent = WD[d.getDay()];
    $("wpcal-dwToday").style.display = (ds === todayStr()) ? "" : "none";
    var stats = {};
    list.forEach(function (e) { var k = STATUS[e.st].grp; stats[k] = (stats[k] || 0) + 1; });
    var sh = "";
    LEGEND.forEach(function (l) {
      if (stats[l.grp]) sh += '<span class="wpcal-dw-stat"><i style="background:' + l.color + '"></i>' + l.label + ' <b>' + stats[l.grp] + '</b></span>';
    });
    if (stats.other) sh += '<span class="wpcal-dw-stat"><i style="background:#7798bf"></i>草稿 / 待编辑 <b>' + stats.other + '</b></span>';
    if (!list.length) sh = '<span class="wpcal-dw-stat">当天暂无排期</span>';
    $("wpcal-dwStats").innerHTML = sh;

    var byAcc = {}, order = [];
    list.forEach(function (e) {
      if (!byAcc[e.accId]) { byAcc[e.accId] = []; order.push(e.accId); }
      byAcc[e.accId].push(e);
    });
    var body = $("wpcal-dwBody");
    body.innerHTML = "";
    if (!list.length) {
      var tip0 = document.createElement("div");
      tip0.className = "wpcal-dw-tip";
      tip0.textContent = "这一天没有符合当前筛选条件的排期。可以调整右上角的账号 / 状态筛选，或点下方「在此日新建任务」。";
      body.appendChild(tip0);
    }
    order.sort(function (a, b) { return byAcc[b].length - byAcc[a].length; }).forEach(function (k) {
      var arr = byAcc[k];
      var g = document.createElement("div");
      g.className = "wpcal-dw-group";
      var ghead = document.createElement("div");
      ghead.className = "wpcal-dw-ghead";
      ghead.innerHTML = '<span class="av" style="' + avStyle(arr[0].hue) + '">' + esc(initialOf(arr[0].accName)) + '</span>' +
        '<b>' + esc(arr[0].accName) + '</b>' +
        (arr[0].nick ? '<span class="nick" title="' + esc(arr[0].nick) + '">' + esc(arr[0].nick) + '</span>' : "") +
        '<span class="cnt">' + arr.length + ' 篇</span>';
      g.appendChild(ghead);
      arr.forEach(function (ev) {
        var s = STATUS[ev.st];
        var row = document.createElement("div");
        row.className = "wpcal-dw-item";
        row.innerHTML =
          '<div class="wpcal-dw-time">' + esc(ev.time) + '</div>' +
          '<div class="wpcal-dw-main">' +
            '<div class="wpcal-dw-title">' + esc(ev.title) + '</div>' +
            '<div class="wpcal-dw-meta">' +
              '<span class="wpcal-pill p1"><i style="background:' + s.color + '"></i>' + s.label + '</span>' +
              '<span>任务：' + esc(ev.taskName) + '</span>' +
            '</div>' +
            (ev.err ? '<div class="wpcal-dw-err">' + esc(ev.err) + '</div>' : "") +
          '</div>';
        row.onclick = function () { openDetail(ev); };
        g.appendChild(row);
      });
      body.appendChild(g);
    });
    if (list.length) {
      var tip = document.createElement("div");
      tip.className = "wpcal-dw-tip";
      tip.textContent = "点击任意条目打开该任务的「详情」页（沿用现有的发布设置 / 历史 / 日志 / 启动·停止 / 删除等全部操作）。";
      body.appendChild(tip);
    }
    $("wpcal-drawer").classList.add("show");
    $("wpcal-dmask").classList.add("show");
    Array.prototype.forEach.call(document.querySelectorAll("#wpcal-grid .wpcal-cell.selected"), function (c) {
      c.classList.remove("selected");
    });
    var hit = document.querySelector('#wpcal-grid .wpcal-cell[data-date="' + ds + '"]');
    if (hit) hit.classList.add("selected");
  }
  function closeDrawer() {
    var dr = $("wpcal-drawer");
    if (!dr) return;
    dr.classList.remove("show");
    $("wpcal-dmask").classList.remove("show");
    state.drawerDate = null;
    Array.prototype.forEach.call(document.querySelectorAll("#wpcal-grid .wpcal-cell.selected"), function (c) {
      c.classList.remove("selected");
    });
  }
  /* 打开原生的任务详情抽屉：找到原生表格对应行（tr[data-row-key]），点它的「详情」按钮 */
  function openDetail(ev) {
    var taskId = String(ev.taskId || "");
    closeDrawer();
    var view = document.querySelector(".work-publish-view");
    if (!view) { toast("未找到任务详情入口，请切换「列表」查看"); return; }
    var row = null;
    var rows = view.querySelectorAll("tr[data-row-key]");
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute("data-row-key") === taskId) { row = rows[i]; break; }
    }
    if (!row) {
      toast("该任务不在当前列表页，请切到「列表」查看详情");
      return;
    }
    var btns = row.querySelectorAll("button");
    for (var j = 0; j < btns.length; j++) {
      if ((btns[j].textContent || "").trim() === "详情") { btns[j].click(); return; }
    }
    toast("未找到任务详情入口，请切换「列表」查看");
  }

  /* ============================== 视图切换 / 原生按钮 ============================== */
  function findToolbarBtn(txt) {
    var btns = document.querySelectorAll(".work-publish-view .tasks-toolbar button");
    for (var i = 0; i < btns.length; i++) {
      var t = (btns[i].textContent || "").replace(/\s+/g, "");
      if (t.indexOf(txt) >= 0) return btns[i];
    }
    return null;
  }
  function nativeNew() {
    var b = findToolbarBtn("新建任务");
    if (b) b.click();
    else toast("请点击右上角「新建任务」");
  }
  function nativeRefresh() {
    var b = findToolbarBtn("刷新");
    if (b) b.click();
    else load();
  }
  function setView(v) {
    state.view = v === "list" ? "list" : "cal";
    Array.prototype.forEach.call(document.querySelectorAll(".wpcal-view-toggle button[data-view]"), function (b) {
      b.classList.toggle("on", b.getAttribute("data-view") === state.view);
    });
    if (state.view === "cal") {
      document.body.classList.remove("wpcal-list");
      if (lastActive) document.body.classList.add("wpcal-cal");
    } else {
      document.body.classList.remove("wpcal-cal");
      if (lastActive) document.body.classList.add("wpcal-list");
      closeDrawer();
    }
    if (lastActive) ensure();
  }

  /* 列表视图（原生表格）下，日历根节点整体隐藏，这里在原生工具栏下方放一条常驻切换条 */
  function ensureListBar(view, toolbar) {
    if (!listBarEl || !listBarEl.isConnected || listBarEl.parentNode !== view) {
      if (listBarEl && listBarEl.parentNode) listBarEl.parentNode.removeChild(listBarEl);
      listBarEl = document.createElement("div");
      listBarEl.id = "wpcal-listbar";
      listBarEl.innerHTML =
        '<span class="wpcal-listbar-tip">列表视图 · 切回日历可按 账号 × 日期 查看排期</span>' +
        '<div class="wpcal-view-toggle" id="wpcal-listToggle">' +
          '<button type="button" data-view="cal">日历</button>' +
          '<button type="button" data-view="list">列表</button>' +
        '</div>';
      if (toolbar.nextSibling) view.insertBefore(listBarEl, toolbar.nextSibling);
      else view.appendChild(listBarEl);
      listBarEl.addEventListener("click", function (e) {
        var b = e.target.closest && e.target.closest("button[data-view]");
        if (!b) return;
        setView(b.getAttribute("data-view"));
      });
    }
    Array.prototype.forEach.call(listBarEl.querySelectorAll("button[data-view]"), function (b) {
      b.classList.toggle("on", b.getAttribute("data-view") === state.view);
    });
    return listBarEl;
  }

  /* ============================== 批量删除弹窗 ============================== */
  function scheduleSummary(t) {
    var items = Array.isArray(t.items) ? t.items : [];
    var times = [];
    items.forEach(function (it) {
      var ms = effRunAt(it, t);
      if (ms > 0 && times.indexOf(ms) < 0) times.push(ms);
    });
    times.sort(function (a, b) { return a - b; });
    if (!times.length) return "未设发布时间";
    var d = new Date(times[0]);
    var txt = pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    return times.length > 1 ? txt + " 起 · " + times.length + " 个时间" : txt;
  }
  function openBatchModal() {
    var tasks = state.tasks || [];
    var body = $("wpcal-bdBody");
    if (!tasks.length) {
      body.innerHTML = '<div class="wpcal-bd-empty">当前没有发布任务</div>';
    } else {
      body.innerHTML = tasks.map(function (t) {
        var ts = TASK_STATUS[String(t.status || "")] || { label: String(t.status || "未知"), color: "#7798bf" };
        var cnt = Array.isArray(t.items) ? t.items.length : 0;
        return '<label class="wpcal-bd-item">' +
          '<input type="checkbox" value="' + esc(t.id) + '">' +
          '<span class="nmm">' + esc(t.name || "未命名任务") + '</span>' +
          '<span class="mt">' + esc(scheduleSummary(t)) + ' · ' + cnt + ' 篇</span>' +
          '<span class="wpcal-pill"><i style="background:' + ts.color + '"></i>' + esc(ts.label) + '</span>' +
          '</label>';
      }).join("");
    }
    $("wpcal-bdSel").textContent = "已选 0 个";
    $("wpcal-bdOk").disabled = true;
    $("wpcal-bdMask").hidden = false;
  }
  function closeBatchModal() {
    var m = $("wpcal-bdMask");
    if (m) m.hidden = true;
  }
  function doBatchDelete() {
    var ids = Array.prototype.map.call(
      document.querySelectorAll("#wpcal-bdBody input[type=checkbox]:checked"),
      function (i) { return i.value; }
    );
    if (!ids.length) return;
    var okBtn = $("wpcal-bdOk");
    okBtn.disabled = true;
    invoke("delete-work-publish-tasks", ids).then(function (res) {
      if (res && res.success === false) {
        okBtn.disabled = false;
        toast("删除失败：" + (res.error || res.msg || "未知错误"));
        return;
      }
      var n = (res && typeof res.deleted === "number") ? res.deleted : ids.length;
      closeBatchModal();
      toast("已删除 " + n + " 个任务");
      load();
      nativeRefresh();
    }, function (err) {
      okBtn.disabled = false;
      toast("删除失败：" + ((err && err.message) || err || "网络错误"));
    });
  }

  /* ============================== 渲染总入口 ============================== */
  function renderAll() {
    if (!rootEl) return;
    renderLegend();
    renderAcctBtn();
    renderGrid();
    renderAcctPanel();
  }

  /* ============================== 激活与自愈 ============================== */
  function ensureOverlays() {
    if (!overlayEl || !overlayEl.isConnected) {
      if (overlayEl && overlayEl.parentNode) overlayEl.parentNode.removeChild(overlayEl);
      overlayEl = buildOverlays();
      document.body.appendChild(overlayEl);
    }
  }
  function ensure() {
    var view = document.querySelector(".work-publish-view");
    var toolbar = view && view.querySelector(".tasks-toolbar");
    /* 视频创作 / 行业方案库 是盖在主内容区上的浮层面板：此时原生作品发布视图还在 DOM 里，但已被盖住，不算激活 */
    var covered = document.body.classList.contains("coze-pane-open") ||
      document.body.classList.contains("playbook-pane-open");
    var active = !!(view && toolbar && !covered && view.offsetParent !== null && toolbar.offsetParent !== null);

    if (!active) {
      if (document.body.classList.contains("wpcal-cal")) document.body.classList.remove("wpcal-cal");
      if (document.body.classList.contains("wpcal-list")) document.body.classList.remove("wpcal-list");
      if (lastActive) {
        lastActive = false;
        closeDrawer();
        closeBatchModal();
      }
      return;
    }

    ensureOverlays();
    if (!rootEl) rootEl = buildRoot();
    if (!rootEl.isConnected || rootEl.parentNode !== view) {
      if (rootEl.parentNode) rootEl.parentNode.removeChild(rootEl);
      if (toolbar.nextSibling) view.insertBefore(rootEl, toolbar.nextSibling);
      else view.appendChild(rootEl);
    }
    if (!bound && rootEl.isConnected) {
      try { bindEvents(); } catch (e) { /* 单次绑定失败不影响下一次自愈 */ }
    }
    /* 列表视图切换条：无论日历/列表都保持挂载，仅列表视图由 body.wpcal-list 显示 */
    ensureListBar(view, toolbar);
    /* 日历视图下，原生「批量删除」因无勾选被禁用：去掉 disabled，点击由捕获监听接管 */
    if (state.view === "cal") {
      if (document.body.classList.contains("wpcal-list")) document.body.classList.remove("wpcal-list");
      document.body.classList.add("wpcal-cal");
      var bd = findToolbarBtn("批量删除");
      if (bd && bd.disabled) { bd.removeAttribute("disabled"); bd.dataset.wpcalUnlocked = "1"; }
    } else {
      if (document.body.classList.contains("wpcal-cal")) document.body.classList.remove("wpcal-cal");
      document.body.classList.add("wpcal-list");
      /* 切回列表（原生表格）时，把被日历解锁的「批量删除」恢复禁用，避免无勾选也能点 */
      var bd2 = findToolbarBtn("批量删除");
      if (bd2 && bd2.dataset && bd2.dataset.wpcalUnlocked) {
        bd2.setAttribute("disabled", "");
        delete bd2.dataset.wpcalUnlocked;
      }
    }

    if (!lastActive) {
      lastActive = true;
      load();
    } else if (!state.loaded && !state.loading) {
      load();
    }
  }
  function scheduleEnsure() {
    if (repairTimer) return;
    repairTimer = setTimeout(function () {
      repairTimer = null;
      ensure();
    }, 80);
  }

  /* 捕获阶段监听原生工具栏：日历视图下接管「批量删除」、同步「刷新」 */
  document.addEventListener("click", function (e) {
    if (!document.body.classList.contains("wpcal-cal")) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var btn = t.closest(".work-publish-view .tasks-toolbar button");
    if (!btn) return;
    var txt = (btn.textContent || "").replace(/\s+/g, "");
    if (txt.indexOf("批量删除") >= 0) {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      openBatchModal();
    } else if (txt.indexOf("刷新") >= 0) {
      setTimeout(function () { load(); }, 400);
    }
  }, true);

  function mount() {
    ensure();
    setInterval(function () {
      if (document.visibilityState === "hidden") return;
      ensure();
    }, 700);
    /* 轻量轮询：日历视图激活时每 30 秒刷新一次排期状态（发布中 / 已发布 / 失败等会滚动更新） */
    setInterval(function () {
      if (lastActive && state.view === "cal" && document.visibilityState !== "hidden") load();
    }, 30000);
    if (window.MutationObserver && document.body) {
      new MutationObserver(scheduleEnsure).observe(document.body, { childList: true, subtree: true });
    }
    window.addEventListener("resize", function () { scheduleEnsure(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();

  window.__WP_CAL_ENTRY__ = { ensure: ensure, load: load, open: function () { state.view = "cal"; ensure(); } };
})();

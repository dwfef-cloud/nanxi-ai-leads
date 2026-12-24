/**
 * work-publish-editor-entry.js —— 「作品发布 · 编排发布计划」三步式改版（注入式，不改编译 bundle）
 *
 * 目标（设计稿 output/work-publish-editor-design/index.html）：
 *  - 原生 .wp-editor 的 6 块内容全部堆在一屏（a-tabs 未注册，两个页签正文同时摊开）。
 *  - 本脚本不动 Vue 渲染出来的节点位置、不改任何接口：只做三件事
 *      1) 给原生节点打 data-wped 角色标记 + 注入少量「壳」元素（步骤条 / 页脚 / 统计 / 标签）；
 *      2) 用 CSS 把同一批原生控件重排成 3 步：① 账号与素材 ② 文案草稿 ③ 排期与确认；
 *      3) 原生按钮 / 下拉 / 单选框 / 复选框 / 日期选择器 / 弹窗 / 抽屉全部沿用，只换外观。
 *  - 原生隐藏入口按钮（如「统一发布设置」「生成发布计划」）由页脚代理按钮 click() 触发，
 *    禁用态与文案实时镜像原生按钮，保存 / 保存并启动仍走原生逻辑。
 *  - 数据字段、消息通道全部不变；唯一对原生调用的包装：work-publish-generate 的 variation
 *    取本页「文案差异度」滑块值（原生 a-slider 未注册、拖不动，这里补一个可用的滑块）。
 */
(function () {
  "use strict";
  if (window.__WP_EDITOR_ENTRY__) return;
  window.__WP_EDITOR_ENTRY__ = true;
  var params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1") return;

  var STYLE_ID = "wped-style";

  /* ============================== 样式 ============================== */
  var CSS = `
.wp-editor.wped{
  --P:#2e7dff;--T:#ffffff;--T2:#d6e7fa;--DIM:#9fc0e8;--MUT:#7798bf;
  --L1:rgba(120,180,255,.10);--L2:rgba(120,180,255,.16);--L3:rgba(120,180,255,.24);
  --O4:rgba(120,180,255,.05);--O7:rgba(120,180,255,.07);--O12:rgba(120,180,255,.12);--O16:rgba(120,180,255,.16);
  position:relative;display:flex;flex-direction:column;gap:14px;
  width:100%;max-width:none;margin:0;padding:2px 0 34px;
  color:var(--T2);font-size:13px;
}
/* 桌面壳里编辑页要尽量吃满主区：去掉外层三圈留白（原来 12+16+4 每侧白白吃掉 32px） */
.content-scroll-area:has(.publish-edit-page){padding:8px 10px!important}
.work-publish-view:has(.publish-edit-page){padding:8px 12px!important}
.publish-edit-page{padding:0!important}
/* 顶部栏：返回任务 + 任务名称靠左并排，保存/保存并启动仍靠最右（原来 space-between 把输入框悬在正中间） */
.publish-edit-header{justify-content:flex-start!important;gap:10px!important}
.publish-edit-header > .ant-input{flex:0 1 420px!important;width:420px!important;min-width:180px;margin-right:auto!important}
.publish-edit-header > .ant-input-affix-wrapper{margin-right:auto!important}
.wp-editor.wped *{box-sizing:border-box}
.wp-editor.wped > *{order:10}
.wp-editor.wped > .wp-overview{order:1}
.wp-editor.wped > #wped-stepper{order:2}
.wp-editor.wped > a-tabs{order:3;display:contents}
.wp-editor.wped > a-tabs > a-tab-pane{order:3}
.wp-editor.wped > #wped-foot{order:4}

/* ---------- 页头 ---------- */
.wp-editor.wped > .wp-overview{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:2px 0 0}
.wp-editor.wped > .wp-overview strong{display:block;font-size:18px;color:#fff;font-weight:700;letter-spacing:.01em;line-height:1.3}
.wp-editor.wped > .wp-overview p.wp-hint{margin:5px 0 0;font-size:11.5px;color:var(--MUT);line-height:1.5}
.wp-editor.wped .wp-totals{display:none}
.wped-stats{display:flex;align-items:center;gap:10px;font-size:11.5px;color:var(--MUT);padding-right:118px;margin-top:6px;white-space:nowrap}
.wped-stats span{display:inline-flex;align-items:baseline;gap:4px}
.wped-stats b{font-size:15px;color:#fff;font-weight:600;font-variant-numeric:tabular-nums}
.wped-stats span.hl b{color:#8ec0ff}
.wped-stats i{width:1px;height:12px;background:var(--L2);display:inline-block}

/* ---------- 发布模板弹层 ---------- */
.wp-editor.wped > details.wp-templates{position:absolute;top:8px;right:2px;z-index:30;margin:0;padding:0;border:0;border-radius:0;background:transparent}
.wp-editor.wped > details.wp-templates > summary{list-style:none;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--L2);background:var(--O4);color:var(--T2);font-size:0;cursor:pointer;user-select:none;font-weight:400}
.wp-editor.wped > details.wp-templates > summary::-webkit-details-marker{display:none}
.wp-editor.wped > details.wp-templates > summary::before{content:"发布模板";font-size:12px}
.wp-editor.wped > details.wp-templates > summary::after{content:"▾";font-size:10px;color:var(--MUT);transition:transform .15s}
.wp-editor.wped > details.wp-templates[open] > summary{background:var(--O12)}
.wp-editor.wped > details.wp-templates[open] > summary::after{transform:rotate(180deg)}
.wp-editor.wped > details.wp-templates > .wp-toolbar{
  position:absolute;right:0;top:36px;width:352px;margin:0!important;
  display:grid!important;grid-template-columns:minmax(0,1fr) auto;gap:8px!important;align-items:center;
  padding:12px;background:#0c2a4c;border:1px solid var(--L3);border-radius:12px;box-shadow:0 18px 40px rgba(0,0,0,.5);z-index:60;
}
.wp-editor.wped > details.wp-templates > .wp-toolbar > .ant-select{grid-column:1;grid-row:1;width:100%!important;min-width:0!important}
.wp-editor.wped > details.wp-templates > .wp-toolbar > .ant-btn{grid-column:2;grid-row:1;height:30px!important;padding:0 11px!important;font-size:12px!important;border-radius:8px!important}
.wp-editor.wped > details.wp-templates > .wp-toolbar > .ant-popover-disabled-compatible-wrapper{grid-column:1/-1;grid-row:2;justify-self:start;height:auto!important;line-height:normal!important}
.wp-editor.wped > details.wp-templates > .wp-toolbar > .ant-popover-disabled-compatible-wrapper > .ant-btn{height:28px!important;padding:0 10px!important;font-size:12px!important;border-radius:7px!important}
.wp-editor.wped > details.wp-templates > .wp-toolbar > input.ant-input{grid-column:1;grid-row:3;width:100%!important;height:30px!important;padding:0 10px!important;font-size:12px!important;border-radius:8px!important;background:rgba(4,16,31,.45)!important;border:1px solid var(--L2)!important;color:#eaf3ff!important}
.wp-editor.wped > details.wp-templates > .wp-toolbar > .ant-btn:last-of-type{grid-column:2;grid-row:3}
.wp-editor.wped > details.wp-templates > .wp-toolbar::after{content:"模板只保存账号、文案要求与发布设置，不包含素材和具体日期";grid-column:1/-1;grid-row:4;font-size:11px;color:var(--MUT);line-height:1.5}
.wp-editor.wped > details.wp-templates > p.wp-hint{display:none!important}

/* ---------- 步骤条 ---------- */
#wped-stepper{display:flex;align-items:center;gap:0;padding:6px;margin:0;background:rgba(10,37,66,.55);border:1px solid var(--L2);border-radius:13px}
#wped-stepper .wped-step{flex:1;min-width:0;display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:9px;border:0;background:transparent;text-align:left;color:var(--DIM);cursor:pointer;transition:.15s;font-family:inherit}
#wped-stepper .wped-step:hover{background:var(--O7)}
#wped-stepper .sn{width:24px;height:24px;border-radius:50%;border:1px solid var(--L3);background:var(--O4);display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:var(--DIM);flex:none;font-variant-numeric:tabular-nums}
#wped-stepper .st{display:flex;flex-direction:column;gap:1px;min-width:0}
#wped-stepper .st b{font-size:13px;font-weight:600;color:var(--T2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#wped-stepper .st em{font-style:normal;font-size:11px;color:var(--MUT);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#wped-stepper .wped-step.on{background:linear-gradient(180deg,rgba(46,125,255,.24),rgba(46,125,255,.10));box-shadow:inset 0 0 0 1px rgba(46,125,255,.48)}
#wped-stepper .wped-step.on .sn{background:var(--P);border-color:#5a9dff;color:#fff;box-shadow:0 0 0 3px rgba(46,125,255,.20),0 0 12px rgba(46,125,255,.5)}
#wped-stepper .wped-step.on .st b{color:#fff}
#wped-stepper .wped-step.done .sn{background:rgba(73,224,160,.14);border-color:rgba(73,224,160,.45);color:#7be8b6;box-shadow:none}
#wped-stepper .wped-step-line{width:18px;height:1px;background:var(--L2);flex:none}

/* ---------- 步骤面板切换 ---------- */
.wp-editor.wped.wped-step-1 [data-wped="copy"]{display:none!important}
.wp-editor.wped.wped-step-2 [data-wped="acct"],
.wp-editor.wped.wped-step-2 [data-wped="media"],
.wp-editor.wped.wped-step-2 [data-wped="rhythm"]{display:none!important}
.wp-editor.wped.wped-step-3 [data-wped="acct"],
.wp-editor.wped.wped-step-3 [data-wped="media"],
.wp-editor.wped.wped-step-3 [data-wped="copy"],
.wp-editor.wped.wped-step-3 [data-wped="rhythm"]{display:none!important}
.wp-editor.wped.wped-step-1 [data-wped="queue"],
.wp-editor.wped.wped-step-2 [data-wped="queue"]{display:none!important}

/* 两栈合并成网格（display:contents 不会移动任何节点） */
.wp-editor.wped .wp-setup-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;align-items:start}
.wp-editor.wped .wp-setup-grid > .wp-stack{display:contents}
.wp-editor.wped.wped-step-1 .wp-setup-grid{grid-template-columns:minmax(0,1.04fr) minmax(0,.96fr);align-items:stretch}
.wp-editor.wped.wped-step-1 [data-wped="rhythm"]{grid-column:1/-1;align-self:start}
.wp-editor.wped.wped-step-2 [data-wped="copy"]{max-width:840px;width:100%;margin:0 auto}

/* ---------- 卡片通用 ---------- */
.wp-editor.wped [data-wped="acct"],
.wp-editor.wped [data-wped="media"],
.wp-editor.wped [data-wped="copy"]{
  background:rgba(10,37,66,.62)!important;border:1px solid var(--L2)!important;border-radius:14px!important;
  padding:16px 18px!important;box-shadow:0 12px 34px rgba(0,0,0,.25)!important;min-width:0;
}
.wp-editor.wped [data-wped="acct"] > .wp-block-title,
.wp-editor.wped [data-wped="media"] > .wp-block-title,
.wp-editor.wped [data-wped="copy"] > .wp-block-title{
  display:flex;align-items:center;gap:8px;margin:0!important;font-size:14px!important;font-weight:600!important;color:#fff!important;line-height:1.4;
}
.wp-editor.wped .wped-sub{font-size:11.5px;color:var(--MUT);font-weight:400;margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* ---------- 第 1 步：账号 ---------- */
.wp-editor.wped [data-wped="acct"]{display:flex;flex-direction:column}
.wp-editor.wped [data-wped="acct"] > .ant-select-multiple{width:100%!important;margin-top:12px}
.wp-editor.wped [data-wped="acct"] .ant-select-multiple .ant-select-selector{background:transparent!important;border:0!important;box-shadow:none!important;padding:0!important;min-height:32px;display:flex;flex-wrap:wrap;align-items:center}
.wp-editor.wped [data-wped="acct"] .ant-select-multiple .ant-select-selection-overflow{display:flex;flex-wrap:wrap;gap:7px;align-items:center}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-overflow-item{height:30px;display:inline-flex;align-items:center;margin:0}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-item{
  display:inline-flex!important;align-items:center;gap:6px;height:30px!important;margin:0!important;padding:0 4px 0 6px!important;
  border-radius:999px!important;background:var(--O7)!important;border:1px solid var(--L2)!important;color:var(--T2)!important;
  font-size:12.5px!important;line-height:28px!important;max-width:100%;
}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-item-content{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-item::before{
  content:attr(data-av);width:18px;height:18px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;
  font-size:9.5px;font-weight:800;color:#04101f;background:hsl(var(--wped-av,205) 72% 62%);
}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-item-remove{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;color:var(--MUT);font-size:11px!important;line-height:1}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-item-remove:hover{background:var(--O16);color:#fff}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-overflow-item-suffix .ant-select-selection-search{width:0!important;margin:0!important}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-search-mirror{display:none}
.wp-editor.wped [data-wped="acct"] .ant-select-selection-placeholder{display:none!important}
.wp-editor.wped [data-wped="acct"] .ant-select-clear{display:none!important}
.wp-editor.wped [data-wped="acct"] .ant-select-selector::after{
  content:"＋ 添加账号";display:inline-flex;align-items:center;height:30px;padding:0 11px;border-radius:999px;
  border:1px dashed var(--L3);color:#8ec0ff;font-size:12px;flex:none;white-space:nowrap;transition:.15s;margin-left:0;
}
.wp-editor.wped [data-wped="acct"] .ant-select-multiple:hover .ant-select-selector::after{border-color:rgba(46,125,255,.55);background:rgba(46,125,255,.10)}
/* 未选账号时：原生下拉（只有一行小灰字，太隐蔽）透明化，由紧随其后的真实引导条 .wped-acct-cta 顶在同一个位置；
   引导条 pointer-events:none，点击仍然落到下面的原生下拉上，直接展开账号列表。选中账号后引导条自动隐藏 */
.wp-editor.wped [data-wped="acct"] .ant-select-multiple:not(:has(.ant-select-selection-item)){opacity:0!important;cursor:pointer}
.wp-editor.wped [data-wped="acct"] .ant-select-multiple:not(:has(.ant-select-selection-item)) .ant-select-selector{min-height:48px!important;border:0!important;background:transparent!important}
.wp-editor.wped [data-wped="acct"] .ant-select-multiple:not(:has(.ant-select-selection-item)) .ant-select-selector::before,
.wp-editor.wped [data-wped="acct"] .ant-select-multiple:not(:has(.ant-select-selection-item)) .ant-select-selector::after{display:none!important}
.wp-editor.wped .wped-acct-cta{
  display:none;align-items:center;gap:10px;width:100%;height:48px;margin-top:-48px;padding:7px 8px 7px 12px;position:relative;z-index:2;
  border:1px dashed rgba(92,160,255,.62);border-radius:11px;
  background:linear-gradient(90deg,rgba(46,125,255,.17),rgba(46,125,255,.04));
  box-shadow:inset 0 0 0 1px rgba(46,125,255,.06);
  color:#eaf3ff;font-family:inherit;font-size:13px;font-weight:700;letter-spacing:.01em;text-align:left;
  pointer-events:none;transition:border-color .15s,background .15s;
}
.wp-editor.wped [data-wped="acct"] > .ant-select-multiple:not(:has(.ant-select-selection-item)) + .wped-acct-cta{display:flex}
.wp-editor.wped [data-wped="acct"] > .ant-select-multiple:not(:has(.ant-select-selection-item)):hover + .wped-acct-cta{
  border-color:#4b93ff;background:linear-gradient(90deg,rgba(46,125,255,.26),rgba(46,125,255,.06));
}
.wp-editor.wped .wped-acct-cta .t{flex:1 1 auto;min-width:0;line-height:1.4}
.wp-editor.wped .wped-acct-cta .b{
  flex:none;display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 15px;border-radius:999px;
  background:var(--P);color:#fff;font-size:12.5px;font-weight:700;white-space:nowrap;box-shadow:0 4px 14px rgba(46,125,255,.42);
}
.wp-editor.wped [data-wped="acct"] > .ant-select-multiple:not(:has(.ant-select-selection-item)):hover + .wped-acct-cta .b{background:#4b93ff}

/* 分配方式卡 */
.wp-editor.wped .wp-assignment{display:grid!important;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}
.wp-editor.wped .wp-assignment .ant-radio-wrapper{
  position:relative;display:block;margin:0;padding:11px 11px 11px 35px;min-height:0;border-radius:11px;border:1px solid var(--L2);
  background:var(--O4);color:var(--T2);font-size:12.5px;line-height:1.4;white-space:normal;cursor:pointer;transition:.15s;
}
.wp-editor.wped .wp-assignment .ant-radio-wrapper:hover{background:var(--O7)}
.wp-editor.wped .wp-assignment .ant-radio-wrapper-checked{border-color:rgba(46,125,255,.55);background:rgba(46,125,255,.12);box-shadow:inset 0 0 0 1px rgba(46,125,255,.22)}
.wp-editor.wped .wp-assignment .ant-radio{position:absolute;left:12px;top:13px;width:15px;height:15px;margin:0;padding:0;top:13px}
.wp-editor.wped .wp-assignment .ant-radio-inner{width:15px!important;height:15px!important;border:1.5px solid var(--L3)!important;background:rgba(4,16,31,.4)!important;border-radius:50%!important}
.wp-editor.wped .wp-assignment .ant-radio-checked .ant-radio-inner{border-color:#5a9dff!important}
.wp-editor.wped .wp-assignment .ant-radio-inner::after{width:7px!important;height:7px!important;margin-top:-3.5px!important;margin-left:-3.5px!important;background:#5a9dff!important;border-radius:50%!important;box-shadow:0 0 6px rgba(46,125,255,.6)}
.wp-editor.wped .wp-assignment .ant-radio-wrapper > span:last-child{display:block;padding-right:34px;font-size:12.5px;color:#fff;font-weight:600;line-height:1.4;margin-bottom:3px}
.wp-editor.wped .wp-assignment .ant-radio-wrapper::after{display:block;width:auto!important;height:auto!important;overflow:visible!important;float:none;font-size:11px;color:var(--MUT);font-weight:400;line-height:1.55}
.wp-editor.wped .wp-assignment .ant-radio-wrapper:nth-child(1)::after{content:"每篇素材只发一次，轮流分给已选账号，适合大多数情况"}
.wp-editor.wped .wp-assignment .ant-radio-wrapper:nth-child(2)::after{content:"同一篇素材在每个账号各发一次，适合矩阵号铺量"}
.wp-editor.wped .wp-assignment .ant-radio-wrapper:nth-child(1)::before{content:"推荐";position:absolute;right:9px;top:9px;font-size:9.5px;color:#8ec0ff;background:rgba(46,125,255,.2);border-radius:4px;padding:1px 5px;font-weight:600;line-height:1.4}

/* 结果行 + 分配预览 */
.wp-editor.wped [data-wped="acct"] > .wp-assignment + p.wp-hint{
  margin:12px 0 0!important;padding:9px 12px;border-radius:10px;background:rgba(46,125,255,.08);border:1px solid rgba(46,125,255,.22);
  font-size:12px!important;color:var(--DIM)!important;line-height:1.6;
}
.wped-split{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px;align-items:center}
.wped-split .wped-split-lbl{font-size:11px;color:var(--MUT);line-height:24px}
.wped-pv{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px 0 4px;border-radius:999px;background:var(--O4);border:1px solid var(--L1);font-size:11px;color:var(--MUT);white-space:nowrap}
.wped-pv .av{width:16px;height:16px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;font-size:8.5px;font-weight:800;color:#04101f}
.wped-pv b{color:var(--DIM);font-weight:600}
.wp-editor.wped [data-wped="acct"] > .wp-toolbar{display:none!important}
.wp-editor.wped [data-wped="acct"] > p.wp-hint{margin:10px 0 0!important;font-size:11px!important;color:var(--MUT)!important;line-height:1.6}

/* ---------- 第 1 步：素材 ---------- */
.wp-editor.wped [data-wped="media"]{display:grid!important;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:10px}
.wp-editor.wped [data-wped="media"] > .wp-block-title{grid-column:1;grid-row:1}
.wp-editor.wped [data-wped="media"] > .wp-block-title .wped-sub{margin-left:0}
.wp-editor.wped [data-wped="media"] > .wp-mode{grid-column:2;grid-row:1;justify-self:end;margin:0!important}
.wp-editor.wped [data-wped="media"] > .wp-media-bar{grid-column:1/-1;grid-row:2;display:flex;align-items:center;gap:8px;flex-wrap:nowrap;margin:12px 0 0}
.wp-editor.wped [data-wped="media"] > .wp-media-bar > button:first-child{
  flex:1 1 auto;min-width:0;height:44px!important;border:1px dashed var(--L3)!important;border-radius:11px!important;
  background:rgba(46,125,255,.05)!important;color:var(--T2)!important;font-size:12px!important;display:inline-flex;align-items:center;justify-content:center;
  box-shadow:none!important;padding:0 12px!important;
}
.wp-editor.wped [data-wped="media"] > .wp-media-bar > button:first-child:hover{border-color:rgba(46,125,255,.6)!important;background:rgba(46,125,255,.10)!important}
.wp-editor.wped [data-wped="media"] > .wp-media-bar > button:first-child::before{content:"＋ ";color:#8ec0ff;font-weight:600;font-size:13px}
.wp-editor.wped [data-wped="media"] > .wp-media-bar > button:first-child::after{content:"从本地选择文件";color:var(--MUT);font-size:11px;margin-left:8px;font-weight:400}
.wp-editor.wped [data-wped="media"] > .wp-media-bar > button:nth-of-type(2){height:28px!important;padding:4px 6px!important;border:0!important;background:transparent!important;box-shadow:none!important;color:var(--MUT)!important;font-size:11.5px!important;border-radius:6px!important;flex:none}
.wp-editor.wped [data-wped="media"] > .wp-media-bar > button:nth-of-type(2):hover{color:#ff9d9d!important;background:rgba(255,107,107,.8)!important}
.wp-editor.wped [data-wped="media"] > .wp-media-bar > .wp-hint{display:none!important}
.wp-editor.wped [data-wped="media"] > p.wp-hint{grid-column:1/-1;margin:10px 0 0!important;font-size:11px!important;color:var(--MUT)!important;line-height:1.6}
.wp-editor.wped [data-wped="media"] > .wp-media-list{grid-column:1/-1;display:flex;flex-direction:column;gap:6px;margin-top:10px}
.wp-editor.wped [data-wped="media"]:not(:has(.wp-media-list))::after{content:"还没有添加素材：从上方作品库勾选，或点「添加视频」从本地选择";grid-column:1/-1;padding:18px 4px 4px;text-align:center;font-size:12px;color:var(--MUT)}
.wp-editor.wped .wp-media-list > div > .wp-media-row{display:flex;align-items:center;gap:8px;height:36px;padding:0 6px 0 9px;border-radius:9px;background:var(--O4);border:1px solid var(--L1)}
.wp-editor.wped .wp-media-list > div > .wp-media-row:hover{background:var(--O7)}
.wp-editor.wped .wp-media-list .ant-tag{margin:0!important;font-size:10px!important;line-height:16px!important;padding:0 6px!important;border-radius:5px!important;flex:none;border:1px solid rgba(46,125,255,.28)!important;background:rgba(46,125,255,.18)!important;color:#8ec0ff!important}
.wp-editor.wped .wp-media-list .ant-tag.ant-tag-purple{border-color:rgba(181,140,255,.28)!important;background:rgba(181,140,255,.18)!important;color:#c9a8ff!important}
.wp-editor.wped .wp-media-list .wp-media-name{flex:1;min-width:0;font-size:12.5px!important;color:var(--T2)!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wp-editor.wped .wp-media-list .ant-btn{height:22px!important;min-width:0;padding:0 6px!important;font-size:11.5px!important;border-radius:6px!important;line-height:20px!important;color:var(--MUT)!important}
.wp-editor.wped .wp-media-list .ant-btn:hover{color:#ff9d9d!important;background:rgba(255,107,107,.1)!important}
.wp-editor.wped .wp-media-list details{margin:2px 0 0 8px}
.wp-editor.wped .wp-media-list details summary{cursor:pointer;font-size:11px;color:var(--MUT)}
.wp-editor.wped .wp-media-list .wp-media-row .ant-btn{padding:0 4px!important}

/* ---------- 第 1 步：上传与提交节奏（压成一行） ---------- */
.wp-editor.wped [data-wped="rhythm"]{
  display:flex;flex-direction:row;align-items:center;gap:10px 14px;flex-wrap:wrap;padding:11px 16px!important;
  background:rgba(10,37,66,.5)!important;border:1px solid var(--L2)!important;border-radius:12px!important;
}
.wp-editor.wped [data-wped="rhythm"] > .wp-block-title{margin:0!important;font-size:12.5px!important;color:var(--T2)!important}
.wp-editor.wped [data-wped="rhythm"] .wp-mode{margin:0!important}
.wp-editor.wped [data-wped="rhythm"] .wp-stagger{gap:8px;font-size:12px;color:var(--DIM);margin:0}
.wp-editor.wped [data-wped="rhythm"] .wp-stagger .ant-input-number{width:68px!important;height:30px!important;border-radius:8px!important;background:rgba(4,16,31,.45)!important;border:1px solid var(--L2)!important}
.wp-editor.wped [data-wped="rhythm"] .wp-stagger .ant-input-number-input{height:28px!important;color:#eaf3ff!important;font-size:12px!important;padding:0 4px!important;text-align:center}
.wp-editor.wped [data-wped="rhythm"] .wp-hint{display:none!important}
.wp-editor.wped [data-wped="rhythm"] > p.wp-hint:last-of-type{display:block!important;margin:0 0 0 auto!important;font-size:11.5px!important;color:var(--MUT)!important;line-height:1.5}

/* 分段控件（发布视频/图文、多账号并行/依次处理） */
.wp-editor.wped .wp-mode{display:inline-flex!important;padding:2px;border-radius:9px;border:1px solid var(--L2);background:var(--O4)}
.wp-editor.wped .wp-mode .ant-radio-button-wrapper{
  height:auto!important;line-height:1.4!important;padding:0!important;border:0!important;background:transparent!important;
  color:var(--MUT)!important;font-size:11.5px!important;border-radius:7px!important;margin:0;box-shadow:none!important;
}
.wp-editor.wped .wp-mode .ant-radio-button-wrapper::before{display:none!important}
.wp-editor.wped .wp-mode .ant-radio-button-wrapper > span:last-child{display:inline-block;padding:4px 11px;border-radius:7px}
.wp-editor.wped .wp-mode .ant-radio-button-wrapper-checked{color:#9cc7ff!important}
.wp-editor.wped .wp-mode .ant-radio-button-wrapper-checked > span:last-child{background:rgba(46,125,255,.24);color:#9cc7ff;font-weight:600}

/* ---------- 第 2 步：文案草稿 ---------- */
.wp-editor.wped [data-wped="copy"]{display:block}
.wp-editor.wped [data-wped="copy"] > .wp-block-title{margin-bottom:0!important}
.wp-editor.wped .wped-flabel{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:12px;color:var(--DIM);margin:14px 0 6px}
.wp-editor.wped .wped-flabel em{font-style:normal;font-size:11px;color:var(--MUT);font-weight:400}
.wp-editor.wped [data-wped="copy"] > .ant-input-affix-wrapper{width:100%;height:34px;padding:0 10px!important;border-radius:9px!important;background:rgba(4,16,31,.45)!important;border:1px solid var(--L2)!important;display:flex;align-items:center;box-shadow:none}
.wp-editor.wped [data-wped="copy"] > .ant-input-affix-wrapper .ant-input{background:transparent!important;border:0!important;padding:0!important;height:32px;color:#eaf3ff!important;font-size:12.5px!important;box-shadow:none!important}
.wp-editor.wped [data-wped="copy"] > .ant-input-affix-wrapper:focus-within{border-color:rgba(46,125,255,.6)!important;box-shadow:0 0 0 3px rgba(46,125,255,.15)!important}
.wp-editor.wped [data-wped="copy"] > .ant-input-affix-wrapper .ant-input-clear-icon{color:var(--MUT);font-size:12px}
.wp-editor.wped [data-wped="copy"] > textarea.ant-input{
  display:block;width:100%;min-height:82px;padding:9px 11px!important;border-radius:9px!important;background:rgba(4,16,31,.45)!important;
  border:1px solid var(--L2)!important;color:#eaf3ff!important;font-size:12.5px!important;line-height:1.65!important;resize:vertical;margin:0;
}
.wp-editor.wped [data-wped="copy"] > textarea.ant-input:focus{border-color:rgba(46,125,255,.6)!important;box-shadow:0 0 0 3px rgba(46,125,255,.15)!important}
.wp-editor.wped [data-wped="copy"] > .wp-sim-row{display:block;margin:0}
.wp-editor.wped [data-wped="copy"] > .wp-sim-row > span:first-child,
.wp-editor.wped [data-wped="copy"] > .wp-sim-row > a-slider,
.wp-editor.wped [data-wped="copy"] > .wp-sim-row > .wp-sim-val{display:none!important}
.wp-editor.wped [data-wped="copy"] > .wp-sim-row + .wp-hint{display:none!important}
.wped-sim-row{display:flex;align-items:center;gap:10px}
.wped-sim-row .end{font-size:10.5px;color:var(--MUT);white-space:nowrap}
.wped-range{
  -webkit-appearance:none;appearance:none;flex:1;min-width:0;height:4px;border-radius:4px;outline:none;cursor:pointer;
  background:linear-gradient(90deg,#2e7dff 0%,#2e7dff var(--wped-pct,30%),rgba(120,180,255,.18) var(--wped-pct,30%),rgba(120,180,255,.18) 100%);
}
.wped-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:15px;height:15px;border-radius:50%;background:#fff;border:3px solid #2e7dff;box-shadow:0 0 0 3px rgba(46,125,255,.18),0 2px 6px rgba(0,0,0,.4);cursor:pointer}
.wped-sim-val{width:36px;height:24px;line-height:24px;text-align:center;border-radius:7px;flex:none;background:rgba(46,125,255,.16);color:#9cc7ff;font-weight:700;font-size:12px;font-variant-numeric:tabular-nums}
.wp-editor.wped [data-wped="copy"] > .ant-space{
  display:flex!important;align-items:center!important;flex-wrap:wrap!important;gap:8px!important;margin:16px 0 0!important;
  padding:12px 14px;border:1px solid rgba(46,125,255,.28);border-radius:12px;background:linear-gradient(180deg,rgba(46,125,255,.10),rgba(46,125,255,.03));
}
.wp-editor.wped [data-wped="copy"] > .ant-space .ant-btn-primary{height:32px!important;padding:0 14px!important;font-size:12.5px!important;border-radius:8px!important;font-weight:600}
.wp-editor.wped [data-wped="copy"] > .ant-space .ant-btn-primary[disabled]{opacity:.36;box-shadow:none!important;filter:none}
.wp-editor.wped [data-wped="copy"] > .ant-space .ant-btn:not(.ant-btn-primary){height:30px!important;padding:0 8px!important;border:0!important;background:transparent!important;color:var(--DIM)!important;font-size:12px!important;box-shadow:none!important}
.wp-editor.wped [data-wped="copy"] > .ant-space .ant-btn:not(.ant-btn-primary):hover{color:#fff!important;background:var(--O7)!important}
.wp-editor.wped [data-wped="copy"] > .ant-space .ant-tag{
  margin:0 0 0 auto!important;border-radius:999px!important;padding:3px 10px!important;font-size:11px!important;line-height:1.5!important;
  color:var(--DIM)!important;background:rgba(46,125,255,.14)!important;border:1px solid rgba(46,125,255,.2)!important;
}
.wp-editor.wped [data-wped="copy"] > label.ant-checkbox-wrapper{
  display:grid!important;grid-template-columns:15px minmax(0,1fr);column-gap:9px;row-gap:1px;align-items:start;
  margin:10px 0 0!important;padding:0;font-size:12.5px;cursor:pointer;min-height:0;
}
.wp-editor.wped [data-wped="copy"] > label.ant-checkbox-wrapper > .ant-checkbox{grid-column:1;grid-row:1;margin-top:2px;top:0;align-self:start}
.wp-editor.wped [data-wped="copy"] > label.ant-checkbox-wrapper > span:last-child{grid-column:2;grid-row:1;font-size:12.5px;font-weight:500;color:var(--T2);line-height:1.5}
.wp-editor.wped [data-wped="copy"] > label.ant-checkbox-wrapper::after{display:block;grid-column:2;grid-row:2;width:auto!important;height:auto!important;overflow:visible!important;float:none;font-size:11px!important;color:var(--MUT)!important;line-height:1.5;font-weight:400}
.wp-editor.wped [data-wped="copy"] > label.ant-checkbox-wrapper:nth-of-type(1)::after{content:"已有文案的作品会保留，不会被覆盖"}
.wp-editor.wped [data-wped="copy"] > label.ant-checkbox-wrapper:nth-of-type(2)::after{content:"按素材去重生成，更省额度；取消勾选则每个账号各生成一套"}
.wp-editor.wped [data-wped="copy"] > p:not(.wp-hint){margin:10px 0 0!important;font-size:11.5px!important;color:#ffcf8a!important;line-height:1.55}
.wp-editor.wped [data-wped="copy"] > p.wp-hint{margin:12px 0 0!important;padding-top:10px;border-top:1px solid rgba(120,180,255,.12);font-size:11px!important;color:var(--MUT)!important;line-height:1.65}
.wp-editor.wped [data-wped="copy"] > p.wp-hint:first-of-type{color:var(--MUT)!important}
.wp-editor.wped [data-wped="copy"] .wped-inline-note{color:var(--MUT)}

/* 复选框 / 单选圈（全局收敛到设计稿配色） */
.wp-editor.wped .ant-checkbox-inner{width:15px!important;height:15px!important;border-radius:4px!important;border:1px solid var(--L3)!important;background:rgba(4,16,31,.35)!important}
.wp-editor.wped .ant-checkbox-checked .ant-checkbox-inner{background:var(--P)!important;border-color:var(--P)!important;box-shadow:0 0 8px rgba(46,125,255,.4)}
.wp-editor.wped .ant-checkbox-checked .ant-checkbox-inner::after{border-color:#fff!important}
.wp-editor.wped .ant-checkbox-indeterminate .ant-checkbox-inner{background:rgba(46,125,255,.35)!important;border-color:var(--P)!important}
.wp-editor.wped .ant-checkbox-indeterminate .ant-checkbox-inner::after{background:var(--P)!important}

/* ---------- 第 3 步：批量排期 ---------- */
.wp-editor.wped [data-wped="queue"]{display:flex;flex-direction:column;gap:14px;min-width:0}
.wp-editor.wped [data-wped="plan"]{
  display:flex;flex-direction:column;gap:11px;padding:14px 16px!important;margin:0;
  background:rgba(10,37,66,.62)!important;border:1px solid var(--L2)!important;border-radius:14px!important;box-shadow:0 12px 34px rgba(0,0,0,.25);
}
.wp-editor.wped [data-wped="plan"] > .wp-block-title{margin:0!important;font-size:14px!important;font-weight:600!important;color:#fff!important}
.wp-editor.wped [data-wped="plan"] > .wp-block-title .wped-sub{margin-left:10px}
.wp-editor.wped .wped-plan-modes{display:flex!important;flex-wrap:wrap;align-items:center;gap:11px!important;margin:0!important}
.wp-editor.wped .wped-plan-modes > .ant-radio-group{order:-2;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;width:100%;flex:0 0 100%}
.wp-editor.wped .wped-plan-modes .ant-radio-wrapper{
  position:relative;display:block;margin:0;padding:9px 10px 9px 32px;min-height:0;border-radius:11px;border:1px solid var(--L2);
  background:var(--O4);color:var(--T2);font-size:12.5px;line-height:1.4;white-space:normal;cursor:pointer;transition:.15s;
}
.wp-editor.wped .wped-plan-modes .ant-radio-wrapper:hover{background:var(--O7)}
.wp-editor.wped .wped-plan-modes .ant-radio-wrapper-checked{border-color:rgba(46,125,255,.55);background:rgba(46,125,255,.12);box-shadow:inset 0 0 0 1px rgba(46,125,255,.22)}
.wp-editor.wped .wped-plan-modes .ant-radio{position:absolute;left:10px;top:11px;width:5px;height:15px;margin:0;padding:0}
.wp-editor.wped .wped-plan-modes .ant-radio-inner{width:15px!important;height:15px!important;border:1.5px solid var(--L3)!important;background:rgba(4,16,31,.4)!important;border-radius:50%!important}
.wp-editor.wped .wped-plan-modes .ant-radio-checked .ant-radio-inner{border-color:#5a9dff!important}
.wp-editor.wped .wped-plan-modes .ant-radio-inner::after{width:7px!important;height:7px!important;margin-top:-3.5px!important;margin-left:-3.5px!important;background:#5a9dff!important;border-radius:50%!important;box-shadow:0 0 6px rgba(46,125,255,.6)}
.wp-editor.wped .wped-plan-modes .ant-radio-wrapper > span:last-child{display:block;font-size:12.5px;color:#fff;font-weight:600;margin-bottom:1px;line-height:1.4}
.wp-editor.wped .wped-plan-modes .ant-radio-wrapper::after{display:block;width:auto!important;height:auto!important;overflow:visible!important;float:none;font-size:11px;color:var(--MUT);line-height:1.5}
.wp-editor.wped .wped-plan-modes .ant-radio-wrapper:nth-child(1)::after{content:"不设时间，保存后按队列立刻执行"}
.wp-editor.wped .wped-plan-modes .ant-radio-wrapper:nth-child(2)::after{content:"所有待发作品都在同一时刻发布"}
.wp-editor.wped .wped-plan-modes .ant-radio-wrapper:nth-child(3)::after{content:"从首次时间起，按间隔依次排开"}
.wp-editor.wped .wped-plan-lbl{order:-1;font-size:12px;color:var(--DIM);white-space:nowrap}
.wp-editor.wped .wped-plan-modes > .ant-picker{width:196px!important;height:30px!important;padding:0 9px!important;border-radius:8px!important;background:rgba(4,16,31,.45)!important;border:1px solid var(--L2)!important;font-variant-numeric:tabular-nums}
.wp-editor.wped .wped-plan-modes > .ant-picker .ant-picker-input > input{font-size:12px!important;color:#eaf3ff!important}
.wp-editor.wped .wped-plan-ctl{display:flex!important;align-items:center;gap:8px!important;flex-wrap:wrap;margin:0!important}
.wp-editor.wped .wped-plan-ctl > .ant-input-number{width:66px!important;height:30px!important;border-radius:8px!important;background:rgba(4,16,31,.45)!important;border:1px solid var(--L2)!important}
.wp-editor.wped .wped-plan-ctl > .ant-input-number .ant-input-number-input{height:28px!important;font-size:12px!important;color:#eaf3ff!important;text-align:center;padding:0 4px!important}
.wp-editor.wped .wped-plan-ctl > span:not(.ant-popover-disabled-compatible-wrapper){font-size:12px;color:var(--DIM)}
.wp-editor.wped .wped-plan-ctl > .ant-checkbox-wrapper{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--T2);margin:0}
.wp-editor.wped .wped-plan-ctl > label.ant-checkbox-wrapper:last-of-type{margin-left:auto!important}
.wp-editor.wped .wped-plan-ctl > .ant-btn-primary{height:30px!important;padding:0 13px!important;font-size:12.5px!important;border-radius:8px!important;font-weight:600}
.wp-editor.wped [data-wped="plan"] > p.wp-hint{margin:0!important;font-size:11px!important;color:var(--MUT)!important;line-height:1.6}
.wp-editor.wped [data-wped="plan"] > p.wp-hint:first-of-type::before{content:"规则：";color:#ffcf8a;font-weight:500}

/* ---------- 第 3 步：发布清单 ---------- */
.wp-editor.wped .wp-selection{
  display:flex!important;align-items:center;gap:7px;flex-wrap:wrap;position:static!important;margin:0!important;
  padding:11px 16px!important;background:rgba(10,37,66,.62)!important;border:1px solid var(--L2)!important;border-bottom:0!important;border-radius:14px 14px 0 0!important;z-index:auto!important;
}
.wped-list-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-right:auto;min-width:0}
.wped-list-head h3{margin:0;font-size:14px;color:#fff;font-weight:600;white-space:nowrap}
.wped-pill{font-size:11px;color:var(--DIM);background:var(--O7);border:1px solid var(--L2);padding:2px 8px;border-radius:999px;white-space:nowrap;line-height:1.5}
.wped-pill b{color:#8ec0ff;font-weight:600}
.wp-editor.wped .wp-selection > span:not(.ant-popover-disabled-compatible-wrapper):not(.wped-pill){font-size:11.5px;color:var(--MUT);white-space:nowrap;margin:0 2px}
.wp-editor.wped .wp-selection > label.ant-checkbox-wrapper{display:inline-flex;align-items:center;gap:6px;margin:0;font-size:12px;color:var(--T2);white-space:nowrap}
.wp-editor.wped .wp-selection .ant-btn{height:28px!important;padding:0 10px!important;font-size:12px!important;border-radius:7px!important}
.wp-editor.wped .wp-selection .ant-btn-dangerous{color:#ff9d9d!important;border-color:rgba(255,107,107,.28)!important;background:transparent!important}
.wp-editor.wped .wp-selection .ant-btn[disabled]{opacity:.36}

.wp-editor.wped .wp-account-group{margin:0!important;border:1px solid var(--L1)!important;border-top:0!important;border-radius:0!important;background:rgba(10,37,66,.34);overflow:hidden}
.wp-editor.wped .wp-account-group.wped-grp-first{border-top:1px solid var(--L1)!important}
.wp-editor.wped .wp-account-group.wped-grp-last{border-radius:0 0 14px 14px!important;border-color:var(--L2)!important;border-top-color:var(--L1)!important}
.wp-editor.wped .wp-group-head{display:flex!important;align-items:center;gap:9px;padding:9px 16px!important;background:rgba(10,37,66,.38)!important;flex-wrap:nowrap;border-bottom:1px solid var(--L1)}
.wp-editor.wped .wp-group-head > label.ant-checkbox-wrapper{margin:0;height:20px;display:inline-flex;align-items:center;flex:none}
.wp-editor.wped .wp-group-toggle{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:0!important;border:0;background:transparent;color:var(--DIM);cursor:pointer;text-align:left}
.wp-editor.wped .wp-group-toggle::before{content:attr(data-av);width:20px;height:20px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:800;color:#04101f;background:hsl(var(--wped-av,205) 68% 62%);order:-1}
.wp-editor.wped .wp-group-toggle > span:first-child{order:-2;width:16px;font-size:11px;color:var(--MUT);flex:none;text-align:center}
.wp-editor.wped .wp-group-toggle > b{font-size:12.5px;color:#fff;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.wp-editor.wped .wp-group-toggle > span:last-child{font-size:11px;color:var(--MUT);flex:none;margin-left:2px}
.wp-editor.wped .wp-group-head > .ant-btn{height:28px!important;padding:0 10px!important;font-size:12px!important;border-radius:7px!important;margin-left:auto;flex:none}
.wp-editor.wped .wp-items{display:flex;flex-direction:column;gap:8px;padding:12px!important}
.wp-editor.wped .wp-item-card{
  display:grid;grid-template-columns:minmax(0,1fr) 172px;column-gap:12px;align-items:start;
  padding:10px 12px!important;border-radius:11px!important;background:rgba(4,16,31,.34)!important;border:1px solid var(--L1)!important;transition:border-color .12s,background .12s;
}
.wp-editor.wped .wp-item-card:hover{border-color:var(--L2)!important;background:rgba(4,16,31,.46)!important}
.wp-editor.wped .wp-item-head{grid-column:1;grid-row:1;display:flex!important;align-items:center;gap:7px;margin:0 0 6px!important;min-width:0;flex-wrap:nowrap;color:var(--DIM)}
.wp-editor.wped .wp-item-head > label.ant-checkbox-wrapper{margin:0;height:20px;display:inline-flex;align-items:center;flex:none}
.wp-editor.wped .wp-item-head .ant-tag{margin:0!important;font-size:10px!important;line-height:16px!important;padding:0 6px!important;border-radius:5px!important;flex:none;border:1px solid rgba(46,125,255,.28)!important;background:rgba(46,125,255,.18)!important;color:#8ec0ff!important}
.wp-editor.wped .wp-item-head .ant-tag.ant-tag-purple{border-color:rgba(181,140,255,.28)!important;background:rgba(181,140,255,.18)!important;color:#c9a8ff!important}
.wp-editor.wped .wp-item-head .wp-media-name{min-width:0;font-size:11.5px!important;color:var(--DIM)!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wp-editor.wped .wp-item-head > .ant-btn{margin-left:auto;flex:none;height:22px!important;line-height:20px!important;padding:0 5px!important;font-size:11.5px!important;border-radius:6px!important;color:#63c7ff!important}
.wp-editor.wped .wp-item-head > .ant-btn:hover{background:rgba(99,199,255,.10)!important;text-decoration:underline}
.wp-editor.wped .wp-item-grid{display:contents!important}
.wp-editor.wped .wp-item-grid > div:first-child{grid-column:1;grid-row:2;display:grid;grid-template-columns:38px minmax(0,1fr);column-gap:10px;row-gap:6px;align-items:start;min-width:0}
.wp-editor.wped .wped-thumb{grid-column:1;grid-row:1/span 3;width:38px;height:38px;border-radius:9px;margin-top:2px;font-size:13px;color:#bfe0ff;background:linear-gradient(135deg,rgba(46,125,255,.34),rgba(63,216,255,.14));border:1px solid rgba(120,180,255,.22);display:inline-flex;align-items:center;justify-content:center}
.wp-editor.wped .wp-item-grid > div:first-child > input.ant-input{grid-column:2;grid-row:1;height:30px!important;padding:0 9px!important;border-radius:8px!important;background:rgba(10,37,66,.62)!important;border:1px solid var(--L1)!important;color:#eaf3ff!important;font-size:12.5px!important;font-weight:500;margin:0!important;width:100%;line-height:28px}
.wp-editor.wped .wp-item-grid > div:first-child > .ant-input-textarea{grid-column:2;grid-row:2;width:100%;min-width:0}
.wp-editor.wped .wp-item-grid > div:first-child > input.ant-input:focus{border-color:rgba(46,125,255,.55)!important;box-shadow:0 0 0 2px rgba(46,125,255,.14)!important}
.wp-editor.wped .wp-item-card textarea.ant-input{display:block;width:100%;height:48px!important;min-height:48px!important;padding:6px 9px!important;border-radius:8px!important;background:rgba(10,37,66,.62)!important;border:1px solid var(--L1)!important;color:#eaf3ff!important;font-size:12.5px!important;line-height:1.55!important;resize:none!important}
.wp-editor.wped .wp-item-card textarea.ant-input:focus{border-color:rgba(46,125,255,.55)!important;box-shadow:0 0 0 2px rgba(46,125,255,.14)!important}
.wp-editor.wped .wp-item-card .ant-input-textarea-show-count::after{display:none!important}
.wp-editor.wped .wp-item-grid > .wp-stack{grid-column:2;grid-row:1/span 2;align-self:start;display:flex;flex-direction:column;gap:5px!important;min-width:0;margin-top:1px}
.wp-editor.wped .wped-side-lbl{display:block;font-size:10.5px;color:var(--MUT);margin:2px 0 0;line-height:1.2}
.wp-editor.wped .wp-item-grid .ant-select{width:100%}
.wp-editor.wped .wp-item-grid .ant-select .ant-select-selector{height:28px!important;padding:0 8px!important;border-radius:7px!important;background:rgba(4,16,31,.45)!important;border:1px solid var(--L1)!important;font-size:11.5px!important}
.wp-editor.wped .wp-item-grid .ant-select .ant-select-selection-item{line-height:26px!important;font-size:11.5px;color:var(--T2);padding-right:18px}
.wp-editor.wped .wp-item-grid .ant-select .ant-select-arrow{font-size:10px;color:var(--MUT)}
.wp-editor.wped .wp-item-grid .ant-picker{width:100%!important;height:30px!important;padding:0 8px!important;border-radius:8px!important;background:rgba(4,16,31,.45)!important;border:1px solid var(--L2)!important}
.wp-editor.wped .wp-item-grid .ant-picker input{font-size:12px!important;color:#eaf3ff!important;font-variant-numeric:tabular-nums}
.wp-editor.wped .wp-item-grid > .wp-stack > .wp-hint{display:flex;align-items:center;gap:5px;margin:1px 0 0!important;font-size:10.5px!important;color:var(--MUT)!important;line-height:1.4}
.wp-editor.wped .wp-item-grid > .wp-stack > .wp-hint::before{content:"";width:5px;height:5px;border-radius:50%;background:#3fd8ff;flex:none}
.wp-editor.wped .wp-item-card[data-wped-sched="1"] .wp-item-grid > .wp-stack > .wp-hint{color:#e8c88f!important}
.wp-editor.wped .wp-item-card[data-wped-sched="1"] .wp-item-grid > .wp-stack > .wp-hint::before{background:#ffb547}
.wp-editor.wped .wp-item-card > p{margin:8px 0 0!important;grid-column:1/-1;font-size:12px!important;color:#f87171!important;line-height:1.5}
.wp-editor.wped .wp-item-card .wp-stack > span.wp-hint{word-break:break-all}
.wp-editor.wped .wp-account-group .ant-pagination{margin:2px 0 2px!important}

/* 空态 */
.wp-editor.wped .ant-empty{display:flex;flex-direction:column;align-items:center;gap:8px;margin:0!important;padding:34px 16px 38px!important;background:rgba(10,37,66,.5)!important;border:1px solid var(--L2);border-radius:14px}
.wp-editor.wped .ant-empty .ant-empty-image{display:none}
.wp-editor.wped .ant-empty::before{content:"还没有发布清单";font-size:13.5px;color:var(--T2);font-weight:600}
.wp-editor.wped .ant-empty .ant-empty-description{margin:0!important;font-size:12px!important;color:var(--MUT)!important}
.wp-editor.wped .ant-empty .ant-empty-footer{margin-top:6px}
.wp-editor.wped .ant-empty .ant-empty-footer .ant-btn{height:32px!important;padding:0 13px!important;border-radius:8px!important;font-size:0!important}
.wp-editor.wped .ant-empty .ant-empty-footer .ant-btn > span{display:none}
.wp-editor.wped .ant-empty .ant-empty-footer .ant-btn::after{content:"回到第 1 步";font-size:12.5px}
.wp-editor.wped.wped-noitems [data-wped="plan"],
.wp-editor.wped.wped-noitems [data-wped="bulk"]{display:none!important}
.wp-editor.wped [data-wped-hide]{display:none!important}

/* ---------- 页脚操作条 ---------- */
#wped-foot{align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:2px;display:flex}
#wped-foot .sf-left{font-size:11.5px;color:var(--MUT);display:flex;flex-direction:column;gap:3px;line-height:1.55}
#wped-foot .sf-left b{color:var(--DIM);font-weight:500}
#wped-foot .sf-right{display:flex;align-items:center;gap:8px;margin-left:auto}
.wped-btn{height:32px;padding:0 13px;border-radius:8px;border:1px solid var(--L3);background:rgba(10,37,66,.55);color:var(--T2);font-size:12.5px;display:inline-flex;align-items:center;gap:5px;cursor:pointer;transition:.15s;white-space:nowrap;font-family:inherit;line-height:1}
.wped-btn:hover{background:var(--O12)}
.wped-btn.primary{background:linear-gradient(180deg,#3d8bff,#2e7dff);border-color:rgba(120,180,255,.5);color:#fff;font-weight:600;box-shadow:0 4px 14px rgba(46,125,255,.35)}
.wped-btn.primary:hover{filter:brightness(1.08)}
.wped-btn.lg{height:36px;padding:0 16px;font-size:13px;border-radius:9px}
.wped-btn[disabled]{opacity:.36;cursor:not-allowed;box-shadow:none;filter:none}
.wped-linkbtn{border:0;background:transparent;color:#9cc7ff;font-size:12.5px;display:inline-flex;align-items:center;gap:5px;padding:6px 8px;border-radius:8px;cursor:pointer;font-family:inherit;line-height:1.4}
.wped-linkbtn:hover{background:rgba(46,125,255,.12);color:#c4ddff}

/* ---------- 第 1 步：视频创作 · 我的作品（自动收录，勾选即下载入库） ---------- */
.wp-editor.wped [data-wped="media"] > .wped-lib{grid-column:1/-1;grid-row:3;margin-top:12px;padding:10px 10px 9px;border:1px solid var(--L1);border-radius:12px;background:rgba(4,16,31,.34)}
.wped-lib-head{display:flex;align-items:center;gap:8px;min-height:24px}
.wped-lib-head .ttl{display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:600;color:#dcebff;letter-spacing:.01em;white-space:nowrap;flex:none}
.wped-lib-head .ttl .dot{width:6px;height:6px;border-radius:50%;background:#49e0a0;box-shadow:0 0 0 3px rgba(73,224,160,.16);flex:none}
.wped-lib-head .cnt{font-size:11px;color:var(--MUT);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.wped-lib-head .grow{flex:1 1 auto}
.wped-lib-head .src{font-size:10px;color:#8ec0ff;background:rgba(46,125,255,.14);border:1px solid rgba(46,125,255,.24);border-radius:999px;padding:1px 7px;line-height:16px;white-space:nowrap;flex:none}
.wped-lib-refresh{flex:none;height:24px;padding:0 9px;border-radius:7px;border:1px solid var(--L2);background:var(--O7);color:var(--T2);font-size:11.5px;font-family:inherit;cursor:pointer;display:inline-flex;align-items:center;gap:4px;line-height:1}
.wped-lib-refresh:hover{background:var(--O12);border-color:var(--L3);color:#fff}
.wped-lib-refresh[disabled]{opacity:.55;cursor:default}
.wped-lib-refresh.spin::before{content:"";width:10px;height:10px;border-radius:50%;border:1.5px solid rgba(142,192,255,.35);border-top-color:#8ec0ff;animation:wped-spin .8s linear infinite}
@keyframes wped-spin{to{transform:rotate(360deg)}}
.wped-lib-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:7px;margin-top:9px;max-height:230px;overflow:auto;padding-right:2px}
.wped-lib-grid::-webkit-scrollbar{width:6px}
.wped-lib-grid::-webkit-scrollbar-thumb{background:var(--L2);border-radius:3px}
.wped-work{display:flex;align-items:center;gap:8px;min-width:0;padding:6px 8px 6px 6px;border-radius:9px;border:1px solid var(--L1);background:rgba(10,37,66,.5);color:var(--T2);text-align:left;font-family:inherit;cursor:pointer;transition:border-color .15s,background .15s;position:relative}
.wped-work:hover{border-color:var(--L3);background:rgba(16,48,86,.62)}
.wped-work .thumb{position:relative;width:64px;height:46px;border-radius:7px;overflow:hidden;flex:none;background:linear-gradient(135deg,#123a63,#0a2340);display:flex;align-items:center;justify-content:center}
.wped-work .thumb video{width:100%;height:100%;object-fit:cover;display:block;background:#04101f;pointer-events:none}
.wped-work .thumb .ph{position:absolute;inset:0;display:none;align-items:center;justify-content:center;color:rgba(142,192,255,.8);font-size:14px;background:linear-gradient(135deg,rgba(46,125,255,.16),rgba(4,16,31,.1))}
.wped-work .thumb.noimg video{display:none}
.wped-work .thumb.noimg .ph{display:flex}
.wped-work .info{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px;padding-right:20px}
.wped-work .info b{font-size:12px;font-weight:600;color:#eaf3ff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.3}
.wped-work .info em{font-style:normal;font-size:10.5px;color:var(--MUT);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.35}
.wped-work .info em i{font-style:normal;color:#7be8b6}
.wped-work .ck{position:absolute;right:7px;top:50%;transform:translateY(-50%);width:18px;height:18px;border-radius:50%;border:1px solid var(--L3);background:rgba(4,16,31,.5);display:inline-flex;align-items:center;justify-content:center;font-size:10px;line-height:1;color:transparent;box-sizing:border-box}
.wped-work.on{border-color:rgba(46,125,255,.62);background:rgba(46,125,255,.13)}
.wped-work.added{border-color:rgba(54,190,130,.55);background:rgba(47,158,110,.12)}
.wped-work.added .ck{background:#2f9e6e;border-color:#54d39c;color:#fff}
.wped-work.dling{cursor:progress}
.wped-work.dling .ck{border-color:rgba(142,192,255,.28);border-top-color:#8ec0ff;animation:wped-spin .8s linear infinite}
.wped-work.err{border-color:rgba(255,107,107,.5);background:rgba(255,107,107,.06)}
.wped-work.err .info em{color:#ff9d9d}
.wped-lib-state{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:9px;padding:11px 10px;border-radius:9px;background:rgba(4,16,31,.4);border:1px dashed var(--L1);font-size:11.5px;color:var(--MUT);line-height:1.6}
.wped-lib-state.err{color:#ffb3b3;border-color:rgba(255,107,107,.32);background:rgba(255,107,107,.06)}
.wped-lib-state button{height:24px;padding:0 9px;border-radius:7px;border:1px solid var(--L2);background:var(--O7);color:var(--T2);font-size:11px;font-family:inherit;cursor:pointer;line-height:1}
.wped-lib-state button:hover{background:var(--O12);color:#fff}
.wped-lib-state .go{color:#8ec0ff;background:transparent;border:0;padding:0 2px;height:auto;font-size:11.5px}
.wped-lib-foot{margin-top:8px;font-size:10.5px;color:var(--MUT);line-height:1.55;display:flex;align-items:flex-start;gap:5px}
.wped-lib-foot::before{content:"ⓘ";color:#8ec0ff;font-size:11px;flex:none;line-height:1.5}

/* 窄屏兜底（主区 < 约 700px 时才拆两列，之前 1040 就拆，桌面小窗两侧一列会显得又窄又高） */
@media (max-width:980px){
  .wp-editor.wped.wped-step-1 .wp-setup-grid{grid-template-columns:minmax(0,1fr)}
  .wp-editor.wped .wped-plan-modes > .ant-radio-group{grid-template-columns:1fr}
  .wp-editor.wped .wp-assignment{grid-template-columns:1fr}
}
`;

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = CSS;
    (document.body || document.documentElement).appendChild(st);
  }

  /* ============================== 状态与小工具 ============================== */
  var S = { step: 1, sim: 30, lastNativeSim: null, root: null, simBound: false };
  var HUE = [194, 38, 258, 158, 356, 214, 276, 48, 120, 320];

  /* 「视频创作 · 我的作品」作品库：只在桌面壳里可用（window.__desktopShell.viewInvoke） */
  var LIB = {
    available: !!(window.__desktopShell && typeof window.__desktopShell.viewInvoke === "function"),
    items: null,       // null = 还没加载过
    loaded: false,
    loading: false,
    error: "",
    needLogin: false,
    lastLoadAt: 0,
    rev: 0,            // 列表数据版本；变了才重建卡片
    renderedRev: -1,
    state: {},         // workId -> { phase: idle|downloading|adding|added|error, file, fileName, error }
    pendingFiles: [],  // 等原生 pick-work-publish-media 来取的已下载文件
  };

  function $(sel, r) { return (r || document).querySelector(sel); }
  function $$(sel, r) { return Array.prototype.slice.call((r || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function hueOf(str) {
    var h = 0, s = String(str || "");
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return HUE[h % HUE.length];
  }
  function parseAcct(label) {
    var s = String(label || "");
    var parts = s.split("·");
    var name = (parts[0] || s).trim();
    var nick = (parts[1] || "").trim();
    var av = (nick || name || "?").charAt(0);
    return { label: s, name: name, nick: nick, av: av, hue: hueOf(s) };
  }
  function setText(el, s) { if (el && el.textContent !== s) el.textContent = s; }
  function setAttr(el, name, val) { if (el && el.getAttribute(name) !== val) el.setAttribute(name, val); }

  /* ============================== 结构：标记 + 注入壳 ============================== */
  function ensureStepper(root) {
    var el = $("#wped-stepper", root);
    if (el) return el;
    el = document.createElement("div");
    el.id = "wped-stepper";
    el.setAttribute("role", "tablist");
    el.innerHTML =
      '<button type="button" class="wped-step on" data-wped-step="1" role="tab"><span class="sn">1</span><span class="st"><b>账号与素材</b><em data-wped-em="1">0 个账号 · 0 篇素材</em></span></button>' +
      '<span class="wped-step-line"></span>' +
      '<button type="button" class="wped-step" data-wped-step="2" role="tab"><span class="sn">2</span><span class="st"><b>文案草稿</b><em data-wped-em="2">按主题批量生成标题与描述</em></span></button>' +
      '<span class="wped-step-line"></span>' +
      '<button type="button" class="wped-step" data-wped-step="3" role="tab"><span class="sn">3</span><span class="st"><b>排期与确认</b><em data-wped-em="3">还没有发布清单</em></span></button>';
    root.appendChild(el);
    return el;
  }
  function ensureFoot(root) {
    var el = $("#wped-foot", root);
    if (el) return el;
    el = document.createElement("div");
    el.id = "wped-foot";
    root.appendChild(el);
    return el;
  }

  function tagSection(sec, role) {
    if (!sec) return;
    if (sec.getAttribute("data-wped") !== role) sec.setAttribute("data-wped", role);
  }

  function decorateTemplates(root) {
    /* 原生 details 即弹层，无需干预；仅确保点击外部时收起 */
  }

  function decorateAcct(root) {
    var sec = $('[data-wped="acct"]', root);
    if (!sec) return;
    var title = $(":scope > .wp-block-title", sec);
    if (title && !$(".wped-sub", title)) {
      var sp = document.createElement("span");
      sp.className = "wped-sub";
      title.appendChild(sp);
    }
    /* 未选账号时的引导条：紧贴原生下拉后面、用负 margin 顶在它同一位置；
       自身 pointer-events:none，点击仍然落到下面的原生下拉上，直接展开账号列表 */
    var sel = $(":scope > .ant-select-multiple", sec);
    if (sel && !(sel.nextElementSibling && sel.nextElementSibling.classList.contains("wped-acct-cta"))) {
      var old = $(":scope > .wped-acct-cta", sec);
      if (old && old.parentNode) old.parentNode.removeChild(old);
      var cta = document.createElement("button");
      cta.type = "button";
      cta.className = "wped-acct-cta";
      cta.tabIndex = -1;
      cta.setAttribute("aria-hidden", "true");
      cta.innerHTML = '<span class="t">还没选发布账号，点这里添加</span><span class="b">＋ 添加账号</span>';
      sel.parentNode.insertBefore(cta, sel.nextSibling);
    }
  }
  function decorateMedia(root) {
    var sec = $('[data-wped="media"]', root);
    if (!sec) return;
    var title = $(":scope > .wp-block-title", sec);
    if (title && !$(".wped-sub", title)) {
      var sp = document.createElement("span");
      sp.className = "wped-sub";
      title.appendChild(sp);
    }
    ensureLib(root);
  }

  /* ============================== 作品库：视频创作 · 我的作品 ============================== */
  /* 自建平台登录态：AI 创作平台 iframe 与主页面同源，令牌存 localStorage["platform_token_v1"]；机器码由桌面壳注入 */
  function platformAuthPayload() {
    var token = "", machine = "";
    try { token = localStorage.getItem("platform_token_v1") || ""; } catch (e) { /* ignore */ }
    try {
      var ds = window.__desktopShell;
      machine = (ds && ds.machineCode) || (window.__platformMachine && window.__platformMachine()) || "";
    } catch (e) { /* ignore */ }
    return { platformToken: token, machineCode: String(machine || "") };
  }

  function libViewInvoke(channel, payload) {
    try {
      var ds = window.__desktopShell;
      if (!ds || typeof ds.viewInvoke !== "function") return Promise.resolve({ success: false, error: "仅桌面端可用" });
      return Promise.resolve(ds.viewInvoke(channel, JSON.stringify(payload || {}))).then(function (r) {
        if (typeof r === "string") { try { return JSON.parse(r); } catch (e) { return { success: false, error: r }; } }
        return r || { success: false, error: "桌面端没有返回数据" };
      }, function (e) { return { success: false, error: String((e && e.message) || e || "桌面端调用失败") }; });
    } catch (e) {
      return Promise.resolve({ success: false, error: String((e && e.message) || e) });
    }
  }

  function fmtWorkTime(s) {
    var d = new Date(s || "");
    if (isNaN(d.getTime())) return "";
    function p(n) { return n < 10 ? "0" + n : "" + n; }
    return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  function nativeMediaRows(root) {
    return $$('[data-wped="media"] .wp-media-list > div', root || document);
  }
  function nativeMediaRowByName(root, fileName) {
    if (!fileName) return null;
    var rows = nativeMediaRows(root);
    for (var i = 0; i < rows.length; i++) {
      var nm = $(".wp-media-name", rows[i]);
      if (nm && String(nm.textContent || "").indexOf(fileName) >= 0) return rows[i];
    }
    return null;
  }

  function loadWorks(manual) {
    if (!LIB.available || LIB.loading) return;
    LIB.loading = true;
    if (manual) { LIB.error = ""; LIB.needLogin = false; }
    updateLib();
    libViewInvoke("ggai-my-works", platformAuthPayload()).then(function (res) {
      LIB.loading = false;
      LIB.lastLoadAt = Date.now();
      if (res && res.success) {
        LIB.items = Array.isArray(res.items) ? res.items : [];
        LIB.loaded = true;
        LIB.error = "";
        LIB.needLogin = false;
        LIB.items.forEach(function (w) {
          if (w.downloaded && w.file) {
            var st = LIB.state[w.id] || (LIB.state[w.id] = { phase: "idle" });
            st.file = w.file;
            st.fileName = w.file.fileName;
          }
        });
      } else {
        LIB.error = (res && res.error) || "读取作品失败，请稍后重试";
        LIB.needLogin = !!(res && res.needLogin);
        if (!LIB.loaded) LIB.items = [];
      }
      LIB.rev++;
      updateLib();
    });
  }

  function workCardHtml(w) {
    var hasUrl = !!w.url;
    var src = hasUrl ? (w.url + (w.url.indexOf("#") >= 0 ? "" : "#t=0.5")) : "";
    return '<button type="button" class="wped-work" data-wped-work="' + esc(w.id) + '">' +
      '<span class="thumb' + (hasUrl ? "" : " noimg") + '">' +
      (hasUrl ? '<video src="' + esc(src) + '" preload="metadata" muted playsinline></video>' : "") +
      '<span class="ph">▶</span></span>' +
      '<span class="info"><b>' + esc(w.title || "视频作品") + '</b><em></em></span>' +
      '<span class="ck">✓</span></button>';
  }

  function ensureLib(root) {
    if (!LIB.available) return;
    var sec = $('[data-wped="media"]', root);
    if (!sec) return;
    var el = $(":scope > .wped-lib", sec);
    if (!el) {
      el = document.createElement("div");
      el.className = "wped-lib";
      el.innerHTML =
        '<div class="wped-lib-head"><span class="ttl"><i class="dot"></i>视频创作 · 我的作品</span>' +
        '<span class="cnt" data-wped-lib-cnt></span><span class="grow"></span>' +
        '<span class="src">自动同步</span>' +
        '<button type="button" class="wped-lib-refresh" data-wped-lib-act="refresh">刷新</button></div>' +
        '<div class="wped-lib-body" data-wped-lib-body></div>' +
        '<div class="wped-lib-foot">勾选后自动下载到本地作品库并加入下方素材；云端作品仅保留 7 天，建议及时保存</div>';
      var bar = $(":scope > .wp-media-bar", sec);
      if (bar && bar.parentNode === sec) sec.insertBefore(el, bar.nextSibling);
      else sec.appendChild(el);
      el.addEventListener("click", function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        var act = t.closest("[data-wped-lib-act]");
        if (act) {
          var a = act.getAttribute("data-wped-lib-act");
          if (a === "refresh" || a === "retry") loadWorks(true);
          return;
        }
        var card = t.closest("[data-wped-work]");
        if (card) pickWork(S.root, card.getAttribute("data-wped-work"));
      });
      /* 预览视频加载失败（跨域/链接过期）就退回占位图标，不影响勾选 */
      el.addEventListener("error", function (e) {
        var v = e.target;
        if (v && v.tagName === "VIDEO") {
          var th = v.parentNode;
          if (th && th.classList) th.classList.add("noimg");
        }
      }, true);
      LIB.renderedRev = -1;
    }
    if (!LIB.loading && ((!LIB.loaded && !LIB.error) || (LIB.loaded && Date.now() - LIB.lastLoadAt > 60000))) {
      loadWorks(false);
    }
    updateLib();
  }

  function pickWork(root, id) {
    if (!root || !LIB.available) return;
    var w = null;
    for (var i = 0; i < (LIB.items || []).length; i++) if (LIB.items[i].id === id) { w = LIB.items[i]; break; }
    if (!w) return;
    var st = LIB.state[id] || (LIB.state[id] = { phase: "idle" });
    var fname = st.fileName || (st.file && st.file.fileName) || "";
    var row = nativeMediaRowByName(root, fname);
    if (st.phase === "added" || row) {
      /* 再点一次 = 取消：从原生「素材列表」里把这一行移除 */
      row = row || nativeMediaRowByName(root, fname);
      if (!row) {
        var guess = String(w.title || "视频作品") + "_" + String(w.id || "").replace(/[^\w]/g, "").slice(-6);
        row = nativeMediaRowByName(root, guess);
      }
      if (row) {
        var rm = $(".ant-btn", row);
        if (rm) rm.click();
      }
      st.phase = "idle";
      window.setTimeout(function () { syncUI(); }, 60);
      updateLib();
      return;
    }
    if (st.phase === "downloading" || st.phase === "adding") return;
    if (!w.url && !w.id) { st.phase = "error"; st.error = "这个作品没有可下载的成片地址"; updateLib(); return; }
    st.phase = "downloading";
    st.error = "";
    updateLib();
    var dlPayload = platformAuthPayload();
    dlPayload.task = { id: w.id, url: w.url, title: w.title, modelName: w.modelName, createdAt: w.createdAt, platform: !!w.platform };
    libViewInvoke("ggai-download-work", dlPayload).then(function (res) {
      if (!(res && res.success && res.file && res.file.filePath)) {
        st.phase = "error";
        st.error = (res && res.error) || "下载失败，点此重试";
        if (res && res.needLogin) { LIB.needLogin = true; LIB.error = res.error || "AI平台 未登录"; LIB.rev++; }
        updateLib();
        return;
      }
      st.file = res.file;
      st.fileName = res.file.fileName;
      /* 交给原生的 pick-work-publish-media：点原生「添加视频」按钮，包装器会把排队文件直接返回给 Vue push 进 mediaList */
      LIB.pendingFiles.push(res.file);
      var btn = $('[data-wped="media"] > .wp-media-bar > button', S.root || root);
      if (!btn || btn.disabled) {
        var idx = LIB.pendingFiles.indexOf(res.file);
        if (idx >= 0) LIB.pendingFiles.splice(idx, 1);
        st.phase = "error";
        st.error = "当前不能添加素材（账号或任务已锁定）";
        updateLib();
        return;
      }
      st.phase = "adding";
      btn.click();
      window.setTimeout(function () {
        var i2 = LIB.pendingFiles.indexOf(res.file);
        if (i2 >= 0) LIB.pendingFiles.splice(i2, 1);
      }, 1500);
      updateLib();
      var tries = 0;
      (function tick() {
        tries++;
        var cur = S.root;
        if (cur && nativeMediaRowByName(cur, st.fileName)) { st.phase = "added"; updateLib(); return; }
        if (tries < 40) { window.setTimeout(tick, 80); return; }
        st.phase = "error";
        st.error = "没有加入素材列表，请点「添加视频」重试";
        updateLib();
      })();
    });
  }

  function updateLib() {
    var root = S.root;
    if (!root || !LIB.available) return;
    var sec = $('[data-wped="media"]', root);
    if (!sec) return;
    var el = $(":scope > .wped-lib", sec);
    if (!el) return;
    var body = $("[data-wped-lib-body]", el);
    if (!body) return;

    var hasItems = !!(LIB.items && LIB.items.length);
    var showState = (LIB.loading && !LIB.loaded) || (!hasItems && (LIB.error || LIB.loaded || LIB.loading));
    if (LIB.renderedRev !== LIB.rev || (showState && !$(".wped-lib-state", body))) {
      LIB.renderedRev = LIB.rev;
      if (LIB.loading && !LIB.loaded) {
        body.innerHTML = '<div class="wped-lib-state">正在读取AI平台「视频创作 · 我的作品」…</div>';
      } else if (!hasItems && LIB.error) {
        body.innerHTML = '<div class="wped-lib-state err"><span>' + esc(LIB.error) + '</span>' +
          '<button type="button" data-wped-lib-act="retry">重试</button></div>';
      } else if (!hasItems && LIB.loaded) {
        body.innerHTML = '<div class="wped-lib-state"><span>视频创作里还没有已完成的视频作品；生成完成后会自动出现在这里，也可以直接从本地添加素材。</span>' +
          '<button type="button" data-wped-lib-act="retry">刷新</button></div>';
      } else if (hasItems) {
        body.innerHTML = '<div class="wped-lib-grid">' + LIB.items.map(workCardHtml).join("") + '</div>';
      } else {
        body.innerHTML = "";
      }
    } else if (hasItems && !$(".wped-lib-grid", body)) {
      body.innerHTML = '<div class="wped-lib-grid">' + LIB.items.map(workCardHtml).join("") + '</div>';
    }

    var addedCount = 0;
    var cards = $$(".wped-work", body);
    if (hasItems) {
      LIB.items.forEach(function (w, i) {
        var st = LIB.state[w.id] || (LIB.state[w.id] = { phase: "idle" });
        var fname = st.fileName || (st.file && st.file.fileName) || "";
        var row = nativeMediaRowByName(root, fname);
        if (row) {
          if (st.phase !== "added") st.phase = "added";
        } else if (st.phase === "added") {
          st.phase = "idle"; /* 用户在原生素材列表里点「移除」了 */
        }
        if (st.phase === "added") addedCount++;
        var card = cards[i];
        if (!card) return;
        var cls = "wped-work" +
          ((st.phase === "downloading" || st.phase === "adding") ? " dling" : "") +
          (st.phase === "added" ? " added on" : "") +
          (st.phase === "error" ? " err" : "");
        if (card.className !== cls) card.className = cls;
        var timeText = fmtWorkTime(w.createdAt || w.completedAt);
        var emHtml;
        if (st.phase === "downloading") emHtml = (timeText ? timeText + " · " : "") + "下载中…";
        else if (st.phase === "adding") emHtml = (timeText ? timeText + " · " : "") + "正在加入素材…";
        else if (st.phase === "added") emHtml = (timeText ? timeText + " · " : "") + "<i>已加入下方素材</i>";
        else if (st.phase === "error") emHtml = esc(st.error || "下载失败，点此重试");
        else if (w.downloaded || st.file) emHtml = (timeText ? timeText + " · " : "") + "已下载到本地 · 点击加入";
        else emHtml = (timeText ? timeText + " · " : "") + "点击下载并加入";
        if (card.__wpedEm !== emHtml) {
          var em = $(".info em", card);
          if (em) em.innerHTML = emHtml;
          card.__wpedEm = emHtml;
        }
        var b = $(".info b", card);
        var titleText = w.title || "视频作品";
        if (b && b.textContent !== titleText) b.textContent = titleText;
      });
    }

    var cnt = $("[data-wped-lib-cnt]", el);
    var cntText;
    if (LIB.loading) cntText = LIB.loaded ? "正在刷新…" : "正在同步…";
    else if (LIB.error && hasItems) cntText = "刷新失败，显示上次结果";
    else if (hasItems) cntText = "共 " + LIB.items.length + " 个已完成作品 · 已加入 " + addedCount + " 个";
    else cntText = "";
    setText(cnt, cntText);

    var rb = $(".wped-lib-refresh", el);
    if (rb) {
      var dis = LIB.loading;
      if (rb.disabled !== dis) rb.disabled = dis;
      if (rb.classList.contains("spin") !== dis) rb.classList.toggle("spin", dis);
    }
  }

  /* 原生效果：把下载好的作品直接塞进原生的 pick-work-publish-media 返回结果。
     Vue 的 _e() 拿到 {success, files} 后会 origin push 进 model.mediaList，素材行、排期、保存都沿用原生逻辑。 */

  function ensureCopyShell(root) {
    var sec = $('[data-wped="copy"]', root);
    if (!sec) return;
    var title = $(":scope > .wp-block-title", sec);
    if (title && !$(".wped-sub", title)) {
      var sp = document.createElement("span");
      sp.className = "wped-sub";
      sp.textContent = "围绕同一个主题，生成多套有差异的标题与描述";
      title.appendChild(sp);
    }
    if (!$(".wped-flabel", sec)) {
      var titleWrap = $(":scope > .ant-input-affix-wrapper", sec);
      var descTa = $(":scope > textarea.ant-input", sec);
      var simRow = $(":scope > .wp-sim-row", sec);
      function mkLabel(name, cntKey, right) {
        var d = document.createElement("div");
        d.className = "wped-flabel";
        d.innerHTML = "<span>" + esc(name) + "</span><em" + (cntKey ? ' data-wped-cnt="' + cntKey + '"' : "") + ">" + esc(right || "") + "</em>";
        return d;
      }
      if (titleWrap && titleWrap.parentNode === sec) sec.insertBefore(mkLabel("生成主题", "title", "0 / 30"), titleWrap);
      if (descTa && descTa.parentNode === sec) sec.insertBefore(mkLabel("生成要求", "desc", "0 / 1000"), descTa);
      if (simRow && simRow.parentNode === sec) sec.insertBefore(mkLabel("文案差异度", "", "越高，标题与角度越多，始终围绕同一主题"), simRow);
    }
    var hints = $$(":scope > p.wp-hint", sec);
    if (hints.length >= 2) {
      hints[1].setAttribute("data-wped-hide", "1");
      if (!$(".wped-inline-note", hints[0])) {
        var note = document.createElement("span");
        note.className = "wped-inline-note";
        note.textContent = " 不用 AI 也可以直接保存，系统会按账号、素材和草稿自动建好队列。";
        hints[0].appendChild(note);
      }
    }
    if (!$(".wped-sim", sec)) {
      var row = $(":scope > .wp-sim-row", sec);
      if (row) {
        var box = document.createElement("div");
        box.className = "wped-sim";
        box.innerHTML = '<div class="wped-sim-row"><span class="end">更统一</span><input type="range" class="wped-range" min="0" max="100" step="1" aria-label="文案差异度" value="' + S.sim + '"><span class="end">更多样</span><b class="wped-sim-val" data-wped-simval>' + S.sim + "</b></div>";
        row.appendChild(box);
      }
    }
  }

  function ensurePlanShell(root) {
    var plan = $('[data-wped="plan"]', root);
    if (!plan) return;
    var title = $(":scope > .wp-block-title", plan);
    if (title && !$(".wped-sub", title)) {
      var sp = document.createElement("span");
      sp.className = "wped-sub";
      sp.textContent = "先给待发作品统一设时间，再在下方清单逐条微调";
      title.appendChild(sp);
    }
    var bars = $$(":scope > .wp-toolbar", plan);
    if (bars[0]) {
      bars[0].classList.add("wped-plan-modes");
      if (!$(".wped-plan-lbl", bars[0])) {
        var lbl = document.createElement("span");
        lbl.className = "wped-plan-lbl";
        lbl.textContent = "发布时间";
        bars[0].appendChild(lbl);
      }
    }
    if (bars[1]) bars[1].classList.add("wped-plan-ctl");
  }

  function ensureBulkShell(root) {
    var bulk = $('[data-wped="bulk"]', root);
    if (!bulk) return;
    if (!$(".wped-list-head", bulk)) {
      var hd = document.createElement("div");
      hd.className = "wped-list-head";
      hd.innerHTML = '<h3>发布清单</h3><span class="wped-pill"><b data-wped-pill="items">0</b> 条待发</span><span class="wped-pill"><b data-wped-pill="groups">0</b> 个账号</span>';
      bulk.insertBefore(hd, bulk.firstChild);
    }
    /* 第 3 步按设计稿不再重复放 AI 入口（统一收到第 2 步） */
    $$(":scope > .ant-btn", bulk).forEach(function (b) {
      if (!b.closest(".ant-popconfirm, .ant-popover-disabled-compatible-wrapper") && (b.textContent || "").trim() === "AI 文案") b.setAttribute("data-wped-hide", "1");
    });
    $$(":scope > label.ant-checkbox-wrapper", bulk).forEach(function (l) {
      if ((l.textContent || "").trim() === "只填空文案") l.setAttribute("data-wped-hide", "1");
    });
  }

  function ensureSplitSlot(root) {
    var sec = $('[data-wped="acct"]', root);
    if (!sec) return null;
    var slot = $(".wped-split", sec);
    if (slot && slot.parentNode === sec) return slot;
    slot = document.createElement("div");
    slot.className = "wped-split";
    var p = $(":scope > .wp-assignment + p.wp-hint", sec);
    if (p && p.parentNode === sec) sec.insertBefore(slot, p.nextSibling);
    else sec.appendChild(slot);
    return slot;
  }

  function decorateTree(root) {
    /* 账号组：头像字 + 色调 + 首尾圆角 */
    var pane = $('[data-wped="queue"]', root);
    if (pane) {
      var groups = $$(":scope > .wp-account-group", pane);
      groups.forEach(function (g, i) {
        g.classList.toggle("wped-grp-first", i === 0);
        g.classList.toggle("wped-grp-last", i === groups.length - 1);
        var tg = $(".wp-group-toggle", g);
        var b = tg && $("b", tg);
        if (tg && b) {
          var info = parseAcct(b.textContent);
          setAttr(tg, "data-av", info.av);
          var h = String(info.hue);
          if (tg.style.getPropertyValue("--wped-av") !== h) tg.style.setProperty("--wped-av", h);
        }
      });
      /* 条目：缩略图 + 右列标签 */
      $$(".wp-item-card", pane).forEach(function (card) {
        var headTag = $(".wp-item-head .ant-tag", card);
        var isImg = headTag && /图文|图片/.test(headTag.textContent || "");
        var main = $(".wp-item-grid > div:first-child", card);
        if (main && !$(".wped-thumb", main)) {
          var th = document.createElement("span");
          th.className = "wped-thumb";
          th.textContent = isImg ? "图" : "▶";
          main.insertBefore(th, main.firstChild);
        }
        var stack = $(".wp-item-grid > .wp-stack", card);
        if (stack) {
          var sel = $(":scope > .ant-select", stack);
          var pk = $(":scope > .ant-picker", stack);
          if (sel && !sel.previousElementSibling) {
            var l1 = document.createElement("label");
            l1.className = "wped-side-lbl";
            l1.textContent = "发布账号";
            stack.insertBefore(l1, sel);
          }
          if (pk && !(pk.previousElementSibling && pk.previousElementSibling.classList.contains("wped-side-lbl"))) {
            var l2 = document.createElement("label");
            l2.className = "wped-side-lbl";
            l2.textContent = "发布时间";
            stack.insertBefore(l2, pk);
          }
          var pkInput = pk && $("input", pk);
          var sched = pkInput && String(pkInput.value || "").trim() ? "1" : "0";
          setAttr(card, "data-wped-sched", sched);
        }
      });
      $$(".wp-group-toggle", pane).forEach(function (tg) { /* 折叠箭头由原生切换 */ });
    }
    /* 账号 chip 头像 */
    var acctSel = $('[data-wped="acct"] .ant-select-multiple', root);
    if (acctSel) {
      $$(".ant-select-selection-item", acctSel).forEach(function (chip) {
        if (chip.getAttribute("data-av")) return;
        var info = parseAcct(chip.getAttribute("title") || chip.textContent || "");
        chip.setAttribute("data-av", info.av);
        chip.style.setProperty("--wped-av", String(info.hue));
      });
    }
  }

  function initRoot(root) {
    injectStyle();
    root.classList.add("wped");
    root.classList.remove("wped-step-1", "wped-step-2", "wped-step-3");
    root.classList.add("wped-step-" + S.step);

    /* 角色标记 */
    var tabs = $(":scope > a-tabs", root);
    if (tabs) {
      var panes = $$(":scope > a-tab-pane", tabs);
      var mat = panes[0], queue = panes[1];
      if (mat) {
        mat.setAttribute("data-wped", "materials");
        var grid = $(".wp-setup-grid", mat);
        if (grid) {
          var stacks = $$(":scope > .wp-stack", grid);
          if (stacks[0]) {
            var a = $$(":scope > section", stacks[0]);
            tagSection(a[0], "acct"); tagSection(a[1], "media");
          }
          if (stacks[1]) {
            var b = $$(":scope > section", stacks[1]);
            tagSection(b[0], "copy"); tagSection(b[1], "rhythm");
          }
        }
      }
      if (queue) {
        queue.setAttribute("data-wped", "queue");
        var plan = $(":scope > .wp-plan", queue); tagSection(plan, "plan");
        var bulk = $(":scope > .wp-selection", queue); tagSection(bulk, "bulk");
        var empty = $(":scope > .ant-empty", queue); tagSection(empty, "empty");
      }
    }

    /* 头部统计 */
    var overview = $(":scope > .wp-overview", root);
    if (overview && !$(".wped-stats", overview)) {
      var stats = document.createElement("div");
      stats.className = "wped-stats";
      stats.innerHTML = '<span><b data-wped-st="acct">0</b> 个账号</span><i></i><span><b data-wped-st="media">0</b> 篇素材</span><i></i><span class="hl"><b data-wped-st="items">0</b> 条待发</span>';
      overview.appendChild(stats);
    }

    ensureStepper(root);
    ensureFoot(root);

    decorateTemplates(root);
    decorateAcct(root);
    decorateMedia(root);
    ensureCopyShell(root);
    ensurePlanShell(root);
    ensureBulkShell(root);
    ensureSplitSlot(root);

    renderFoot(root);
    syncUI();
  }

  /* ============================== 读取原生 DOM 状态 ============================== */
  function readInfo(root) {
    var acctSel = $('[data-wped="acct"] .ant-select-multiple', root);
    var chips = acctSel ? $$(".ant-select-selection-item", acctSel) : [];
    var acctNames = chips.map(function (e) { return e.getAttribute("title") || (e.textContent || "").trim(); });
    var mediaRows = $$('[data-wped="media"] .wp-media-list > div', root);
    var cards = $$(".wp-item-card", root);
    var pending = 0, filled = 0, sched = 0;
    cards.forEach(function (card) {
      var ti = $(".wp-item-grid > div:first-child > input.ant-input", card);
      if (!ti || ti.disabled) return;
      pending++;
      var de = $(".wp-item-grid > div:first-child textarea", card);
      if (String(ti.value || "").trim() || (de && String(de.value || "").trim())) filled++;
      var pk = $(".wp-item-grid > .wp-stack .ant-picker input", card);
      if (pk && String(pk.value || "").trim()) sched++;
    });
    var labels = $$('[data-wped="acct"] .wp-assignment .ant-radio-wrapper', root);
    var checked = $('[data-wped="acct"] .wp-assignment .ant-radio-wrapper-checked', root);
    var modeAll = !!(checked && labels.indexOf(checked) === 1);
    var groups = $$(".wp-account-group", root).length;
    return { acctNames: acctNames, accts: acctNames.length, media: mediaRows.length, pending: pending, filled: filled, sched: sched, modeAll: modeAll, groups: groups, cards: cards.length };
  }

  /* ============================== 同步界面 ============================== */
  function syncUI() {
    var root = S.root;
    if (!root || !root.isConnected) return;
    /* 若 Vue 重渲染把角色节点换掉，重新打标 */
    if (!$('[data-wped="acct"]', root)) {
      root.dataset.wpedReady = "";
      return;
    }
    decorateAcct(root);
    decorateMedia(root);
    ensureCopyShell(root);
    ensurePlanShell(root);
    ensureBulkShell(root);
    ensureSplitSlot(root);
    decorateTree(root);
    updateLib();

    var info = readInfo(root);
    var willGen = info.accts ? info.media * (info.modeAll ? info.accts : 1) : 0;

    /* 页头统计 */
    setText($('[data-wped-st="acct"]', root), String(info.accts));
    setText($('[data-wped-st="media"]', root), String(info.media));
    setText($('[data-wped-st="items"]', root), String(info.pending));

    /* 步骤条 */
    var stepper = $("#wped-stepper", root);
    if (stepper) {
      $$(".wped-step", stepper).forEach(function (b) {
        var k = Number(b.getAttribute("data-wped-step"));
        b.classList.toggle("on", k === S.step);
        b.classList.toggle("done", k < S.step);
        setText($(".sn", b), k < S.step ? "✓" : String(k));
      });
      setText($('[data-wped-em="1"]', stepper), info.accts + " 个账号 · " + info.media + " 篇素材");
      var em2;
      if (!info.pending) em2 = "按主题批量生成标题与描述";
      else if (info.filled === 0) em2 = "待写 " + info.pending + " 篇，可让 AI 批量生成";
      else if (info.filled >= info.pending) em2 = "已写 " + info.pending + " / " + info.pending + " 篇，可重新生成";
      else em2 = "已写 " + info.filled + " / " + info.pending + " 篇，AI 生成其余";
      setText($('[data-wped-em="2"]', stepper), em2);
      var em3;
      if (!info.pending) em3 = "还没有发布清单";
      else em3 = info.pending + " 条待发 · " + (info.sched ? "已排期 " + info.sched + " 条" : "未排期");
      setText($('[data-wped-em="3"]', stepper), em3);
    }

    /* 第 1 步账号卡 */
    var acctSec = $('[data-wped="acct"]', root);
    if (acctSec) {
      setText($(":scope > .wp-block-title .wped-sub", acctSec), "已选 " + info.accts + " 个 · 仅抖音");
      renderSplit(acctSec, info, willGen);
    }

    /* 第 1 步素材卡 */
    var mediaSec = $('[data-wped="media"]', root);
    if (mediaSec) {
      setText($(":scope > .wp-block-title .wped-sub", mediaSec), "已选 " + info.media + " 篇作品");
    }

    /* 第 2 步计数 */
    var copySec = $('[data-wped="copy"]', root);
    if (copySec) {
      var ti = $(":scope > .ant-input-affix-wrapper input.ant-input", copySec);
      var de = $(":scope > textarea.ant-input", copySec);
      var maxT = ti ? (ti.maxLength && ti.maxLength > 0 ? ti.maxLength : 30) : 30;
      setText($('[data-wped-cnt="title"]', copySec), (ti ? String(ti.value || "").length : 0) + " / " + maxT);
      setText($('[data-wped-cnt="desc"]', copySec), (de ? String(de.value || "").length : 0) + " / 1000");
      /* 原生 a-slider 未注册成组件，但会保留 value 属性：只要它变化（新建 30 / 已有任务回填 / 套用模板）就跟随；
         用户拖我们自绘的滑块时它不会变，所以不会互相覆盖 */
      var nsl = $("a-slider", copySec);
      if (nsl) {
        var raw = nsl.getAttribute("value");
        if (raw !== S.lastNativeSim) {
          S.lastNativeSim = raw;
          var nv = Number(raw);
          if (isFinite(nv)) S.sim = Math.max(0, Math.min(100, Math.round(nv)));
        }
      }
      var rg = $(".wped-range", copySec);
      var sv = $("[data-wped-simval]", copySec);
      if (rg && String(rg.value) !== String(S.sim)) rg.value = String(S.sim);
      if (rg) rg.style.setProperty("--wped-pct", S.sim + "%");
      setText(sv, String(S.sim));
      var foot2 = $("#wped-foot", root);
      /* 第 2 步不依赖动态数字 */
    }

    /* 第 3 步排期卡 */
    var plan = $('[data-wped="plan"]', root);
    if (plan) {
      var lbl = $(".wped-plan-lbl", plan);
      var modes = $(".wped-plan-modes", plan);
      var picker = modes && $(":scope > .ant-picker", modes);
      var radios = $$(".wped-plan-modes .ant-radio-wrapper", plan);
      var cur = $(".wped-plan-modes .ant-radio-wrapper-checked", plan);
      var idx = cur ? radios.indexOf(cur) : 1;
      /* 3 个模式的顺序：immediate / same / spaced */
      if (lbl) {
        if (idx === 0) { if (lbl.style.display !== "none") lbl.style.display = "none"; }
        else {
          if (lbl.style.display === "none") lbl.style.display = "";
          setText(lbl, idx === 2 ? "首次时间" : "发布时间");
        }
      }
      void picker;
    }

    /* 第 3 步清单头 */
    var bulk = $('[data-wped="bulk"]', root);
    if (bulk) {
      setText($('[data-wped-pill="items"]', bulk), String(info.pending));
      setText($('[data-wped-pill="groups"]', bulk), String(info.groups));
    }

    /* 空清单态 */
    root.classList.toggle("wped-noitems", info.pending === 0 && info.cards === 0);

    /* 页脚 */
    renderFoot(root);
  }

  function renderSplit(acctSec, info, willGen) {
    var slot = ensureSplitSlot(S.root);
    if (!slot) return;
    var sig = info.acctNames.join("|") + "#" + info.media + "#" + (info.modeAll ? "all" : "round") + "#" + willGen;
    if (slot.getAttribute("data-wped-sig") === sig) return;
    slot.setAttribute("data-wped-sig", sig);
    if (!info.accts || !info.media) { slot.innerHTML = ""; slot.style.display = "none"; return; }
    slot.style.display = "";
    var per = {};
    var order = [];
    info.acctNames.forEach(function (n) { if (!(n in per)) { per[n] = 0; order.push(n); } });
    if (info.modeAll) {
      order.forEach(function (n) { per[n] = info.media; });
    } else {
      for (var i = 0; i < info.media; i++) per[info.acctNames[i % info.acctNames.length]] += 1;
    }
    var html = '<span class="wped-split-lbl">每个账号将分到</span>';
    order.forEach(function (n) {
      var a = parseAcct(n);
      html += '<span class="wped-pv"><span class="av" style="background:hsl(' + a.hue + ' 72% 62%)">' + esc(a.av) + "</span>" + esc(a.name) + " <b>" + per[n] + " 篇</b></span>";
    });
    slot.innerHTML = html;
  }

  /* ============================== 页脚（随步骤重绘） ============================== */
  function renderFoot(root) {
    var foot = ensureFoot(root);
    var sig = "s" + S.step;
    if (foot.getAttribute("data-wped-sig") === sig) {
      /* 仅刷新第 1 步数字与代理按钮 */
      if (S.step === 1) syncFoot1(root, foot);
      return;
    }
    foot.setAttribute("data-wped-sig", sig);
    if (S.step === 1) {
      foot.innerHTML =
        '<div class="sf-left"><b data-wped-foot-sum>0 个账号 · 0 篇素材</b><span>下一步：填写文案草稿，可手写，也可让 AI 按主题批量生成</span></div>' +
        '<div class="sf-right"><button type="button" class="wped-btn" data-wped-act="unified">统一发布设置</button><button type="button" class="wped-btn primary lg" data-wped-act="genplan" data-wped-genbtn>生成发布计划 →</button></div>';
      syncFoot1(root, foot);
    } else if (S.step === 2) {
      foot.innerHTML =
        '<div class="sf-left"><b>可以先生成文案，也可以留空到第 3 步逐条手写</b><span>每篇的标题、描述与发布设置，都能在排期清单里单独改</span></div>' +
        '<div class="sf-right"><button type="button" class="wped-linkbtn" data-wped-goto="1">← 上一步</button><button type="button" class="wped-btn primary lg" data-wped-goto="3">下一步：排期与确认 →</button></div>';
    } else {
      foot.innerHTML =
        '<div class="sf-left"><b>排期确认后，点右上角「保存」存为草稿，或「保存并启动」立即开始</b><span>2 小时内到点的作品需要保持软件运行，软件会等到时间再提交</span></div>' +
        '<div class="sf-right"><button type="button" class="wped-linkbtn" data-wped-goto="2">← 上一步：文案草稿</button></div>';
    }
  }
  function syncFoot1(root, foot) {
    var info = readInfo(root);
    var willGen = info.accts ? info.media * (info.modeAll ? info.accts : 1) : 0;
    setText($("[data-wped-foot-sum]", foot), info.accts + " 个账号 · " + info.media + " 篇素材 · 将生成 " + willGen + " 条发布记录");
    var proxy = $("[data-wped-genbtn]", foot);
    var nativeBtn = $('[data-wped="acct"] .wp-toolbar .ant-btn-primary', root);
    if (proxy && nativeBtn) {
      var dis = !!nativeBtn.disabled || nativeBtn.classList.contains("ant-btn-loading");
      if (proxy.disabled !== dis) proxy.disabled = dis;
      var lbl = (nativeBtn.textContent || "").replace(/\s+/g, "").trim() || "生成发布计划";
      setText(proxy, lbl + " →");
    }
  }

  /* ============================== 步骤切换 ============================== */
  function setStep(n) {
    var root = S.root;
    if (!root) return;
    if (n === S.step) return;
    S.step = n;
    root.classList.remove("wped-step-1", "wped-step-2", "wped-step-3");
    root.classList.add("wped-step-" + n);
    if (n === 2) prepStep2(root);
    var page = root.closest(".publish-edit-page");
    if (page) page.scrollTop = 0;
    renderFoot(root);
    syncUI();
  }

  /* 从外部重新打开编辑器（新建任务 / 编辑任务 / 返回任务）时回到第 1 步。
     编辑页的 DOM 被外壳缓存复用，同一节点会跨任务保留，所以不能只靠节点是否新建来判断。 */
  function resetStep() {
    S.step = 0;
    if (!S.root) { S.step = 1; return; }
    setStep(1);
  }

  /* 进入第 2 步：清掉第 3 步里勾选的子集，避免「AI 生成文案（N 条）」只统计勾选项。
     勾选状态由 Vue 维护，「全部待发」半选时点一下会先变成全选、再点一下才全清，所以隔 90ms 复查一次。 */
  function prepStep2(root) {
    try {
      var queue = $('[data-wped="queue"]', root);
      if (queue) {
        var bulk = $(':scope > .wp-selection', queue);
        var allInput = bulk && $(":scope > label.ant-checkbox-wrapper input.ant-checkbox-input", bulk);
        if (allInput) {
          var tries = 0;
          var clearAll = function () {
            if (!document.body.contains(allInput) || tries++ > 5) return;
            var any = $$(".ant-checkbox-checked, .ant-checkbox-indeterminate", queue).filter(function (el) {
              return el.closest(".wp-item-card, .wp-group-head");
            });
            if (!any.length) return;
            allInput.click();
            window.setTimeout(clearAll, 90);
          };
          clearAll();
        }
      }
      var plan = $('[data-wped="plan"]', root);
      if (plan) {
        var ctl = $(".wped-plan-ctl", plan);
        var labels = ctl ? $$(":scope > label.ant-checkbox-wrapper", ctl) : [];
        var onlySel = labels[labels.length - 1];
        var cb = onlySel && $("input.ant-checkbox-input", onlySel);
        if (cb && onlySel.querySelector(".ant-checkbox-checked")) cb.click();
      }
    } catch (e) { /* 忽略 */ }
  }

  /* ============================== 动作 ============================== */
  function findNative(root, role, sel) {
    var sc = $('[data-wped="' + role + '"]', root);
    return sc ? $(sel, sc) : null;
  }
  function doAct(root, act) {
    if (act === "genplan") {
      var b = findNative(root, "acct", ".wp-toolbar .ant-btn-primary");
      if (!b || b.disabled) return;
      b.click();
      setStep(2);
    } else if (act === "unified") {
      var u = findNative(root, "acct", ".wp-toolbar .ant-btn:not(.ant-btn-primary)");
      if (u) u.click();
    }
  }

  /* ============================== 差异度滑块（补原生未注册的 a-slider） ============================== */
  function bindSlider(root) {
    var rg = $('[data-wped="copy"] .wped-range', root);
    if (!rg || rg.__wpedBound) return;
    rg.__wpedBound = true;
    rg.value = String(S.sim);
    rg.addEventListener("input", function () {
      var v = Math.max(0, Math.min(100, Number(rg.value) || 0));
      S.sim = v;
      rg.style.setProperty("--wped-pct", v + "%");
      var sv = $("[data-wped-simval]", rg.closest(".wped-sim-row") || root);
      setText(sv, String(v));
    });
  }

  /* 原生 a-slider 没渲染，model.similarity 永远是 30；把自绘滑块的差异度同步进生成与保存，任务/模板才能记住 */
  function wrapInvoke() {
    try {
      var ipc = window.ipcRenderer;
      if (!ipc || typeof ipc.invoke !== "function" || ipc.invoke.__wpedWrapped) return;
      var orig = ipc.invoke;
      var wrapped = function (channel, payload) {
        /* 作品库勾选后已下载好的本地文件：原生「添加视频」来取素材时直接返回，不再弹系统文件框 */
        if (channel === "pick-work-publish-media" && LIB.pendingFiles.length) {
          var files = LIB.pendingFiles.splice(0);
          return Promise.resolve({ success: true, files: files });
        }
        if (payload && typeof payload === "object") {
          if (channel === "work-publish-generate") {
            payload = Object.assign({}, payload, { variation: S.sim });
          } else if (channel === "save-work-publish-task") {
            payload = Object.assign({}, payload, { similarity: S.sim });
          } else if (channel === "save-work-publish-template" && payload.settings && typeof payload.settings === "object") {
            payload = Object.assign({}, payload, { settings: Object.assign({}, payload.settings, { similarity: S.sim }) });
          }
        }
        return orig.call(ipc, channel, payload);
      };
      wrapped.__wpedWrapped = true;
      ipc.invoke = wrapped;
    } catch (e) { /* 忽略 */ }
  }

  function shouldAutoApplySchedule(root) {
    var plan = root && $('[data-wped="plan"]', root);
    if (!plan) return false;
    var checked = $('.ant-radio-wrapper-checked', plan);
    if (!checked) return false;
    return !/立即发布/.test((checked.textContent || "").replace(/\s+/g, ""));
  }

  function findApplyScheduleButton(root) {
    var plan = root && $('[data-wped="plan"]', root);
    if (!plan) return null;
    var buttons = plan.querySelectorAll("button, .ant-btn");
    for (var i = 0; i < buttons.length; i++) {
      var text = (buttons[i].textContent || "").replace(/\s+/g, "");
      if (text.indexOf("应用排期") >= 0) return buttons[i];
    }
    return null;
  }

  /* ============================== 事件 ============================== */
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var saveButton = t.closest(".wp-editor button, .wp-editor .ant-btn");
    if (saveButton && saveButton.dataset.wpedSaveAfterPlan !== "1") {
      var saveText = (saveButton.textContent || "").replace(/\s+/g, "");
      var editor = saveButton.closest(".wp-editor");
      if (editor && /^(保存并启动|保存)$/.test(saveText) && shouldAutoApplySchedule(editor)) {
        var applyButton = findApplyScheduleButton(editor);
        if (applyButton && !applyButton.disabled) {
          e.preventDefault();
          e.stopPropagation();
          if (e.stopImmediatePropagation) e.stopImmediatePropagation();
          saveButton.dataset.wpedSaveAfterPlan = "1";
          applyButton.click();
          window.setTimeout(function () {
            saveButton.click();
            window.setTimeout(function () {
              delete saveButton.dataset.wpedSaveAfterPlan;
            }, 0);
          }, 0);
          return;
        }
      }
    }
    /* 在编辑页外点「新建任务 / 编辑 / 返回任务」：下次进编辑页从第 1 步开始 */
    var opener = t.closest("button, a, .ant-btn");
    if (opener && !opener.closest(".wp-editor")) {
      var otext = (opener.textContent || "").replace(/\s+/g, "");
      if (/^(新建任务|编辑|返回任务|新建发布计划)$/.test(otext)) resetStep();
    }
    /* 目标点：步骤条 / 页脚按钮 */
    var stepBtn = t.closest("[data-wped-step]");
    if (stepBtn && stepBtn.closest("#wped-stepper")) {
      setStep(Number(stepBtn.getAttribute("data-wped-step")));
      return;
    }
    var goto = t.closest("[data-wped-goto]");
    if (goto) {
      var g = Number(goto.getAttribute("data-wped-goto")) || 1;
      setStep(g);
      return;
    }
    var actEl = t.closest("[data-wped-act]");
    if (actEl && S.root) {
      doAct(S.root, actEl.getAttribute("data-wped-act"));
      return;
    }
    if (S.root) {
      /* 空态里的「回到第 1 步」/ 原生「添加素材」 */
      if (t.closest(".ant-empty .ant-btn") && t.closest(".wp-editor.wped")) {
        setStep(1);
      }
      /* 点页脚「统一发布设置」后原生抽屉打开；其它原生点击（radio / checkbox）由观察器触发同步 */
    }
    /* 模板弹层：点外部收起 */
    var openTpl = document.querySelector("details.wp-templates[open]");
    if (openTpl && !t.closest("details.wp-templates") && !t.closest(".ant-select-dropdown")) {
      openTpl.removeAttribute("open");
    }
  }, true);

  ["input", "change", "keyup", "paste"].forEach(function (evt) {
    document.addEventListener(evt, function (e) {
      if (!S.root) return;
      if (!e.target || !e.target.closest || !e.target.closest(".wp-editor.wped")) return;
      scheduleEnsure(30);
    }, true);
  });

  /* ============================== 挂载与自愈 ============================== */
  var rafId = 0, timerId = 0;
  function scheduleEnsure(delay) {
    if (timerId) return;
    timerId = window.setTimeout(function () {
      timerId = 0;
      if (rafId) return;
      rafId = window.requestAnimationFrame(function () {
        rafId = 0;
        ensure();
      });
    }, delay || 16);
  }

  function ensure() {
    if (!document.body) return;
    var root = document.querySelector(".wp-editor");
    if (!root) { S.root = null; return; }
    if (S.root !== root || root.dataset.wpedReady !== "1") {
      S.root = root;
      S.step = 1;
      S.sim = 30;
      S.lastNativeSim = null;
      root.dataset.wpedReady = "1";
      initRoot(root);
    } else {
      bindSlider(root);
      syncUI();
    }
    wrapInvoke();
  }

  function boot() {
    injectStyle();
    try {
      var mo = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          if (muts[i].target && muts[i].target.closest && muts[i].target.closest(".wp-editor.wped")) { scheduleEnsure(30); return; }
          if (muts[i].addedNodes && muts[i].addedNodes.length) { scheduleEnsure(30); return; }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) { /* 忽略 */ }
    window.setInterval(function () {
      if (S.root && S.root.isConnected) syncUI(); else scheduleEnsure(0);
    }, 700);
    ensure();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();

/**
 * account-nurture-entry.js —— 「养号」改版工作台（运行面板 / 账号与方向 / 养号节奏 / 记录）
 *
 * 注入式覆盖层：原生 .account-nurture 出现时铺在主内容区，原生视图仅隐藏不销毁。
 * 数据与动作全部走真实 store / 通道：
 *   Pinia task store（nurtureConfig / accounts / nurtureRunningTasks / accountStats / nurtureHistory）
 *   get-nurture-config / save-nurture-config / get-playbook-library / get-task-config /
 *   get-account-pool / get-self-warmup-tasks / delete-self-warmup-tasks /
 *   start-task / stop-task / resume-nurture-safety
 * 标题关键词仍写回 nurtureConfig.accountKeywords，启动任务结构与原生完全一致。
 * 账号人设绑定：展开账号里的 IP 人设下拉直接写 store.config.accountPersonas（与账号池同一份数据，store 深度监听自动落库）。
 */
(function () {
  "use strict";
  if (window.__ACCOUNT_NURTURE_ENTRY__) return;
  var params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1") return;

  var CSS = "#ipnu-nu .main{flex:1;min-width:0;display:flex;flex-direction:column;position:relative}\n#ipnu-nu .content{flex:1;min-height:0;display:flex;flex-direction:column;padding:6px 20px 18px;overflow:hidden;position:relative}\n#ipnu-nu .content::before{content:\"\";position:absolute;right:-80px;top:-140px;width:520px;height:360px;background:radial-gradient(closest-side,rgba(46,125,255,.16),transparent);pointer-events:none}\n#ipnu-nu .btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 14px;border-radius:9px;font-size:12.5px;color:var(--text-sec);background:rgba(120,180,255,.07);border:1px solid var(--line-2);white-space:nowrap;transition:.15s}\n#ipnu-nu .btn:hover{background:rgba(120,180,255,.13);color:#fff}\n#ipnu-nu .btn.primary{color:#fff;font-weight:600;border-color:transparent;background:linear-gradient(135deg,#3f8dff,#2e7dff);box-shadow:0 6px 18px rgba(46,125,255,.35)}\n#ipnu-nu .btn.primary:hover{background:linear-gradient(135deg,#59a1ff,#3a86ff)}\n#ipnu-nu .btn.sm{height:28px;padding:0 10px;font-size:11.5px;border-radius:7px}\n#ipnu-nu .btn.text{background:none;border-color:transparent;color:var(--text-muted)}\n#ipnu-nu .btn.text:hover{background:var(--ov-07);color:#fff}\n#ipnu-nu .card{background:linear-gradient(180deg,rgba(17,50,88,.66),rgba(8,28,52,.74));border:1px solid var(--line-2);border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,.22),inset 0 1px 0 rgba(160,210,255,.06);display:flex;flex-direction:column;min-height:0;position:relative}\n#ipnu-nu .chip{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;border-radius:999px;font-size:11px;background:var(--ov-07);border:1px solid var(--line-2);color:var(--text-dim);white-space:nowrap}\n#ipnu-nu .chip.cyan{color:#8fe6ff;border-color:rgba(63,216,255,.32);background:rgba(63,216,255,.08)}\n#ipnu-nu .chip.green{color:#7be8b6;border-color:rgba(73,224,160,.32);background:rgba(73,224,160,.08)}\n#ipnu-nu .chip.amber{color:#ffd28a;border-color:rgba(255,181,71,.32);background:rgba(255,181,71,.08)}\n#ipnu-nu .chip.violet{color:#cbb8ff;border-color:rgba(167,139,250,.36);background:rgba(167,139,250,.10)}\n#ipnu-nu .chip.red{color:#ffb3b3;border-color:rgba(255,107,107,.34);background:rgba(255,107,107,.08)}\n#ipnu-nu .chip i{width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block}\n#ipnu-nu .av{display:inline-flex;align-items:center;justify-content:center;border-radius:50%;font-weight:800;color:#04101f;flex:none;font-size:11px;width:22px;height:22px}\n#ipnu-nu .page-head{display:flex;align-items:flex-end;gap:18px;flex:none;margin-bottom:14px}\n#ipnu-nu .page-head h2{margin:0;font-size:21px;font-weight:700;color:#fff;letter-spacing:.01em;line-height:1.25}\n#ipnu-nu .page-head p{margin:6px 0 0;font-size:12.5px;color:var(--text-muted);line-height:1.55}\n#ipnu-nu .ph-stats{display:flex;align-items:center;gap:16px;margin-left:auto;padding:6px 16px;border-radius:12px;background:var(--ov-04);border:1px solid var(--line-1)}\n#ipnu-nu .ph-stats .stat{display:flex;align-items:baseline;gap:5px;white-space:nowrap}\n#ipnu-nu .ph-stats .stat b{font-size:19px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums}\n#ipnu-nu .ph-stats .stat span{font-size:11.5px;color:var(--text-muted)}\n#ipnu-nu .ph-stats .stat.warn b{color:var(--accent-amber)}\n#ipnu-nu .ph-stats .sep{width:1px;height:22px;background:var(--line-2)}\n#ipnu-nu .ip-grid{flex:1;min-height:0;display:grid;grid-template-columns:232px minmax(0,1fr) 340px;gap:14px}\n#ipnu-nu .lib{padding:12px 10px 10px}\n#ipnu-nu .lib-head{display:flex;align-items:center;gap:8px;padding:2px 6px 10px}\n#ipnu-nu .lib-head .t{font-size:13.5px;font-weight:700;color:#fff}\n#ipnu-nu .lib-head .cnt{font-size:11px;color:var(--text-muted);background:var(--ov-07);border-radius:999px;padding:1px 7px}\n#ipnu-nu .lib-search{display:flex;align-items:center;gap:7px;height:32px;border-radius:9px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);padding:0 10px;color:var(--text-muted);font-size:12px;margin:0 4px 8px}\n#ipnu-nu .lib-search svg{width:14px;height:14px;opacity:.7;flex:none}\n#ipnu-nu .plist{flex:1;min-height:0;display:flex;flex-direction:column;gap:3px;overflow:hidden}\n#ipnu-nu .pitem{position:relative;display:flex;align-items:center;gap:10px;padding:8px 9px;border-radius:11px;border:1px solid transparent;cursor:pointer;transition:.15s}\n#ipnu-nu .pitem:hover{background:var(--ov-07)}\n#ipnu-nu .pitem.on{background:linear-gradient(90deg,rgba(46,125,255,.24),rgba(46,125,255,.05));border-color:var(--primary-border);box-shadow:inset 3px 0 0 var(--primary)}\n#ipnu-nu .pitem .pav{width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:14px;color:#04101f;flex:none}\n#ipnu-nu .pitem .pinfo{flex:1;min-width:0}\n#ipnu-nu .pitem .pn{font-size:12.5px;font-weight:600;color:#eaf3ff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#ipnu-nu .pitem.on .pn{color:#fff}\n#ipnu-nu .pitem .pr{font-size:11px;color:var(--text-muted);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:54px}\n#ipnu-nu .pitem .pm{position:absolute;right:9px;bottom:10px;font-size:10.5px;color:var(--text-muted);display:inline-flex;align-items:center;gap:4px}\n#ipnu-nu .pitem .pm i{width:6px;height:6px;border-radius:50%;background:var(--accent-green)}\n#ipnu-nu .pitem .pm.off{color:#5f7ea6}\n#ipnu-nu .pitem .pm.off i{background:#47617f}\n#ipnu-nu .add-dash{margin:8px 4px 2px;height:34px;border-radius:10px;border:1px dashed var(--line-3);color:var(--text-dim);font-size:12px;display:flex;align-items:center;justify-content:center;gap:6px;flex:none}\n#ipnu-nu .add-dash:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.08)}\n#ipnu-nu .edit{overflow:hidden}\n#ipnu-nu .ed-head{display:flex;align-items:center;gap:12px;padding:14px 16px 12px;border-bottom:1px solid var(--line-1);flex:none}\n#ipnu-nu .ed-av{width:40px;height:40px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:17px;font-weight:800;color:#04101f;flex:none;box-shadow:0 6px 16px rgba(0,0,0,.25)}\n#ipnu-nu .ed-title{flex:1;min-width:0}\n#ipnu-nu .ed-name-row{display:flex;align-items:center;gap:6px}\n#ipnu-nu .ed-name{font-size:16px;font-weight:700;color:#fff;background:transparent;border:1px solid transparent;border-radius:7px;padding:1px 6px;margin-left:-6px;width:min(360px,100%);outline:none;transition:.15s}\n#ipnu-nu .ed-name:hover{border-color:var(--line-2)}\n#ipnu-nu .ed-name:focus{border-color:var(--primary-border);background:rgba(4,16,31,.42)}\n#ipnu-nu .ed-sub{font-size:11.5px;color:var(--text-muted);margin-top:4px;display:flex;align-items:center;gap:6px}\n#ipnu-nu .ed-sub .sep{opacity:.5}\n#ipnu-nu .ed-state{flex:none;display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:#7be8b6;padding:4px 10px;border-radius:999px;background:rgba(73,224,160,.08);border:1px solid rgba(73,224,160,.26)}\n#ipnu-nu .ed-state i{width:6px;height:6px;border-radius:50%;background:currentColor}\n#ipnu-nu .ed-state.dirty{color:#ffd28a;background:rgba(255,181,71,.09);border-color:rgba(255,181,71,.32)}\n#ipnu-nu .ed-body{flex:1;min-height:0;padding:6px 16px 0;display:flex;flex-direction:column}\n#ipnu-nu .fblock{padding:13px 0 14px;border-bottom:1px dashed var(--line-1)}\n#ipnu-nu .fblock:last-child{border-bottom:0}\n#ipnu-nu .flabel{display:flex;align-items:center;gap:8px;margin-bottom:9px}\n#ipnu-nu .flabel .step{width:20px;height:20px;border-radius:50%;background:var(--primary-soft);border:1px solid var(--primary-border);color:#8ec0ff;font-size:11px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;flex:none}\n#ipnu-nu .flabel .q{font-size:13px;font-weight:600;color:#eaf3ff}\n#ipnu-nu .flabel .ai-tag{margin-left:auto;font-size:11px;color:#a78bfa;background:rgba(167,139,250,.10);border:1px solid rgba(167,139,250,.28);border-radius:999px;padding:2px 9px}\n#ipnu-nu .flabel .counter{margin-left:auto;font-size:11px;color:var(--text-muted);font-variant-numeric:tabular-nums}\n#ipnu-nu .flabel .counter b{color:var(--text-dim);font-weight:600}\n#ipnu-nu .inp{width:100%;height:36px;border-radius:9px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);color:#eaf3ff;font-size:13px;padding:0 12px;outline:none;transition:.15s}\n#ipnu-nu .inp:hover{border-color:var(--line-3)}\n#ipnu-nu .inp:focus{border-color:var(--primary-border);box-shadow:0 0 0 3px rgba(46,125,255,.14)}\n#ipnu-nu textarea.inp{height:auto;padding:10px 12px;line-height:1.7;resize:none;display:block}\n#ipnu-nu .fhint{font-size:11.5px;color:var(--text-muted);line-height:1.55;margin-top:7px}\n#ipnu-nu .try-chips{display:flex;align-items:center;gap:6px;margin-top:8px;flex-wrap:wrap}\n#ipnu-nu .try-chips span{font-size:11px;color:var(--text-muted)}\n#ipnu-nu .try-chips button{height:22px;padding:0 9px;border-radius:999px;border:1px dashed var(--line-3);font-size:11px;color:var(--text-dim)}\n#ipnu-nu .try-chips button:hover{border-color:var(--primary-border);color:#bfe0ff;background:rgba(46,125,255,.08)}\n#ipnu-nu .bound{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:30px}\n#ipnu-nu .bound .bacc{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 10px 0 5px;border-radius:999px;background:var(--ov-07);border:1px solid var(--line-2);font-size:12px;color:#eaf3ff}\n#ipnu-nu .bound .bacc .av{width:20px;height:20px;font-size:10px}\n#ipnu-nu .bound .blink{margin-left:auto;font-size:11.5px;color:#7db3ff;white-space:nowrap}\n#ipnu-nu .bound .blink:hover{color:#fff}\n#ipnu-nu .bound .bnone{font-size:12px;color:var(--text-muted);padding:6px 10px;border-radius:9px;border:1px dashed var(--line-2);width:100%;display:flex;justify-content:space-between;align-items:center}\n#ipnu-nu .ed-foot{flex:none;display:flex;align-items:center;gap:8px;padding:11px 16px;border-top:1px solid var(--line-1);background:rgba(4,16,31,.22);border-radius:0 0 14px 14px}\n#ipnu-nu .ed-foot .spacer{flex:1}\n#ipnu-nu .ed-foot .tip{font-size:11.5px;color:var(--text-muted)}\n#ipnu-nu #btnSaveIp.dim{opacity:.45;box-shadow:none}\n#ipnu-nu .test{padding:12px 12px 12px}\n#ipnu-nu .test-head{display:flex;align-items:center;gap:8px;padding:1px 2px 0}\n#ipnu-nu .test-head .ti{width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:linear-gradient(135deg,rgba(167,139,250,.34),rgba(63,216,255,.2));border:1px solid rgba(167,139,250,.36);color:#e6dcff;font-size:12px;flex:none}\n#ipnu-nu .test-head .tt{font-size:13.5px;font-weight:700;color:#fff}\n#ipnu-nu .test-head .quota{margin-left:auto;font-size:11px;color:#8fe6ff;background:rgba(63,216,255,.08);border:1px solid rgba(63,216,255,.26);border-radius:999px;padding:3px 9px;white-space:nowrap}\n#ipnu-nu .test-head .quota b{font-weight:700}\n#ipnu-nu .test-sub{font-size:11px;color:var(--text-muted);line-height:1.55;padding:6px 2px 8px}\n#ipnu-nu .test-sub code{color:#9fc0e8;background:rgba(120,180,255,.10);border-radius:4px;padding:0 4px;font-family:Consolas,Menlo,monospace;font-size:10.5px}\n#ipnu-nu .tf{margin-bottom:8px;padding:0 2px}\n#ipnu-nu .tf label{display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px}\n#ipnu-nu .tf .inp{height:32px;font-size:12px;border-radius:8px;padding:0 10px}\n#ipnu-nu .tf textarea.inp{height:62px;padding:7px 10px;line-height:1.55}\n#ipnu-nu .tf .sel{display:flex;align-items:center;justify-content:space-between;height:32px;border-radius:8px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);padding:0 10px;font-size:12px;color:#eaf3ff;cursor:pointer}\n#ipnu-nu .tf .sel span.caret{color:var(--text-muted);font-size:10px}\n#ipnu-nu .t-actions{display:flex;align-items:center;gap:6px;padding:2px 2px 10px}\n#ipnu-nu .t-actions .grow{flex:1}\n#ipnu-nu .t-actions .btn.gen{background:rgba(46,125,255,.14);border-color:var(--primary-border);color:#a9ccff;font-weight:600}\n#ipnu-nu .t-actions .btn.gen:hover{background:rgba(46,125,255,.24);color:#fff}\n#ipnu-nu .t-res{margin:0 2px;border-radius:11px;border:1px solid var(--line-2);background:rgba(4,16,31,.38);padding:10px 11px;flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;gap:9px}\n#ipnu-nu .t-res .rhead{display:flex;align-items:center;gap:8px;font-size:10.5px;color:var(--text-muted);font-family:Consolas,Menlo,monospace}\n#ipnu-nu .t-res .rhead .m{color:#8fe6ff}\n#ipnu-nu .t-res .rhead .ms{margin-left:auto}\n#ipnu-nu .verdicts{display:grid;grid-template-columns:1fr 1fr;gap:8px}\n#ipnu-nu .vd{display:flex;align-items:center;gap:7px;border-radius:9px;padding:7px 9px;background:rgba(73,224,160,.07);border:1px solid rgba(73,224,160,.24)}\n#ipnu-nu .vd .k{font-size:10.5px;color:var(--text-muted);font-family:Consolas,Menlo,monospace}\n#ipnu-nu .vd .v{margin-left:auto;font-size:12px;font-weight:700;color:#7be8b6}\n#ipnu-nu .vd.no{background:rgba(255,107,107,.06);border-color:rgba(255,107,107,.24)}\n#ipnu-nu .vd.no .v{color:#ffb3b3}\n#ipnu-nu .rlabel{font-size:10.5px;color:var(--text-muted);font-family:Consolas,Menlo,monospace}\n#ipnu-nu .reply{position:relative;margin-top:5px;border-radius:11px 11px 11px 3px;background:linear-gradient(135deg,rgba(46,125,255,.26),rgba(63,216,255,.10));border:1px solid rgba(120,180,255,.30);padding:9px 11px;font-size:12.5px;line-height:1.65;color:#f2f8ff}\n#ipnu-nu .thought{font-size:11.5px;line-height:1.6;color:var(--text-dim);border-left:2px solid rgba(167,139,250,.5);padding:1px 0 1px 8px}\n#ipnu-nu .thought b{color:#cbb8ff;font-weight:600;font-size:10.5px;font-family:Consolas,Menlo,monospace;display:block;margin-bottom:2px}\n#ipnu-nu .pbtag{flex:none;font-size:9.5px;font-weight:600;color:#8ec0ff;background:rgba(46,125,255,.14);border:1px solid rgba(46,125,255,.34);border-radius:4px;padding:0 4px;line-height:15px}\n#ipnu-nu .pitem .pn{display:flex;align-items:center;gap:5px}\n#ipnu-nu .pitem .pn .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}\n#ipnu-nu .ed-body{overflow-y:auto}\n#ipnu-nu .ed-body::-webkit-scrollbar{width:6px}\n#ipnu-nu .ed-body::-webkit-scrollbar-thumb{background:rgba(120,180,255,.2);border-radius:999px}\n#ipnu-nu .pb-strip{margin:10px 16px 0;display:flex;align-items:center;gap:10px;padding:8px 10px 8px 11px;border-radius:11px;background:linear-gradient(90deg,rgba(46,125,255,.18),rgba(63,216,255,.05));border:1px solid rgba(120,180,255,.28);flex:none}\n#ipnu-nu .pb-strip.off{background:rgba(4,16,31,.34);border-style:dashed;border-color:var(--line-3)}\n#ipnu-nu .pb-strip .pb-ic{width:28px;height:28px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:rgba(46,125,255,.22);border:1px solid var(--primary-border);color:#a9ccff;font-size:13px;flex:none}\n#ipnu-nu .pb-strip.off .pb-ic{background:var(--ov-07);border-color:var(--line-2);color:var(--text-muted)}\n#ipnu-nu .pb-strip .pb-txt{flex:1;min-width:0}\n#ipnu-nu .pb-strip .pb-t{display:flex;align-items:center;gap:6px;font-size:12.5px;color:#eaf3ff;white-space:nowrap;overflow:hidden}\n#ipnu-nu .pb-strip .pb-t b{color:#fff;font-weight:700}\n#ipnu-nu .pb-strip .pb-t b.pb-n{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#ipnu-nu .pb-strip .pb-t .chip{flex:none}\n#ipnu-nu .pb-strip .pb-k{font-size:10px;color:#8ec0ff;background:rgba(46,125,255,.16);border:1px solid var(--primary-border);border-radius:5px;padding:1px 5px;flex:none;font-weight:600;letter-spacing:.02em}\n#ipnu-nu .pb-strip .pb-s{font-size:11px;color:var(--text-muted);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#ipnu-nu .pb-strip .pb-acts{display:flex;align-items:center;gap:3px;flex:none}\n#ipnu-nu .pb-strip .btn.sm{height:26px;font-size:11px;padding:0 8px;border-radius:7px}\n#ipnu-nu .pb-strip .btn.sm.pri{color:#fff;font-weight:600;border-color:transparent;background:linear-gradient(135deg,#3f8dff,#2e7dff);box-shadow:0 4px 12px rgba(46,125,255,.3)}\n#ipnu-nu .from-pb{font-size:10px;color:#8ec0ff;background:rgba(46,125,255,.14);border:1px solid rgba(46,125,255,.34);border-radius:999px;padding:1px 7px;white-space:nowrap;margin-left:2px}\n#ipnu-nu .flabel .ai-tag.pb{color:#8fe6ff;background:rgba(63,216,255,.08);border-color:rgba(63,216,255,.28)}\n#ipnu-nu .kb-chips{display:flex;align-items:center;gap:6px;margin-top:9px;flex-wrap:wrap}\n#ipnu-nu .kb-chips .kb-lab{width:100%;display:flex;align-items:center;gap:5px;font-size:11px;color:var(--text-muted);margin-bottom:1px}\n#ipnu-nu .kb-chips .kb-lab em{font-style:normal;color:#8ec0ff}\n#ipnu-nu .kb-chips .kb-lab .ln{height:1px;flex:1;background:var(--line-1)}\n#ipnu-nu .kb-chip{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:999px;border:1px solid var(--line-2);background:rgba(4,16,31,.36);font-size:11px;color:var(--text-dim);transition:.15s}\n#ipnu-nu .kb-chip:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.14)}\n#ipnu-nu .kb-chip i{width:5px;height:5px;border-radius:50%;background:#ffb547;flex:none}\n#ipnu-nu .kb-chip.l3 i{background:#7798bf}\n#ipnu-nu .kb-chip.used{border-color:rgba(46,125,255,.42);color:#bfe0ff;background:rgba(46,125,255,.12)}\n#ipnu-nu .test{padding:0;overflow:hidden}\n#ipnu-nu .rt-head{display:flex;align-items:center;gap:8px;padding:10px 12px 0;flex:none}\n#ipnu-nu .rt-tabs{display:flex;gap:3px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);border-radius:10px;padding:3px}\n#ipnu-nu .rt-tab{height:28px;padding:0 10px;border-radius:8px;font-size:12px;color:var(--text-muted);display:inline-flex;align-items:center;gap:5px;white-space:nowrap;transition:.15s}\n#ipnu-nu .rt-tab .ic{font-size:11px;opacity:.85}\n#ipnu-nu .rt-tab:hover{color:#dbeaff}\n#ipnu-nu .rt-tab.on{background:linear-gradient(135deg,rgba(46,125,255,.36),rgba(46,125,255,.16));color:#fff;font-weight:600;box-shadow:inset 0 0 0 1px var(--primary-border)}\n#ipnu-nu .rt-tab .tdot{width:5px;height:5px;border-radius:50%;background:#3fd8ff;flex:none}\n#ipnu-nu .test-head .quota{margin-left:auto}\n#ipnu-nu .rt-head .quota{margin-left:auto;font-size:11px;color:#8fe6ff;background:rgba(63,216,255,.08);border:1px solid rgba(63,216,255,.26);border-radius:999px;padding:3px 9px;white-space:nowrap}\n#ipnu-nu .rt-head .quota b{font-weight:700}\n#ipnu-nu .rt-pane{flex:1;min-height:0;display:flex;flex-direction:column;padding:10px 12px 12px;overflow:hidden}\n#ipnu-nu #rtTest{overflow-y:auto}\n#ipnu-nu #rtTest::-webkit-scrollbar{width:6px}\n#ipnu-nu #rtTest::-webkit-scrollbar-thumb{background:rgba(120,180,255,.22);border-radius:999px}\n#ipnu-nu #rtTest .t-res{flex:none;overflow:visible}\n#ipnu-nu #rtTest .t-empty{flex:none;min-height:132px}\n#ipnu-nu .rt-pane .test-sub{padding:0 2px 8px}\n#ipnu-nu .rt-scroll{flex:1;min-height:0;overflow-y:auto;padding-right:4px;margin-right:-4px}\n#ipnu-nu .rt-scroll::-webkit-scrollbar{width:6px}\n#ipnu-nu .rt-scroll::-webkit-scrollbar-thumb{background:rgba(120,180,255,.22);border-radius:999px}\n#ipnu-nu .rt-scroll::-webkit-scrollbar-track{background:transparent}\n#ipnu-nu .pb-hero{display:flex;align-items:center;gap:10px;padding:10px 11px;border-radius:12px;background:linear-gradient(135deg,rgba(46,125,255,.22),rgba(63,216,255,.05));border:1px solid rgba(120,180,255,.28)}\n#ipnu-nu .pb-hero .hx{width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;color:#04101f;background:linear-gradient(135deg,#3fd8ff,#2e7dff);flex:none}\n#ipnu-nu .pb-hero .hn{font-size:14.5px;font-weight:700;color:#fff;line-height:1.3}\n#ipnu-nu .pb-hero .hs{display:flex;align-items:center;gap:5px;margin-top:5px;flex-wrap:wrap}\n#ipnu-nu .pb-hero .pb-refill{flex:none;align-self:flex-start;font-size:11px;color:#7db3ff;padding:2px 5px;border-radius:6px;white-space:nowrap}\n#ipnu-nu .pb-hero .pb-refill:hover{color:#fff;background:rgba(120,180,255,.14)}\n#ipnu-nu .pb-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:8px}\n#ipnu-nu .pb-stat{border-radius:9px;border:1px solid var(--line-1);background:rgba(4,16,31,.3);padding:6px 8px}\n#ipnu-nu .pb-stat b{display:block;font-size:15px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums;line-height:1.25}\n#ipnu-nu .pb-stat span{font-size:10.5px;color:var(--text-muted);white-space:nowrap}\n#ipnu-nu .pb-sec{padding:9px 0 10px;border-bottom:1px dashed var(--line-1)}\n#ipnu-nu .pb-sec:last-of-type{border-bottom:0}\n#ipnu-nu .pb-sec .sk{display:flex;align-items:center;gap:6px;margin-bottom:6px}\n#ipnu-nu .pb-sec .sk b{font-size:11.5px;font-weight:600;color:#cfe4ff;letter-spacing:.02em}\n#ipnu-nu .pb-sec .sk .n{margin-left:auto;font-size:10.5px;color:var(--text-muted)}\n#ipnu-nu .pb-sec p{margin:0;font-size:12px;line-height:1.65;color:var(--text-sec)}\n#ipnu-nu .pb-pain{display:flex;flex-wrap:wrap;gap:5px}\n#ipnu-nu .pb-pain span{font-size:11px;line-height:1.5;padding:2px 8px;border-radius:7px;background:rgba(255,181,71,.08);border:1px solid rgba(255,181,71,.22);color:#ffd28a}\n#ipnu-nu .pb-kw{display:flex;flex-direction:column;gap:5px}\n#ipnu-nu .pb-kwrow{display:flex;align-items:center;gap:6px;width:100%;text-align:left;padding:5px 8px;border-radius:8px;background:rgba(4,16,31,.34);border:1px solid var(--line-1);font-size:12px;color:#eaf3ff;transition:.15s}\n#ipnu-nu .pb-kwrow:hover{border-color:var(--primary-border);background:rgba(46,125,255,.12)}\n#ipnu-nu .pb-kwrow .kw{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#ipnu-nu .pb-kwrow .kwt{flex:none;font-size:10.5px;color:var(--text-muted)}\n#ipnu-nu .pb-kwrow .plus{flex:none;font-size:11px;color:#5f8dc4;margin-left:2px}\n#ipnu-nu .pb-kwrow:hover .plus{color:#8ec0ff}\n#ipnu-nu .pb-lv{flex:none;font-size:10px;padding:0 6px;line-height:16px;border-radius:999px;border:1px solid var(--line-2);white-space:nowrap}\n#ipnu-nu .pb-lv.l1{color:#ffd28a;border-color:rgba(255,181,71,.35);background:rgba(255,181,71,.08)}\n#ipnu-nu .pb-lv.l2{color:#8fe6ff;border-color:rgba(63,216,255,.32);background:rgba(63,216,255,.08)}\n#ipnu-nu .pb-lv.l3{color:var(--text-muted);border-color:var(--line-2);background:var(--ov-07)}\n#ipnu-nu .pb-quote{font-size:12px;line-height:1.65;color:#e8f2ff;padding:7px 10px;border-radius:9px;background:rgba(4,16,31,.36);border-left:2px solid rgba(63,216,255,.5)}\n#ipnu-nu .pb-quote + .pb-quote{margin-top:6px}\n#ipnu-nu .pb-quote b{display:block;font-size:10px;font-weight:600;color:#8fe6ff;letter-spacing:.03em;margin-bottom:2px}\n#ipnu-nu .pb-quote.amber{border-left-color:rgba(255,181,71,.55)}\n#ipnu-nu .pb-quote.amber b{color:#ffd28a}\n#ipnu-nu .pb-ban{display:flex;flex-wrap:wrap;gap:5px}\n#ipnu-nu .pb-ban span{font-size:11px;line-height:1.5;padding:2px 8px;border-radius:7px;background:rgba(255,107,107,.08);border:1px solid rgba(255,107,107,.26);color:#ffb3b3}\n#ipnu-nu .pb-note{display:flex;align-items:flex-start;gap:7px;margin-top:10px;padding:8px 10px;border-radius:10px;border:1px dashed var(--line-3);font-size:11.5px;line-height:1.55;color:var(--text-dim)}\n#ipnu-nu .pb-note .ni{color:#8fe6ff;flex:none}\n#ipnu-nu .pb-note button{color:#7db3ff;white-space:nowrap;flex:none;font-size:11.5px}\n#ipnu-nu .pb-note button:hover{color:#fff}\n#ipnu-nu .pb-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:20px 18px;gap:6px}\n#ipnu-nu .pb-empty .pe-ic{width:44px;height:44px;border-radius:13px;display:flex;align-items:center;justify-content:center;font-size:18px;color:var(--text-muted);background:var(--ov-07);border:1px dashed var(--line-3);margin-bottom:4px}\n#ipnu-nu .pb-empty .pe-t{font-size:13px;font-weight:600;color:#eaf3ff}\n#ipnu-nu .pb-empty .pe-s{font-size:11.5px;line-height:1.65;color:var(--text-muted);margin-bottom:6px}\n#ipnu-nu .pb-empty .btn.primary{height:32px;padding:0 14px;font-size:12px}\n#ipnu-nu .pb-samples{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:7px;padding:0 2px}\n#ipnu-nu .pb-samples .sl{width:100%;font-size:11px;color:var(--text-muted);display:flex;align-items:center;gap:5px}\n#ipnu-nu .pb-samples .sl em{font-style:normal;color:#8ec0ff}\n#ipnu-nu .pb-samples button{height:22px;padding:0 8px;border-radius:999px;border:1px solid var(--line-2);background:rgba(4,16,31,.36);font-size:11px;color:var(--text-dim)}\n#ipnu-nu .pb-samples button:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.14)}\n#ipnu-nu .pb-samples button.on{border-color:var(--primary-border);background:rgba(46,125,255,.18);color:#bfe0ff}\n#ipnu-nu .t-empty{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:5px;margin:0 2px;border-radius:11px;border:1px dashed var(--line-2);background:rgba(4,16,31,.26);padding:16px;color:var(--text-muted);font-size:11.5px;line-height:1.6}\n#ipnu-nu .t-empty b{color:var(--text-dim);font-weight:600;font-size:12px}\n#ipnu-nu .tf-lab{display:flex;align-items:center;justify-content:space-between;margin-bottom:4px}\n#ipnu-nu .tf-lab label{margin-bottom:0}\n#ipnu-nu .tf-lab .mini{font-size:10.5px;color:#8ec0ff}\n#ipnu-nu .pb-mask{position:absolute;inset:0;z-index:70;background:rgba(2,8,18,.68);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:22px}\n#ipnu-nu .pb-modal{width:min(880px,100%);height:min(690px,94%);display:flex;flex-direction:column;border-radius:16px;background:linear-gradient(180deg,#0e3359,#08213d);border:1px solid var(--line-3);box-shadow:0 30px 80px rgba(0,0,0,.55);overflow:hidden}\n#ipnu-nu .pm-head{display:flex;align-items:flex-start;gap:12px;padding:16px 18px 12px;flex:none}\n#ipnu-nu .pm-t{font-size:16px;font-weight:700;color:#fff}\n#ipnu-nu .pm-s{font-size:11.5px;color:var(--text-muted);margin-top:4px}\n#ipnu-nu .pm-x{margin-left:auto;width:28px;height:28px;border-radius:8px;color:var(--text-muted);font-size:13px;display:inline-flex;align-items:center;justify-content:center}\n#ipnu-nu .pm-x:hover{background:var(--ov-12);color:#fff}\n#ipnu-nu .pm-search{display:flex;align-items:center;gap:8px;margin:0 18px 12px;height:36px;border-radius:10px;background:rgba(4,16,31,.46);border:1px solid var(--line-2);padding:0 11px;flex:none}\n#ipnu-nu .pm-search:focus-within{border-color:var(--primary-border);box-shadow:0 0 0 3px rgba(46,125,255,.14)}\n#ipnu-nu .pm-search svg{width:14px;height:14px;opacity:.65;flex:none}\n#ipnu-nu .pm-search input{flex:1;background:transparent;border:0;outline:none;color:#eaf3ff;font-size:12.5px}\n#ipnu-nu .pm-search input::placeholder{color:var(--text-muted)}\n#ipnu-nu .pm-list{flex:1;min-height:0;overflow-y:auto;padding:0 18px 12px;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;align-content:start}\n#ipnu-nu .pm-list::-webkit-scrollbar{width:7px}\n#ipnu-nu .pm-list::-webkit-scrollbar-thumb{background:rgba(120,180,255,.22);border-radius:999px}\n#ipnu-nu .pm-card{display:flex;flex-direction:column;gap:6px;text-align:left;padding:10px 11px;border-radius:11px;border:1px solid var(--line-2);background:rgba(4,16,31,.32);transition:.15s;cursor:pointer}\n#ipnu-nu .pm-card:hover{border-color:var(--primary-border);background:rgba(46,125,255,.12);transform:translateY(-1px)}\n#ipnu-nu .pm-card.on{border-color:#3fd8ff;background:rgba(63,216,255,.10);box-shadow:inset 0 0 0 1px rgba(63,216,255,.35)}\n#ipnu-nu .pm-card .cn{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:700;color:#fff}\n#ipnu-nu .pm-card .cn .cur{margin-left:auto;font-size:10px;font-weight:600;color:#8fe6ff;border:1px solid rgba(63,216,255,.36);border-radius:999px;padding:0 6px;line-height:16px;flex:none}\n#ipnu-nu .pm-card .cm{display:flex;align-items:center;gap:5px;font-size:10.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden}\n#ipnu-nu .pm-card .ct{font-size:11px;color:var(--text-dim);line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}\n#ipnu-nu .pm-card .cf{display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--text-muted);margin-top:1px}\n#ipnu-nu .pm-card .cf b{font-weight:600;color:#9fc0e8}\n#ipnu-nu .pm-empty{grid-column:1/-1;text-align:center;color:var(--text-muted);font-size:12px;padding:36px 0}\n#ipnu-nu .pm-foot{display:flex;align-items:center;gap:10px;padding:11px 18px;border-top:1px solid var(--line-1);background:rgba(4,16,31,.28);flex:none}\n#ipnu-nu .pm-tip{font-size:11px;color:var(--text-muted);line-height:1.5}\n#ipnu-nu .pb-toast{position:absolute;left:50%;bottom:74px;transform:translateX(-50%) translateY(8px);z-index:80;padding:8px 16px;border-radius:999px;background:rgba(10,37,66,.97);border:1px solid rgba(63,216,255,.42);color:#eaf6ff;font-size:12.5px;box-shadow:0 12px 30px rgba(0,0,0,.45);opacity:0;transition:.2s;pointer-events:none;white-space:nowrap}\n#ipnu-nu .pb-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}\n#ipnu-nu .nu-page{display:flex;align-items:flex-end;gap:16px;flex:none;margin-bottom:13px}\n#ipnu-nu .nu-page .ph-txt{flex:1;min-width:0}\n#ipnu-nu .nu-state-pill{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 12px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid var(--line-2);background:var(--ov-07);color:var(--text-dim);white-space:nowrap}\n#ipnu-nu .nu-state-pill i{width:7px;height:7px;border-radius:50%;background:currentColor}\n#ipnu-nu .app.nu-running .nu-state-pill{color:#7be8b6;border-color:rgba(73,224,160,.34);background:rgba(73,224,160,.09)}\n#ipnu-nu .app.nu-running .nu-state-pill i{box-shadow:0 0 8px currentColor;animation:blink 1.6s infinite}\n@keyframes blink{0%,100%{opacity:1}50%{opacity:.35}}\n#ipnu-nu #nuRunBtn.stop{background:linear-gradient(135deg,#ff7b7b,#e85555);box-shadow:0 6px 18px rgba(232,85,85,.32)}\n#ipnu-nu .nu-hero{flex:none;display:flex;align-items:stretch;gap:0;padding:0;overflow:hidden;margin-bottom:13px}\n#ipnu-nu .hero-l{display:flex;align-items:center;gap:14px;padding:14px 18px 14px 16px;flex:none;width:288px;border-right:1px solid var(--line-1)}\n#ipnu-nu .orb{width:52px;height:52px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;position:relative;background:radial-gradient(circle at 35% 30%,rgba(120,180,255,.30),rgba(10,37,66,.9));border:1px solid var(--line-3);color:var(--text-muted);font-size:19px}\n#ipnu-nu .app.nu-running .orb{color:#7be8b6;border-color:rgba(73,224,160,.4);background:radial-gradient(circle at 35% 30%,rgba(73,224,160,.32),rgba(10,37,66,.9))}\n#ipnu-nu .app.nu-running .orb::before,#ipnu-nu .app.nu-running .orb::after{content:\"\";position:absolute;inset:-1px;border-radius:50%;border:1px solid rgba(73,224,160,.5);animation:ring 2.2s ease-out infinite}\n#ipnu-nu .app.nu-running .orb::after{animation-delay:1.1s}\n@keyframes ring{0%{transform:scale(1);opacity:.7}100%{transform:scale(1.75);opacity:0}}\n#ipnu-nu .hero-l .hl-t{font-size:15px;font-weight:700;color:#fff;line-height:1.3}\n#ipnu-nu .hero-l .hl-s{font-size:11.5px;color:var(--text-muted);margin-top:4px;line-height:1.5}\n#ipnu-nu .hero-r{flex:1;min-width:0;display:flex;flex-direction:column;padding:11px 16px 11px}\n#ipnu-nu .hstats{display:flex;align-items:center;gap:0}\n#ipnu-nu .hstat{flex:1;min-width:0;padding:0 14px;border-left:1px solid var(--line-1)}\n#ipnu-nu .hstat:first-child{border-left:0;padding-left:2px}\n#ipnu-nu .hstat .k{font-size:11px;color:var(--text-muted);white-space:nowrap}\n#ipnu-nu .hstat .v{font-size:21px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums;line-height:1.25;margin-top:2px;white-space:nowrap}\n#ipnu-nu .hstat .v small{font-size:11.5px;font-weight:400;color:var(--text-muted);margin-left:3px}\n#ipnu-nu .hstat.dim .v{color:#5f7ea6}\n#ipnu-nu .hstat .sub{font-size:11px;color:var(--text-muted);margin-top:1px;white-space:nowrap}\n#ipnu-nu .hstat .sub b{color:#9fc0e8;font-weight:600}\n#ipnu-nu .hprog{margin-top:9px;padding-top:9px;border-top:1px dashed var(--line-1);display:flex;flex-direction:column;gap:7px;min-height:0}\n#ipnu-nu .hp-row{display:flex;align-items:center;gap:9px;font-size:11.5px}\n#ipnu-nu .hp-row .nm{width:96px;flex:none;color:#eaf3ff;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#ipnu-nu .hp-row .bar{flex:1;height:7px;border-radius:999px;background:rgba(120,180,255,.10);overflow:hidden;position:relative}\n#ipnu-nu .hp-row .bar i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#2e7dff,#3fd8ff);box-shadow:0 0 10px rgba(63,216,255,.35)}\n#ipnu-nu .hp-row .bar.amber i{background:linear-gradient(90deg,#ffb547,#ffd28a);box-shadow:0 0 10px rgba(255,181,71,.3)}\n#ipnu-nu .hp-row .pc{width:34px;text-align:right;color:#8fe6ff;font-weight:600;font-variant-numeric:tabular-nums;flex:none}\n#ipnu-nu .hp-row .st{width:176px;flex:none;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right}\n#ipnu-nu .hp-row .st b{color:#ffd28a;font-weight:600}\n#ipnu-nu .app:not(.nu-running) .only-run{display:none!important}\n#ipnu-nu .app:not(.nu-running):not(.nu-paused) .only-live{display:none!important}\n#ipnu-nu .app.nu-running .only-idle,#ipnu-nu .app.nu-paused .only-idle{display:none!important}\n#ipnu-nu .app:not(.nu-paused) .only-pause{display:none!important}\n#ipnu-nu .app.nu-paused .nu-state-pill{color:#ffd28a;border-color:rgba(255,181,71,.34);background:rgba(255,181,71,.09)}\n#ipnu-nu .app.nu-paused .nu-state-pill i{box-shadow:0 0 8px currentColor}\n#ipnu-nu .app.nu-paused .orb{color:#ffd28a;border-color:rgba(255,181,71,.42);background:radial-gradient(circle at 35% 30%,rgba(255,181,71,.30),rgba(10,37,66,.9))}\n#ipnu-nu .app.nu-paused .orb::before{content:\"\";position:absolute;inset:-1px;border-radius:50%;border:1px solid rgba(255,181,71,.5);animation:ring 2.2s ease-out infinite}\n#ipnu-nu .hp-row .pact{flex:none;height:22px;padding:0 8px;border-radius:7px;font-size:10.5px;font-weight:600;color:#ffe3b0;background:rgba(255,181,71,.12);border:1px solid rgba(255,181,71,.38);white-space:nowrap;transition:.15s}\n#ipnu-nu .hp-row .pact:hover{background:rgba(255,181,71,.24);color:#fff}\n#ipnu-nu .hp-row.paused .st{width:auto;flex:none}\n#ipnu-nu .hero-empty{display:flex;align-items:center;gap:8px;margin-top:10px;padding-top:9px;border-top:1px dashed var(--line-1);font-size:11.5px;color:var(--text-muted)}\n#ipnu-nu .hero-empty b{color:#9fc0e8;font-weight:600}\n#ipnu-nu .nu-grid{flex:none;display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,1fr);gap:14px;margin-bottom:13px}\n#ipnu-nu .nu-card-h{display:flex;align-items:center;gap:9px;padding:12px 14px 10px;flex:none}\n#ipnu-nu .nu-card-h .ic{width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:var(--primary-soft);border:1px solid var(--primary-border);color:#8ec0ff;font-size:12px;flex:none;font-weight:700}\n#ipnu-nu .nu-card-h .t{font-size:13.5px;font-weight:700;color:#fff}\n#ipnu-nu .nu-card-h .sub{font-size:11px;color:var(--text-muted);margin-left:2px}\n#ipnu-nu .nu-card-h .right{margin-left:auto;display:flex;align-items:center;gap:6px}\n#ipnu-nu .nu-card-b{padding:0 14px 12px;flex:1;min-height:0}\n#ipnu-nu .nu-lead{font-size:11.5px;color:var(--text-muted);line-height:1.55;margin:0 0 9px}\n#ipnu-nu .arow{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:11px;border:1px solid var(--line-1);background:rgba(4,16,31,.24);margin-bottom:7px}\n#ipnu-nu .arow:hover{border-color:var(--line-3)}\n#ipnu-nu .arow.on{border-color:var(--primary-border);background:linear-gradient(90deg,rgba(46,125,255,.15),rgba(4,16,31,.2))}\n#ipnu-nu .arow.dis{opacity:.52;background:transparent}\n#ipnu-nu .ck{width:18px;height:18px;border-radius:6px;border:1px solid var(--line-3);flex:none;display:inline-flex;align-items:center;justify-content:center;background:rgba(4,16,31,.5);color:transparent;font-size:11px;font-weight:800}\n#ipnu-nu .arow.on .ck{background:linear-gradient(135deg,#3f8dff,#2e7dff);border-color:transparent;color:#fff}\n#ipnu-nu .arow .av{width:30px;height:30px;font-size:12px}\n#ipnu-nu .arow .am{flex:1;min-width:0}\n#ipnu-nu .arow .an{font-size:12.5px;font-weight:600;color:#eaf3ff;display:flex;align-items:center;gap:6px;white-space:nowrap;overflow:hidden}\n#ipnu-nu .arow .an em{font-style:normal;font-weight:400;font-size:11px;color:var(--text-muted)}\n#ipnu-nu .arow .as{font-size:11px;color:var(--text-muted);margin-top:2px;display:flex;align-items:center;gap:5px}\n#ipnu-nu .arow .as i{width:6px;height:6px;border-radius:50%;background:var(--accent-green);display:inline-block}\n#ipnu-nu .arow .as.off i{background:#5f7ea6}\n#ipnu-nu .arow .aright{flex:none;display:flex;align-items:center;gap:6px}\n#ipnu-nu .asub{margin:-3px 0 8px 38px;padding:8px 10px 8px 12px;border-left:2px solid rgba(46,125,255,.45);display:flex;flex-direction:column;gap:7px}\n#ipnu-nu .asub .kw-row{display:flex;align-items:center;gap:8px}\n#ipnu-nu .asub .kw-row label{font-size:11px;color:var(--text-muted);flex:none;width:58px}\n#ipnu-nu .asub .kw-row .inp{height:30px;font-size:12px;border-radius:8px;flex:1;background:rgba(4,16,31,.42)}\n#ipnu-nu .asub .bind-row{display:flex;align-items:center;gap:7px;font-size:11px;color:var(--text-muted)}\n#ipnu-nu .nu-links{display:flex;align-items:center;gap:12px;margin-top:2px}\n#ipnu-nu .nu-links a{font-size:11.5px;color:#7db3ff;cursor:pointer}\n#ipnu-nu .nu-links a:hover{color:#fff}\n#ipnu-nu .rblock{padding:10px 0 11px;border-bottom:1px dashed var(--line-1)}\n#ipnu-nu .rblock:first-child{padding-top:2px}\n#ipnu-nu .rblock:last-child{border-bottom:0;padding-bottom:0}\n#ipnu-nu .rb-head{display:flex;align-items:center;gap:7px;margin-bottom:8px}\n#ipnu-nu .rb-head .rk{font-size:12.5px;font-weight:600;color:#eaf3ff}\n#ipnu-nu .rb-head .rh{font-size:11px;color:var(--text-muted)}\n#ipnu-nu .rb-head .presets{margin-left:auto;display:flex;gap:4px}\n#ipnu-nu .presets button{height:22px;padding:0 8px;border-radius:999px;font-size:10.5px;color:var(--text-muted);border:1px solid transparent}\n#ipnu-nu .presets button:hover{color:#bfe0ff}\n#ipnu-nu .presets button.on{color:#8ec0ff;background:var(--primary-soft);border-color:var(--primary-border);font-weight:600}\n#ipnu-nu .range-row{display:flex;align-items:center;gap:8px;margin-bottom:8px}\n#ipnu-nu .numbox{display:inline-flex;align-items:center;height:34px;border-radius:9px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);padding:0 4px 0 10px;min-width:88px}\n#ipnu-nu .numbox input{width:44px;background:transparent;border:0;outline:none;color:#fff;font-size:15px;font-weight:700;font-variant-numeric:tabular-nums}\n#ipnu-nu .numbox .u{font-size:11px;color:var(--text-muted);padding-right:6px}\n#ipnu-nu .range-row .sep{color:var(--text-muted)}\n#ipnu-nu .dual{flex:1;position:relative;height:6px;border-radius:999px;background:rgba(120,180,255,.13);margin:0 4px}\n#ipnu-nu .dual i{position:absolute;top:0;bottom:0;border-radius:999px;background:linear-gradient(90deg,#2e7dff,#3fd8ff)}\n#ipnu-nu .dual b{position:absolute;top:50%;width:14px;height:14px;border-radius:50%;background:#eaf6ff;border:2px solid #2e7dff;transform:translate(-50%,-50%);box-shadow:0 2px 6px rgba(0,0,0,.4)}\n#ipnu-nu .scale{display:flex;justify-content:space-between;font-size:10px;color:#5f7ea6;padding:0 2px;margin-top:-3px;margin-bottom:6px}\n#ipnu-nu .engage{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}\n#ipnu-nu .eng{border-radius:11px;border:1px solid var(--line-1);background:rgba(4,16,31,.24);padding:8px 10px 9px}\n#ipnu-nu .eng .ek{display:flex;align-items:center;gap:5px;font-size:11.5px;color:var(--text-dim);margin-bottom:5px}\n#ipnu-nu .eng .ek span.ico{font-size:11px}\n#ipnu-nu .eng .ev{display:flex;align-items:baseline;gap:2px;font-size:19px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums}\n#ipnu-nu .eng .ev small{font-size:11px;font-weight:400;color:var(--text-muted)}\n#ipnu-nu .eng .ebar{height:4px;border-radius:999px;background:rgba(120,180,255,.12);margin-top:6px;overflow:hidden}\n#ipnu-nu .eng .ebar i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#2e7dff,#3fd8ff)}\n#ipnu-nu .eng.c2 .ebar i{background:linear-gradient(90deg,#a78bfa,#d3c2ff)}\n#ipnu-nu .eng.c3 .ebar i{background:linear-gradient(90deg,#49e0a0,#9ff5cf)}\n#ipnu-nu .rules{flex:none;display:flex;align-items:center;gap:10px;padding:9px 14px;margin-bottom:13px;border-radius:12px;background:rgba(63,216,255,.05);border:1px solid rgba(63,216,255,.18)}\n#ipnu-nu .rules .ri{width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:rgba(63,216,255,.12);color:#8fe6ff;font-size:13px;flex:none}\n#ipnu-nu .rules .rt{font-size:12px;color:var(--text-dim);flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#ipnu-nu .rules .rt b{color:#fff;font-weight:600}\n#ipnu-nu .rules .rt em{font-style:normal;color:#ffb347}\n#ipnu-nu .rules button{font-size:11.5px;color:#7db3ff;flex:none;white-space:nowrap}\n#ipnu-nu .rules button:hover{color:#fff}\n#ipnu-nu .rec{flex:none;min-height:0;overflow:hidden}\n#ipnu-nu .rec-h{display:flex;align-items:center;gap:8px;padding:11px 14px 0;flex:none}\n#ipnu-nu .rec-h .ic{width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:var(--primary-soft);border:1px solid var(--primary-border);color:#8ec0ff;font-size:12px;flex:none}\n#ipnu-nu .rec-h .t{font-size:13.5px;font-weight:700;color:#fff}\n#ipnu-nu .rec-tabs{display:flex;align-items:center;gap:2px;margin-left:10px}\n#ipnu-nu .rec-tabs button{height:26px;padding:0 10px;border-radius:8px;font-size:11.5px;color:var(--text-muted);display:inline-flex;align-items:center;gap:5px}\n#ipnu-nu .rec-tabs button b{font-weight:600;font-variant-numeric:tabular-nums;opacity:.8}\n#ipnu-nu .rec-tabs button.on{background:var(--primary-soft);color:#8ec0ff;font-weight:600}\n#ipnu-nu .rec-h .ract{margin-left:auto;display:flex;gap:6px}\n#ipnu-nu .rec-h .ract .btn{height:28px;padding:0 11px;font-size:11.5px;border-radius:8px}\n#ipnu-nu .btn.danger-ghost{color:#ff9a9a;border-color:rgba(255,107,107,.28);background:rgba(255,107,107,.06)}\n#ipnu-nu .btn.danger-ghost:hover{background:rgba(255,107,107,.14);color:#ffc2c2}\n#ipnu-nu table.rtab{width:100%;border-collapse:collapse;margin-top:9px}\n#ipnu-nu table.rtab th{font-size:11px;font-weight:500;color:var(--text-muted);text-align:left;padding:7px 10px;background:rgba(120,180,255,.05);border-top:1px solid var(--line-1);border-bottom:1px solid var(--line-1);white-space:nowrap}\n#ipnu-nu table.rtab th:first-child,#ipnu-nu table.rtab td:first-child{padding-left:16px;width:34px}\n#ipnu-nu table.rtab td{font-size:12px;color:var(--text-sec);padding:8px 10px;border-bottom:1px solid var(--line-1);vertical-align:middle;white-space:nowrap}\n#ipnu-nu table.rtab tr:hover td{background:rgba(120,180,255,.04)}\n#ipnu-nu table.rtab tr.run td{background:linear-gradient(90deg,rgba(46,125,255,.10),rgba(46,125,255,.02))}\n#ipnu-nu table.rtab td .t2{font-size:11px;color:var(--text-muted);margin-top:2px;display:flex;align-items:center;gap:5px}\n#ipnu-nu table.rtab td .t2.act{color:#9fc0e8}\n#ipnu-nu table.rtab td .t2.act b{font-weight:400;color:#7798bf}\n#ipnu-nu .acc-stack{display:flex;align-items:center}\n#ipnu-nu .acc-stack .av{width:22px;height:22px;font-size:10px;border:2px solid #0b2b4f;margin-left:-6px}\n#ipnu-nu .acc-stack .av:first-child{margin-left:0}\n#ipnu-nu .acc-stack .an{margin-left:7px;color:#eaf3ff}\n#ipnu-nu .status{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600}\n#ipnu-nu .status i{width:6px;height:6px;border-radius:50%;background:currentColor}\n#ipnu-nu .status.run{color:#7be8b6}\n#ipnu-nu .status.done{color:#9fc0e8}\n#ipnu-nu .status.stop{color:#ffd28a}\n#ipnu-nu .status.fail{color:#ff9a9a}\n#ipnu-nu .mini-bar{width:74px;height:4px;border-radius:999px;background:rgba(120,180,255,.14);margin-top:5px;overflow:hidden}\n#ipnu-nu .mini-bar i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#2e7dff,#3fd8ff)}\n#ipnu-nu .chip .pbsrc{margin-left:2px;font-size:9px;font-weight:700;color:#8ec0ff;background:rgba(46,125,255,.2);border:1px solid rgba(120,180,255,.3);border-radius:4px;padding:0 4px;line-height:14px;flex:none}\n#ipnu-nu .asub .kw-row .inp::placeholder{color:#647fa3}\n#ipnu-nu .kw-pb{margin-top:6px;padding:7px 9px 8px;border-radius:10px;background:linear-gradient(135deg,rgba(46,125,255,.10),rgba(63,216,255,.03));border:1px solid rgba(120,180,255,.22)}\n#ipnu-nu .kw-pb.off{background:rgba(4,16,31,.30);border:1px dashed var(--line-2)}\n#ipnu-nu .kw-pb-h{display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--text-muted);margin-bottom:6px;white-space:nowrap;overflow:hidden;min-height:16px}\n#ipnu-nu .kw-pb-h .pk{font-size:9.5px;font-weight:700;color:#8ec0ff;background:rgba(46,125,255,.18);border:1px solid var(--primary-border);border-radius:4px;padding:0 4px;line-height:15px;flex:none;letter-spacing:.02em}\n#ipnu-nu .kw-pb-h .pk.off{color:var(--text-muted);background:var(--ov-07);border-color:var(--line-2)}\n#ipnu-nu .kw-pb-h em{font-style:normal;color:#cfe4ff;font-weight:600}\n#ipnu-nu .kw-pb-h .ln{flex:1;min-width:6px;height:1px;background:var(--line-1)}\n#ipnu-nu .kw-pb-h .tip{flex:none;color:#5f8dc4}\n#ipnu-nu .kw-pb-h .go{flex:none;color:#7db3ff;font-size:10.5px;padding:0}\n#ipnu-nu .kw-pb-h .go:hover{color:#fff}\n#ipnu-nu .kw-chips{display:flex;flex-wrap:wrap;gap:5px}\n#ipnu-nu .kwc{display:inline-flex;align-items:center;gap:4px;height:23px;padding:0 8px;border-radius:999px;border:1px solid var(--line-2);background:rgba(4,16,31,.42);font-size:10.5px;color:var(--text-dim);transition:.15s;max-width:100%;white-space:nowrap}\n#ipnu-nu .kwc i{width:5px;height:5px;border-radius:50%;background:#ffb547;flex:none}\n#ipnu-nu .kwc.l2 i{background:#3fd8ff}\n#ipnu-nu .kwc.l3 i{background:#7798bf}\n#ipnu-nu .kwc:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.18)}\n#ipnu-nu .kwc.used{border-color:rgba(46,125,255,.48);background:rgba(46,125,255,.16);color:#cfe6ff}\n#ipnu-nu .kwc.used::after{content:\"✓\";font-size:9px;color:#8fe6ff;font-weight:700}\n#ipnu-nu .kw-off-s{font-size:10.5px;color:var(--text-muted);line-height:1.55}\n#ipnu-nu .kw-hint{display:flex;align-items:flex-start;gap:6px;font-size:10.5px;color:var(--text-muted);line-height:1.55}\n#ipnu-nu .kw-hint::before{content:\"\";width:5px;height:5px;border-radius:50%;background:#3fd8ff;flex:none;margin-top:5px;opacity:.7}\n#ipnu-nu .kw-hint b{color:#9fc0e8;font-weight:600}\n#ipnu-nu .judge{display:flex;flex-direction:column;gap:6px}\n#ipnu-nu .jg{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:9px;background:rgba(4,16,31,.3);border:1px solid var(--line-1)}\n#ipnu-nu .jg .n{width:18px;height:18px;border-radius:50%;background:var(--primary-soft);border:1px solid var(--primary-border);color:#8ec0ff;font-size:10.5px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;flex:none}\n#ipnu-nu .jg .jt{display:flex;align-items:baseline;gap:8px;min-width:0;white-space:nowrap;overflow:hidden}\n#ipnu-nu .jg .jt b{font-size:12px;font-weight:600;color:#eaf3ff;flex:none}\n#ipnu-nu .jg .jt span{font-size:11px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis}\n#ipnu-nu .jg.hit{border-color:rgba(73,224,160,.26);background:rgba(73,224,160,.06)}\n#ipnu-nu .jg.hit .n{background:rgba(73,224,160,.16);border-color:rgba(73,224,160,.42);color:#7be8b6}\n#ipnu-nu .jg.hit .jt span{color:#9fe0c6}\n#ipnu-nu .jg.skip .n{background:var(--ov-07);border-color:var(--line-2);color:var(--text-muted)}\n#ipnu-nu .judge-note{font-size:10.5px;color:var(--text-muted);line-height:1.55;margin-top:7px}\n#ipnu-nu .judge-note b{color:#9fc0e8;font-weight:600}\n#ipnu-nu{position:absolute;left:0;right:0;top:64px;bottom:0;z-index:50;display:none;overflow:hidden;font-family:\"Microsoft YaHei\",\"PingFang SC\",\"Segoe UI\",system-ui,sans-serif;color:var(--text-sec);font-size:13px;-webkit-font-smoothing:antialiased;--primary:#2e7dff;--primary-strong:#4b93ff;--primary-soft:rgba(46,125,255,.16);--primary-border:rgba(46,125,255,.42);--accent-cyan:#3fd8ff;--accent-green:#49e0a0;--accent-amber:#ffb547;--accent-red:#ff6b6b;--accent-violet:#a78bfa;--text-main:#ffffff;--text-sec:#d6e7fa;--text-dim:#9fc0e8;--text-muted:#7798bf;--line-1:rgba(120,180,255,.10);--line-2:rgba(120,180,255,.16);--line-3:rgba(120,180,255,.24);--card:rgba(10,37,66,.62);--card-solid:#0a2542;--bg-app:#04101f;--ov-04:rgba(120,180,255,.05);--ov-07:rgba(120,180,255,.07);--ov-12:rgba(120,180,255,.12);--ov-16:rgba(120,180,255,.16);}\r\n#ipnu-nu.open{display:block}\r\n#ipnu-nu *,#ipnu-nu *::before,#ipnu-nu *::after{box-sizing:border-box}\r\n#ipnu-nu [hidden]{display:none!important}\r\n#ipnu-nu button{font-family:inherit;cursor:pointer;border:0;background:none;color:inherit;padding:0}\r\n#ipnu-nu input,#ipnu-nu textarea,#ipnu-nu select{font-family:inherit}\r\n#ipnu-nu .num{font-variant-numeric:tabular-nums}\r\n#ipnu-nu .app{display:flex;height:100%;border:0;border-radius:0;box-shadow:none;background:linear-gradient(180deg,#0b2b4f 0%,#08203c 46%,#04101f 100%)}\r\n#ipnu-nu .content{overflow-y:auto;overflow-x:hidden;padding-bottom:22px}\r\n#ipnu-nu .content::before{pointer-events:none}\r\n#ipnu-nu .numbox input::-webkit-outer-spin-button,#ipnu-nu .numbox input::-webkit-inner-spin-button,#ipnu-nu .eng .ev input::-webkit-outer-spin-button,#ipnu-nu .eng .ev input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}\r\n#ipnu-nu .numbox input[type=number],#ipnu-nu .eng .ev input[type=number]{-moz-appearance:textfield}\r\n#ipnu-nu .eng .ev input{width:38px;background:transparent!important;border:0!important;outline:none!important;box-shadow:none!important;color:#fff;font-size:19px;font-weight:700;font-variant-numeric:tabular-nums;padding:0;text-align:left;height:auto!important}\r\n#ipnu-nu .asub .kw-row .inp{color:#eaf3ff}\r\n#ipnu-nu .asub .kw-row .inp:disabled{opacity:.7;cursor:not-allowed}\r\n#ipnu-nu .numbox input:disabled,#ipnu-nu .eng .ev input:disabled{color:#9fc0e8;cursor:not-allowed}\r\n#ipnu-nu .rblock.locked{opacity:.72}\r\n#ipnu-nu .presets button:disabled{cursor:not-allowed;opacity:.5}\r\n#ipnu-nu .arow.locked{cursor:not-allowed}\r\n#ipnu-nu .nu-links a{cursor:pointer}\r\n#ipnu-nu .rtab-wrap{overflow-y:auto;max-height:360px;margin-top:6px;flex:none;min-height:0}\r\n#ipnu-nu table.rtab{margin-top:0}\r\n#ipnu-nu table.rtab thead th{position:static;background:#0b2a4c}\r\n#ipnu-nu .rec-empty{padding:26px 10px;text-align:center;color:var(--text-muted);font-size:12px;line-height:1.8}\r\n#ipnu-nu .rec-empty b{display:block;color:var(--text-dim);font-size:13px;margin-bottom:3px}\r\n#ipnu-nu .rules-all{margin:-6px 0 13px;padding:10px 14px 10px 36px;border-radius:12px;background:rgba(63,216,255,.05);border:1px solid rgba(63,216,255,.18);font-size:12px;color:var(--text-dim);line-height:1.85}\r\n#ipnu-nu .rules-all ol{margin:0;padding-left:16px}\r\n#ipnu-nu .rules-all li{margin:2px 0}\r\n#ipnu-nu .rules .rt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}\r\n#ipnu-nu .rules button{flex:none}\r\n#ipnu-nu .empty-acc{padding:18px 6px;text-align:center;color:var(--text-muted);font-size:12px;line-height:1.8}\r\n#ipnu-nu .empty-acc .btn{margin-top:8px}\r\n#ipnu-nu .hp-row .pact{cursor:pointer}\r\n#ipnu-nu .nu-card-b .kw-hint b{color:#d6e7fa;font-weight:600}\r\n#ipnu-nu .pct-hint{font-size:11px;color:var(--text-muted);margin-top:2px}\r\n#ipnu-nu .rec-tabs button b{font-weight:700}\r\n#ipnu-nu .ck.on{background:linear-gradient(135deg,#3f8dff,#2e7dff);border-color:transparent;color:#fff}\r\n#ipnu-nu table.rtab tr.rgrp{cursor:pointer}\r\n#ipnu-nu table.rtab tr.rgrp:hover td{background:rgba(120,180,255,.05)}\r\n#ipnu-nu table.rtab tr.rgrp.open td{background:rgba(46,125,255,.08)}\r\n#ipnu-nu .ttag{display:inline-block;padding:0 6px;height:17px;line-height:16px;border-radius:5px;background:rgba(63,216,255,.10);border:1px solid rgba(63,216,255,.28);color:#8fd8ff;font-size:10.5px;font-weight:600;margin-right:6px;vertical-align:1px}\r\n#ipnu-nu .caret{display:inline-block;width:11px;margin-right:4px;color:var(--text-muted);font-size:10px;transition:transform .15s}\r\n#ipnu-nu tr.rgrp.open .caret{transform:rotate(90deg);color:#8ec0ff}\r\n#ipnu-nu table.rtab tr.rchild td{background:rgba(5,20,40,.5);padding-top:6px;padding-bottom:6px;font-size:11.5px;border-bottom:1px solid var(--line-1)}\r\n#ipnu-nu table.rtab tr.rchild:hover td{background:rgba(120,180,255,.05)}\r\n#ipnu-nu table.rtab tr.rchild td.ch-acc{padding-left:28px}\r\n#ipnu-nu .rch-name{color:#d6e7fa;font-size:12px;margin-left:7px}\r\n#ipnu-nu .rchild .acc-stack .av{width:20px;height:20px;font-size:10px;border-color:#0a2242}\r\n#ipnu-nu .rchild .status{font-size:11px;font-weight:500}\r\n#ipnu-nu .btn.danger-ghost:disabled,#ipnu-nu .btn.text:disabled{opacity:.4;cursor:not-allowed}\r\n#ipnu-nu .arow{cursor:pointer}\r\n#ipnu-nu .st-warn{color:#ffd28a!important}\r\n#ipnu-nu ::-webkit-scrollbar{width:6px;height:6px}\r\n#ipnu-nu ::-webkit-scrollbar-thumb{background:rgba(120,180,255,.22);border-radius:3px}\r\n#ipnu-nu ::-webkit-scrollbar-track{background:transparent}\r\nbody.ipnu-nu-open .content-scroll-area{overflow:hidden!important}\r\nbody.ipnu-nu-open .account-nurture{visibility:hidden!important}\r\n/* ===== 账号展开区：IP 人设下拉（与账号池同口径：不使用智能体 / 各人设名；选完即写回 config.accountPersonas） ===== */\r\n#ipnu-nu .asub .psel-row{position:relative}\r\n#ipnu-nu .psel{position:relative;flex:1;min-width:0}\r\n#ipnu-nu .psel-btn{display:flex;align-items:center;gap:6px;width:100%;height:30px;padding:0 8px 0 6px;border-radius:8px;border:1px solid var(--line-2);background:rgba(4,16,31,.42);color:#eaf3ff;font-size:12px;text-align:left;transition:border-color .15s,background .15s,box-shadow .15s}\r\n#ipnu-nu .psel-btn:hover{border-color:var(--primary-border);background:rgba(46,125,255,.12)}\r\n#ipnu-nu .psel.open .psel-btn{border-color:var(--primary-border);background:rgba(46,125,255,.14);box-shadow:0 0 0 3px rgba(46,125,255,.12)}\r\n#ipnu-nu .psel-btn .av{width:20px;height:20px;font-size:10px}\r\n#ipnu-nu .pico{width:20px;height:20px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;font-size:11px;line-height:1;color:var(--text-muted);background:var(--ov-07);border:1px dashed var(--line-3)}\r\n#ipnu-nu .psel-cur{flex:none;max-width:264px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:#eaf3ff}\r\n#ipnu-nu .psel-cur.off{font-weight:400;color:var(--text-dim)}\r\n#ipnu-nu .psel-cur em{font-style:normal;margin-left:6px;font-size:10.5px;font-weight:400;color:var(--text-muted)}\r\n#ipnu-nu .psel-tag{flex:none;font-size:9.5px;font-weight:700;color:#8ec0ff;background:rgba(46,125,255,.18);border:1px solid var(--primary-border);border-radius:4px;padding:0 4px;line-height:15px;white-space:nowrap}\r\n#ipnu-nu .psel-btn .pcar{margin-left:auto;flex:none;color:var(--text-muted);transition:transform .15s}\r\n#ipnu-nu .psel.open .psel-btn .pcar{transform:rotate(180deg);color:#8ec0ff}\r\n#ipnu-nu .psel-menu{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:30;padding:5px;border-radius:11px;background:linear-gradient(180deg,#12365f,#0a2444);border:1px solid rgba(120,180,255,.34);box-shadow:0 16px 40px rgba(0,0,0,.5),inset 0 1px 0 rgba(160,210,255,.08);max-height:308px;overflow-y:auto}\r\n#ipnu-nu .psel.up .psel-menu{top:auto;bottom:calc(100% + 4px)}\r\n#ipnu-nu .psel-opt{display:flex;align-items:center;gap:7px;width:100%;padding:6px 7px;border-radius:8px;text-align:left;font-size:12px;color:var(--text-sec);min-height:34px}\r\n#ipnu-nu .psel-opt:hover{background:rgba(120,180,255,.12);color:#fff}\r\n#ipnu-nu .psel-opt.on{background:rgba(46,125,255,.22);color:#fff}\r\n#ipnu-nu .psel-opt .av{width:22px;height:22px;font-size:10px}\r\n#ipnu-nu .psel-opt .po-n{flex:none;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}\r\n#ipnu-nu .psel-opt .po-tag{flex:none;font-size:9.5px;font-weight:700;color:#8ec0ff;background:rgba(46,125,255,.16);border:1px solid rgba(120,180,255,.3);border-radius:4px;padding:0 4px;line-height:15px;white-space:nowrap}\r\n#ipnu-nu .psel-opt .po-d{flex:none;min-width:0;font-size:10.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\r\n#ipnu-nu .psel-opt .po-ck{margin-left:auto;flex:none;font-size:11px;font-weight:800;color:#8fe6ff;opacity:0;padding-left:4px}\r\n#ipnu-nu .psel-opt.on .po-ck{opacity:1}\r\n#ipnu-nu .psel-empty{padding:8px 8px 6px;font-size:11px;color:var(--text-muted)}\r\n#ipnu-nu .psel-foot{margin-top:4px;padding:6px 7px 3px;border-top:1px dashed var(--line-1)}\r\n#ipnu-nu .psel-go{font-size:11px;color:#7db3ff;padding:0}\r\n#ipnu-nu .psel-go:hover{color:#fff}\r\n\r\n/* ===== 养号节奏交互化：互动比例整卡可点 / 进度条可拖；总时长·停留双滑块可拖；判定规则 1、2 行可点开关 ===== */\r\n#ipnu-nu .eng{position:relative;cursor:pointer;transition:border-color .15s,background .15s,box-shadow .15s}\r\n#ipnu-nu .eng:hover{border-color:rgba(120,180,255,.4);background:rgba(8,28,52,.55)}\r\n#ipnu-nu .eng.on{border-color:rgba(63,216,255,.55);background:rgba(10,36,66,.7);box-shadow:0 0 0 2px rgba(63,216,255,.16)}\r\n#ipnu-nu .eng .ev input{cursor:pointer}\r\n#ipnu-nu .eng.on .ev input,#ipnu-nu .eng .ev input:focus{cursor:text}\r\n#ipnu-nu .rblock.locked .eng{cursor:default;box-shadow:none}\r\n#ipnu-nu .rblock.locked .eng:hover{border-color:var(--line-1);background:rgba(4,16,31,.24)}\r\n#ipnu-nu .eng .ebar{height:6px;margin-top:7px;position:relative;overflow:visible;cursor:pointer}\r\n#ipnu-nu .eng .ebar::after{content:\"\";position:absolute;left:0;right:0;top:-9px;bottom:-9px}\r\n#ipnu-nu .rblock.locked .eng .ebar{cursor:default}\r\n#ipnu-nu .rblock.locked .eng .ebar::after{display:none}\r\n#ipnu-nu .dual{cursor:pointer;touch-action:none}\r\n#ipnu-nu .dual b{cursor:grab;z-index:2}\r\n#ipnu-nu .dual b::after{content:\"\";position:absolute;left:-8px;right:-8px;top:-8px;bottom:-8px;border-radius:50%}\r\n#ipnu-nu .dual b:active{cursor:grabbing}\r\n#ipnu-nu .rblock.locked .dual{cursor:default}\r\n#ipnu-nu .rblock.locked .dual b{cursor:not-allowed}\r\n#ipnu-nu .judge .jg[data-jg]{cursor:pointer;transition:border-color .15s,background .15s,opacity .15s;user-select:none}\r\n#ipnu-nu .judge .jg[data-jg]:hover{border-color:rgba(120,180,255,.38);background:rgba(46,125,255,.1)}\r\n#ipnu-nu .judge .jg[data-jg]:focus-visible{outline:2px solid rgba(63,216,255,.6);outline-offset:1px}\r\n#ipnu-nu .judge .jg .jt{flex:1;min-width:0}\r\n#ipnu-nu .judge .jg .jsw{flex:none;width:30px;height:16px;border-radius:999px;background:rgba(120,180,255,.16);border:1px solid var(--line-3);position:relative;transition:background .18s,border-color .18s}\r\n#ipnu-nu .judge .jg .jsw i{position:absolute;top:1px;left:1px;width:12px;height:12px;border-radius:50%;background:#9fb8d6;transition:transform .18s,background .18s}\r\n#ipnu-nu .judge .jg[data-jg][aria-checked=\"true\"] .jsw{background:rgba(46,125,255,.55);border-color:rgba(63,216,255,.6)}\r\n#ipnu-nu .judge .jg[data-jg][aria-checked=\"true\"] .jsw i{transform:translateX(14px);background:#fff}\r\n#ipnu-nu .judge .jg.hit[data-jg][aria-checked=\"true\"] .jsw{background:rgba(73,224,160,.5);border-color:rgba(73,224,160,.72)}\r\n#ipnu-nu .judge .jg.off{opacity:.62;border-color:var(--line-1);background:rgba(4,16,31,.24)}\r\n#ipnu-nu .judge .jg.off .n{background:var(--ov-07);border-color:var(--line-2);color:var(--text-muted)}\r\n#ipnu-nu .judge .jg.off .jt b{color:#9fb8d6;text-decoration:line-through;text-decoration-color:rgba(160,190,230,.55)}\r\n#ipnu-nu .judge .jg.off .jt span{color:var(--text-muted)}\r\n#ipnu-nu .judge .jg.locked{cursor:not-allowed}\r\n#ipnu-nu .judge .jg .jtag{flex:none;font-size:9.5px;color:var(--text-muted);border:1px solid var(--line-2);border-radius:4px;padding:0 5px;line-height:15px}\r\n#ipnu-nu .judge .jg.na{opacity:.5}\r\n\r\n/* ===== 养号账号列表：真实头像（资料同步拿到的本人头像，失败回退首字色块） ===== */\r\n#ipnu-nu .avwrap{position:relative;display:inline-flex;width:30px;height:30px;flex:none}\r\n#ipnu-nu .avwrap .av{position:absolute;left:0;top:0;width:30px;height:30px}\r\n#ipnu-nu .avwrap img.avimg{display:block;object-fit:cover;opacity:0;transition:opacity .18s;background:#0a2542;border:1px solid rgba(120,180,255,.28);pointer-events:none}\r\n#ipnu-nu .avwrap img.avimg.ok{opacity:1}\r\n\r\n/* ===== 按账号启停：运行中的账号只锁自己 + 行内「停止」；页面不再整体锁死 ===== */\r\n#ipnu-nu .nu-act{display:inline-flex;align-items:center;gap:8px}\r\n#ipnu-nu #nuStopBtn{height:36px;padding:0 14px;font-size:12.5px;font-weight:600;border-radius:9px}\r\n#ipnu-nu .btn.primary:disabled{opacity:.45;cursor:not-allowed;box-shadow:none;filter:saturate(.6)}\r\n#ipnu-nu .arow.running{cursor:default;border-color:rgba(73,224,160,.36);background:linear-gradient(90deg,rgba(73,224,160,.12),rgba(4,16,31,.2))}\r\n#ipnu-nu .arow.running:hover{border-color:rgba(73,224,160,.5)}\r\n#ipnu-nu .arow.running.on{border-color:rgba(73,224,160,.46);background:linear-gradient(90deg,rgba(73,224,160,.14),rgba(4,16,31,.2))}\r\n#ipnu-nu .arow.running .ck{background:rgba(73,224,160,.24);border-color:rgba(73,224,160,.55);color:#7be8b6}\r\n#ipnu-nu .acc-stop{flex:none;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 9px;border-radius:7px;font-size:11px;font-weight:600;color:#ffb3b3;background:rgba(255,107,107,.10);border:1px solid rgba(255,107,107,.34);white-space:nowrap;transition:background .15s,border-color .15s,color .15s}\r\n#ipnu-nu .acc-stop:hover{background:rgba(255,107,107,.24);border-color:rgba(255,107,107,.62);color:#fff}\r\n#ipnu-nu .arow.dis .acc-stop{display:none}\r\n#ipnu-nu .hp-row.has-act .st{width:auto;flex:1;min-width:0}\r\n#ipnu-nu .hp-row .pact.stop{color:#ffb3b3;background:rgba(255,107,107,.10);border-color:rgba(255,107,107,.34)}\r\n#ipnu-nu .hp-row .pact.stop:hover{background:rgba(255,107,107,.24);color:#fff}\r\n\r\n/* ===== 账号设置默认折叠：只有点行内「设置」才展开，勾选不再自动展开（30 个号也不会全摊开） ===== */\r\n#ipnu-nu .acc-exp{flex:none;display:inline-flex;align-items:center;gap:3px;height:22px;padding:0 8px 0 9px;border-radius:7px;font-size:11px;font-weight:600;color:#a9c8ec;background:rgba(46,125,255,.08);border:1px solid var(--line-2);white-space:nowrap;transition:background .15s,border-color .15s,color .15s}\r\n#ipnu-nu .acc-exp:hover{color:#dff0ff;background:rgba(46,125,255,.18);border-color:var(--primary-border)}\r\n#ipnu-nu .acc-exp.open{color:#bfe0ff;background:rgba(46,125,255,.2);border-color:var(--primary-border)}\r\n#ipnu-nu .acc-exp .pcar{transition:transform .15s;width:12px;height:12px}\r\n#ipnu-nu .acc-exp.open .pcar{transform:rotate(180deg)}\r\n#ipnu-nu .acc-exp:focus-visible{outline:2px solid rgba(63,216,255,.6);outline-offset:1px}\r\n";
  var HTML = "<div class=\"app\" id=\"nuApp\">\r\n  <div class=\"main\">\r\n    <section class=\"content\">\r\n      <div class=\"nu-page\">\r\n        <div class=\"ph-txt\">\r\n          <h2 style=\"margin:0;font-size:21px;font-weight:700;color:#fff;line-height:1.25\">推荐流养号</h2>\r\n\r\n        </div>\r\n        <span class=\"nu-state-pill\" id=\"nuPill\"><i></i><span class=\"only-run\" id=\"nuPillRun\">运行中</span><span class=\"only-pause\" id=\"nuPillPause\">部分暂停</span><span class=\"only-idle\">未启动</span></span>\r\n        <span class=\"nu-act\">\r\n          <button class=\"btn danger-ghost\" id=\"nuStopBtn\" type=\"button\" hidden>■ 停止全部</button>\r\n          <button class=\"btn primary\" id=\"nuRunBtn\" style=\"height:36px;padding:0 16px\" type=\"button\"><span id=\"nuRunBtnTxt\">▶ 开始养号</span></button>\r\n        </span>\r\n      </div>\r\n\r\n      <!-- 运行面板 -->\r\n      <div class=\"card nu-hero\">\r\n        <div class=\"hero-l\">\r\n          <div class=\"orb\"><span class=\"only-run\">▶</span><span class=\"only-pause\">!</span><span class=\"only-idle\">Ⅱ</span></div>\r\n          <div>\r\n            <div class=\"hl-t only-run\" id=\"heroTxtRun\">—</div>\r\n            <div class=\"hl-t only-pause\" id=\"heroTxtPause\">—</div>\r\n            <div class=\"hl-t only-idle\">当前未启动养号</div>\r\n            <div class=\"hl-s only-run\" id=\"heroSubRun\"></div>\r\n            <div class=\"hl-s only-pause\" id=\"heroSubPause\">检测到平台限制提示：处理后从原进度接着跑，<b style=\"color:#ffd28a;font-weight:600\">等待不计入养号时长</b></div>\r\n            <div class=\"hl-s only-idle\">选好账号、设好节奏，点右上角「开始养号」</div>\r\n          </div>\r\n        </div>\r\n        <div class=\"hero-r\">\r\n          <div class=\"hstats\">\r\n            <div class=\"hstat\"><div class=\"k\">正在养号账号</div><div class=\"v\"><span class=\"only-live\" id=\"hsLive\">0</span><span class=\"only-idle\" style=\"color:#5f7ea6\">0</span><small id=\"hsAvail\">/ 0 个可用</small></div><div class=\"sub\" id=\"hsLiveSub\">—</div></div>\r\n            <div class=\"hstat\"><div class=\"k\">已浏览视频</div><div class=\"v\"><span class=\"only-live\" id=\"hsVideos\">0</span><span class=\"only-idle\" style=\"color:#5f7ea6\">0</span><small>个</small></div><div class=\"sub\">今天累计 <b id=\"hsToday\">0</b> 个</div></div>\r\n            <div class=\"hstat\"><div class=\"k\">互动次数</div><div class=\"v\"><span class=\"only-live\" id=\"hsInter\">0</span><span class=\"only-idle\" style=\"color:#5f7ea6\">0</span><small>次</small></div><div class=\"sub\">今天累计 <b id=\"hsInterToday\">0</b> 次（赞 <b id=\"hsLikesToday\">0</b> · 藏 <b id=\"hsCollectsToday\">0</b> · 链 <b id=\"hsLinksToday\">0</b>）</div></div>\r\n            <div class=\"hstat\"><div class=\"k\">预计结束</div><div class=\"v only-live\" style=\"font-size:19px\" id=\"hsEnd\">—</div><div class=\"v only-idle\" style=\"font-size:19px;color:#5f7ea6\">—</div><div class=\"sub\" id=\"hsDurSub\">随机总时长 120 ~ 200 分钟</div></div><div class=\"hstat\"><div class=\"k\">今天完成</div><div class=\"v\"><span id=\"hsTodayDone\">0</span><small>次</small></div><div class=\"sub\">今日已完成的养号</div></div>\r\n          </div>\r\n          <div class=\"hprog only-live\"><div id=\"nuProgRows\"></div></div>\r\n          <div class=\"hero-empty only-idle\">开始后会在这里显示每个账号的实时进度；详细轨迹可在「实况大屏」查看。</div>\r\n        </div>\r\n      </div>\r\n\r\n      <!-- 两张配置卡 -->\r\n      <div class=\"nu-grid\">\r\n        <!-- ① 账号与方向 -->\r\n        <div class=\"card\">\r\n          <div class=\"nu-card-h\"><span class=\"ic\">1</span><span class=\"t\">选择账号与养号方向</span><span class=\"sub\" id=\"nuSelCnt\">已选 0 个</span></div>\r\n          <div class=\"nu-card-b\">\r\n\r\n            <div id=\"nuAccList\"></div>\r\n            <div class=\"nu-links\"><a data-nav=\"账号池\">前往账号池管理账号 →</a><a data-nav=\"IP定位\">去 IP 定位看人设与方案 →</a></div>\r\n          </div>\r\n        </div>\r\n\r\n        <!-- ② 养号节奏 -->\r\n        <div class=\"card\">\r\n          <div class=\"nu-card-h\"><span class=\"ic\">2</span><span class=\"t\">养号节奏</span><span class=\"sub\" style=\"margin-left:auto;color:#7be8b6\" id=\"nuSaveState\">修改后自动保存 ✓</span></div>\r\n          <div class=\"nu-card-b\">\r\n            <div class=\"rblock\" data-block=\"dur\">\r\n              <div class=\"rb-head\">\r\n                <span class=\"rk\">养号总时长</span><span class=\"rh\">启动时在区间内随机取一个，模拟真人</span>\r\n                <span class=\"presets\" data-group=\"dur\"><button type=\"button\" data-a=\"30\" data-b=\"60\">30 分</button><button type=\"button\" data-a=\"60\" data-b=\"120\">1 小时</button><button type=\"button\" data-a=\"120\" data-b=\"200\">2–3 小时</button><button type=\"button\" data-a=\"240\" data-b=\"480\">半天</button></span>\r\n              </div>\r\n              <div class=\"range-row\">\r\n                <span class=\"numbox\"><input id=\"durMin\" type=\"number\" min=\"1\" max=\"480\" value=\"120\"><span class=\"u\">分</span></span>\r\n                <span class=\"sep\">~</span>\r\n                <span class=\"numbox\"><input id=\"durMax\" type=\"number\" min=\"1\" max=\"480\" value=\"200\"><span class=\"u\">分</span></span>\r\n                <div class=\"dual\" id=\"durDual\"><i></i><b></b><b></b></div>\r\n              </div>\r\n              <div class=\"scale\"><span>0</span><span>2 小时</span><span>4 小时</span><span>6 小时</span><span>8 小时</span></div>\r\n            </div>\r\n\r\n            <div class=\"rblock\" data-block=\"stay\">\r\n              <div class=\"rb-head\">\r\n                <span class=\"rk\">视频停留</span><span class=\"rh\">留空按默认 8~25 秒</span>\r\n                <span class=\"presets\" data-group=\"stay\"><button type=\"button\" data-a=\"5\" data-b=\"12\">快刷</button><button type=\"button\" data-a=\"8\" data-b=\"25\">正常</button><button type=\"button\" data-a=\"10\" data-b=\"30\">慢刷</button></span>\r\n              </div>\r\n              <div class=\"range-row\">\r\n                <span class=\"numbox\"><input id=\"stayMin\" type=\"number\" min=\"1\" max=\"60\" value=\"10\"><span class=\"u\">秒</span></span>\r\n                <span class=\"sep\">~</span>\r\n                <span class=\"numbox\"><input id=\"stayMax\" type=\"number\" min=\"1\" max=\"60\" value=\"30\"><span class=\"u\">秒</span></span>\r\n                <div class=\"dual\" id=\"stayDual\"><i></i><b></b><b></b></div>\r\n              </div>\r\n              <div class=\"scale\"><span>1s</span><span>15s</span><span>30s</span><span>45s</span><span>60s</span></div>\r\n            </div>\r\n\r\n            <div class=\"rblock\">\r\n              <div class=\"rb-head\">\r\n                <span class=\"rk\">视频互动比例</span><span class=\"rh\">全局生效；0 = 关闭该项</span>\r\n              </div>\r\n              <div class=\"engage\">\r\n                <div class=\"eng\" data-eng=\"like\"><div class=\"ek\"><span class=\"ico\">♥</span>点赞</div><div class=\"ev\"><input id=\"likePct\" type=\"number\" min=\"0\" max=\"100\" value=\"20\" aria-label=\"点赞比例\"><small>%</small></div><div class=\"ebar\" title=\"点击或拖动设置比例\"><i id=\"likeBar\" style=\"width:20%\"></i></div></div>\r\n                <div class=\"eng c2\" data-eng=\"collect\"><div class=\"ek\"><span class=\"ico\">★</span>收藏</div><div class=\"ev\"><input id=\"collectPct\" type=\"number\" min=\"0\" max=\"100\" value=\"20\" aria-label=\"收藏比例\"><small>%</small></div><div class=\"ebar\" title=\"点击或拖动设置比例\"><i id=\"collectBar\" style=\"width:20%\"></i></div></div>\r\n                <div class=\"eng c3\" data-eng=\"share\"><div class=\"ek\"><span class=\"ico\">⧉</span>复制链接</div><div class=\"ev\"><input id=\"sharePct\" type=\"number\" min=\"0\" max=\"100\" value=\"20\" aria-label=\"复制链接比例\"><small>%</small></div><div class=\"ebar\" title=\"点击或拖动设置比例\"><i id=\"shareBar\" style=\"width:20%\"></i></div></div>\r\n              </div>\r\n              <div class=\"fhint\" id=\"nuEngHint\" style=\"margin-top:8px\">设了关键词或人设后，只有命中的视频才按比例点赞、收藏；复制链接只复制分享链接，不发站内动态。</div>\r\n            </div>\r\n\r\n            <div class=\"rblock\">\r\n              <div class=\"rb-head\">\r\n                <span class=\"rk\">刷到一条视频，怎么判定「对口」</span><span class=\"rh\">按顺序判断；点第 1、2 行可开关</span>\r\n              </div>\r\n              <div class=\"judge\" id=\"nuJudge\">\r\n                <div class=\"jg hit\" data-jg=\"title\" role=\"switch\" aria-checked=\"true\" tabindex=\"0\"><span class=\"n\">1</span><div class=\"jt\"><b>标题命中关键词</b><span data-jg-desc>命中任一标题关键词 → 直接完播，不等 AI 研判</span></div><span class=\"jsw\" aria-hidden=\"true\"><i></i></span></div>\r\n                <div class=\"jg\" data-jg=\"persona\" role=\"switch\" aria-checked=\"true\" tabindex=\"0\"><span class=\"n\">2</span><div class=\"jt\"><b>未命中，看人设</b><span data-jg-desc>按账号绑定的 IP 人设研判，符合也完播</span></div><span class=\"jsw\" aria-hidden=\"true\"><i></i></span></div>\r\n                <div class=\"jg skip\" data-jg3><span class=\"n\">3</span><div class=\"jt\"><b>都不符合</b><span data-jg3-desc>跳过；人设判断未确认时，不点赞、不收藏</span></div><span class=\"jtag\">兜底</span></div>\r\n              </div>\r\n              <div class=\"judge-note\"><b>关键词和人设都没设</b>：正常浏览推荐流、随机互动。<b>人设在哪设</b>：去「IP 定位」建人设并关联行业方案，在「账号运营 · 账号池」绑定到账号。</div>\r\n            </div>\r\n          </div>\r\n        </div>\r\n      </div>\r\n\r\n      <!-- 规则摘要 -->\r\n      <div class=\"rules\">\r\n        <span class=\"ri\">✓</span>\r\n        <div class=\"rt\"><b>只做 3 件事</b>：浏览推荐流 · 按比例点赞 / 收藏 · 复制分享链接；<b>不做</b>关注、私信、评论回复。是否完播看「标题关键词 / 人设」；遇到直播自动跳过，遇到 <em>操作频繁 / 账号受限</em> 会暂停并记录原因，处理后点「继续养号」从原进度接着跑。</div>\r\n        <button type=\"button\" id=\"nuRulesBtn\">查看全部 10 条规则 ▾</button>\r\n      </div>\r\n      <div class=\"rules-all\" id=\"nuRulesAll\" hidden>\r\n        <ol>\r\n          <li>标题命中任一关键词：直接完播，不额外等待 AI 研判</li>\r\n          <li>标题未命中或未填关键词：绑定人设时按人设研判，符合人设也会完播</li>\r\n          <li>未填标题关键词且未绑人设：正常浏览推荐流</li>\r\n          <li>设置关键词或人设后，仅对命中视频按比例点赞、收藏；人设判断未确认时不点赞、不收藏</li>\r\n          <li>观看中按上方全局比例随机复制分享链接（不发布站内动态）</li>\r\n          <li>遇到直播会自动跳过</li>\r\n          <li>已赞、已收藏及已有互动记录的作品会跳过对应动作；结果待确认时不自动重复操作</li>\r\n          <li>遇到操作频繁、账号受限等平台提示会暂停，并记录原因，处理后可手动继续</li>\r\n          <li>不执行关注、私信、评论回复等获客互动</li>\r\n          <li>运行过程可在「实况大屏」查看轨迹</li>\r\n        </ol>\r\n      </div>\r\n\r\n      <!-- 记录 -->\r\n      <div class=\"card rec\">\r\n        <div class=\"rec-h\">\r\n          <span class=\"ic\">≋</span><span class=\"t\">养号记录</span>\r\n          <div class=\"rec-tabs\" id=\"recTabs\"><button type=\"button\" class=\"on\" data-f=\"all\">全部 <b id=\"cntAll\">0</b></button><button type=\"button\" data-f=\"run\">运行中 <b id=\"cntRun\">0</b></button><button type=\"button\" data-f=\"done\">已完成 <b id=\"cntDone\">0</b></button><button type=\"button\" data-f=\"bad\">有异常 <b id=\"cntBad\">0</b></button></div>\r\n          <div class=\"ract\"><button class=\"btn danger-ghost\" id=\"recDel\" type=\"button\" disabled>删除选中</button><button class=\"btn text\" id=\"recClear\" type=\"button\">清空记录</button></div>\r\n        </div>\r\n        <div class=\"rtab-wrap\">\r\n          <table class=\"rtab\">\r\n            <thead><tr><th style=\"width:34px\"><span class=\"ck\" id=\"recAll\"></span></th><th>开始时间</th><th>结束时间（预计 / 实际）</th><th>账号</th><th>总时长</th><th>数量</th><th>状态</th></tr></thead>\r\n            <tbody id=\"recBody\"></tbody>\r\n          </table>\r\n          <div class=\"rec-empty\" id=\"recEmpty\" hidden><b>暂无养号记录</b><span>从上方选择账号并点击「开始养号」后，这里会显示每次养号的时间与账号</span></div>\r\n        </div>\r\n      </div>\r\n      <div class=\"pb-toast\" id=\"nuToast\"></div>\r\n    </section>\r\n  </div>\r\n</div>";

  var ROOT_ID = "ipnu-nu";
  var root = null, active = false, loaded = false, loading = false, everActive = false;
  var toastTimer = null, saveTimer = null, savingCfg = false;
  var invoke = window.ipcRenderer && window.ipcRenderer.invoke;
  var HUES = [28, 205, 160, 262, 30, 190, 12, 330, 220, 60, 130, 300];
  var DEFAULT_CFG = { selectedAccounts: [], accountKeywords: {}, durationMin: 120, durationMax: 200, likePercent: 20, collectPercent: 20, sharePercent: 20, stayMin: 10, stayMax: 30, judgeByTitle: true, judgeByPersona: true };

  var S = {
    cfg: clone(DEFAULT_CFG),
    accounts: [],
    personas: [], accountPersonas: {},
    PB: [], PB_MAP: {},
    tasks: [], records: [], filter: "all", selRecs: {}, openRecs: {},
    openPersona: null,
    openCfg: null,          /* 点行「设置」才展开的账号；默认全部收起，勾选账号不自动展开 */
    authFree: false,
    startedAt: 0,
    dirty: false,
    clearArm: 0
  };

  function $(id) { return root ? root.querySelector("#" + id) : null; }
  function $$(sel, r) { return Array.prototype.slice.call((r || root || document).querySelectorAll(sel)); }
  function clone(o) { try { return JSON.parse(JSON.stringify(o)); } catch (e) { return o; } }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]; }); }
  function call(ch) {
    var args = Array.prototype.slice.call(arguments, 1);
    if (typeof invoke !== "function") return Promise.resolve({ success: false, msg: "桌面桥接尚未就绪" });
    try { return Promise.resolve(invoke.apply(window.ipcRenderer, [ch].concat(args))); }
    catch (e) { return Promise.resolve({ success: false, msg: String((e && e.message) || e) }); }
  }
  function taskStore() {
    try {
      var app = document.querySelector("#app");
      var pinia = app && app.__vue_app__ && app.__vue_app__.config.globalProperties.$pinia;
      return (pinia && pinia._s && pinia._s.get("task")) || null;
    } catch (e) { return null; }
  }
  function toArr(x) { return Array.isArray(x) ? x : (x && typeof x === "object" ? Object.keys(x).map(function (k) { return x[k]; }) : []); }
  function num(v, d) { var n = Number(v); return isFinite(n) ? n : d; }
  function clampInt(v, lo, hi, d) { var n = Math.round(num(v, d)); return Math.max(lo, Math.min(hi, n)); }
  function pad2(n) { return n < 10 ? "0" + n : "" + n; }
  function hueOf(str) {
    var s = String(str || ""), h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return HUES[h % HUES.length];
  }
  function hueBg(h) { return "linear-gradient(135deg,hsl(" + h + " 92% 74%),hsl(" + h + " 82% 56%))"; }
  function toast(msg) {
    var t = $("nuToast"); if (!t) return;
    t.textContent = msg; t.classList.add("show");
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2800);
  }

  /* ================= 数据转换 ================= */
  function buildPB(lib) {
    var inds = (lib && lib.industries) || [], kws = (lib && lib.keywords) || [], cms = (lib && lib.comments) || [];
    var byKw = {}, byCm = {};
    kws.forEach(function (k) { var n = k["行业"]; if (!n) return; (byKw[n] = byKw[n] || []).push({ w: String(k["关键词"] || "").trim(), t: String(k["关键词类型"] || "").trim() }); });
    cms.forEach(function (c) { var n = c["行业"]; if (!n) return; (byCm[n] = byCm[n] || []).push({ t: c["话术类型"], x: c["评论内容"] }); });
    return inds.map(function (x) {
      var n = String(x["行业"] || "").trim();
      return { n: n, kws: (byKw[n] || []).filter(function (k) { return k.w; }), cm: byCm[n] || [] };
    }).filter(function (x) { return x.n; });
  }
  function unwrapLib(resp) {
    if (!resp) return null;
    if (Array.isArray(resp.industries)) return resp;
    if (resp.data && Array.isArray(resp.data.industries)) return resp.data;
    return null;
  }
  function unwrapCfg(resp) {
    if (!resp) return {};
    if (resp.config && typeof resp.config === "object") return resp.config;
    if (resp.data && resp.data.config && typeof resp.data.config === "object") return resp.data.config;
    return {};
  }
  function normalizeCfg(raw) {
    var c = clone(raw && typeof raw === "object" ? raw : {});
    delete c.success; delete c.config; delete c.msg; delete c.error; delete c.keys;
    var out = { selectedAccounts: [], accountKeywords: {} };
    out.selectedAccounts = (Array.isArray(c.selectedAccounts) ? c.selectedAccounts : []).map(String);
    var srcKw = (c.accountKeywords && typeof c.accountKeywords === "object" && !Array.isArray(c.accountKeywords)) ? c.accountKeywords : {};
    for (var k in srcKw) {
      if (!Object.prototype.hasOwnProperty.call(srcKw, k)) continue;
      out.accountKeywords[k] = String(srcKw[k] == null ? "" : srcKw[k]).replace(/[\s，,、]+$/, "");
    }
    out.selectedAccounts.forEach(function (id) { if (out.accountKeywords[id] == null) out.accountKeywords[id] = ""; });
    out.durationMin = clampInt(c.durationMin, 1, 480, 120);
    out.durationMax = clampInt(c.durationMax, 1, 480, 200);
    out.stayMin = c.stayMin === "" || c.stayMin == null ? 8 : clampInt(c.stayMin, 1, 60, 8);
    out.stayMax = c.stayMax === "" || c.stayMax == null ? 25 : clampInt(c.stayMax, 1, 60, 25);
    out.likePercent = clampInt(c.likePercent, 0, 100, 20);
    out.collectPercent = clampInt(c.collectPercent, 0, 100, 20);
    out.sharePercent = clampInt(c.sharePercent, 0, 100, 20);
    // 「对口」判定开关：默认两条都开（与旧版行为一致）；旧配置没有这两个键也按开处理
    out.judgeByTitle = c.judgeByTitle !== false;
    out.judgeByPersona = c.judgeByPersona !== false;
    return out;
  }
  function splitKw(s) { var out = [], seen = {}; String(s || "").split(/[,，、\s\n]+/).forEach(function (x) { x = x.trim(); if (x && !seen[x]) { seen[x] = 1; out.push(x); } }); return out; }
  function personaById(id) {
    for (var i = 0; i < S.personas.length; i++) if (S.personas[i].id === id) return S.personas[i];
    return null;
  }
  function personaForAccount(accId) {
    var pid = S.accountPersonas[accId];
    if (!pid || pid === "none") return null;
    return personaById(pid);
  }
  function industryOfPersona(p) {
    if (!p) return null;
    var cand = String(p.playbookIndustry || p.industry || "").trim();
    if (cand && S.PB_MAP[cand]) return S.PB_MAP[cand];
    var id = String(p.id || "");
    if (id.indexOf("persona_playbook_") === 0) { var g = id.slice("persona_playbook_".length); if (S.PB_MAP[g]) return S.PB_MAP[g]; }
    var nm = String(p.name || "").trim();
    if (S.PB_MAP[nm] && /行业获客顾问/.test(String(p.role || ""))) return S.PB_MAP[nm];
    return null;
  }
  function accountById(id) { for (var i = 0; i < S.accounts.length; i++) if (String(S.accounts[i].id) === String(id)) return S.accounts[i]; return null; }
  function accName(a) { return a ? (a.nickname || a.name || a.remark || ("账号 " + String(a.id).slice(-4))) : "账号"; }
  /* 账号头像：资料同步拿到过真实头像就显示 <img>（后端 /api/accounts/avatar），加载失败/没有 自动回退首字色块 */
  function avHtml(a) {
    var ch = esc(String(accName(a)).slice(0, 1));
    var bg = hueBg(hueOf(a && a.id));
    var url = String((a && a.avatar) || "").trim();
    if (!url) return '<span class="av" style="background:' + bg + '">' + ch + "</span>";
    return '<span class="avwrap"><span class="av" style="background:' + bg + '">' + ch + '</span><img class="av avimg" src="' + esc(url) + '" alt="" draggable="false"></span>';
  }
  /* 账号列表只认账号池（get-account-pool，和账号池页同一个通道、同一份数据）：
     任何演示数据 / store 里的旧缓存都不能顶替接口结果；接口失败时才退回 store 已有值 */
  function normalizeAccounts(raw) {
    var list = [];
    if (Array.isArray(raw)) list = raw;
    else if (raw && Array.isArray(raw.data)) list = raw.data;
    else if (raw && Array.isArray(raw.accounts)) list = raw.accounts;
    else return null;
    return list.filter(function (a) { return a && (a.platform === "douyin" || !a.platform); }).map(function (a) {
      return { id: String(a.id), platform: a.platform || "douyin", name: a.name || "", nickname: a.nickname || "", remark: a.remark || "", status: a.status || "", avatar: String(a.avatar || "").trim(), proxy: a.proxy || null };
    });
  }
  function accSig(list) {
    return (list || []).map(function (a) { return [a.id, a.name, a.nickname, a.status, a.remark, a.avatar || ""].join("|"); }).join(";");
  }
  function applyAccounts(list, force) {
    var sig = accSig(list);
    if (!force && sig === S._accSig) return false;
    S._accSig = sig;
    S.accounts = list;
    S.accounts.forEach(function (a) { if (S.cfg.accountKeywords[a.id] == null) S.cfg.accountKeywords[a.id] = ""; });
    // 正在展开的人设下拉如果属于已删除账号，收起（已选记录保留，账号池再加回来还在）
    var live = {}; list.forEach(function (a) { live[a.id] = 1; });
    if (S.openPersona && !live[S.openPersona]) S.openPersona = null;
    return true;
  }
  function refreshPool() {
    return call("get-account-pool").then(function (pool) {
      var list = normalizeAccounts(pool);
      if (!list) return false;
      var changed = applyAccounts(list);
      if (changed) renderAccounts();
      return changed;
    }).catch(function () { return false; });
  }

  /* ================= 加载 ================= */
  function hydrateStoreCfg(cfg) {
    var st = taskStore();
    if (!st) return;
    try {
      st.nurtureConfig = st.nurtureConfig || {};
      ["success", "config", "msg", "error", "keys"].forEach(function (dk) { try { delete st.nurtureConfig[dk]; } catch (e0) {} });
      for (var k in cfg) if (Object.prototype.hasOwnProperty.call(cfg, k)) st.nurtureConfig[k] = Array.isArray(cfg[k]) ? clone(cfg[k]) : (typeof cfg[k] === "object" ? clone(cfg[k]) : cfg[k]);
    } catch (e) { /* ignore */ }
  }
  function loadData() {
    if (loading) return Promise.resolve();
    loading = true;
    var st = taskStore();
    return Promise.all([
      call("get-nurture-config"),
      call("get-playbook-library"),
      call("get-account-pool"),
      call("get-self-warmup-tasks"),
      call("get-task-config")
    ]).then(function (rs) {
      var rawCfg = rs[0];
      if (!rawCfg || typeof rawCfg !== "object" || (!rawCfg.selectedAccounts && !rawCfg.accountKeywords)) {
        if (st && st.nurtureConfig && (st.nurtureConfig.selectedAccounts || st.nurtureConfig.accountKeywords)) rawCfg = clone(st.nurtureConfig);
      }
      S.cfg = normalizeCfg(rawCfg);
      var lib = unwrapLib(rs[1]);
      if (lib) { S.PB = buildPB(lib); S.PB_MAP = {}; S.PB.forEach(function (x) { S.PB_MAP[x.n] = x; }); }
      var accounts = normalizeAccounts(rs[2]);
      if (!accounts && st && Array.isArray(st.accounts)) accounts = normalizeAccounts(st.accounts) || [];
      if (!accounts) accounts = [];
      S._accSig = "";
      applyAccounts(accounts, true);
      var cfgObj = {};
      if (st && st.config && Array.isArray(st.config.personas) && st.config.personas.length) cfgObj = st.config;
      var tc = rs[4];
      if (tc && tc.config && Array.isArray(tc.config.personas)) cfgObj = tc.config;
      else if (tc && Array.isArray(tc.personas)) cfgObj = tc;
      S.personas = (cfgObj.personas || []).map(function (p) { return clone(p); });
      S.accountPersonas = clone(cfgObj.accountPersonas || {});
      S.authFree = !!(st && st.authInfo && st.authInfo.isFree);
      var tasks = rs[3];
      if (tasks && Array.isArray(tasks.data) && !Array.isArray(tasks)) tasks = tasks.data;
      S.tasks = Array.isArray(tasks) ? tasks : [];
      loaded = true;
      renderAccounts(); renderCfgInputs(); renderRecords(); refreshRuntime();
    }).catch(function (e) {
      toast("读取养号配置失败：" + String((e && e.message) || e || "请稍后重试"));
    }).then(function () { loading = false; });
  }
  /* 如果 store 里 config 后到（首次直接打开养号页），补一次 */
  function reloadPersonasIfNeeded() {
    if (S.personas.length) return;
    var st = taskStore();
    if (st && st.config && Array.isArray(st.config.personas)) {
      S.personas = st.config.personas.map(function (p) { return clone(p); });
      S.accountPersonas = clone(st.config.accountPersonas || {});
      renderAccounts();
    }
  }

  /* ================= 账号列表 ================= */
  /* 运行态按账号算：每个账号各自「运行中 / 空闲」，页面不再因为有一个账号在跑就整体锁死 */
  function runningMap() {
    var st = taskStore(), out = {};
    toArr(st && st.nurtureRunningTasks).forEach(function (t) {
      if (!t) return;
      var id = String(t.id || t.accountId || "");
      if (id) out[id] = t;
    });
    return out;
  }
  function runningIdSig(map) { return Object.keys(map || {}).sort().join(","); }
  function isRunning() { return Object.keys(runningMap()).length > 0; }
  function runningLeadgenIds() {
    var st = taskStore();
    return toArr(st && st.runningTasks).filter(function (t) { return t && t.taskMode !== "nurture" && t.taskMode !== "warmup"; }).map(function (t) { return String(t.id); });
  }
  function todayMinFor(accId) {
    var total = 0, now = new Date(), y0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    (S.tasks || []).forEach(function (t) {
      if (!t || String(t.accountId || "") !== String(accId)) return;
      var start = parseTime(t.createdAt || t.startedAt) || tsFromId(t.taskId || t.id) || 0;
      if (start < y0) return;
      var end = Number(t.endedAt) || parseTime(t.endedAt) || 0;
      if (start && end && end > start) total += (end - start) / 60000;
      else total += num(t.nurtureDurationMin, 0);
    });
    return Math.round(total);
  }
  function kwPbHtml(persona, ind) {
    // 未绑定人设：绑定入口已移到上方「IP 人设」下拉里，这里不再放虚线提示块
    if (!persona) return "";
    if (!ind) {
      return '<div class="kw-pb-h"><span class="pk off">未关联方案库</span><span>人设「' + esc(persona.name || "") + '」还没关联行业方案</span><span class="ln"></span><button type="button" class="go" data-go="ip">去关联 →</button></div>' +
        '<div class="kw-off-s">现在只能手填标题关键词；关联行业方案后，这里会出现该行业的高意向关键词，点一下就能填进标题。</div>';
    }
    return '<div class="kw-pb-h"><span class="pk">方案库</span><span><em>' + esc(ind.n) + "</em> · 高意向关键词 " + ind.kws.length + ' 个</span><span class="ln"></span><span class="tip">点一下填入标题</span></div>' +
      '<div class="kw-chips">' + ind.kws.map(function (k) {
        var w = k.w.replace(/^城市\+/, "");
        return '<button type="button" class="kwc" data-kw="' + esc(w) + '" title="' + esc((k.t || "") + " · " + k.w) + '"><i></i>' + esc(w) + "</button>";
      }).join("") + "</div>";
  }
  function kwHintHtml(persona, ind, hasKw) {
    if (!persona) return "<span>关键词和人设都没设时，按推荐流正常浏览、随机互动。</span>";
    if (!ind) return "<span>这个人设没关联行业方案，关键词只能手填；命中直接完播，否则按人设研判。</span>";
    if (!hasKw) return "<span>还没填关键词：当前按人设<b>「" + esc(persona.name || "") + "」</b>研判；点上方方案库词加入标题后，命中即完播，更稳。</span>";
    return "<span>命中任一关键词 → 直接完播，不等 AI 研判；都不命中 → 按人设<b>「" + esc(persona.name || "") + "」</b>研判，符合也完播。</span>";
  }
  /* ---- 账号展开区：IP 人设下拉（等价账号池里的「不使用智能体 / 人设名」选择，选完即写回 config.accountPersonas） ---- */
  var CHEV_SVG = '<svg class="pcar" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>';
  function personaFieldHtml(a, persona, ind) {
    var cur = persona ? String(persona.id) : "none";
    var open = S.openPersona === a.id;
    var curName = persona ? (persona.name || "未命名") : "不使用智能体";
    var btn = '<button type="button" class="psel-btn' + (open ? " open" : "") + '" aria-haspopup="listbox" aria-expanded="' + (open ? "true" : "false") + '" title="选择这个账号使用的 IP 人设">' +
      (persona
        ? '<span class="av" style="background:' + hueBg(hueOf(persona.id)) + '">' + esc(String(curName).slice(0, 1)) + "</span>"
        : '<span class="pico" aria-hidden="true">∅</span>') +
      '<span class="psel-cur' + (persona ? "" : " off") + '">' + esc(curName) + (persona ? "" : "<em>未绑定人设</em>") + "</span>" +
      (ind ? '<span class="psel-tag">' + (ind.n === String(persona.name || "") ? "方案库" : "方案库 · " + esc(ind.n)) + "</span>" : "") +
      CHEV_SVG +
      "</button>";
    var opts = '<button type="button" role="option" aria-selected="' + (cur === "none" ? "true" : "false") + '" class="psel-opt' + (cur === "none" ? " on" : "") + '" data-pid="none">' +
      '<span class="pico" aria-hidden="true">∅</span><span class="po-n">不使用智能体</span><span class="po-d">不按人设研判，按关键词 / 推荐流浏览</span><span class="po-ck">✓</span></button>';
    S.personas.forEach(function (p) {
      var pi = industryOfPersona(p), on = String(p.id) === cur;
      opts += '<button type="button" role="option" aria-selected="' + (on ? "true" : "false") + '" class="psel-opt' + (on ? " on" : "") + '" data-pid="' + esc(p.id) + '">' +
        '<span class="av" style="background:' + hueBg(hueOf(p.id)) + '">' + esc(String(p.name || "人").slice(0, 1)) + "</span>" +
        '<span class="po-n">' + esc(p.name || "未命名") + "</span>" +
        (pi ? '<span class="po-tag">方案库 · ' + esc(pi.n) + "</span>" : "") +
        '<span class="po-ck">✓</span></button>';
    });
    if (!S.personas.length) opts += '<div class="psel-empty">还没有 IP 人设，先去 IP 定位新建一个</div>';
    opts += '<div class="psel-foot"><button type="button" class="psel-go" data-go="ip">去 IP 定位新建 / 编辑人设 →</button></div>';
    return '<div class="kw-row psel-row"><label>IP 人设</label>' +
      '<div class="psel' + (open ? " open" : "") + '" data-psel="' + esc(a.id) + '">' + btn +
      '<div class="psel-menu"' + (open ? "" : " hidden") + ' role="listbox" aria-label="选择 IP 人设">' + opts + "</div></div></div>";
  }
  /* 菜单默认向下展开；下方不够放时翻到上方，避免被滚动区裁掉 */
  function positionPsel(accId) {
    if (!root || !accId) return;
    var psel = root.querySelector('.psel[data-psel="' + accId + '"]');
    if (!psel) return;
    var menu = psel.querySelector(".psel-menu");
    if (!menu || menu.hidden) return;
    psel.classList.remove("up");
    var b = psel.getBoundingClientRect();
    var c = (root.querySelector(".content") || root).getBoundingClientRect();
    var below = c.bottom - b.bottom - 10, above = b.top - c.top - 10;
    if (below < menu.offsetHeight && above > below) psel.classList.add("up");
  }
  function bindPersona(accId, pid) {
    if (!accId) return;
    var st = taskStore();
    var next = (!pid || pid === "none") ? null : personaById(pid);
    var val = next ? String(next.id) : "none";
    S.openPersona = null;
    S.accountPersonas[accId] = val;
    // 与账号池绑定同一份数据：改 store.config.accountPersonas，store 深度监听自动落库（save-task-config）
    if (st && st.config) {
      try {
        if (!st.config.accountPersonas || typeof st.config.accountPersonas !== "object") st.config.accountPersonas = {};
        st.config.accountPersonas[accId] = val;
      } catch (e) { /* ignore */ }
    }
    renderAccounts();
    if (next) {
      var ind = industryOfPersona(next);
      toast("已绑定人设「" + (next.name || "未命名") + "」" + (ind ? " · 带入「" + ind.n + "」方案库关键词" : " · 未关联行业方案，只能手填关键词"));
    } else {
      toast("已改为「不使用智能体」：不按人设研判，按关键词 / 推荐流浏览");
    }
  }
  /* 人设/绑定关系以 store.config 为准（账号池、IP 定位都在改它）；每次渲染前对齐一次，避免跨页修改后这里还是旧值 */
  function syncPersonaMirror() {
    var st = taskStore();
    if (!st || !st.config) return;
    try {
      if (Array.isArray(st.config.personas) && st.config.personas.length) S.personas = st.config.personas.map(function (p) { return clone(p); });
      if (st.config.accountPersonas && typeof st.config.accountPersonas === "object") S.accountPersonas = clone(st.config.accountPersonas);
    } catch (e) { /* ignore */ }
  }
  function renderAccounts() {
    var box = $("nuAccList"); if (!box) return;
    syncPersonaMirror();
    var runMap = runningMap();
    S._runSig = runningIdSig(runMap);
    if (Object.keys(runMap).length) S.openPersona = null;
    if (S.openCfg && (S.cfg.selectedAccounts.indexOf(S.openCfg) < 0 || runMap[S.openCfg] ||
      !accountById(S.openCfg) || runningLeadgenIds().indexOf(S.openCfg) >= 0)) S.openCfg = null;
    var lead = runningLeadgenIds();
    S.accounts.forEach(function (a) { if (S.cfg.accountKeywords[a.id] == null) S.cfg.accountKeywords[a.id] = ""; });
    if (!S.accounts.length) {
      box.innerHTML = '<div class="empty-acc">暂无抖音账号，请先在账号池中添加并登录<br><button type="button" class="btn primary sm" data-nav="账号池">前往账号池</button></div>';
      syncSelCnt(); return;
    }
    box.innerHTML = S.accounts.map(function (a) {
      var sel = S.cfg.selectedAccounts.indexOf(a.id) >= 0;
      var isAccRun = !!runMap[String(a.id)];        // 只有这个账号自己在养号，才只锁它自己
      var isLead = lead.indexOf(a.id) >= 0;        // 正在获客的账号暂不可选
      var dis = isLead;
      var persona = personaForAccount(a.id);
      var ind = industryOfPersona(persona);
      var keywords = S.cfg.accountKeywords[a.id] || "";
      var online = a.status === "online";
      var chip = isAccRun
        ? '<span class="chip green"><i></i>养号运行中</span>'
        : (persona
          ? '<span class="chip violet"><i></i>人设 · ' + esc(persona.name || "未命名") + (ind ? '<span class="pbsrc">方案库</span>' : "") + "</span>"
          : (isLead ? '<span class="chip amber"><i></i>正在获客 · 暂不可选</span>' : '<span class="chip">未绑定人设</span>'));
      var stopBtn = isAccRun ? '<button type="button" class="acc-stop" data-stopacc="' + esc(a.id) + '" title="只停这个账号的养号，停完可以重新勾选再启动">■ 停止</button>' : "";
      var isOpen = S.openCfg === a.id;
      var expBtn = (sel && !dis && !isAccRun)
        ? '<button type="button" class="acc-exp' + (isOpen ? " open" : "") + '" data-exp="' + esc(a.id) + '" aria-expanded="' + (isOpen ? "true" : "false") + '" title="' + (isOpen ? "收起人设与关键词设置" : "展开设置这个账号的人设与关键词") + '">' + (isOpen ? "收起" : "设置") + CHEV_SVG + "</button>"
        : "";
      var sub = sel && !dis && !isAccRun && isOpen ? (
        '<div class="asub">' +
          personaFieldHtml(a, persona, ind) +
          '<div class="kw-row"><label>标题关键词</label><input class="inp kw-inp" value="' + esc(keywords) + '" placeholder="' + (ind ? "从下方方案库关键词点选，或自己填" : (persona ? "选填，多个用逗号隔开" : "选填，如：好物开箱, 平价好物")) + '" spellcheck="false"></div>' +
          (persona ? '<div class="kw-pb' + (ind ? "" : " off") + '" data-pb-for="' + a.id + '">' + kwPbHtml(persona, ind) + "</div>" : "") +
          '<div class="kw-hint">' + kwHintHtml(persona, ind, !!keywords.trim()) + "</div>" +
        "</div>"
      ) : "";
      return '<div class="arow' + (sel ? " on" : "") + (dis ? " dis" : "") + (isAccRun ? " locked running" : "") + '" data-acc="' + esc(a.id) + '">' +
          '<span class="ck">' + (sel ? "✓" : "") + "</span>" +
          avHtml(a) +
          '<div class="am"><div class="an">' + esc(accName(a)) + (a.name && a.nickname && a.name !== a.nickname ? " <em>" + esc(a.name) + "</em>" : "") + "</div>" +
          '<div class="as' + (online ? "" : " off") + '"><i></i>' + (online ? "在线" : "离线") + " · 抖音" + (persona ? " · 今日已养 " + todayMinFor(a.id) + " 分钟" : " · 未绑定人设") + "</div></div>" +
          '<div class="aright">' + chip + expBtn + stopBtn + "</div>" +
        "</div>" + sub;
    }).join("");
    // 恢复关键词 chips 的已选高亮
    $$(".asub", box).forEach(function (sub) { syncKw(sub); });
    // 真实头像：加载成功才盖住首字色块，失败保持色块（不出现裂图）
    $$(".avwrap img.avimg", box).forEach(function (img) {
      if (img.complete && img.naturalWidth > 0) { img.classList.add("ok"); return; }
      img.addEventListener("load", function () { img.classList.add("ok"); });
      img.addEventListener("error", function () { img.classList.remove("ok"); });
    });
    if (S.openPersona) positionPsel(S.openPersona);
    syncSelCnt();
  }
  function syncSelCnt() {
    var el = $("nuSelCnt"); if (!el) return;
    var runMap = runningMap();
    var sel = S.cfg.selectedAccounts.filter(function (id) { return !!accountById(id); });
    var runN = sel.filter(function (id) { return !!runMap[String(id)]; }).length;
    el.textContent = "已选 " + sel.length + " 个" + (runN ? " · " + runN + " 个养号中" : "");
  }
  function syncKw(sub) {
    var inp = sub.querySelector(".kw-inp"); if (!inp) return;
    var v = inp.value || "";
    $$(".kwc", sub).forEach(function (c) { c.classList.toggle("used", v.indexOf(c.getAttribute("data-kw")) >= 0); });
  }
  function refillHintFor(accId) {
    var row = root.querySelector('.arow[data-acc="' + accId + '"]');
    var sub = row && row.nextElementSibling;
    if (!sub || !sub.classList.contains("asub")) return;
    var hint = sub.querySelector(".kw-hint");
    var inp = sub.querySelector(".kw-inp");
    if (hint) hint.innerHTML = kwHintHtml(personaForAccount(accId), industryOfPersona(personaForAccount(accId)), !!(inp && inp.value || "").trim());
  }

  /* ================= 节奏配置 ================= */
  function renderCfgInputs() {
    var c = S.cfg;
    $("durMin").value = c.durationMin; $("durMax").value = c.durationMax;
    $("stayMin").value = c.stayMin; $("stayMax").value = c.stayMax;
    $("likePct").value = c.likePercent; $("collectPct").value = c.collectPercent; $("sharePct").value = c.sharePercent;
    syncBars(); syncPresets(); syncLocked();
  }
  function syncBars() {
    var c = S.cfg;
    var d = $("durDual");
    if (d) {
      var lo = Math.max(0, Math.min(480, num(c.durationMin, 0))), hi = Math.max(0, Math.min(480, num(c.durationMax, 0)));
      var l = (lo / 480 * 100), r = 100 - (hi / 480 * 100);
      d.querySelector("i").style.left = l + "%"; d.querySelector("i").style.right = Math.max(0, r) + "%";
      var bs = d.querySelectorAll("b"); bs[0].style.left = l + "%"; bs[1].style.left = Math.min(100, hi / 480 * 100) + "%";
    }
    var s = $("stayDual");
    if (s) {
      var slo = Math.max(1, Math.min(60, num(c.stayMin, 8))), shi = Math.max(1, Math.min(60, num(c.stayMax, 25)));
      var sl = ((slo - 1) / 59 * 100), sr = 100 - ((shi - 1) / 59 * 100);
      s.querySelector("i").style.left = sl + "%"; s.querySelector("i").style.right = Math.max(0, sr) + "%";
      var sb = s.querySelectorAll("b"); sb[0].style.left = sl + "%"; sb[1].style.left = Math.min(100, (shi - 1) / 59 * 100) + "%";
    }
    $("likeBar").style.width = clampInt(c.likePercent, 0, 100, 0) + "%";
    $("collectBar").style.width = clampInt(c.collectPercent, 0, 100, 0) + "%";
    $("shareBar").style.width = clampInt(c.sharePercent, 0, 100, 0) + "%";
  }
  function syncPresets() {
    $$(".presets").forEach(function (g) {
      var grp = g.getAttribute("data-group");
      $$("button", g).forEach(function (b) {
        var a = +b.getAttribute("data-a"), c = +b.getAttribute("data-b");
        var on = grp === "dur" ? (+S.cfg.durationMin === a && +S.cfg.durationMax === c) : (+S.cfg.stayMin === a && +S.cfg.stayMax === c);
        b.classList.toggle("on", on);
      });
    });
  }
  /* 已勾选、账号还在、没在养号、也没在获客 —— 这些就是点「开始/再启动」会真正拉起的账号 */
  function eligibleSelected() {
    var runMap = runningMap(), lead = runningLeadgenIds();
    return S.cfg.selectedAccounts.filter(function (id) {
      return !!accountById(id) && !runMap[String(id)] && lead.indexOf(id) < 0;
    });
  }
  /* 配置不再整体锁定：节奏 / 互动比例 / 判定规则随时可改，只对之后启动的账号生效；
     运行中的账号在列表里单独标「养号运行中」并带行内「停止」，其余账号随时可勾选、再启动。 */
  function syncLocked() {
    $$(".rblock").forEach(function (b) { b.classList.remove("locked"); });
    ["durMin", "durMax", "stayMin", "stayMax", "likePct", "collectPct", "sharePct"].forEach(function (id) { var el = $(id); if (el) el.disabled = false; });
    $$(".presets button").forEach(function (b) { b.disabled = false; });
    syncJudge();
    var runN = Object.keys(runningMap()).length;
    var elig = eligibleSelected().length;
    var btn = $("nuRunBtn"), txt = $("nuRunBtnTxt");
    if (btn) {
      var valid = S.cfg.durationMin > 0 && S.cfg.durationMax > 0 && S.cfg.durationMin <= S.cfg.durationMax;
      btn.disabled = !elig || !valid;
      if (txt) txt.textContent = runN ? ("▶ 再启动 " + elig + " 个") : ("▶ 开始养号" + (elig ? "（" + elig + " 个）" : ""));
    }
    var sb = $("nuStopBtn");
    if (sb) { sb.hidden = runN === 0; sb.textContent = "■ 停止全部（" + runN + "）"; }
    syncSelCnt();
  }
  /* 「怎么判定对口」三条：第 1、2 条是可点的开关（写进 nurtureConfig，启动时决定传不传关键词 / 人设），第 3 条是兜底说明 */
  function syncJudge() {
    var on1 = S.cfg.judgeByTitle !== false, on2 = S.cfg.judgeByPersona !== false;
    var r1 = root.querySelector('#nuJudge .jg[data-jg="title"]');
    var r2 = root.querySelector('#nuJudge .jg[data-jg="persona"]');
    var r3 = root.querySelector("#nuJudge .jg[data-jg3]");
    if (r1) {
      r1.classList.toggle("off", !on1);
      r1.classList.remove("locked");
      r1.setAttribute("aria-checked", on1 ? "true" : "false");
      r1.setAttribute("tabindex", "0");
      var d1 = r1.querySelector("[data-jg-desc]");
      if (d1) d1.textContent = on1 ? "命中任一标题关键词 → 直接完播，不等 AI 研判" : "已关闭：标题关键词不再直通，交给下一步判断";
    }
    if (r2) {
      r2.classList.toggle("off", !on2);
      r2.classList.remove("locked");
      r2.setAttribute("aria-checked", on2 ? "true" : "false");
      r2.setAttribute("tabindex", "0");
      var d2 = r2.querySelector("[data-jg-desc]");
      if (d2) d2.textContent = on2
        ? (on1 ? "按账号绑定的 IP 人设研判，符合也完播" : "按账号绑定的 IP 人设研判，符合也完播（未开关键词直通）")
        : "已关闭：未命中关键词的视频直接跳过，不做 AI 研判";
    }
    if (r3) {
      r3.classList.toggle("na", !on1 && !on2);
      var d3 = r3.querySelector("[data-jg3-desc]");
      if (d3) d3.textContent = !on1 && !on2
        ? "两条判定都关闭后不会走到这一步：正常浏览推荐流、随机互动"
        : (on1 && on2 ? "跳过；人设判断未确认时，不点赞、不收藏"
          : (on1 ? "关键词没命中 → 跳过，不互动" : "人设不符合或未确认 → 跳过，不互动"));
    }
    var h = $("nuEngHint");
    if (h) {
      h.textContent = (on1 && on2) ? "设了关键词或人设后，只有命中的视频才按比例点赞、收藏；复制链接只复制分享链接，不发站内动态。"
        : (on1 ? "只按标题关键词判定：只有标题命中的视频才按比例点赞、收藏；复制链接只复制分享链接，不发站内动态。"
          : (on2 ? "只按 IP 人设判定：只有人设符合的视频才按比例点赞、收藏；复制链接只复制分享链接，不发站内动态。"
            : "两条判定都已关闭：正常浏览推荐流、按比例随机互动，不按关键词 / 人设筛选视频。"));
    }
  }
  function scheduleSave() {
    S.dirty = true;
    var el = $("nuSaveState");
    if (el) { el.textContent = "保存中…"; el.style.color = "#ffd28a"; }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { saveCfgNow(); }, 450);
  }
  var saveChain = Promise.resolve();
  function doSaveCfg() {
    clearTimeout(saveTimer);
    savingCfg = true;
    S.cfg = normalizeCfg(S.cfg);
    var payload = clone(S.cfg);
    hydrateStoreCfg(payload);
    return call("save-nurture-config", payload).then(function (r) {
      var el = $("nuSaveState");
      if (r && r.success === false) {
        if (el) { el.textContent = "保存失败，点击重试"; el.style.color = "#ffb3b3"; }
        return r;
      }
      S.dirty = false;
      if (el) { el.textContent = "修改后自动保存 ✓"; el.style.color = "#7be8b6"; }
      return r;
    }).catch(function () {
      var el = $("nuSaveState");
      if (el) { el.textContent = "保存失败，点击重试"; el.style.color = "#ffb3b3"; }
      return { success: false };
    }).then(function (r) { savingCfg = false; return r; });
  }
  /* 串行化：上一次还在写时再点启动/保存，会等它写完后再用最新 S.cfg 写一次，保证启动拿到的就是已保存值 */
  function saveCfgNow() {
    saveChain = saveChain.catch(function () {}).then(doSaveCfg);
    return saveChain;
  }

  /* ================= 运行面板 ================= */
  function pctOf(s) {
    var rem = Number(s && s.nurtureRemainingMin), tot = Number(s && s.nurtureTotalMin);
    if (isFinite(rem) && isFinite(tot) && tot > 0) return Math.max(0, Math.min(100, Math.round((1 - rem / tot) * 100)));
    return 0;
  }
  function tsFromId(id) {
    var m = String(id || "").match(/_(\d{13})$/);
    return m ? Number(m[1]) : 0;
  }
  function parseTime(v) {
    if (v == null || v === "") return 0;
    if (typeof v === "number") return v;
    var n = Number(v); if (isFinite(n) && n > 1e11) return n;
    var t = Date.parse(String(v));
    if (isFinite(t)) return t;
    var m = String(v).match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)).getTime();
    return 0;
  }
  function fmtHM(ts) { if (!ts) return "—"; var d = new Date(ts); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
  // 结束时刻：跨天时补「次日 / N 天后」，避免把 02:08 看成 2 分 08 秒或以为当天凌晨
  function fmtEndClock(ts, now) {
    if (!ts) return "—";
    var d = new Date(ts), n = new Date(now || Date.now());
    var d0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var n0 = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
    var diff = Math.round((d0 - n0) / 86400000);
    var hm = fmtHM(ts);
    if (diff === 1) return "次日 " + hm;
    if (diff > 1) return diff + " 天后 " + hm;
    return hm;
  }
  // 距结束还有多久：把「还有约 1 小时 15 分」写在数字旁边，和「02:08」区分开
  function fmtRemain(ms) {
    if (!(ms > 0)) return "不到 1 分钟";
    var m = Math.ceil(ms / 60000);
    var h = Math.floor(m / 60), mm = m % 60;
    if (h > 0) return h + " 小时 " + mm + " 分";
    return mm + " 分钟";
  }
  function fmtMD(ts) { if (!ts) return "—"; var d = new Date(ts); return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
  function dayLabel(ts) {
    if (!ts) return "";
    var d = new Date(ts), now = new Date();
    var d0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var n0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var diff = Math.round((n0 - d0) / 86400000);
    if (diff === 0) return "今天";
    if (diff === 1) return "昨天";
    if (diff === 2) return "前天";
    if (diff > 2) return diff + " 天前";
    return "";
  }
  function fmtDur(ms) {
    var sec = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h > 0) return h + " 小时 " + m + " 分";
    if (m > 0) return m + " 分 " + s + " 秒";
    return s + " 秒";
  }
  function setText(id, v) { var el = $(id); if (el && el.textContent !== String(v)) el.textContent = String(v); }

  function runtimeSnapshot() {
    var st = taskStore();
    var running = toArr(st && st.nurtureRunningTasks);
    var stats = (st && st.accountStats) || {};
    var live = [], paused = [];
    running.forEach(function (t) {
      if (!t) return;
      var sid = String(t.id || t.accountId || "");
      var s = stats[sid] || {};
      var isPaused = !!(s.nurtureSafetyPaused || s.nurtureLeaseWaiting);
      var item = { t: t, s: s, id: sid, isPaused: isPaused };
      if (isPaused) paused.push(item); else live.push(item);
    });
    var all = live.concat(paused);
    var sum = { videos: 0, likes: 0, collects: 0, links: 0 };
    all.forEach(function (x) {
      var s = x.s || {};
      // 后端把养号互动数写进 accountStats[id].nurtureActions.{likes,collections,linksCopied}，
      // 顶层 s.likes/s.collections/s.linksCopied 是旧口径，很多路径并不写，导致汇总恒为 0。
      // 优先读 nurtureActions（真机现场数据），再退回旧字段，兼容历史/模拟数据。
      var na = s.nurtureActions || {};
      sum.videos += num(s.videos, 0);
      sum.likes += num(na.likes != null ? na.likes : (s.likes != null ? s.likes : s.liked), 0);
      sum.collects += num(na.collections != null ? na.collections : (s.collections != null ? s.collections : s.collects), 0);
      sum.links += num(na.linksCopied != null ? na.linksCopied : (s.linksCopied != null ? s.linksCopied : (s.shares != null ? s.shares : s.profileShares)), 0);
    });
    return { st: st, running: running, all: all, live: live, paused: paused, sum: sum };
  }
  function refreshRuntime() {
    if (!root || !loaded) return;
    reloadPersonasIfNeeded();
    var snap = runtimeSnapshot();
    var appEl = $("nuApp");
    var state = !snap.running.length ? "idle" : (snap.live.length ? "run" : "pause");
    appEl.classList.toggle("nu-running", state === "run");
    appEl.classList.toggle("nu-paused", state === "pause");
    var runSig = runningIdSig(runningMap());
    if (S._runSig !== runSig) { S._runSig = runSig; renderAccounts(); }
    syncLocked();

    setText("nuPillRun", "运行中 · " + snap.live.length + " 个账号养号中" + (snap.paused.length ? " · " + snap.paused.length + " 个暂停" : ""));
    setText("nuPillPause", "部分暂停 · " + snap.paused.length + " 个账号待处理");
    setText("heroTxtRun", snap.live.length + " 个账号正在养号" + (snap.paused.length ? " · " + snap.paused.length + " 个暂停" : ""));
    setText("heroTxtPause", snap.paused.length + " 个账号被平台限制暂停");

    // 运行时长 / 预计结束
    var now = Date.now();
    var starts = snap.all.map(function (x) { return tsFromId(x.t.taskId) || S.startedAt || now; });
    var minStart = starts.length ? Math.min.apply(null, starts) : 0;
    var ends = snap.all.map(function (x, i) { return starts[i] + num(x.t.durationMax, S.cfg.durationMax) * 60000; });
    var maxEnd = ends.length ? Math.max.apply(null, ends) : 0;
    var endClock = fmtEndClock(maxEnd, now);
    var endRemain = maxEnd > now ? fmtRemain(maxEnd - now) : "不到 1 分钟";
    var subRun = $("heroSubRun");
    if (subRun) {
      var html = "已运行 <b class=\"num\" style=\"color:#d6e7fa;font-weight:600\">" + esc(fmtDur(now - minStart)) + "</b> · 预计 <b class=\"num\" style=\"color:#d6e7fa;font-weight:600\">" + esc(endRemain) + "后</b>全部结束（结束时刻 " + esc(endClock) + "）";
      if (subRun.innerHTML !== html) subRun.innerHTML = html;
    }
    setText("hsLive", snap.live.length);
    setText("hsAvail", "/ " + S.accounts.length + " 个可用");
    var lead = runningLeadgenIds().length;
    setText("hsLiveSub", snap.paused.length ? "还有 " + snap.paused.length + " 个账号暂停中" : (lead ? "还有 " + lead + " 个账号正在获客" : (snap.running.length ? "全部账号正常养号中" : ("可用抖音账号 " + S.accounts.length + " 个"))));
    setText("hsVideos", snap.sum.videos);
    setText("hsInter", snap.sum.likes + snap.sum.collects + snap.sum.links);
    setText("hsLike", snap.sum.likes); setText("hsCollect", snap.sum.collects); setText("hsLink", snap.sum.links);
    // 大字突出「还要多久」——这才是用户一眼想知道的，也避免把 02:30 误读成 2 分 30 秒；
    // 具体结束时刻放到副标题并明确标注「结束时刻」，两个信息不再挤在一起产生歧义。
    setText("hsEnd", endRemain.replace(/\s+/g, "") + "后");
    var endEl = $("hsEnd");
    if (endEl) { var tt = "还有约 " + endRemain + "，预计结束时刻 " + endClock; if (endEl.title !== tt) endEl.title = tt; }
    setText("hsDurSub", "结束时刻 " + endClock + " · 随机时长 " + S.cfg.durationMin + " ~ " + S.cfg.durationMax + " 分钟");
    // 今天累计浏览：服务器记录今日 watched + 当前运行浏览
    var todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    var todayWatched = 0;
    (S.tasks || []).forEach(function (t) {
      var stt = parseTime(t.createdAt || t.startedAt) || tsFromId(t.taskId || t.id) || 0;
      if (stt >= todayStart.getTime() && t.stats) todayWatched += num(t.stats.watched || t.stats.videos, 0);
    });
    todayWatched = Math.max(todayWatched, snap.sum.videos);
    setText("hsToday", todayWatched);

    // 今天累计互动：今日养号任务 stats（赞 liked / 藏 collections / 链 linksCopied）+ 当前运行未落盘增量
    var todayLikes = 0, todayCollects = 0, todayLinks = 0;
    var liveSaved = { likes: 0, collects: 0, links: 0 };
    var liveIds = {};
    snap.all.forEach(function (x) { if (x.t && x.t.taskId) liveIds[String(x.t.taskId)] = 1; });
    (S.tasks || []).forEach(function (t) {
      var stt = parseTime(t.createdAt || t.startedAt) || tsFromId(t.taskId || t.id) || 0;
      if (stt < todayStart.getTime()) return;
      var q = t.stats || {};
      var lk = num(q.liked != null ? q.liked : (q.likes != null ? q.likes : 0), 0);
      var cl = num(q.collections != null ? q.collections : (q.collects != null ? q.collects : 0), 0);
      var ln = num(q.linksCopied != null ? q.linksCopied : (q.links != null ? q.links : 0), 0);
      todayLikes += lk; todayCollects += cl; todayLinks += ln;
      var tid = String(t.taskId || t.id || "");
      if (liveIds[tid] || liveIds[String(t.id || "")]) { liveSaved.likes += lk; liveSaved.collects += cl; liveSaved.links += ln; }
    });
    todayLikes += Math.max(0, snap.sum.likes - liveSaved.likes);
    todayCollects += Math.max(0, snap.sum.collects - liveSaved.collects);
    todayLinks += Math.max(0, snap.sum.links - liveSaved.links);
    setText("hsInterToday", todayLikes + todayCollects + todayLinks);
    setText("hsLikesToday", todayLikes);
    setText("hsCollectsToday", todayCollects);
    setText("hsLinksToday", todayLinks);

    // 进度行
    var rowsHtml = snap.all.map(function (x) {
      var t = x.t, s = x.s || {};
      var nm = t.nickname || t.name || accName(accountById(x.id)) || x.id;
      var pct = pctOf(s);
      var action = s.action || (s.videos ? "正在看第 " + s.videos + " 个视频" : "养号初始化…");
      var stPaused = "已暂停 · <b style=\"color:#ffd28a\">" + esc(s.nurtureSafetyReason || (s.nurtureLeaseWaiting ? "等待连接恢复" : "操作频繁")) + "</b>，等待处理";
      var acts = (x.isPaused ? '<button class="pact" type="button" data-resume="' + esc(t.taskId || "") + '" data-acc="' + esc(x.id) + '">▶ 处理后继续</button>' : "") +
        '<button class="pact stop" type="button" data-stopacc="' + esc(x.id) + '" title="只停这个账号的养号，停完可以重新勾选再启动">■ 停止</button>';
      return '<div class="hp-row has-act' + (x.isPaused ? " paused" : "") + '"><span class="nm">' + esc(nm) + '</span><div class="bar' + (x.isPaused ? " amber" : "") + '"><i style="width:' + pct + '%"></i></div><span class="pc">' + pct + "%</span>" +
        '<span class="st' + (x.isPaused ? " st-warn" : "") + '">' + (x.isPaused ? stPaused : esc(action)) + "</span>" + acts + "</div>";
    }).join("");
    var prog = $("nuProgRows");
    if (prog && prog.innerHTML !== rowsHtml) prog.innerHTML = rowsHtml;

    // 频率接口更新记录表（仅当有运行任务时轻量刷新）
    var r = recomputeRecords();
    if (r.changed) renderRecords();
    // 今天完成的养号次数：从记录里统计今天结束且状态为已完成的任务
    var todayDone = 0;
    (S.records || []).forEach(function (g) {
      (g.accounts || []).forEach(function (a) {
        if (a.statusKey === "done" && a.end && a.end >= todayStart.getTime()) todayDone++;
      });
    });
    setText("hsTodayDone", todayDone);
  }

  /* ================= 养号记录 ================= */
  function mapServerStatus(stt) {
    stt = String(stt || "").toLowerCase();
    if (stt === "completed" || stt === "done" || stt === "success") return { key: "done", cls: "done", label: "已完成" };
    if (stt === "running" || stt === "active" || stt === "queued") return { key: "run", cls: "run", label: "运行中" };
    if (stt === "stopped" || stt === "cancelled" || stt === "canceled") return { key: "stop", cls: "stop", label: "已停止" };
    if (stt === "failed" || stt === "error") return { key: "fail", cls: "fail", label: "执行失败" };
    if (stt === "ready" || stt === "pending") return { key: "stop", cls: "stop", label: "已停止 · 未开始" };
    return { key: "fail", cls: "fail", label: stt || "未知状态" };
  }
  function batchKeyOf(id) {
    var m = /^nurture_\d+_(\d+)$/.exec(String(id || ""));
    return m ? "batch_" + m[1] : "";
  }
  function recMatchFilter(r, f) {
    if (f === "all") return true;
    if (f === "run") return r.statusKey === "run";
    if (f === "done") return r.statusKey === "done";
    if (f === "bad") return r.statusKey === "fail" || r.statusKey === "stop";
    return true;
  }
  var _recSig = "";
  function recomputeRecords() {
    var st = taskStore();
    var running = toArr(st && st.nurtureRunningTasks);
    var stats = (st && st.accountStats) || {};
    var raw = [];
    var seenIds = {};
    // 1) 运行时任务（实时进度）
    running.forEach(function (t) {
      if (!t) return;
      var id = String(t.taskId || "");
      var sid = String(t.id || t.accountId || "");
      if (!id) return;
      seenIds[id] = 1;
      var s = stats[sid] || {};
      var isPaused = !!(s.nurtureSafetyPaused || s.nurtureLeaseWaiting);
      var start = tsFromId(id) || S.startedAt || Date.now();
      var dmax = num(t.durationMax, S.cfg.durationMax), dmin = num(t.durationMin, S.cfg.durationMin);
      raw.push({
        kind: "task", rawId: id, batch: batchKeyOf(id), source: "runtime", start: start, end: 0, expectEnd: start + dmax * 60000,
        dmin: dmin, dmax: dmax, accId: sid, accName: t.nickname || t.name || accName(accountById(sid)),
        statusKey: "run", statusCls: isPaused ? "fail" : "run", statusLabel: isPaused ? "已暂停 · " + (s.nurtureSafetyReason || "操作频繁") : "运行中",
        pct: pctOf(s), running: true
      });
    });
    // 2) 服务端历史任务
    (S.tasks || []).forEach(function (t) {
      if (!t) return;
      var id = String(t.taskId || t.id || "");
      if (!id) return;
      var isNur = t.taskMode === "nurture" || id.indexOf("nurture_") === 0;
      if (!isNur || seenIds[id]) return;
      if (!t.taskId && !t.nurtureKeywords && !t.nurturePersona && t.taskMode !== "nurture") return;
      seenIds[id] = 1;
      var m = mapServerStatus(t.status);
      var start = parseTime(t.createdAt || t.startedAt) || tsFromId(id) || 0;
      var end = Number(t.endedAt) || parseTime(t.endedAt) || 0;
      var dmin = num(t.nurtureDurationMin, 0), dmax = num(t.nurtureDurationMax, 0);
      if (!dmin && !dmax) { dmin = S.cfg.durationMin; dmax = S.cfg.durationMax; }
      var nm = t.nickname || t.name || (t.accountId ? accName(accountById(t.accountId)) : "账号");
      raw.push({
        kind: "task", rawId: id, batch: batchKeyOf(id), source: "server", start: start, end: end, expectEnd: start ? start + dmax * 60000 : 0,
        dmin: dmin, dmax: dmax, accId: String(t.accountId || id), accName: nm,
        statusKey: m.key, statusCls: m.cls, statusLabel: m.label + (t.endReason && /manual|user|stop/i.test(String(t.endReason)) && m.key === "stop" ? " · 手动结束" : ""),
        pct: 0, running: false
      });
    });
    // 3) 本地历史（服务端没有时兜底，避免重复）
    var locals = toArr(st && st.nurtureHistory);
    locals.forEach(function (h, i) {
      if (!h) return;
      var lid = "local_" + (h.id || i);
      if (seenIds[lid]) return;
      var start = parseTime(h.startedAt) || parseTime(h.time) || 0;
      var end = parseTime(h.endedAt) || parseTime(h.actualEnd) || parseTime(h.endTime) || 0;
      var accStr = String(h.accounts || "");
      var dup = raw.some(function (r) { return start && r.start && Math.abs(r.start - start) < 180000 && (r.accName === accStr || accStr.indexOf(r.accName) >= 0); });
      if (dup) return;
      seenIds[lid] = 1;
      var names = accStr.split(/[、,，]/).map(function (x) { return x.trim(); }).filter(Boolean);
      var hk = h.endedAt || h.actualEnd || h.endTime;
      raw.push({
        kind: "local", rawId: lid, batch: "", source: "local", start: start, end: end, expectEnd: start && h.durationMax ? start + num(h.durationMax, 0) * 60000 : 0,
        dmin: num(h.durationMin, 0), dmax: num(h.durationMax, 0),
        accList: (names.length ? names : ["账号"]),
        statusKey: hk ? "done" : "stop", statusCls: hk ? "done" : "stop", statusLabel: hk ? "已完成" : "已停止", pct: 0, running: false
      });
    });
    // 一次养号 = 一个任务（同一批启动的任务共用一个批次号）：把逐账号任务合并成一条任务记录
    var groups = [], gmap = {};
    raw.forEach(function (x) {
      var gid = x.kind === "local" ? ("lg_" + x.rawId) : (x.batch || ("sg_" + x.rawId));
      var g = gmap[gid];
      if (!g) {
        g = gmap[gid] = { id: gid, taskIds: [], serverIds: [], localIds: [], accounts: [], start: x.start || 0, end: 0, expectEnd: 0, dmin: x.dmin || 0, dmax: x.dmax || 0, running: false, pct: 0 };
        groups.push(g);
      }
      g.taskIds.push(x.rawId);
      if (x.kind === "local") g.localIds.push(x.rawId); else g.serverIds.push(x.rawId);
      if (x.start && (!g.start || x.start < g.start)) g.start = x.start;
      if (x.end > g.end) g.end = x.end;
      if (x.expectEnd > g.expectEnd) g.expectEnd = x.expectEnd;
      if (x.running) g.running = true;
      if (x.dmin && (!g.dmin || x.dmin < g.dmin)) g.dmin = x.dmin;
      if (x.dmax && x.dmax > g.dmax) g.dmax = x.dmax;
      if (x.kind === "local") {
        (x.accList || ["账号"]).forEach(function (n) {
          g.accounts.push({ id: n, name: n, statusKey: x.statusKey, statusCls: x.statusCls, statusLabel: x.statusLabel, end: x.end, expectEnd: x.expectEnd, running: false, pct: 0 });
        });
      } else {
        g.accounts.push({ id: x.accId, name: x.accName, statusKey: x.statusKey, statusCls: x.statusCls, statusLabel: x.statusLabel, end: x.end, expectEnd: x.expectEnd, running: x.running, pct: x.pct });
      }
    });
    groups.forEach(function (g) {
      var nRun = 0, nDone = 0, nFail = 0, nStop = 0, psum = 0;
      g.accounts.forEach(function (a) {
        if (a.statusKey === "run") { nRun++; psum += (a.pct || 0); }
        else if (a.statusKey === "done") nDone++;
        else if (a.statusKey === "fail") nFail++;
        else nStop++;
      });
      g.counts = { run: nRun, done: nDone, fail: nFail, stop: nStop };
      g.pct = nRun ? Math.round(psum / nRun) : 0;
      if (nRun) { g.statusKey = "run"; g.statusCls = "run"; g.statusLabel = "运行中" + (g.accounts.length > 1 ? " " + nRun + "/" + g.accounts.length : ""); }
      else if (nDone === g.accounts.length) { g.statusKey = "done"; g.statusCls = "done"; g.statusLabel = "已完成"; }
      else if (nFail === g.accounts.length) { g.statusKey = "fail"; g.statusCls = "fail"; g.statusLabel = "执行失败"; }
      else if (nStop === g.accounts.length) { g.statusKey = "stop"; g.statusCls = "stop"; g.statusLabel = "已停止"; }
      else {
        var parts = [];
        if (nDone) parts.push("完成 " + nDone);
        if (nFail) parts.push("失败 " + nFail);
        if (nStop) parts.push("停止 " + nStop);
        g.statusKey = nFail ? "fail" : "stop";
        g.statusCls = nFail ? "fail" : "stop";
        g.statusLabel = parts.join(" · ");
      }
    });
    // 任务N：按开始时间从早到晚编号
    groups.slice().sort(function (a, b) { return (a.start || 0) - (b.start || 0); }).forEach(function (g, i) { g.taskNo = i + 1; });
    groups.sort(function (a, b) { return (b.running ? 1 : 0) - (a.running ? 1 : 0) || (b.start || 0) - (a.start || 0); });
    var sig = groups.map(function (g) { return [g.id, g.taskNo, g.statusKey, g.statusLabel, g.pct, g.end, g.start, g.accounts.map(function (a) { return a.name + ":" + a.statusLabel; }).join("|")].join(":"); }).join(";") + "|" + S.filter + "|" + Object.keys(S.selRecs).join(",") + "|" + Object.keys(S.openRecs || {}).join(",");
    var changed = sig !== _recSig;
    _recSig = sig;
    S.records = groups;
    return { changed: changed };
  }
  function renderRecords() {
    var rows = S.records || [];
    var counts = { all: rows.length, run: 0, done: 0, bad: 0 };
    rows.forEach(function (r) { if (r.statusKey === "run") counts.run++; else if (r.statusKey === "done") counts.done++; else counts.bad++; });
    setText("cntAll", counts.all); setText("cntRun", counts.run); setText("cntDone", counts.done); setText("cntBad", counts.bad);
    $$("#recTabs button").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-f") === S.filter); });
    var list = rows.filter(function (r) { return recMatchFilter(r, S.filter); });
    var body = $("recBody"), empty = $("recEmpty");
    if (!list.length) {
      body.innerHTML = "";
      empty.hidden = false;
      empty.innerHTML = "<b>" + (rows.length ? "当前筛选下没有记录" : "暂无养号记录") + "</b><span>" + (rows.length ? "切换上方筛选查看其他记录" : "从上方选择账号并点击「开始养号」后，这里会显示每次养号的时间与账号") + "</span>";
    } else {
      empty.hidden = true;
      var html = [];
      list.forEach(function (g) {
        var open = !!(S.openRecs && S.openRecs[g.id]);
        var avs = g.accounts.slice(0, 3).map(function (a) { return '<span class="av" style="background:' + hueBg(hueOf(a.id || a.name)) + '">' + esc(String(a.name || "账").slice(0, 1)) + "</span>"; }).join("");
        var more = g.accounts.length > 3 ? '<span class="av" style="background:#123a63;color:#9fc0e8">+' + (g.accounts.length - 3) + "</span>" : "";
        var endHtml = "";
        if (g.running) endHtml = '<div class="t2 act"><b>预计</b> ' + esc(fmtEndClock(g.expectEnd)) + "</div>";
        else {
          if (g.expectEnd) endHtml += '<div class="t2 act"><b>预计</b> ' + esc(fmtEndClock(g.expectEnd)) + "</div>";
          if (g.end) endHtml += '<div class="t2 act"><b>实际</b> ' + esc(fmtHM(g.end)) + "</div>";
          if (!endHtml) endHtml = '<div class="t2">—</div>';
        }
        var statusHtml = '<span class="status ' + g.statusCls + '"><i></i>' + esc(g.statusLabel) + "</span>" +
          (g.running ? '<div class="mini-bar"><i style="width:' + (g.pct || 0) + '%"></i></div>' : "");
        html.push('<tr class="rgrp' + (g.running ? " run" : "") + (open ? " open" : "") + '" data-rec="' + esc(g.id) + '">' +
          '<td><span class="ck' + (S.selRecs[g.id] ? " on" : "") + '" data-check="' + esc(g.id) + '">' + (S.selRecs[g.id] ? "✓" : "") + "</span></td>" +
          '<td><span class="ttag">任务' + g.taskNo + "</span>" + esc(fmtMD(g.start)) + '<div class="t2">' + esc(dayLabel(g.start)) + "</div></td>" +
          "<td>" + endHtml + "</td>" +
          '<td><div class="acc-stack">' + avs + more + '<span class="an">' + esc(g.accounts.length === 1 ? (g.accounts[0].name || "账号") : (g.accounts.length + " 个账号")) + "</span></div></td>" +
          '<td class="num">' + (g.dmin || g.dmax ? esc(g.dmin + " ~ " + g.dmax + " 分钟") : "—") + "</td>" +
          '<td><span class="caret">▶</span>' + g.accounts.length + " 个账号</td>" +
          "<td>" + statusHtml + "</td></tr>");
        if (open) {
          g.accounts.forEach(function (a) {
            var aend = "";
            if (a.running) aend = '<div class="t2 act"><b>预计</b> ' + esc(fmtEndClock(a.expectEnd)) + "</div>";
            else {
              if (a.expectEnd) aend += '<div class="t2 act"><b>预计</b> ' + esc(fmtEndClock(a.expectEnd)) + "</div>";
              if (a.end) aend += '<div class="t2 act"><b>实际</b> ' + esc(fmtHM(a.end)) + "</div>";
              if (!aend) aend = '<div class="t2">—</div>';
            }
            var acls = a.statusCls || (a.statusKey === "done" ? "done" : a.statusKey === "run" ? "run" : "fail");
            html.push('<tr class="rchild">' +
              "<td></td>" +
              '<td colspan="2">' + aend + "</td>" +
              '<td class="ch-acc"><div class="acc-stack"><span class="av" style="background:' + hueBg(hueOf(a.id || a.name)) + '">' + esc(String(a.name || "账").slice(0, 1)) + '</span><span class="rch-name">' + esc(a.name) + "</span></div></td>" +
              "<td>—</td><td></td>" +
              '<td><span class="status ' + acls + '"><i></i>' + esc(a.statusLabel) + (a.running && a.pct ? " " + a.pct + "%" : "") + "</span></td>" +
              "</tr>");
          });
        }
      });
      body.innerHTML = html.join("");
    }
    // 全选态
    var allEl = $("recAll");
    var selCount = Object.keys(S.selRecs).length;
    if (allEl) {
      allEl.classList.toggle("on", selCount > 0 && list.length > 0 && list.every(function (r) { return S.selRecs[r.id]; }));
      allEl.textContent = allEl.classList.contains("on") ? "✓" : "";
    }
    var del = $("recDel"); if (del) del.disabled = selCount === 0;
    var clr = $("recClear"); if (clr) { clr.disabled = rows.length === 0; if (Date.now() > S.clearArm) clr.textContent = "清空记录"; }
  }
  function refreshRecords() {
    return call("get-self-warmup-tasks").then(function (tasks) {
      if (tasks && Array.isArray(tasks.data) && !Array.isArray(tasks)) tasks = tasks.data;
      if (Array.isArray(tasks)) S.tasks = tasks;
      recomputeRecords(); renderRecords();
    }).catch(function () { /* 静默 */ });
  }
  function deleteRecords(ids, localIds) {
    var serverIds = ids.filter(function (id) { return String(id).indexOf("local_") !== 0; });
    var locIds = localIds || [];
    var st = taskStore();
    var jobs = [];
    if (serverIds.length) {
      jobs.push(call("delete-self-warmup-tasks", serverIds).then(function (r) {
        if (r && r.success === false) { toast((r && (r.error || r.message)) || "删除失败，请重试"); return false; }
        if (r && r.partial && r.message) toast(r.message);
        return true;
      }));
    }
    if (locIds.length && st && typeof st.removeNurtureRecords === "function") {
      try { st.removeNurtureRecords(locIds); } catch (e) { /* ignore */ }
    }
    return Promise.all(jobs).then(function () {
      ids.forEach(function (id) { delete S.selRecs[id]; });
      return refreshRecords();
    });
  }

  /* ================= 开始 / 停止 ================= */
  function buildTask(acc, n, e) {
    var kwStr = S.cfg.accountKeywords[acc.id] || "";
    var useTitle = S.cfg.judgeByTitle !== false, usePersona = S.cfg.judgeByPersona !== false;
    // 「怎么判定对口」开关：关掉标题直通就不传关键词，关掉人设研判就不传人设（后端 runner 会按剩下的规则跑；两条都关 = 正常浏览 + 随机互动）
    var kws = useTitle ? splitKw(kwStr) : [];
    var persona = usePersona ? personaForAccount(acc.id) : null;
    var strategy = persona ? "persona" : (kws.length ? "title_keywords" : "recommend");
    var lo = clampInt(S.cfg.stayMin, 1, 60, 8), hi = clampInt(S.cfg.stayMax, 1, 60, 25);
    if (lo > hi) { var tmp = lo; lo = hi; hi = tmp; }
    var st = taskStore();
    var auth = (st && st.authInfo) || {};
    return {
      taskId: "nurture_" + acc.id + "_" + Date.now(), taskMode: "nurture", accountId: acc.id, platform: acc.platform || "douyin",
      name: acc.name || "", nickname: acc.nickname || "", proxy: acc.proxy || { enabled: false, type: "http", host: "", port: "", username: "", password: "" },
      nurtureDurationMin: n, nurtureDurationMax: e, nurtureKeywords: kws, nurtureTitleKeywords: kws,
      nurtureStrategy: strategy, nurturePersonaName: (persona && persona.name) || "", nurturePersona: persona ? clone(persona) : null,
      nurtureLikePercent: clampInt(S.cfg.likePercent, 0, 100, 10), nurtureCollectPercent: clampInt(S.cfg.collectPercent, 0, 100, 10), nurtureSharePercent: clampInt(S.cfg.sharePercent, 0, 100, 10),
      keywords: kws.join(","), stayMin: lo, stayMax: hi,
      enableLike: false, enableComment: false, enableFollow: false, enableDM: false, enableWarmup: false, enableVideoComment: false, aiReplyMode: false,
      videoSources: ["recommend"], viewKey: (acc.platform || "douyin") + "_" + acc.id,
      isFree: !!auth.isFree, isTrial: !!auth.isTrial
    };
  }
  function startNurture() {
    var st = taskStore();
    if (!st) { toast("任务数据尚未就绪，请稍后重试"); return; }
    if (st.authInfo && st.authInfo.isFree) { toast("当前未激活专业版，请激活专业版后使用养号功能"); return; }
    var selAccs = S.cfg.selectedAccounts.map(accountById).filter(Boolean);
    var runMap = runningMap();
    var accs = selAccs.filter(function (a) { return !runMap[String(a.id)]; });
    if (!selAccs.length) { toast("请先勾选要养的账号"); return; }
    if (!accs.length) { toast("所选账号都在养号中；想再养别的账号，先勾选未运行的账号"); return; }
    var n = parseInt(S.cfg.durationMin, 10) || 60, e = parseInt(S.cfg.durationMax, 10) || 120;
    if (n > e) { toast("最小时长不能大于最大时长"); return; }
    var btn = $("nuRunBtn"); if (btn) btn.disabled = true;
    saveCfgNow().then(function (saved) {
      if (!saved || saved.success !== true) { toast((saved && (saved.error || saved.msg)) || "养号配置保存失败"); return null; }
      return runStart(accs, n, e, st);
    }).catch(function (err) { toast("启动失败：" + String((err && err.message) || err)); }).then(function () { syncLocked(); refreshRuntime(); });
  }
  function runStart(accs, n, e, st) {
    // 确保 Pinia 里的 nurtureRunningTasks 是数组
    if (!Array.isArray(st.nurtureRunningTasks)) { try { st.nurtureRunningTasks = toArr(st.nurtureRunningTasks); } catch (err) { /* ignore */ } }
    var runningArr = toArr(st.nurtureRunningTasks);
    if (!Array.isArray(st.nurtureRunningTasks)) {
      try { st.nurtureRunningTasks = runningArr; } catch (err2) { /* ignore */ }
    }
    var leadIds = runningLeadgenIds();
    var started = 0, lastErr = "", startedNames = [];
    var tasks = [];
    accs.forEach(function (acc) {
      if (leadIds.indexOf(acc.id) >= 0) { toast((accName(acc)) + " 正在获客，已跳过"); return; }
      if (runningArr.some(function (t) { return t && String(t.id) === acc.id; })) return;
      tasks.push({ acc: acc, task: buildTask(acc, n, e) });
    });
    if (!tasks.length) { toast("没有可启动的账号，请检查是否与其他任务冲突"); return null; }
    S.startedAt = Date.now();
    var chain = Promise.resolve();
    tasks.forEach(function (x) {
      chain = chain.then(function () {
        var acc = x.acc, T = x.task;
        try {
          st.accountStats[acc.id] = { videos: 0, likes: 0, replies: 0, follows: 0, messages: 0, status: "running", action: "养号初始化...", taskKind: "nurture" };
          if (typeof st.clearAccountLogs === "function") st.clearAccountLogs(acc.id);
          var kwsTxt = splitKw(T.keywords).slice(0, 3).join("、");
          var ie = T.nurtureStrategy === "persona" && T.nurturePersonaName
            ? (T.nurtureTitleKeywords.length ? "标题命中或符合人设「" + T.nurturePersonaName + "」时完播" : "符合人设「" + T.nurturePersonaName + "」时完播")
            : (T.nurtureTitleKeywords.length ? "标题命中关键词时完播" : "正常浏览推荐流，随机互动");
          if (typeof st.addAccountLog === "function") st.addAccountLog(acc.id, "养号启动：" + n + "~" + e + " 分钟，推荐流养号，" + ie + "，标题关键词：" + (kwsTxt || "未设置"));
          runningArr.push({ id: acc.id, taskId: T.taskId, viewKey: T.viewKey, platform: acc.platform, name: acc.name, nickname: acc.nickname, taskKind: "nurture", durationMin: n, durationMax: e });
        } catch (e1) { /* ignore store glitches */ }
        return call("start-task", T).then(function (receipt) {
          if (!receipt || receipt.success !== true) {
            lastErr = (receipt && (receipt.error || receipt.msg)) || "养号启动失败";
            try { if (typeof st.removeNurtureRunningTask === "function") st.removeNurtureRunningTask(T.taskId); } catch (e2) { /* ignore */ }
            try { st.accountStats[acc.id] = Object.assign({}, st.accountStats[acc.id], { status: "finished", action: lastErr }); } catch (e3) { /* ignore */ }
            toast((accName(acc)) + "：" + lastErr);
            return;
          }
          started++; startedNames.push(accName(acc));
        }).catch(function (err) {
          lastErr = String((err && err.message) || err || "养号启动失败");
          try { if (typeof st.removeNurtureRunningTask === "function") st.removeNurtureRunningTask(T.taskId); } catch (e2) { /* ignore */ }
          toast((accName(acc)) + "：" + lastErr);
        });
      });
    });
    return chain.then(function () {
      if (started === 0) { toast(lastErr || "没有可启动的账号，请检查是否与其他任务冲突"); return; }
      try {
        var f = new Date();
        var nowStr = f.toLocaleString("zh-CN", { hour12: false });
        var endStr = new Date(f.getTime() + e * 60000).toLocaleString("zh-CN", { hour12: false });
        if (typeof st.addNurtureRecord === "function") st.addNurtureRecord({ time: nowStr, endTime: endStr, accounts: startedNames.join("、"), durationMin: n, durationMax: e, startedCount: started });
      } catch (e4) { /* 记录写不进去不影响已经启动的任务 */ }
      try { if (window.ipcRenderer && typeof window.ipcRenderer.send === "function") window.ipcRenderer.send("set-views-visible", false); } catch (e5) { /* ignore */ }
      try { if (typeof st.setNurtureStatus === "function") st.setNurtureStatus("running"); } catch (e6) { /* ignore */ }
      try { refreshRuntime(); } catch (e7) { /* ignore */ }
      toast("已启动 " + started + " 个账号养号，可在「实况大屏」查看进度");
    });
  }
  function stopNurture(accId) {
    var st = taskStore(); if (!st) return;
    var runningArr = toArr(st.nurtureRunningTasks);
    var only = accId ? String(accId) : "";
    var targets = runningArr.filter(function (r) {
      return r && r.taskId && (!only || String(r.id || r.accountId || "") === only);
    });
    if (!targets.length) { toast(only ? "这个账号当前没有在养号" : "当前没有运行中的养号任务"); return; }
    targets.forEach(function (r) {
      try {
        if (window.ipcRenderer && typeof window.ipcRenderer.send === "function") window.ipcRenderer.send("stop-task", { taskId: r.taskId });
        else call("stop-task", { taskId: r.taskId });
      } catch (e) { /* ignore */ }
      // 立刻从运行列表摘掉这个账号：它的行马上变回可勾选 / 可再启动，不用等下一轮事件
      try {
        if (typeof st.removeNurtureRunningTask === "function") st.removeNurtureRunningTask(r.taskId);
        else if (Array.isArray(st.nurtureRunningTasks)) {
          var ix = -1;
          for (var i = 0; i < st.nurtureRunningTasks.length; i++) if (st.nurtureRunningTasks[i] && st.nurtureRunningTasks[i].taskId === r.taskId) { ix = i; break; }
          if (ix >= 0) st.nurtureRunningTasks.splice(ix, 1);
        }
      } catch (e1) { /* ignore */ }
      try {
        if (only && st.accountStats && st.accountStats[only]) st.accountStats[only] = Object.assign({}, st.accountStats[only], { status: "finished", action: "已手动停止" });
      } catch (e2) { /* ignore */ }
    });
    var still = toArr(st.nurtureRunningTasks).length;
    if (!still) {
      try { if (typeof st.clearNurtureRunningTasks === "function") st.clearNurtureRunningTasks(); } catch (e3) { /* ignore */ }
      try { if (typeof st.setNurtureStatus === "function") st.setNurtureStatus("idle"); } catch (e4) { /* ignore */ }
      try { if (typeof st.setLastNurtureRecordActualEnd === "function") st.setLastNurtureRecordActualEnd(new Date().toLocaleString("zh-CN", { hour12: false })); } catch (e5) { /* ignore */ }
    }
    if (only) toast(accName(accountById(only)) + " 已停止养号，可重新勾选再启动");
    else toast("已停止 " + targets.length + " 个账号的养号");
    setTimeout(function () { refreshRuntime(); refreshRecords(); }, 400);
  }
  function resumeTask(taskId, accId) {
    if (!taskId) return;
    call("resume-nurture-safety", { taskId: taskId, accountId: accId }).then(function (res) {
      if (res && (res.ok || res.success)) { toast("已继续，从原进度接着跑"); refreshRuntime(); }
      else toast((res && (res.reason || res.msg || res.error)) || "暂时无法继续，请稍后重试");
    }).catch(function (e) { toast("继续养号失败：" + String((e && e.message) || e)); });
  }

  /* ================= 绑定事件 ================= */
  function bindOnce() {
    $("nuRunBtn").addEventListener("click", function () { startNurture(); });
    $("nuStopBtn").addEventListener("click", function () { stopNurture(); });
    $("nuSaveState").addEventListener("click", function () { if (/失败/.test(this.textContent || "")) { saveCfgNow(); } });
    if ($("nuSaveState")) $("nuSaveState").style.cursor = "pointer";

    $("nuAccList").addEventListener("click", function (e) {
      // 行内「设置 / 收起」：只有点它才展开人设与关键词；勾选账号本身绝不自动展开
      var expBtn = e.target.closest("[data-exp]");
      if (expBtn) {
        var eid = expBtn.getAttribute("data-exp");
        S.openCfg = S.openCfg === eid ? null : eid;
        if (S.openPersona && S.openPersona !== S.openCfg) S.openPersona = null;
        renderAccounts();
        return;
      }
      // 行内「停止」：只停这一个账号的养号，它随即变回可勾选、可再启动
      var stopAcc = e.target.closest("[data-stopacc]");
      if (stopAcc) { stopNurture(stopAcc.getAttribute("data-stopacc")); return; }
      // IP 人设下拉：选人设 / 展开收起 / 去 IP 定位；命中后不再走账号勾选逻辑
      var psel = e.target.closest(".psel");
      if (psel) {
        var pAcc = psel.getAttribute("data-psel") || "";
        if (e.target.closest("[data-go]")) { S.openPersona = null; gotoNav("IP定位"); return; }
        var opt = e.target.closest(".psel-opt");
        if (opt) {
          var pid = opt.getAttribute("data-pid");
          var curPid = S.accountPersonas[pAcc] || "none";
          if ((pid || "none") === curPid) { S.openPersona = null; renderAccounts(); return; }
          bindPersona(pAcc, pid);
          return;
        }
        if (e.target.closest(".psel-btn")) {
          if (!pAcc) return;
          S.openPersona = S.openPersona === pAcc ? null : pAcc;
          renderAccounts();
          return;
        }
        return;
      }
      var row = e.target.closest(".arow");
      if (!row) {
        if (e.target.closest("[data-nav]")) gotoNav(e.target.closest("[data-nav]").getAttribute("data-nav"));
        var go = e.target.closest("[data-go]");
        if (go) gotoNav("IP定位");
        var c = e.target.closest(".kwc");
        if (c) {
          var sub = c.closest(".asub"), inp = sub && sub.querySelector(".kw-inp");
          if (inp && !inp.disabled) {
            var kw = c.getAttribute("data-kw"), v = inp.value || "";
            if (v.indexOf(kw) < 0) {
              v = v.replace(/[，,\s]+$/, "");
              inp.value = (v ? v + "，" : "") + kw;
              var accId = (sub.previousElementSibling && sub.previousElementSibling.getAttribute("data-acc")) || "";
              if (accId) { S.cfg.accountKeywords[accId] = inp.value; refillHintFor(accId); }
              syncKw(sub); scheduleSave();
              try { inp.focus(); } catch (err) { /* ignore */ }
            }
          }
          return;
        }
        return;
      }
      if (row.classList.contains("dis") || row.classList.contains("locked")) return;
      var id = row.getAttribute("data-acc");
      if (S.openPersona === id) S.openPersona = null;
      var idx = S.cfg.selectedAccounts.indexOf(id);
      if (idx >= 0) { S.cfg.selectedAccounts.splice(idx, 1); if (S.openCfg === id) S.openCfg = null; }
      else { S.cfg.selectedAccounts.push(id); if (S.cfg.accountKeywords[id] == null) S.cfg.accountKeywords[id] = ""; }
      renderAccounts(); syncLocked(); scheduleSave();
    });
    $("nuAccList").addEventListener("input", function (e) {
      var inp = e.target.closest(".kw-inp"); if (!inp) return;
      var sub = inp.closest(".asub"), row = sub && sub.previousElementSibling;
      var accId = row && row.getAttribute("data-acc"); if (!accId) return;
      S.cfg.accountKeywords[accId] = inp.value;
      syncKw(sub); refillHintFor(accId); scheduleSave();
    });
    $("nuAccList").addEventListener("keydown", function (e) {
      if (e.key === "Enter" && e.target.closest(".kw-inp")) e.preventDefault();
    });

    $$(".presets").forEach(function (g) {
      g.addEventListener("click", function (e) {
        var b = e.target.closest("button"); if (!b || b.disabled) return;
        var a = +b.getAttribute("data-a"), c = +b.getAttribute("data-b");
        if (g.getAttribute("data-group") === "dur") { S.cfg.durationMin = a; S.cfg.durationMax = c; $("durMin").value = a; $("durMax").value = c; }
        else { S.cfg.stayMin = a; S.cfg.stayMax = c; $("stayMin").value = a; $("stayMax").value = c; }
        syncBars(); syncPresets(); syncLocked(); scheduleSave();
      });
    });
    var bindNum = function (id, key, min, max) {
      var el = $(id); if (!el) return;
      el.addEventListener("input", function () {
        if (this.value === "") return;
        var v = Number(this.value); if (!isFinite(v)) return;
        // 和后端/任务保持一致：一律整数（小数会四舍五入，避免「已保存 12.5 / 启动传 13」被判不一致）
        S.cfg[key] = Math.max(min, Math.min(max, Math.round(v)));
        syncBars(); syncPresets(); syncLocked(); scheduleSave();
      });
      el.addEventListener("blur", function () {
        var v = clampInt(this.value, min, max, S.cfg[key]);
        S.cfg[key] = v; this.value = v;
        if (key === "durationMin" || key === "durationMax") {
          // 区间写反时，自动把另一端拉到合法范围
          if (S.cfg.durationMin > S.cfg.durationMax) { if (key === "durationMin") { S.cfg.durationMax = S.cfg.durationMin; $("durMax").value = S.cfg.durationMax; } else { S.cfg.durationMin = S.cfg.durationMax; $("durMin").value = S.cfg.durationMin; } }
        } else if (key === "stayMin" || key === "stayMax") {
          if (S.cfg.stayMin > S.cfg.stayMax) { if (key === "stayMin") { S.cfg.stayMax = S.cfg.stayMin; $("stayMax").value = S.cfg.stayMax; } else { S.cfg.stayMin = S.cfg.stayMax; $("stayMin").value = S.cfg.stayMin; } }
        }
        syncBars(); syncPresets(); syncLocked(); scheduleSave();
      });
    };
    bindNum("durMin", "durationMin", 1, 480); bindNum("durMax", "durationMax", 1, 480);
    bindNum("stayMin", "stayMin", 1, 60); bindNum("stayMax", "stayMax", 1, 60);
    bindNum("likePct", "likePercent", 0, 100); bindNum("collectPct", "collectPercent", 0, 100); bindNum("sharePct", "sharePercent", 0, 100);

    /* —— 互动比例三张卡：整卡可点（聚焦数字框直接改）、底部进度条可点/拖直接设 0~100 —— */
    var PCT_OF = { like: ["likePercent", "likePct", "likeBar"], collect: ["collectPercent", "collectPct", "collectBar"], share: ["sharePercent", "sharePct", "shareBar"] };
    var setPct = function (key, v) {
      v = Math.max(0, Math.min(100, Math.round(v)));
      S.cfg[key] = v;
      var inp = $(PCT_OF[key === "likePercent" ? "like" : key === "collectPercent" ? "collect" : "share"][1]);
      if (inp) inp.value = v;
      syncBars(); syncPresets(); syncLocked(); scheduleSave();
    };
    $$(".eng[data-eng]").forEach(function (card) {
      var m = PCT_OF[card.getAttribute("data-eng")]; if (!m) return;
      var inp = $(m[1]), bar = card.querySelector(".ebar");
      card.addEventListener("click", function (e) {
        if (e.target === inp || (bar && bar.contains(e.target))) return; // 输入框自己会聚焦；进度条走拖拽逻辑
        if (!inp || inp.disabled) return;
        try { inp.focus(); inp.select(); } catch (err) { /* ignore */ }
      });
      if (inp) {
        inp.addEventListener("focus", function () { card.classList.add("on"); });
        inp.addEventListener("blur", function () { card.classList.remove("on"); });
      }
      if (!bar) return;
      var pctAt = function (ev) {
        var r = bar.getBoundingClientRect(); if (!r.width) return 0;
        return (ev.clientX - r.left) / r.width * 100;
      };
      bar.addEventListener("mousedown", function (ev) {
        ev.preventDefault();
        setPct(m[0], pctAt(ev));
        var mv = function (e2) { setPct(m[0], pctAt(e2)); };
        var up = function () {
          document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up);
          scheduleSave();
        };
        document.addEventListener("mousemove", mv); document.addEventListener("mouseup", up);
      });
    });

    /* —— 总时长 / 停留 双圆点滑块：点轨道或拖圆点直接改区间 —— */
    var bindDual = function (id, loId, hiId, loKey, hiKey, min, max) {
      var el = $(id); if (!el) return;
      var thumbs = el.querySelectorAll("b");
      var dragging = -1;
      var valAt = function (clientX) {
        var r = el.getBoundingClientRect(); if (!r.width) return min;
        var p = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
        return Math.round(min + p * (max - min));
      };
      var apply = function (idx, v) {
        var lo = clampInt(S.cfg[loKey], min, max, min), hi = clampInt(S.cfg[hiKey], min, max, max);
        v = Math.max(min, Math.min(max, v));
        if (idx === 0) lo = Math.min(v, hi); else hi = Math.max(v, lo); // 不越过另一端，区间始终合法
        S.cfg[loKey] = lo; S.cfg[hiKey] = hi;
        $(loId).value = lo; $(hiId).value = hi;
        syncBars(); syncPresets();
      };
      el.addEventListener("mousedown", function (ev) {
        ev.preventDefault();
        var v = valAt(ev.clientX);
        var lo = clampInt(S.cfg[loKey], min, max, min), hi = clampInt(S.cfg[hiKey], min, max, max);
        if (ev.target === thumbs[0]) dragging = 0;
        else if (ev.target === thumbs[1]) dragging = 1;
        else dragging = Math.abs(v - lo) <= Math.abs(v - hi) ? 0 : 1; // 点轨道：就近移动那个圆点
        apply(dragging, v);
        var mv = function (e2) { if (dragging >= 0) apply(dragging, valAt(e2.clientX)); };
        var up = function () {
          dragging = -1;
          document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up);
          scheduleSave();
        };
        document.addEventListener("mousemove", mv); document.addEventListener("mouseup", up);
      });
    };
    bindDual("durDual", "durMin", "durMax", "durationMin", "durationMax", 0, 480);
    bindDual("stayDual", "stayMin", "stayMax", "stayMin", "stayMax", 1, 60);

    /* —— 判定规则第 1、2 行：点击 / 空格 / 回车切换开关 —— */
    var toggleJudge = function (row) {
      if (!row) return;
      var key = row.getAttribute("data-jg") === "title" ? "judgeByTitle" : "judgeByPersona";
      S.cfg[key] = !(S.cfg[key] !== false);
      syncJudge(); syncLocked(); scheduleSave();
    };
    $("nuJudge").addEventListener("click", function (e) {
      var row = e.target.closest(".jg[data-jg]"); if (!row) return;
      toggleJudge(row);
    });
    $("nuJudge").addEventListener("keydown", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      var row = e.target.closest(".jg[data-jg]"); if (!row) return;
      e.preventDefault(); toggleJudge(row);
    });

    $$(".nu-links a").forEach(function (a) { a.addEventListener("click", function () { gotoNav(this.getAttribute("data-nav")); }); });
    $("nuRulesBtn").addEventListener("click", function () {
      var box = $("nuRulesAll"), open = box.hidden;
      box.hidden = !open;
      this.textContent = open ? "收起规则 ▴" : "查看全部 10 条规则 ▾";
    });
    $("recTabs").addEventListener("click", function (e) {
      var b = e.target.closest("button[data-f]"); if (!b) return;
      S.filter = b.getAttribute("data-f");
      renderRecords();
    });
    $("recBody").addEventListener("click", function (e) {
      var ck = e.target.closest("[data-check]");
      if (ck) {
        var id = ck.getAttribute("data-check");
        if (S.selRecs[id]) delete S.selRecs[id]; else S.selRecs[id] = 1;
        renderRecords();
        return;
      }
      var tr = e.target.closest("tr.rgrp");
      if (tr) {
        var gid = tr.getAttribute("data-rec");
        if (!S.openRecs) S.openRecs = {};
        if (S.openRecs[gid]) delete S.openRecs[gid]; else S.openRecs[gid] = 1;
        renderRecords();
      }
    });
    $("recAll").addEventListener("click", function () {
      var list = (S.records || []).filter(function (r) { return recMatchFilter(r, S.filter); });
      var allOn = list.length && list.every(function (r) { return S.selRecs[r.id]; });
      if (allOn) list.forEach(function (r) { delete S.selRecs[r.id]; });
      else list.forEach(function (r) { S.selRecs[r.id] = 1; });
      renderRecords();
    });
    $("recDel").addEventListener("click", function () {
      var ids = [], localIds = [];
      (S.records || []).forEach(function (g) {
        if (!S.selRecs[g.id]) return;
        (g.serverIds || []).forEach(function (x) { ids.push(x); });
        (g.localIds || []).forEach(function (x) { ids.push(x); localIds.push(x); });
      });
      if (!ids.length) return;
      deleteRecords(ids, localIds).then(function () { toast("已删除选中的养号记录"); });
    });
    $("recClear").addEventListener("click", function () {
      var rows = (S.records || []).filter(function (r) { return !r.running; });
      if (!rows.length) { toast("没有可清空的记录（运行中的记录需先停止养号）"); return; }
      if (Date.now() > S.clearArm) {
        S.clearArm = Date.now() + 3000;
        this.textContent = "再点一次确认清空";
        var self = this;
        setTimeout(function () { if (self && Date.now() > S.clearArm - 10) self.textContent = "清空记录"; }, 3100);
        return;
      }
      S.clearArm = 0;
      this.textContent = "清空记录";
      var ids = [], localIds = [], serverIds = [];
      rows.forEach(function (g) {
        (g.serverIds || []).forEach(function (x) { ids.push(x); serverIds.push(x); });
        (g.localIds || []).forEach(function (x) { ids.push(x); localIds.push(x); });
      });
      var st = taskStore();
      var done = function () {
        try { if (st && typeof st.clearNurtureHistory === "function") st.clearNurtureHistory(); } catch (e1) { /* ignore */ }
        S.selRecs = {};
        refreshRecords();
        toast("已清空养号记录");
      };
      if (serverIds.length) {
        call("delete-self-warmup-tasks", serverIds).then(function (r) {
          if (r && r.success === false) { toast((r && (r.error || r.message)) || "清空失败，请重试"); return; }
          if (r && r.partial && r.message) toast(r.message);
          done();
        }).catch(function () { toast("清空失败，请稍后重试"); });
      } else done();
    });
    $("nuProgRows").addEventListener("click", function (e) {
      var sb = e.target.closest("[data-stopacc]");
      if (sb) { stopNurture(sb.getAttribute("data-stopacc")); return; }
      var b = e.target.closest("[data-resume]"); if (!b) return;
      resumeTask(b.getAttribute("data-resume"), b.getAttribute("data-acc"));
    });
    // 点人设下拉外面 / 按 Esc：收起菜单
    document.addEventListener("mousedown", function (e) {
      if (!S.openPersona) return;
      if (e.target && e.target.closest && e.target.closest(".psel")) return;
      S.openPersona = null;
      renderAccounts();
    }, true);
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && S.openPersona) { S.openPersona = null; renderAccounts(); }
    }, true);
  }
  function gotoNav(label) {
    var items = $$(".nav-item", document);
    for (var i = 0; i < items.length; i++) {
      if (items[i].textContent.trim().indexOf(label) === 0) { items[i].click(); return true; }
    }
    return false;
  }

  /* ================= 挂载 / 显示切换 ================= */
  function installCSS() {
    if (document.getElementById(ROOT_ID + "-css")) return;
    var st = document.createElement("style");
    st.id = ROOT_ID + "-css";
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }
  function positionRoot(el) {
    var mc = el.parentElement; if (!mc) return;
    var header = mc.querySelector(".app-header");
    var top = 0;
    if (header) { var hr = header.getBoundingClientRect(), mr = mc.getBoundingClientRect(); top = Math.max(0, Math.round(hr.bottom - mr.top)); }
    if (el.style.top !== top + "px") el.style.top = top + "px";
  }
  function mountRoot() {
    installCSS();
    var mc = document.querySelector(".main-content"); if (!mc) return null;
    var el = document.getElementById(ROOT_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = ROOT_ID;
      el.innerHTML = HTML;
      mc.appendChild(el);
      root = el;
      bindOnce();
    } else if (el.parentElement !== mc) mc.appendChild(el);
    root = el;
    positionRoot(el);
    return el;
  }
  function sync() {
    var present = !!document.querySelector(".account-nurture");
    var el = mountRoot();
    if (!el) return;
    if (present) {
      if (!active) {
        active = true;
        positionRoot(el);
        el.classList.add("open");
        document.body.classList.add("ipnu-nu-open");
        if (!loaded && !loading) loadData();
        else if (everActive) { refreshPool(); refreshRecords(); renderAccounts(); }
      }
      everActive = true;
    } else if (active) {
      active = false;
      el.classList.remove("open");
      document.body.classList.remove("ipnu-nu-open");
    }
  }
  function tick() {
    if (!active) return;
    reloadPersonasIfNeeded();
    refreshRuntime();
  }
  var recTimer = null;
  function boot() {
    if (!document.querySelector(".main-content")) { setTimeout(boot, 300); return; }
    sync();
    setInterval(sync, 350);
    setInterval(tick, 1200);
    recTimer = setInterval(function () { if (active && loaded) refreshRecords(); }, 6000);
    setInterval(function () { if (active && loaded) refreshPool(); }, 2000);
    window.addEventListener("resize", function () { if (root) positionRoot(root); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
  window.__ACCOUNT_NURTURE_ENTRY__ = { reload: function () { loaded = false; return loadData(); }, state: S, renderAccounts: renderAccounts, renderRecords: renderRecords, refreshRuntime: refreshRuntime };

})();

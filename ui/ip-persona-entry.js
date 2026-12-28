/**
 * ip-persona-entry.js —— 「IP定位」改版工作台（人设库 ｜ 人设编辑 ｜ 行业方案 / 提示词测试）
 *
 * 沿用项目注入式入口约定：不改编译 bundle、不覆盖原生节点。
 * 原生视图 .ai-personas-view 出现时，在主内容区（.main-content）下方显示全幅覆盖层，
 * 原生视图仅隐藏不销毁；切走即收起。
 *
 * 数据全部走真实通道：
 *   get-task-config / save-ai-agents / get-playbook-library / get-account-pool /
 *   get-persona-test-quota / dev-test-persona-ai / save-task-config
 * 人设新增「行业方案关联」写入 persona.playbookIndustry（后端白名单保留标量字段），
 * 试跑样例存 personaTestConfigs[id]，保存后同步 Pinia task store。
 */
(function () {
  "use strict";
  if (window.__IP_PERSONA_ENTRY__) return;
  var params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1") return;

  var CSS = "#ipnu-ip .main{flex:1;min-width:0;display:flex;flex-direction:column;position:relative}\n#ipnu-ip .content{flex:1;min-height:0;display:flex;flex-direction:column;padding:6px 20px 18px;overflow:hidden;position:relative}\n#ipnu-ip .content::before{content:\"\";position:absolute;right:-80px;top:-140px;width:520px;height:360px;background:radial-gradient(closest-side,rgba(46,125,255,.16),transparent);pointer-events:none}\n#ipnu-ip .btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 14px;border-radius:9px;font-size:12.5px;color:var(--text-sec);background:rgba(120,180,255,.07);border:1px solid var(--line-2);white-space:nowrap;transition:.15s}\n#ipnu-ip .btn:hover{background:rgba(120,180,255,.13);color:#fff}\n#ipnu-ip .btn.primary{color:#fff;font-weight:600;border-color:transparent;background:linear-gradient(135deg,#3f8dff,#2e7dff);box-shadow:0 6px 18px rgba(46,125,255,.35)}\n#ipnu-ip .btn.primary:hover{background:linear-gradient(135deg,#59a1ff,#3a86ff)}\n#ipnu-ip .btn.sm{height:28px;padding:0 10px;font-size:11.5px;border-radius:7px}\n#ipnu-ip .btn.text{background:none;border-color:transparent;color:var(--text-muted)}\n#ipnu-ip .btn.text:hover{background:var(--ov-07);color:#fff}\n#ipnu-ip .card{background:linear-gradient(180deg,rgba(17,50,88,.66),rgba(8,28,52,.74));border:1px solid var(--line-2);border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,.22),inset 0 1px 0 rgba(160,210,255,.06);display:flex;flex-direction:column;min-height:0;position:relative}\n#ipnu-ip .chip{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;border-radius:999px;font-size:11px;background:var(--ov-07);border:1px solid var(--line-2);color:var(--text-dim);white-space:nowrap}\n#ipnu-ip .chip.cyan{color:#8fe6ff;border-color:rgba(63,216,255,.32);background:rgba(63,216,255,.08)}\n#ipnu-ip .chip.green{color:#7be8b6;border-color:rgba(73,224,160,.32);background:rgba(73,224,160,.08)}\n#ipnu-ip .chip.amber{color:#ffd28a;border-color:rgba(255,181,71,.32);background:rgba(255,181,71,.08)}\n#ipnu-ip .chip.violet{color:#cbb8ff;border-color:rgba(167,139,250,.36);background:rgba(167,139,250,.10)}\n#ipnu-ip .chip.red{color:#ffb3b3;border-color:rgba(255,107,107,.34);background:rgba(255,107,107,.08)}\n#ipnu-ip .chip i{width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block}\n#ipnu-ip .av{display:inline-flex;align-items:center;justify-content:center;border-radius:50%;font-weight:800;color:#04101f;flex:none;font-size:11px;width:22px;height:22px}\n#ipnu-ip .page-head{display:flex;align-items:flex-end;gap:18px;flex:none;margin-bottom:14px}\n#ipnu-ip .page-head h2{margin:0;font-size:21px;font-weight:700;color:#fff;letter-spacing:.01em;line-height:1.25}\n#ipnu-ip .page-head p{margin:6px 0 0;font-size:12.5px;color:var(--text-muted);line-height:1.55}\n#ipnu-ip .ph-stats{display:flex;align-items:center;gap:16px;margin-left:auto;padding:6px 16px;border-radius:12px;background:var(--ov-04);border:1px solid var(--line-1)}\n#ipnu-ip .ph-stats .stat{display:flex;align-items:baseline;gap:5px;white-space:nowrap}\n#ipnu-ip .ph-stats .stat b{font-size:19px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums}\n#ipnu-ip .ph-stats .stat span{font-size:11.5px;color:var(--text-muted)}\n#ipnu-ip .ph-stats .stat.warn b{color:var(--accent-amber)}\n#ipnu-ip .ph-stats .sep{width:1px;height:22px;background:var(--line-2)}\n#ipnu-ip .ip-grid{flex:1;min-height:0;display:grid;grid-template-columns:232px minmax(0,1fr) 340px;gap:14px}\n#ipnu-ip .lib{padding:12px 10px 10px}\n#ipnu-ip .lib-head{display:flex;align-items:center;gap:8px;padding:2px 6px 10px}\n#ipnu-ip .lib-head .t{font-size:13.5px;font-weight:700;color:#fff}\n#ipnu-ip .lib-head .cnt{font-size:11px;color:var(--text-muted);background:var(--ov-07);border-radius:999px;padding:1px 7px}\n#ipnu-ip .lib-search{display:flex;align-items:center;gap:7px;height:32px;border-radius:9px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);padding:0 10px;color:var(--text-muted);font-size:12px;margin:0 4px 8px}\n#ipnu-ip .lib-search svg{width:14px;height:14px;opacity:.7;flex:none}\n#ipnu-ip .plist{flex:1;min-height:0;display:flex;flex-direction:column;gap:3px;overflow:hidden}\n#ipnu-ip .pitem{position:relative;display:flex;align-items:center;gap:10px;padding:8px 9px;border-radius:11px;border:1px solid transparent;cursor:pointer;transition:.15s}\n#ipnu-ip .pitem:hover{background:var(--ov-07)}\n#ipnu-ip .pitem.on{background:linear-gradient(90deg,rgba(46,125,255,.24),rgba(46,125,255,.05));border-color:var(--primary-border);box-shadow:inset 3px 0 0 var(--primary)}\n#ipnu-ip .pitem .pav{width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:14px;color:#04101f;flex:none}\n#ipnu-ip .pitem .pinfo{flex:1;min-width:0}\n#ipnu-ip .pitem .pn{font-size:12.5px;font-weight:600;color:#eaf3ff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#ipnu-ip .pitem.on .pn{color:#fff}\n#ipnu-ip .pitem .pr{font-size:11px;color:var(--text-muted);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:54px}\n#ipnu-ip .pitem .pm{position:absolute;right:9px;bottom:10px;font-size:10.5px;color:var(--text-muted);display:inline-flex;align-items:center;gap:4px}\n#ipnu-ip .pitem .pm i{width:6px;height:6px;border-radius:50%;background:var(--accent-green)}\n#ipnu-ip .pitem .pm.off{color:#5f7ea6}\n#ipnu-ip .pitem .pm.off i{background:#47617f}\n#ipnu-ip .add-dash{margin:8px 4px 2px;height:34px;border-radius:10px;border:1px dashed var(--line-3);color:var(--text-dim);font-size:12px;display:flex;align-items:center;justify-content:center;gap:6px;flex:none}\n#ipnu-ip .add-dash:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.08)}\n#ipnu-ip .edit{overflow:hidden}\n#ipnu-ip .ed-head{display:flex;align-items:center;gap:12px;padding:14px 16px 12px;border-bottom:1px solid var(--line-1);flex:none}\n#ipnu-ip .ed-av{width:40px;height:40px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:17px;font-weight:800;color:#04101f;flex:none;box-shadow:0 6px 16px rgba(0,0,0,.25)}\n#ipnu-ip .ed-title{flex:1;min-width:0}\n#ipnu-ip .ed-name-row{display:flex;align-items:center;gap:6px}\n#ipnu-ip .ed-name{font-size:16px;font-weight:700;color:#fff;background:transparent;border:1px solid transparent;border-radius:7px;padding:1px 6px;margin-left:-6px;width:min(360px,100%);outline:none;transition:.15s}\n#ipnu-ip .ed-name:hover{border-color:var(--line-2)}\n#ipnu-ip .ed-name:focus{border-color:var(--primary-border);background:rgba(4,16,31,.42)}\n#ipnu-ip .ed-sub{font-size:11.5px;color:var(--text-muted);margin-top:4px;display:flex;align-items:center;gap:6px}\n#ipnu-ip .ed-sub .sep{opacity:.5}\n#ipnu-ip .ed-state{flex:none;display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:#7be8b6;padding:4px 10px;border-radius:999px;background:rgba(73,224,160,.08);border:1px solid rgba(73,224,160,.26)}\n#ipnu-ip .ed-state i{width:6px;height:6px;border-radius:50%;background:currentColor}\n#ipnu-ip .ed-state.dirty{color:#ffd28a;background:rgba(255,181,71,.09);border-color:rgba(255,181,71,.32)}\n#ipnu-ip .ed-body{flex:1;min-height:0;padding:6px 16px 0;display:flex;flex-direction:column}\n#ipnu-ip .fblock{padding:13px 0 14px;border-bottom:1px dashed var(--line-1)}\n#ipnu-ip .fblock:last-child{border-bottom:0}\n#ipnu-ip .flabel{display:flex;align-items:center;gap:8px;margin-bottom:9px}\n#ipnu-ip .flabel .step{width:20px;height:20px;border-radius:50%;background:var(--primary-soft);border:1px solid var(--primary-border);color:#8ec0ff;font-size:11px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;flex:none}\n#ipnu-ip .flabel .q{font-size:13px;font-weight:600;color:#eaf3ff}\n#ipnu-ip .flabel .ai-tag{margin-left:auto;font-size:11px;color:#a78bfa;background:rgba(167,139,250,.10);border:1px solid rgba(167,139,250,.28);border-radius:999px;padding:2px 9px;min-width:0;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#ipnu-ip .flabel .ai-expand{margin-left:0;flex:none;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 10px;border-radius:999px;font-size:11px;font-weight:600;color:#d6c9ff;background:linear-gradient(135deg,rgba(139,92,246,.30),rgba(99,102,241,.20));border:1px solid rgba(167,139,250,.50);cursor:pointer;white-space:nowrap;transition:.15s}\n#ipnu-ip .flabel .ai-expand:hover{background:linear-gradient(135deg,rgba(139,92,246,.50),rgba(99,102,241,.34));color:#fff}\n#ipnu-ip .flabel .ai-expand:disabled{opacity:.6;cursor:progress}\n#ipnu-ip .flabel .ai-expand .ic{display:inline-block}\n#ipnu-ip .flabel .ai-expand.busy .ic{animation:ipnu-ai-spin 1s linear infinite}\n@keyframes ipnu-ai-spin{to{transform:rotate(360deg)}}\n#ipnu-ip .flabel .counter{margin-left:auto;font-size:11px;color:var(--text-muted);font-variant-numeric:tabular-nums}\n#ipnu-ip .flabel .counter b{color:var(--text-dim);font-weight:600}\n#ipnu-ip .inp{width:100%;height:36px;border-radius:9px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);color:#eaf3ff;font-size:13px;padding:0 12px;outline:none;transition:.15s}\n#ipnu-ip .inp:hover{border-color:var(--line-3)}\n#ipnu-ip .inp:focus{border-color:var(--primary-border);box-shadow:0 0 0 3px rgba(46,125,255,.14)}\n#ipnu-ip textarea.inp{height:auto;padding:10px 12px;line-height:1.7;resize:none;display:block}\n#ipnu-ip .fhint{font-size:11.5px;color:var(--text-muted);line-height:1.55;margin-top:7px}\n#ipnu-ip .try-chips{display:flex;align-items:center;gap:6px;margin-top:8px;flex-wrap:wrap}\n#ipnu-ip .try-chips span{font-size:11px;color:var(--text-muted)}\n#ipnu-ip .try-chips button{height:22px;padding:0 9px;border-radius:999px;border:1px dashed var(--line-3);font-size:11px;color:var(--text-dim)}\n#ipnu-ip .try-chips button:hover{border-color:var(--primary-border);color:#bfe0ff;background:rgba(46,125,255,.08)}\n#ipnu-ip .bound{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:30px}\n#ipnu-ip .bound .bacc{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 10px 0 5px;border-radius:999px;background:var(--ov-07);border:1px solid var(--line-2);font-size:12px;color:#eaf3ff}\n#ipnu-ip .bound .bacc .av{width:20px;height:20px;font-size:10px}\n#ipnu-ip .bound .blink{margin-left:auto;font-size:11.5px;color:#7db3ff;white-space:nowrap}\n#ipnu-ip .bound .blink:hover{color:#fff}\n#ipnu-ip .bound .bnone{font-size:12px;color:var(--text-muted);padding:6px 10px;border-radius:9px;border:1px dashed var(--line-2);width:100%;display:flex;justify-content:space-between;align-items:center}\n#ipnu-ip .ed-foot{flex:none;display:flex;align-items:center;gap:8px;padding:11px 16px;border-top:1px solid var(--line-1);background:rgba(4,16,31,.22);border-radius:0 0 14px 14px}\n#ipnu-ip .ed-foot .spacer{flex:1}\n#ipnu-ip .ed-foot .tip{font-size:11.5px;color:var(--text-muted)}\n#ipnu-ip #btnSaveIp.dim{opacity:.45;box-shadow:none}\n#ipnu-ip .test{padding:12px 12px 12px}\n#ipnu-ip .test-head{display:flex;align-items:center;gap:8px;padding:1px 2px 0}\n#ipnu-ip .test-head .ti{width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:linear-gradient(135deg,rgba(167,139,250,.34),rgba(63,216,255,.2));border:1px solid rgba(167,139,250,.36);color:#e6dcff;font-size:12px;flex:none}\n#ipnu-ip .test-head .tt{font-size:13.5px;font-weight:700;color:#fff}\n#ipnu-ip .test-head .quota{margin-left:auto;font-size:11px;color:#8fe6ff;background:rgba(63,216,255,.08);border:1px solid rgba(63,216,255,.26);border-radius:999px;padding:3px 9px;white-space:nowrap}\n#ipnu-ip .test-head .quota b{font-weight:700}\n#ipnu-ip .test-sub{font-size:11px;color:var(--text-muted);line-height:1.55;padding:6px 2px 8px}\n#ipnu-ip .test-sub code{color:#9fc0e8;background:rgba(120,180,255,.10);border-radius:4px;padding:0 4px;font-family:Consolas,Menlo,monospace;font-size:10.5px}\n#ipnu-ip .tf{margin-bottom:8px;padding:0 2px}\n#ipnu-ip .tf label{display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px}\n#ipnu-ip .tf .inp{height:32px;font-size:12px;border-radius:8px;padding:0 10px}\n#ipnu-ip .tf textarea.inp{height:62px;padding:7px 10px;line-height:1.55}\n#ipnu-ip .tf .sel{display:flex;align-items:center;justify-content:space-between;height:32px;border-radius:8px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);padding:0 10px;font-size:12px;color:#eaf3ff;cursor:pointer}\n#ipnu-ip .tf .sel span.caret{color:var(--text-muted);font-size:10px}\n#ipnu-ip .t-actions{display:flex;align-items:center;gap:6px;padding:2px 2px 10px}\n#ipnu-ip .t-actions .grow{flex:1}\n#ipnu-ip .t-actions .btn.gen{background:rgba(46,125,255,.14);border-color:var(--primary-border);color:#a9ccff;font-weight:600}\n#ipnu-ip .t-actions .btn.gen:hover{background:rgba(46,125,255,.24);color:#fff}\n#ipnu-ip .t-res{margin:0 2px;border-radius:11px;border:1px solid var(--line-2);background:rgba(4,16,31,.38);padding:10px 11px;flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;gap:9px}\n#ipnu-ip .t-res .rhead{display:flex;align-items:center;gap:8px;font-size:10.5px;color:var(--text-muted);font-family:Consolas,Menlo,monospace}\n#ipnu-ip .t-res .rhead .m{color:#8fe6ff}\n#ipnu-ip .t-res .rhead .ms{margin-left:auto}\n#ipnu-ip .verdicts{display:grid;grid-template-columns:1fr 1fr;gap:8px}\n#ipnu-ip .vd{display:flex;align-items:center;gap:7px;border-radius:9px;padding:7px 9px;background:rgba(73,224,160,.07);border:1px solid rgba(73,224,160,.24)}\n#ipnu-ip .vd .k{font-size:10.5px;color:var(--text-muted);font-family:Consolas,Menlo,monospace}\n#ipnu-ip .vd .v{margin-left:auto;font-size:12px;font-weight:700;color:#7be8b6}\n#ipnu-ip .vd.no{background:rgba(255,107,107,.06);border-color:rgba(255,107,107,.24)}\n#ipnu-ip .vd.no .v{color:#ffb3b3}\n#ipnu-ip .rlabel{font-size:10.5px;color:var(--text-muted);font-family:Consolas,Menlo,monospace}\n#ipnu-ip .reply{position:relative;margin-top:5px;border-radius:11px 11px 11px 3px;background:linear-gradient(135deg,rgba(46,125,255,.26),rgba(63,216,255,.10));border:1px solid rgba(120,180,255,.30);padding:9px 11px;font-size:12.5px;line-height:1.65;color:#f2f8ff}\n#ipnu-ip .thought{font-size:11.5px;line-height:1.6;color:var(--text-dim);border-left:2px solid rgba(167,139,250,.5);padding:1px 0 1px 8px}\n#ipnu-ip .thought b{color:#cbb8ff;font-weight:600;font-size:10.5px;font-family:Consolas,Menlo,monospace;display:block;margin-bottom:2px}\n#ipnu-ip .pbtag{flex:none;font-size:9.5px;font-weight:600;color:#8ec0ff;background:rgba(46,125,255,.14);border:1px solid rgba(46,125,255,.34);border-radius:4px;padding:0 4px;line-height:15px}\n#ipnu-ip .pitem .pn{display:flex;align-items:center;gap:5px}\n#ipnu-ip .pitem .pn .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}\n#ipnu-ip .ed-body{overflow-y:auto}\n#ipnu-ip .ed-body::-webkit-scrollbar{width:6px}\n#ipnu-ip .ed-body::-webkit-scrollbar-thumb{background:rgba(120,180,255,.2);border-radius:999px}\n#ipnu-ip .pb-strip{margin:10px 16px 0;display:flex;align-items:center;gap:10px;padding:8px 10px 8px 11px;border-radius:11px;background:linear-gradient(90deg,rgba(46,125,255,.18),rgba(63,216,255,.05));border:1px solid rgba(120,180,255,.28);flex:none}\n#ipnu-ip .pb-strip.off{background:rgba(4,16,31,.34);border-style:dashed;border-color:var(--line-3)}\n#ipnu-ip .pb-strip .pb-ic{width:28px;height:28px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:rgba(46,125,255,.22);border:1px solid var(--primary-border);color:#a9ccff;font-size:13px;flex:none}\n#ipnu-ip .pb-strip.off .pb-ic{background:var(--ov-07);border-color:var(--line-2);color:var(--text-muted)}\n#ipnu-ip .pb-strip .pb-txt{flex:1;min-width:0}\n#ipnu-ip .pb-strip .pb-t{display:flex;align-items:center;gap:6px;font-size:12.5px;color:#eaf3ff;white-space:nowrap;overflow:hidden}\n#ipnu-ip .pb-strip .pb-t b{color:#fff;font-weight:700}\n#ipnu-ip .pb-strip .pb-t b.pb-n{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#ipnu-ip .pb-strip .pb-t .chip{flex:none}\n#ipnu-ip .pb-strip .pb-k{font-size:10px;color:#8ec0ff;background:rgba(46,125,255,.16);border:1px solid var(--primary-border);border-radius:5px;padding:1px 5px;flex:none;font-weight:600;letter-spacing:.02em}\n#ipnu-ip .pb-strip .pb-s{font-size:11px;color:var(--text-muted);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#ipnu-ip .pb-strip .pb-acts{display:flex;align-items:center;gap:3px;flex:none}\n#ipnu-ip .pb-strip .btn.sm{height:26px;font-size:11px;padding:0 8px;border-radius:7px}\n#ipnu-ip .pb-strip .btn.sm.pri{color:#fff;font-weight:600;border-color:transparent;background:linear-gradient(135deg,#3f8dff,#2e7dff);box-shadow:0 4px 12px rgba(46,125,255,.3)}\n#ipnu-ip .from-pb{font-size:10px;color:#8ec0ff;background:rgba(46,125,255,.14);border:1px solid rgba(46,125,255,.34);border-radius:999px;padding:1px 7px;white-space:nowrap;margin-left:2px}\n#ipnu-ip .flabel .ai-tag.pb{color:#8fe6ff;background:rgba(63,216,255,.08);border-color:rgba(63,216,255,.28)}\n#ipnu-ip .kb-chips{display:flex;align-items:center;gap:6px;margin-top:9px;flex-wrap:wrap}\n#ipnu-ip .kb-chips .kb-lab{width:100%;display:flex;align-items:center;gap:5px;font-size:11px;color:var(--text-muted);margin-bottom:1px}\n#ipnu-ip .kb-chips .kb-lab em{font-style:normal;color:#8ec0ff}\n#ipnu-ip .kb-chips .kb-lab .ln{height:1px;flex:1;background:var(--line-1)}\n#ipnu-ip .kb-chip{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:999px;border:1px solid var(--line-2);background:rgba(4,16,31,.36);font-size:11px;color:var(--text-dim);transition:.15s}\n#ipnu-ip .kb-chip:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.14)}\n#ipnu-ip .kb-chip i{width:5px;height:5px;border-radius:50%;background:#ffb547;flex:none}\n#ipnu-ip .kb-chip.l3 i{background:#7798bf}\n#ipnu-ip .kb-chip.used{border-color:rgba(46,125,255,.42);color:#bfe0ff;background:rgba(46,125,255,.12)}\n#ipnu-ip .test{padding:0;overflow:hidden}\n#ipnu-ip .rt-head{display:flex;align-items:center;gap:8px;padding:10px 12px 0;flex:none}\n#ipnu-ip .rt-tabs{display:flex;gap:3px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);border-radius:10px;padding:3px}\n#ipnu-ip .rt-tab{height:28px;padding:0 10px;border-radius:8px;font-size:12px;color:var(--text-muted);display:inline-flex;align-items:center;gap:5px;white-space:nowrap;transition:.15s}\n#ipnu-ip .rt-tab .ic{font-size:11px;opacity:.85}\n#ipnu-ip .rt-tab:hover{color:#dbeaff}\n#ipnu-ip .rt-tab.on{background:linear-gradient(135deg,rgba(46,125,255,.36),rgba(46,125,255,.16));color:#fff;font-weight:600;box-shadow:inset 0 0 0 1px var(--primary-border)}\n#ipnu-ip .rt-tab .tdot{width:5px;height:5px;border-radius:50%;background:#3fd8ff;flex:none}\n#ipnu-ip .test-head .quota{margin-left:auto}\n#ipnu-ip .rt-head .quota{margin-left:auto;font-size:11px;color:#8fe6ff;background:rgba(63,216,255,.08);border:1px solid rgba(63,216,255,.26);border-radius:999px;padding:3px 9px;white-space:nowrap}\n#ipnu-ip .rt-head .quota b{font-weight:700}\n#ipnu-ip .rt-pane{flex:1;min-height:0;display:flex;flex-direction:column;padding:10px 12px 12px;overflow:hidden}\n#ipnu-ip #rtTest{overflow-y:auto}\n#ipnu-ip #rtTest::-webkit-scrollbar{width:6px}\n#ipnu-ip #rtTest::-webkit-scrollbar-thumb{background:rgba(120,180,255,.22);border-radius:999px}\n#ipnu-ip #rtTest .t-res{flex:none;overflow:visible}\n#ipnu-ip #rtTest .t-empty{flex:none;min-height:132px}\n#ipnu-ip .rt-pane .test-sub{padding:0 2px 8px}\n#ipnu-ip .rt-scroll{flex:1;min-height:0;overflow-y:auto;padding-right:4px;margin-right:-4px}\n#ipnu-ip .rt-scroll::-webkit-scrollbar{width:6px}\n#ipnu-ip .rt-scroll::-webkit-scrollbar-thumb{background:rgba(120,180,255,.22);border-radius:999px}\n#ipnu-ip .rt-scroll::-webkit-scrollbar-track{background:transparent}\n#ipnu-ip .pb-hero{display:flex;align-items:center;gap:10px;padding:10px 11px;border-radius:12px;background:linear-gradient(135deg,rgba(46,125,255,.22),rgba(63,216,255,.05));border:1px solid rgba(120,180,255,.28)}\n#ipnu-ip .pb-hero .hx{width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;color:#04101f;background:linear-gradient(135deg,#3fd8ff,#2e7dff);flex:none}\n#ipnu-ip .pb-hero .hn{font-size:14.5px;font-weight:700;color:#fff;line-height:1.3}\n#ipnu-ip .pb-hero .hs{display:flex;align-items:center;gap:5px;margin-top:5px;flex-wrap:wrap}\n#ipnu-ip .pb-hero .pb-refill{flex:none;align-self:flex-start;font-size:11px;color:#7db3ff;padding:2px 5px;border-radius:6px;white-space:nowrap}\n#ipnu-ip .pb-hero .pb-refill:hover{color:#fff;background:rgba(120,180,255,.14)}\n#ipnu-ip .pb-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:8px}\n#ipnu-ip .pb-stat{border-radius:9px;border:1px solid var(--line-1);background:rgba(4,16,31,.3);padding:6px 8px}\n#ipnu-ip .pb-stat b{display:block;font-size:15px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums;line-height:1.25}\n#ipnu-ip .pb-stat span{font-size:10.5px;color:var(--text-muted);white-space:nowrap}\n#ipnu-ip .pb-sec{padding:9px 0 10px;border-bottom:1px dashed var(--line-1)}\n#ipnu-ip .pb-sec:last-of-type{border-bottom:0}\n#ipnu-ip .pb-sec .sk{display:flex;align-items:center;gap:6px;margin-bottom:6px}\n#ipnu-ip .pb-sec .sk b{font-size:11.5px;font-weight:600;color:#cfe4ff;letter-spacing:.02em}\n#ipnu-ip .pb-sec .sk .n{margin-left:auto;font-size:10.5px;color:var(--text-muted)}\n#ipnu-ip .pb-sec p{margin:0;font-size:12px;line-height:1.65;color:var(--text-sec)}\n#ipnu-ip .pb-pain{display:flex;flex-wrap:wrap;gap:5px}\n#ipnu-ip .pb-pain span{font-size:11px;line-height:1.5;padding:2px 8px;border-radius:7px;background:rgba(255,181,71,.08);border:1px solid rgba(255,181,71,.22);color:#ffd28a}\n#ipnu-ip .pb-kw{display:flex;flex-direction:column;gap:5px}\n#ipnu-ip .pb-kwrow{display:flex;align-items:center;gap:6px;width:100%;text-align:left;padding:5px 8px;border-radius:8px;background:rgba(4,16,31,.34);border:1px solid var(--line-1);font-size:12px;color:#eaf3ff;transition:.15s}\n#ipnu-ip .pb-kwrow:hover{border-color:var(--primary-border);background:rgba(46,125,255,.12)}\n#ipnu-ip .pb-kwrow .kw{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#ipnu-ip .pb-kwrow .kwt{flex:none;font-size:10.5px;color:var(--text-muted)}\n#ipnu-ip .pb-kwrow .plus{flex:none;font-size:11px;color:#5f8dc4;margin-left:2px}\n#ipnu-ip .pb-kwrow:hover .plus{color:#8ec0ff}\n#ipnu-ip .pb-lv{flex:none;font-size:10px;padding:0 6px;line-height:16px;border-radius:999px;border:1px solid var(--line-2);white-space:nowrap}\n#ipnu-ip .pb-lv.l1{color:#ffd28a;border-color:rgba(255,181,71,.35);background:rgba(255,181,71,.08)}\n#ipnu-ip .pb-lv.l2{color:#8fe6ff;border-color:rgba(63,216,255,.32);background:rgba(63,216,255,.08)}\n#ipnu-ip .pb-lv.l3{color:var(--text-muted);border-color:var(--line-2);background:var(--ov-07)}\n#ipnu-ip .pb-quote{font-size:12px;line-height:1.65;color:#e8f2ff;padding:7px 10px;border-radius:9px;background:rgba(4,16,31,.36);border-left:2px solid rgba(63,216,255,.5)}\n#ipnu-ip .pb-quote + .pb-quote{margin-top:6px}\n#ipnu-ip .pb-quote b{display:block;font-size:10px;font-weight:600;color:#8fe6ff;letter-spacing:.03em;margin-bottom:2px}\n#ipnu-ip .pb-quote.amber{border-left-color:rgba(255,181,71,.55)}\n#ipnu-ip .pb-quote.amber b{color:#ffd28a}\n#ipnu-ip .pb-ban{display:flex;flex-wrap:wrap;gap:5px}\n#ipnu-ip .pb-ban span{font-size:11px;line-height:1.5;padding:2px 8px;border-radius:7px;background:rgba(255,107,107,.08);border:1px solid rgba(255,107,107,.26);color:#ffb3b3}\n#ipnu-ip .pb-note{display:flex;align-items:flex-start;gap:7px;margin-top:10px;padding:8px 10px;border-radius:10px;border:1px dashed var(--line-3);font-size:11.5px;line-height:1.55;color:var(--text-dim)}\n#ipnu-ip .pb-note .ni{color:#8fe6ff;flex:none}\n#ipnu-ip .pb-note button{color:#7db3ff;white-space:nowrap;flex:none;font-size:11.5px}\n#ipnu-ip .pb-note button:hover{color:#fff}\n#ipnu-ip .pb-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:20px 18px;gap:6px}\n#ipnu-ip .pb-empty .pe-ic{width:44px;height:44px;border-radius:13px;display:flex;align-items:center;justify-content:center;font-size:18px;color:var(--text-muted);background:var(--ov-07);border:1px dashed var(--line-3);margin-bottom:4px}\n#ipnu-ip .pb-empty .pe-t{font-size:13px;font-weight:600;color:#eaf3ff}\n#ipnu-ip .pb-empty .pe-s{font-size:11.5px;line-height:1.65;color:var(--text-muted);margin-bottom:6px}\n#ipnu-ip .pb-empty .btn.primary{height:32px;padding:0 14px;font-size:12px}\n#ipnu-ip .pb-samples{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:7px;padding:0 2px}\n#ipnu-ip .pb-samples .sl{width:100%;font-size:11px;color:var(--text-muted);display:flex;align-items:center;gap:5px}\n#ipnu-ip .pb-samples .sl em{font-style:normal;color:#8ec0ff}\n#ipnu-ip .pb-samples button{height:22px;padding:0 8px;border-radius:999px;border:1px solid var(--line-2);background:rgba(4,16,31,.36);font-size:11px;color:var(--text-dim)}\n#ipnu-ip .pb-samples button:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.14)}\n#ipnu-ip .pb-samples button.on{border-color:var(--primary-border);background:rgba(46,125,255,.18);color:#bfe0ff}\n#ipnu-ip .t-empty{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:5px;margin:0 2px;border-radius:11px;border:1px dashed var(--line-2);background:rgba(4,16,31,.26);padding:16px;color:var(--text-muted);font-size:11.5px;line-height:1.6}\n#ipnu-ip .t-empty b{color:var(--text-dim);font-weight:600;font-size:12px}\n#ipnu-ip .tf-lab{display:flex;align-items:center;justify-content:space-between;margin-bottom:4px}\n#ipnu-ip .tf-lab label{margin-bottom:0}\n#ipnu-ip .tf-lab .mini{font-size:10.5px;color:#8ec0ff}\n#ipnu-ip .pb-mask{position:absolute;inset:0;z-index:70;background:rgba(2,8,18,.68);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:22px}\n#ipnu-ip .pb-modal{width:min(880px,100%);height:min(690px,94%);display:flex;flex-direction:column;border-radius:16px;background:linear-gradient(180deg,#0e3359,#08213d);border:1px solid var(--line-3);box-shadow:0 30px 80px rgba(0,0,0,.55);overflow:hidden}\n#ipnu-ip .pm-head{display:flex;align-items:flex-start;gap:12px;padding:16px 18px 12px;flex:none}\n#ipnu-ip .pm-t{font-size:16px;font-weight:700;color:#fff}\n#ipnu-ip .pm-s{font-size:11.5px;color:var(--text-muted);margin-top:4px}\n#ipnu-ip .pm-x{margin-left:auto;width:28px;height:28px;border-radius:8px;color:var(--text-muted);font-size:13px;display:inline-flex;align-items:center;justify-content:center}\n#ipnu-ip .pm-x:hover{background:var(--ov-12);color:#fff}\n#ipnu-ip .pm-search{display:flex;align-items:center;gap:8px;margin:0 18px 12px;height:36px;border-radius:10px;background:rgba(4,16,31,.46);border:1px solid var(--line-2);padding:0 11px;flex:none}\n#ipnu-ip .pm-search:focus-within{border-color:var(--primary-border);box-shadow:0 0 0 3px rgba(46,125,255,.14)}\n#ipnu-ip .pm-search svg{width:14px;height:14px;opacity:.65;flex:none}\n#ipnu-ip .pm-search input{flex:1;background:transparent;border:0;outline:none;color:#eaf3ff;font-size:12.5px}\n#ipnu-ip .pm-search input::placeholder{color:var(--text-muted)}\n#ipnu-ip .pm-list{flex:1;min-height:0;overflow-y:auto;padding:0 18px 12px;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;align-content:start}\n#ipnu-ip .pm-list::-webkit-scrollbar{width:7px}\n#ipnu-ip .pm-list::-webkit-scrollbar-thumb{background:rgba(120,180,255,.22);border-radius:999px}\n#ipnu-ip .pm-card{display:flex;flex-direction:column;gap:6px;text-align:left;padding:10px 11px;border-radius:11px;border:1px solid var(--line-2);background:rgba(4,16,31,.32);transition:.15s;cursor:pointer}\n#ipnu-ip .pm-card:hover{border-color:var(--primary-border);background:rgba(46,125,255,.12);transform:translateY(-1px)}\n#ipnu-ip .pm-card.on{border-color:#3fd8ff;background:rgba(63,216,255,.10);box-shadow:inset 0 0 0 1px rgba(63,216,255,.35)}\n#ipnu-ip .pm-card .cn{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:700;color:#fff}\n#ipnu-ip .pm-card .cn .cur{margin-left:auto;font-size:10px;font-weight:600;color:#8fe6ff;border:1px solid rgba(63,216,255,.36);border-radius:999px;padding:0 6px;line-height:16px;flex:none}\n#ipnu-ip .pm-card .cm{display:flex;align-items:center;gap:5px;font-size:10.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden}\n#ipnu-ip .pm-card .ct{font-size:11px;color:var(--text-dim);line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}\n#ipnu-ip .pm-card .cf{display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--text-muted);margin-top:1px}\n#ipnu-ip .pm-card .cf b{font-weight:600;color:#9fc0e8}\n#ipnu-ip .pm-card.pm-custom{border:1px dashed rgba(255,210,138,.55);background:linear-gradient(180deg,rgba(255,210,138,.10),rgba(4,16,31,.34))}\n#ipnu-ip .pm-card.pm-custom:hover{border-color:#ffd28a;background:rgba(255,210,138,.15)}\n#ipnu-ip .pm-card.pm-custom.on{border-color:#ffd28a;background:rgba(255,210,138,.12);box-shadow:inset 0 0 0 1px rgba(255,210,138,.35)}\n#ipnu-ip .pm-card.pm-custom .cn .plus{width:18px;height:18px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;background:rgba(255,210,138,.18);color:#ffd28a;font-size:13px;font-weight:700;line-height:1;flex:none}\n#ipnu-ip .pm-card.pm-custom .ct{color:#ffe2b5}\n#ipnu-ip .pm-empty{grid-column:1/-1;text-align:center;color:var(--text-muted);font-size:12px;padding:36px 0}\n#ipnu-ip .pm-foot{display:flex;align-items:center;gap:10px;padding:11px 18px;border-top:1px solid var(--line-1);background:rgba(4,16,31,.28);flex:none}\n#ipnu-ip .pm-tip{font-size:11px;color:var(--text-muted);line-height:1.5}\n#ipnu-ip .pb-toast{position:absolute;left:50%;bottom:74px;transform:translateX(-50%) translateY(8px);z-index:80;padding:8px 16px;border-radius:999px;background:rgba(10,37,66,.97);border:1px solid rgba(63,216,255,.42);color:#eaf6ff;font-size:12.5px;box-shadow:0 12px 30px rgba(0,0,0,.45);opacity:0;transition:.2s;pointer-events:none;white-space:nowrap}\n#ipnu-ip .pb-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}\n#ipnu-ip .nu-page{display:flex;align-items:flex-end;gap:16px;flex:none;margin-bottom:13px}\n#ipnu-ip .nu-page .ph-txt{flex:1;min-width:0}\n#ipnu-ip .nu-state-pill{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 12px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid var(--line-2);background:var(--ov-07);color:var(--text-dim);white-space:nowrap}\n#ipnu-ip .nu-state-pill i{width:7px;height:7px;border-radius:50%;background:currentColor}\n#ipnu-ip .app.nu-running .nu-state-pill{color:#7be8b6;border-color:rgba(73,224,160,.34);background:rgba(73,224,160,.09)}\n#ipnu-ip .app.nu-running .nu-state-pill i{box-shadow:0 0 8px currentColor;animation:blink 1.6s infinite}\n@keyframes blink{0%,100%{opacity:1}50%{opacity:.35}}\n#ipnu-ip #nuRunBtn.stop{background:linear-gradient(135deg,#ff7b7b,#e85555);box-shadow:0 6px 18px rgba(232,85,85,.32)}\n#ipnu-ip .nu-hero{flex:none;display:flex;align-items:stretch;gap:0;padding:0;overflow:hidden;margin-bottom:13px}\n#ipnu-ip .hero-l{display:flex;align-items:center;gap:14px;padding:14px 18px 14px 16px;flex:none;width:288px;border-right:1px solid var(--line-1)}\n#ipnu-ip .orb{width:52px;height:52px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;position:relative;background:radial-gradient(circle at 35% 30%,rgba(120,180,255,.30),rgba(10,37,66,.9));border:1px solid var(--line-3);color:var(--text-muted);font-size:19px}\n#ipnu-ip .app.nu-running .orb{color:#7be8b6;border-color:rgba(73,224,160,.4);background:radial-gradient(circle at 35% 30%,rgba(73,224,160,.32),rgba(10,37,66,.9))}\n#ipnu-ip .app.nu-running .orb::before,#ipnu-ip .app.nu-running .orb::after{content:\"\";position:absolute;inset:-1px;border-radius:50%;border:1px solid rgba(73,224,160,.5);animation:ring 2.2s ease-out infinite}\n#ipnu-ip .app.nu-running .orb::after{animation-delay:1.1s}\n@keyframes ring{0%{transform:scale(1);opacity:.7}100%{transform:scale(1.75);opacity:0}}\n#ipnu-ip .hero-l .hl-t{font-size:15px;font-weight:700;color:#fff;line-height:1.3}\n#ipnu-ip .hero-l .hl-s{font-size:11.5px;color:var(--text-muted);margin-top:4px;line-height:1.5}\n#ipnu-ip .hero-r{flex:1;min-width:0;display:flex;flex-direction:column;padding:11px 16px 11px}\n#ipnu-ip .hstats{display:flex;align-items:center;gap:0}\n#ipnu-ip .hstat{flex:1;min-width:0;padding:0 14px;border-left:1px solid var(--line-1)}\n#ipnu-ip .hstat:first-child{border-left:0;padding-left:2px}\n#ipnu-ip .hstat .k{font-size:11px;color:var(--text-muted);white-space:nowrap}\n#ipnu-ip .hstat .v{font-size:21px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums;line-height:1.25;margin-top:2px;white-space:nowrap}\n#ipnu-ip .hstat .v small{font-size:11.5px;font-weight:400;color:var(--text-muted);margin-left:3px}\n#ipnu-ip .hstat.dim .v{color:#5f7ea6}\n#ipnu-ip .hstat .sub{font-size:11px;color:var(--text-muted);margin-top:1px;white-space:nowrap}\n#ipnu-ip .hstat .sub b{color:#9fc0e8;font-weight:600}\n#ipnu-ip .hprog{margin-top:9px;padding-top:9px;border-top:1px dashed var(--line-1);display:flex;flex-direction:column;gap:7px;min-height:0}\n#ipnu-ip .hp-row{display:flex;align-items:center;gap:9px;font-size:11.5px}\n#ipnu-ip .hp-row .nm{width:96px;flex:none;color:#eaf3ff;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#ipnu-ip .hp-row .bar{flex:1;height:7px;border-radius:999px;background:rgba(120,180,255,.10);overflow:hidden;position:relative}\n#ipnu-ip .hp-row .bar i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#2e7dff,#3fd8ff);box-shadow:0 0 10px rgba(63,216,255,.35)}\n#ipnu-ip .hp-row .bar.amber i{background:linear-gradient(90deg,#ffb547,#ffd28a);box-shadow:0 0 10px rgba(255,181,71,.3)}\n#ipnu-ip .hp-row .pc{width:34px;text-align:right;color:#8fe6ff;font-weight:600;font-variant-numeric:tabular-nums;flex:none}\n#ipnu-ip .hp-row .st{width:176px;flex:none;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right}\n#ipnu-ip .hp-row .st b{color:#ffd28a;font-weight:600}\n#ipnu-ip .app:not(.nu-running) .only-run{display:none!important}\n#ipnu-ip .app:not(.nu-running):not(.nu-paused) .only-live{display:none!important}\n#ipnu-ip .app.nu-running .only-idle,#ipnu-ip .app.nu-paused .only-idle{display:none!important}\n#ipnu-ip .app:not(.nu-paused) .only-pause{display:none!important}\n#ipnu-ip .app.nu-paused .nu-state-pill{color:#ffd28a;border-color:rgba(255,181,71,.34);background:rgba(255,181,71,.09)}\n#ipnu-ip .app.nu-paused .nu-state-pill i{box-shadow:0 0 8px currentColor}\n#ipnu-ip .app.nu-paused .orb{color:#ffd28a;border-color:rgba(255,181,71,.42);background:radial-gradient(circle at 35% 30%,rgba(255,181,71,.30),rgba(10,37,66,.9))}\n#ipnu-ip .app.nu-paused .orb::before{content:\"\";position:absolute;inset:-1px;border-radius:50%;border:1px solid rgba(255,181,71,.5);animation:ring 2.2s ease-out infinite}\n#ipnu-ip .hp-row .pact{flex:none;height:22px;padding:0 8px;border-radius:7px;font-size:10.5px;font-weight:600;color:#ffe3b0;background:rgba(255,181,71,.12);border:1px solid rgba(255,181,71,.38);white-space:nowrap;transition:.15s}\n#ipnu-ip .hp-row .pact:hover{background:rgba(255,181,71,.24);color:#fff}\n#ipnu-ip .hp-row.paused .st{width:auto;flex:none}\n#ipnu-ip .hero-empty{display:flex;align-items:center;gap:8px;margin-top:10px;padding-top:9px;border-top:1px dashed var(--line-1);font-size:11.5px;color:var(--text-muted)}\n#ipnu-ip .hero-empty b{color:#9fc0e8;font-weight:600}\n#ipnu-ip .nu-grid{flex:none;display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,1fr);gap:14px;margin-bottom:13px}\n#ipnu-ip .nu-card-h{display:flex;align-items:center;gap:9px;padding:12px 14px 10px;flex:none}\n#ipnu-ip .nu-card-h .ic{width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:var(--primary-soft);border:1px solid var(--primary-border);color:#8ec0ff;font-size:12px;flex:none;font-weight:700}\n#ipnu-ip .nu-card-h .t{font-size:13.5px;font-weight:700;color:#fff}\n#ipnu-ip .nu-card-h .sub{font-size:11px;color:var(--text-muted);margin-left:2px}\n#ipnu-ip .nu-card-h .right{margin-left:auto;display:flex;align-items:center;gap:6px}\n#ipnu-ip .nu-card-b{padding:0 14px 12px;flex:1;min-height:0}\n#ipnu-ip .nu-lead{font-size:11.5px;color:var(--text-muted);line-height:1.55;margin:0 0 9px}\n#ipnu-ip .arow{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:11px;border:1px solid var(--line-1);background:rgba(4,16,31,.24);margin-bottom:7px}\n#ipnu-ip .arow:hover{border-color:var(--line-3)}\n#ipnu-ip .arow.on{border-color:var(--primary-border);background:linear-gradient(90deg,rgba(46,125,255,.15),rgba(4,16,31,.2))}\n#ipnu-ip .arow.dis{opacity:.52;background:transparent}\n#ipnu-ip .ck{width:18px;height:18px;border-radius:6px;border:1px solid var(--line-3);flex:none;display:inline-flex;align-items:center;justify-content:center;background:rgba(4,16,31,.5);color:transparent;font-size:11px;font-weight:800}\n#ipnu-ip .arow.on .ck{background:linear-gradient(135deg,#3f8dff,#2e7dff);border-color:transparent;color:#fff}\n#ipnu-ip .arow .av{width:30px;height:30px;font-size:12px}\n#ipnu-ip .arow .am{flex:1;min-width:0}\n#ipnu-ip .arow .an{font-size:12.5px;font-weight:600;color:#eaf3ff;display:flex;align-items:center;gap:6px;white-space:nowrap;overflow:hidden}\n#ipnu-ip .arow .an em{font-style:normal;font-weight:400;font-size:11px;color:var(--text-muted)}\n#ipnu-ip .arow .as{font-size:11px;color:var(--text-muted);margin-top:2px;display:flex;align-items:center;gap:5px}\n#ipnu-ip .arow .as i{width:6px;height:6px;border-radius:50%;background:var(--accent-green);display:inline-block}\n#ipnu-ip .arow .as.off i{background:#5f7ea6}\n#ipnu-ip .arow .aright{flex:none;display:flex;align-items:center;gap:6px}\n#ipnu-ip .asub{margin:-3px 0 8px 38px;padding:8px 10px 8px 12px;border-left:2px solid rgba(46,125,255,.45);display:flex;flex-direction:column;gap:7px}\n#ipnu-ip .asub .kw-row{display:flex;align-items:center;gap:8px}\n#ipnu-ip .asub .kw-row label{font-size:11px;color:var(--text-muted);flex:none;width:58px}\n#ipnu-ip .asub .kw-row .inp{height:30px;font-size:12px;border-radius:8px;flex:1;background:rgba(4,16,31,.42)}\n#ipnu-ip .asub .bind-row{display:flex;align-items:center;gap:7px;font-size:11px;color:var(--text-muted)}\n#ipnu-ip .nu-links{display:flex;align-items:center;gap:12px;margin-top:2px}\n#ipnu-ip .nu-links a{font-size:11.5px;color:#7db3ff;cursor:pointer}\n#ipnu-ip .nu-links a:hover{color:#fff}\n#ipnu-ip .rblock{padding:10px 0 11px;border-bottom:1px dashed var(--line-1)}\n#ipnu-ip .rblock:first-child{padding-top:2px}\n#ipnu-ip .rblock:last-child{border-bottom:0;padding-bottom:0}\n#ipnu-ip .rb-head{display:flex;align-items:center;gap:7px;margin-bottom:8px}\n#ipnu-ip .rb-head .rk{font-size:12.5px;font-weight:600;color:#eaf3ff}\n#ipnu-ip .rb-head .rh{font-size:11px;color:var(--text-muted)}\n#ipnu-ip .rb-head .presets{margin-left:auto;display:flex;gap:4px}\n#ipnu-ip .presets button{height:22px;padding:0 8px;border-radius:999px;font-size:10.5px;color:var(--text-muted);border:1px solid transparent}\n#ipnu-ip .presets button:hover{color:#bfe0ff}\n#ipnu-ip .presets button.on{color:#8ec0ff;background:var(--primary-soft);border-color:var(--primary-border);font-weight:600}\n#ipnu-ip .range-row{display:flex;align-items:center;gap:8px;margin-bottom:8px}\n#ipnu-ip .numbox{display:inline-flex;align-items:center;height:34px;border-radius:9px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);padding:0 4px 0 10px;min-width:88px}\n#ipnu-ip .numbox input{width:44px;background:transparent;border:0;outline:none;color:#fff;font-size:15px;font-weight:700;font-variant-numeric:tabular-nums}\n#ipnu-ip .numbox .u{font-size:11px;color:var(--text-muted);padding-right:6px}\n#ipnu-ip .range-row .sep{color:var(--text-muted)}\n#ipnu-ip .dual{flex:1;position:relative;height:6px;border-radius:999px;background:rgba(120,180,255,.13);margin:0 4px}\n#ipnu-ip .dual i{position:absolute;top:0;bottom:0;border-radius:999px;background:linear-gradient(90deg,#2e7dff,#3fd8ff)}\n#ipnu-ip .dual b{position:absolute;top:50%;width:14px;height:14px;border-radius:50%;background:#eaf6ff;border:2px solid #2e7dff;transform:translate(-50%,-50%);box-shadow:0 2px 6px rgba(0,0,0,.4)}\n#ipnu-ip .scale{display:flex;justify-content:space-between;font-size:10px;color:#5f7ea6;padding:0 2px;margin-top:-3px;margin-bottom:6px}\n#ipnu-ip .engage{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}\n#ipnu-ip .eng{border-radius:11px;border:1px solid var(--line-1);background:rgba(4,16,31,.24);padding:8px 10px 9px}\n#ipnu-ip .eng .ek{display:flex;align-items:center;gap:5px;font-size:11.5px;color:var(--text-dim);margin-bottom:5px}\n#ipnu-ip .eng .ek span.ico{font-size:11px}\n#ipnu-ip .eng .ev{display:flex;align-items:baseline;gap:2px;font-size:19px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums}\n#ipnu-ip .eng .ev small{font-size:11px;font-weight:400;color:var(--text-muted)}\n#ipnu-ip .eng .ebar{height:4px;border-radius:999px;background:rgba(120,180,255,.12);margin-top:6px;overflow:hidden}\n#ipnu-ip .eng .ebar i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#2e7dff,#3fd8ff)}\n#ipnu-ip .eng.c2 .ebar i{background:linear-gradient(90deg,#a78bfa,#d3c2ff)}\n#ipnu-ip .eng.c3 .ebar i{background:linear-gradient(90deg,#49e0a0,#9ff5cf)}\n#ipnu-ip .rules{flex:none;display:flex;align-items:center;gap:10px;padding:9px 14px;margin-bottom:13px;border-radius:12px;background:rgba(63,216,255,.05);border:1px solid rgba(63,216,255,.18)}\n#ipnu-ip .rules .ri{width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:rgba(63,216,255,.12);color:#8fe6ff;font-size:13px;flex:none}\n#ipnu-ip .rules .rt{font-size:12px;color:var(--text-dim);flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#ipnu-ip .rules .rt b{color:#fff;font-weight:600}\n#ipnu-ip .rules .rt em{font-style:normal;color:#ffb347}\n#ipnu-ip .rules button{font-size:11.5px;color:#7db3ff;flex:none;white-space:nowrap}\n#ipnu-ip .rules button:hover{color:#fff}\n#ipnu-ip .rec{flex:1;min-height:0;overflow:hidden}\n#ipnu-ip .rec-h{display:flex;align-items:center;gap:8px;padding:11px 14px 0;flex:none}\n#ipnu-ip .rec-h .ic{width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:var(--primary-soft);border:1px solid var(--primary-border);color:#8ec0ff;font-size:12px;flex:none}\n#ipnu-ip .rec-h .t{font-size:13.5px;font-weight:700;color:#fff}\n#ipnu-ip .rec-tabs{display:flex;align-items:center;gap:2px;margin-left:10px}\n#ipnu-ip .rec-tabs button{height:26px;padding:0 10px;border-radius:8px;font-size:11.5px;color:var(--text-muted);display:inline-flex;align-items:center;gap:5px}\n#ipnu-ip .rec-tabs button b{font-weight:600;font-variant-numeric:tabular-nums;opacity:.8}\n#ipnu-ip .rec-tabs button.on{background:var(--primary-soft);color:#8ec0ff;font-weight:600}\n#ipnu-ip .rec-h .ract{margin-left:auto;display:flex;gap:6px}\n#ipnu-ip .rec-h .ract .btn{height:28px;padding:0 11px;font-size:11.5px;border-radius:8px}\n#ipnu-ip .btn.danger-ghost{color:#ff9a9a;border-color:rgba(255,107,107,.28);background:rgba(255,107,107,.06)}\n#ipnu-ip .btn.danger-ghost:hover{background:rgba(255,107,107,.14);color:#ffc2c2}\n#ipnu-ip table.rtab{width:100%;border-collapse:collapse;margin-top:9px}\n#ipnu-ip table.rtab th{font-size:11px;font-weight:500;color:var(--text-muted);text-align:left;padding:7px 10px;background:rgba(120,180,255,.05);border-top:1px solid var(--line-1);border-bottom:1px solid var(--line-1);white-space:nowrap}\n#ipnu-ip table.rtab th:first-child,#ipnu-ip table.rtab td:first-child{padding-left:16px;width:34px}\n#ipnu-ip table.rtab td{font-size:12px;color:var(--text-sec);padding:8px 10px;border-bottom:1px solid var(--line-1);vertical-align:middle;white-space:nowrap}\n#ipnu-ip table.rtab tr:hover td{background:rgba(120,180,255,.04)}\n#ipnu-ip table.rtab tr.run td{background:linear-gradient(90deg,rgba(46,125,255,.10),rgba(46,125,255,.02))}\n#ipnu-ip table.rtab td .t2{font-size:11px;color:var(--text-muted);margin-top:2px;display:flex;align-items:center;gap:5px}\n#ipnu-ip table.rtab td .t2.act{color:#9fc0e8}\n#ipnu-ip table.rtab td .t2.act b{font-weight:400;color:#7798bf}\n#ipnu-ip .acc-stack{display:flex;align-items:center}\n#ipnu-ip .acc-stack .av{width:22px;height:22px;font-size:10px;border:2px solid #0b2b4f;margin-left:-6px}\n#ipnu-ip .acc-stack .av:first-child{margin-left:0}\n#ipnu-ip .acc-stack .an{margin-left:7px;color:#eaf3ff}\n#ipnu-ip .status{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600}\n#ipnu-ip .status i{width:6px;height:6px;border-radius:50%;background:currentColor}\n#ipnu-ip .status.run{color:#7be8b6}\n#ipnu-ip .status.done{color:#9fc0e8}\n#ipnu-ip .status.stop{color:#ffd28a}\n#ipnu-ip .status.fail{color:#ff9a9a}\n#ipnu-ip .mini-bar{width:74px;height:4px;border-radius:999px;background:rgba(120,180,255,.14);margin-top:5px;overflow:hidden}\n#ipnu-ip .mini-bar i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#2e7dff,#3fd8ff)}\n#ipnu-ip .chip .pbsrc{margin-left:2px;font-size:9px;font-weight:700;color:#8ec0ff;background:rgba(46,125,255,.2);border:1px solid rgba(120,180,255,.3);border-radius:4px;padding:0 4px;line-height:14px;flex:none}\n#ipnu-ip .asub .kw-row .inp::placeholder{color:#647fa3}\n#ipnu-ip .kw-pb{margin-top:6px;padding:7px 9px 8px;border-radius:10px;background:linear-gradient(135deg,rgba(46,125,255,.10),rgba(63,216,255,.03));border:1px solid rgba(120,180,255,.22)}\n#ipnu-ip .kw-pb.off{background:rgba(4,16,31,.30);border:1px dashed var(--line-2)}\n#ipnu-ip .kw-pb-h{display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--text-muted);margin-bottom:6px;white-space:nowrap;overflow:hidden;min-height:16px}\n#ipnu-ip .kw-pb-h .pk{font-size:9.5px;font-weight:700;color:#8ec0ff;background:rgba(46,125,255,.18);border:1px solid var(--primary-border);border-radius:4px;padding:0 4px;line-height:15px;flex:none;letter-spacing:.02em}\n#ipnu-ip .kw-pb-h .pk.off{color:var(--text-muted);background:var(--ov-07);border-color:var(--line-2)}\n#ipnu-ip .kw-pb-h em{font-style:normal;color:#cfe4ff;font-weight:600}\n#ipnu-ip .kw-pb-h .ln{flex:1;min-width:6px;height:1px;background:var(--line-1)}\n#ipnu-ip .kw-pb-h .tip{flex:none;color:#5f8dc4}\n#ipnu-ip .kw-pb-h .go{flex:none;color:#7db3ff;font-size:10.5px;padding:0}\n#ipnu-ip .kw-pb-h .go:hover{color:#fff}\n#ipnu-ip .kw-chips{display:flex;flex-wrap:wrap;gap:5px}\n#ipnu-ip .kwc{display:inline-flex;align-items:center;gap:4px;height:23px;padding:0 8px;border-radius:999px;border:1px solid var(--line-2);background:rgba(4,16,31,.42);font-size:10.5px;color:var(--text-dim);transition:.15s;max-width:100%;white-space:nowrap}\n#ipnu-ip .kwc i{width:5px;height:5px;border-radius:50%;background:#ffb547;flex:none}\n#ipnu-ip .kwc.l2 i{background:#3fd8ff}\n#ipnu-ip .kwc.l3 i{background:#7798bf}\n#ipnu-ip .kwc:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.18)}\n#ipnu-ip .kwc.used{border-color:rgba(46,125,255,.48);background:rgba(46,125,255,.16);color:#cfe6ff}\n#ipnu-ip .kwc.used::after{content:\"✓\";font-size:9px;color:#8fe6ff;font-weight:700}\n#ipnu-ip .kw-off-s{font-size:10.5px;color:var(--text-muted);line-height:1.55}\n#ipnu-ip .kw-hint{display:flex;align-items:flex-start;gap:6px;font-size:10.5px;color:var(--text-muted);line-height:1.55}\n#ipnu-ip .kw-hint::before{content:\"\";width:5px;height:5px;border-radius:50%;background:#3fd8ff;flex:none;margin-top:5px;opacity:.7}\n#ipnu-ip .kw-hint b{color:#9fc0e8;font-weight:600}\n#ipnu-ip .judge{display:flex;flex-direction:column;gap:6px}\n#ipnu-ip .jg{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:9px;background:rgba(4,16,31,.3);border:1px solid var(--line-1)}\n#ipnu-ip .jg .n{width:18px;height:18px;border-radius:50%;background:var(--primary-soft);border:1px solid var(--primary-border);color:#8ec0ff;font-size:10.5px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;flex:none}\n#ipnu-ip .jg .jt{display:flex;align-items:baseline;gap:8px;min-width:0;white-space:nowrap;overflow:hidden}\n#ipnu-ip .jg .jt b{font-size:12px;font-weight:600;color:#eaf3ff;flex:none}\n#ipnu-ip .jg .jt span{font-size:11px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis}\n#ipnu-ip .jg.hit{border-color:rgba(73,224,160,.26);background:rgba(73,224,160,.06)}\n#ipnu-ip .jg.hit .n{background:rgba(73,224,160,.16);border-color:rgba(73,224,160,.42);color:#7be8b6}\n#ipnu-ip .jg.hit .jt span{color:#9fe0c6}\n#ipnu-ip .jg.skip .n{background:var(--ov-07);border-color:var(--line-2);color:var(--text-muted)}\n#ipnu-ip .judge-note{font-size:10.5px;color:var(--text-muted);line-height:1.55;margin-top:7px}\n#ipnu-ip .judge-note b{color:#9fc0e8;font-weight:600}\n#ipnu-ip{position:absolute;left:0;right:0;top:64px;bottom:0;z-index:50;display:none;overflow:hidden;font-family:\"Microsoft YaHei\",\"PingFang SC\",\"Segoe UI\",system-ui,sans-serif;color:var(--text-sec);font-size:13px;-webkit-font-smoothing:antialiased;--primary:#2e7dff;--primary-strong:#4b93ff;--primary-soft:rgba(46,125,255,.16);--primary-border:rgba(46,125,255,.42);--accent-cyan:#3fd8ff;--accent-green:#49e0a0;--accent-amber:#ffb547;--accent-red:#ff6b6b;--accent-violet:#a78bfa;--text-main:#ffffff;--text-sec:#d6e7fa;--text-dim:#9fc0e8;--text-muted:#7798bf;--line-1:rgba(120,180,255,.10);--line-2:rgba(120,180,255,.16);--line-3:rgba(120,180,255,.24);--card:rgba(10,37,66,.62);--card-solid:#0a2542;--bg-app:#04101f;--ov-04:rgba(120,180,255,.05);--ov-07:rgba(120,180,255,.07);--ov-12:rgba(120,180,255,.12);--ov-16:rgba(120,180,255,.16);}\n#ipnu-ip.open{display:block}\n#ipnu-ip *,#ipnu-ip *::before,#ipnu-ip *::after{box-sizing:border-box}\n#ipnu-ip [hidden]{display:none!important}\n#ipnu-ip button{font-family:inherit;cursor:pointer;border:0;background:none;color:inherit;padding:0}\n#ipnu-ip input,#ipnu-ip textarea,#ipnu-ip select{font-family:inherit}\n#ipnu-ip .num{font-variant-numeric:tabular-nums}\n#ipnu-ip .app{display:flex;height:100%;border:0;border-radius:0;box-shadow:none;background:linear-gradient(180deg,#0b2b4f 0%,#08203c 46%,#04101f 100%)}\n#ipnu-ip .plist{overflow-y:auto}\n#ipnu-ip .lib-search input{flex:1;min-width:0;background:none!important;border:0!important;outline:none!important;box-shadow:none!important;color:#eaf3ff;font-size:12px;padding:0!important;height:auto!important}\n#ipnu-ip .lib-search input::placeholder{color:var(--text-muted)}\n#ipnu-ip .lib-search:focus-within{border-color:var(--primary-border)}\n#ipnu-ip .pb-mask{z-index:90}\n#ipnu-ip .pb-toast{z-index:95}\n#ipnu-ip .sel-native{appearance:none;-webkit-appearance:none;padding-right:28px;background-image:linear-gradient(45deg,transparent 50%,#7798bf 50%),linear-gradient(135deg,#7798bf 50%,transparent 50%);background-position:calc(100% - 16px) 15px,calc(100% - 11px) 15px;background-size:5px 5px,5px 5px;background-repeat:no-repeat;cursor:pointer}\n#ipnu-ip .sel-native option{background:#0a2542;color:#eaf7ff}\n#ipnu-ip .empty-tip{padding:18px 10px;text-align:center;color:var(--text-muted);font-size:12px;line-height:1.7}\n#ipnu-ip .btn[disabled]{opacity:.45;cursor:not-allowed;box-shadow:none}\n#ipnu-ip .ed-state.loading i{background:var(--accent-amber);box-shadow:0 0 8px var(--accent-amber)}\n#ipnu-ip .t-res.err .reply{color:#ffb3b3}\n#ipnu-ip ::-webkit-scrollbar{width:6px;height:6px}\n#ipnu-ip ::-webkit-scrollbar-thumb{background:rgba(120,180,255,.22);border-radius:3px}\n#ipnu-ip ::-webkit-scrollbar-track{background:transparent}\nbody.ipnu-ip-open .content-scroll-area{overflow:hidden!important}\n#ipnu-ip .pb-tools{display:flex;align-items:center;gap:6px;margin-top:8px;flex:none}\n#ipnu-ip .pb-tool{display:inline-flex;align-items:center;gap:5px;height:30px;padding:0 10px;border-radius:8px;font-size:12px;color:#cfe4ff;background:rgba(120,180,255,.08);border:1px solid var(--line-2);transition:.15s;white-space:nowrap}\n#ipnu-ip .pb-tool:hover{background:rgba(46,125,255,.18);border-color:var(--primary-border);color:#fff}\n#ipnu-ip .pb-tool span{font-size:12px;opacity:.9}\n#ipnu-ip .pb-hint{font-size:11px;line-height:1.55;color:var(--text-muted);margin-top:8px;padding:6px 9px;border-radius:8px;background:rgba(63,216,255,.06);border:1px dashed rgba(63,216,255,.22)}\n#ipnu-ip .pb-newbie{font-size:11.5px;line-height:1.6;color:#ffe2b5;margin-top:8px;padding:7px 9px;border-radius:9px;background:rgba(255,181,71,.08);border:1px dashed rgba(255,181,71,.3)}\n#ipnu-ip .pb-group{margin-top:10px}\n#ipnu-ip .pb-group-t{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:#8fe6ff;letter-spacing:.02em;padding:2px 0 4px}\n#ipnu-ip .pb-group-t i{font-style:normal;width:16px;height:16px;border-radius:50%;background:rgba(46,125,255,.2);border:1px solid var(--primary-border);color:#a9ccff;font-size:10px;display:inline-flex;align-items:center;justify-content:center;flex:none}\n#ipnu-ip .pb-sec.pb-click{cursor:pointer;border-radius:9px;padding:8px 8px 9px;margin:0 -8px;border-bottom:0;transition:.15s}\n#ipnu-ip .pb-sec.pb-click:hover{background:rgba(46,125,255,.09)}\n#ipnu-ip .pb-sec.pb-click:hover .pb-pen{color:#fff;border-color:var(--primary-border)}\n#ipnu-ip .pb-pen{display:inline-flex;align-items:center;gap:3px;font-size:10.5px;color:#8ec0ff;padding:1px 6px;border-radius:999px;border:1px solid rgba(120,180,255,.24);background:rgba(46,125,255,.08);cursor:pointer;white-space:nowrap;transition:.15s}\n#ipnu-ip .pb-pen:hover{color:#fff;background:rgba(46,125,255,.22)}\n#ipnu-ip .sk .pb-pen{margin-left:auto}\n#ipnu-ip .pb-view p{margin:0}\n#ipnu-ip .pb-miss{font-size:11.5px;color:#6f8fb8;font-style:normal}\n#ipnu-ip .pb-sec.editing{background:rgba(4,16,31,.42);border:1px solid var(--primary-border);border-radius:10px;padding:8px 9px 9px;margin:0 -9px 6px;border-bottom:1px solid var(--primary-border)}\n#ipnu-ip .pb-edit-inp{margin-top:2px;font-size:12.5px;line-height:1.65}\n#ipnu-ip textarea.pb-edit-inp{height:auto;min-height:64px}\n#ipnu-ip .pb-edit-bar{display:flex;align-items:center;gap:6px;margin-top:8px}\n#ipnu-ip .pb-edit-bar .sp{flex:1}\n#ipnu-ip .pb-edit-bar .btn.primary{color:#fff}\n#ipnu-ip .pb-edit-hint{font-size:10.5px;color:var(--text-muted);line-height:1.4}\n#ipnu-ip .pb-kwgrid{display:flex;flex-wrap:wrap;gap:6px}\n#ipnu-ip .pb-kwchip{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px 0 10px;border-radius:9px;border:1px solid var(--line-2);background:rgba(4,16,31,.34);font-size:11.5px;color:#eaf3ff;transition:.15s;max-width:100%}\n#ipnu-ip .pb-kwchip:hover{border-color:var(--primary-border);background:rgba(46,125,255,.14)}\n#ipnu-ip .pb-kwchip .w{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#ipnu-ip .pb-kwchip .plus{font-size:11px;color:#5f8dc4}\n#ipnu-ip .pb-kwchip:hover .plus{color:#8ec0ff}\n#ipnu-ip .pb-kwedit-row{display:flex;align-items:center;gap:5px;margin-bottom:6px}\n#ipnu-ip .pb-kwedit-row .pb-kw-w{flex:1;min-width:0;height:30px;font-size:12px;padding:0 8px;border-radius:8px}\n#ipnu-ip .pb-kwedit-row .pb-kw-lv{width:96px;flex:none;height:30px;font-size:11px;border-radius:8px;background:rgba(4,16,31,.42);border:1px solid var(--line-2);color:#eaf3ff;padding:0 4px;outline:none}\n#ipnu-ip .pb-kw-del{width:26px;height:26px;flex:none;border-radius:7px;color:#ffb3b3;background:rgba(255,107,107,.08);border:1px solid rgba(255,107,107,.24);font-size:11px;display:inline-flex;align-items:center;justify-content:center}\n#ipnu-ip .pb-kw-del:hover{background:rgba(255,107,107,.18);color:#fff}\n#ipnu-ip .pb-kw-add{align-self:flex-start;height:28px;font-size:11.5px;color:#9fc0e8;border:1px dashed var(--line-3);margin-top:2px}\n#ipnu-ip .pb-kw-add:hover{border-color:var(--primary-border);color:#fff}\n#ipnu-ip .pb-empty-acts{display:flex;align-items:center;gap:8px;margin-top:4px}\n#ipnu-ip .pb-modal.np-modal{width:min(600px,100%);height:auto;max-height:92%}\n#ipnu-ip .np-body{padding:0 18px 12px;display:flex;flex-direction:column;gap:9px;overflow-y:auto}\n#ipnu-ip .np-f{display:flex;flex-direction:column;gap:5px}\n#ipnu-ip .np-f>span{font-size:12px;color:#cfe4ff;font-weight:600;display:flex;align-items:center;gap:6px}\n#ipnu-ip .np-f>span em{font-style:normal;font-weight:500;font-size:10.5px;color:var(--text-muted)}\n#ipnu-ip .np-f .inp{font-size:12.5px}\n#ipnu-ip .np-f textarea.inp{padding:8px 10px;line-height:1.6;resize:none}\n#ipnu-ip .np-row{display:flex;gap:10px}\n#ipnu-ip .np-row .np-f{flex:1;min-width:0}\n#ipnu-ip .np-tip{font-size:11px;line-height:1.55;color:#ffe2b5;background:rgba(255,181,71,.08);border:1px dashed rgba(255,181,71,.28);border-radius:8px;padding:6px 9px}\n#ipnu-ip .np-f select.inp{padding:0 8px;color:#eaf3ff;background:rgba(4,16,31,.42)}\n#ipnu-ip .np-f select.inp option{background:#0a2542;color:#eaf3ff}\nbody.ipnu-ip-open .ai-personas-view{visibility:hidden!important}\n";
  var HTML = "<div class=\"app\">\r\n    \r\n\r\n    <div class=\"main\">\r\n      \r\n\r\n      <section class=\"content\">\r\n        <div class=\"page-head\">\r\n          <div>\r\n            <h2>IP 人设库</h2>\r\n            <p>写清「我是谁 · 我要找谁」；可关联<b style=\"color:#9fc0e8;font-weight:600\">知识库</b>，按行业一键带入客户画像、痛点与高意向关键词，保存后在账号池绑定抖音账号。</p>\r\n          </div>\r\n          <div class=\"ph-stats\">\r\n            <div class=\"stat\"><b id=\"stTotal\">—</b><span>个人设</span></div>\r\n            <span class=\"sep\"></span>\r\n            <div class=\"stat\"><b id=\"stPb\" style=\"color:#8fe6ff\">—</b><span>已关联方案库</span></div>\r\n            <span class=\"sep\"></span>\r\n            <div class=\"stat\"><b id=\"stBound\">—</b><span>已绑定账号</span></div>\r\n            <span class=\"sep\"></span>\r\n            <div class=\"stat warn\"><b id=\"stWait\">—</b><span>待绑定</span></div>\r\n          </div>\r\n          <button class=\"btn primary\" id=\"btnNewIp\" style=\"height:36px;padding:0 16px\"><span style=\"font-size:15px;line-height:1;margin-top:-1px\">＋</span> 新建 IP 人设</button>\r\n        </div>\r\n\r\n        <div class=\"ip-grid\">\r\n          <!-- 人设库 -->\r\n          <div class=\"card lib\">\r\n            <div class=\"lib-head\"><span class=\"t\">我的人设</span><span class=\"cnt\" id=\"libCnt\">0</span></div>\r\n            <div class=\"lib-search\"><svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"><circle cx=\"11\" cy=\"11\" r=\"6.5\"/><path d=\"M16 16l4.5 4.5\"/></svg><input id=\"libSearch\" placeholder=\"搜索人设 / 行业\" spellcheck=\"false\" autocomplete=\"off\"></div>\r\n            <div class=\"plist\" id=\"plist\"></div>\r\n            <button class=\"add-dash\" id=\"addIp\">＋ 新建人设</button>\r\n          </div>\r\n\r\n          <!-- 编辑区 -->\r\n          <div class=\"card edit\">\r\n            <div class=\"ed-head\">\r\n              <div class=\"ed-av\" id=\"edAv\">英</div>\r\n              <div class=\"ed-title\">\r\n                <div class=\"ed-name-row\"><input class=\"ed-name\" id=\"edName\" value=\"\" spellcheck=\"false\" aria-label=\"人设别名\"></div>\r\n                <div class=\"ed-sub\"><span id=\"edSubRole\">—</span><span class=\"sep\">·</span><span id=\"edSubSaved\">—</span></div>\r\n              </div>\r\n              <div class=\"ed-state\" id=\"edState\"><i></i><span>已保存</span></div>\r\n            </div>\r\n            <div class=\"pb-strip\" id=\"pbStrip\"></div>\r\n            <div class=\"ed-body\">\r\n              <div class=\"fblock\">\r\n                <div class=\"flabel\"><span class=\"step\">1</span><span class=\"q\">你的身份 / 职业是？</span><span id=\"roleFrom\"></span><span class=\"counter\"><b id=\"roleCnt\">0</b>/255</span></div>\r\n                <input class=\"inp\" id=\"edRole\" value=\"\" spellcheck=\"false\">\r\n                <div class=\"fhint\">越具体越好：写清行业 + 角色，例如「资深全屋定制设计师」「小学英语培训老师」。绑定后系统就以这个身份发言——评论按这行的资深从业者口吻来写。</div>\r\n              </div>\r\n              <div class=\"fblock\">\r\n                <div class=\"flabel\"><span class=\"step\">2</span><span class=\"q\">你要找什么人？</span><span class=\"ai-tag\" id=\"goalTag\">✦ 像聊天一样写一两句就行</span><button type=\"button\" class=\"ai-expand\" id=\"btnAiExpand\" title=\"把你随手写的几个字扩写成完整的目标人群描述（调用 AI 大模型）\"><span class=\"ic\">✦</span><span id=\"aiExpandTxt\">AI 扩写</span></button></div>\r\n                <textarea class=\"inp\" id=\"edGoal\" rows=\"4\" spellcheck=\"false\"></textarea>\r\n                <div class=\"fhint\" id=\"goalHint\">随便写一点就行（比如「想做抖音的老板」），再点右上「AI 扩写」让模型补完整；有特别想要或明确不要的人，也可以再补一句。</div>\r\n                <div class=\"kb-chips\" id=\"kbChips\"></div>\r\n              </div>\r\n              <div class=\"fblock\" style=\"border-bottom:0\">\r\n                <div class=\"flabel\"><span class=\"step\">3</span><span class=\"q\">这个 IP 现在绑在哪些账号上？</span></div>\r\n                <div class=\"bound\" id=\"edBound\"></div>\r\n              </div>\r\n            </div>\r\n            <div class=\"ed-foot\">\r\n              <span class=\"tip\" id=\"edTip\">保存后账号池才能选到这个人设</span>\r\n              <span class=\"spacer\"></span>\r\n              <button class=\"btn\" id=\"btnUndo\">↺ 撤销更改</button>\r\n              <button class=\"btn primary dim\" id=\"btnSaveIp\">保存配置</button>\r\n            </div>\r\n          </div>\r\n\r\n          <!-- 右栏：行业方案 / 提示词测试 -->\r\n          <div class=\"card test\">\r\n            <div class=\"rt-head\">\r\n              <div class=\"rt-tabs\" id=\"rtTabs\">\r\n                <button type=\"button\" class=\"rt-tab on\" data-rt=\"pb\"><span class=\"ic\">▤</span>行业方案</button>\r\n                <button type=\"button\" class=\"rt-tab\" data-rt=\"test\"><span class=\"ic\">✦</span>提示词测试</button>\r\n              </div>\r\n              <span class=\"quota\" id=\"rtQuota\" hidden>本月剩余 <b id=\"rtQuotaN\">-</b> 次</span>\r\n            </div>\r\n\r\n            <!-- 页签 1：行业方案 -->\r\n            <div class=\"rt-pane\" id=\"rtPb\" data-pane=\"pb\">\r\n              <div class=\"rt-scroll\" id=\"pbPanel\"></div>\r\n            </div>\r\n\r\n            <!-- 页签 2：提示词测试 -->\r\n            <div class=\"rt-pane\" id=\"rtTest\" data-pane=\"test\" hidden>\r\n              <div class=\"test-sub\">用当前编辑区配置实时调用 <code>V5 comment-decision</code>，不用先保存。</div>\r\n              <div class=\"tf\">\r\n                <label>场景</label>\r\n                <select class=\"inp sel-native\" id=\"testMode\"><option value=\"reply\">回复评论</option><option value=\"post\">发评论</option></select>\r\n              </div>\r\n              <div class=\"tf\">\r\n                <label>视频标题</label>\r\n                <input class=\"inp\" id=\"testTitle\" value=\"\" spellcheck=\"false\">\r\n              </div>\r\n              <div class=\"tf\">\r\n                <label>用户昵称</label>\r\n                <input class=\"inp\" id=\"testNick\" value=\"\" spellcheck=\"false\" autocomplete=\"off\">\r\n              </div>\r\n              <div class=\"tf\">\r\n                <label>用户评论</label>\r\n                <textarea class=\"inp\" id=\"testComment\" spellcheck=\"false\"></textarea>\r\n                <div class=\"pb-samples\" id=\"pbSamples\"></div>\r\n              </div>\r\n              <div class=\"t-actions\">\r\n                <button class=\"btn sm gen\" id=\"btnGen\">✦ 生成</button>\r\n                <button class=\"btn sm\" id=\"btnSaveSample\" type=\"button\">保存样例</button>\r\n                <button class=\"btn sm text\" id=\"btnResetTest\">恢复默认</button>\r\n              </div>\r\n              <div class=\"t-empty\" id=\"tEmpty\"><b>点「✦ 生成」试一条</b><span>用当前编辑区的人设 + 上方评论样本，走一遍 V5 comment-decision 判断</span></div>\r\n              <div class=\"t-res\" id=\"tRes\" hidden>\r\n                <div class=\"rhead\"><span class=\"m\">V5 comment-decision</span><span class=\"ms\" id=\"tMs\">—</span><span id=\"tQuota\"></span></div>\r\n                <div class=\"verdicts\">\r\n                  <div class=\"vd\"><span class=\"k\">should_like</span><span class=\"v\" id=\"tLike\">—</span></div>\r\n                  <div class=\"vd\"><span class=\"k\">should_reply</span><span class=\"v\" id=\"tReplyFlag\">—</span></div>\r\n                </div>\r\n                <div>\r\n                  <div class=\"rlabel\">reply_content</div>\r\n                  <div class=\"reply\" id=\"genReply\"></div>\r\n                </div>\r\n                <div class=\"thought\"><b>thought</b><span id=\"genThought\"></span></div>\r\n              </div>\r\n            </div>\r\n          </div>\r\n        </div>\r\n      </section>\r\n\r\n\r\n    </div>\r\n\r\n      <!-- 行业选择弹层（复用：更换/关联行业 & 新建人设） -->\r\n      <div class=\"pb-mask\" id=\"pbMask\" hidden>\r\n        <div class=\"pb-modal\" role=\"dialog\" aria-modal=\"true\" aria-label=\"从知识库选择行业\">\r\n          <div class=\"pm-head\">\r\n            <div>\r\n              <div class=\"pm-t\" id=\"pmTitle\">从知识库选择行业</div>\r\n              <div class=\"pm-s\" id=\"pmSub\"></div>\r\n            </div>\r\n            <button class=\"pm-x\" id=\"pmClose\" type=\"button\">✕</button>\r\n          </div>\r\n          <div class=\"pm-search\">\r\n            <svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"><circle cx=\"11\" cy=\"11\" r=\"6.5\"/><path d=\"M16 16l4.5 4.5\"/></svg>\r\n            <input id=\"pmSearch\" placeholder=\"搜索行业 / 赛道 / 目标客户，或输入「自定义」\" spellcheck=\"false\">\r\n          </div>\r\n          <div class=\"pm-list\" id=\"pmList\"></div>\r\n          <div class=\"pm-foot\">\r\n            <button class=\"btn sm\" id=\"pmNewPb\" type=\"button\">＋ 新建方案库</button>\r\n            <button class=\"btn sm text\" id=\"pmBlank\" type=\"button\">创建空白人设</button>\r\n            <span class=\"pm-tip\" id=\"pmTip\">选中即带入：目标客户 · 核心需求 · 主要痛点 · 高意向关键词 · 开场/摸底话术 · 禁用表述，带入后可继续微调</span>\r\n          </div>\r\n        </div>\r\n      </div>\r\n      <div class=\"pb-mask\" id=\"npMask\" hidden>\r\n        <div class=\"pb-modal np-modal\" role=\"dialog\" aria-modal=\"true\" aria-label=\"新建方案库\">\r\n          <div class=\"pm-head\">\r\n            <div>\r\n              <div class=\"pm-t\">新建方案库</div>\r\n              <div class=\"pm-s\">给自己所在的行业建一份专属方案，保存后立刻用到当前人设上</div>\r\n            </div>\r\n            <button class=\"pm-x\" id=\"npClose\" type=\"button\">✕</button>\r\n          </div>\r\n          <div class=\"np-body\">\r\n            <label class=\"np-f\"><span>方案名称 <em>必填，例如：宠物医院 / 少儿编程</em></span><input class=\"inp\" id=\"npName\" maxlength=\"40\" spellcheck=\"false\" placeholder=\"写你所在的行业或业务，如：宠物医院\"></label>\r\n            <div class=\"np-row\">\r\n              <label class=\"np-f\"><span>赛道 / 类型 <em>选填</em></span><input class=\"inp\" id=\"npSeg\" maxlength=\"30\" spellcheck=\"false\" placeholder=\"例如：本地生活/高客单\"></label>\r\n              <label class=\"np-f\"><span>优先级 <em>选填</em></span><select class=\"inp\" id=\"npPri\"><option value=\"C\" selected>C 普通</option><option value=\"B\">B 较优先</option><option value=\"A\">A 最优先</option></select></label>\r\n            </div>\r\n            <label class=\"np-f\"><span>你的客户是谁？ <em>建议填，写客户不是写自己</em></span><input class=\"inp\" id=\"npTarget\" maxlength=\"200\" spellcheck=\"false\" placeholder=\"例如：养猫养狗、愿意为宠物花钱的宠主\"></label>\r\n            <label class=\"np-f\"><span>他们最想要什么？ <em>建议填</em></span><textarea class=\"inp\" id=\"npNeed\" rows=\"2\" maxlength=\"400\" spellcheck=\"false\" placeholder=\"例如：找到靠谱、不乱收费的宠物医院\"></textarea></label>\r\n            <label class=\"np-f\"><span>他们最头疼什么？ <em>选填，一行写一条</em></span><textarea class=\"inp\" id=\"npPain\" rows=\"3\" maxlength=\"400\" spellcheck=\"false\" placeholder=\"例如：&#10;怕被过度检查乱花钱&#10;不知道哪家医生专业\"></textarea></label>\r\n            <div class=\"np-tip\">先填这几项就能用。评论回复话术、私信开场、摸底问题、禁用表述，创建后在右侧点一下就能继续补。</div>\r\n          </div>\r\n          <div class=\"pm-foot\">\r\n            <span class=\"pm-tip\">保存后写入「知识库 · 行业方案」，并自动关联到当前人设</span>\r\n            <span style=\"flex:1\"></span>\r\n            <button class=\"btn sm text\" id=\"npCancel\" type=\"button\">取消</button>\r\n            <button class=\"btn sm primary\" id=\"npSave\" type=\"button\" style=\"color:#fff\">创建并使用</button>\r\n          </div>\r\n        </div>\r\n      </div>\r\n      <div class=\"pb-toast\" id=\"pbToast\"></div>\r\n  </div>";

  var ROOT_ID = "ipnu-ip";
  /* 评论意向词芯片（追加在 .kb-chip 基础样式之后） */
  var CSS_IW = "#ipnu-ip .kb-chip.s{border-color:rgba(255,120,120,.46);color:#ffb9b9;background:rgba(255,110,110,.08)}\n" +
    "#ipnu-ip .kb-chip.s i{background:#ff7a7a}\n" +
    "#ipnu-ip .kb-chip.a{border-color:rgba(255,181,71,.42);color:#ffd9a3}\n" +
    "#ipnu-ip .kb-chip.a i{background:#ffb547}\n" +
    "#ipnu-ip .kb-chip.b i{background:#5aa9ff}\n" +
    "#ipnu-ip .kb-chip.c i{background:#7798bf}\n" +
    "#ipnu-ip .kb-chip.used{opacity:1;border-color:rgba(46,125,255,.55);color:#bfe0ff;background:rgba(46,125,255,.16)}\n" +
    "#ipnu-ip .kb-chip.used i{display:none}\n" +
    "#ipnu-ip .kb-more{display:inline-flex;align-items:center;height:24px;padding:0 10px;border-radius:999px;border:1px dashed var(--line-2);background:none;font-size:11px;color:#8ec0ff}\n" +
    "#ipnu-ip .kb-more:hover{border-color:var(--primary-border);color:#fff;background:rgba(46,125,255,.14)}\n" +
    "#ipnu-ip .kb-lab .iw-src{height:22px;font-size:11px;color:#bfe0ff;background:rgba(4,16,31,.5);border:1px solid var(--line-2);border-radius:6px;padding:0 4px;outline:none}\n" +
    "#ipnu-ip .kb-empty{width:100%;margin-top:2px;padding:9px 11px;border:1px dashed var(--line-2);border-radius:9px;font-size:12px;line-height:1.65;color:var(--text-dim);background:rgba(120,180,255,.04)}\n" +
    "#ipnu-ip .kb-empty b{color:#bfe0ff;font-weight:600}";
  /* 首次读取数据时的整页加载遮罩：避免先闪一下模板里的空人设（头像「英」/ 已保存 / 0 个）再跳成真实数据 */
  var CSS_BOOT = "#ipnu-ip .ip-boot{display:none;position:absolute;inset:0;z-index:30;align-items:center;justify-content:center;background:linear-gradient(180deg,#0b2b4f 0%,#08203c 46%,#04101f 100%)}\n" +
    "#ipnu-ip.booting .ip-boot{display:flex}\n" +
    "#ipnu-ip .ip-boot-box{display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center}\n" +
    "#ipnu-ip .ip-boot-spin{width:26px;height:26px;border-radius:50%;border:2.5px solid rgba(140,190,255,.2);border-top-color:#5aa9ff;animation:ipnu-boot-spin .8s linear infinite}\n" +
    "@keyframes ipnu-boot-spin{to{transform:rotate(360deg)}}\n" +
    "#ipnu-ip .ip-boot-t{font-size:14px;font-weight:700;color:#dbeafe;letter-spacing:.5px}\n" +
    "#ipnu-ip .ip-boot-s{font-size:12px;color:rgba(180,205,235,.62)}";
  var root = null, mounted = false, loading = false, loaded = false;
  var toastTimer = null, active = false, everActive = false;
  var invoke = window.ipcRenderer && window.ipcRenderer.invoke;

  function $(id) { return root ? root.querySelector("#" + id) : null; }
  function $$(sel, r) { return Array.prototype.slice.call((r || root).querySelectorAll(sel)); }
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
  function hueOf(str) {
    var s = String(str || ""), h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return HUES[h % HUES.length];
  }
  function hueBg(h) { return "linear-gradient(135deg,hsl(" + h + " 92% 74%),hsl(" + h + " 82% 56%))"; }
  function pad2(n) { return n < 10 ? "0" + n : "" + n; }
  function fmtSaved(ts) {
    if (!ts) return "";
    var d = new Date(Number(ts));
    if (isNaN(d.getTime())) return "";
    return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }
  function splitList(s, re) { return String(s || "").split(re || /[；;]/).map(function (x) { return x.trim(); }).filter(Boolean); }

  /* ================= 状态 ================= */
  var S = {
    personas: [],          // 工作副本
    accountPersonas: {},
    accounts: [],          // {id,name,nickname,platform,status}
    PB: [], PB_MAP: {},
    curId: null,
    search: "",
    rightTab: "pb",
    modalMode: "bind",
    quota: null,
    authFree: false,
    saving: false,
    testLoading: false,
    editField: null,       // 右栏正在行内编辑的字段 key（或 "keywords"）
    editDraft: "",
    kwDraft: null,
    pbSaving: false,
    npSaving: false,
    expanding: false,     // 「你要找什么人？」AI 扩写进行中
    IW_PID: {},           // 知识库·评论意向词：人设 id -> {industry, words:[{text,level,type,reason,hits,high}], total, intent, updatedAt}
    IW_NAME: {},          // 同上，按人设名兜底索引（人设重建换了 id 时仍能对上）
    IW_IND: {},           // 知识库·评论意向词：行业名 -> 该行业汇总的意向词（人设自己没分组时的同步来源）
    iwMore: {}            // 人设 id -> 评论意向词芯片是否展开全部
  };
  var HUES = [28, 205, 160, 262, 30, 190, 12, 330, 220, 60, 130, 300];

  /* ================= 数据转换 ================= */
  function buildPB(lib) {
    var inds = (lib && lib.industries) || [];
    var kws = (lib && lib.keywords) || [];
    var cms = (lib && lib.comments) || [];
    var byKw = {}, byCm = {};
    kws.forEach(function (k) {
      var n = k["行业"]; if (!n) return;
      (byKw[n] = byKw[n] || []).push({
        w: String(k["关键词"] || "").trim(),
        t: String(k["关键词类型"] || "").trim(),
        lv: String(k["意向层级"] || "").split(/\s+/)[0] || "",
        pos: String(k["建议布局位置"] || "").trim()
      });
    });
    cms.forEach(function (c) {
      var n = c["行业"]; if (!n) return;
      (byCm[n] = byCm[n] || []).push({ t: String(c["话术类型"] || "").trim(), x: String(c["评论内容"] || "").trim() });
    });
    return inds.map(function (x) {
      var n = String(x["行业"] || "").trim();
      return {
        n: n, track: String(x["赛道"] || "").trim(), pri: String(x["优先级"] || "").trim(),
        target: String(x["目标客户"] || "").trim(), need: String(x["核心需求"] || "").trim(),
        pain: splitList(x["主要痛点"], /[；;]/),
        kws: (byKw[n] || []).filter(function (k) { return k.w; }),
        talk: String(x["评论截流话术"] || "").trim(), open: String(x["私信/评论开场"] || "").trim(),
        qual: String(x["资格摸底问题"] || "").trim(),
        ban: splitList(x["禁用表述"], /[、,，;；]/),
        cc: (byCm[n] || []).length, cm: byCm[n] || []
      };
    }).filter(function (x) { return x.n; });
  }
  function goalFromPb(ind) {
    var kws = ind.kws.slice(0, 3).map(function (k) { return k.w; }).join(" / ");
    return "找" + ind.target + "的老板与市场负责人；他们想" + ind.need + "。" + (kws ? "留言「" + kws + "」也算。" : "");
  }
  function testFromPb(ind) {
    var c0 = ind.cm[0] || { x: "" };
    return { mode: "reply", title: "做" + ind.n + "的老板：为什么咨询不少，有效客户却没几个？", nickname: "晚风吹过", comment: c0.x };
  }
  function defaultTest(p) {
    var ind = pbOf(p);
    if (ind) return testFromPb(ind);
    return { mode: "reply", title: (p.name || "人设") + "：这类评论怎么回？", nickname: "晚风吹过", comment: "" };
  }
  function promptFrom(role, goal, ind) {
    var r = String(role || "").trim() || "专业客服代表";
    var g = String(goal || "").trim() || "为用户提供解答和优质咨询体验";
    var text = "身份：" + r + "；目的：" + g;
    if (ind) {
      var lines = [];
      if (ind.need) lines.push("核心需求：" + ind.need + "。");
      if (ind.pain && ind.pain.length) lines.push("客户痛点：" + ind.pain.join("、") + "。");
      if (ind.open) lines.push("开场参考：" + ind.open);
      if (ind.qual) lines.push("资格摸底：" + ind.qual);
      if (ind.ban && ind.ban.length) lines.push("严禁表述：" + ind.ban.join("、") + "。");
      lines.push("评论要像真实同行交流，先共鸣再引导，不硬推、不留联系方式。");
      text += "\n" + lines.join("\n");
    }
    return text;
  }
  function inferIndustry(rec) {
    var cand = String(rec.playbookIndustry || rec.industry || "").trim();
    if (cand && S.PB_MAP[cand]) return cand;
    var id = String(rec.id || "");
    if (id.indexOf("persona_playbook_") === 0) {
      var fromId = id.slice("persona_playbook_".length);
      if (S.PB_MAP[fromId]) return fromId;
    }
    var nm = String(rec.name || "").trim();
    if (S.PB_MAP[nm] && /行业获客顾问/.test(String(rec.role || ""))) return nm;
    return "";
  }
  function normalizePersona(rec) {
    var p = clone(rec || {});
    p._orig = clone(rec || {});
    p.industry = inferIndustry(p);
    p._snap = { name: p.name || "", role: p.role || "", goal: p.goal || "", industry: p.industry || "" };
    p._test = null;
    delete p.playbookIndustry;
    return p;
  }

  /* ================= 工具 ================= */
  function toast(msg) {
    var t = $("pbToast"); if (!t) return;
    t.textContent = msg; t.classList.add("show");
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2600);
  }
  function pbOf(p) { return (p && p.industry && S.PB_MAP[p.industry]) || null; }
  function curPersona() {
    for (var i = 0; i < S.personas.length; i++) if (S.personas[i].id === S.curId) return S.personas[i];
    return S.personas[0] || null;
  }
  function accById(id) {
    for (var i = 0; i < S.accounts.length; i++) if (String(S.accounts[i].id) === String(id)) return S.accounts[i];
    return null;
  }
  function shortId(id) { var s = String(id || ""); return s.length > 8 ? s.slice(0, 4) + "…" + s.slice(-4) : s; }
  function accDisplay(id) {
    var a = accById(id);
    if (!a) return "账号 " + shortId(id);
    return a.nickname || a.name || a.remark || ("账号 " + shortId(id));
  }
  function boundAccountIds(p) {
    var out = [];
    var hasPool = S.accounts.length > 0;
    for (var acc in S.accountPersonas) {
      if (!Object.prototype.hasOwnProperty.call(S.accountPersonas, acc)) continue;
      if (S.accountPersonas[acc] !== p.id) continue;
      // 账号池已加载时只认现存账号：删号/重建后残留的旧 id 不能当绑定展示
      if (hasPool && !accById(acc)) continue;
      out.push(acc);
    }
    return out;
  }
  function snapOf(p) { return { name: p.name || "", role: p.role || "", goal: p.goal || "", industry: p.industry || "" }; }
  function isDirty(p) {
    if (!p) return false;
    if (!p._snap) return true;
    return p._snap.name !== (p.name || "") || p._snap.role !== (p.role || "") ||
      p._snap.goal !== (p.goal || "") || p._snap.industry !== (p.industry || "");
  }
  function testCfgFor(p, forceReset) {
    if (p._test && !forceReset) return p._test;
    var saved = null;
    if (!forceReset) {
      var st = taskStore();
      var map = (st && st.config && st.config.personaTestConfigs) || S.personaTestConfigs || {};
      if (p.id && map && map[p.id]) saved = map[p.id];
    }
    var d = defaultTest(p);
    if (saved) d = { mode: saved.mode || "reply", title: saved.videoTitle || "", nickname: saved.nickname || "晚风吹过", comment: saved.comment || "" };
    p._test = d;
    return d;
  }

  /* ================= 加载 ================= */
  function unwrapCfg(resp) {
    if (!resp) return {};
    if (resp.config && typeof resp.config === "object") return resp.config;
    if (resp.data && resp.data.config && typeof resp.data.config === "object") return resp.data.config;
    return {};
  }
  function unwrapLib(resp) {
    if (!resp) return null;
    if (Array.isArray(resp.industries)) return resp;
    if (resp.data && Array.isArray(resp.data.industries)) return resp.data;
    return null;
  }
  function applyLib(lib) {
    S.PB = buildPB(lib);
    S.PB_MAP = {};
    S.PB.forEach(function (x) { S.PB_MAP[x.n] = x; });
  }

  /* ================= 知识库 · 评论意向词（线索库评论统计 + AI 意图研判） =================
     每个行业 intentWords.ips[] 是人设分组的词表（ip.key = 人设 id，ip.name = 人设名）；这里只取判为意向词（isIntent===true）的，
     按人设归位：只显示归属该人设自己的那份意向词（先按 id 匹配，其次按同名），不再把采集长尾词/别的 IP 的词混进来。 */
  var IW_RANK = { S: 0, A: 1, B: 2, C: 3 };
  function iwRank(lv) { return IW_RANK[lv] == null ? 9 : IW_RANK[lv]; }
  function iwSort(a, b) {
    return (iwRank(a.level) - iwRank(b.level)) || (b.high - a.high) || (b.hits - a.hits) || a.text.localeCompare(b.text, "zh");
  }
  function unwrapKbDb(resp) {
    if (!resp) return null;
    if (resp.db && typeof resp.db === "object") return resp.db;
    if (resp.data && resp.data.db && typeof resp.data.db === "object") return resp.data.db;
    return null;
  }
  function buildIw(db) {
    var byPid = {}, byName = {}, byInd = {};
    function put(map, k, ind, words, total, intent, updatedAt) {
      if (!k) return;
      var cur = map[k];
      if (!cur) {
        map[k] = { industry: ind, words: words.slice(), total: total, intent: intent, updatedAt: updatedAt };
        return;
      }
      /* 同一人设在多个行业都统计过：同名词合并（取最高等级，命中数相加） */
      var seen = {};
      cur.words.forEach(function (w) { seen[w.text] = w; });
      words.forEach(function (w) {
        var old = seen[w.text];
        if (!old) { cur.words.push(w); seen[w.text] = w; return; }
        old.hits += w.hits; old.high += w.high;
        if (iwRank(w.level) < iwRank(old.level)) { old.level = w.level; old.type = w.type; old.reason = w.reason; }
      });
      cur.words.sort(iwSort);
      cur.total += total; cur.intent += intent;
      if (updatedAt > cur.updatedAt) cur.updatedAt = updatedAt;
    }
    ((db && db.industries) || []).forEach(function (x) {
      var name = String((x && x.name) || "").trim();
      var iw = x && x.intentWords;
      if (!name || !iw || !Array.isArray(iw.ips)) return;
      var updatedAt = String(iw.statsAt || iw.updatedAt || "");
      var agg = {}, aggTotal = 0, aggIntent = 0, srcGroups = [];
      iw.ips.forEach(function (ip) {
        var key = String((ip && (ip.key || ip.id)) || "").trim();
        var all = (ip && ip.words) || [], total = all.length, intent = 0, words = [];
        all.forEach(function (w) {
          var t = String((w && w.text) || "").trim();
          if (!t || w.isIntent !== true) return;
          intent++;
          words.push({ text: t, level: String(w.level || "").toUpperCase() || "C", type: String(w.type || ""), reason: String(w.reason || ""), hits: Number(w.hits) || 0, high: Number(w.high) || 0 });
        });
        if (!words.length) return;
        words.sort(iwSort);
        /* 人设级：未绑定人设 / 单独成组的抖音账号不属于任何 IP 人设，不按人设索引 */
        if (key && key !== "__unbound__" && key.indexOf("acct:") !== 0) {
          put(byPid, key, name, words, total, intent, updatedAt);
          var nm = String(ip.name || "").trim();
          if (nm) put(byName, nm, name, words, total, intent, updatedAt);
        }
        /* 行业级汇总：本行业所有分组（含未绑定 / 抖音账号）的意向词合并去重（取最高等级，命中相加） */
        aggTotal += total; aggIntent += intent;
        var gnm = String((ip && ip.name) || key || "").trim();
        if (gnm && srcGroups.indexOf(gnm) < 0) srcGroups.push(gnm);
        words.forEach(function (w) {
          var old = agg[w.text];
          if (!old) { agg[w.text] = { text: w.text, level: w.level, type: w.type, reason: w.reason, hits: w.hits, high: w.high }; return; }
          old.hits += w.hits; old.high += w.high;
          if (iwRank(w.level) < iwRank(old.level)) { old.level = w.level; old.type = w.type; old.reason = w.reason; }
        });
      });
      var aggWords = Object.keys(agg).map(function (k) { return agg[k]; });
      if (aggWords.length) {
        aggWords.sort(iwSort);
        byInd[name] = { industry: name, words: aggWords, total: aggTotal, intent: aggIntent, updatedAt: updatedAt, groups: srcGroups };
      }
    });
    S.IW_PID = byPid; S.IW_NAME = byName; S.IW_IND = byInd;
  }
  function applyKb(resp) {
    try { buildIw(unwrapKbDb(resp)); } catch (e) { /* 读不到意向词不影响人设编辑 */ }
  }
  /* 评论意向词只在人设关联了行业方案时出现。
     来源只认知识库「评论意向词」（线索库评论统计 + AI 意图研判），绝不拿采集长尾词顶替：
     ① 该人设自己有统计分组（或设为人设绑定到它名下）→ 用它自己的那份；
     ② 没有自己的分组 → 用所关联行业方案汇总的意向词（这样知识库刚统计完，绑了该方案的人设就能同步看到）。 */
  function iwForPersona(p, ind) {
    if (!ind || !p) return null;
    var pid = String(p.id || "").trim(), nm = String(p.name || "").trim();
    var own = (pid && S.IW_PID && S.IW_PID[pid]) || (nm && S.IW_NAME && S.IW_NAME[nm]) || null;
    if (own) return own;
    var iname = String(ind.n || ind.name || "").trim();
    return (iname && S.IW_IND && S.IW_IND[iname]) || null;
  }
  function iwIsOwn(p, iw) {
    if (!iw || !p) return false;
    var pid = String(p.id || "").trim(), nm = String(p.name || "").trim();
    return !!((pid && S.IW_PID && S.IW_PID[pid] === iw) || (nm && S.IW_NAME && S.IW_NAME[nm] === iw));
  }
  function unwrapKb(resp) {
    if (!resp) return { ok: false, db: null, err: "" };
    if (resp.db && typeof resp.db === "object") {
      return { ok: resp.success !== false, db: resp.db, meta: resp.meta || null, err: String(resp.error || resp.msg || "") };
    }
    var d = resp.data;
    if (d && d.db && typeof d.db === "object") {
      return { ok: d.success !== false, db: d.db, meta: d.meta || null, err: String(d.error || d.msg || resp.error || resp.msg || "") };
    }
    return { ok: false, db: null, err: String((resp && (resp.error || resp.msg)) || (d && (d.error || d.msg)) || "") };
  }
  function loadKb() {
    return call("get-knowledge-base").then(function (resp) {
      var r = unwrapKb(resp);
      if (!r.ok || !r.db) throw new Error(r.err || "读取知识库失败");
      return r;
    });
  }
  function saveKb(db) {
    return call("save-knowledge-base", { db: db }).then(function (resp) {
      var r = unwrapKb(resp);
      if (!r.ok || !r.db) throw new Error(r.err || "保存知识库失败");
      return r;
    });
  }
  function reloadPb() {
    return call("get-playbook-library").then(function (resp) {
      var lib = unwrapLib(resp);
      if (!lib) throw new Error("刷新方案库失败，请重试");
      applyLib(lib);
    });
  }
  function normalizeQuota(resp) {
    var q = resp && (resp.data || resp);
    if (q && typeof q === "object" && typeof q.remaining === "number") return q;
    return null;
  }

  /* 首次加载时盖住整页（显示「正在读取人设…」），数据到了再一次性渲染，避免闪现模板里的空人设 */
  function renderBooting(on) {
    if (!root) return;
    root.classList.toggle("booting", !!on);
  }

  function loadData(quiet) {
    if (loading) return Promise.resolve();
    loading = true;
    if (!loaded) renderBooting(true);
    var st = taskStore();
    var hadDrafts = S.personas.some(function (p) { return isDirty(p); });
    return Promise.all([
      call("get-task-config"),
      call("get-playbook-library"),
      call("get-account-pool"),
      call("get-persona-test-quota"),
      call("get-knowledge-base")
    ]).then(function (rs) {
      /* 启动预取时后端可能还没就绪：通道明确失败就当作本次没读到，不把空数据标成已加载，进页面时会再读一次 */
      if (rs[0] && rs[0].success === false) throw new Error((rs[0] && (rs[0].error || rs[0].msg)) || "读取人设配置失败");
      var cfg = unwrapCfg(rs[0]);
      if (!cfg.personas && st && st.config && st.config.personas) cfg = clone(st.config);
      var lib = unwrapLib(rs[1]);
      if (lib) applyLib(lib);
      applyKb(rs[4]);
      var accounts = [];
      var pool = rs[2];
      var poolList = null;
      if (Array.isArray(pool)) poolList = pool;
      else if (pool && Array.isArray(pool.items)) poolList = pool.items;
      else if (pool && Array.isArray(pool.data)) poolList = pool.data;
      else if (pool && Array.isArray(pool.accounts)) poolList = pool.accounts;
      // 账号池接口优先（直读账号表，最新）；接口不可用时才退回 store 缓存
      if (poolList) accounts = poolList;
      else if (st && Array.isArray(st.accounts) && st.accounts.length) accounts = st.accounts;
      S.accounts = accounts.map(function (a) { return { id: a.id, name: a.name || "", nickname: a.nickname || "", platform: a.platform || "", status: a.status || "", remark: a.remark || "" }; });
      S.quota = normalizeQuota(rs[3]) || (st && st.authInfo && st.authInfo.personaTestQuota) || null;
      S.authFree = !!(st && st.authInfo && st.authInfo.isFree);
      S.accountPersonas = clone((cfg && cfg.accountPersonas) || {});
      // 账号池那边刚改、还没落库时 store 比接口新：以 store 为准（store 深度监听自动 save-task-config）
      var liveBinds = (st && st.config && st.config.accountPersonas) || null;
      if (liveBinds && typeof liveBinds === "object" && Object.keys(liveBinds).length) {
        S.accountPersonas = clone(liveBinds);
      }
      S._bindSig = bindSig(S.accountPersonas);
      S.personaTestConfigs = clone((cfg && cfg.personaTestConfigs) || {});
      if (!hadDrafts || !S.personas.length) {
        var prevId = S.curId;
        S.personas = ((cfg && cfg.personas) || []).map(normalizePersona);
        S.curId = S.personas.some(function (p) { return p.id === prevId; }) ? prevId : (S.personas.length ? S.personas[0].id : null);
      } else {
        // 保留草稿，仅刷新账号池绑定关系
        S.personas.forEach(function (p) { if (p._snap) { p._snap.industry = p.industry || ""; } });
      }
      loaded = true;
      renderBooting(false);
      renderAll();
    }).catch(function (e) {
      renderBooting(false);
      if (!loaded) { try { renderAll(); } catch (e2) { /* ignore */ } }
      if (!quiet) toast("读取人设配置失败：" + String((e && e.message) || e || "请稍后重试"));
    }).then(function () { loading = false; });
  }

  /* ---- 账号↔人设绑定实时同步 ----
     账号池 / 养号页改的是同一个 task store 的 config.accountPersonas，改完内存里立刻变。
     这里在页面可见期间持续对齐 store：绑定关系一变就重绘「N 个账号」与「绑在哪些账号上」，
     不用退出重进，也不用等后端落库后再刷新。 */
  function bindSig(map) {
    var m = map || {}, keys = Object.keys(m).sort();
    return keys.map(function (k) { return k + "=" + String(m[k]); }).join("|");
  }
  function syncBindingsFromStore() {
    var st = taskStore();
    var m = st && st.config && st.config.accountPersonas;
    if (!m || typeof m !== "object") return false;
    if (!Object.keys(m).length && Object.keys(S.accountPersonas).length) return false;
    var sig = bindSig(m);
    if (S._bindSig === sig) return false;
    S._bindSig = sig;
    S.accountPersonas = clone(m);
    return true;
  }
  function refreshAccountsIfNeeded() {
    var miss = false;
    for (var id in S.accountPersonas) {
      if (Object.prototype.hasOwnProperty.call(S.accountPersonas, id) &&
          S.accountPersonas[id] && S.accountPersonas[id] !== "none" && !accById(id)) { miss = true; break; }
    }
    if (!miss) return;
    call("get-account-pool").then(function (pool) {
      var poolList = null;
      if (Array.isArray(pool)) poolList = pool;
      else if (pool && Array.isArray(pool.items)) poolList = pool.items;
      else if (pool && Array.isArray(pool.data)) poolList = pool.data;
      else if (pool && Array.isArray(pool.accounts)) poolList = pool.accounts;
      if (!poolList) return;
      S.accounts = poolList.map(function (a) { return { id: a.id, name: a.name || "", nickname: a.nickname || "", platform: a.platform || "", status: a.status || "", remark: a.remark || "" }; });
      renderList(); renderBound(curPersona());
    }).catch(function () { /* 账号池刷新失败不影响已有显示 */ });
  }
  function syncBindingsNow() {
    if (!syncBindingsFromStore()) return;
    refreshAccountsIfNeeded();
    renderList();
    renderBound(curPersona());
  }

  /* ================= 左：人设库 ================= */
  function renderList() {
    var plist = $("plist"); if (!plist) return;
    var q = (S.search || "").trim().toLowerCase();
    var list = S.personas.filter(function (p) {
      if (!q) return true;
      return ((p.name || "") + " " + (p.role || "") + " " + (p.industry || "")).toLowerCase().indexOf(q) >= 0;
    });
    $("libCnt").textContent = S.personas.length;
    if (!S.personas.length) {
      plist.innerHTML = '<div class="empty-tip">' + (loading ? "正在读取人设…" : "还没有 IP 人设<br>点下方「新建人设」，选一个行业方案或直接自定义开始") + "</div>";
    } else if (!list.length) {
      plist.innerHTML = '<div class="empty-tip">没找到匹配「' + esc(q) + "」的人设<br>换个词试试，或点下方新建</div>";
    } else {
      plist.innerHTML = list.map(function (p) {
        var bound = boundAccountIds(p).length;
        var meta = bound ? '<span class="pm"><i></i>' + bound + " 个账号</span>" : '<span class="pm off"><i></i>未绑定</span>';
        var tag = pbOf(p) ? '<span class="pbtag" title="已关联知识库：' + esc(p.industry) + '">方案库</span>' : "";
        var hue = hueOf(p.id || p.name);
        return '<div class="pitem' + (p.id === S.curId ? " on" : "") + '" data-id="' + esc(p.id) + '">' +
          '<span class="pav" style="background:' + hueBg(hue) + '">' + esc(String(p.name || "?").slice(0, 1)) + "</span>" +
          '<div class="pinfo"><div class="pn"><span class="nm">' + esc(p.name || "未命名人设") + "</span>" + tag + '</div><div class="pr">' + esc(p.role || "未填写身份") + "</div></div>" + meta + "</div>";
      }).join("");
    }
    var linked = S.personas.filter(function (p) { return !!pbOf(p); }).length;
    var accMap = {};
    S.personas.forEach(function (p) { boundAccountIds(p).forEach(function (id) { accMap[id] = 1; }); });
    var waitN = S.personas.filter(function (p) { return !boundAccountIds(p).length; }).length;
    $("stTotal").textContent = S.personas.length;
    $("stPb").textContent = linked;
    $("stBound").textContent = Object.keys(accMap).length;
    $("stWait").textContent = waitN;
  }
  function renderBound(p) {
    var b = $("edBound"); if (!b) return;
    var ids = boundAccountIds(p);
    if (ids.length) {
      b.innerHTML = ids.map(function (id) {
        var nm = accDisplay(id);
        return '<span class="bacc"><span class="av" style="background:' + hueBg(hueOf(id)) + '">' + esc(nm.slice(0, 1)) + "</span>" + esc(nm) + "</span>";
      }).join("") + '<a class="blink" href="javascript:void(0)" data-go="pool">去账号池管理 →</a>';
    } else {
      b.innerHTML = '<div class="bnone"><span>还没有账号绑定这个人设，评论获客不会用到它</span><a class="blink" href="javascript:void(0)" data-go="pool">去账号池绑定 →</a></div>';
    }
  }

  /* ================= 中：编辑区 ================= */
  function renderPbStrip(p, ind) {
    var el = $("pbStrip"); if (!el) return;
    if (ind) {
      el.className = "pb-strip";
      el.innerHTML = '<span class="pb-ic">▤</span>' +
        '<div class="pb-txt"><div class="pb-t"><span class="pb-k">行业方案</span><b class="pb-n">' + esc(ind.n) + '</b><span class="chip cyan">' + esc(ind.track) + "</span></div>" +
        '<div class="pb-s">优先级 ' + esc(ind.pri) + " · 已带入 " + ind.kws.length + " 关键词 / " + ind.pain.length + " 痛点 / " + ind.cc + " 话术</div></div>" +
        '<div class="pb-acts"><button class="btn sm" type="button" data-pb-act="change">换个方案</button>' +
        '<button class="btn sm text" type="button" data-pb-act="open">完整方案 ↗</button></div>';
    } else {
      el.className = "pb-strip off";
      el.innerHTML = '<span class="pb-ic">▤</span>' +
        '<div class="pb-txt"><div class="pb-t"><b>还没关联行业方案</b></div>' +
        '<div class="pb-s">选一份行业方案，一键带入目标客户、痛点与高意向关键词</div></div>' +
        '<div class="pb-acts"><button class="btn sm pri" type="button" data-pb-act="change">选择方案</button></div>';
    }
  }
  /* 描述里所有「留言「a / b」也算」的词（只有落在留言组里的词才算“已选中”） */
  function goalTokens(g) {
    var out = {}, re = /留言([「“"])([^」”"]*)([」”"])也算/g, m;
    while ((m = re.exec(g || ""))) {
      String(m[2] || "").split("/").forEach(function (t) { t = t.trim(); if (t) out[t] = 1; });
    }
    return out;
  }
  function renderKbChips(p, ind) {
    var el = $("kbChips"); if (!el) return;
    /* 评论意向词只跟已关联的行业方案走；没关联方案就整块隐藏 */
    if (!ind) { el.innerHTML = ""; el.hidden = true; return; }
    el.hidden = false;
    var iw = iwForPersona(p, ind);
    var g = (p && p.goal) || "";
    var picked = goalTokens(g);
    /* 唯一来源：知识库「评论意向词」（线索库评论统计 + AI 意图研判），只取归属该人设的那份；
       没有就是没有 —— 不拿方案库的采集长尾词/高意向关键词顶替（长尾词只在评论获客的搜索关键词里用） */
    if (iw) {
      var pid = (p && p.id) || "";
      var more = !!(S.iwMore && S.iwMore[pid]);
      var words = iw.words, show = more ? words : words.slice(0, 24);
      var own = iwIsOwn(p, iw);
      var grpTip = (!own && iw.groups && iw.groups.length) ? " · 汇总分组：" + iw.groups.join("、") : "";
      var srcTip = "来自知识库 › 评论意向词 · 行业方案「" + (iw.industry || ind.n) + "」" + grpTip + (iw.updatedAt ? " · 统计于 " + iw.updatedAt.replace("T", " ").slice(0, 16) : "");
      var html = '<div class="kb-lab" title="' + esc(srcTip) + '"><span>评论意向词</span><em>' + (own ? '本 IP 人设 · ' : '行业方案同步 · ') + iw.words.length + ' 个意向词</em>' +
        '<span class="ln"></span><span>点击加入目标描述 · 已加入的再点一次取消</span></div>';
      html += show.map(function (w) {
        var used = !!picked[w.text];
        var tip = (w.level || "") + " " + (w.level === "S" ? "极高意向" : w.level === "A" ? "高意向" : w.level === "B" ? "中意向" : "低意向") +
          (w.type ? " · " + w.type : "") + " · 命中 " + w.hits + " 条（高意向 " + w.high + "）" + (w.reason ? " · " + w.reason : "") +
          (used ? " · 已加入，再点取消" : " · 点击加入");
        return '<button type="button" class="kb-chip ' + esc(String(w.level || "").toLowerCase()) + (used ? " used" : "") + '" data-kw="' + esc(w.text) + '" title="' + esc(tip) + '"><i></i>' + (used ? "✓ " : "") + esc(w.text) + "</button>";
      }).join("");
      if (words.length > 24) {
        html += '<button type="button" class="kb-more" data-iw-more="' + (more ? "0" : "1") + '">' + (more ? "收起" : "展开全部 " + words.length + " 个") + "</button>";
      }
      el.innerHTML = html;
      return;
    }
    /* 该人设还没有评论意向词：明确留空提示，不展示任何长尾词 */
    el.innerHTML = '<div class="kb-lab"><span>评论意向词</span><em>' + esc(ind.n) + ' · 暂无</em><span class="ln"></span><span>只显示线索库评论统计出的意向词</span></div>' +
      '<div class="kb-empty">行业方案「' + esc(ind.n) + '」还没有评论意向词。到 <b>知识库 › 评论意向词</b> 点「统计并 AI 研判」，完成后该行业的评论意向词会自动同步到这里（只显示线索库评论统计出的意向词）。</div>';
  }
  function renderTest(p, ind) {
    var t = testCfgFor(p, false);
    var modeEl = $("testMode"), titleEl = $("testTitle"), nickEl = $("testNick"), cmtEl = $("testComment");
    if (modeEl) modeEl.value = t.mode || "reply";
    if (titleEl) titleEl.value = t.title || "";
    if (nickEl) nickEl.value = t.nickname || "";
    if (cmtEl) cmtEl.value = t.comment || "";
    var sm = $("pbSamples");
    var samples = sampleList(ind);
    if (samples.length) {
      sm.hidden = false;
      sm.innerHTML = '<div class="sl"><span>方案库评论样例</span><em>' + esc(ind.n) + " · " + samples.length + " 类话术</em></div>" + samples.map(function (s) {
        return '<button type="button" data-ci="' + s.i + '" title="' + esc(s.c.x) + '">' + esc(s.c.t) + "</button>";
      }).join("");
    } else { sm.innerHTML = ""; sm.hidden = true; }
    hideResult();
    $("tEmpty").hidden = false;
    $("tEmpty").innerHTML = "<b>点「✦ 生成」试一条</b><span>" + (ind
      ? "用当前人设 + 方案库「" + esc(ind.n) + "」评论样例，走一遍 V5 comment-decision 判断"
      : "用当前人设 + 上方评论样本，走一遍 V5 comment-decision 判断") + "</span>";
  }
  function hideResult() {
    var r = $("tRes"); if (r) { r.hidden = true; r.classList.remove("err"); }
  }
  /* 样例按话术类型各取一条（方案库 40 条/行业，全列会挤满右栏） */
  function sampleList(ind) {
    if (!ind || !ind.cm || !ind.cm.length) return [];
    var seen = {}, out = [];
    ind.cm.forEach(function (c, i) {
      var key = c.t || ("其他" + i);
      if (seen[key]) return;
      seen[key] = 1;
      out.push({ i: i, c: c });
    });
    return out;
  }
  function renderQuota() {
    var pill = $("rtQuota"), n = $("rtQuotaN");
    if (!pill || !n) return;
    if (S.authFree || S.rightTab !== "test") { pill.hidden = true; return; }
    if (S.quota && typeof S.quota.remaining === "number") {
      n.textContent = S.quota.remaining;
      pill.hidden = false;
    } else { pill.hidden = true; }
  }
  function updateDirtyUI() {
    var p = curPersona();
    var d = isDirty(p);
    var st = $("edState"), btn = $("btnSaveIp"), tip = $("edTip");
    st.className = "ed-state" + (d ? " dirty" : "") + (S.saving ? " loading" : "");
    st.lastElementChild.textContent = S.saving ? "保存中…" : (d ? "有未保存修改" : "已保存");
    btn.classList.toggle("dim", !d || S.saving);
    btn.disabled = !d || S.saving;
    tip.textContent = d ? "有修改还没保存，保存后才生效" : "保存后账号池才能选到这个人设";
    $("edSubSaved").textContent = p && p._snap ? (p.updatedAt ? "最近保存 " + fmtSaved(p.updatedAt) : "已保存到本地") : "尚未保存到本地";
  }
  function renderEditor() {
    var p = curPersona();
    var has = !!p;
    $("edName").value = has ? (p.name || "") : "";
    $("edRole").value = has ? (p.role || "") : "";
    $("edGoal").value = has ? (p.goal || "") : "";
    $("edName").disabled = !has;
    $("edRole").disabled = !has;
    $("edGoal").disabled = !has;
    var ind = has ? pbOf(p) : null;
    var hue = has ? hueOf(p.id || p.name) : 205;
    $("edAv").style.background = hueBg(hue);
    $("edAv").textContent = has ? String(p.name || "?").slice(0, 1) : "＋";
    $("edSubRole").textContent = has ? (p.role || "未填写身份") : "还没有人设";
    $("roleCnt").textContent = has ? Array.from(p.role || "").length : 0;
    $("roleFrom").innerHTML = ind ? '<span class="from-pb">方案库带入</span>' : "";
    $("goalTag").className = "ai-tag" + (ind ? " pb" : "");
    $("goalTag").textContent = ind ? "✦ 已按「" + ind.n + "」行业方案带入" : "✦ 像聊天一样写一两句就行";
    $("goalTag").title = $("goalTag").textContent;
    var iwNow = has ? iwForPersona(p, ind) : null;
    $("goalHint").textContent = iwNow
      ? "已带入方案库的目标客户与核心需求；点下方「评论意向词」加入目标描述，已加入的再点一次即可取消，也能直接改写或点右上「AI 扩写」补完整。"
      : (ind
        ? "已带入方案库的目标客户与核心需求；统计出该人设的评论意向词后可在下方点选加入描述，已加入的再点一次取消，也可以直接改写，或点右上「AI 扩写」补完整。"
        : "随便写一点就行（比如「想做抖音的老板」），再点右上「AI 扩写」让模型补完整；有特别想要或明确不要的人，也可以再补一句。");
    if ($("btnAiExpand")) $("btnAiExpand").disabled = !has || !!S.expanding;
    if (has) { renderBound(p); renderPbStrip(p, ind); renderKbChips(p, ind); renderTest(p, ind); renderPbPanel(p, ind); }
    else {
      S.editField = null; S.editDraft = ""; S.kwDraft = null;
      $("edBound").innerHTML = "";
      $("pbStrip").className = "pb-strip off"; $("pbStrip").innerHTML = "";
      $("kbChips").innerHTML = ""; $("kbChips").hidden = true;
      $("pbPanel").innerHTML = '<div class="pb-empty"><div class="pe-ic">▤</div><div class="pe-t">还没有人设</div><div class="pe-s">点右上角「新建 IP 人设」，先从知识库选一个行业，一键带入目标客户、痛点、关键词与话术。</div><button class="btn primary" type="button" data-pb-act="new">＋ 新建 IP 人设</button></div>';
      $("pbSamples").innerHTML = ""; $("pbSamples").hidden = true; hideResult();
      $("tEmpty").hidden = false; $("tEmpty").innerHTML = "<b>还没有可测试的人设</b><span>先新建并保存一个人设，再来这里试跑</span>";
    }
    updateDirtyUI();
    renderQuota();
  }

  /* ================= 右：行业方案面板（简化版：点一下就能改 / 换方案 / 新建方案） ================= */
  var PB_EDIT_FIELDS = {
    target: { multi: false, label: "目标客户", ph: "一行说清：你要找哪类客户？例如：本地开装修公司的老板" },
    need: { multi: true, label: "核心需求", ph: "他们最想要什么？例如：稳定拿到有预算的同城客户" },
    pain: { multi: true, label: "主要痛点", sep: "；", ph: "一行写一条，例如：\n咨询多但有效少\n客服回复慢" },
    hook: { multi: true, label: "评论区回复话术", ph: "在别人评论区回复时怎么说，口吻自然、不硬推" },
    opener: { multi: true, label: "私信第一句", ph: "刚私信对方时，第一句怎么开口" },
    qualify: { multi: true, label: "摸底问题", ph: "问一句话，判断对方是不是真客户" },
    avoid: { multi: true, label: "不能说的话", sep: "、", ph: "一行写一条不能说的表述，例如：\n保证最低价\n100% 有效" }
  };
  var KW_LEVELS = ["L1 高意向", "L2 决策期", "L3 培育期"];

  function fieldDraft(ind, key) {
    if (key === "target") return ind.target || "";
    if (key === "need") return ind.need || "";
    if (key === "pain") return (ind.pain || []).join("\n");
    if (key === "hook") return ind.talk || "";
    if (key === "opener") return ind.open || "";
    if (key === "qualify") return ind.qual || "";
    if (key === "avoid") return (ind.ban || []).join("\n");
    return "";
  }
  function pbBlockHtml(key, opts) {
    var editing = S.editField === key;
    var head = '<div class="sk"><b>' + esc(opts.label) + "</b>" + (opts.sub ? '<span class="n">' + esc(opts.sub) + "</span>" : "") +
      (editing ? "" : '<span class="pb-pen">✎ ' + (opts.has ? "编辑" : "添加") + "</span>") + "</div>";
    if (editing) {
      var f = PB_EDIT_FIELDS[key] || {};
      var val = S.editDraft || "";
      var input = f.multi
        ? '<textarea class="inp pb-edit-inp" id="pbEditInput" rows="' + Math.min(8, Math.max(3, String(val).split("\n").length + 1)) + '" placeholder="' + esc(f.ph || "") + '">' + esc(val) + "</textarea>"
        : '<input class="inp pb-edit-inp" id="pbEditInput" value="' + esc(val) + '" placeholder="' + esc(f.ph || "") + '">';
      return '<div class="pb-sec editing" data-edit-key="' + key + '">' + head + input +
        '<div class="pb-edit-bar"><span class="pb-edit-hint">' + esc(opts.editHint || "改完点保存，知识库里的这份方案会一起更新") + '</span><span class="sp"></span>' +
        '<button type="button" class="btn sm text" data-pb-act="cancel-edit">取消</button>' +
        '<button type="button" class="btn sm primary" data-pb-act="save-edit" style="color:#fff">保存</button></div></div>';
    }
    return '<div class="pb-sec pb-click" data-pb-edit="' + key + '" role="button" tabindex="0" title="点击编辑">' + head +
      '<div class="pb-view">' + (opts.has ? opts.view : '<span class="pb-miss">还没填写，点这里补充</span>') + "</div></div>";
  }
  function kwReadHtml(ind) {
    if (!ind.kws.length) return '<span class="pb-miss">还没添加关键词，点右上角「✎ 编辑」补充</span>';
    return '<div class="pb-kwgrid">' + ind.kws.map(function (k) {
      var lv = (k.lv || "").toLowerCase();
      return '<button type="button" class="pb-kwchip" data-kw="' + esc(k.w) + '" title="' + esc((k.t || "") + " · " + (k.lv || "") + (k.pos ? " · 建议放在：" + k.pos : "") + "（点一下加到左边「目标人群」描述）") + '">' +
        '<span class="w">' + esc(k.w) + '</span><span class="pb-lv ' + lv + '">' + esc(k.lv) + '</span><span class="plus">＋</span></button>';
    }).join("") + "</div>";
  }
  function normKwLevel(lv) {
    var s = String(lv || "");
    if (/^L1/.test(s)) return KW_LEVELS[0];
    if (/^L2/.test(s)) return KW_LEVELS[1];
    if (/^L3/.test(s)) return KW_LEVELS[2];
    return KW_LEVELS[2];
  }
  function kwEditPanelHtml() {
    var rows = (S.kwDraft || []).map(function (k, i) {
      return '<div class="pb-kwedit-row" data-kwi="' + i + '">' +
        '<input class="inp pb-kw-w" value="' + esc(k.w || "") + '" placeholder="关键词，例如：装修公司哪家好" spellcheck="false">' +
        '<select class="inp pb-kw-lv">' + KW_LEVELS.map(function (o) { return '<option value="' + esc(o) + '"' + (o === normKwLevel(k.lv) ? " selected" : "") + ">" + esc(o) + "</option>"; }).join("") + "</select>" +
        '<button type="button" class="pb-kw-del" data-pb-act="kw-del" data-kwi="' + i + '" title="删除这条关键词">✕</button></div>';
    }).join("");
    return '<div class="pb-sec editing pb-kwedit"><div class="sk"><b>高意向关键词</b><span class="n">客户会在搜索框里搜的词</span></div>' +
      '<div class="pb-kwedit-list" id="pbKwList">' + (rows || '<div class="pb-miss">还没有关键词，点下面「＋ 加一条关键词」</div>') + "</div>" +
      '<button type="button" class="btn sm pb-kw-add" data-pb-act="kw-add">＋ 加一条关键词</button>' +
      '<div class="pb-edit-bar"><span class="pb-edit-hint">空白的关键词不会保存；保存后这份方案的关键词一起更新</span><span class="sp"></span>' +
      '<button type="button" class="btn sm text" data-pb-act="cancel-edit">取消</button>' +
      '<button type="button" class="btn sm primary" data-pb-act="save-kw" style="color:#fff">保存</button></div></div>';
  }
  function renderPbPanel(p, ind) {
    var el = $("pbPanel"); if (!el) return;
    if (!ind) {
      S.editField = null; S.editDraft = ""; S.kwDraft = null;
      el.innerHTML = '<div class="pb-empty"><div class="pe-ic">▤</div><div class="pe-t">这个人设还没选行业方案</div>' +
        '<div class="pe-s">选一份现成的行业方案，客户画像、关键词和话术会一键带入；没有合适的，也可以自己新建一份。</div>' +
        '<div class="pb-empty-acts"><button class="btn primary" type="button" data-pb-act="change">选择一个方案</button>' +
        '<button class="btn" type="button" data-pb-act="new-pb">＋ 新建方案</button></div></div>';
      return;
    }
    var missing = !ind.target && !ind.need && !ind.kws.length && !ind.talk && !ind.open && !ind.qual && !ind.ban.length && !ind.pain.length;
    var html = "";
    html += '<div class="pb-hero"><div class="hx">' + esc(ind.n.slice(0, 1)) + "</div>" +
      '<div style="flex:1;min-width:0"><div class="hn">' + esc(ind.n) + '</div><div class="hs"><span class="chip cyan">' + esc(ind.track || "未分类") + '</span><span class="chip ' + (ind.pri === "A" ? "amber" : "violet") + '">优先级 ' + esc(ind.pri || "C") + "</span></div></div></div>" +
      '<div class="pb-tools">' +
        '<button type="button" class="pb-tool" data-pb-act="change" title="从知识库换另一份行业方案"><span>⇄</span>换个方案</button>' +
        '<button type="button" class="pb-tool" data-pb-act="new-pb" title="新建一份自己的行业方案"><span>＋</span>新建方案</button>' +
        '<button type="button" class="pb-tool" data-pb-act="refill" title="按这份方案重新生成左侧的身份和目标人群描述"><span>↻</span>带入左侧</button>' +
      "</div>" +
      '<div class="pb-hint">点下面任意一项就能直接改，保存后知识库里的方案一起更新；想换一家，点「换个方案」。</div>';
    if (missing) {
      html += '<div class="pb-newbie">这份方案还是空的：从「目标客户」开始，逐项点一下填进去。填好的内容会自动用于左侧人设和自动评论。</div>';
    }
    html += '<div class="pb-group"><div class="pb-group-t"><i>1</i>你的客户是谁</div>' +
      pbBlockHtml("target", { label: "目标客户", sub: "要卖给谁", has: !!ind.target, view: esc(ind.target) }) +
      pbBlockHtml("need", { label: "核心需求", sub: "他们最想要什么", has: !!ind.need, view: esc(ind.need) }) +
      pbBlockHtml("pain", { label: "主要痛点", sub: "他们最头疼什么", has: ind.pain.length > 0, view: '<div class="pb-pain">' + ind.pain.map(function (x) { return "<span>" + esc(x) + "</span>"; }).join("") + "</div>" }) +
      "</div>";
    html += '<div class="pb-group"><div class="pb-group-t"><i>2</i>怎么吸引和回复客户</div>';
    if (S.editField === "keywords") {
      html += kwEditPanelHtml();
    } else {
      html += '<div class="pb-sec"><div class="sk"><b>高意向关键词</b><span class="n">客户会搜这些词，点词可加到左边描述</span>' +
        '<span class="pb-pen" data-pb-edit="keywords" role="button" tabindex="0">✎ 编辑</span></div>' + kwReadHtml(ind) + "</div>";
    }
    html += pbBlockHtml("hook", { label: "评论区回复话术", sub: "在别人视频下面怎么回", has: !!ind.talk, view: '<div class="pb-quote">' + esc(ind.talk) + "</div>", editHint: "写一段口吻自然的评论回复示例，不要硬推、不要留联系方式" }) +
      pbBlockHtml("opener", { label: "私信第一句", sub: "刚开口怎么说", has: !!ind.open, view: '<div class="pb-quote amber">' + esc(ind.open) + "</div>", editHint: "对方刚私信或刚关注时，第一句怎么开口" }) +
      pbBlockHtml("qualify", { label: "摸底问题", sub: "一句话判断是不是真客户", has: !!ind.qual, view: '<div class="pb-quote amber">' + esc(ind.qual) + "</div>", editHint: "问一句话，判断对方是不是对口客户" }) +
      "</div>";
    html += '<div class="pb-group"><div class="pb-group-t"><i>3</i>说话别踩雷</div>' +
      pbBlockHtml("avoid", { label: "不能说的话", sub: "合规红线，一句都别说", has: ind.ban.length > 0, view: '<div class="pb-ban">' + ind.ban.map(function (x) { return "<span>" + esc(x) + "</span>"; }).join("") + "</div>", editHint: "一行写一条不能说的表述，保存后按顿号分隔展示" }) +
      "</div>";
    html += '<div class="pb-note"><span class="ni">▤</span><span>还需要 30 秒介绍、演示流程、套餐与交付清单？</span><button type="button" data-pb-act="open">打开完整方案 ↗</button></div>';
    el.innerHTML = html;
  }

  /* ---------- 右栏：行内编辑 ---------- */
  function beginEdit(key) {
    var p = curPersona(), ind = p && pbOf(p); if (!p || !ind) return;
    if (S.pbSaving) return;
    if (key === "keywords") {
      S.editField = "keywords";
      S.kwDraft = (ind.kws || []).map(function (k) {
        return { w: k.w || "", t: k.t || "", lv: normKwLevel(k.lv), pos: k.pos || "" };
      });
    } else {
      if (!PB_EDIT_FIELDS[key]) return;
      S.editField = key;
      S.editDraft = fieldDraft(ind, key);
    }
    renderPbPanel(p, ind);
    setTimeout(function () {
      var el = $("pbEditInput");
      if (el && el.focus) { try { el.focus(); if (el.setSelectionRange) el.setSelectionRange(el.value.length, el.value.length); } catch (e) { /* ignore */ } }
    }, 20);
  }
  function cancelEdit() {
    var p = curPersona(), ind = p && pbOf(p); if (!p) return;
    S.editField = null; S.editDraft = ""; S.kwDraft = null;
    renderPbPanel(p, ind);
  }
  function saveFieldEdit() {
    var p = curPersona(), ind = p && pbOf(p); if (!p || !ind || !S.editField || S.pbSaving) return;
    var key = S.editField, f = PB_EDIT_FIELDS[key]; if (!f) return;
    var el = $("pbEditInput");
    var raw = el ? String(el.value || "").trim() : "";
    if ((key === "target" || key === "need") && !raw) {
      toast(key === "target" ? "目标客户别留空：写清你要找哪类客户" : "核心需求别留空：写清他们最想要什么");
      return;
    }
    if (raw.length > 8000) { toast("内容太长了，请精简到 8000 字以内"); return; }
    var val = raw;
    if (f.sep === "；") val = splitList(raw, /[\n；;]+/).join("；");
    else if (f.sep === "、") val = splitList(raw, /[\n、,，;；]+/).join("、");
    var name = p.industry;
    S.pbSaving = true; updateEditBtns(true);
    loadKb().then(function (r) {
      var hit = null;
      (r.db.industries || []).forEach(function (x) { if (x && x.name === name) hit = x; });
      if (!hit) throw new Error("知识库里找不到「" + name + "」，可能已被删除，请重新选择方案");
      hit[key] = val;
      return saveKb(r.db);
    }).then(function () { return reloadPb(); }).then(function () {
      S.pbSaving = false; S.editField = null; S.editDraft = "";
      renderEditor();
      toast("已保存，方案库同步更新");
    }).catch(function (e) {
      S.pbSaving = false; updateEditBtns(false);
      toast("保存失败：" + String((e && e.message) || e || "请重试"));
    });
  }
  function updateEditBtns(busy) {
    if (!root) return;
    $$("[data-pb-act='save-edit'],[data-pb-act='save-kw']", root).forEach(function (b) {
      b.disabled = !!busy; b.textContent = busy ? "保存中…" : "保存";
    });
  }
  function collectKwDraft() {
    var list = $("pbKwList");
    if (!list) return S.kwDraft || [];
    return $$(".pb-kwedit-row", list).map(function (row) {
      var w = row.querySelector(".pb-kw-w"), lv = row.querySelector(".pb-kw-lv");
      var idx = +row.getAttribute("data-kwi");
      var old = (S.kwDraft || [])[idx] || {};
      return { w: w ? String(w.value || "").trim() : "", t: old.t || "", lv: lv ? lv.value : normKwLevel(old.lv), pos: old.pos || "" };
    });
  }
  function kwAddRow() {
    if (S.pbSaving) return;
    var p = curPersona(), ind = p && pbOf(p); if (!p) return;
    S.kwDraft = collectKwDraft();
    S.kwDraft.push({ w: "", t: "", lv: KW_LEVELS[2], pos: "" });
    renderPbPanel(p, ind);
    var ws = $$(".pb-kwedit-row .pb-kw-w", $("pbKwList"));
    var last = ws[ws.length - 1]; if (last) { try { last.focus(); } catch (e) { /* ignore */ } }
  }
  function kwDelRow(i) {
    if (S.pbSaving) return;
    var p = curPersona(), ind = p && pbOf(p); if (!p) return;
    S.kwDraft = collectKwDraft();
    if (i >= 0 && i < S.kwDraft.length) S.kwDraft.splice(i, 1);
    renderPbPanel(p, ind);
  }
  function saveKwEdit() {
    var p = curPersona(), ind = p && pbOf(p); if (!p || !ind || S.editField !== "keywords" || S.pbSaving) return;
    var rows = collectKwDraft().filter(function (k) { return !!k.w; });
    var name = p.industry;
    S.pbSaving = true; updateEditBtns(true);
    loadKb().then(function (r) {
      var hit = null;
      (r.db.industries || []).forEach(function (x) { if (x && x.name === name) hit = x; });
      if (!hit) throw new Error("知识库里找不到「" + name + "」，可能已被删除，请重新选择方案");
      hit.keywords = rows.map(function (k) {
        return { text: k.w, type: k.t || "场景需求词", level: k.lv || KW_LEVELS[2], place: k.pos || "" };
      });
      return saveKb(r.db);
    }).then(function () { return reloadPb(); }).then(function () {
      S.pbSaving = false; S.editField = null; S.kwDraft = null;
      renderEditor();
      toast("关键词已保存，方案库同步更新");
    }).catch(function (e) {
      S.pbSaving = false; updateEditBtns(false);
      toast("保存失败：" + String((e && e.message) || e || "请重试"));
    });
  }

  /* ---------- 右栏：新建方案库 ---------- */
  function openNewPb() {
    var m = $("npMask"); if (!m) return;
    ["npName", "npSeg", "npTarget", "npNeed", "npPain"].forEach(function (id) { var el = $(id); if (el) el.value = ""; });
    var pri = $("npPri"); if (pri) pri.value = "C";
    m.hidden = false;
    setTimeout(function () { try { $("npName").focus(); } catch (e) { /* ignore */ } }, 30);
  }
  function closeNewPb() { var m = $("npMask"); if (m) m.hidden = true; }
  function saveNewPb() {
    if (S.npSaving) return;
    var name = String(($("npName").value || "")).trim();
    if (!name) { toast("请先填写方案名称，例如：宠物医院"); try { $("npName").focus(); } catch (e) { /* ignore */ } return; }
    if (name.length > 40) { toast("方案名称太长，40 字以内即可"); return; }
    if (S.PB_MAP[name]) { toast("已经有一份叫「" + name + "」的方案，换个名字，或直接选它"); return; }
    var seg = String(($("npSeg").value || "")).trim() || "自定义方案";
    var pri = $("npPri").value || "C";
    var target = String(($("npTarget").value || "")).trim();
    var need = String(($("npNeed").value || "")).trim();
    var pain = splitList(($("npPain").value || ""), /[\n；;]+/).join("；");
    if (target.length > 300 || need.length > 400 || pain.length > 60 * 60) { toast("内容偏长，先精简一点再保存"); return; }
    S.npSaving = true;
    var btn = $("npSave"); if (btn) { btn.disabled = true; btn.textContent = "创建中…"; }
    var fromPm = $("pbMask") && !$("pbMask").hidden;
    var pmMode = S.modalMode;
    loadKb().then(function (r) {
      var db = r.db;
      if ((db.industries || []).some(function (x) { return x && x.name === name; })) {
        throw new Error("知识库里已经有「" + name + "」了，换个名字，或直接选它");
      }
      var maxSeq = 0;
      (db.industries || []).forEach(function (x) { if (x && typeof x.seq === "number" && x.seq > maxSeq) maxSeq = x.seq; });
      db.industries = (db.industries || []).concat([{
        name: name, seq: maxSeq + 1, segment: seg, priority: pri,
        target: target, need: need, pain: pain, kwHeadline: "",
        hook: "", opener: "", qualify: "", avoid: "", note: "",
        keywords: [], comments: [], delivery: null, extra: []
      }]);
      return saveKb(db);
    }).then(function () { return reloadPb(); }).then(function () {
      var ind = S.PB_MAP[name];
      var p = curPersona();
      S.npSaving = false; S.editField = null; S.kwDraft = null;
      closeNewPb();
      if (p && ind) {
        p.industry = name;
        if (target && need) {
          p.role = name + "行业获客顾问";
          p.goal = goalFromPb(ind);
          p._test = null; testCfgFor(p, true);
        }
        renderAll();
        toast("已新建方案「" + name + "」并关联到当前人设；记得点「保存配置」");
      } else if (!p && ind && fromPm && pmMode === "new") {
        closeModal();
        newBlankPersona({ name: name, role: name + "行业获客顾问", goal: goalFromPb(ind), industry: name, test: testFromPb(ind) });
        renderAll();
        toast("已新建方案「" + name + "」并创建人设，核对左侧后点「保存配置」");
      } else {
        renderAll();
        toast("已新建方案「" + name + "」，可在方案库中选用");
      }
    }).catch(function (e) {
      S.npSaving = false;
      toast("新建失败：" + String((e && e.message) || e || "请重试"));
    }).then(function () { var b = $("npSave"); if (b) { b.disabled = false; b.textContent = "创建并使用"; } });
  }

  function renderAll() { renderList(); renderEditor(); }

  /* ================= 交互：关键词 / 重新带入 ================= */
  function addKeyword(kw) {
    kw = String(kw || "").trim(); if (!kw) return;
    var p = curPersona(); if (!p) return;
    var ind = pbOf(p);
    if (!ind) return;
    var g = $("edGoal").value || "";
    if (goalTokens(g)[kw]) { toast("「" + kw + "」已经在目标描述里了，再点一次可取消"); return; }
    /* 已有「留言「a / b」也算」时并进同一组（兼容「」与英文/中文引号写法），没有才新起一句 */
    var m = /留言([「“"])([^」”"]*)([」”"])也算/.exec(g);
    if (m) {
      var open = m[1], close = m[3], inner = String(m[2] || "").split("/").map(function (t) { return t.trim(); }).filter(Boolean).join(" / ");
      g = g.slice(0, m.index) + "留言" + open + (inner ? inner + " / " + kw : kw) + close + "也算" + g.slice(m.index + m[0].length);
    } else {
      g = g.replace(/\s+$/, "");
      g = g + (g && !/[。；;！!]$/.test(g) ? "；" : "") + "留言「" + kw + "」也算。";
    }
    $("edGoal").value = g;
    p.goal = g;
    updateDirtyUI(); renderKbChips(p, pbOf(p)); renderList();
    toast("已把「" + kw + "」加入目标人群描述");
  }
  /* 再次点击已加入的词：从「留言「…」也算」里摘掉；同组还有其他词就只摘这一个，摘空了就整句删掉 */
  function removeKeyword(kw) {
    kw = String(kw || "").trim(); if (!kw) return false;
    var p = curPersona(); if (!p) return false;
    var g = $("edGoal").value || "";
    var re = /留言([「“"])([^」”"]*)([」”"])也算/g, m, found = [];
    while ((m = re.exec(g))) {
      found.push({ idx: m.index, end: re.lastIndex, open: m[1], close: m[3], toks: String(m[2] || "").split("/").map(function (t) { return t.trim(); }).filter(Boolean) });
    }
    if (!found.length) return false;
    var any = false, out = "", last = 0, tailCut = false;
    for (var i = 0; i < found.length; i++) {
      var f = found[i];
      var at = f.toks.indexOf(kw);
      if (at < 0) continue;
      any = true;
      out += g.slice(last, f.idx);
      var rest = f.toks.slice(0, at).concat(f.toks.slice(at + 1));
      if (rest.length) {
        out += "留言" + f.open + rest.join(" / ") + f.close + "也算";
        last = f.end;
      } else {
        /* 整句删除：顺手吃掉后面的句号，并清掉前面多出来的「；」「，」 */
        var after = f.end;
        var head = out.replace(/[；;，,、\s]+$/, "");
        var prevEnded = /[。；;！!？?]$/.test(head);
        if ((g.charAt(after) === "。" || g.charAt(after) === ".") && (prevEnded || !head)) after++;
        out = head;
        last = after;
        if (!g.slice(after).trim()) tailCut = true;
      }
    }
    if (!any) return false;
    out = (out + g.slice(last)).replace(/[ \t]{2,}/g, " ").replace(/^\s+|\s+$/g, "");
    if (tailCut && out && !/[。；;！!？?]$/.test(out)) out += "。";
    $("edGoal").value = out;
    p.goal = out;
    updateDirtyUI(); renderKbChips(p, pbOf(p)); renderList();
    return true;
  }
  function toggleKeyword(kw) {
    kw = String(kw || "").trim(); if (!kw) return;
    var p = curPersona(); if (!p || !pbOf(p)) return;
    if (goalTokens($("edGoal").value || "")[kw]) {
      if (removeKeyword(kw)) toast("已从目标描述里取消「" + kw + "」");
      return;
    }
    addKeyword(kw);
  }
  function refillFromPb() {
    var p = curPersona(); var ind = p && pbOf(p); if (!ind) return;
    p.role = ind.n + "行业获客顾问";
    p.goal = goalFromPb(ind);
    p._test = null; testCfgFor(p, true);
    $("edRole").value = p.role; $("edGoal").value = p.goal;
    $("roleCnt").textContent = Array.from(p.role).length;
    updateDirtyUI(); renderKbChips(p, ind); renderTest(p, ind); renderList(); renderBound(p);
    toast("已按方案库重新带入「" + ind.n + "」的身份与目标人群");
  }
  function openPlaybook() {
    if (window.__INDUSTRY_PLAYBOOK_ENTRY__ && typeof window.__INDUSTRY_PLAYBOOK_ENTRY__.open === "function") {
      try { window.__INDUSTRY_PLAYBOOK_ENTRY__.open(); return; } catch (e) { /* ignore */ }
    }
    toast("未找到知识库入口");
  }
  function gotoNav(label) {
    var items = $$(".nav-item", document);
    for (var i = 0; i < items.length; i++) {
      if (items[i].textContent.trim().indexOf(label) === 0) { items[i].click(); return true; }
    }
    return false;
  }
  function onPbAct(e) {
    var act = e.target.closest("[data-pb-act]");
    if (act) {
      var a = act.getAttribute("data-pb-act");
      if (a === "change") openModal("bind");
      else if (a === "refill") refillFromPb();
      else if (a === "open") openPlaybook();
      else if (a === "new") openModal("new");
      else if (a === "new-pb") openNewPb();
      else if (a === "save-edit") saveFieldEdit();
      else if (a === "cancel-edit") cancelEdit();
      else if (a === "save-kw") saveKwEdit();
      else if (a === "kw-add") kwAddRow();
      else if (a === "kw-del") kwDelRow(+act.getAttribute("data-kwi"));
      return true;
    }
    var ed = e.target.closest("[data-pb-edit]");
    if (ed) { beginEdit(ed.getAttribute("data-pb-edit")); return true; }
    var kwEl = e.target.closest("[data-kw]");
    if (kwEl && (kwEl.classList.contains("pb-kwchip") || kwEl.classList.contains("pb-kwrow"))) { addKeyword(kwEl.getAttribute("data-kw")); return true; }
    return false;
  }

  /* ================= 页签 ================= */
  function setRightTab(t) {
    S.rightTab = t === "test" ? "test" : "pb";
    $$(".rt-tab", $("rtTabs")).forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-rt") === S.rightTab); });
    $("rtPb").hidden = S.rightTab !== "pb";
    $("rtTest").hidden = S.rightTab !== "test";
    renderQuota();
  }

  /* ================= 提示词测试 ================= */
  function markSampleBtn() {
    var t = curPersona(); if (!t) return;
    var cfg = testCfgFor(t, false);
    $$("#pbSamples button").forEach(function (b) {
      var ind = pbOf(t); var i = +b.getAttribute("data-ci");
      var c = ind && ind.cm[i];
      b.classList.toggle("on", !!c && c.x === cfg.comment);
    });
  }
  function syncTestDraft() {
    var p = curPersona(); if (!p) return;
    var t = testCfgFor(p, false);
    t.mode = $("testMode").value || "reply";
    t.title = $("testTitle").value;
    t.nickname = $("testNick").value;
    t.comment = $("testComment").value;
  }
  function runTest() {
    var p = curPersona(); if (!p) { toast("请先新建人设"); return; }
    if (S.testLoading) return;
    syncTestDraft();
    var t = p._test;
    if (!(p.role || "").trim() || !(p.goal || "").trim()) { toast("请先填写身份与目标人群"); return; }
    if (S.authFree) { toast("当前未激活专业版，暂无提示词测试次数"); return; }
    if (t.mode !== "post" && !(t.comment || "").trim()) { toast("请先填写用户评论（或点下方方案库样例）"); return; }
    var ind = pbOf(p);
    S.testLoading = true;
    var btn = $("btnGen");
    btn.disabled = true; btn.textContent = "生成中…";
    var payload = {
      mode: t.mode, comment: t.comment, videoTitle: t.title, nickname: t.nickname,
      config: {
        personaId: p.id || "persona_editor_draft", aiRole: p.role, aiGoal: p.goal, aiStyle: "", aiPrompt: promptFrom(p.role, p.goal, ind),
        firstPostGoal: "", firstPostStyle: "", firstPostPrompt: promptFrom(p.role, p.goal, ind),
        videoGoal: "", videoStyle: "", videoPrompt: promptFrom(p.role, p.goal, ind)
      }
    };
    call("dev-test-persona-ai", payload).then(function (r) {
      if (r && r.personaTestQuota) {
        S.quota = r.personaTestQuota;
        var st = taskStore(); if (st && st.authInfo) st.authInfo.personaTestQuota = r.personaTestQuota;
        renderQuota();
      }
      if (!r || r.success !== true) {
        var msg = (r && (r.msg || r.error)) || "生成失败，请稍后重试";
        showResultError(msg); toast(msg);
        return;
      }
      var d = (r.data && r.data[0]) || {};
      var reply = d.replyContent || "";
      var thought = d.aiThought || "";
      if (!reply) { showResultError("模型没有返回可用的回复内容，请重试"); return; }
      var res = $("tRes");
      res.classList.remove("err");
      res.hidden = false;
      $("tEmpty").hidden = true;
      $("tMs").textContent = (r.elapsedMs != null ? r.elapsedMs + "ms" : "—");
      var q = r.personaTestQuota || S.quota;
      $("tQuota").textContent = q && typeof q.remaining === "number" && typeof q.limit === "number"
        ? "剩余 " + q.remaining + "/" + q.limit : "";
      $("tLike").textContent = d.shouldLike === true ? "是" : (d.shouldLike === false ? "否" : "—");
      $("tReplyFlag").textContent = d.shouldReply === true ? "是" : (d.shouldReply === false ? "否" : "—");
      $("genReply").textContent = reply;
      $("genThought").textContent = thought || "—";
      $("tEmpty").hidden = true;
    }).catch(function (e) {
      var msg = String((e && e.message) || e || "调用失败");
      showResultError(msg); toast("测试调用失败：" + msg);
    }).then(function () {
      S.testLoading = false;
      var b = $("btnGen"); if (b) { b.disabled = false; b.textContent = "✦ 生成"; }
    });
  }
  function showResultError(msg) {
    var res = $("tRes");
    res.classList.add("err");
    res.hidden = false;
    $("tEmpty").hidden = true;
    $("tMs").textContent = "—";
    var q = S.quota;
    $("tQuota").textContent = q && typeof q.remaining === "number" && typeof q.limit === "number" ? "剩余 " + q.remaining + "/" + q.limit : "";
    $("tLike").textContent = "—";
    $("tReplyFlag").textContent = "—";
    $("genReply").textContent = msg;
    $("genThought").textContent = "本次未得到模型的有效返回，未扣减次数";
  }
  function saveSample() {
    var p = curPersona(); if (!p) return;
    syncTestDraft();
    var map = clone(S.personaTestConfigs || {});
    map[p.id] = { mode: p._test.mode, videoTitle: p._test.title, nickname: p._test.nickname, comment: p._test.comment };
    S.personaTestConfigs = map;
    var payload = {}; payload.personaTestConfigs = map;
    call("save-task-config", payload).then(function (r) {
      var st = taskStore(); if (st && st.config) st.config.personaTestConfigs = clone(map);
      if (r && r.success === false) { toast("样例保存失败：" + ((r && (r.msg || r.error)) || "请重试")); return; }
      toast("测试样例已保存");
    });
  }
  function resetTest() {
    var p = curPersona(); if (!p) return;
    p._test = null;
    var map = clone(S.personaTestConfigs || {});
    if (map[p.id]) { delete map[p.id]; S.personaTestConfigs = map; call("save-task-config", { personaTestConfigs: map }); }
    testCfgFor(p, true);
    renderTest(p, pbOf(p));
    toast("已恢复默认测试样例");
  }

  /* ================= AI 扩写：你要找什么人？ ================= */
  function setExpandUi(busy) {
    var btn = $("btnAiExpand"), txt = $("aiExpandTxt");
    if (btn) { btn.disabled = !!busy; btn.classList.toggle("busy", !!busy); }
    if (txt) txt.textContent = busy ? "扩写中…" : "AI 扩写";
  }
  function aiExpandGoal() {
    var p = curPersona(); if (!p || S.expanding) return;
    var box = $("edGoal"); if (!box) return;
    var draft = String(box.value || "").trim();
    var role = String(($("edRole") && $("edRole").value) || p.role || "").trim();
    if (draft.length < 2) {
      toast("先随便写几个字（比如「想做抖音的老板」），再点 AI 扩写");
      try { box.focus(); } catch (e) { /* ignore */ }
      return;
    }
    S.expanding = true; setExpandUi(true);
    call("expand-persona-goal", { goal: draft, role: role, name: p.name || "" }).then(function (res) {
      var d = (res && res.data && typeof res.data === "object") ? res.data : (res || {});
      var text = String((d && d.text) || "").trim();
      if (!d || d.success === false || !text) {
        toast((d && d.success === false && d.error) ? String(d.error) : "AI 扩写没有返回内容，请稍后重试");
        return;
      }
      box.value = text;
      p.goal = text;
      renderKbChips(p, pbOf(p));
      updateDirtyUI();
      toast("已按当前身份扩写，可直接改；满意后点「保存配置」");
    }).catch(function (e) {
      toast("AI 扩写失败：" + String((e && e.message) || e || "请重试"));
    }).then(function () { S.expanding = false; setExpandUi(false); });
  }

  /* ================= 行业选择弹层 ================= */
  function openModal(mode) {
    S.modalMode = mode === "new" ? "new" : "bind";
    var kwsN = S.PB.reduce(function (a, x) { return a + x.kws.length; }, 0);
    var cmN = S.PB.reduce(function (a, x) { return a + x.cc; }, 0);
    $("pmTitle").textContent = S.modalMode === "new" ? "新建 IP 人设 — 选一个行业方案，或直接自定义" : "换个行业方案（点一张卡片切换）";
    $("pmSub").textContent = S.PB.length + " 个行业 · " + kwsN + " 个高意向关键词 · " + cmN.toLocaleString() + " 条评论话术 · " + S.PB.length + " 份交付方案";
    $("pmSearch").value = "";
    var curP = curPersona();
    $("pmBlank").textContent = S.modalMode === "new" ? "不选行业，创建空白人设" : (curP && curP.industry ? "解除行业关联（保留当前文字）" : "不选行业，返回");
    $("pmBlank").hidden = S.modalMode === "new";
    if ($("pmTip")) $("pmTip").textContent = S.modalMode === "new"
      ? "第一个「自定义人设」不套方案库，从空白开始写；选行业则一键带入：目标客户 · 核心需求 · 主要痛点 · 高意向关键词 · 开场/摸底话术 · 禁用表述，带入后可继续微调"
      : "选中即带入：目标客户 · 核心需求 · 主要痛点 · 高意向关键词 · 开场/摸底话术 · 禁用表述，带入后可继续微调";
    renderPmList("");
    $("pbMask").hidden = false;
    setTimeout(function () { try { $("pmSearch").focus(); } catch (e) { /* ignore */ } }, 30);
  }
  function closeModal() { $("pbMask").hidden = true; }
  var CUSTOM_RE = /自定义|自己写|自建|自拟|空白|自由|不选行业|不用行业|不限行业|other|custom|blank|free/;
  function customCardHtml(active) {
    return '<button type="button" class="pm-card pm-custom' + (active ? " on" : "") + '" data-custom="1">' +
      '<div class="cn"><span class="plus">＋</span><span>自定义人设</span>' + (active ? '<span class="cur">当前</span>' : "") + "</div>" +
      '<div class="cm"><span class="chip amber">自定义</span><span class="chip">不选行业</span></div>' +
      '<div class="ct">没有合适的行业？不套用方案库，自己写身份、目标客户、痛点与话术</div>' +
      '<div class="cf"><span>从空白开始</span><span>·</span><span>保存后随时可再关联行业</span></div>' +
      "</button>";
  }
  function renderPmList(q) {
    q = (q || "").trim().toLowerCase();
    var list = S.PB.filter(function (x) {
      if (!q) return true;
      return (x.n + " " + x.track + " " + x.target + " " + x.need).toLowerCase().indexOf(q) >= 0;
    });
    var curP = S.modalMode === "bind" ? curPersona() : null;
    var curInd = curP ? curP.industry : null;
    var wantCustom = !q || CUSTOM_RE.test(q);
    var customOn = S.modalMode === "bind" && !!curP && !curP.industry;
    var html = wantCustom ? customCardHtml(customOn) : "";
    if (list.length) {
      html += list.map(function (x) {
        return '<button type="button" class="pm-card' + (x.n === curInd ? " on" : "") + '" data-ind="' + esc(x.n) + '">' +
          '<div class="cn"><span>' + esc(x.n) + "</span>" + (x.n === curInd ? '<span class="cur">当前</span>' : "") + "</div>" +
          '<div class="cm"><span class="chip cyan">' + esc(x.track) + '</span><span class="chip ' + (x.pri === "A" ? "amber" : "violet") + '">优先级 ' + esc(x.pri) + "</span></div>" +
          '<div class="ct">目标客户：' + esc(x.target) + "</div>" +
          '<div class="cf"><span>关键词 <b>' + x.kws.length + "</b></span><span>·</span><span>评论话术 <b>" + x.cc + "</b> 条</span><span>·</span><span>痛点 <b>" + x.pain.length + "</b> 条</span></div>" +
          "</button>";
      }).join("");
    } else if (!wantCustom) {
      html = '<div class="pm-empty">' + (S.PB.length ? "没找到匹配「" + esc(q) + "」的行业，换个词试试（如：家装 / 口腔 / 招商 / 本地生活）" : "方案库数据还在读取，请稍后再试") + "</div>";
    }
    $("pmList").innerHTML = html;
  }
  function canCreate() {
    var st = taskStore();
    if (st && st.authInfo && st.authInfo.isFree) { toast("当前未激活专业版，不支持创建自定义 IP 人设，请激活专业版解锁"); return false; }
    return true;
  }
  function newBlankPersona(seed) {
    var id = "persona_custom_" + Date.now();
    var p = {
      id: id, category: "custom", name: seed.name || "未命名人设", subtitle: "", role: seed.role || "", goal: seed.goal || "",
      style: "", prompt: "", firstPostGoal: "", firstPostStyle: "", firstPostPrompt: "", videoGoal: "", videoStyle: "", videoPrompt: "",
      industry: seed.industry || "", _orig: null, _snap: null, _test: seed.test || null, updatedAt: 0
    };
    S.personas.push(p);
    S.curId = id;
    return p;
  }
  function createBlank() {
    if (!canCreate()) return;
    newBlankPersona({});
    closeModal(); renderAll();
    toast("已创建自定义人设（未关联行业），请填写身份与目标人群后保存");
    setTimeout(function () { try { var el = $("edName"); el.focus(); el.select(); } catch (e) { /* ignore */ } }, 40);
  }
  function pickCustom() {
    if (S.modalMode === "new") { createBlank(); return; }
    modalBlank();
  }
  function pickIndustry(name) {
    var ind = S.PB_MAP[name]; if (!ind) return;
    S.editField = null; S.editDraft = ""; S.kwDraft = null;
    if (S.modalMode === "new") {
      if (!canCreate()) return;
      newBlankPersona({ name: ind.n, role: ind.n + "行业获客顾问", goal: goalFromPb(ind), industry: ind.n, test: testFromPb(ind) });
      closeModal(); renderAll();
      toast("已按「" + ind.n + "」行业方案创建人设，右侧核对方案后点「保存配置」");
      return;
    }
    var p = curPersona(); if (!p) return;
    p.industry = ind.n;
    p.role = ind.n + "行业获客顾问";
    p.goal = goalFromPb(ind);
    p._test = null; testCfgFor(p, true);
    closeModal(); renderAll();
    toast("已从方案库带入「" + ind.n + "」：目标客户 · 痛点 · 关键词 · 话术 · 禁用表述");
  }
  function modalBlank() {
    if (S.modalMode === "new") { createBlank(); return; }
    var p = curPersona();
    if (p && p.industry) {
      p.industry = "";
      S.editField = null; S.editDraft = ""; S.kwDraft = null;
      closeModal(); renderAll();
      toast("已解除行业关联，当前文字保留");
    } else closeModal();
  }

  /* ================= 选择 / 输入 / 保存 / 撤销 ================= */
  function selectPersona(id) {
    if (id === S.curId) return;
    var p = curPersona();
    if (p) syncTestDraft();
    S.curId = id;
    S.editField = null; S.editDraft = ""; S.kwDraft = null;
    renderAll();
  }
  function undo() {
    var p = curPersona(); if (!p) return;
    if (!p._snap) {
      // 尚未保存过的新人设：直接移除
      S.personas = S.personas.filter(function (x) { return x.id !== p.id; });
      S.curId = S.personas.length ? S.personas[0].id : null;
      renderAll(); toast("已撤销未保存的新建人设");
      return;
    }
    p.name = p._snap.name; p.role = p._snap.role; p.goal = p._snap.goal;
    p.industry = p._snap.industry || "";
    p._test = null; testCfgFor(p, true);
    renderAll(); toast("已撤销未保存的更改");
  }
  function cleanRecord(rec) {
    var out = { id: rec.id };
    for (var k in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, k) || k === "id") continue;
      if (k.charAt(0) === "_" || k === "industry" || k === "playbookIndustry") continue;
      var v = rec[k];
      if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
    }
    return out;
  }
  function buildRecForSave(p) {
    var ind = pbOf(p);
    var base = cleanRecord(p._orig || {});
    base.id = p.id;
    base.category = base.category || "custom";
    if (base.subtitle == null) base.subtitle = "";
    base.name = (p.name || "").trim();
    base.role = (p.role || "").trim();
    base.goal = (p.goal || "").trim();
    base.style = "";
    base.prompt = promptFrom(base.role, base.goal, ind);
    base.playbookIndustry = ind ? ind.n : "";
    base.updatedAt = Date.now();
    return base;
  }
  function saveCurrent() {
    var p = curPersona(); if (!p || S.saving || !isDirty(p)) return;
    var name = ($("edName").value || "").trim();
    var role = ($("edRole").value || "").trim();
    var goal = ($("edGoal").value || "").trim();
    if (!name) { toast("请先填写人设别名"); try { $("edName").focus(); } catch (e) {} return; }
    if (!role || !goal) { toast("请先填写身份与目标人群，再保存"); try { (role ? $("edGoal") : $("edRole")).focus(); } catch (e) {} return; }
    p.name = name; p.role = role; p.goal = goal;
    var rec = buildRecForSave(p);
    var arr = [];
    S.personas.forEach(function (x) {
      if (x.id === p.id) arr.push(rec);
      else if (x._orig) arr.push(cleanRecord(x._orig));
    });
    S.saving = true; updateDirtyUI();
    call("save-ai-agents", arr).then(function (res) {
      var ok = res === true || (res && (res.success === true || res.data === true));
      if (!ok) {
        toast("IP人设未能写入本地数据库，当前编辑内容已保留，请重试");
        return;
      }
      p._orig = clone(rec);
      p._snap = snapOf(p);
      p.updatedAt = base_updatedAt(rec);
      // 同步全局 store，供养号 / 评论获客等页面即时读到新人设
      var st = taskStore();
      if (st && st.config) {
        try {
          st.config.personas = arr.map(function (r) { return clone(r); });
          if (!st.config.accountPersonas) st.config.accountPersonas = {};
        } catch (e) { /* ignore */ }
      }
      renderList(); renderBound(p); renderPbStrip(p, pbOf(p)); renderEditor();
      toast("已保存「" + p.name + "」的人设配置");
    }).catch(function (e) {
      toast("IP人设保存失败：" + String((e && e.message) || e || "请重试"));
    }).then(function () { S.saving = false; updateDirtyUI(); });
  }
  function base_updatedAt(rec) { return (rec && rec.updatedAt) || Date.now(); }

  /* ================= 绑定事件（一次性） ================= */
  function bindOnce() {
    $("plist").addEventListener("click", function (e) {
      var it = e.target.closest(".pitem"); if (!it) return;
      selectPersona(it.getAttribute("data-id"));
    });
    $("libSearch").addEventListener("input", function () { S.search = this.value || ""; renderList(); });
    ["edName", "edRole", "edGoal"].forEach(function (id) {
      $(id).addEventListener("input", function () {
        var p = curPersona(); if (!p) return;
        if (id === "edName") { p.name = this.value; renderList(); }
        if (id === "edRole") { p.role = this.value; $("roleCnt").textContent = Array.from(this.value).length; $("edSubRole").textContent = this.value || "未填写身份"; }
        if (id === "edGoal") { p.goal = this.value; renderKbChips(p, pbOf(p)); }
        updateDirtyUI();
      });
    });
    $("btnUndo").addEventListener("click", undo);
    $("btnSaveIp").addEventListener("click", saveCurrent);
    $("btnNewIp").addEventListener("click", function () { openModal("new"); });
    if ($("btnAiExpand")) $("btnAiExpand").addEventListener("click", aiExpandGoal);
    $("addIp").addEventListener("click", function () { openModal("new"); });

    $("pbStrip").addEventListener("click", onPbAct);
    $("pbPanel").addEventListener("click", onPbAct);
    $("kbChips").addEventListener("click", function (e) {
      var p = curPersona();
      var more = e.target.closest(".kb-more");
      if (more) { if (p) { S.iwMore[p.id] = more.getAttribute("data-iw-more") === "1"; renderKbChips(p, pbOf(p)); } return; }
      var b = e.target.closest(".kb-chip"); if (!b) return;
      toggleKeyword(b.getAttribute("data-kw"));
    });
    $("edBound").addEventListener("click", function (e) {
      if (e.target.closest("[data-go='pool']")) { if (!gotoNav("账号池") && !gotoNav("账号运营")) toast("请在左侧菜单打开账号池"); }
    });

    $("rtTabs").addEventListener("click", function (e) {
      var b = e.target.closest(".rt-tab"); if (!b) return;
      setRightTab(b.getAttribute("data-rt"));
    });
    ["testMode", "testTitle", "testNick", "testComment"].forEach(function (id) {
      var el = $(id); if (!el) return;
      el.addEventListener("input", function () { syncTestDraft(); if (id === "testComment") markSampleBtn(); });
      el.addEventListener("change", function () { syncTestDraft(); });
    });
    $("pbSamples").addEventListener("click", function (e) {
      var b = e.target.closest("button[data-ci]"); if (!b) return;
      var p = curPersona(); var ind = p && pbOf(p); if (!ind) return;
      var c = ind.cm[+b.getAttribute("data-ci")]; if (!c) return;
      $$("#pbSamples button").forEach(function (x) { x.classList.toggle("on", x === b); });
      $("testComment").value = c.x;
      p._test.comment = c.x;
      hideResult(); $("tEmpty").hidden = false;
    });
    $("btnGen").addEventListener("click", runTest);
    $("btnSaveSample").addEventListener("click", saveSample);
    $("btnResetTest").addEventListener("click", resetTest);

    $("pmSearch").addEventListener("input", function () { renderPmList(this.value); });
    $("pmList").addEventListener("click", function (e) {
      var c = e.target.closest(".pm-card"); if (!c) return;
      if (c.getAttribute("data-custom")) { pickCustom(); return; }
      pickIndustry(c.getAttribute("data-ind"));
    });
    $("pmClose").addEventListener("click", closeModal);
    $("pbMask").addEventListener("mousedown", function (e) { if (e.target === $("pbMask")) closeModal(); });
    $("pmBlank").addEventListener("click", modalBlank);
    if ($("pmNewPb")) $("pmNewPb").addEventListener("click", function () { closeModal(); openNewPb(); });
    if ($("npClose")) $("npClose").addEventListener("click", closeNewPb);
    if ($("npCancel")) $("npCancel").addEventListener("click", closeNewPb);
    if ($("npSave")) $("npSave").addEventListener("click", saveNewPb);
    if ($("npMask")) $("npMask").addEventListener("mousedown", function (e) { if (e.target === $("npMask")) closeNewPb(); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && active) {
        if ($("npMask") && !$("npMask").hidden) { closeNewPb(); return; }
        if (!$("pbMask").hidden) closeModal();
      }
    });
  }

  /* ================= 挂载 / 显示切换 ================= */
  function positionRoot(el) {
    var mc = el.parentElement; if (!mc) return;
    var header = mc.querySelector(".app-header");
    var top = 0;
    if (header) {
      var hr = header.getBoundingClientRect(), mr = mc.getBoundingClientRect();
      top = Math.max(0, Math.round(hr.bottom - mr.top));
    }
    if (el.style.top !== top + "px") el.style.top = top + "px";
  }
  function installCSS() {
    if (document.getElementById(ROOT_ID + "-css")) return;
    var st = document.createElement("style");
    st.id = ROOT_ID + "-css";
    st.textContent = CSS + "\n" + CSS_IW + "\n" + CSS_BOOT;
    (document.head || document.documentElement).appendChild(st);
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
      var content = el.querySelector(".content");
      if (content) {
        var bootEl = document.createElement("div");
        bootEl.className = "ip-boot";
        bootEl.innerHTML = '<div class="ip-boot-box"><span class="ip-boot-spin"></span><b class="ip-boot-t">正在读取人设…</b><span class="ip-boot-s">正在同步人设、账号绑定、行业方案与知识库词条</span></div>';
        content.appendChild(bootEl);
      }
      if (loading && !loaded) el.classList.add("booting");
    } else if (el.parentElement !== mc) {
      mc.appendChild(el);
    }
    root = el;
    positionRoot(el);
    return el;
  }
  function sync() {
    var present = !!document.querySelector(".ai-personas-view");
    var el = mountRoot();
    if (!el) return;
    if (present) {
      if (!active) {
        active = true;
        positionRoot(el);
        el.classList.add("open");
        document.body.classList.add("ipnu-ip-open");
        if (!loaded && !loading) loadData();
        else if (loaded && !everActive) syncBindingsNow();   /* 启动时已预取：进入时立刻对齐一次绑定关系 */
        else if (everActive) { /* 再次进入：仅当没有草稿时刷新 */ if (!S.personas.some(function (p) { return isDirty(p); })) loadData(); else renderList(); }
      } else if (loaded) {
        /* 停在 IP 人设库时，账号池改了绑定 → 跟着 store 实时重绘 */
        syncBindingsNow();
      }
      everActive = true;
    } else if (active) {
      active = false;
      el.classList.remove("open");
      document.body.classList.remove("ipnu-ip-open");
    }
  }

  function boot() {
    if (!document.querySelector(".main-content")) { setTimeout(boot, 300); return; }
    sync();
    setInterval(sync, 350);
    /* 应用一启动就把人设数据预取到内存（静默失败，进页面时会重试），进入 IP 定位时就不用等加载、不会闪空态 */
    if (typeof invoke === "function") setTimeout(function () { if (!loaded && !loading) loadData(true); }, 60);
    window.addEventListener("resize", function () { if (root) positionRoot(root); });
    if (window.MutationObserver) {
      try { new MutationObserver(function () { if (!document.getElementById(ROOT_ID) && document.querySelector(".ai-personas-view")) { root = null; sync(); } }).observe(document.body, { childList: true, subtree: false }); } catch (e) { /* ignore */ }
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
  window.__IP_PERSONA_ENTRY__ = { reload: loadData, state: S };

})();

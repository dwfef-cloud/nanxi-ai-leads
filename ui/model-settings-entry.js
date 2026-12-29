/**
 * 任务模型设置（评论生成 / 人设试跑 / 意向判断共用）
 * 从原右下角悬浮「模型设置」按钮改为嵌入「系统设置」页面的一个设置分区：
 * SystemSettings 渲染里放置 <task-model-settings-section class="setting-section">，
 * 由本脚本注册同名自定义元素，按系统设置的卡片样式（data-v-7374332c 作用域）渲染表单。
 *
 * 2026-12-29：改为三档模型（模型1 主模型 → 模型2 备用一 → 模型3 备用二），
 * 前一档失败自动按序切换下一档；密钥只保存不回显，留空保留原密钥。
 */
(function () {
  "use strict";

  var STYLE_ID = "task-model-settings-style";
  var SCOPE = "7374332c";

  function call(channel, data) {
    data = data || {};
    if (!window.ipcRenderer || typeof window.ipcRenderer.invoke !== "function") {
      return Promise.reject(new Error("ipcRenderer 不可用"));
    }
    return window.ipcRenderer.invoke(channel, data);
  }

  function node(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    el.setAttribute("data-v-" + SCOPE, "");
    return el;
  }

  function svgIcon(className, inner) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("xmlns", ns);
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("class", className);
    svg.setAttribute("data-v-" + SCOPE, "");
    inner.forEach(function (spec) {
      var child = document.createElementNS(ns, spec[0]);
      spec[1].forEach(function (kv) { child.setAttribute(kv[0], kv[1]); });
      svg.appendChild(child);
    });
    return svg;
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = [
      ".tms-item{gap:20px;flex-wrap:wrap}",
      ".tms-item .setting-info{min-width:220px}",
      ".tms-input{width:320px;max-width:100%;flex-shrink:0;box-sizing:border-box;padding:8px 12px;background:var(--bg-card,#0c1423);border:1px solid #334155;border-radius:6px;color:var(--text-strong,#e5edf9);font-size:13px;line-height:1.4;outline:none;transition:border-color .2s,box-shadow .2s}",
      ".tms-input:focus{border-color:#3b82f6;box-shadow:0 0 0 2px rgba(59,130,246,.18)}",
      ".tms-input::placeholder{color:var(--text-dim,#64748b)}",
      ".tms-slot{border:1px solid rgba(51,65,85,.85);border-radius:10px;padding:14px 16px;margin:0 0 12px;background:rgba(9,17,31,.42);box-sizing:border-box}",
      ".tms-slot-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}",
      ".tms-slot-title{font-size:13px;font-weight:600;color:var(--text-strong,#e5edf9)}",
      ".tms-badge{font-size:11px;line-height:1.4;padding:2px 8px;border-radius:999px;background:rgba(59,130,246,.16);color:#93c5fd;border:1px solid rgba(59,130,246,.35)}",
      ".tms-badge.backup{background:rgba(148,163,184,.12);color:#cbd5e1;border-color:rgba(148,163,184,.28)}",
      ".tms-slot .tms-item{padding:9px 0 0;margin-top:9px;border-top:1px solid rgba(51,65,85,.4)}",
      ".tms-slot .tms-item:first-of-type{padding-top:0;margin-top:0;border-top:none}",
      ".tms-clear{margin-left:auto;padding:3px 9px;border-radius:5px;border:1px solid rgba(248,113,113,.35);background:transparent;color:#f87171;font-size:11px;cursor:pointer;transition:all .2s}",
      ".tms-clear:hover{border-color:#f87171;background:rgba(248,113,113,.1)}",
      ".tms-actions{display:flex;align-items:center;gap:10px;flex-shrink:0;flex-wrap:wrap}",
      ".tms-btn{padding:7px 14px;border-radius:6px;border:1px solid #334155;background:transparent;color:var(--text-strong,#e5edf9);font-size:13px;line-height:1.4;cursor:pointer;transition:all .2s}",
      ".tms-btn:hover:not(:disabled){border-color:#3b82f6;color:#93c5fd}",
      ".tms-btn.primary{background:#3b82f6;border-color:#3b82f6;color:#fff}",
      ".tms-btn.primary:hover:not(:disabled){background:#2563eb;border-color:#2563eb;color:#fff}",
      ".tms-btn:disabled{opacity:.55;cursor:not-allowed}",
      ".tms-status{white-space:pre-wrap}",
      ".tms-status[data-kind=ok]{color:#4ade80}",
      ".tms-status[data-kind=err]{color:#f87171}"
    ].join("\n");
    (document.head || document.documentElement).appendChild(style);
  }

  function row(label, desc) {
    var item = node("div", "setting-item tms-item");
    var info = node("div", "setting-info");
    info.appendChild(node("div", "setting-label", label));
    var d = node("div", "setting-desc", desc);
    info.appendChild(d);
    item.appendChild(info);
    return { item: item, desc: d };
  }

  function buildSlot(index) {
    var isPrimary = index === 0;
    var slotName = "模型 " + (index + 1);
    var box = node("div", "tms-slot");
    var head = node("div", "tms-slot-head");
    head.appendChild(node("span", "tms-slot-title", slotName));
    head.appendChild(node("span", isPrimary ? "tms-badge" : "tms-badge backup",
      isPrimary ? "主模型 · 首选" : (index === 1 ? "备用一 · 模型 1 失败后自动切换" : "备用二 · 模型 2 失败后自动切换")));
    var clear = null;
    if (!isPrimary) {
      clear = node("button", "tms-clear", "清空此模型");
      clear.type = "button";
      head.appendChild(clear);
    }
    box.appendChild(head);

    var r1 = row("模型服务地址", "OpenAI 兼容接口地址，需 HTTPS；密钥不会回显，留空保留原密钥。");
    var baseUrl = node("input", "tms-input");
    baseUrl.type = "url";
    baseUrl.name = "base_url_" + (index + 1);
    baseUrl.autocomplete = "off";
    baseUrl.spellcheck = false;
    baseUrl.placeholder = "https://你的模型服务地址/v1";
    r1.item.appendChild(baseUrl);
    box.appendChild(r1.item);

    var r2 = row("模型名称", "填写服务商提供的模型 ID，例如 gpt-6.2-sol、deepseek-chat。");
    var model = node("input", "tms-input");
    model.type = "text";
    model.name = "model_" + (index + 1);
    model.autocomplete = "off";
    model.spellcheck = false;
    model.placeholder = "例如 gpt-6.2-sol";
    r2.item.appendChild(model);
    box.appendChild(r2.item);

    var r3 = row("API 密钥", "已保存的密钥不会回显；留空保存即保留原密钥。");
    var apiKey = node("input", "tms-input");
    apiKey.type = "password";
    apiKey.name = "api_key_" + (index + 1);
    apiKey.autocomplete = "new-password";
    apiKey.placeholder = "尚未配置密钥，请填写后保存";
    r3.item.appendChild(apiKey);
    box.appendChild(r3.item);

    var slot = {
      name: slotName,
      el: box,
      baseUrl: baseUrl,
      model: model,
      apiKey: apiKey,
      clear: clear,
      hasKey: false,
      clearRequested: false,
      setData: function (data) {
        data = data || {};
        baseUrl.value = data.base_url || "";
        model.value = data.model || "";
        apiKey.value = "";
        slot.hasKey = !!data.hasKey;
        slot.clearRequested = false;
        apiKey.placeholder = slot.hasKey ? "已保存密钥，留空保留" : "尚未配置密钥，请填写后保存";
      },
      isFilled: function () {
        return !!(String(baseUrl.value || "").trim() || String(model.value || "").trim()
                  || String(apiKey.value || "").trim());
      },
      formData: function () {
        return {
          label: slotName,
          base_url: String(baseUrl.value || "").trim().replace(/\/+$/, ""),
          model: String(model.value || "").trim(),
          api_key: String(apiKey.value || "").trim()
        };
      }
    };
    return slot;
  }

  function buildSection(root) {
    ensureStyle();
    root.setAttribute("data-v-" + SCOPE, "");

    // 分区标题
    var header = node("div", "section-header");
    header.appendChild(svgIcon("lucide lucide-cpu-icon", [
      ["rect", [["width", "16"], ["height", "16"], ["x", "4"], ["y", "4"], ["rx", "2"]]],
      ["rect", [["width", "6"], ["height", "6"], ["x", "9"], ["y", "9"], ["rx", "1"]]],
      ["path", [["d", "M15 2v2"]]], ["path", [["d", "M15 20v2"]]],
      ["path", [["d", "M2 15h2"]]], ["path", [["d", "M2 9h2"]]],
      ["path", [["d", "M20 15h2"]]], ["path", [["d", "M20 9h2"]]],
      ["path", [["d", "M9 2v2"]]], ["path", [["d", "M9 20v2"]]]
    ]));
    header.appendChild(node("h3", "", "模型设置"));
    root.appendChild(header);

    var intro = row("故障自动切换",
      "按顺序配置 3 个模型：模型 1 失败自动切换模型 2，模型 2 也失败再切换模型 3。备用模型留空则不启用。");
    root.appendChild(intro.item);

    var slots = [buildSlot(0), buildSlot(1), buildSlot(2)];
    slots.forEach(function (slot) { root.appendChild(slot.el); });

    // 状态 + 操作按钮
    var r4 = row("保存与验证", "正在读取任务实际使用的配置…");
    var status = r4.desc;
    status.setAttribute("role", "status");
    status.classList.add("tms-status");
    var actions = node("div", "tms-actions");
    var save = node("button", "tms-btn primary", "保存配置");
    save.type = "button";
    var test = node("button", "tms-btn", "测试评论生成（不发送）");
    test.type = "button";
    actions.appendChild(save);
    actions.appendChild(test);
    r4.item.appendChild(actions);
    root.appendChild(r4.item);

    function setStatus(text, kind) {
      status.textContent = text;
      if (kind) status.setAttribute("data-kind", kind);
      else status.removeAttribute("data-kind");
    }

    function load() {
      setStatus("正在读取任务实际使用的配置…");
      return call("get-task-model-settings").then(function (cfg) {
        cfg = cfg || {};
        var fallbacks = Array.isArray(cfg.fallbacks) ? cfg.fallbacks : [];
        slots[0].setData(cfg);
        slots[1].setData(fallbacks[0] || {});
        slots[2].setData(fallbacks[1] || {});
        var enabled = 1 + (slots[1].hasKey ? 1 : 0) + (slots[2].hasKey ? 1 : 0);
        setStatus(cfg.base_url
          ? "已读取任务当前配置：已启用 " + enabled + "/3 个模型，按 模型 1 → 模型 2 → 模型 3 自动切换。"
          : "当前未设置服务地址，旧配置会使用默认地址。请填写与你的密钥对应的地址。");
      }).catch(function () {
        setStatus("配置读取失败，请稍后重新进入设置。", "err");
      });
    }

    function validateSlot(slot, requireKey) {
      var data = slot.formData();
      if (!/^https?:\/\/[^\s/]+/i.test(data.base_url)) {
        return slot.name + "请填写完整的模型服务地址（如 https://api.example.com/v1）";
      }
      if (/^http:\/\//i.test(data.base_url) && !/^http:\/\/(localhost|127\.0\.0\.1|::1)([:/]|$)/i.test(data.base_url)) {
        return slot.name + "远程模型服务请使用 HTTPS 地址";
      }
      if (!data.model) return slot.name + "请填写模型名称";
      if (requireKey && !slot.hasKey && !data.api_key) return slot.name + "请填写 API 密钥";
      return "";
    }

    function saveConfig() {
      var err = validateSlot(slots[0], true);
      if (err) { setStatus(err, "err"); slots[0].baseUrl.focus(); return; }
      var fallbacks = [];
      for (var i = 1; i < slots.length; i++) {
        var slot = slots[i];
        if (slot.clearRequested) {
          fallbacks.push({ clear: true });
          continue;
        }
        if (!slot.isFilled()) {
          fallbacks.push({});  // 留空：保持原有备用配置不变
          continue;
        }
        var ferr = validateSlot(slot, true);
        if (ferr) { setStatus(ferr, "err"); slot.baseUrl.focus(); return; }
        if (slot.formData().base_url.toLowerCase().indexOf("https://") !== 0) {
          setStatus(slot.name + "备用模型请使用 HTTPS 地址", "err");
          slot.baseUrl.focus();
          return;
        }
        fallbacks.push(slot.formData());
      }

      save.disabled = test.disabled = true;
      call("save-task-model-settings", slots[0].formData()).then(function (result) {
        result = result || {};
        if (!result.success) throw new Error(result.error || result.msg || "主模型保存失败");
        return call("save-task-model-fallbacks", { fallbacks: fallbacks });
      }).then(function (result) {
        result = result || {};
        if (!result.success) throw new Error(result.error || result.msg || "备用模型保存失败");
        slots.forEach(function (slot) { slot.apiKey.value = ""; });
        return load();
      }).then(function () {
        setStatus("已保存三档模型配置。建议点「测试评论生成（不发送）」验证模型 1 是否可用。", "ok");
      }).catch(function (e) {
        setStatus("保存失败：" + ((e && e.message) || "请检查本地服务"), "err");
      }).then(function () {
        save.disabled = test.disabled = false;
      });
    }

    function testModel() {
      if (!slots[0].hasKey) {
        setStatus("尚未配置模型 1 的 API 密钥，请先填写并保存配置。", "err");
        return;
      }
      save.disabled = test.disabled = true;
      setStatus("正在按 模型 1 → 模型 2 → 模型 3 顺序生成评论，不会发送到平台…");
      call("test-task-model").then(function (result) {
        result = result || {};
        if (result.success) {
          var used = result.modelLabel ? "（使用：" + result.modelLabel + "）" : "";
          setStatus("模型生成通过" + used + "（未发送）：\n" + result.text, "ok");
        } else {
          setStatus(result.error || result.msg || "生成失败", "err");
        }
      }).catch(function () {
        setStatus("测试请求失败，请检查本地服务。", "err");
      }).then(function () {
        save.disabled = test.disabled = false;
      });
    }

    save.onclick = saveConfig;
    test.onclick = testModel;
    slots.forEach(function (slot) {
      if (slot.clear) {
        slot.clear.onclick = function () {
          slot.clearRequested = !slot.clearRequested;
          slot.el.style.opacity = slot.clearRequested ? "0.55" : "";
          slot.clear.textContent = slot.clearRequested ? "已标记清空（点此撤销）" : "清空此模型";
        };
      }
      [slot.baseUrl, slot.model, slot.apiKey].forEach(function (input) {
        input.addEventListener("keydown", function (e) {
          if (e.key === "Enter") { e.preventDefault(); saveConfig(); }
        });
      });
    });

    load();
  }

  if (window.customElements && !window.customElements.get("task-model-settings-section")) {
    class TaskModelSettingsSection extends HTMLElement {
      connectedCallback() {
        if (this._tmsBuilt) return;
        this._tmsBuilt = true;
        buildSection(this);
      }
    }
    window.customElements.define("task-model-settings-section", TaskModelSettingsSection);
  }
})();

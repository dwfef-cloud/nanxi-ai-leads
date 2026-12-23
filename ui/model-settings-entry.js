/**
 * 任务模型设置（评论生成 / 人设试跑 / 话术生成共用）
 * 从原右下角悬浮「模型设置」按钮改为嵌入「系统设置」页面的一个设置分区：
 * SystemSettings 渲染里放置 <task-model-settings-section class="setting-section">，
 * 由本脚本注册同名自定义元素，按系统设置的卡片样式（data-v-7374332c 作用域）渲染表单。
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

    // 模型服务地址
    var r1 = row("模型服务地址", "评论生成与人设试跑共用此配置（OpenAI 兼容接口）；密钥不会回显，留空保留原密钥。");
    var baseUrl = node("input", "tms-input");
    baseUrl.type = "url";
    baseUrl.name = "base_url";
    baseUrl.autocomplete = "off";
    baseUrl.spellcheck = false;
    baseUrl.placeholder = "https://你的模型服务地址/v1";
    r1.item.appendChild(baseUrl);
    root.appendChild(r1.item);

    // 模型名称
    var r2 = row("模型名称", "填写服务商提供的模型 ID，例如 gpt-6.1-sol、deepseek-chat。");
    var model = node("input", "tms-input");
    model.type = "text";
    model.name = "model";
    model.autocomplete = "off";
    model.spellcheck = false;
    model.placeholder = "例如 gpt-4o-mini";
    r2.item.appendChild(model);
    root.appendChild(r2.item);

    // API 密钥
    var r3 = row("API 密钥", "已保存的密钥不会回显；留空保存即保留原密钥。");
    var apiKey = node("input", "tms-input");
    apiKey.type = "password";
    apiKey.name = "api_key";
    apiKey.autocomplete = "new-password";
    apiKey.placeholder = "尚未配置密钥，请填写后保存";
    r3.item.appendChild(apiKey);
    root.appendChild(r3.item);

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

    var hasKey = false;

    function setStatus(text, kind) {
      status.textContent = text;
      if (kind) status.setAttribute("data-kind", kind);
      else status.removeAttribute("data-kind");
    }

    function load() {
      setStatus("正在读取任务实际使用的配置…");
      call("get-task-model-settings").then(function (cfg) {
        cfg = cfg || {};
        hasKey = !!cfg.hasKey;
        baseUrl.value = cfg.base_url || "";
        model.value = cfg.model || "";
        apiKey.placeholder = hasKey ? "已保存密钥，留空保留" : "尚未配置密钥，请填写后保存";
        setStatus(
          cfg.base_url
            ? "已读取任务当前配置。"
            : "当前未设置服务地址，旧配置会使用阿里云默认地址。请填写与你的密钥对应的地址。"
        );
      }).catch(function () {
        setStatus("配置读取失败，请稍后重新进入设置。", "err");
      });
    }

    function saveConfig() {
      var formData = { base_url: baseUrl.value, model: model.value, api_key: apiKey.value };
      if (!hasKey && !String(formData.api_key || "").trim()) {
        setStatus("请填写 API 密钥后再保存（模型服务地址和模型名称已预填默认值）。", "err");
        apiKey.focus();
        return;
      }
      save.disabled = test.disabled = true;
      call("save-task-model-settings", formData).then(function (result) {
        result = result || {};
        apiKey.value = "";
        if (result.success) {
          hasKey = hasKey || !!String(formData.api_key || "").trim();
          apiKey.placeholder = "已保存密钥，留空保留";
          setStatus("已保存到任务使用的配置。请测试评论生成。", "ok");
        } else {
          setStatus(result.error || result.msg || "保存失败", "err");
        }
      }).catch(function () {
        setStatus("保存失败，请检查本地服务。", "err");
      }).then(function () {
        save.disabled = test.disabled = false;
      });
    }

    function testModel() {
      if (!hasKey) {
        setStatus("尚未配置 API 密钥，请先填写并保存配置。", "err");
        return;
      }
      save.disabled = test.disabled = true;
      setStatus("正在使用已保存配置生成评论，不会发送到平台…");
      call("test-task-model").then(function (result) {
        result = result || {};
        if (result.success) setStatus("模型生成通过（未发送）：\n" + result.text, "ok");
        else setStatus(result.error || result.msg || "生成失败", "err");
      }).catch(function () {
        setStatus("测试请求失败，请检查本地服务。", "err");
      }).then(function () {
        save.disabled = test.disabled = false;
      });
    }

    save.onclick = saveConfig;
    test.onclick = testModel;
    [baseUrl, model, apiKey].forEach(function (input) {
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); saveConfig(); }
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

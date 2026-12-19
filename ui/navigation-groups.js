/* Present the existing page entries as group navigation and header tabs. */
(function () {
  "use strict";

  var directItems = ["IP定位", "养号", "评论获客", "实况大屏"];
  var groups = [
    { label: "线索管理", iconFrom: "线索库", items: ["线索采集", "线索库"] },
    { label: "账号运营", iconFrom: "账号池", items: ["账号池", "账号数据"] },
    /* order -7：整数槽位（CSS order 只认整数）。落在「养号」(-9)、「行业获客方案库」(-8) 、「评论获客」(-6) 之间 */
    { label: "内容获客", iconFrom: "创作聚合", items: ["AI创作平台", "视频创作", "作品发布", "创作聚合"], order: -7 },
    { label: "互动与口碑", iconFrom: "消息聚合", items: ["消息聚合", "自动回复", "评论点赞", "舆评检测"] },
    { label: "任务监控", iconFrom: "监控任务", items: ["监控任务"] },
  ];
  var lastTab = new Map();

  var style = document.createElement("style");
  style.textContent = `
    body:not([data-nav-module="leads"]) .main-content .lead-pool-view { display: none !important; }
    .nav-menu[data-nav-grouped] { display: flex; flex-direction: column; }
    .nav-menu[data-nav-grouped] > * { flex: none; }
    .nav-menu[data-nav-grouped] .nav-item { transition-property: background-color, color; }
    .nav-menu [data-nav-tab-source] { display: none !important; }
    .nav-menu[data-nav-grouped] .nav-group-button {
      display: flex; align-items: center; gap: 12px; position: relative;
      margin-bottom: 4px; padding: 12px 16px; border: 0; border-radius: 8px;
      background: transparent; color: var(--text-dim);
      font: inherit; text-align: left; cursor: pointer;
    }
    .nav-group-button:hover { background: var(--overlay-05); color: var(--text-main); }
    .nav-group-button[aria-current] {
      background: var(--bg-nav-active, var(--primary-soft, #3b82f61a));
      color: var(--accent-cyan, var(--primary-color)); font-weight: 600;
      box-shadow: inset 2px 0 0 var(--accent-cyan, var(--primary-color)), 0 0 18px rgba(63, 216, 255, .22);
    }
    .nav-group-icon { width: 20px; height: 20px; flex: none; }
    .sidebar.collapsed .nav-group-button {
      padding-inline: 0; justify-content: center;
    }
    .sidebar.collapsed .nav-group-full { display: none; }
    .sidebar.collapsed .nav-group-unread { position: absolute; top: 8px; right: 8px; }

    .app-header[data-nav-grouped] { flex: none; gap: 16px; }
    .app-header[data-nav-grouped] .header-left {
      flex: 1; min-width: 0; display: flex; align-items: center; gap: 16px;
    }
    .app-header[data-nav-grouped] .header-left > h2:not(.nav-group-title) { display: none; }
    .app-header[data-nav-grouped] .header-right { flex: none; }
    .nav-group-title {
      flex: none; margin: 0; color: var(--text-main); font-size: 18px; font-weight: 700;
    }
    .nav-group-tabs {
      display: flex; align-items: center; gap: 4px; min-width: 0; overflow-x: auto;
      padding: 4px; scrollbar-width: none;
    }
    .nav-group-tabs::-webkit-scrollbar { display: none; }
    .nav-group-tab {
      display: inline-flex; align-items: center; gap: 6px; flex: none;
      min-height: 38px; padding: 0 12px; border: 0; border-radius: 7px;
      background: transparent; color: var(--text-dim);
      font: inherit; font-size: 15px; white-space: nowrap; cursor: pointer;
    }
    .nav-group-tab:hover { background: var(--overlay-05); color: var(--text-main); }
    .nav-group-tab[aria-current] {
      background: var(--primary-soft, #3b82f61a); color: var(--primary-color); font-weight: 600;
    }
    .nav-group-button:focus-visible, .nav-group-tab:focus-visible {
      outline: 2px solid var(--accent-cyan, var(--primary-color)); outline-offset: -2px;
    }
    .nav-group-button[aria-current]:focus-visible { outline: none; }
    .nav-group-tab[aria-current]:focus-visible { outline: none; }
    .nav-group-tab-badge {
      padding: 0 5px; border-radius: 5px; background: var(--overlay-08);
      color: var(--text-secondary); font-size: 11px;
    }
    .nav-group-tab-badge:empty, .nav-group-unread[hidden] { display: none; }
    .nav-group-unread {
      width: 6px; height: 6px; margin-left: 6px; flex: none;
      border-radius: 50%; background: var(--primary-color);
    }
    @media (max-width: 900px) {
      .app-header[data-nav-grouped] .header-left { gap: 8px; }
      .nav-group-title { font-size: 15px; }
      .nav-group-tab { padding-inline: 8px; }
    }
  `;
  document.head.appendChild(style);

  function menuItemLabel(item) {
    var label = item.querySelector(".nav-item-label");
    return label ? label.textContent.trim() : "";
  }

  function menuEntry(item, menu) {
    return item.parentElement.parentElement === menu ? item.parentElement : item;
  }

  function rename(item, name) {
    var label = item.querySelector(".nav-item-label");
    if (label && label.textContent !== name) label.textContent = name;
    if (item.title !== name) item.title = name;
  }

  function setCurrent(button, current, value) {
    if (current) button.setAttribute("aria-current", value);
    else button.removeAttribute("aria-current");
  }

  function groupButton(menu, group, entries, active) {
    var button = menu.querySelector('[data-nav-group-button="' + group.label + '"]');
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.className = "nav-group-button";
      button.dataset.navGroupButton = group.label;
      button.title = group.label;
      button.innerHTML = '<span class="nav-group-full"></span><span class="nav-group-unread" hidden></span>';
      button.querySelector(".nav-group-full").textContent = group.label;
      button.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (button.__navGroupActive) return;

        var entries = button.__navGroupEntries || [];
        var previous = entries.find(function (item) {
          return !item.classList.contains("disabled") && menuItemLabel(item) === lastTab.get(group.label);
        });
        var available = entries.find(function (item) { return !item.classList.contains("disabled"); });
        var target = previous || available || entries[0];
        if (target) target.click();
      }, true);
      menu.appendChild(button);
    }

    if (!button.querySelector(".nav-group-icon")) {
      var iconEntry = entries.find(function (item) { return menuItemLabel(item) === group.iconFrom; });
      var sourceIcon = (iconEntry || entries[0]).querySelector("svg");
      if (sourceIcon) {
        var icon = sourceIcon.cloneNode(true);
        icon.classList.add("nav-group-icon");
        icon.setAttribute("aria-hidden", "true");
        button.prepend(icon);
      }
    }

    var unread = entries.some(function (item) { return item.querySelector(".nav-message-badge"); });
    button.querySelector(".nav-group-unread").hidden = !unread;
    button.setAttribute("aria-label", group.label + (unread ? "，有未读私信" : ""));
    button.__navGroupEntries = entries;
    button.__navGroupActive = active;
    setCurrent(button, active, "true");
    return button;
  }

  function renderTabs(header, group, entries, selected) {
    var left = header.querySelector(".header-left");
    if (!left) return;
    var nav = left.querySelector(".nav-group-tabs");
    var title = left.querySelector(".nav-group-title");
    if (!group) {
      delete header.dataset.navGrouped;
      if (nav) nav.remove();
      if (title) title.remove();
      return;
    }

    if (!title) {
      title = document.createElement("h2");
      title.className = "nav-group-title";
      left.appendChild(title);
    }
    if (title.textContent !== group.label) title.textContent = group.label;
    if (!nav) {
      nav = document.createElement("nav");
      nav.className = "nav-group-tabs";
      left.appendChild(nav);
    }
    header.dataset.navGrouped = "";
    nav.setAttribute("aria-label", group.label + "页面");
    var labels = entries.map(menuItemLabel);
    if (nav.dataset.items !== labels.join("|")) {
      nav.replaceChildren();
      nav.dataset.items = labels.join("|");
      labels.forEach(function (label) {
        var tab = document.createElement("button");
        tab.type = "button";
        tab.className = "nav-group-tab";
        tab.textContent = label;
        var badge = document.createElement("span");
        badge.className = "nav-group-tab-badge";
        tab.appendChild(badge);
        nav.appendChild(tab);
      });
    }

    Array.from(nav.children).forEach(function (tab, index) {
      var item = entries[index];
      var isCurrent = item === selected;
      var unread = item.querySelector(".nav-message-badge");
      var locked = item.querySelector(".nav-locked-badge");
      var badgeText = (locked && locked.textContent.trim()) ||
        (item.classList.contains("disabled") ? "需授权" : "") ||
        (unread && (unread.textContent.trim() || "未读")) || "";
      var badge = tab.querySelector(".nav-group-tab-badge");
      if (badge.textContent !== badgeText) badge.textContent = badgeText;
      if (isCurrent && !tab.hasAttribute("aria-current")) {
        tab.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      setCurrent(tab, isCurrent, "page");
      tab.onclick = function () { if (!isCurrent) item.click(); };
    });
  }

  function arrange() {
    var menu = document.querySelector(".nav-menu");
    var header = document.querySelector(".app-header");
    if (!menu || !header) return;

    var items = new Map();
    menu.querySelectorAll(".nav-item").forEach(function (item) {
      var label = menuItemLabel(item);
      if (label === "AI 智能体") rename(item, "IP定位");
      if (label === "吞评检测") rename(item, "舆评检测");
      items.set(menuItemLabel(item), item);
    });

    var platform = document.body.classList.contains("platform-pane-open") && items.get("AI创作平台");
    var coze = document.body.classList.contains("coze-pane-open") && items.get("视频创作");
    var active = platform || coze || Array.from(items.values()).find(function (item) { return item.classList.contains("active"); });
    if (active) {
      var activeLabel = menuItemLabel(active);
      document.body.dataset.navModule = activeLabel === "线索库" ? "leads" : active.id === "industry-playbook-nav-entry" ? "industry-playbook" : activeLabel;
    } else {
      delete document.body.dataset.navModule;
    }
    directItems.forEach(function (label, index) {
      var item = items.get(label);
      if (!item) return;
      /* 步长 3：给「行业获客方案库」(-8)与「内容获客」分组(-7)两个插入项留整数槽位 */
      menuEntry(item, menu).style.order = String((index - directItems.length) * 3);
      setCurrent(item, item === active, "page");
    });

    var activeGroup, activeEntries;
    groups.forEach(function (group, index) {
      var entries = group.items.map(function (label) { return items.get(label); }).filter(Boolean);
      if (!entries.length) {
        var stale = menu.querySelector('[data-nav-group-button="' + group.label + '"]');
        if (stale) stale.remove();
        return;
      }
      entries.forEach(function (item) {
        menuEntry(item, menu).dataset.navTabSource = "";
      });

      var selected = entries.includes(active);
      var order = typeof group.order === "number" ? group.order : index + 1;
      groupButton(menu, group, entries, selected).style.order = String(order);
      if (selected) {
        activeGroup = group;
        activeEntries = entries;
        lastTab.set(group.label, menuItemLabel(active));
      }
    });

    menu.dataset.navGrouped = "";
    renderTabs(header, activeGroup, activeEntries, active);
    var pageTitle = header.querySelector(".header-left > h2:not(.nav-group-title)");
    if (active && active === items.get("IP定位") && pageTitle && pageTitle.textContent !== "IP定位") {
      pageTitle.textContent = "IP定位";
    }
  }

  function mount() {
    arrange();
    new MutationObserver(function (records) {
      if (records.some(function (record) {
        var target = record.target;
        if (record.type === "attributes") {
          return target === document.body || target.matches(".nav-menu .nav-item, .sidebar");
        }
        if (target.closest(".nav-group-button, .nav-group-tabs, .nav-group-title")) return false;
        return target.closest(".nav-menu") ||
          (target.matches(".app-header h2") && !document.body.classList.contains("coze-pane-open")) ||
          Array.from(record.addedNodes).some(function (node) {
            return node.nodeType === 1 && (node.matches(".nav-menu, .app-header") ||
              node.querySelector(".nav-menu, .app-header"));
          });
      })) arrange();
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();

// 设计稿公共脚本:图标、侧栏、节点轨。页面里只写 data 属性,不手写 SVG。
(function () {
  const NAV = [
    { id: "work", label: "工作台", icon: "layout-grid", count: "work" },
    { id: "projects", label: "流程项目", short: "项目", icon: "waypoints" },
    { id: "inbox", label: "通知", icon: "bell", count: "inbox", alert: true },
    { id: "monitor", label: "数据大屏", icon: "presentation" },
  ];
  const ADMIN = [
    { id: "processes", label: "流程定义", icon: "workflow" },
    { id: "systems", label: "线上系统库", icon: "server" },
    { id: "users", label: "用户与岗位", icon: "users" },
    { id: "stages", label: "阶段模板", icon: "list-checks" },
    { id: "channels", label: "通知渠道", icon: "send" },
  ];

  function svg(name, cls) {
    const node = (window.ICONS || {})[name];
    if (!node) {
      console.error("icon missing: " + name);
      return "";
    }
    const inner = node
      .map(([tag, attrs]) =>
        "<" + tag + " " + Object.entries(attrs).map(([k, v]) => k + '="' + v + '"').join(" ") + "></" + tag + ">"
      )
      .join("");
    return (
      '<svg class="' +
      (cls || "") +
      '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      inner +
      "</svg>"
    );
  }

  function item(it, active) {
    const count = it._count;
    return (
      '<a class="sb-item' +
      (active === it.id ? " on" : "") +
      '" href="#"><span class="ic">' +
      svg(it.icon) +
      "</span><span>" +
      it.label +
      "</span>" +
      (count
        ? '<span class="sb-count' + (it.alert ? " alert" : "") + '">' + count + "</span>"
        : "") +
      "</a>"
    );
  }

  // <div id="shell" data-active="work" data-count-work="7" data-count-inbox="3" data-admin="1" data-cta="1"
  //      data-user="苏航" data-role="项目经理" data-monitor="1"></div>
  function renderShell(el) {
    const d = el.dataset;
    const withCount = (it) =>
      Object.assign({}, it, { _count: d["count" + it.id[0].toUpperCase() + it.id.slice(1)] || "" });
    const work = NAV.filter((it) => it.id !== "monitor" || d.monitor !== "0").map(withCount);
    let html = '<div class="sidebar glass"><div class="brand"><span class="brand-mark">' + svg("share-2") + '</span><span class="brand-name">ReForge</span></div><div class="sb-scroll">';
    html += '<div class="sb-group-label">工作空间</div><div class="sb-nav">' + work.map((it) => item(it, d.active)).join("") + "</div>";
    if (d.admin) {
      html += '<div class="sb-group-label">系统管理</div><div class="sb-nav">' + ADMIN.map((it) => item(it, d.active)).join("") + "</div>";
    }
    html += "</div>";
    if (d.cta) {
      html += '<button class="btn btn-primary btn-block sb-cta">' + svg("plus") + "<span>提交流程</span></button>";
    }
    if (d.user) {
      html +=
        '<button class="sb-user"><span class="av">' +
        d.user.slice(0, 1) +
        "</span><span style=\"flex:1;min-width:0\"><b>" +
        d.user +
        '</b><small>' +
        (d.role || "") +
        "</small></span>" +
        svg("chevrons-up-down") +
        "</button>";
    }
    html += "</div>";
    el.outerHTML = html;
  }

  // 手机底部 Tab 栏:<div id="mtabs" data-active="work" data-count-work="7" data-count-inbox="3"></div>
  function renderMtabs(el) {
    const d = el.dataset;
    const tabs = NAV.filter((it) => it.id !== "monitor").map((it) => {
      const c = d["count" + it.id[0].toUpperCase() + it.id.slice(1)];
      return (
        '<a class="m-tab' +
        (d.active === it.id ? " on" : "") +
        '" href="#">' +
        svg(it.icon) +
        "<span>" +
        (it.short || it.label) +
        "</span>" +
        (c ? '<span class="sb-count' + (it.alert ? " alert" : "") + '">' + c + "</span>" : "") +
        "</a>"
      );
    });
    tabs.push(
      '<a class="m-tab' + (d.active === "me" ? " on" : "") + '" href="#">' + svg("user-round") + "<span>我的</span></a>"
    );
    el.outerHTML = '<nav class="m-tabs glass">' + tabs.join("") + "</nav>";
  }

  // 节点轨:states 里每个值对应一个格子。d = 菱形(会签),done / cur / late / warn / todo(空串)
  function ntrack(states, more) {
    let html = '<span class="ntrack">';
    states.forEach((s) => {
      const p = s.split(" ");
      html += '<i class="nt ' + s + '"></i>';
    });
    if (more) html += '<i class="nt more">+' + more + "</i>";
    return html + "</span>";
  }

  function avatar(name, cls) {
    return '<span class="av ' + (cls || "") + '">' + name.slice(0, 1) + "</span>";
  }

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("#shell").forEach(renderShell);
    document.querySelectorAll("#mtabs").forEach(renderMtabs);
    // 图标:<i data-icon="bell"></i>(18px)或 data-icon="bell:20"(12/14/16/20/24/32)
    document.querySelectorAll("[data-icon]").forEach((el) => {
      const [name, size] = el.dataset.icon.split(":");
      el.outerHTML = '<span class="ic' + (size ? " s" + size : "") + '">' + svg(name) + "</span>";
    });
  });

  window.GV3 = { svg, ntrack, avatar, NAV, ADMIN };
})();

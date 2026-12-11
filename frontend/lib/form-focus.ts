import type { IssueField } from "./step-checks";

const FIELD_PREFIX: Record<Exclude<IssueField, { subId: string } | { optionId: string } | { anchorId: string }>, string> = {
  name: "step-name",
  system: "sys",
  mobile: "mobile",
  interop: "interop",
  handlers: "handlers",
  parties: "parties",
  options: "opt-list",
};

const SUB_PREFIX: Record<{ subId: string; sub: "system" | "mobile" | "interop" | "handlers" }["sub"], string> = {
  system: "sub-sys",
  mobile: "sub-mobile",
  interop: "sub-interop",
  handlers: "sub-handlers",
};

/** 会签子步骤里控件的锚点 id(只取决于子步骤自身,不依赖所属步骤) */
export function subAnchorId(subId: string, sub: "system" | "mobile" | "interop" | "handlers"): string {
  return `${SUB_PREFIX[sub]}-${subId}`;
}

/** 判断节点某情况名称输入框的锚点 id(只取决于情况自身,不依赖所属节点) */
export function optionAnchorId(optionId: string): string {
  return `opt-label-${optionId}`;
}

/** 缺失项对应控件的 DOM id:各控件渲染时挂上,提示条按它定位 */
export function issueAnchorId(stepId: string, field: IssueField): string {
  if (typeof field === "string") return `${FIELD_PREFIX[field]}-${stepId}`;
  if ("anchorId" in field) return field.anchorId; // 判断分支内步骤的控件,锚点已随分支步骤生成
  if ("opt" in field) return optionAnchorId(field.optionId);
  return subAnchorId(field.subId, field.sub);
}

/**
 * 跳到某个缺失项:滚到对应控件、把焦点放进输入框(没有输入框时退而取第一个按钮),并闪一下标出位置。
 * 延迟一拍再执行,等弹层先关闭(body 的 overflow 恢复后滚动才生效)。
 */
export function focusAnchor(id: string | null) {
  if (!id) return;
  window.setTimeout(() => {
    const el = document.getElementById(id);
    if (!el) return;
    // 直接滚到位(不用平滑滚动):承接页这类边加载边撑高的页面,平滑滚动会被后面的布局变化打断,目标会停在首屏之外
    el.scrollIntoView({ behavior: "instant", block: "center" });
    window.setTimeout(() => el.scrollIntoView({ behavior: "instant", block: "center" }), 500);
    const control = el.matches("input,select,textarea")
      ? el
      : el.querySelector<HTMLElement>("input,select,textarea") ?? el.querySelector<HTMLElement>("button");
    control?.focus({ preventScroll: true });
    el.classList.remove("flash-target");
    void el.offsetWidth; // 重新触发动画
    el.classList.add("flash-target");
    window.setTimeout(() => el.classList.remove("flash-target"), 1600);
  }, 80);
}

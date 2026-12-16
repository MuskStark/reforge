import type { Health, Progress, ProgressState, ProgressUnit } from "@/lib/types";
import { mdDate } from "@/lib/labels";

/**
 * 推进监控的纯函数:健康度建议、待办行的说明与按钮、跳转位置。
 * 不发请求、不含界面;工作台、项目概览与简报弹层共用,保证说法一致。
 * 文案一律大白话:不出现百分比、术语与预期天数,每行最多一颗按钮。
 */

/** 要留意的三种状态:没动静 / 已超期 / 卡住了(列表筛选的 attention 同一口径) */
export const isAttention = (state: ProgressState) => state === "stall" || state === "late" || state === "block";

/** 「要留意」的项目:没动静 + 已超期 + 卡住了 */
export const isAttentionProject = (p: { status: string; progress?: { state: ProgressState } | null }) =>
  p.status === "active" && !!p.progress && isAttention(p.progress.state);

/** 写简报时系统建议的健康度:已超期且拖得比平时久 → 问题很大;已超期或没动静 → 有点风险;其余 → 一切顺利 */
export function suggestHealth(p: Pick<Progress, "state" | "stalledDays" | "expectedDays">): Health {
  if (p.state === "late") return p.stalledDays >= p.expectedDays ? "off_track" : "at_risk";
  if (p.state === "stall") return "at_risk";
  return "on_track";
}

/** 一行待办的按钮动词;action 为空就不放按钮 */
export function unitButtonLabel(action: ProgressUnit["action"]): string {
  switch (action) {
    case "write":
      return "去写";
    case "remind":
      return "提醒一下";
    case "takeover":
      return "我自己来写";
    case "confirm":
      return "确认";
    case "view":
      return "去看看";
    default:
      return "";
  }
}

/** 一行待办的说明(wait=交给他几天;late=本来哪天要写完;stall/todo=几天没写;block=卡住了) */
export function unitNote(u: Pick<ProgressUnit, "state" | "days" | "dueDate">): string {
  switch (u.state) {
    case "wait":
      return u.days > 0 ? `交给他 ${u.days} 天了` : "在等他";
    case "late":
      return u.dueDate ? `本来 ${mdDate(u.dueDate)} 要写完` : u.days > 0 ? `晚了 ${u.days} 天` : "已经超期";
    case "stall":
    case "todo":
      return u.days > 0 ? `${u.days} 天没写了` : "还没开始写";
    case "block":
      return "卡住了";
    default:
      return "";
  }
}

/** 这件待办在项目工作区里落在哪个标签 */
export function unitTab(u: Pick<ProgressUnit, "kind" | "line" | "nodeKey">): "intake" | "plan" | "review" | "ledger" {
  if (u.kind === "item") return "plan";
  if (u.kind === "review") return "review";
  // 台账模式的推进单元就是节点本体,等 PMO 最终确认也是台账页的最终确认面板
  if (u.kind === "ledger" || u.kind === "confirm") return "ledger";
  // 节点原因、整体方案、技术支持与终审都在「承接」标签里
  return "intake";
}

/** 直达这件待办的地址;节点带 node / line 参数,打开后滚到并聚焦原因输入框 */
export function unitHref(projectId: string, u: Pick<ProgressUnit, "kind" | "line" | "nodeKey">): string {
  const tab = unitTab(u);
  // 台账节点直达项目页节点台账的那一行(有冒号,必须编码)
  if (tab === "ledger") return `/projects/${projectId}?tab=ledger${u.nodeKey ? `&node=${encodeURIComponent(u.nodeKey)}` : ""}`;
  if (tab === "intake" && u.nodeKey && u.line) return `/projects/${projectId}?tab=intake&node=${encodeURIComponent(u.nodeKey)}&line=${encodeURIComponent(u.line)}`;
  return `/projects/${projectId}?tab=${tab}`;
}

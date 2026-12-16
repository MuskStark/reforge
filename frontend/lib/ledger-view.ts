import type { LedgerGrade, LedgerNode, LedgerSummary, ProjectView } from "@/lib/types";

/**
 * 节点台账(2026-12-16 流程重设计)在列表、工作台、总览与后台用到的视图类型与纯函数。
 * 台账主体类型(LedgerSummary / LedgerView / LedgerNode / LedgerGrade)在 lib/types.ts;
 * 这里只补大屏 / 总览与后台设置那一侧的类型,以及列表 / 工作台共用的几句人话。
 * 不发请求、不含界面;字段与 backend/ledger.go / overview.go 的 JSON 一一对应。
 *
 * 判定新旧项目唯一依据:列表接口里 `progress.ledger` 只有台账项目(已进入推进中)才带——
 * 存量项目(模板快照还有多个阶段或关卡)没有这个字段,界面完全照旧。
 */

/** 大屏 / 总览里「要盯的节点」卡片(GET /api/overview?full=1 的 ledger.nodes[]) */
export interface LedgerNodeCardData {
  projectId: string;
  projectName: string;
  nodeKey: string;
  name: string;
  line: string;
  impl: string;
  state: string;
  stateLabel: string;
  grade: LedgerGrade | string;
  gradeLabel: string;
  overdueDays: number;
  remainDays: number;
  dueDate: string;
  waitingOn: string; // 现在等谁(显示名或岗位名)
}

/** 大屏 / 总览里每条台账流程的进度行(GET /api/overview?full=1 的 ledger.rows[]) */
export interface LedgerProjectRowData {
  projectId: string;
  projectName: string;
  pm: string;
  phase: "running" | "confirm"; // 只收已进入推进中与待确认的;还在分析中的台账项目不在 rows 里
  total: number;
  done: number;
  overdue: number;
  maxOverdueDays: number;
  dueSoon: number;
  awaitingPm: number;
  stalledDays: number; // 项目「几天没动」,与列表接口的 progress.stalledDays 同一口径
}

/** GET /api/overview?full=1 里新增的 ledger 节(其余 Overview 字段见 lib/types.ts) */
export interface LedgerOverviewData {
  projects: number; // 台账模式在办项目数
  nodes: LedgerNodeCardData[];
  rows: LedgerProjectRowData[];
}

/** 后台「逾期分级设置」(GET/PUT /api/admin/settings,仅管理员) */
export interface LedgerThresholdSettings {
  ledgerDueSoonDays: number;
  ledgerOverdue1Days: number;
  ledgerOverdue2Days: number;
  ledgerOverdue3Days: number;
}

/* ---- 判定与取数 ---- */

/**
 * 这个项目是不是台账模式:列表接口里 progress.ledger 只有台账项目(已进入推进中)才带。
 * 存量项目没有这个字段——这正是「存量项目完全不变」的判定依据。
 */
export function ledgerOf(p: Pick<ProjectView, "progress">): LedgerSummary | undefined {
  const led = (p.progress as { ledger?: LedgerSummary | null } | null | undefined)?.ledger;
  return led && typeof led.total === "number" && led.total > 0 ? led : undefined;
}

/** 台账项目是否正在等 PMO 最终确认(全部节点处理完后的那一次) */
export const ledgerConfirming = (p: Pick<ProjectView, "completionStatus">): boolean => p.completionStatus === "pending";

/** 逾期节点合计(一 / 二 / 三级) */
export const ledgerOverdueCount = (led: LedgerSummary): number => led.overdue1 + led.overdue2 + led.overdue3;

/** 一份摘要里最严重的逾期分级(总览「状态」列与大屏用;阈值改过后仍按节点自带分级算) */
export function worstOverdueGrade(led: LedgerSummary): "overdue_3" | "overdue_2" | "overdue_1" | "" {
  if (led.overdue3 > 0) return "overdue_3";
  if (led.overdue2 > 0) return "overdue_2";
  if (led.overdue1 > 0) return "overdue_1";
  return "";
}

/** 一组节点里最严重的分级(节点自带 grade,小者更严重;空数组返回空串) */
export function worstGradeOfNodes(nodes: Pick<LedgerNode, "grade">[]): LedgerGrade | string {
  const rank: Record<string, number> = { overdue_3: 0, overdue_2: 1, overdue_1: 2, due_soon: 3, normal: 4, not_started: 5, none: 6 };
  let worst: LedgerGrade | string = "";
  let r = 99;
  for (const n of nodes) {
    const v = rank[n.grade] ?? 99;
    if (v < r) {
      r = v;
      worst = n.grade;
    }
  }
  return worst;
}

/**
 * 台账项目卡片 / 工作台行用的那句系统自动汇总(进度由节点状态算出来,没有人工汇报):
 * 「已解决 3 / 共 8 · 逾期 2 个节点，最长 7 天」;等 PMO 最终确认与等 PM 确认单独点出。
 */
export function ledgerSummaryLine(led: LedgerSummary, confirming = false): string {
  if (confirming) {
    return `全部 ${led.total} 个节点已处理完 · 等 PMO 最终确认`;
  }
  const parts: string[] = [`已解决 ${led.done} / 共 ${led.total}`];
  const overdue = ledgerOverdueCount(led);
  if (overdue > 0) parts.push(`逾期 ${overdue} 个节点，最长 ${led.maxOverdueDays} 天`);
  if (led.awaitingPm > 0) parts.push(`等 PM 确认 ${led.awaitingPm} 个`);
  if (overdue === 0 && led.awaitingPm === 0 && led.dueSoon > 0) parts.push(`临期 ${led.dueSoon} 个`);
  if (overdue === 0 && led.awaitingPm === 0 && led.dueSoon === 0 && led.notStart > 0) parts.push(`待启动 ${led.notStart} 个`);
  return parts.join(" · ");
}

/** 节点一行话:卡片 / 工作台节点行的次要信息(开发中 · 逾期 4 天 / 推进中 · 还剩 3 天) */
export function ledgerNodeLine(n: Pick<LedgerNode, "stateLabel" | "grade" | "overdueDays" | "remainDays">): string {
  if (n.grade === "overdue_1" || n.grade === "overdue_2" || n.grade === "overdue_3") {
    return `${n.stateLabel} · 逾期 ${n.overdueDays} 天`;
  }
  if (n.grade === "due_soon") return `${n.stateLabel} · 还剩 ${n.remainDays} 天`;
  return n.stateLabel;
}

/** 直达项目页节点台账;nodeKey 里有冒号,必须 encodeURIComponent(与项目页约定:tab=ledger[&node=]) */
export function ledgerHref(projectId: string, nodeKey?: string): string {
  const base = `/projects/${projectId}?tab=ledger`;
  return nodeKey ? `${base}&node=${encodeURIComponent(nodeKey)}` : base;
}

/** 工作台拉取一份台账视图后,「等我确认 / 等我推进」两类节点行(纯函数,便于两边口径一致) */
export interface LedgerTodoRow {
  projectId: string;
  projectName: string;
  nodeKey: string;
  name: string;
  impl: string;
  implLabel: string;
  state: string;
  stateLabel: string;
  grade: LedgerGrade | string;
  gradeLabel: string;
  overdueDays: number;
  remainDays: number;
  dueDate: string;
  waitingOn: string;
  /** 已解决待确认 / 已移交测试:等 PM 一方确认 */
  confirm: boolean;
}

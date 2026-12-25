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

/** 矩阵墙上的一格(2026-12-17 二次重做;2026-12-23 起带停留天数):状态 + 结束日分级 + 天数 */
export interface LedgerCellData {
  state: string;
  grade: string;
  /** 停留天数,含义看 daysKind;推不出为 -1(旧后端不带,undefined 兜底) */
  days?: number;
  /** state = 还没办结,在当前状态已停 N 天;done = 从上台账到办结共 N 天;"" / undefined = 推不出 */
  daysKind?: string;
}

/**
 * 大屏矩阵墙的一行(2026-12-23 扩充):每条在途台账流程一条,六步(待初析 → 待 PMO 确认)都在内,
 * 已完成 / 已搁置 / 已取消不上墙。分析中的流程还没有台账,cells 为空,墙上以步骤牌代替节点格。
 */
export interface LedgerFlowRowData {
  projectId: string;
  projectName: string;
  pm: string;
  /** triage | assign | verify | motion | advance | assess | running | confirm */
  step: string;
  stepLabel: string;
  /** 在当前这一步已经停了几天;起点缺失为 -1(墙上不显示数字) */
  stepDays: number;
  /** 在「推进中」这一步总共几天:推进中 = 到现在,待确认 = 从进入到转待确认;其余 -1 */
  runDays: number;
  /** 问题节点数(分析中 = 诊断数;推进后 = 台账全部节点) */
  total: number;
  done: number;
  overdue: number;
  /** 逾期一级 / 二级 / 三级的节点数(排序用;旧后端不带,undefined 兜底) */
  overdue1?: number;
  overdue2?: number;
  overdue3?: number;
  dueSoon: number;
  awaitingPm: number;
  maxOverdueDays: number;
  /** 最紧的在办节点还剩几天(没有计时中的为 -1) */
  minRemainDays: number;
  /** 全部节点的格(含已办结,带停留天数);分析中的流程为空数组 */
  cells: LedgerCellData[];
}

/** 大屏 / 总览里每条台账流程的进度行(GET /api/overview?full=1 的 ledger.rows[];PMO 进度总览用) */
export interface LedgerProjectRowData {
  projectId: string;
  projectName: string;
  pm: string;
  phase: "running" | "confirm" | "motion"; // 只收已进入推进中与待确认的(优化线动议完成也在确认里);还在分析中的台账项目不在 rows 里
  total: number;
  done: number;
  overdue: number;
  /** 逾期一级 / 二级 / 三级的节点数(矩阵排序用;旧后端不带,undefined 兜底) */
  overdue1?: number;
  overdue2?: number;
  overdue3?: number;
  maxOverdueDays: number;
  dueSoon: number;
  awaitingPm: number;
  stalledDays: number; // 项目「几天没动」,与列表接口的 progress.stalledDays 同一口径
  /** 最紧的在办节点还剩几天(计时中的;没有时为 -1)。旧后端不带,用 undefined 兜底 */
  minRemainDays?: number;
  /** 全部节点的矩阵格(含已了结;旧后端不带) */
  cells?: LedgerCellData[];
}

/** 大屏状态轨上的一步(2026-12-17 大屏重做):「N 条流程 · M 个任务」 */
export interface LedgerStepCountData {
  step: "triage" | "assign" | "verify" | "motion" | "advance" | "assess" | "running" | "confirm" | "done" | string;
  label: string;
  flows: number;
  /** 任务按问题节点算:分析中的按诊断数计,推进中的按全部节点计,待确认与已完成的按已处理完计 */
  tasks: number;
}

/**
 * 状态轨的固定顺序与中文名(后端 ledger.steps 缺这份字段时,大屏按全 0 兜底)。
 * 2026-12-25 起新流程加两步:「PM 核实中」排在待指派之后;「流程优化中」是优化线
 * 停的那一步(与 PM 分析 / CTO 评估是同一位置的另一种走法,排在它前面贴着核实)。
 */
export const LEDGER_STEPS: LedgerStepCountData[] = [
  { step: "triage", label: "待初析", flows: 0, tasks: 0 },
  { step: "assign", label: "待指派", flows: 0, tasks: 0 },
  { step: "verify", label: "PM 核实中", flows: 0, tasks: 0 },
  { step: "motion", label: "流程优化中", flows: 0, tasks: 0 },
  { step: "advance", label: "PM 分析中", flows: 0, tasks: 0 },
  { step: "assess", label: "CTO 评估中", flows: 0, tasks: 0 },
  { step: "running", label: "推进中", flows: 0, tasks: 0 },
  { step: "confirm", label: "待 PMO 确认", flows: 0, tasks: 0 },
  { step: "done", label: "已完成", flows: 0, tasks: 0 },
];

/** 推进中流程的节点按台账状态的一格(合计 = 状态轨「推进中」那一步的任务数) */
export interface LedgerNodeStateCountData {
  state: string;
  label: string;
  count: number;
}

/** 大屏 PM 负载的一行:主负责 PM 或「整体交给 BH 管理」的代管人,按人头 */
export interface LedgerPmRowData {
  userId: string;
  name: string;
  /** 在途(未完成)且记在 TA 名下的流程数,分析中的也算 */
  flows: number;
  /** 在办节点 = 已进入推进中的流程里还没关闭 / 上线 / 暂不上线的节点 */
  activeNodes: number;
  overdueNodes: number;
  confirmNodes: number;
  /** 最紧在办节点还剩几天(没有计时中的为 -1);最久逾期天数(无逾期为 0)。旧后端不带,undefined 兜底 */
  minRemainDays?: number;
  maxOverdueDays?: number;
}

/** GET /api/overview?full=1 里新增的 ledger 节(其余 Overview 字段见 lib/types.ts) */
export interface LedgerOverviewData {
  projects: number; // 台账模式在办项目数
  /** 状态轨(七步各「N 条流程 · M 个任务」)。旧后端不带,大屏按全 0 兜底 */
  steps?: LedgerStepCountData[];
  /** 推进中流程的节点按台账状态拆分(合计 = 推进中的任务数)。旧后端不带 */
  nodeStates?: LedgerNodeStateCountData[];
  nodes: LedgerNodeCardData[];
  rows: LedgerProjectRowData[];
  /** 大屏矩阵墙的行(2026-12-23):全部在途流程一条,带所在步与停留天数。旧后端不带,undefined 兜底 */
  flows?: LedgerFlowRowData[];
  /** PM 负载(含代管人,按人头,从重到轻)。旧后端不带 */
  pmLoad?: LedgerPmRowData[];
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

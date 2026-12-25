import type { LedgerView, PendingReview, ProjectView, WorkItem } from "@/lib/types";
import { dueInfo } from "@/lib/labels";
import { isAttentionProject } from "@/lib/progress";
import { ledgerConfirming, ledgerOf, type LedgerTodoRow } from "@/lib/ledger-view";

/** 需要关注的排序:越要紧越靠前 */
const RISK_RANK: Record<string, number> = { late: 5, block: 4, stall: 3, wait: 2, ok: 0 };
import { needsMyFinal, needsMyTriage } from "@/lib/intake";

/**
 * 工作台的内容:把"我要做的事"归成几类,外加右栏的项目与风险。
 * 工作台页面和外壳(侧栏「工作台」后的数字)都从这里算,保证两处的口径一致。
 *
 *   待我评审      我是当前关卡的评审人,且有等我决定的评审(含 CTO 的技术可行性评估;管理员不再因为身份看到全部评审)
 *   待我初析指派  PMO 岗位:新流程还没有 PM,等初级分析与指派(管理员不再被当成这里的经办人,2026-12-23)
 *   待我核实流程  PM 一方:新流程停在「PM 核实流程」,等标分行自定义节点并定线(2026-12-25 起)
 *   流程优化      PM 一方:优化线项目——没登记动议的催登记,登记了的催上报进度(已交 PMO 确认的不算)
 *   待我终审      PMO 岗位:技术可行性评估已通过,等终审(台账模式没有终审,不出现)
 *   待我最终确认  PMO 岗位:台账项目全部节点处理完,或优化线动议上报完成,等最终确认(通过 / 退回)
 *   今天要做的    仅 PM:我负责的项目里已超期 / 还没做(等我动手)/ 没动静 / 在等别人的,按状态分组(推进摘要)
 *   我的任务      所有人:分配给我的未完成任务
 *   台账的流程行  PM / BH / CTO:「等我确认的流程」「等我推进的流程」由工作台页面按 ledgerTodoRows 从各项目的
 *                 台账视图里算出节点(节点只有台账里有),再用 groupLedgerRows 按流程归并——待办一律以流程为单位,
 *                 一个流程一行(2026-12-17 用户要求:逐节点各占一行时,收到的人分不清是哪条流程的事)
 */

  /** 「今天要做的」的四组:已超期(卡住了的并进这组)/ 还没做 / 没动静 / 在等别人;顺序即要紧程度 */
export interface TodayModel {
  stall: ProjectView[];
  late: ProjectView[];
  /** 还没做:轮到我动手、还没拖到「没动静」的(刚接手时都在这组;台账项目的节点另由节点行负责) */
  todo: ProjectView[];
  wait: ProjectView[];
  /** 已超期组里卡住了几件(组头点出「有 N 件事卡住了」) */
  blocked: number;
  /** 三组合计(侧栏「工作台」后的数字里,推进占的就是这个数) */
  total: number;
}

export interface WorkbenchModel {
  review: PendingReview[];
  assign: ProjectView[];
  final: ProjectView[];
  /** 待我核实流程:新流程停在「PM 核实流程」环节(PM 一方;2026-12-25 起) */
  verify: ProjectView[];
  /** 流程优化:优化线项目在 PM 手上——没登记动议的催登记,登记了的催上报进度(已交 PMO 确认的不算) */
  motion: ProjectView[];
  /** 待我最终确认:台账项目全部节点处理完,系统自动提交,等 PMO 通过 / 退回 */
  ledgerConfirm: ProjectView[];
  /** 待我核准完成:PM 发起了完成申请,等 PMO 通过/退回(存量项目) */
  completeReq: ProjectView[];
  /** 今天要做的(PM):没动静 / 已超期 / 在等别人 */
  today: TodayModel;
  /** 都顺利的项目:默认收起成一句「其他 N 个项目都顺利,不用管」 */
  smooth: ProjectView[];
  tasks: WorkItem[];
  /** 需要关注:有风险 / 逾期 / 阻塞的在途项目 */
  risky: ProjectView[];
  /** 右栏的项目:管理员与 CTO 看全部在途,其他人看自己参与(负责的排前) */
  mine: ProjectView[];
  /** 我提交的需求:按项目 created_by(收集表提交时写入)过滤,含已结束的——提交人关心整条流程走到哪了 */
  submitted: ProjectView[];
  /** 管理员 / CTO:看全局 */
  oversee: boolean;
  /** 我是某个在途项目被交给管理的 BH:这些项目按 PM 的口径进「今天要做的」与「需要关注」 */
  manages: boolean;
  /** 各组合计 */
  total: number;
  /** 其中已经拖了的:等了 3 天以上的评审、逾期的任务与已超期的项目 */
  urgent: number;
}

/** 这个项目是不是"我"负责(PM)的;整体交给 BH 管理时,被交到的 BH 也算 */
export const iAmPM = (userId: string, p: ProjectView) => p.can.isPM || p.can.isManager || p.members.some((m) => m.userId === userId && m.role === "pm");

/** 提交人的改单窗口:自己提交的需求还没被处理(承接环节停在"等待初级分析"、项目在进行中)时可以自行修改。
 * 判据只用现成字段,与服务端 followup.go 的 submitterMayEdit 同口径;窗口关闭后入口随之消失。 */
export const canEditSubmission = (userId: string, p: ProjectView) =>
  p.createdBy === userId && p.status === "active" && p.intake?.phase === "triage";

export const isRisky = (p: ProjectView) =>
  p.status === "active" && (p.health !== "on_track" || p.stats.overdue > 0 || p.stats.blocked > 0);

/** 项目当前阶段(或整项目)的目标日期是否已经过了 */
export const isStageOverdue = (p: ProjectView) => Boolean(dueInfo(p.stages[p.currentStage - 1]?.dueDate)?.overdue || dueInfo(p.dueDate)?.overdue);

/** 「逾期 N 项 · 阻塞 N 项」这样的原因说明 */
export function riskWhy(p: ProjectView): string {
  return [p.stats.overdue ? `逾期 ${p.stats.overdue} 项` : "", p.stats.blocked ? `阻塞 ${p.stats.blocked} 项` : "", !p.stats.overdue && !p.stats.blocked && isStageOverdue(p) ? "阶段已过截止日" : ""]
    .filter(Boolean)
    .join(" · ");
}

export function computeWorkbench(me: { id: string; role: string; jobRole: string }, projects: ProjectView[], reviews: PendingReview[], tasks: WorkItem[]): WorkbenchModel {
  // PMO 与管理员、CTO 一样看全局:岗位就是全局的
  const oversee = me.role === "admin" || me.jobRole === "cto" || me.jobRole === "viewer";
  const myId = me.id;
  const ofMine = (p: ProjectView) => iAmPM(myId, p) || p.members.some((m) => m.userId === myId);

  const active = projects.filter((p) => p.status === "active");

  // 初析、指派与终审是 PMO 的职责(2026-12-23 用户定的:管理员不因为身份被当成流程节点的经办人,
  // 这些待办不再给管理员;管理员仍可在项目里直接改数据,按钮与权限不动)
  const isPMO = me.jobRole === "viewer";
  const assign = isPMO ? active.filter((p) => p.can.assign && needsMyTriage(p, me)) : [];
  // 待我终审只属于存量项目:台账项目没有终审(全部节点处理完走「待我最终确认」)
  const final = isPMO ? active.filter((p) => !ledgerOf(p) && needsMyFinal(p, me)) : [];
  // 待我最终确认:台账项目全部节点处理完,系统自动提交,等 PMO 通过 / 退回;
  // 优化线动议上报完成后走同一个完成机制——上报完成那一刻 phase 还是 motion,
  // 系统自动确认后变成 confirm(progress.ledger 始终没有,靠 intake 摘要识别),同样在这里
  const ledgerConfirm = isPMO
    ? active.filter((p) => {
        if (!ledgerConfirming(p) || !p.can.assign) return false;
        if (ledgerOf(p)) return true;
        const ph = p.intake?.phase;
        return ph === "motion" || ph === "confirm";
      })
    : [];
  // 新流程的两组 PM 待办(2026-12-25 起):判据只用列表摘要里的 phase——
  // verify / motion 两个环节只有新流程项目会出现,不需要逐项目拉承接详情;代管项目的 BH 按 PM 口径算
  const pmSide = me.jobRole === "pm" || active.some((p) => p.can.isManager);
  const verify = pmSide ? active.filter((p) => p.intake?.phase === "verify" && iAmPM(myId, p)) : [];
  const motion = pmSide
    ? active.filter((p) => p.intake?.phase === "motion" && p.completionStatus !== "pending" && iAmPM(myId, p))
    : [];
  // 完成核准(存量七阶段项目):PM 申请标记完成后,到这里通过/退回。
  // 台账项目(已进推进中,progress.ledger 存在)与动议线(phase motion / 动议确认后的 confirm,
  // 都没有 progress.ledger)的完成都走「待我最终确认」,不在这里重复出现
  const completeReq = isPMO
    ? active.filter((p) => {
        if (ledgerOf(p) || !ledgerConfirming(p) || !p.can.assign) return false;
        const ph = p.intake?.phase;
        return ph !== "motion" && ph !== "confirm";
      })
      .sort((a, b) => (a.completionRequestedAt ?? "").localeCompare(b.completionRequestedAt ?? ""))
    : [];

  // 今天要做的(PM):按推进摘要的状态分组;接口默认排序已是「要紧的在前」,这里只分组、不再重排。
  // 卡住了的并进「已超期」组,行内点出;都顺利的收起来,不占地方。
  // 整体被交给 BH 管理的人不在 PM 岗位上,但代管的这些项目同样要 TA 推进,按 PM 的口径纳入
  const manages = active.some((p) => p.can.isManager);
  const pmActive = me.jobRole === "pm" || manages ? active.filter((p) => iAmPM(myId, p)) : [];
  const stateOf = (p: ProjectView) => p.progress?.state ?? "ok";
  // 新流程的两个环节不进「今天要做的」:核实的在「待我核实流程」,动议的在「流程优化」——
  // 重复出现还会把人引到还写不了的原因上(核实之前原因写不了)。等 PMO 最终确认的在等别人,照旧
  const inNewFlowPhase = (p: ProjectView) => {
    const ph = p.intake?.phase;
    return ph === "verify" || (ph === "motion" && !ledgerConfirming(p));
  };
  // 「还没做」:项目级状态还是顺利,但摘要有等我动手的事。刚被指派时就是这样——不算进来的话,
  // 项目会被收进「都顺利,不用管」,PM 就漏掉了。台账项目的推进单元是节点,另由节点行负责
  const todo = (p: ProjectView) => !ledgerOf(p) && !inNewFlowPhase(p) && stateOf(p) === "ok" && (p.progress?.mine ?? 0) > 0;
  const today: TodayModel = {
    stall: pmActive.filter((p) => stateOf(p) === "stall" && !inNewFlowPhase(p)),
    late: pmActive.filter((p) => (stateOf(p) === "late" || stateOf(p) === "block") && !inNewFlowPhase(p)),
    todo: pmActive.filter(todo),
    wait: pmActive.filter((p) => stateOf(p) === "wait" && !inNewFlowPhase(p)),
    blocked: pmActive.filter((p) => stateOf(p) === "block" && !inNewFlowPhase(p)).length,
    total: 0,
  };
  today.total = today.stall.length + today.late.length + today.todo.length + today.wait.length;
  // 都顺利(包括暂时没有摘要的):默认收起;新流程两个环节有自己的分组,不在这里
  const smooth = pmActive.filter(
    (p) => !inNewFlowPhase(p) && !today.stall.includes(p) && !today.late.includes(p) && !today.todo.includes(p) && !today.wait.includes(p),
  );

  // 每组都把最该先做的排在最前:清单默认只露前三条,排在前面的必须是最要紧的
  // 任务:逾期 → 阻塞 → 快到期 → 没有截止日 → 还早;同档按截止日
  const taskRank = (t: WorkItem) => {
    const d = dueInfo(t.dueDate);
    if (d?.overdue) return 0;
    if (t.status === "blocked") return 1;
    if (d?.soon) return 2;
    return d ? 4 : 3;
  };
  const openTasks = tasks
    .filter((t) => t.status !== "done" && t.status !== "cancelled")
    .sort((a, b) => taskRank(a) - taskRank(b) || (a.dueDate || "9999").localeCompare(b.dueDate || "9999"));
  // 评审:等得久的在前;待初析:提交得早的在前;待终审:等得久的在前
  const orderedReviews = [...reviews].sort((a, b) => b.waitingDays - a.waitingDays);
  const orderedAssign = [...assign].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const orderedFinal = [...final].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));

  // 需要关注:推进状态不顺利的(没动静 / 已超期 / 卡住了 / 在等别人)优先,其次是健康度、逾期与阻塞;
  // 要紧的排前面,同档按几天没动降序。代管项目的 BH 与 PM 同口径,只看自己在管的
  const riskyAll = active.filter((p) => isRisky(p) || isAttentionProject(p) || stateOf(p) === "wait");
  const risky = (oversee ? riskyAll : me.jobRole === "pm" || manages ? riskyAll.filter((p) => iAmPM(myId, p)) : []).sort(
    (a, b) => RISK_RANK[stateOf(b)] - RISK_RANK[stateOf(a)] || b.progress?.stalledDays - a.progress?.stalledDays,
  );

  // 参与的项目:我负责的排前面,其余按最近更新排
  const mine = oversee
    ? [...active].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    : projects
        .filter((p) => p.status !== "cancelled" && ofMine(p))
        .sort((a, b) => Number(iAmPM(myId, b)) - Number(iAmPM(myId, a)) || b.updatedAt.localeCompare(a.updatedAt));

  // 我提交的需求:最近有动静的排前面
  const submitted = projects
    .filter((p) => p.createdBy === myId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const urgent =
    orderedReviews.filter((r) => r.waitingDays >= 3).length +
    openTasks.filter((t) => dueInfo(t.dueDate)?.overdue).length +
    today.late.length +
    orderedAssign.filter((p) => Date.now() - new Date(p.createdAt).getTime() >= 3 * 86_400_000).length;

  return {
    review: orderedReviews,
    assign: orderedAssign,
    final: orderedFinal,
    verify,
    motion,
    ledgerConfirm,
    completeReq,
    today,
    smooth,
    tasks: openTasks,
    risky,
    mine,
    submitted,
    oversee,
    manages,
    total:
      orderedReviews.length +
      orderedAssign.length +
      orderedFinal.length +
      verify.length +
      motion.length +
      ledgerConfirm.length +
      today.total +
      openTasks.length +
      completeReq.length,
    urgent,
  };
}

/* ---- 台账的节点行(工作台页面用;节点数据只在各项目的台账视图里) ---- */

/** 工作台上「等我推进 / 等我确认」按流程归并后的一行:待办以流程为单位,不逐节点各占一行 */
export interface LedgerProjectGroup {
  projectId: string;
  projectName: string;
  /** 这个流程里等我处理的节点,已按要紧程度排好 */
  rows: LedgerTodoRow[];
}

export const isOverdueGrade = (r: Pick<LedgerTodoRow, "grade">) => r.grade === "overdue_1" || r.grade === "overdue_2" || r.grade === "overdue_3";

/** 节点行按流程归并(同一流程的保持原有要紧顺序),流程之间也按最要紧的排 */
export function groupLedgerRows(rows: LedgerTodoRow[]): LedgerProjectGroup[] {
  const map = new Map<string, LedgerProjectGroup>();
  for (const r of rows) {
    const g = map.get(r.projectId);
    if (g) g.rows.push(r);
    else map.set(r.projectId, { projectId: r.projectId, projectName: r.projectName, rows: [r] });
  }
  const rank = (g: LedgerProjectGroup) => GRADE_SEVERITY[g.rows[0].grade] ?? 9;
  return [...map.values()].sort((a, b) => rank(a) - rank(b) || b.rows[0].overdueDays - a.rows[0].overdueDays);
}

/** 分级的要紧程度:小者在前(与后端 nodeGradeSeverity 同一份) */
export const GRADE_SEVERITY: Record<string, number> = { overdue_3: 0, overdue_2: 1, overdue_1: 2, due_soon: 3, normal: 4, not_started: 5, none: 6 };

const settledState = (s: string) => s === "closed" || s === "online" || s === "paused_online";

/**
 * 一份台账视图里「等我确认的节点」与「等我推进的节点」:
 *   confirm  已解决待确认 / 已移交测试 —— 等 PM 一方(PM 与被整体交付的 BH)确认;pmSide 时算我的
 *   push     其他在办节点落在我手上:总行节点负责人是我,或没指定负责人由我(PM 一方)兼管;
 *            分行节点在移交测试前由 CTO 岗位排期推进(ctoRole 时算我的)
 * 已关闭 / 已上线 / 暂不上线的不出现。每类里要紧的(逾期久的)在前。
 */
export function ledgerTodoRows(
  p: ProjectView,
  led: Pick<LedgerView, "nodes">,
  me: { id: string; jobRole: string },
  opts: { pmSide: boolean; ctoRole: boolean },
): { confirm: LedgerTodoRow[]; push: LedgerTodoRow[] } {
  const confirm: LedgerTodoRow[] = [];
  const push: LedgerTodoRow[] = [];
  for (const n of led.nodes) {
    if (!n.state || settledState(n.state)) continue;
    const base = {
      projectId: p.id,
      projectName: p.name,
      nodeKey: n.nodeKey,
      name: n.name,
      impl: n.impl,
      implLabel: n.implLabel,
      state: n.state,
      stateLabel: n.stateLabel,
      grade: n.grade,
      gradeLabel: n.gradeLabel,
      overdueDays: n.overdueDays,
      remainDays: n.remainDays,
      dueDate: n.dueDate,
      waitingOn: n.waitingOn,
      confirm: false,
    };
    if (n.state === "resolved" || n.state === "handed_test") {
      if (opts.pmSide) confirm.push({ ...base, confirm: true });
      continue;
    }
    const mine =
      n.ownerId === me.id ||
      (opts.pmSide && n.impl !== "branch" && n.ownerId === "") ||
      (opts.ctoRole && n.ownerId === "" && n.impl === "branch");
    if (mine) push.push(base);
  }
  const byGrade = (a: LedgerTodoRow, b: LedgerTodoRow) =>
    (GRADE_SEVERITY[a.grade] ?? 9) - (GRADE_SEVERITY[b.grade] ?? 9) || b.overdueDays - a.overdueDays || a.dueDate.localeCompare(b.dueDate);
  confirm.sort(byGrade);
  push.sort(byGrade);
  return { confirm, push };
}

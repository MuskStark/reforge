"use client";

/**
 * 工作台(登录后的首页):只回答"我现在要做什么"。
 * 主列是一张按动作分组的清单——待我评审 / 待我初析与指派 / 待我终审 / 待我核准完成 / 今天要做的 / 我的任务,不同的人看到不同的组;
 * 被交由了事的人还有一张「{主负责 PM 名} 请你帮忙的」(GET /api/me/progress,有内容才出现)。
 * 右栏是我提交的需求(有才显示)、我的项目与需要关注的。有内容才成卡,空的收成一行,各组全空显示「都处理完了」。
 * 分组的口径与侧栏上的待办数字共用 lib/workbench.ts。
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { Check, ChevronDown, ChevronRight, ClipboardCheck, FileSignature, Plus, Presentation, Route, Stamp, TriangleAlert, UserPlus, Waypoints, Workflow, Users } from "lucide-react";
import { IconHeartHandshake, IconListCheck } from "@tabler/icons-react";
import { AppShell, PageHead, StateLine, announceTodo } from "@/components/shell/app-shell";
import { MembersDialog } from "@/components/projects/members-dialog";
import { EditProcessModal } from "@/components/followup/edit-process-modal";
import { PendingOnBadge } from "@/components/projects/stage-rail";
import { computeWorkbench, canEditSubmission, groupLedgerRows, iAmPM, isOverdueGrade, ledgerTodoRows, riskWhy, type LedgerProjectGroup } from "@/lib/workbench";
import { inIntakeStage, intakeHref, isIntakeReview } from "@/lib/intake";
import { isAttentionProject, unitHref } from "@/lib/progress";
import { ledgerConfirming, ledgerHref, ledgerOf, ledgerSummaryLine, type LedgerTodoRow } from "@/lib/ledger-view";
import { LedgerGradeChip, ReasonText, StateDot } from "@/components/projects/progress-bits";
import { Rise } from "@/lib/motion";
import { fetchMotion } from "@/components/projects/intake-action";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { FlowProcess, LedgerView, MotionView, MyProgressGroup, PendingReview, ProgressUnit, ProjectView, UserDir, WorkItem } from "@/lib/types";
import { HEALTH_LABEL, ITEM_STATUS_LABEL, MODE_LABEL, PRIORITY_LABEL, PROGRESS_LABEL, STATUS_LABEL, dueInfo, fmtDate, isPastDay, mdDate, priorityClass, progressChipClass, statusClass } from "@/lib/labels";
import { cn } from "@/lib/utils";

/** 每组默认最多显示几行,其余「显示全部」就地展开 */
const FOLD = 3;

const DAY = 86_400_000;
/** 隔了几个自然日:昨晚提交的流程过零点就是「1 天前提交」(按满 24 小时算会一整天都显示「今天提交」) */
const daysAgo = (iso: string) => {
  const at = new Date(iso);
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return Math.max(0, Math.round((midnight.getTime() - new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()) / DAY));
};

/** 「今天提交 / N 天前提交」;等了 3 天以上标红成「已等 N 天」 */
function Wait({ days }: { days: number }) {
  if (days >= 3) return <span className="act-when warn">已等 {days} 天</span>;
  return <span className="act-when">{days === 0 ? "今天提交" : `${days} 天前提交`}</span>;
}

/** 健康度徽章:已偏离用红,有风险用琥珀 */
const healthBadge = (p: ProjectView) => <span className={cn("badge !h-[20px] !px-2 text-[11px]", p.health === "off_track" ? "badge-warn" : "badge-amber")}>{HEALTH_LABEL[p.health]}</span>;

/**
 * 清单里的一组。条目的类型随组走(PendingReview / ProjectView / WorkItem 各不相同),
 * 所以渲染在组内部完成,对外只暴露统一的形状:数量、是否适用、画出前几行或全部。
 */
function group<T>(g: { key: string; icon: LucideIcon; tone: string; title: string; empty: string; items: T[]; keyOf: (item: T) => string; render: (item: T) => React.ReactNode; applies: boolean }) {
  return {
    key: g.key,
    icon: g.icon,
    tone: g.tone,
    title: g.title,
    empty: g.empty,
    applies: g.applies,
    count: g.items.length,
    draw: (all: boolean) =>
      g.items
        .slice(0, all ? g.items.length : FOLD)
        .map((item) => <Fragment key={g.keyOf(item)}>{g.render(item)}</Fragment>),
  };
}

export function Workbench() {
  return <AppShell active="work">{(me) => <WorkbenchBody me={me} />}</AppShell>;
}

function WorkbenchBody({ me }: { me: SessionUser }) {
  const router = useRouter();
  const [projects, setProjects] = useState<ProjectView[] | null>(null);
  const [reviews, setReviews] = useState<PendingReview[]>([]);
  const [tasks, setTasks] = useState<WorkItem[]>([]);
  const [users, setUsers] = useState<UserDir[]>([]);
  /** 别人交给我、还没写完的事(GET /api/me/progress;有内容才成卡) */
  const [helperGroups, setHelperGroups] = useState<MyProgressGroup[]>([]);
  const [assignOf, setAssignOf] = useState<ProjectView | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [reminding, setReminding] = useState(false);
  /** 正在修改的自己提交的流程(未被处理时可以改) */
  const [editing, setEditing] = useState<FlowProcess | null>(null);
  /** 我参与(负责 / 代管 / 成员)的台账项目的台账视图:节点行只有台账里有 */
  const [ledgerViews, setLedgerViews] = useState<Record<string, LedgerView>>({});
  /** 优化线项目的动议视图(逐项目拉,上限 12 条):行文案按「没登记 / 已登记」分岔 */
  const [motionViews, setMotionViews] = useState<Record<string, MotionView>>({});

  const isAdmin = me.role === "admin";
  const isPM = me.jobRole === "pm";
  const isPMO = me.jobRole === "viewer";

  const canAssign = isAdmin || isPMO;
  // 无岗位的纯提交人:右栏只有「我提交的需求」,不参与项目
  const jobless = me.role !== "admin" && !me.jobRole;

  const load = useCallback(async () => {
    try {
      // 用户名单只有能指派 PM 的人(管理员、PMO)打开成员管理时用得上
      const [ps, rv, mine, us, hp] = await Promise.all([
        authFetch<ProjectView[]>("/api/projects", { cache: "no-store" }),
        authFetch<PendingReview[]>("/api/reviews/pending", { cache: "no-store" }),
        authFetch<WorkItem[]>("/api/me/items", { cache: "no-store" }),
        canAssign ? authFetch<UserDir[]>("/api/users", { cache: "no-store" }) : Promise.resolve([] as UserDir[]),
        jobless ? Promise.resolve([] as MyProgressGroup[]) : authFetch<MyProgressGroup[]>("/api/me/progress", { cache: "no-store" }),
      ]);
      setProjects(ps);
      setReviews(rv ?? []);
      setTasks(mine ?? []);
      setUsers(us ?? []);
      setHelperGroups(hp ?? []);
    } catch {
      /* 会话失效由外壳处理 */
    }
  }, [canAssign, jobless]);

  useEffect(() => {
    void load();
  }, [load]);

  // 台账项目的节点只有台账视图里有:把与我相关的(负责 / 代管 / 成员)拉一遍,算「等我推进 / 等我确认」的节点行
  useEffect(() => {
    if (!projects) return;
    const targets = projects
      .filter((p) => p.status === "active" && ledgerOf(p) && (p.can.isPM || p.can.isManager || p.can.manage || p.members.some((m) => m.userId === me.id)))
      .slice(0, 12);
    if (targets.length === 0) {
      setLedgerViews({});
      return;
    }
    let live = true;
    Promise.all(targets.map((t) => authFetch<LedgerView>(`/api/projects/${t.id}/ledger`, { cache: "no-store" }).catch(() => null))).then((views) => {
      if (!live) return;
      const next: Record<string, LedgerView> = {};
      targets.forEach((t, i) => {
        if (views[i]) next[t.id] = views[i] as LedgerView;
      });
      setLedgerViews(next);
    });
    return () => {
      live = false;
    };
  }, [projects, me.id]);

  const model = useMemo(() => (projects ? computeWorkbench(me, projects, reviews, tasks) : null), [me, projects, reviews, tasks]);

  // 优化线项目(在我手上、还没交 PMO 确认)的动议视图:逐项目拉取,算「去登记 / 去上报」的行文案
  useEffect(() => {
    if (!projects) return;
    const targets = projects
      .filter((p) => p.status === "active" && p.intake?.phase === "motion" && p.completionStatus !== "pending" && iAmPM(me.id, p))
      .slice(0, 12);
    if (targets.length === 0) {
      setMotionViews({});
      return;
    }
    let live = true;
    Promise.all(targets.map((t) => fetchMotion(t.id).catch(() => null))).then((views) => {
      if (!live) return;
      const next: Record<string, MotionView> = {};
      targets.forEach((t, i) => {
        if (views[i]) next[t.id] = views[i] as MotionView;
      });
      setMotionViews(next);
    });
    return () => {
      live = false;
    };
  }, [projects, me.id]);

  /** 台账的节点行:等我确认的(PM 一方)与等我推进的(负责人是我 / PM 兼管 / CTO 岗位) */
  const ledgerRows = useMemo(() => {
    const confirm: LedgerTodoRow[] = [];
    const push: LedgerTodoRow[] = [];
    for (const p of projects ?? []) {
      const led = ledgerViews[p.id];
      if (!led) continue;
      const r = ledgerTodoRows(p, led, { id: me.id, jobRole: me.jobRole }, { pmSide: iAmPM(me.id, p), ctoRole: me.jobRole === "cto" });
      confirm.push(...r.confirm);
      push.push(...r.push);
    }
    return { confirm, push };
  }, [projects, ledgerViews, me.id, me.jobRole]);

  // 别人交给我、还没写完的事(按流程归并)
  const handed = (u: ProgressUnit) => !u.done && u.kind === "node" && u.action === "write" && (u.state === "wait" || u.state === "late");
  const helperOpen = helperGroups.map((g) => ({ g, open: g.units.filter(handed) })).filter((x) => x.open.length > 0);
  // 台账上等我推进 / 等我确认的节点按流程归并
  const ledgerPushProjects = groupLedgerRows(ledgerRows.push);
  const ledgerConfirmProjects = groupLedgerRows(ledgerRows.confirm);
  // 待办数字按流程数算(一个流程一件事),与下面各卡的行数一致:
  // BH 手上只有这些事时,工作台也不能显示「都处理完了」
  const helperCount = helperOpen.length;
  const ledgerNodeCount = ledgerPushProjects.length + ledgerConfirmProjects.length;
  // 侧栏「工作台」后面的数字:这里已经算好,直接告诉外壳,外壳不必再请求一遍
  const total = model ? model.total + helperCount + ledgerNodeCount : undefined;
  useEffect(() => {
    if (total != null) announceTodo(total);
  }, [total]);

  // 指派完成后刷新这一个项目
  const refreshOne = useCallback(async () => {
    if (!assignOf) return;
    try {
      const p = await authFetch<ProjectView>(`/api/projects/${assignOf.id}`, { cache: "no-store" });
      setProjects((prev) => (prev ?? []).map((x) => (x.id === p.id ? p : x)));
      setAssignOf(p);
    } catch {
      /* 忽略 */
    }
  }, [assignOf]);

  /**
   * 「提醒一下」:工作台列表没有逐件的清单,先读项目详情,取最要紧的、能提醒的那件(在等别人且催得动),
   * 给它的负责人补发一条通知。没有可提醒的就带人直接去项目里看看。
   */
  const remindOne = useCallback(
    async (p: ProjectView) => {
      if (reminding) return;
      setReminding(true);
      try {
        const d = await authFetch<ProjectView>(`/api/projects/${p.id}`, { cache: "no-store" });
        const unit = (d.progress?.units ?? []).find((u) => (u.state === "wait" || u.state === "late") && u.action === "remind");
        if (!unit) {
          router.push(inIntakeStage(d) ? intakeHref(d) : `/projects/${d.id}?tab=overview`);
          return;
        }
        await authFetch(`/api/projects/${p.id}/progress/remind`, { method: "POST", body: JSON.stringify({ key: unit.key }) });
        toast.success(`已提醒 ${unit.ownerName}`, { description: unit.title });
        await load();
      } catch (e) {
        // 400 时后端给的话(比如对方没法单独提醒)可以直接给人看
        toast.error("提醒没发出去", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请稍后重试" });
      } finally {
        setReminding(false);
      }
    },
    [load, reminding, router],
  );

  if (!model) return <StateLine>加载中…</StateLine>;

  const showRisk = model.oversee || isPM || model.manages;
  const projectOf = (id: string) => projects?.find((p) => p.id === id);
  const stageOf = (p?: ProjectView) => p?.stages[p.currentStage - 1];
  /** 需要关注里的一句话:台账项目用节点自动汇总(不是阶段口径的原因);新流程两个环节用环节自己的话 */
  const whyText = (p: ProjectView) => {
    const ph = p.intake?.phase;
    if (ph === "verify") return "流程图等 PM 核实";
    if (ph === "motion") return "流程优化:提动议 / 上报进度";
    if (ph === "confirm" && !ledgerOf(p)) return ledgerConfirming(p) ? "动议已完成 · 等 PMO 最终确认" : "流程优化中";
    const led = ledgerOf(p);
    if (led) return ledgerSummaryLine(led, ledgerConfirming(p));
    return p.progress && p.progress.state !== "ok" ? p.progress.reason : riskWhy(p) || HEALTH_LABEL[p.health];
  };

  /** 四类行动:顺序固定,人人一样;不适用的组不出现 */
  const groups = [
    group<PendingReview>({
      key: "review",
      icon: FileSignature,
      tone: "indigo",
      title: "待我评审",
      empty: "没有等你评审的关卡",
      items: model.review,
      keyOf: (r) => r.id,
      applies: true,
      render: (r) => {
        // 技术可行性评估(承接阶段的关卡)在「承接」标签里做,其余关卡在「评审」标签里
        const intake = isIntakeReview(r, projectOf(r.projectId));
        const stage = projectOf(r.projectId)?.stages[r.stageSeq - 1];
        const href = `/projects/${r.projectId}?tab=${intake ? "intake" : "review"}`;
        return (
          <div className="act-row">
            <Link href={href} prefetch={false} className="act-main">
              <span className="act-title">{r.projectName}</span>
              <span className="act-meta">
                {intake
                  ? `技术可行性评估（${MODE_LABEL[r.mode]} · 第 ${r.round} 轮）`
                  : `阶段 ${r.stageSeq} · ${stage?.name ?? ""}${stage?.gate && ` · ${stage.gate}`}（${MODE_LABEL[r.mode]} · 第 ${r.round} 轮）`}
                {r.summary ? ` · ${r.summary}` : ""}
              </span>
            </Link>
            <span className="act-tags">
              <span className={cn(priorityClass(r.priority), "!h-[20px] !px-2 text-[11px]")}>{PRIORITY_LABEL[r.priority]}优先</span>
              <Wait days={r.waitingDays} />
            </span>
            <Link href={href} prefetch={false} className="btn-tint">
              {intake ? "去评估" : "去评审"}
            </Link>
          </div>
        );
      },
    }),
    group<ProjectView>({
      key: "assign",
      icon: UserPlus,
      tone: "amber",
      title: "待我初析与指派",
      empty: "没有等你初析指派的流程",
      items: model.assign,
      keyOf: (p) => p.id,
      // PMO 岗位:新流程还没有 PM(管理员不再被当成这里的经办人,2026-12-23)
      applies: isPMO,
      render: (p) => (
        <div className="act-row">
          <Link href={p.intake ? intakeHref(p) : `/projects/${p.id}`} prefetch={false} className="act-main">
            <span className="act-title">{p.name}</span>
            <span className="act-meta">
              {/* 提交人按 created_by 实时解析显示名(用户改名后跟随);存量数据解析不出账号时退回表单里的申报人文字,如实标「申报人」 */}
              {p.createdByName ? `${p.createdByName} 提交 · ` : p.applicant ? `申报人 ${p.applicant} · ` : ""}
              {fmtDate(p.createdAt)}
              {p.intake && ` · 线下节点 ${p.intake.offline} · 系统不互通 ${p.intake.interop} · 无法移动端 ${p.intake.mobile}`}
            </span>
          </Link>
          <span className="act-tags">
            <Wait days={daysAgo(p.createdAt)} />
          </span>
          {p.intake ? (
            // 需求承接的项目:初级分析与指派都在「承接」标签里
            <Link href={intakeHref(p)} prefetch={false} className="btn-tint">
              <Route className="h-3.5 w-3.5" aria-hidden="true" /> {p.intake.triageDone ? "去指派" : "去初析"}
            </Link>
          ) : (
            <button type="button" className="btn-tint" onClick={() => setAssignOf(p)}>
              <UserPlus aria-hidden="true" />
              指派 PM
            </button>
          )}
        </div>
      ),
    }),
    group<ProjectView>({
      key: "verify",
      icon: Workflow,
      tone: "amber",
      title: "待我核实流程",
      empty: "没有等你核实的流程",
      items: model.verify,
      keyOf: (p) => p.id,
      // PM 一方(代管项目的 BH 同口径):新流程停在「PM 核实流程」
      applies: isPM || model.manages,
      render: (p) => (
        <div className="act-row">
          <Link href={intakeHref(p)} prefetch={false} className="act-main">
            <span className="act-title">{p.name}</span>
            <span className="act-meta">流程图等你核实:标出分行自定义的节点,定走科技经办还是流程优化</span>
          </Link>
          <span className="act-tags">
            <Wait days={daysAgo(p.startedAt || p.updatedAt)} />
          </span>
          <Link href={intakeHref(p)} prefetch={false} className="btn-tint">
            去核实
          </Link>
        </div>
      ),
    }),
    group<ProjectView>({
      key: "motion",
      icon: Waypoints,
      tone: "blue",
      title: "流程优化",
      empty: "没有等你跟进的流程优化",
      items: model.motion,
      keyOf: (p) => p.id,
      // PM 一方:没登记动议的催登记,登记了的催上报进度(一个流程一行)
      applies: isPM || model.manages,
      render: (p) => {
        const mv = motionViews[p.id]?.motion ?? null;
        const stale = mv?.stale;
        return (
          <div className="act-row">
            <Link href={intakeHref(p)} prefetch={false} className="act-main">
              <span className="act-title">{p.name}</span>
              <span className="act-meta">
                {mv
                  ? `动议「${mv.name}」${mv.statusLabel || "进行中"} · 动议进度等你上报${stale ? `,已 ${mv.daysSinceUpdate} 天没上报` : ""}`
                  : "还没登记动议:去另一个系统提交流程优化动议,回来登记"}
              </span>
            </Link>
            <span className="act-tags">
              {stale && <span className="act-when warn">已 {mv!.daysSinceUpdate} 天没上报</span>}
            </span>
            <Link href={intakeHref(p)} prefetch={false} className="btn-tint">
              {mv ? "去上报" : "去登记"}
            </Link>
          </div>
        );
      },
    }),
    group<ProjectView>({
      key: "final",
      icon: Stamp,
      tone: "indigo",
      title: "待我终审",
      empty: "没有等你终审的方案",
      items: model.final,
      keyOf: (p) => p.id,
      // PMO 岗位:技术可行性评估已通过、等终审
      applies: isPMO,
      render: (p) => (
        <div className="act-row">
          <Link href={intakeHref(p)} prefetch={false} className="act-main">
            <span className="act-title">{p.name}</span>
            <span className="act-meta">技术可行性评估已通过，整体流程与方案等你终审{p.intake && ` · 待改造节点 ${p.intake.offline + p.intake.interop + p.intake.mobile} 个`}</span>
          </Link>
          <span className="act-tags">
            <span className="badge badge-indigo !h-[20px] !px-2 text-[11px]">PMO 终审</span>
          </span>
          <Link href={intakeHref(p)} prefetch={false} className="btn-tint">
            去终审
          </Link>
        </div>
      ),
    }),
    group<ProjectView>({
      key: "ledgerConfirm",
      icon: Stamp,
      tone: "indigo",
      title: "待我最终确认",
      empty: "没有等你最终确认的流程",
      items: model.ledgerConfirm,
      keyOf: (p) => p.id,
      // PMO 岗位:台账项目全部节点处理完(系统自动提交)或优化线动议上报完成,等最终确认(通过 / 退回)
      applies: isPMO,
      render: (p) => {
        const led = ledgerOf(p);
        // 动议线没有 progress.ledger:上报完成那一刻 phase 还是 motion,自动确认后变 confirm
        const motionDone = !led && !!p.intake && (p.intake.phase === "motion" || p.intake.phase === "confirm");
        return (
          <div className="act-row">
            <Link href={motionDone ? intakeHref(p) : ledgerHref(p.id)} prefetch={false} className="act-main">
              <span className="act-title">{p.name}</span>
              <span className="act-meta">
                {motionDone ? (
                  <>动议已上报「已完成」，等 PMO 最终确认；退回则回到「优化中」</>
                ) : (
                  <>
                    全部 {led?.total ?? 0} 个节点已处理完，等 PMO 最终确认
                    {p.completionRequestedAt && ` · 系统于 ${fmtDate(p.completionRequestedAt)} 自动提交`}
                  </>
                )}
              </span>
            </Link>
            <span className="act-tags">
              <span className="badge badge-indigo !h-[20px] !px-2 text-[11px]">最终确认</span>
            </span>
            <Link href={motionDone ? intakeHref(p) : ledgerHref(p.id)} prefetch={false} className="btn-tint">
              去确认
            </Link>
          </div>
        );
      },
    }),
    group<ProjectView>({
      key: "completeReq",
      icon: ClipboardCheck,
      tone: "green",
      title: "待我核准完成",
      empty: "没有等你核准的完成申请",
      items: model.completeReq,
      keyOf: (p) => p.id,
      // PMO 岗位:PM 申请标记完成,核准后才算完成
      applies: isPMO,
      render: (p) => (
        <div className="act-row">
          <Link href={`/projects/${p.id}?tab=overview`} prefetch={false} className="act-main">
            <span className="act-title">{p.name}</span>
            <span className="act-meta">
              {p.completionRequestedByName ? `${p.completionRequestedByName} 申请完成 · ` : ""}
              {p.completionRequestedAt ? `申请于 ${fmtDate(p.completionRequestedAt)}` : "等待核准"}
            </span>
          </Link>
          <span className="act-tags">
            <span className="badge badge-green !h-[20px] !px-2 text-[11px]">完成核准</span>
          </span>
          <Link href={`/projects/${p.id}?tab=overview`} prefetch={false} className="btn-tint">
            去核准
          </Link>
        </div>
      ),
    }),
    group<WorkItem>({
      key: "tasks",
      icon: ClipboardCheck,
      tone: "plain",
      title: "我的任务",
      empty: "没有分配给你的任务",
      items: model.tasks,
      keyOf: (t) => t.id,
      applies: true,
      render: (t) => {
        const due = dueInfo(t.dueDate);
        const href = `/projects/${t.projectId}?tab=plan&item=${t.id}`;
        return (
          <div className="act-row">
            <Link href={href} prefetch={false} className="act-main">
              <span className="act-title">{t.title}</span>
              <span className="act-meta">
                {t.projectName}
                {t.blockReason && (
                  <>
                    <span className="mx-1.5 text-[color:var(--ink-3)]">·</span>
                    <b className="warn">阻塞：{t.blockReason}</b>
                  </>
                )}
              </span>
            </Link>
            <span className="act-tags">
              <span className={cn("badge !h-[20px] !px-2 text-[11px]", t.status === "blocked" ? "badge-warn" : t.status === "in_progress" ? "badge-blue" : "badge-plain")}>
                {ITEM_STATUS_LABEL[t.status]}
              </span>
              {due && <span className={cn("act-when", due.overdue && "warn")}>{due.label}</span>}
            </span>
            <Link href={href} prefetch={false} className="btn-tint">
              去处理
            </Link>
          </div>
        );
      },
    }),
  ].filter((g) => g.applies);
  const filled = groups.filter((g) => g.count > 0);
  const idle = groups.filter((g) => g.count === 0);

  /** 页头的一句话摘要 */
  const summary = total === 0 ? "现在没有等你处理的事情。" : <>{total} 件事等你处理{model.urgent > 0 && <>，其中 <b className="warn">{model.urgent} 件</b>已经拖了</>}。</>;

  /** 都处理完时的快捷入口,按角色给 */
  const quick = isAdmin
    ? [
        { icon: Workflow, label: "流程定义", href: "/admin/processes" },
        { icon: Users, label: "用户与岗位", href: "/admin/users" },
        { icon: Presentation, label: "数据大屏", href: "/monitor" },
        { icon: Plus, label: "提交流程", href: "/" },
      ]
    : model.oversee
      ? [
          { icon: Waypoints, label: "流程项目", href: "/projects" },
          { icon: Presentation, label: "进度总览", href: "/projects?view=overview" },
          { icon: Presentation, label: "数据大屏", href: "/monitor" },
          { icon: Plus, label: "提交流程", href: "/" },
        ]
      : [
          { icon: Waypoints, label: "流程项目", href: "/projects" },
          { icon: Plus, label: "提交流程", href: "/" },
        ];

  const projRow = (p: ProjectView, trailing?: React.ReactNode) => {
    const tag =
      p.status !== "active" ? (
        <span className={cn(statusClass(p.status), "!h-[20px] text-[11px]")}>{STATUS_LABEL[p.status]}</span>
      ) : p.progress && p.progress.state !== "ok" ? (
        <span className={cn(progressChipClass(p.progress.state), "!h-[20px] !px-2 text-[11px]")}>{PROGRESS_LABEL[p.progress.state]}</span>
      ) : p.health !== "on_track" ? (
        healthBadge(p)
      ) : (
        <PendingOnBadge on={p.pendingOn} />
      );
    return (
      <Link key={p.id} href={`/projects/${p.id}`} prefetch={false} className="proj-row">
        <span className="proj-top">
          <span className="proj-name">{p.name}</span>
          {tag}
          {trailing}
        </span>
        <span className="proj-bottom">
          <span className="min-w-0 truncate text-[12px] leading-none text-[color:var(--ink-2)]">
            {(() => {
              const led = ledgerOf(p);
              if (led) return ledgerConfirming(p) ? "待 PMO 最终确认" : `节点台账 · 已解决 ${led.done} / 共 ${led.total}`;
              // 新流程的两个环节:核实与流程优化(动议上报完成后 phase 由 motion 变 confirm)
              if (p.intake?.phase === "verify") return "等 PM 核实流程";
              if (p.intake?.phase === "motion" || p.intake?.phase === "confirm") {
                return ledgerConfirming(p) ? "动议已完成 · 等 PMO 最终确认" : "流程优化中";
              }
              return `第 ${p.currentStage} 步 · ${stageOf(p)?.name ?? ""}`;
            })()}
          </span>
        </span>
      </Link>
    );
  };

  /** 「今天要做的」各组的组头:状态胶囊 + 一句大白话 */
  const TODAY_GRP_HINT: Record<"stall" | "late" | "todo" | "wait", string> = {
    late: "说好做完的日子已经过了",
    todo: "轮到你动手了，还没开始写",
    stall: "这几个项目好几天没人管了",
    wait: "球不在你这边，可以催一下",
  };
  const grpHead = (st: "stall" | "late" | "todo" | "wait", extra?: string) => (
    <p className="pm-grp-h">
      {/* 「还没做」是要动手的:配色同「没动静」(琥珀),不用顺利的绿 */}
      <span className={cn(progressChipClass(st === "todo" ? "stall" : st), "!h-[22px] !px-2.5 text-[12px]")}>
        <i className="size-[7px] rounded-full bg-current" aria-hidden="true" />
        {PROGRESS_LABEL[st]}
      </span>
      <span>{extra ?? TODAY_GRP_HINT[st]}</span>
    </p>
  );

  /** 「今天要做的」里的一行:项目名 + 一句人话(台账项目是节点自动汇总)+ 天数 + 一颗按钮;
   *  asOf / text 给「还没做」组用:项目级状态还是顺利,按「没动静」的点色显示、说明换成还差几件事 */
  const todayRow = (p: ProjectView, opts: { todoGroup?: boolean }) => {
    const todoGroup = !!opts?.todoGroup;
    const st = todoGroup ? "stall" : (p.progress?.state ?? "ok");
    const brief = p.progress;
    // 在等别人看等了几天,已超期看晚了几天;没有这类单元时退回「几天没动」
    const days = todoGroup ? 0 : st === "wait" ? brief?.waitDays || brief?.stalledDays || 0 : st === "late" ? brief?.lateDays || brief?.stalledDays || 0 : brief?.stalledDays ?? 0;
    // 台账项目直达节点台账;还停在承接阶段的,事在「承接」标签里;其余进「概览」
    const led = ledgerOf(p);
    const confirming = led ? ledgerConfirming(p) : false;
    const href = led ? ledgerHref(p.id) : inIntakeStage(p) ? intakeHref(p) : `/projects/${p.id}?tab=overview`;
    const mineFirst = (brief?.mine ?? 0) > 0;
    // 流程图还没确认的,先提醒确认流程图(确认之后才谈得上写原因)
    const todoText = led && !p.chartConfirmed ? "流程图等你确认：看过没问题再开始分析" : `还差 ${brief?.todo ?? 0} 件事要你写，从原因分析开始`;
    return (
      <div key={p.id} className="act-row">
        <StateDot state={st} />
        <Link href={href} prefetch={false} className="act-main">
          <span className="act-title">{p.name}</span>
          <span className="act-meta">
            <ReasonText text={todoGroup ? todoText : led ? ledgerSummaryLine(led, confirming) : (brief?.reason ?? "")} />
          </span>
        </Link>
        <span className="act-tags">
          {/* 台账项目的汇总句里已经写了「逾期 N 个节点,最长 Y 天」,不再另挂「晚了几天」 */}
          {!led && st === "late" && days > 0 && <span className="act-when warn">晚了 {days} 天</span>}
          {st === "wait" && days > 0 && <span className="act-when" style={{ color: "var(--amber-deep)", fontWeight: 600 }}>已经 {days} 天</span>}
        </span>
        {/* 台账项目的推进在节点台账里,一颗「去推进」直达;在等别人的照旧可以提醒 */}
        {led ? (
          <Link href={href} prefetch={false} className="btn btn-primary !h-9 shrink-0 !px-4 text-[13px]">
            {confirming ? "去看看" : "去推进"}
          </Link>
        ) : st === "wait" ? (
          <button type="button" disabled={reminding} onClick={() => void remindOne(p)} className="btn btn-glass !h-9 shrink-0 !px-4 text-[13px] disabled:opacity-50">
            提醒一下
          </button>
        ) : (
          <Link href={href} prefetch={false} className="btn btn-primary !h-9 shrink-0 !px-4 text-[13px]">
            {mineFirst ? "去写" : "去看看"}
          </Link>
        )}
      </div>
    );
  };

  /* 工作台的待办一律以流程为单位,一个流程一行:逐节点各占一行时,收到的人分不清哪条是哪条流程的事。
   * 行里说清有几件事、分别是哪几个,按钮进那条流程(里面按要紧程度排好) */

  /** 节点名清单:最多列三个,多的写成「等 N 个」 */
  const listNames = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join("、")} 等 ${names.length} 个` : names.join("、"));

  /** 台账流程行(等我推进 / 等我确认共用):最要紧那个节点的等级 + 流程名 + 几个节点等你做什么 + 一颗按钮进台账 */
  const ledgerProjectRow = (g: LedgerProjectGroup, action: "push" | "confirm") => {
    const top = g.rows[0];
    const overdue = isOverdueGrade(top);
    const worst = Math.max(...g.rows.map((r) => r.overdueDays));
    return (
      <div key={g.projectId} className="act-row">
        <LedgerGradeChip grade={top.grade} className="!h-[22px] shrink-0 !px-2.5 text-[11.5px]" />
        <Link href={ledgerHref(g.projectId)} prefetch={false} className="act-main">
          <span className="act-title">{g.projectName}</span>
          <span className="act-meta">
            {g.rows.length} 个节点等你{action === "confirm" ? "确认" : "推进"}：{listNames(g.rows.map((r) => r.name))}
            {top.dueDate && <> · 最早 {mdDate(top.dueDate)} 到期</>}
            {overdue && <b className="warn"> · 最久的已逾期 {worst} 天</b>}
            {!overdue && top.grade === "due_soon" && <span style={{ color: "var(--amber-deep)" }}> · 最近的一个还剩 {top.remainDays} 天</span>}
          </span>
        </Link>
        <Link href={ledgerHref(g.projectId)} prefetch={false} className="btn btn-primary !h-9 shrink-0 !px-4 text-[13px]">
          {action === "confirm" ? "去确认" : "去推进"}
        </Link>
      </div>
    );
  };

  /** 「请你帮忙的」里的一行:一个流程一行——流程名 + 几个节点的原因等你写 + 「去写」直达承接页 */
  const helperRow = (g: MyProgressGroup, open: ProgressUnit[]) => {
    const first = open[0];
    const overdue = open.some((u) => isPastDay(u.dueDate));
    const names = open.map((u) => u.title.replace(/^「(.*)」的原因$/, "$1"));
    return (
      <div key={g.projectId} className="act-row">
        <StateDot state={open.some((u) => u.state === "late") ? "late" : "wait"} />
        <Link href={unitHref(g.projectId, first)} prefetch={false} className="act-main">
          <span className="act-title">{g.projectName}</span>
          <span className="act-meta">
            {open.length} 个节点的原因等你写：{listNames(names)}
            {overdue && <b className="warn"> · 有已经过了日子的</b>}
            {!overdue && open.some((u) => u.days >= 2) && <span style={{ color: "var(--amber-deep)" }}> · 交给你有两天以上了</span>}
          </span>
        </Link>
        <Link href={unitHref(g.projectId, first)} prefetch={false} className="btn btn-primary !h-9 shrink-0 !px-4 text-[13px]">
          去写
        </Link>
      </div>
    );
  };

  /** 别人交给我、已经写完的条数(收进折叠条) */
  const helperDoneCount = helperGroups.reduce((n, g) => n + g.units.filter((u) => u.done).length, 0);
  const helperLeads = [...new Set(helperGroups.map((g) => g.leadPmName).filter(Boolean))];

  // 打开自己未处理需求的修改弹层:先把流程定义读出来
  const openEditSubmission = async (p: ProjectView) => {
    try {
      const proc = await authFetch<FlowProcess>(`/api/processes/${p.processId}`, { cache: "no-store" });
      setEditing(proc);
    } catch {
      toast.error("读取流程失败", { description: "请稍后重试" });
    }
  };

  return (
    <>
      <PageHead title="工作台" subtitle={summary} />

      <div className="wb-grid">
        <div className="min-w-0 space-y-3.5">
          {total === 0 ? (
            <section className="glass-card allclear">
              <span className="allclear-bead" aria-hidden="true">
                <Check />
              </span>
              <h2 className="text-[22px] font-bold tracking-[-0.02em] text-neutral-900">都处理完了</h2>
              <p className="mx-auto mt-2 max-w-[30em] text-[15px] leading-relaxed text-[color:var(--ink-2)]">现在没有等你评审、初析指派、最终确认或办理的事情。新的待办一出现就会列在这里。</p>
              <div className="mt-5 flex flex-wrap justify-center gap-2.5 border-t border-[color:var(--sep)] pt-5">
                {quick.map(({ icon: Icon, label, href }) => (
                  <Link
                    key={href}
                    href={href}
                    prefetch={false}
                    className="inline-flex h-9 items-center gap-2 rounded-full bg-white/75 px-4 text-[13px] font-semibold text-neutral-900 shadow-[inset_0_1px_0_#fff,inset_0_0_0_0.5px_rgba(255,255,255,0.6),0_3px_10px_-5px_rgba(23,42,80,0.25)]"
                  >
                    <Icon className="h-4 w-4 text-[color:var(--tint)]" aria-hidden="true" />
                    {label}
                  </Link>
                ))}
              </div>
            </section>
          ) : (
            <>
              {filled
                .filter((g) => g.key !== "tasks")
                .map((g, gi) => {
                  const showAll = Boolean(expanded[g.key]);
                  return (
                    <Rise key={g.key} index={gi}>
                      <section className="glass-card act-card" aria-label={g.title}>
                        <header className="act-head">
                          <span className={cn("act-ic", g.tone)}>
                            <g.icon aria-hidden="true" />
                          </span>
                          <h2>{g.title}</h2>
                          <span className="badge badge-plain !h-[20px] font-data text-[11px]">{g.count}</span>
                        </header>
                        {g.draw(showAll)}
                        {g.count > FOLD && (
                          <button type="button" className="act-more" aria-expanded={showAll} onClick={() => setExpanded((prev) => ({ ...prev, [g.key]: !showAll }))}>
                            {showAll ? "收起" : `显示全部 ${g.count} 项`}
                            <ChevronDown className={cn("h-4 w-4 transition-transform", showAll && "rotate-180")} aria-hidden="true" />
                          </button>
                        )}
                      </section>
                    </Rise>
                  );
                })}

              {/* 台账上等我推进的流程(有节点归我推进:负责人是我 / PM 兼管 / CTO 岗位)——一个流程一行,进去按要紧程度排好 */}
              {ledgerPushProjects.length > 0 && (
                <Rise index={0}>
                  <section className="glass-card act-card" aria-label="等我推进的流程">
                    <header className="act-head">
                      <span className="act-ic blue">
                        <Waypoints aria-hidden="true" />
                      </span>
                      <h2>等我推进的流程</h2>
                      <span className="badge badge-plain !h-[20px] font-data text-[11px]">{ledgerPushProjects.length}</span>
                    </header>
                    <p className="pm-card-hint">一个流程一行；进去后节点按结束日从要紧到不要紧排好</p>
                    {ledgerPushProjects.map((g) => ledgerProjectRow(g, "push"))}
                  </section>
                </Rise>
              )}

              {/* 台账上等我确认的流程(有节点已解决待确认 / 已移交测试)——PM 与代管项目的 BH */}
              {ledgerConfirmProjects.length > 0 && (
                <Rise index={1}>
                  <section className="glass-card act-card" aria-label="等我确认的流程">
                    <header className="act-head">
                      <span className="act-ic indigo">
                        <IconListCheck aria-hidden="true" />
                      </span>
                      <h2>等我确认的流程</h2>
                      <span className="badge badge-plain !h-[20px] font-data text-[11px]">{ledgerConfirmProjects.length}</span>
                    </header>
                    <p className="pm-card-hint">对方说做完了，你确认无误节点才关闭</p>
                    {ledgerConfirmProjects.map((g) => ledgerProjectRow(g, "confirm"))}
                  </section>
                </Rise>
              )}

              {/* 今天要做的(PM 与代管项目的 BH):已超期 / 还没做 / 没动静 / 在等别人 四组,都顺利的收起 */}
              {(isPM || model.manages) && model.today.total > 0 && (
                <Rise index={2}>
                  <section className="glass-card act-card" aria-label="今天要做的">
                  <header className="act-head">
                    <span className="act-ic blue">
                      <IconListCheck aria-hidden="true" />
                    </span>
                    <h2>今天要做的</h2>
                    <span className="badge badge-plain !h-[20px] font-data text-[11px]">{model.today.total}</span>
                  </header>
                  <p className="pm-card-hint">最要紧的排在最上面，做完一条少一条</p>
                  {model.today.stall.length > 0 && (
                    <div>
                      {grpHead("stall")}
                      {model.today.stall.map((p) => todayRow(p, {}))}
                    </div>
                  )}
                  {model.today.late.length > 0 && (
                    <div>
                      {grpHead("late", model.today.blocked > 0 ? `说好做完的日子已经过了 · 有 ${model.today.blocked} 件事卡住了` : undefined)}
                      {model.today.late.map((p) => todayRow(p, {}))}
                    </div>
                  )}
                  {model.today.todo.length > 0 && (
                    <div>
                      {grpHead("todo")}
                      {model.today.todo.map((p) => todayRow(p, { todoGroup: true }))}
                    </div>
                  )}
                  {model.today.wait.length > 0 && (
                    <div>
                      {grpHead("wait")}
                      {model.today.wait.map((p) => todayRow(p, {}))}
                    </div>
                  )}
                  {model.smooth.length > 0 && (
                    <>
                      {expanded.smooth && model.smooth.map((p) => {
                        const led = ledgerOf(p);
                        const href = led ? ledgerHref(p.id) : inIntakeStage(p) ? intakeHref(p) : `/projects/${p.id}?tab=overview`;
                        return (
                          <Link key={p.id} href={href} prefetch={false} className="act-row">
                            <StateDot state="ok" />
                            <span className="act-main">
                              <span className="act-title">{p.name}</span>
                              <span className="act-meta">
                                <ReasonText text={led ? ledgerSummaryLine(led, ledgerConfirming(p)) : (p.progress?.reason || "都在正常往前走")} />
                              </span>
                            </span>
                          </Link>
                        );
                      })}
                      <button type="button" className="act-more" aria-expanded={Boolean(expanded.smooth)} onClick={() => setExpanded((prev) => ({ ...prev, smooth: !prev.smooth }))}>
                        {expanded.smooth ? "收起" : `其他 ${model.smooth.length} 个项目都顺利，不用管`}
                        <ChevronDown className={cn("h-4 w-4 transition-transform", expanded.smooth && "rotate-180")} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </section>
                </Rise>
              )}

              {/* 别人交给我还没写完的:有内容才成卡;写完的收进折叠条 */}
              {helperOpen.length > 0 && (
                <Rise index={3}>
                <section className="glass-card act-card" aria-label="请你帮忙的">
                  <header className="act-head">
                    <span className="act-ic indigo">
                      <IconHeartHandshake aria-hidden="true" />
                    </span>
                    <h2>{helperLeads.length > 0 ? `${helperLeads.join("、")} 请你帮忙的` : "请你帮忙的"}</h2>
                    <span className="badge badge-plain !h-[20px] font-data text-[11px]">{helperCount}</span>
                  </header>
                  <p className="pm-card-hint">一个流程一行；每条原因写一两句话就行：这个步骤为什么只能线下办</p>
                  {helperOpen.map(({ g, open }) => helperRow(g, open))}
                  {helperDoneCount > 0 && (
                    <>
                      {expanded.helperDone && helperGroups.map((g) => g.units.filter((u) => u.done).map((u) => (
                        <div key={u.key} className="act-row opacity-80">
                          <StateDot state="done" />
                          <span className="act-main">
                            <span className="act-title">{u.title}</span>
                            <span className="act-meta">属于「{g.projectName}」 · 已写完，等 PM 确认</span>
                          </span>
                        </div>
                      )))}
                      <button type="button" className="act-more" aria-expanded={Boolean(expanded.helperDone)} onClick={() => setExpanded((prev) => ({ ...prev, helperDone: !prev.helperDone }))}>
                        {expanded.helperDone ? "收起" : `已经写完的 ${helperDoneCount} 条`}
                        <ChevronDown className={cn("h-4 w-4 transition-transform", expanded.helperDone && "rotate-180")} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </section>
                </Rise>
              )}

              {/* 今天没有要盯的:给 PM 与代管项目的 BH 一句确认,顶掉原来「没有等你推进的项目」的那行 */}
              {(isPM || model.manages) && model.today.total === 0 && (
                <p className="act-quiet">
                  <span>
                    <Check aria-hidden="true" />
                    你负责的项目都在正常往前走
                  </span>
                </p>
              )}

              {/* 我的任务 */}
              {filled
                .filter((g) => g.key === "tasks")
                .map((g, gi) => {
                  const showAll = Boolean(expanded[g.key]);
                  return (
                    <Rise key={g.key} index={gi}>
                      <section className="glass-card act-card" aria-label={g.title}>
                        <header className="act-head">
                          <span className={cn("act-ic", g.tone)}>
                            <g.icon aria-hidden="true" />
                          </span>
                          <h2>{g.title}</h2>
                          <span className="badge badge-plain !h-[20px] font-data text-[11px]">{g.count}</span>
                        </header>
                        {g.draw(showAll)}
                        {g.count > FOLD && (
                          <button type="button" className="act-more" aria-expanded={showAll} onClick={() => setExpanded((prev) => ({ ...prev, [g.key]: !showAll }))}>
                            {showAll ? "收起" : `显示全部 ${g.count} 项`}
                            <ChevronDown className={cn("h-4 w-4 transition-transform", showAll && "rotate-180")} aria-hidden="true" />
                          </button>
                        )}
                      </section>
                    </Rise>
                  );
                })}
              {idle.length > 0 && (
                <p className="act-quiet">
                  {idle.map((g) => (
                    <span key={g.key}>
                      <Check aria-hidden="true" />
                      {g.empty}
                    </span>
                  ))}
                </p>
              )}
            </>
          )}
        </div>

        <aside className="min-w-0 space-y-3.5">
          {model.submitted.length > 0 && (
            <section className="glass-card side-card">
              <header className="side-head">
                <h2>我提交的需求</h2>
                <Link href="/projects?scope=submitted" prefetch={false} className="side-more">
                  查看全部
                  <ChevronRight aria-hidden="true" />
                </Link>
              </header>
              {model.submitted.slice(0, 5).map((p) =>
                projRow(
                  p,
                  canEditSubmission(me.id, p) ? (
                    <button
                      key="edit-submission"
                      type="button"
                      className="btn-tint"
                      title="需求还没被处理，可以修改；开始处理后锁定"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void openEditSubmission(p);
                      }}
                    >
                      修改
                    </button>
                  ) : undefined,
                ),
              )}
            </section>
          )}

          {/* 纯提交人不会被加进项目,这张卡恒空,不占地方 */}
          {!jobless && (
            <section className="glass-card side-card">
              <header className="side-head">
                <h2>{model.oversee ? "在途项目" : "我参与的项目"}</h2>
                <Link href="/projects" prefetch={false} className="side-more">
                  查看全部
                  <ChevronRight aria-hidden="true" />
                </Link>
              </header>
              {model.mine.length === 0 ? (
                <p className="side-empty">{model.oversee ? "当前没有在途项目。" : "你还没有参与任何项目。被加入项目后，会出现在这里。"}</p>
              ) : (
                model.mine.slice(0, 5).map((p) => projRow(p))
              )}
            </section>
          )}

          {showRisk && (
            <section className="glass-card side-card">
              <header className="side-head">
                <TriangleAlert aria-hidden="true" />
                <h2>需要关注</h2>
                <span className={cn("badge !h-[20px] font-data text-[11px]", model.risky.length > 0 ? "badge-warn" : "badge-plain")}>{model.risky.length}</span>
              </header>
              {model.risky.length === 0 ? (
                <p className="side-empty">{(isPM || model.manages) && !model.oversee ? "你负责的项目状态都正常。" : "所有在途项目状态正常。"}</p>
              ) : (
                model.risky.slice(0, 6).map((p) => (
                  <Link key={p.id} href={`/projects/${p.id}`} prefetch={false} className="risk-row">
                    <TriangleAlert style={{ color: p.health === "off_track" ? "var(--red)" : "var(--amber)" }} aria-hidden="true" />
                    <span className="proj-name">{p.name}</span>
                    <span className={cn("risk-why", p.health !== "off_track" && !isAttentionProject(p) && "is-warn")}>{whyText(p)}</span>
                  </Link>
                ))
              )}
            </section>
          )}
        </aside>
      </div>

      {assignOf && <MembersDialog project={assignOf} users={users} onClose={() => setAssignOf(null)} onSaved={() => void refreshOne()} />}

      {/* 修改自己未被处理的需求(改单窗口);保存后刷新列表与角标 */}
      {editing && (
        <EditProcessModal
          process={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
    </>
  );
}

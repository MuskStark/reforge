"use client";

/**
 * 工作台（登录后的首页）:只回答「我现在要做什么」。
 * 页头一句总览（「今天你有 N 件事：X 件动手做、Y 件点头确认」）+ 一张清单:
 *   等你初析与指派（PMO 岗位）/ 等你做 / 等你确认 / 在等别人（默认收成一行摘要，不需要动手）/ 要留意,
 * 逾期的排最前；每个项目只出现一次、每行一颗按钮；没有空的组。
 * 底部一条「我参与的项目 · 看全部」入口，是整张清单唯一的出口；都处理完时保留原有的快捷入口卡。
 * 设计稿：design/flow-v4/work-doer.html · work-pmo.html · work-mobile.html(方案 A「一步一步走」）。
 * 分组的口径与外壳侧栏的待办数字共用 lib/workbench.ts(needsMy* 等）,这里只重新组织呈现;
 * 台账上等我推进 / 等我确认的节点由本页逐项目拉台账视图再按流程归并——待办一律以流程为单位,
 * 一个流程一行（2026-12-17 用户要求：逐节点各占一行时，收到的人分不清是哪条流程的事）。
 * 设计稿里的「提醒一下」按钮不做（系统没有这个功能）,在等别人的行不放按钮。
 */

import "@/components/projects/workbench.css";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Check, ChevronDown, ChevronRight, Plus, Presentation, Users, Waypoints, Workflow } from "lucide-react";
import { AppShell, PageHead, StateLine, announceTodo } from "@/components/shell/app-shell";
import { MembersDialog } from "@/components/projects/members-dialog";
import { EditProcessModal } from "@/components/followup/edit-process-modal";
import { computeWorkbench, canEditSubmission, groupLedgerRows, iAmPM, isOverdueGrade, ledgerTodoRows, riskWhy, type WorkbenchModel } from "@/lib/workbench";
import { inIntakeStage, intakeHref, isIntakeReview } from "@/lib/intake";
import { unitHref } from "@/lib/progress";
import { ledgerConfirming, ledgerHref, ledgerOf, type LedgerTodoRow } from "@/lib/ledger-view";
import { ReasonText } from "@/components/projects/progress-bits";
import { Rise } from "@/lib/motion";
import { fetchMotion } from "@/components/projects/intake-action";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { FlowProcess, LedgerView, MotionView, MyProgressGroup, PendingReview, ProgressUnit, ProjectView, UserDir, WorkItem } from "@/lib/types";
import { HEALTH_LABEL, STATUS_LABEL, dueInfo, isPastDay, mdDate } from "@/lib/labels";
import { cn } from "@/lib/utils";

/** 每组默认最多显示几行，其余「显示全部」就地展开 */
const FOLD = 3;

const DAY = 86_400_000;
/** 隔了几个自然日：昨晚提交的流程过零点就是「1 天前提交」（按满 24 小时算会一整天都显示「今天提交」） */
const daysAgo = (iso: string) => {
  const at = new Date(iso);
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return Math.max(0, Math.round((midnight.getTime() - new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()) / DAY));
};

/** 节点已了结（不出现在待办与留意里）,与 lib/workbench.ts 的台账行同一口径 */
const settledState = (s: string) => s === "closed" || s === "online" || s === "paused_online";

/** 节点名清单：最多列三个，多的写成「等 N 个」 */
const listNames = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join("、")} 等 ${names.length} 个` : names.join("、"));

/**
 * 清单里的一行：一颗状态圆点 + 流程名 + 一句大白话 + 期限文字 + 一颗按钮。
 * projectId 用于跨组去重，保证同一个项目在整张清单里只出现一次。
 */
interface WbRow {
  key: string;
  projectId?: string;
  /** 主栏（流程名 + 那句话）的跳转位置 */
  href?: string;
  /** 红 = 逾期 / 拖久了，琥珀 = 临期 / 等久了，灰 = 不用动手 */
  dot: "red" | "amber" | "gray";
  /** 同色里再按天数排：等得久的在前（「还剩 N 天」取负数，最近的在前） */
  days: number;
  title: string;
  sub: React.ReactNode;
  due?: { text: string; tone?: "" | "danger" | "warn" };
  act?: { label: string; href?: string; onClick?: () => void; kind: "soft" | "primary" | "ghost"; sm?: boolean };
}

const DOT_SEV: Record<WbRow["dot"], number> = { red: 0, amber: 1, gray: 2 };
/** 逾期的在最上面，同色里等得久的在前 */
const byUrgency = (a: WbRow, b: WbRow) => DOT_SEV[a.dot] - DOT_SEV[b.dot] || b.days - a.days;

/** 「已等 N 天」：满 3 天标红，没满就灰着写 */
const waitDue = (days: number): WbRow["due"] | undefined => (days >= 3 ? { text: `已等 ${days} 天`, tone: "danger" } : days > 0 ? { text: `等了 ${days} 天` } : undefined);

/** 行尾按钮的类名：soft = 浅蓝胶囊，primary = 实蓝，ghost = 白底描边（sm 更矮） */
const actClass = (act: NonNullable<WbRow["act"]>) =>
  act.kind === "soft"
    ? "btn-tint !h-8 shrink-0 !px-4 text-[13px]"
    : act.kind === "primary"
      ? "btn btn-primary !h-8 shrink-0 !px-4 text-[13px]"
      : "btn btn-glass shrink-0 !h-8 !px-3 text-[12px]";

/** 行的统一画法 */
function WbRowView({ row }: { row: WbRow }) {
  const act = row.act;
  const main = (
    <>
      <span className="wb-title">{row.title}</span>
      <span className="wb-sub">{row.sub}</span>
    </>
  );
  return (
    <div className="wb-row">
      <span className={cn("wb-dot", row.dot)} aria-hidden="true" />
      {row.href ? (
        <Link href={row.href} prefetch={false} className="wb-main">
          {main}
        </Link>
      ) : (
        <span className="wb-main">{main}</span>
      )}
      <span className="wb-act">
        {row.due && <span className={cn("wb-due", row.due.tone)}>{row.due.text}</span>}
        {act &&
          (act.href ? (
            <Link href={act.href} prefetch={false} className={actClass(act)}>
              {act.label}
            </Link>
          ) : (
            <button type="button" className={actClass(act)} onClick={act.onClick}>
              {act.label}
            </button>
          ))}
      </span>
    </div>
  );
}

/** 一组的组头：动作名 + 数量 */
function WbGrpHead({ title, count }: { title: string; count: number }) {
  return (
    <p className="wb-grp-h">
      <b>{title}</b>
      <span className="cnt">{count}</span>
    </p>
  );
}

/** 一组在视图里的形状 */
interface WbGroup {
  key: string;
  title: string;
  rows: WbRow[];
}

export function Workbench() {
  return <AppShell active="work">{(me) => <WorkbenchBody me={me} />}</AppShell>;
}

function WorkbenchBody({ me }: { me: SessionUser }) {
  const [projects, setProjects] = useState<ProjectView[] | null>(null);
  const [reviews, setReviews] = useState<PendingReview[]>([]);
  const [tasks, setTasks] = useState<WorkItem[]>([]);
  const [users, setUsers] = useState<UserDir[]>([]);
  /** 别人交给我、还没写完的事（GET /api/me/progress;有内容才成组） */
  const [helperGroups, setHelperGroups] = useState<MyProgressGroup[]>([]);
  const [assignOf, setAssignOf] = useState<ProjectView | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  /** 正在修改的自己提交的流程（未被处理时可以改） */
  const [editing, setEditing] = useState<FlowProcess | null>(null);
  /** 我参与（负责 / 代管 / 成员）的台账项目的台账视图：节点行只有台账里有 */
  const [ledgerViews, setLedgerViews] = useState<Record<string, LedgerView>>({});
  /** 优化线项目的动议视图（逐项目拉，上限 12 条）:行文案按「没登记 / 已登记」分岔 */
  const [motionViews, setMotionViews] = useState<Record<string, MotionView>>({});

  const isAdmin = me.role === "admin";
  const isPMO = me.jobRole === "viewer";

  const canAssign = isAdmin || isPMO;
  // 无岗位的纯提交人：清单只有「我提交的」，不参与项目
  const jobless = me.role !== "admin" && !me.jobRole;

  const load = useCallback(async () => {
    try {
      // 用户名单只有能指派 PM 的人（管理员、PMO)打开成员管理时用得上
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

  // 台账项目的节点只有台账视图里有：把与我相关的（负责 / 代管 / 成员）拉一遍，算「等我推进 / 等我确认」的节点行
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

  // 优化线项目（在我手上、还没交 PMO 确认）的动议视图：逐项目拉取，算「去登记 / 去上报」的行文案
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

  /** 台账的节点行：等我确认的（PM 一方）与等我推进的（负责人是我 / PM 兼管 / CTO 岗位） */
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

  // 别人交给我、还没写完的事（按流程归并）
  const handed = (u: ProgressUnit) => !u.done && u.kind === "node" && u.action === "write" && (u.state === "wait" || u.state === "late");
  const helperOpen = useMemo(() => helperGroups.map((g) => ({ g, open: g.units.filter(handed) })).filter((x) => x.open.length > 0), [helperGroups]);
  // 台账上等我推进 / 等我确认的节点按流程归并（一个流程一行）
  const ledgerPushProjects = useMemo(() => groupLedgerRows(ledgerRows.push), [ledgerRows]);
  const ledgerConfirmProjects = useMemo(() => groupLedgerRows(ledgerRows.confirm), [ledgerRows]);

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

  // 打开自己未处理需求的修改弹层：先把流程定义读出来
  const openEditSubmission = useCallback(
    async (p: ProjectView) => {
      try {
        const proc = await authFetch<FlowProcess>(`/api/processes/${p.processId}`, { cache: "no-store" });
        setEditing(proc);
      } catch {
        toast.error("读取流程失败", { description: "请稍后重试" });
      }
    },
    [],
  );

  /** 需要留意的一句：台账项目用节点数的大白话；新流程两个环节用环节自己的话；其余用服务端的推进摘要 */
  const watchLine = useCallback((p: ProjectView): string => {
    const ph = p.intake?.phase;
    if (ph === "verify") return "流程图等项目经理核实";
    if (ph === "motion") return ledgerConfirming(p) ? "动议已完成 · 等项目管理办公室最终确认" : "流程优化进行中";
    const led = ledgerOf(p);
    if (led) {
      if (ledgerConfirming(p)) return "全部节点处理完，等项目管理办公室最终确认";
      const overdue = led.overdue1 + led.overdue2 + led.overdue3;
      const parts = [`${led.done} / ${led.total} 个节点处理完`];
      if (overdue > 0) parts.push(`逾期 ${overdue} 个`);
      else if (led.awaitingPm > 0) parts.push(`等项目经理确认 ${led.awaitingPm} 个`);
      else if (led.dueSoon > 0) parts.push(`临期 ${led.dueSoon} 个`);
      return parts.join(" · ");
    }
    return p.progress && p.progress.state !== "ok" ? p.progress.reason : riskWhy(p) || HEALTH_LABEL[p.health];
  }, []);

  /**
   * 把 lib/workbench.ts 的分组结果重组成设计稿的清单视图。
   * 判断口径全部沿用原来的分组（needsMy* / iAmPM / ledgerTodoRows),这里只做呈现:
   * 跨组去重保证一个流程只出现一次，组的优先级即注册顺序（等你做 > 等你确认 > 在等别人 > 要留意）。
   */
  const buildView = (mdl: WorkbenchModel) => {
    const projectOf = (id: string) => (projects ?? []).find((p) => p.id === id);
    const stateOf = (p: ProjectView) => p.progress?.state ?? "ok";

    /** 等你初析与指派（PMO 岗位）:副行 = 提交人 · 日期 · 诊断里最多的一类节点（大白话） */
    const DIAG_PLAIN: Record<"offline" | "interop" | "mobile", (n: number) => string> = {
      offline: (n) => `${n} 个节点只能柜台办`,
      interop: (n) => `${n} 个节点要重复录入`,
      mobile: (n) => `${n} 个节点没法在手机上办`,
    };
    const assignRows: WbRow[] = mdl.assign.map((p) => {
      const days = daysAgo(p.createdAt);
      const d = p.intake;
      const counts: ["offline" | "interop" | "mobile", number][] = d ? [["offline", d.offline], ["interop", d.interop], ["mobile", d.mobile]] : [];
      const diag = counts.sort((a, b) => b[1] - a[1]).find(([, n]) => n > 0);
      const href = p.intake ? intakeHref(p) : `/projects/${p.id}`;
      return {
        key: `assign-${p.id}`,
        projectId: p.id,
        href,
        dot: days >= 3 ? "red" : "amber",
        days,
        title: p.name,
        sub: (
          <>
            {(p.createdByName || p.applicant) && <>{p.createdByName ? `${p.createdByName} 提交` : `申报人 ${p.applicant} 提交`}</>}
            {diag && (
              <>
                {p.createdByName || p.applicant ? " · " : ""}
                <b>{DIAG_PLAIN[diag[0]](diag[1])}</b>
              </>
            )}
          </>
        ),
        due: waitDue(days),
        act: p.intake ? { label: p.intake.triageDone ? "去指派" : "去初析", href: intakeHref(p), kind: "soft" } : { label: "指派项目经理", onClick: () => setAssignOf(p), kind: "soft" },
      };
    });

    /** 等你做：台账节点推进（一个流程一行，进去后按要紧程度排好） */
    const ledgerPushRows: WbRow[] = ledgerPushProjects.map((g) => {
      const top = g.rows[0];
      const overdue = isOverdueGrade(top);
      const worst = Math.max(...g.rows.map((r) => r.overdueDays));
      const href = ledgerHref(g.projectId);
      return {
        key: `ledger-push-${g.projectId}`,
        projectId: g.projectId,
        href,
        dot: overdue ? "red" : top.grade === "due_soon" ? "amber" : "gray",
        days: overdue ? worst : top.grade === "due_soon" ? -top.remainDays : 0,
        title: g.projectName,
        sub: (
          <>
            {g.rows.length} 个节点等你推进：{listNames(g.rows.map((r) => r.name))}
          </>
        ),
        due: overdue
          ? { text: `最久逾期 ${worst} 天`, tone: "danger" }
          : top.grade === "due_soon"
            ? { text: `最近还剩 ${top.remainDays} 天`, tone: "warn" }
            : top.dueDate
              ? { text: `最早 ${mdDate(top.dueDate)} 到期` }
              : undefined,
        act: { label: "去推进", href, kind: "soft" },
      };
    });

    /** 等你做：别人（项目经理）交给我写的节点原因 */
    const helperRows: WbRow[] = helperOpen.map(({ g, open }) => {
      const first = open[0];
      const overdue = open.some((u) => isPastDay(u.dueDate));
      const names = open.map((u) => u.title.replace(/^「(.*)」的原因$/, "$1"));
      const href = unitHref(g.projectId, first);
      const waited = Math.max(...open.map((u) => u.days));
      return {
        key: `helper-${g.projectId}`,
        projectId: g.projectId,
        href,
        dot: overdue ? "red" : "amber",
        days: waited,
        title: g.projectName,
        sub: (
          <>
            原因还差 {open.length} 条：{listNames(names)}
            {g.leadPmName && <> · 替项目经理 {g.leadPmName} 代管</>}
          </>
        ),
        due: overdue ? { text: "有过了日子的", tone: "danger" } : waited >= 2 ? { text: `已等 ${waited} 天`, tone: "warn" } : undefined,
        act: { label: "去写", href, kind: "soft" },
      };
    });

    /** 等你做：新流程停在「PM 核实流程」——先核对流程图，再标分行自定义节点、定线 */
    const verifyRows: WbRow[] = mdl.verify.map((p) => {
      const days = daysAgo(p.startedAt || p.updatedAt);
      return {
        key: `verify-${p.id}`,
        projectId: p.id,
        href: intakeHref(p),
        dot: "amber",
        days,
        title: p.name,
        sub: (
          <>
            先看流程图对不对，再标出分行自定义的节点
            {p.managerName && p.managerId !== me.id && <> · 由 {p.managerName} 代管</>}
          </>
        ),
        due: waitDue(days),
        act: { label: "去核实", href: intakeHref(p), kind: "soft" },
      };
    });

    /** 等你做：优化线动议——没登记的催登记，登记了的催上报进度 */
    const motionRows: WbRow[] = mdl.motion.map((p) => {
      const mv = motionViews[p.id]?.motion ?? null;
      const stale = mv?.stale;
      return {
        key: `motion-${p.id}`,
        projectId: p.id,
        href: intakeHref(p),
        dot: stale ? "amber" : "gray",
        days: stale ? (mv?.daysSinceUpdate ?? 0) : 0,
        title: p.name,
        sub: mv ? (
          <>动议{mv.statusLabel || "进行中"}，进度等你上报</>
        ) : (
          <>还没登记动议，先去流程优化系统提一条</>
        ),
        due: stale && mv ? { text: `已 ${mv.daysSinceUpdate} 天没上报`, tone: "warn" } : undefined,
        act: { label: mv ? "去上报" : "去登记", href: intakeHref(p), kind: "soft" },
      };
    });

    // 我的任务按流程归并：一个流程一行，行里说清有几个任务、分别是哪几件（与节点行同一规则）
    const taskMap = new Map<string, WorkItem[]>();
    for (const t of mdl.tasks) {
      const arr = taskMap.get(t.projectId);
      if (arr) arr.push(t);
      else taskMap.set(t.projectId, [t]);
    }
    const taskRows: WbRow[] = [...taskMap.values()].map((items) => {
      const first = items[0];
      const overdue = items.find((t) => dueInfo(t.dueDate)?.overdue);
      const soon = items.find((t) => dueInfo(t.dueDate)?.soon);
      const blocked = items.some((t) => t.status === "blocked");
      const href = `/projects/${first.projectId}?tab=plan&item=${first.id}`;
      const worstLate = Math.max(0, ...items.map((t) => (Number(dueInfo(t.dueDate)?.label.replace(/[^\d]/g, "")) || 0)));
      return {
        key: `tasks-${first.projectId}`,
        projectId: first.projectId,
        href,
        dot: overdue ? "red" : soon ? "amber" : "gray",
        days: overdue ? worstLate : 0,
        title: first.projectName,
        sub: (
          <>
            {items.length} 个任务等你处理：{listNames(items.map((t) => t.title))}
            {blocked && (
              <>
                {" "}
                · <span className="miss">有卡住的</span>
              </>
            )}
          </>
        ),
        due: overdue ? { text: String(dueInfo(overdue.dueDate)?.label), tone: "danger" } : soon ? { text: String(dueInfo(soon.dueDate)?.label), tone: "warn" } : undefined,
        act: { label: "去处理", href, kind: "soft" },
      };
    });

    /** 等你做：我负责（或代管）项目的三类推进事——已超期 / 没动静 / 还没做，文案沿用推进摘要的大白话 */
    const todayWbRow = (p: ProjectView, kind: "late" | "stall" | "todo"): WbRow => {
      const brief = p.progress;
      const led = ledgerOf(p);
      const href = led ? ledgerHref(p.id) : inIntakeStage(p) ? intakeHref(p) : `/projects/${p.id}?tab=overview`;
      const mineFirst = (brief?.mine ?? 0) > 0;
      const lateDays = brief?.lateDays || brief?.stalledDays || 0;
      const stallDays = brief?.stalledDays ?? 0;
      return {
        key: `today-${kind}-${p.id}`,
        projectId: p.id,
        href,
        dot: kind === "late" ? "red" : "amber",
        days: kind === "late" ? lateDays : stallDays,
        title: p.name,
        sub:
          kind === "todo" ? (
            led && !p.chartConfirmed ? (
              <>流程图等你确认</>
            ) : (
              <>还差 {brief?.todo ?? 0} 件事要你写</>
            )
          ) : (
            <ReasonText text={brief?.reason || (kind === "stall" ? "好几天没动静了" : "说好做完的日子已经过了")} />
          ),
        due:
          kind === "late" && !led && lateDays > 0
            ? { text: `晚了 ${lateDays} 天`, tone: "danger" }
            : kind === "stall" && stallDays > 0
              ? { text: `停了 ${stallDays} 天`, tone: "warn" }
              : undefined,
        act: { label: mineFirst ? "去写" : "去看看", href, kind: "soft" },
      };
    };
    const todayRows: WbRow[] = [
      ...mdl.today.late.map((p) => todayWbRow(p, "late")),
      ...mdl.today.stall.map((p) => todayWbRow(p, "stall")),
      ...mdl.today.todo.map((p) => todayWbRow(p, "todo")),
    ];

    /** 等你确认：台账节点确认（PM 一方，对方说做完了） */
    const ledgerConfirmRows: WbRow[] = ledgerConfirmProjects.map((g) => {
      const href = ledgerHref(g.projectId);
      const top = g.rows[0];
      return {
        key: `ledger-confirm-${g.projectId}`,
        projectId: g.projectId,
        href,
        dot: "gray",
        days: 0,
        title: g.projectName,
        sub: (
          <>
            {g.rows.length} 个节点等你确认：{listNames(g.rows.map((r) => r.name))}
          </>
        ),
        due: top.dueDate ? { text: `最早 ${mdDate(top.dueDate)} 到期` } : undefined,
        act: { label: "去确认", href, kind: "primary" },
      };
    });

    /** 等你确认：关卡评审（技术可行性评估走「承接」标签） */
    const reviewRows: WbRow[] = mdl.review.map((r) => {
      const intake = isIntakeReview(r, projectOf(r.projectId));
      const stage = projectOf(r.projectId)?.stages[r.stageSeq - 1];
      const href = `/projects/${r.projectId}?tab=${intake ? "intake" : "review"}`;
      return {
        key: `review-${r.id}`,
        projectId: r.projectId,
        href,
        dot: r.waitingDays >= 7 ? "amber" : "gray",
        days: r.waitingDays,
        title: r.projectName,
        sub: intake ? (
          <>技术可行性评估（第 {r.round} 轮）{r.summary ? ` · ${r.summary}` : ""}</>
        ) : (
          <>
            {stage?.name ? <>{stage.name}{stage.gate ? ` · ${stage.gate}` : ""} · </> : null}
            {r.summary || "对方交上来了，等你把关"}
          </>
        ),
        due: waitDue(r.waitingDays),
        act: { label: intake ? "去评估" : "去评审", href, kind: intake ? "soft" : "primary" },
      };
    });

    /** 等你确认（PMO):存量项目的终审 */
    const pmoFinalRows: WbRow[] = mdl.final.map((p) => ({
      key: `final-${p.id}`,
      projectId: p.id,
      href: intakeHref(p),
      dot: "gray",
      days: daysAgo(p.updatedAt),
      title: p.name,
      sub: <>技术可行性评估已通过，等你终审</>,
      act: { label: "去终审", href: intakeHref(p), kind: "soft" },
    }));

    /** 等你最终确认（PMO):台账项目全部节点处理完（系统自动提交）或优化线动议上报完成 */
    const pmoConfirmRows: WbRow[] = mdl.ledgerConfirm.map((p) => {
      const led = ledgerOf(p);
      // 动议线没有 progress.ledger:上报完成那一刻 phase 还是 motion,自动确认后变 confirm
      const motionDone = !led && !!p.intake && (p.intake.phase === "motion" || p.intake.phase === "confirm");
      const href = motionDone ? intakeHref(p) : ledgerHref(p.id);
      return {
        key: `pmo-confirm-${p.id}`,
        projectId: p.id,
        href,
        dot: "gray",
        days: daysAgo(p.updatedAt),
        title: p.name,
        sub: motionDone ? (
          <>项目经理上报已完成，等你点头收尾</>
        ) : (
          <>全部 {led?.total ?? 0} 个节点都处理完了，等你最终确认</>
        ),
        act: { label: "去确认", href, kind: "primary" },
      };
    });

    /** 等你确认（PMO):PM 申请标记完成，核准后才算完成（存量项目） */
    const pmoCompleteRows: WbRow[] = mdl.completeReq.map((p) => ({
      key: `pmo-complete-${p.id}`,
      projectId: p.id,
      href: `/projects/${p.id}?tab=overview`,
      dot: "gray",
      days: daysAgo(p.completionRequestedAt || p.updatedAt),
      title: p.name,
      sub: (
        <>
          {p.completionRequestedByName ? <>{p.completionRequestedByName} 申请标记完成 · </> : null}
          等你核准
        </>
      ),
      act: { label: "去核准", href: `/projects/${p.id}?tab=overview`, kind: "soft" },
    }));

    /** 在等别人：球不在你这边，不需要动手；等了 7 天以上的标琥珀（「提醒一下」按钮按定稿不做） */
    const waitPool = [...mdl.today.wait];
    if (mdl.oversee) {
      for (const p of mdl.risky) {
        if (stateOf(p) === "wait" && !waitPool.some((w) => w.id === p.id)) waitPool.push(p);
      }
    }
    const waitRows: WbRow[] = waitPool.map((p) => {
      const d = p.progress?.waitDays || 0;
      const href = ledgerOf(p) ? ledgerHref(p.id) : inIntakeStage(p) ? intakeHref(p) : `/projects/${p.id}?tab=overview`;
      return {
        key: `wait-${p.id}`,
        projectId: p.id,
        href,
        dot: d >= 7 ? "amber" : "gray",
        days: d,
        title: p.name,
        sub: <ReasonText text={p.progress?.reason || "在等别人处理"} />,
        due: d > 0 ? { text: d >= 7 ? `已经 ${d} 天` : `第 ${d} 天`, tone: d >= 7 ? "warn" : "" } : undefined,
      };
    });

    /** 要留意：还没轮到你，但快了——台账上快到期但还不归我的节点、有风险的项目、还能改的自己的提交 */
    const watchRaw: WbRow[] = [];
    const myNodeKeys = new Set([...ledgerRows.push, ...ledgerRows.confirm].map((r) => `${r.projectId}:${r.nodeKey}`));
    for (const p of projects ?? []) {
      if (p.status !== "active") continue;
      const led = ledgerViews[p.id];
      if (!led) continue;
      const soon = led.nodes.find((n) => n.grade === "due_soon" && n.state && !settledState(n.state) && !myNodeKeys.has(`${p.id}:${n.nodeKey}`));
      if (soon) {
        watchRaw.push({
          key: `watch-node-${p.id}-${soon.nodeKey}`,
          projectId: p.id,
          href: ledgerHref(p.id, soon.nodeKey),
          dot: "amber",
          days: -soon.remainDays,
          title: p.name,
          sub: (
            <>
              节点「{soon.name}」快到期 · <span className="warn">还剩 {soon.remainDays} 天</span>
            </>
          ),
          act: { label: "看一看", href: ledgerHref(p.id, soon.nodeKey), kind: "ghost", sm: true },
        });
      }
    }
    for (const p of mdl.risky) {
      if (stateOf(p) === "wait") continue; // 在等别人的进上面那组
      const st = stateOf(p);
      watchRaw.push({
        key: `watch-risk-${p.id}`,
        projectId: p.id,
        href: `/projects/${p.id}?tab=overview`,
        dot: p.health === "off_track" || st === "late" || st === "block" ? "red" : "amber",
        days: p.progress?.stalledDays ?? 0,
        title: p.name,
        sub: <ReasonText text={watchLine(p)} />,
        act: { label: "看一看", href: `/projects/${p.id}?tab=overview`, kind: "ghost", sm: true },
      });
    }
    if (!jobless) {
      for (const p of mdl.submitted) {
        if (!canEditSubmission(me.id, p)) continue;
        watchRaw.push({
          key: `watch-edit-${p.id}`,
          projectId: p.id,
          href: `/projects/${p.id}`,
          dot: "gray",
          days: 0,
          title: p.name,
          sub: <>你提交的流程还没开始处理，内容还能改</>,
          act: { label: "修改", onClick: () => void openEditSubmission(p), kind: "ghost", sm: true },
        });
      }
    }

    /** 我提交的（纯提交人的整张清单）:走到哪一步用大白话说；还没被处理的可以自己改 */
    const submittedLine = (p: ProjectView): string => {
      if (p.status !== "active") return STATUS_LABEL[p.status];
      const led = ledgerOf(p);
      if (ledgerConfirming(p)) return led ? "全部节点处理完，等项目管理办公室最终确认" : "动议已完成 · 等项目管理办公室最终确认";
      if (led) {
        const overdue = led.overdue1 + led.overdue2 + led.overdue3;
        return overdue > 0 ? `${led.done} / ${led.total} 个节点处理完，逾期 ${overdue} 个` : `${led.done} / ${led.total} 个节点处理完`;
      }
      const ph = p.intake?.phase;
      if (ph === "verify") return "流程图等项目经理核实";
      if (ph === "motion") return "流程优化进行中";
      if (ph === "triage") return "项目管理办公室初级分析中";
      if (ph === "assign") return "等着指派项目经理";
      return `第 ${p.currentStage} 步 · ${p.stages[p.currentStage - 1]?.name ?? ""}`;
    };
    const submittedRows: WbRow[] = jobless
      ? mdl.submitted.map((p) => {
          const editable = canEditSubmission(me.id, p);
          const href = p.intake ? intakeHref(p) : `/projects/${p.id}`;
          return {
            key: `sub-${p.id}`,
            projectId: p.id,
            href,
            dot: p.status !== "active" ? "gray" : ledgerConfirming(p) ? "amber" : "gray",
            days: 0,
            title: p.name,
            sub: submittedLine(p),
            act: editable ? { label: "修改", onClick: () => void openEditSubmission(p), kind: "soft" } : { label: "看一看", href, kind: "ghost", sm: true },
          };
        })
      : [];

    // 跨组去重的注册顺序：等你初析与指派 → 等你做 → 等你确认 → 在等别人 → 要留意 → 我提交的
    const seen = new Set<string>();
    const take = (rows: WbRow[]) =>
      rows.filter((r) => {
        const k = r.projectId ?? r.key;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    const assignRowsT = take(assignRows);
    const doRows = take([...ledgerPushRows, ...helperRows, ...verifyRows, ...motionRows, ...taskRows, ...todayRows]).sort(byUrgency);
    const confirmRows = take([...ledgerConfirmRows, ...reviewRows, ...pmoFinalRows, ...pmoConfirmRows, ...pmoCompleteRows]).sort(byUrgency);
    const waitRowsT = take(waitRows);
    const watchRows = take(watchRaw).sort(byUrgency);
    const submittedRowsT = take(submittedRows);

    /** 页头的一句总览：「等你处理」的才算你的事（在等别人 / 要留意不计入）;同口径也是外壳侧栏的数字 */
    const todoCount = assignRowsT.length + doRows.length + confirmRows.length;
    const listEmpty = todoCount + waitRowsT.length + watchRows.length + submittedRowsT.length === 0;
    const lede = listEmpty ? (
      "现在没有等你处理的事情"
    ) : todoCount === 0 ? (
      "今天没有等你处理的事"
    ) : (
      <>
        <b>{todoCount} 件事</b>等你处理
      </>
    );

    const groups: WbGroup[] = [
      isPMO && assignRowsT.length > 0 ? { key: "assign", title: "等你初析与指派", rows: assignRowsT } : null,
      doRows.length > 0 ? { key: "do", title: "等你做", rows: doRows } : null,
      confirmRows.length > 0 ? { key: "confirm", title: isPMO ? "等你最终确认" : "等你确认", rows: confirmRows } : null,
      submittedRowsT.length > 0 ? { key: "submitted", title: "我提交的", rows: submittedRowsT } : null,
    ].filter((g): g is WbGroup => Boolean(g));

    /** 底部入口：整张清单之外唯一的出口 */
    const foot = jobless
      ? { href: "/projects?scope=submitted", label: <>我提交的 {mdl.submitted.length} 个流程</> }
      : mdl.oversee
        ? { href: "/projects", label: <>全部 {(projects ?? []).length} 个流程项目</> }
        : { href: "/projects", label: <>我参与的 {mdl.mine.length} 个项目</> };

    return { todoCount, lede, listEmpty, groups, waitRows: waitRowsT, watchRows, foot };
  };

  const view = useMemo(
    () => (model ? buildView(model) : null),
    // buildView 逐项读取下面的依赖；openEditSubmission / setAssignOf 只出现在行内 onClick 里，闭包稳定
    [model, ledgerRows, ledgerPushProjects, ledgerConfirmProjects, helperOpen, motionViews, ledgerViews, projects, watchLine, jobless, me.id, isPMO, openEditSubmission],
  );

  // 侧栏「工作台」后面的数字：与页头总览同一个数，外壳不必再请求一遍
  useEffect(() => {
    if (view) announceTodo(view.todoCount);
  }, [view?.todoCount]);

  if (!view) return <StateLine>加载中…</StateLine>;

  /** 展开某组 / 收起 */
  const toggle = (key: string) => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));

  /** 组的折叠条：超过 FOLD 行时「显示全部 N 项」就地展开 */
  const moreBtn = (key: string, n: number) => (
    <button type="button" className="wb-fold" aria-expanded={Boolean(expanded[key])} onClick={() => toggle(key)}>
      {expanded[key] ? "收起" : `全部 ${n} 项`}
      <ChevronDown aria-hidden="true" />
    </button>
  );

  /** 都处理完时的快捷入口，按角色给 */
  const quick = isAdmin
    ? [
        { icon: Workflow, label: "流程定义", href: "/admin/processes" },
        { icon: Users, label: "用户与岗位", href: "/admin/users" },
        { icon: Presentation, label: "数据大屏", href: "/monitor" },
        { icon: Plus, label: "提交流程", href: "/" },
      ]
    : model!.oversee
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

  return (
    <>
      <PageHead title="工作台" subtitle={view.lede} />

      <div className="wb">
        {view.listEmpty ? (
          <Rise>
            <section className="glass-card allclear">
              <span className="allclear-bead" aria-hidden="true">
                <Check />
              </span>
              <h2 className="text-[20px] font-bold tracking-[-0.02em] text-neutral-900">都处理完了</h2>
              <p className="mx-auto mt-2 max-w-[30em] text-[14px] leading-relaxed text-[color:var(--ink-2)]">新的待办一出现，就会列在这里。</p>
              <div className="mt-5 flex flex-wrap justify-center gap-3 border-t border-[color:var(--sep)] pt-5">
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
          </Rise>
        ) : (
          <>
            <Rise>
              <section className="glass-card" aria-label="等你处理的事情">
                {view.groups.map((g, gi) => (
                  <div key={g.key} className={cn(gi > 0 && "wb-grp divider")}>
                    <WbGrpHead title={g.title} count={g.rows.length} />
                    <div className="wb-rows">
                      {(expanded[g.key] ? g.rows : g.rows.slice(0, FOLD)).map((r) => (
                        <WbRowView key={r.key} row={r} />
                      ))}
                    </div>
                    {g.rows.length > FOLD && moreBtn(g.key, g.rows.length)}
                  </div>
                ))}

                {/* 在等别人：默认收成一行摘要，不需要动手；点开看明细 */}
                {view.waitRows.length > 0 && (
                  <div className="wb-grp divider">
                    <button type="button" className="wb-fold" aria-expanded={Boolean(expanded.wait)} onClick={() => toggle("wait")}>
                      <span>{view.waitRows.length} 个在等别人</span>
                      <ChevronDown aria-hidden="true" />
                    </button>
                    {expanded.wait && (
                      <div className="wb-rows">
                        {view.waitRows.map((r) => (
                          <WbRowView key={r.key} row={r} />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 要留意：还没轮到你，但快了 */}
                {view.watchRows.length > 0 && (
                  <div className="wb-grp divider">
                    <WbGrpHead title="要留意" count={view.watchRows.length} />
                    <div className="wb-rows">
                      {(expanded.watch ? view.watchRows : view.watchRows.slice(0, FOLD)).map((r) => (
                        <WbRowView key={r.key} row={r} />
                      ))}
                    </div>
                    {view.watchRows.length > FOLD && moreBtn("watch", view.watchRows.length)}
                  </div>
                )}
              </section>
            </Rise>

            <Rise index={1}>
              <Link href={view.foot.href} prefetch={false} className="glass-card wb-foot">
                {view.foot.label}
                <ChevronRight aria-hidden="true" />
              </Link>
            </Rise>
          </>
        )}
      </div>

      {assignOf && <MembersDialog project={assignOf} users={users} onClose={() => setAssignOf(null)} onSaved={() => void refreshOne()} />}

      {/* 修改自己未被处理的需求（改单窗口）;保存后刷新列表与角标 */}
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

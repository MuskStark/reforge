"use client";

/**
 * 流程项目：默认视图是一张按要紧程度排的清单（设计稿 design/flow-v4/list.html · list-mobile.html)。
 * 页头一句总览 + 主按钮「先处理等你的 N 个」；全池诊断收成一行可展开的三个数字;
 * 筛选收成一个「只看」下拉（全部 / 等我处理 / 有逾期 / 我参与的 / 我提交的，「更多」里收着
 * 要留意的 / 在等别人 / 已超期 / 按待处理人）+ 搜索；看板与进度总览保留为第二、三个视图入口,
 * 现有实现原样搬过来；清单可导出 CSV(导的是当前筛选结果）。
 * 「等我处理」与工作台「等你做 / 等你确认」同一套判断口径（needsMyTriage / needsMyFinal /
 * ledgerConfirming / iAmPM);数据可见性沿用 seesAllProjects 与后端过滤，前端不另做判断。
 * 接口的筛选参数只有单值——要留意的传 attention,在等别人传 wait,已超期传 attention 再在前端按状态过滤,
 * 有逾期节点传 ledger_overdue。
 */

import "@/components/projects/projects-list.css";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, ChartPie, ChevronDown, Columns3, Download, ListFilter, Route, Search, Users } from "lucide-react";
import { toast } from "sonner";
import { authFetch, authFetchBlob, saveBlob, type SessionUser } from "@/lib/auth";
import { seesAllProjects } from "@/lib/shell-nav";
import type { ProjectView, UserDir } from "@/lib/types";
import { INTAKE_LINES, LANES, laneOf } from "@/lib/labels";
import { intakeHref, needsMyFinal, needsMyTriage, poolDiagnosis } from "@/lib/intake";
import { iAmPM } from "@/lib/workbench";
import { isAttention } from "@/lib/progress";
import { ledgerConfirming, ledgerHref, ledgerOf, ledgerOverdueCount } from "@/lib/ledger-view";
import { AppShell, PageHead, StateLine } from "@/components/shell/app-shell";
import { ProjectCard } from "@/components/projects/project-card";
import { LedgerOverview } from "@/components/projects/ledger-overview";
import { MembersDialog } from "@/components/projects/members-dialog";
import { ReasonText } from "@/components/projects/progress-bits";
import { STATUS_LABEL, fmtDate } from "@/lib/labels";
import { cn } from "@/lib/utils";

/** 「只看」的取值：前五个是设计稿下拉里的一级项，其余收在「更多」里（原有条件一个不少） */
type OnlyKey =
  | "all"
  | "todo"
  | "ledger_overdue"
  | "mine"
  | "submitted"
  | "attention"
  | "wait"
  | "overdue"
  | "pending-admin"
  | "pending-pmo"
  | "pending-pm"
  | "pending-cto"
  | "pending-handler";

/** 推进状态筛选：已超期一组 = 已超期 + 卡住了（与原实现同一口径） */
const PROGRESS_MATCH: Record<"attention" | "wait" | "overdue", string[]> = {
  attention: ["stall", "late", "block"],
  wait: ["wait"],
  overdue: ["late", "block"],
};

const ONLY_MAIN: { key: OnlyKey; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "todo", label: "等我处理" },
  { key: "ledger_overdue", label: "有逾期" },
  { key: "mine", label: "我参与的" },
  { key: "submitted", label: "我提交的" },
];
const ONLY_MORE: { key: OnlyKey; label: string }[] = [
  { key: "attention", label: "要留意的" },
  { key: "wait", label: "在等别人" },
  { key: "overdue", label: "已超期" },
  { key: "pending-admin", label: "待指派项目经理" },
  { key: "pending-pmo", label: "待项目管理办公室处理" },
  { key: "pending-pm", label: "待项目经理处理" },
  { key: "pending-cto", label: "待首席技术官评审" },
  { key: "pending-handler", label: "待业务经办确认" },
];

/** 全池诊断三条线的一句话（解决顺序的动词，设计稿 list.html 同款） */
const LINE_ACTION: Record<string, string> = { offline: "转线上办", interop: "系统间打通", mobile: "搬到移动端" };
const LINE_SHORT: Record<string, string> = { offline: "线下节点", interop: "系统不互通", mobile: "无法移动端" };

/** 「等我处理」：现在轮到我动手或拍板的项目，与工作台的「等你做 / 等你确认」同一套判断口径 */
function isMineTodo(p: ProjectView, me: SessionUser): boolean {
  if (p.status !== "active") return false;
  if (needsMyTriage(p, me)) return true; // PMO:初级分析与指派
  if (needsMyFinal(p, me)) return true; // PMO:终审
  if (ledgerConfirming(p) && p.can.assign) return true; // PMO:台账 / 动议线的最终确认与完成核准
  if (p.intake?.phase === "verify" && iAmPM(me.id, p)) return true; // PM:标注流程图
  if (p.intake?.phase === "motion" && p.completionStatus !== "pending" && iAmPM(me.id, p)) return true; // PM:登记 / 上报动议
  return false;
}

export function ProjectBoard() {
  return <AppShell active="projects">{(me) => <ProjectBoardBody me={me} />}</AppShell>;
}

/** 清单里的一行 */
interface PlRow {
  key: string;
  href: string;
  dot: "red" | "amber" | "gray";
  /** 要紧程度:0 等你处理 → 1 有逾期 → 2 临期 / 等久了 → 3 其余（收进折叠条） */
  rank: number;
  /** 同档里等得久的在前 */
  days: number;
  title: string;
  step: string;
  status: React.ReactNode;
  due?: { text: string; tone?: "" | "danger" | "warn" };
  /** tag = 已结束的状态文案（颜色按状态挑）;assignProject = 打开成员管理去指派（没有承接阶段的项目） */
  act: { label: string; kind: "soft" | "primary" | "ghost"; sm?: boolean; href?: string; assignProject?: boolean; tag?: string };
}

function ProjectBoardBody({ me }: { me: SessionUser }) {
  const [projects, setProjects] = useState<ProjectView[] | null>(null);
  /** 选中推进筛选时按契约参数拉回来的那份（接口默认排序已是「要紧的在前」） */
  const [filtered, setFiltered] = useState<ProjectView[] | null>(null);
  const [only, setOnly] = useState<OnlyKey>("all");
  const [users, setUsers] = useState<UserDir[]>([]);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"list" | "board" | "overview">("list");
  const [restOpen, setRestOpen] = useState(false);
  const [assignOf, setAssignOf] = useState<ProjectView | null>(null);
  const [exporting, setExporting] = useState(false);

  // 无岗位的纯提交人：后端只回他自己提交的项目；用户目录与大屏接口对他关闭，不要去拉
  const jobless = me.role !== "admin" && !me.jobRole;
  // 进度总览是全局视图：只给看全局的人（管理员 / PMO / CTO);其余岗位不拉总览数据、不给切换入口
  const oversee = seesAllProjects(me);

  const load = useCallback(async () => {
    try {
      // 大屏接口由「进度总览」视图自己拉（/api/overview?full=1),这里只要列表与用户目录
      const [ps, us] = await Promise.all([
        authFetch<ProjectView[]>("/api/projects", { cache: "no-store" }),
        jobless ? Promise.resolve([] as UserDir[]) : authFetch<UserDir[]>("/api/users", { cache: "no-store" }),
      ]);
      setProjects(ps);
      setUsers(us ?? []);
    } catch {
      /* 会话失效由外壳处理 */
    }
  }, [jobless]);

  useEffect(() => {
    void load();
  }, [load]);

  // 从工作台「我提交的 · 看全部」过来时直接落在对应的筛选上；?view=board / ?view=overview 直达对应视图
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const s = q.get("scope");
    if (s === "mine" || s === "submitted") setOnly(s);
    const w = q.get("view");
    // 进度总览只给看全局的人：其余岗位带着 ?view=overview 进来时落回清单
    if (w === "list" || w === "board" || (w === "overview" && oversee)) setView(w);
  }, [oversee]);

  // 视图写进地址，分享 / 刷新后还停在同一个视图（清单是默认，不带参数）
  const setViewPicked = (v: "list" | "board" | "overview") => {
    setView(v);
    const url = new URL(window.location.href);
    if (v === "list") url.searchParams.delete("view");
    else url.searchParams.set("view", v);
    window.history.replaceState(null, "", url);
  };

  // 选中推进状态筛选：按契约传单值参数（要留意的 / 已超期 → attention,在等别人 → wait,有逾期 → ledger_overdue);
  // 「要留意的」和「已超期」传的是同一个参数，同一份数据不必拉两遍
  const fetchedParam = useRef("");
  useEffect(() => {
    const param = only === "wait" ? "wait" : only === "ledger_overdue" ? "ledger_overdue" : only === "attention" || only === "overdue" ? "attention" : "";
    if (!param) {
      setFiltered(null);
      fetchedParam.current = "";
      return;
    }
    if (param === fetchedParam.current) return;
    fetchedParam.current = param;
    let live = true;
    authFetch<ProjectView[]>(`/api/projects?progress=${param}`, { cache: "no-store" })
      .then((ps) => {
        if (live) setFiltered(ps);
      })
      .catch(() => {
        if (live) setFiltered(null);
      });
    return () => {
      live = false;
    };
  }, [only]);

  const shown = useMemo(() => {
    const myId = me?.id ?? "";
    const q = query.trim().toLowerCase();
    let base: ProjectView[];
    if (!projects) base = [];
    else if (only === "all") base = projects;
    else if (only === "todo") base = projects.filter((p) => isMineTodo(p, me));
    else if (only === "ledger_overdue") {
      // 「有逾期」：接口按台账摘要筛（ledger_overdue);没回来时先在前端按同一口径过滤
      const src = filtered ?? projects.filter((p) => p.status === "active");
      base = src.filter((p) => {
        const led = ledgerOf(p);
        return !!led && ledgerOverdueCount(led) > 0;
      });
    } else if (only === "attention" || only === "wait" || only === "overdue") {
      if (filtered) base = only === "overdue" ? filtered.filter((p) => PROGRESS_MATCH.overdue.includes(p.progress?.state ?? "ok")) : filtered;
      else base = projects.filter((p) => p.status === "active" && PROGRESS_MATCH[only].includes(p.progress?.state ?? "ok"));
    } else if (only === "mine") base = projects.filter((p) => p.members.some((m) => m.userId === myId));
    else if (only === "submitted") base = projects.filter((p) => p.createdBy === myId);
    else base = projects.filter((p) => p.pendingOn === only.slice(8));
    // 搜索同时匹配提交人的实时显示名（createdByName)与表单里的申报人文字（applicant)
    return base.filter((p) => !q || (p.name + " " + p.createdByName + " " + p.applicant).toLowerCase().includes(q));
  }, [projects, filtered, only, query, me]);

  /** 「只看」下拉里每一项的计数（全量口径） */
  const counts = useMemo(() => {
    const ps = projects ?? [];
    const myId = me?.id ?? "";
    const active = ps.filter((p) => p.status === "active");
    const n = (key: OnlyKey): number => {
      switch (key) {
        case "all":
          return ps.length;
        case "todo":
          return active.filter((p) => isMineTodo(p, me)).length;
        case "ledger_overdue":
          return active.filter((p) => {
            const led = ledgerOf(p);
            return !!led && ledgerOverdueCount(led) > 0;
          }).length;
        case "mine":
          return ps.filter((p) => p.members.some((m) => m.userId === myId)).length;
        case "submitted":
          return ps.filter((p) => p.createdBy === myId).length;
        case "attention":
          return active.filter((p) => isAttention(p.progress?.state ?? "ok")).length;
        case "wait":
          return active.filter((p) => p.progress?.state === "wait").length;
        case "overdue":
          return active.filter((p) => p.progress?.state === "late" || p.progress?.state === "block").length;
        default:
          return ps.filter((p) => p.pendingOn === key.slice(8)).length;
      }
    };
    const out = {} as Record<OnlyKey, number>;
    for (const { key } of [...ONLY_MAIN, ...ONLY_MORE]) out[key] = n(key);
    return out;
  }, [projects, me]);

  // 导出当前筛选出的项目（界面上看到哪些就导哪些）,顺序一致
  const exportList = async () => {
    if (shown.length === 0) return;
    setExporting(true);
    try {
      const { blob, filename } = await authFetchBlob(
        "/api/projects/export.csv",
        { method: "POST", body: JSON.stringify({ ids: shown.map((p) => p.id) }) },
        "流程项目清单.csv",
      );
      saveBlob(blob, filename);
      toast.success(`已导出 ${shown.length} 个项目`, { description: filename });
    } catch (e) {
      if (!(e instanceof Error && e.message === "UNAUTHORIZED")) toast.error("导出失败", { description: e instanceof Error ? e.message : "请重试" });
    } finally {
      setExporting(false);
    }
  };

  // 全池诊断：全部已收集流程提交时诊断出的三类节点合计
  const pool = useMemo(() => poolDiagnosis(projects ?? []), [projects]);

  // 从项目详情返回（指派完成）后刷新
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

  /** 停在哪一步：新流程按承接环节排成设计稿的六步；存量项目照旧显示阶段 */
  const stepLine = (p: ProjectView): string => {
    if (p.status !== "active") return "已结束";
    if (ledgerConfirming(p)) return "第 6 步 · 最终确认";
    if (ledgerOf(p)) return "第 5 步 · 推进";
    const ph = p.intake?.phase;
    if (ph === "triage") return p.intake?.triageDone ? "第 2 步 · 指派项目经理" : "第 1 步 · 初析";
    if (ph === "assign") return "第 2 步 · 指派项目经理";
    if (ph === "verify") return "第 3 步 · 核实";
    if (ph === "motion") return "第 4 步 · 流程优化";
    if (ph === "advance") return "第 4 步 · 分析";
    if (ph === "assess") return "第 4 步 · 评估";
    if (ph === "final") return "第 6 步 · 终审";
    return `第 ${p.currentStage} 步 · ${p.stages[p.currentStage - 1]?.name ?? ""}`;
  };

  /** 一句话状态（设计稿：谁提交的还没初析 / 逾期几级等谁 / 全部完成等你点头收尾） */
  const statusLine = (p: ProjectView): React.ReactNode => {
    if (p.status !== "active") return p.status === "done" ? <>{fmtDate(p.updatedAt)} 收尾</> : <>{STATUS_LABEL[p.status]}</>;
    const led = ledgerOf(p);
    const st = p.progress?.state ?? "ok";
    if (ledgerConfirming(p)) {
      return led ? <>{p.can.assign ? "全部节点处理完，等你收尾" : "全部节点处理完，等项目管理办公室收尾"}</> : <>{p.can.assign ? "动议上报完成，等你收尾" : "动议上报完成，等项目管理办公室收尾"}</>;
    }
    if (led) {
      const overdue = ledgerOverdueCount(led);
      if (overdue > 0) return <>{overdue} 个节点逾期了</>;
      if (led.awaitingPm > 0) return <>{led.awaitingPm} 个节点等项目经理确认</>;
      if (led.dueSoon > 0) return <>{led.dueSoon} 个节点快到期</>;
      return <>{led.done} / {led.total} 个节点处理完</>;
    }
    const ph = p.intake?.phase;
    if (ph === "triage") return <>{p.createdByName || p.applicant || "同事"} 提交的</>;
    if (ph === "assign") return <>初析完成</>;
    if (ph === "verify") return iAmPM(me.id, p) ? <>先核对流程图，再标出分行自定义的节点</> : <>流程图等项目经理核实</>;
    if (ph === "motion") return <>动议在另一个系统里跟进</>;
    if (ph === "advance") return <>按问题节点逐个写原因和方案</>;
    if (ph === "assess") return <>等首席技术官评估</>;
    if (ph === "final") return <>评估已通过</>;
    if (st === "wait") return <ReasonText text={p.progress?.reason || "在等别人处理"} />;
    if (st === "stall") return <ReasonText text={p.progress?.reason || `已经 ${p.progress?.stalledDays ?? 0} 天没动静`} />;
    if (st === "late" || st === "block") return <ReasonText text={p.progress?.reason || "说好做完的日子已经过了"} />;
    return <ReasonText text={p.progress?.reason || "都在正常往前走"} />;
  };

  /** 一行的那颗按钮：轮到谁的事给谁的动作，其余给「看一看」 */
  const actionOf = (p: ProjectView, led: ReturnType<typeof ledgerOf>): PlRow["act"] => {
    if (p.status !== "active") return { label: STATUS_LABEL[p.status], kind: "ghost", sm: true, tag: p.status };
    if (p.can.assign && !p.hasPm) {
      // 需求承接的项目：初级分析与指派都在「承接」标签里；其余项目在成员管理里指派
      return p.intake ? { label: p.intake.triageDone ? "去指派" : "去初析", kind: "soft", href: intakeHref(p) } : { label: "去指派", kind: "soft", assignProject: true };
    }
    if (needsMyFinal(p, me)) return { label: "去终审", kind: "soft", href: intakeHref(p) };
    if (ledgerConfirming(p) && p.can.assign) return { label: "去确认", kind: "primary", href: led ? ledgerHref(p.id) : intakeHref(p) };
    if (p.intake?.phase === "verify" && iAmPM(me.id, p)) return { label: "去核实", kind: "soft", href: intakeHref(p) };
    if (p.intake?.phase === "motion" && p.completionStatus !== "pending" && iAmPM(me.id, p)) return { label: "去处理", kind: "soft", href: intakeHref(p) };
    if (led && (ledgerOverdueCount(led) > 0 || led.dueSoon > 0)) return { label: "看台账", kind: "soft", href: ledgerHref(p.id) };
    return { label: "看一看", kind: "ghost", sm: true, href: `/projects/${p.id}` };
  };

  /** 清单行：圆点 / 停在哪一步 / 一句话状态 / 期限文字 + 一颗按钮 */
  const rowOf = (p: ProjectView): PlRow => {
    const led = p.status === "active" ? ledgerOf(p) : undefined;
    const st = p.status === "active" ? p.progress?.state ?? "ok" : "ok";
    const todo = isMineTodo(p, me);
    const overdueNodes = led ? ledgerOverdueCount(led) : 0;
    const dueSoon = led?.dueSoon ?? 0;
    const red = overdueNodes > 0 || st === "late" || st === "block";
    const waitish = st === "wait" || st === "stall";
    // 「已等 N 天」只给还没指派项目经理的初析行（设计稿口径）:提交越久越要紧
    const waitingAssign = p.status === "active" && !p.hasPm;
    const waited = waitingAssign ? Math.max(0, Math.round((Date.now() - new Date(p.createdAt).getTime()) / 86_400_000)) : 0;
    // 档位:0 等你处理 → 1 有逾期 → 2 临期 → 3 其余（不用你动手，收进折叠条；在等别人 / 没动静的也在这档）
    const rank = todo ? 0 : red ? 1 : dueSoon > 0 ? 2 : 3;
    const days = red
      ? Math.max(overdueNodes > 0 ? led?.maxOverdueDays ?? 0 : 0, st === "late" ? p.progress?.lateDays || p.progress?.stalledDays || 0 : 0)
      : todo && waitingAssign
        ? waited
        : waitish
          ? p.progress?.stalledDays || 0
          : 0;
    const due = red
      ? overdueNodes > 0
        ? { text: `最长超 ${led?.maxOverdueDays ?? 0} 天`, tone: "danger" as const }
        : { text: st === "block" ? "卡住了" : `晚了 ${p.progress?.lateDays || p.progress?.stalledDays || 1} 天`, tone: "danger" as const }
      : todo && waitingAssign && waited >= 3
        ? { text: `已等 ${waited} 天`, tone: "warn" as const }
        : st === "wait" && (p.progress?.waitDays ?? 0) >= 7
          ? { text: `已经 ${p.progress?.waitDays} 天`, tone: "warn" as const }
          : undefined;
    return {
      key: p.id,
      href: `/projects/${p.id}`,
      dot: red ? "red" : todo || dueSoon > 0 || waitish ? "amber" : "gray",
      rank,
      days,
      title: p.name,
      step: stepLine(p),
      status: statusLine(p),
      due,
      act: actionOf(p, led),
    };
  };

  if (!projects) return <StateLine>加载中…</StateLine>;

  // 折叠条只属于默认的总览（「全部」）;选中任何筛选后就地平铺，不把筛选结果藏起来
  const foldable = only === "all";
  const rows = shown.map(rowOf).sort((a, b) => a.rank - b.rank || b.days - a.days);
  const mainRows = foldable ? rows.filter((r) => r.rank < 3) : rows;
  const restRows = foldable ? rows.filter((r) => r.rank >= 3) : [];
  const todoCount = counts.todo;
  const overdueCount = counts.ledger_overdue;
  const total = projects.length;

  /** 页头一句总览：全行 N 个流程，X 个等你处理、Y 个有逾期 */
  const lede =
    total === 0 ? (
      "还没有流程项目"
    ) : (
      <>
        <b>{total} 个流程</b>
        {todoCount > 0 && (
          <>
            ，<b>{todoCount} 个</b>等你处理
          </>
        )}
        {overdueCount > 0 && (
          <>
            ，<b className="warn">{overdueCount} 个</b>有逾期
          </>
        )}
      </>
    );

  const rowAct = (r: PlRow) => {
    // 已结束的行：徽章按状态配色（已完成绿、已搁置灰、已取消红）,不再给按钮
    if (r.act.tag) {
      const cls = r.act.tag === "done" ? "badge-ok" : r.act.tag === "cancelled" ? "badge-warn" : "badge-plain";
      return <span className={cn("badge !h-6 !px-2 text-[12px]", cls)}>{r.act.label}</span>;
    }
    const cls =
      r.act.kind === "soft"
        ? "btn-tint !h-8 shrink-0 !px-4 text-[13px]"
        : r.act.kind === "primary"
          ? "btn btn-primary !h-8 shrink-0 !px-4 text-[13px]"
          : "btn btn-glass shrink-0 !h-8 !px-3 text-[12px]";
    if (r.act.href) {
      return (
        <Link href={r.act.href} prefetch={false} className={cls}>
          {r.act.label}
        </Link>
      );
    }
    return (
      <button
        type="button"
        className={cls}
        onClick={() => {
          const target = projects.find((x) => x.id === r.key);
          if (target) setAssignOf(target);
        }}
      >
        {r.act.label}
      </button>
    );
  };

  const closePick = (e: React.MouseEvent) => {
    (e.currentTarget.closest("details") as HTMLDetailsElement | null)?.removeAttribute("open");
  };

  const onlyLabel = [...ONLY_MAIN, ...ONLY_MORE].find((i) => i.key === only)?.label ?? "全部";

  return (
    <>
      <PageHead title="流程项目" subtitle={lede}>
        {todoCount > 0 && (
          <button
            type="button"
            className="btn btn-primary !h-10 !px-4 text-[14px]"
            onClick={() => {
              setViewPicked("list");
              setOnly("todo");
              setRestOpen(false);
            }}
          >
            <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            先处理等你的 {todoCount} 个
          </button>
        )}
      </PageHead>

      {/* 全池诊断：一行小数字，点开看明细（纯提交人看不到全池，不展示） */}
      {!jobless && pool.projects > 0 && (
        <details className="glass-card pl-diag">
          <summary>
            <span className="t">全池诊断</span>
            <span className="dn">
              <b>{pool.offline}</b>
              <span>{LINE_SHORT.offline}</span>
            </span>
            <span className="dn">
              <b>{pool.interop}</b>
              <span>{LINE_SHORT.interop}</span>
            </span>
            <span className="dn">
              <b>{pool.mobile}</b>
              <span>{LINE_SHORT.mobile}</span>
            </span>
            <span className="chev">
              <ChevronDown aria-hidden="true" />
            </span>
          </summary>
          <div className="pl-diag-body">
            {INTAKE_LINES.map(({ key, order, deep }) => (
              <div className="cell" key={key}>
                <div className="p" style={{ color: deep }}>
                  {order}
                </div>
                <div className="n">
                  {pool[key]}
                  <small>个节点</small>
                </div>
                <div className="who">
                  涉及 {pool.affected[key]} 条流程 · {LINE_ACTION[key]}
                </div>
              </div>
            ))}
            <p className="pl-diag-note">按每条流程提交时的诊断合计；同一节点可能计入两类。先解决线下，再打通系统，最后上移动端。</p>
          </div>
        </details>
      )}

      {/* 工具条。纯提交人只有自己提交的需求，不给筛选 */}
      <div className="pl-toolbar">
        {!jobless && (
          <details className="pl-pick">
            <summary>
              <ListFilter aria-hidden="true" />
              只看：{onlyLabel}
              <span className="num">{shown.length}</span>
              <span className="chev">
                <ChevronDown aria-hidden="true" />
              </span>
            </summary>
            <div className="menu glass-card">
              {ONLY_MAIN.map(({ key, label }) => (
                <button
                  key={key}
                  type="button"
                  className={cn("item", only === key && "on")}
                  onClick={(e) => {
                    setOnly(key);
                    closePick(e);
                  }}
                >
                  {label}
                  <span className="n">{counts[key]}</span>
                </button>
              ))}
              <div className="more-h">更多</div>
              {ONLY_MORE.map(({ key, label }) => (
                <button
                  key={key}
                  type="button"
                  className={cn("item", only === key && "on")}
                  onClick={(e) => {
                    setOnly(key);
                    closePick(e);
                  }}
                >
                  {label}
                  <span className="n">{counts[key]}</span>
                </button>
              ))}
            </div>
          </details>
        )}
        <div className="pl-search">
          <Search aria-hidden="true" />
          <input
            type="text"
            placeholder="搜索流程名、提交人"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索项目"
          />
        </div>
        <span className="spacer" />
        {/* 看板与进度总览保留为第二、三个视图入口；导出入口保留 */}
        <button type="button" onClick={() => setViewPicked("board")} className={cn("btn btn-glass !h-9 !px-3 text-[13px]", view === "board" && "!shadow-[inset_0_0_0_1.5px_var(--tint)] !text-[color:var(--tint-deep)]")}>
          <Columns3 className="h-3.5 w-3.5" aria-hidden="true" /> 看板
        </button>
        {oversee && (
          <button type="button" onClick={() => setViewPicked("overview")} className={cn("btn btn-glass !h-9 !px-3 text-[13px]", view === "overview" && "!shadow-[inset_0_0_0_1.5px_var(--tint)] !text-[color:var(--tint-deep)]")}>
            <ChartPie className="h-3.5 w-3.5" aria-hidden="true" /> 进度总览
          </button>
        )}
        <button type="button" onClick={() => void exportList()} disabled={exporting || shown.length === 0} className="btn btn-glass !h-9 !px-3 text-[13px] disabled:opacity-40" title="把当前列表导出为 CSV（Excel 可直接打开）">
          <Download className="h-3.5 w-3.5" aria-hidden="true" /> {exporting ? "导出中…" : "导出清单"}
        </button>
      </div>

      {projects.length === 0 ? (
        <section className="glass-card p-10 text-center">
          <p className="mx-auto max-w-md text-[13px] leading-relaxed text-[color:var(--ink-2)]">流程提交后先进入「待立项」，指派项目经理后开始推进。</p>
        </section>
      ) : view === "overview" && oversee ? (
        /* PMO 进度总览：按逾期等级分四列的「要盯的节点」+ 各流程进度；只给看全局的人 */
        <LedgerOverview projects={projects} />
      ) : view === "board" ? (
        <div className="board-lanes">
          <div className="grid items-start gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 lane-cols-6">
            {LANES.map((lane) => {
              const items = shown.filter((p) => laneOf(p).key === lane.key);
              return (
                <section key={lane.key} className="min-w-0">
                  <h2 className="mb-2 flex items-center gap-2 px-1 text-[13px] font-semibold text-[color:var(--ink-2)]">
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        lane.key === "intake" && "bg-[color:var(--amber)]",
                        lane.key === "design" && "bg-[color:var(--indigo)]",
                        lane.key === "build" && "bg-[#007aff]",
                        lane.key === "accept" && "bg-[color:var(--green)]",
                        lane.key === "operate" && "bg-[color:var(--tint)]",
                        lane.key === "closed" && "bg-[color:var(--ink-3)]",
                      )}
                    />
                    {lane.name}
                    <span className="font-data ml-auto text-[12px] font-normal tabular-nums text-[color:var(--ink-3)]">{items.length}</span>
                  </h2>
                  {items.length === 0 ? (
                    <div className="rounded-[22px] border border-dashed border-black/10 py-6 text-center text-xs text-[color:var(--ink-3)]">空</div>
                  ) : (
                    /* 卡片区高度有上限（lane-scroll):项目多了在泳道里滚动，不把整页越撑越长 */
                    <div className="lane-scroll space-y-3">
                      {items.map((p, i) => {
                        const canAssign = p.can.assign && !p.hasPm;
                        return (
                          <ProjectCard
                            key={p.id}
                            p={p}
                            dense
                            riseIndex={i}
                            footer={
                              canAssign ? (
                                // 需求承接的项目：初级分析与指派都在「承接」标签里；其余项目在成员管理里指派
                                p.intake ? (
                                  <Link href={intakeHref(p)} prefetch={false} className="btn btn-primary !h-8 w-full !px-3 text-[12px]">
                                    <Route className="h-3.5 w-3.5" aria-hidden="true" /> {p.intake.triageDone ? "指派项目经理" : "初级分析与指派"}
                                  </Link>
                                ) : (
                                  <button type="button" onClick={() => setAssignOf(p)} className="btn btn-primary !h-8 w-full !px-3 text-[12px]">
                                    <Users className="h-3.5 w-3.5" aria-hidden="true" /> 指派项目经理
                                  </button>
                                )
                              ) : undefined
                            }
                          />
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      ) : (
        /* 默认视图：一张按要紧程度排的清单（等你处理 → 有逾期 → 临期 → 其余收进折叠条） */
        <section className="glass-card">
          <div className="pl-list-h">
            <b>按要紧程度排</b>
          </div>
          {rows.length === 0 ? (
            <p className="pl-empty">没有符合条件的项目</p>
          ) : (
            <>
              <div className="pl-rows">
                {mainRows.map((r) => (
                  <PlRowView key={r.key} row={r} act={rowAct(r)} />
                ))}
              </div>
              {restRows.length > 0 && (
                <>
                  {restOpen && (
                    <div className="pl-rows">
                      {restRows.map((r) => (
                        <PlRowView key={r.key} row={r} act={rowAct(r)} />
                      ))}
                    </div>
                  )}
                  <button type="button" className="pl-fold" aria-expanded={restOpen} onClick={() => setRestOpen((v) => !v)}>
                    <span>其余 {restRows.length} 个不用你动手</span>
                    <ChevronDown aria-hidden="true" />
                  </button>
                </>
              )}
            </>
          )}
        </section>
      )}

      {assignOf && <MembersDialog project={assignOf} users={users} onClose={() => setAssignOf(null)} onSaved={refreshOne} />}
    </>
  );
}

/** 清单行：圆点 · 流程名 · 停在哪一步 | 一句话状态 · 期限文字 + 一颗按钮 */
function PlRowView({ row, act }: { row: PlRow; act: React.ReactNode }) {
  return (
    <div className="pl-row">
      <span className={cn("pl-dot", row.dot)} aria-hidden="true" />
      <Link href={row.href} prefetch={false} className="pl-main">
        <span className="pl-title">{row.title}</span>
        <span className="pl-sub">
          <span className="step">{row.step}</span>
          <span className="sep" aria-hidden="true">
            |
          </span>
          <span className="txt">{row.status}</span>
        </span>
      </Link>
      <span className="pl-act">
        {row.due && <span className={cn("pl-due", row.due.tone)}>{row.due.text}</span>}
        {act}
      </span>
    </div>
  );
}

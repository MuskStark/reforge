"use client";

/**
 * 流程项目组合:看板(按阶段分组)与列表两种视图。
 * 各阶段归并成五条在途泳道,已搁置 / 取消 / 完成的进「已结束」;筛选结果可导出为 CSV。
 * 顶部按推进状态筛选:全部 / 要留意的 / 在等别人 / 已超期,默认停在「要留意的」(有内容时);
 * 接口的筛选参数只有单值——要留意的传 attention,在等别人传 wait,已超期传 attention 再在前端按状态过滤。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Download, Route, Search, Users } from "lucide-react";
import { toast } from "sonner";
import { authFetch, authFetchBlob, saveBlob, type SessionUser } from "@/lib/auth";
import { seesAllProjects } from "@/lib/shell-nav";
import type { Overview, ProjectView, UserDir } from "@/lib/types";
import { DIAGNOSIS_LABEL, INTAKE_LINES, LANES, PENDING_ON_LABEL, laneOf } from "@/lib/labels";
import { inIntakeStage, intakeHref, poolDiagnosis } from "@/lib/intake";
import { isAttention } from "@/lib/progress";
import { ledgerConfirming, ledgerOf, ledgerOverdueCount, ledgerSummaryLine } from "@/lib/ledger-view";
import { AppShell, PageHead, StateLine } from "@/components/shell/app-shell";
import { ProjectCard } from "@/components/projects/project-card";
import { LedgerOverview } from "@/components/projects/ledger-overview";
import { lineMeta } from "@/components/projects/intake-bits";
import { MembersDialog } from "@/components/projects/members-dialog";
import { ReasonText } from "@/components/projects/progress-bits";
import { cn } from "@/lib/utils";

type PendingFilter = "" | "cto" | "handler" | "pm" | "admin" | "pmo";
/** 推进状态筛选:已超期一组 = 已超期 + 卡住了;有逾期节点 = 台账项目里有逾期节点(接口参数 ledger_overdue) */
type ProgressFilter = "all" | "attention" | "wait" | "overdue" | "ledger_overdue";

const PROGRESS_MATCH: Record<Exclude<ProgressFilter, "all" | "ledger_overdue">, string[]> = {
  attention: ["stall", "late", "block"],
  wait: ["wait"],
  overdue: ["late", "block"],
};

export function ProjectBoard() {
  return <AppShell active="projects">{(me) => <ProjectBoardBody me={me} />}</AppShell>;
}

function ProjectBoardBody({ me }: { me: SessionUser }) {
  const [projects, setProjects] = useState<ProjectView[] | null>(null);
  /** 选中推进筛选时按契约参数拉回来的那份(接口默认排序已是「要紧的在前」) */
  const [filtered, setFiltered] = useState<ProjectView[] | null>(null);
  const [progressFilter, setProgressFilter] = useState<ProgressFilter>("all");
  const defaulted = useRef(false);
  const [users, setUsers] = useState<UserDir[]>([]);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [scope, setScope] = useState<"all" | "mine" | "submitted">("all");
  const [pending, setPending] = useState<PendingFilter>("");
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"board" | "list" | "overview">("board");
  const [assignOf, setAssignOf] = useState<ProjectView | null>(null);
  const [exporting, setExporting] = useState(false);

  // 无岗位的纯提交人:后端只回他自己提交的项目;用户目录与大屏接口对他关闭,不要去拉
  const jobless = me.role !== "admin" && !me.jobRole;
  // 进度总览是全局视图:只给看全局的人(管理员 / PMO / CTO);其余岗位不拉总览数据、不给切换入口
  const oversee = seesAllProjects(me);

  const load = useCallback(async () => {
    try {
      const [ps, us, ov] = await Promise.all([
        authFetch<ProjectView[]>("/api/projects", { cache: "no-store" }),
        jobless ? Promise.resolve([] as UserDir[]) : authFetch<UserDir[]>("/api/users", { cache: "no-store" }),
        oversee ? authFetch<Overview>("/api/overview", { cache: "no-store" }) : Promise.resolve(null),
      ]);
      setProjects(ps);
      setUsers(us ?? []);
      setOverview(ov);
    } catch {
      /* 会话失效由外壳处理 */
    }
  }, [jobless, oversee]);

  useEffect(() => {
    void load();
  }, [load]);

  // 从工作台「我提交的需求 · 查看全部」过来时直接落在对应的筛选上;?view=overview 直达 PMO 进度总览
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const v = q.get("scope");
    if (v === "mine" || v === "submitted") setScope(v);
    const w = q.get("view");
    // 进度总览只给看全局的人:其余岗位带着 ?view=overview 进来时落回看板
    if (w === "list" || w === "board" || (w === "overview" && oversee)) setView(w);
  }, [oversee]);

  // 视图写进地址,分享 / 刷新后还停在同一个视图
  const setViewPicked = (v: "board" | "list" | "overview") => {
    setView(v);
    const url = new URL(window.location.href);
    if (v === "board") url.searchParams.delete("view");
    else url.searchParams.set("view", v);
    window.history.replaceState(null, "", url);
  };

  // 默认停在「要留意的」:有内容才停,没有就停在「全部」(只定一次,之后不把人拽走)
  useEffect(() => {
    if (!projects || defaulted.current) return;
    defaulted.current = true;
    const n = projects.filter((p) => p.status === "active" && isAttention(p.progress?.state ?? "ok")).length;
    if (n > 0) setProgressFilter("attention");
  }, [projects]);

  // 选中推进筛选:按契约传单值参数(要留意的 / 已超期 → attention,在等别人 → wait);已超期再在前端按状态过滤
  const fetchedParam = useRef("");
  useEffect(() => {
    if (progressFilter === "all") {
      setFiltered(null);
      fetchedParam.current = "";
      return;
    }
    const param = progressFilter === "wait" ? "wait" : progressFilter === "ledger_overdue" ? "ledger_overdue" : "attention";
    // 「要留意的」和「已超期」传的是同一个参数,同一份数据不必拉两遍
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
  }, [progressFilter]);

  const shown = useMemo(() => {
    const myId = me?.id ?? "";
    const q = query.trim().toLowerCase();
    let base: ProjectView[];
    if (progressFilter === "all" || !projects) {
      base = projects ?? [];
    } else if (progressFilter === "ledger_overdue") {
      // 「有逾期节点」:接口按台账摘要筛(ledger_overdue);没回来时先在前端按同一口径过滤
      const src = filtered ?? projects.filter((p) => p.status === "active");
      base = src.filter((p) => {
        const led = ledgerOf(p);
        return !!led && ledgerOverdueCount(led) > 0;
      });
    } else if (filtered) {
      base = progressFilter === "overdue" ? filtered.filter((p) => PROGRESS_MATCH.overdue.includes(p.progress?.state ?? "ok")) : filtered;
    } else {
      // 按状态的筛选还没回来(或失败了):先在前端按同一口径过滤
      base = projects.filter((p) => p.status === "active" && PROGRESS_MATCH[progressFilter].includes(p.progress?.state ?? "ok"));
    }
    return base
      .filter((p) => scope === "all" || (scope === "mine" ? p.members.some((m) => m.userId === myId) : p.createdBy === myId))
      .filter((p) => !pending || p.pendingOn === pending)
      // 搜索同时匹配提交人的实时显示名(createdByName)与表单里的申报人文字(applicant)
      .filter((p) => !q || (p.name + " " + p.createdByName + " " + p.applicant).toLowerCase().includes(q));
  }, [projects, filtered, progressFilter, scope, pending, query, me?.id]);

  // 五颗筛选的数字(全量口径):要留意的 = 没动静 + 已超期 + 卡住了;已超期一组含卡住了;
  // 有逾期节点 = 台账项目里有逾期一 / 二 / 三级节点的
  const progressCounts = useMemo(() => {
    const active = (projects ?? []).filter((p) => p.status === "active");
    return {
      attention: active.filter((p) => isAttention(p.progress?.state ?? "ok")).length,
      wait: active.filter((p) => p.progress?.state === "wait").length,
      overdue: active.filter((p) => p.progress?.state === "late" || p.progress?.state === "block").length,
      ledger_overdue: active.filter((p) => {
        const led = ledgerOf(p);
        return !!led && ledgerOverdueCount(led) > 0;
      }).length,
    };
  }, [projects]);

  const lanes = useMemo(
    () =>
      LANES.map((lane) => ({
        lane,
        items: shown.filter((p) => laneOf(p).key === lane.key),
      })),
    [shown],
  );

  // 导出当前筛选出的项目(界面上看到哪些就导哪些),顺序一致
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

  // 全池诊断:全部已收集流程提交时诊断出的三类节点合计
  const pool = useMemo(() => poolDiagnosis(projects ?? []), [projects]);

  // 从项目详情返回(指派完成)后刷新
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

  if (!projects) return <StateLine>加载中…</StateLine>;

  // 需求承接:等 PMO 初级分析与指派的流程、等 PMO 终审的方案
  const awaitingTriage = projects.filter((p) => p.status === "active" && !p.hasPm && !!p.intake);
  const awaitingFinal = projects.filter((p) => p.status === "active" && !!p.intake?.finalPending);
  // 没有承接阶段的项目(后台把第一阶段换成了别的):仍由管理员在成员管理里指派
  const waitingAssign = projects.filter((p) => p.status === "active" && !p.hasPm && !p.intake);
  const canAssign = (p: ProjectView) => p.can.assign && !p.hasPm;
  const intakeTodo = awaitingTriage[0] ?? awaitingFinal[0];

  return (
    <>
      <PageHead
        title="流程项目"
        subtitle="每条已提交的流程都是一个改造项目：分析定责后按问题节点推进（每个节点有结束日，逾期由系统分级提醒，全部处理完等 PMO 最终确认）；后台也可配回多阶段与关卡的老走法，已立项的项目沿用立项时的模板。顶部「进度总览」随时看每条流程的推进与逾期。"
      >
        {overview && (
          <>
            <span className="lg-chip font-data px-3 py-1.5 text-xs text-[color:var(--ink-2)]">在途 {overview.active}</span>
            <span className="lg-chip px-3 py-1.5 text-xs text-[color:var(--ink-2)]">已搁置 {overview.onHold}</span>
            <span className="lg-chip px-3 py-1.5 text-xs text-[color:var(--ink-2)]">
              已完成 <b className="font-data text-[color:var(--green-deep)]">{overview.done}</b>
            </span>
          </>
        )}
      </PageHead>

      {/* 全池诊断:三条推进线按解决顺序排列(纯提交人看不到全池,不展示) */}
      {!jobless && pool.projects > 0 && (
        <section className="glass-card mb-4 p-4" aria-label="全池诊断">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <h2 className="text-[15px] font-semibold text-neutral-900">全池诊断</h2>
            <span className="font-data text-xs text-[color:var(--ink-3)]">已收集 {pool.projects} 条流程 · 以下数量由收集数据自动统计</span>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-3">
            {INTAKE_LINES.map(({ key, order, dot }) => (
              <div
                key={key}
                className="flex items-center justify-between gap-3 rounded-2xl bg-white/55 py-2.5 pl-3.5 pr-4 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]"
                style={{ borderLeft: `3px solid ${dot}` }}
              >
                <div>
                  <div className="text-[11px] font-bold" style={{ color: lineMeta(key).deep }}>
                    {order}
                  </div>
                  <div className="text-[14px] font-semibold text-neutral-900">{DIAGNOSIS_LABEL[key]}</div>
                </div>
                <div className="text-right">
                  <span className="font-data text-[24px] font-bold leading-none tabular-nums text-neutral-900">{pool[key]}</span>
                  <span className="ml-1 text-xs text-[color:var(--ink-2)]">个</span>
                  <div className="font-data mt-0.5 text-[11px] text-[color:var(--ink-3)]">涉及 {pool.affected[key]} 条流程</div>
                </div>
              </div>
            ))}
          </div>
          <p className="mt-2.5 text-xs leading-relaxed text-[color:var(--ink-3)]">解决顺序：① 线下节点转线上 → ② 系统不互通 → ③ 线上节点移动化。数量按每条流程提交时的诊断合计；同一节点可能计入两类。</p>
        </section>
      )}

      {/* 需求承接的待办提示:PMO 岗位看得到(管理员不再被当成初析 / 终审的经办人,2026-12-23),直达对应项目的「承接」标签 */}
      {intakeTodo && me.jobRole === "viewer" && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] text-[color:var(--amber-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.25)]">
          <span className="font-semibold">
            {[
              awaitingTriage.length > 0 && `${awaitingTriage.length} 个流程等你初级分析与指派`,
              awaitingFinal.length > 0 && `${awaitingFinal.length} 个方案技术可行性评估已通过，等你终审`,
            ]
              .filter(Boolean)
              .join("；")}
          </span>
          <Link href={intakeHref(intakeTodo)} prefetch={false} className="btn btn-glass ml-auto !h-9 !px-3.5 text-[13px]">
            <Route className="h-3.5 w-3.5" aria-hidden="true" /> {intakeTodo.intake?.finalPending ? "去终审" : intakeTodo.intake?.triageDone ? "去指派" : "去初析"} {intakeTodo.name}
          </Link>
        </div>
      )}

      {/* 没有承接阶段的项目:指派提示,管理员看得到 */}
      {waitingAssign.length > 0 && projects.some((p) => p.can.assign) && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] text-[color:var(--amber-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.25)]">
          <span className="font-semibold">{waitingAssign.length} 个流程等待 PMO 指派 PM（指派后正式立项）</span>
          <span className="text-[color:var(--ink-2)]">指派 PM 后项目正式启动</span>
          <button type="button" onClick={() => setAssignOf(waitingAssign[0])} className="btn btn-glass ml-auto !h-9 !px-3.5 text-[13px]">
            <Users className="h-3.5 w-3.5" /> 去指派 {waitingAssign[0].name}
          </button>
        </div>
      )}

      {/* 工具条。纯提交人只有自己提交的需求,不显示范围与推进筛选 */}
      <div className="mb-4 flex flex-wrap items-center gap-2.5">
        {!jobless && (
          <div className="seg seg-mini">
            {(
              [
                ["all", "全部"],
                ["mine", "我参与的"],
                ["submitted", "我提交的"],
              ] as const
            ).map(([v, label]) => (
              <button key={v} type="button" onClick={() => setScope(v)} className={scope === v ? "on" : undefined}>
                {label}
              </button>
            ))}
          </div>
        )}
        {/* 按推进状态筛:大白话,默认停在「要留意的」;台账项目按节点结束日另有「有逾期节点」 */}
        {!jobless && (
          <div className="seg seg-mini" role="group" aria-label="按推进状态筛选">
            {(
              [
                ["all", "全部", projects?.length ?? 0],
                ["attention", "要留意的", progressCounts.attention],
                ["wait", "在等别人", progressCounts.wait],
                ["overdue", "已超期", progressCounts.overdue],
                ["ledger_overdue", "有逾期节点", progressCounts.ledger_overdue],
              ] as const
            ).map(([v, label, n]) => (
              <button key={v} type="button" onClick={() => setProgressFilter(v)} className={progressFilter === v ? "on" : undefined}>
                {label} <span className="font-data text-[11px] opacity-70">{n}</span>
              </button>
            ))}
          </div>
        )}
        <select
          value={pending}
          onChange={(e) => setPending(e.target.value as PendingFilter)}
          aria-label="按待处理人筛选"
          className="field !h-9 w-auto !text-[13px]"
        >
          <option value="">全部状态</option>
          {/* 与卡片上的待处理徽章同一份文案 */}
          <option value="admin">{PENDING_ON_LABEL.admin}</option>
          <option value="pmo">{PENDING_ON_LABEL.pmo}</option>
          <option value="pm">{PENDING_ON_LABEL.pm}</option>
          <option value="cto">{PENDING_ON_LABEL.cto}</option>
          <option value="handler">{PENDING_ON_LABEL.handler}</option>
        </select>
        <div className="relative min-w-[180px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--ink-3)]" />
          <input
            className="field !h-9 pl-9 !text-[13px]"
            placeholder="搜索流程名称、提交人或申报人"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索项目"
          />
        </div>
        <div className="seg seg-mini">
          {(
            [
              ["board", "看板"],
              ["list", "列表"],
              ...(oversee ? ([["overview", "进度总览"]] as const) : []),
            ] as const
          ).map(([v, label]) => (
            <button key={v} type="button" onClick={() => setViewPicked(v)} className={view === v ? "on" : undefined}>
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void exportList()}
          disabled={exporting || shown.length === 0}
          className="btn btn-glass !h-9 !px-3.5 text-[13px] disabled:opacity-40"
          title="把当前列表导出为 CSV（Excel 可直接打开）"
        >
          <Download className="h-3.5 w-3.5" /> {exporting ? "导出中…" : "导出清单"}
        </button>
      </div>

      {projects.length === 0 ? (
        <section className="glass-card p-10 text-center">
          <h2 className="text-[17px] font-semibold">还没有流程项目</h2>
          <p className="mx-auto mt-2 max-w-md text-[13px] leading-relaxed text-[color:var(--ink-2)]">
            流程在前台提交后先进入「待立项」；PMO 指派 PM 后正式立项，开始推进。
          </p>
        </section>
      ) : view === "overview" && oversee ? (
        /* PMO 进度总览(设计稿屏 C):按逾期等级分四列的「要盯的节点」+ 各流程进度;只给看全局的人 */
        <LedgerOverview projects={projects} />
      ) : shown.length === 0 ? (
        <StateLine>没有符合条件的项目</StateLine>
      ) : view === "board" ? (
        <div className="board-lanes">
          <div className="grid items-start gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 lane-cols-6">
          {lanes.map(({ lane, items }) => (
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
                <span className="font-data ml-auto text-[11px] font-normal tabular-nums text-[color:var(--ink-3)]">{items.length}</span>
              </h2>
              {items.length === 0 ? (
                <div className="rounded-[22px] border border-dashed border-black/10 py-6 text-center text-xs text-[color:var(--ink-3)]">空</div>
              ) : (
                /* 卡片区高度有上限(lane-scroll):项目多了在泳道里滚动,不把整页越撑越长 */
                <div className="lane-scroll space-y-2.5">
                  {items.map((p, i) => (
                    <ProjectCard
                      key={p.id}
                      p={p}
                      dense
                      riseIndex={i}
                      footer={
                        canAssign(p) ? (
                          // 需求承接的项目:初级分析与指派都在「承接」标签里;其余项目在成员管理里指派
                          p.intake ? (
                            <Link href={intakeHref(p)} prefetch={false} className="btn btn-primary !h-8 w-full !px-3 text-[12px]">
                              <Route className="h-3.5 w-3.5" aria-hidden="true" /> {p.intake.triageDone ? "指派 PM" : "初级分析与指派"}
                            </Link>
                          ) : (
                            <button type="button" onClick={() => setAssignOf(p)} className="btn btn-primary !h-8 w-full !px-3 text-[12px]">
                              <Users className="h-3.5 w-3.5" /> 指派 PM
                            </button>
                          )
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              )}
            </section>
          ))}
          </div>
        </div>
      ) : (
        <div className="glass-card p-2">
          <ul>
            {shown.map((p) => {
              const led = p.status === "active" ? ledgerOf(p) : undefined;
              const confirming = led ? ledgerConfirming(p) : false;
              return (
              <li key={p.id} className="flex flex-wrap items-center gap-3 border-b border-[color:var(--sep)] px-3 py-2.5 last:border-b-0">
                <LinkName p={p} />
                {/* 台账项目没有阶段:一行系统自动汇总的进度;存量项目照旧显示阶段 */}
                {led ? (
                  <span className="min-w-0 flex-[1.6] truncate text-xs text-[color:var(--ink-2)]" title={ledgerSummaryLine(led, confirming)}>
                    <ReasonText text={ledgerSummaryLine(led, confirming)} />
                  </span>
                ) : (
                  <span className="hidden text-xs text-[color:var(--ink-2)] sm:block">
                    第 {p.currentStage} 步 · {p.stages[p.currentStage - 1]?.name}
                  </span>
                )}
                {!led && inIntakeStage(p) && p.intake && (
                  <span className="hidden font-data text-xs text-[color:var(--ink-2)] md:block">
                    线下 {p.intake.offline} · 不互通 {p.intake.interop} · 无法移动端 {p.intake.mobile}
                  </span>
                )}
                {!led && p.pendingOn && <span className="text-xs text-[color:var(--indigo-deep)]">{PENDING_ON_LABEL[p.pendingOn]}</span>}
                <span className="font-data ml-auto text-xs tabular-nums text-[color:var(--ink-3)]">
                  {led ? `${led.done}/${led.total}` : `${p.stats.done}/${p.stats.total}`}
                </span>
                {!led && p.intake?.finalPending && p.can.final && p.status === "active" && (
                  <Link href={intakeHref(p)} prefetch={false} className="btn btn-primary !h-8 !px-3 text-[12px]">
                    终审
                  </Link>
                )}
                {canAssign(p) &&
                  (p.intake ? (
                    <Link href={intakeHref(p)} prefetch={false} className="btn btn-primary !h-8 !px-3 text-[12px]">
                      {p.intake.triageDone ? "指派" : "初析"}
                    </Link>
                  ) : (
                    <button type="button" onClick={() => setAssignOf(p)} className="btn btn-primary !h-8 !px-3 text-[12px]">
                      指派
                    </button>
                  ))}
              </li>
              );
            })}
          </ul>
        </div>
      )}

      {assignOf && (
        <MembersDialog
          project={assignOf}
          users={users}
          onClose={() => setAssignOf(null)}
          onSaved={refreshOne}
        />
      )}
    </>
  );
}

function LinkName({ p }: { p: ProjectView }) {
  return (
    <Link href={`/projects/${p.id}`} prefetch={false} className="min-w-0 flex-1 truncate text-[14px] font-semibold text-neutral-900 hover:underline">
      {p.name}
    </Link>
  );
}

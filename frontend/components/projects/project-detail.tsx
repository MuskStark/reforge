"use client";

/**
 * 项目工作区:一条流程改造的主页面。
 *   承接:流程收集之后、改造实施之前——PMO 初级分析、指派 PM、PM 按优先级推进、CTO 技术可行性评估、PMO 终审
 *   概览:阶段进度、当前关卡的必交付物、立项信息、成员、项目状态
 *   计划:工作项看板   评审:提交 / 表决 / 历史 / 阶段调整
 *   流程:As-Is 与当前(To-Be)对比   动态:时间线与评论
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { motion } from "motion/react";
import { DUR, useFadeRise } from "@/lib/motion";
import { Braces, ChevronDown, ClipboardList, Download, Eye, FileSignature, FileText, GitCompareArrows, History, ListChecks, Pencil, Route, Undo2, UserCog, Users } from "lucide-react";
import { toast } from "sonner";
import { authFetch, authFetchBlob, saveBlob, type SessionUser } from "@/lib/auth";
import type { FlowProcess, IntakeView, LedgerView, ProgressUnit, ProjectComment, ProjectView, UserDir, WorkItem } from "@/lib/types";
import { isDecision } from "@/lib/types";
import { canEditSubmission } from "@/lib/workbench";
import { acceptStageOf, fmtDateTime, HEALTH_LABEL, healthClass, MODE_LABEL, OVERALL, PROGRESS_LABEL, PRIORITY_LABEL, priorityClass, progressChipClass, progressDotColor, STATUS_LABEL, statusClass } from "@/lib/labels";
import { unitButtonLabel, unitNote, unitTab } from "@/lib/progress";
import { OVERALL_MODE_LABEL, countersignMode } from "@/lib/step-checks";
import { AppShell, PageHead, StateLine } from "@/components/shell/app-shell";
import { ActionGuideCard } from "@/components/projects/action-guide";
import { guideFor } from "@/lib/action-guide";
import { Avatar, MemberRow, StageRail, PendingOnBadge } from "@/components/projects/stage-rail";
import { MembersDialog, canAssignMembers } from "@/components/projects/members-dialog";
import { PlanTab } from "@/components/projects/plan-tab";
import { ReviewTab } from "@/components/projects/review-tab";
import { FlowTab } from "@/components/projects/flow-tab";
import { EditProcessModal } from "@/components/followup/edit-process-modal";
import { ActivityTab } from "@/components/projects/activity-tab";
import { IntakeTab } from "@/components/projects/intake-tab";
import { awaitingFinal, inIntakeStage, myIntakeAction, stageStatusText, verifyNodeOf } from "@/lib/intake";
import { UpdateDialog } from "@/components/projects/update-dialog";
import { FlowChartModal } from "@/components/flow-chart";
import { DecisionSummary } from "@/components/decision-summary";
import { LedgerTab } from "@/components/projects/ledger-tab";
import { LedgerLifeRail, ledgerPhaseBadge } from "@/components/projects/ledger-bits";
import { NewFlowShell } from "@/components/projects/project-shell";
import { Dialog, DialogActions, DialogHeader, Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import "@/components/projects/project-page.css";

export type DetailTab = "intake" | "ledger" | "overview" | "plan" | "review" | "flow" | "activity";

/** 流程定义的两个编辑器:流程图(画布 + 检查器)与表单(与收集表同一套) */
export type FlowEditor = "chart" | "form";

const TABS: { id: DetailTab; label: string; icon: typeof History }[] = [
  { id: "intake", label: "承接", icon: Route },
  { id: "ledger", label: "节点台账", icon: ListChecks },
  { id: "overview", label: "概览", icon: Eye },
  { id: "plan", label: "计划", icon: ClipboardList },
  { id: "review", label: "评审", icon: FileSignature },
  { id: "flow", label: "流程", icon: GitCompareArrows },
  { id: "activity", label: "动态", icon: History },
];

/** 各标签共用的上下文 */
export interface DetailCtx {
  project: ProjectView;
  me: SessionUser;
  users: UserDir[];
  process: FlowProcess | null;
  items: WorkItem[];
  comments: ProjectComment[];
  /** 重新拉取项目、流程定义、工作项与评论 */
  refresh: () => Promise<void>;
  /** 改项目基本信息,成功后更新本地状态并返回新项目 */
  patchProject: (body: Record<string, unknown>) => Promise<ProjectView | null>;
  goTab: (t: DetailTab, opts?: { item?: string; node?: string }) => void;
  /** 承接页要滚到并聚焦的节点(工作台 / 概览的「去写」带过来;来自地址栏 node / line 参数) */
  focusNode: { node: string; line: string } | null;
  setFocusNode: (v: { node: string; line: string } | null) => void;
  setMembersOpen: (v: boolean) => void;
  setUpdateOpen: (v: boolean) => void;
  setFlowChartOpen: (v: boolean) => void;
}

export function ProjectDetail({ id }: { id: string }) {
  return <AppShell active="projects">{(me) => <ProjectDetailBody id={id} me={me} />}</AppShell>;
}

function ProjectDetailBody({ id, me }: { id: string; me: SessionUser }) {
  const [project, setProject] = useState<ProjectView | null>(null);
  const [missing, setMissing] = useState(false);
  const [users, setUsers] = useState<UserDir[]>([]);
  const [process, setProcess] = useState<FlowProcess | null>(null);
  const [items, setItems] = useState<WorkItem[]>([]);
  const [comments, setComments] = useState<ProjectComment[]>([]);
  /** 节点台账的完整视图(台账模式才有;存量项目对 /ledger 404 → null)。
   *  新旧模式的唯一判定:接口可用 = 台账模式,项目页全部新旧分支都走它。 */
  const [ledger, setLedger] = useState<LedgerView | null>(null);
  /** 承接的完整视图(有承接摘要的项目才拉):newFlow / branch 只有这里有,
   *  列表摘要判断不了分析中的新流程项目(progress.ledger 要进入推进中后才有值) */
  const [intakeView, setIntakeView] = useState<IntakeView | null>(null);
  /** 承接视图是否已经读到(成功或失败);有承接摘要的项目在它回来之前先不出旧外壳,
   *  免得新流程项目先闪一帧老界面再切到方案 A 外壳 */
  const [intakeReady, setIntakeReady] = useState(false);
  /** 地址栏指定的 / 当前所在的标签。
   *  "gate" = 当前关卡(评审类通知用):承接阶段的技术可行性评估在「承接」里,其余关卡在「评审」里;
   *  null = 还没定(等读到项目后按承接是否走完决定默认落点) */
  const [tab, setTab] = useState<DetailTab | "gate" | null>(null);
  const [focusItem, setFocusItem] = useState<string | null>(null);
  /** 承接页要滚到并聚焦的节点:地址栏 node / line 参数,或概览结论条里的「去写」 */
  const [focusNode, setFocusNode] = useState<{ node: string; line: string } | null>(null);
  /** 台账页要打开的节点详情抽屉(地址栏 node 参数,或工作台 / 待办直达) */
  const [ledgerNode, setLedgerNode] = useState<string | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [flowChartOpen, setFlowChartOpen] = useState(false);
  /** 页头「修改流程」要打开的编辑器:等「流程」标签页挂载后由它消费 */
  const [flowEdit, setFlowEdit] = useState<FlowEditor | null>(null);
  const [statusAsk, setStatusAsk] = useState<"on_hold" | "active" | "done" | "cancelled" | null>(null);
  /** 「交给 BH 管理」弹层与「收回」确认;managerBusy 挡住连点 */
  const [transferOpen, setTransferOpen] = useState(false);
  const [takeBackAsk, setTakeBackAsk] = useState(false);
  const [managerBusy, setManagerBusy] = useState(false);
  /** 提交人(无岗位)从行动卡点「修改需求」打开的改单弹层 */
  const [editSubmission, setEditSubmission] = useState<FlowProcess | null>(null);
  // 标签切换的入场:fadeRise 一次(240ms);减弱动态时 y 归零,只做透明度。
  // 必须挂在最前面——下面的「加载中 / 不存在」提前返回之后不能再调 hook
  const tabMotion = useFadeRise(16, DUR.base);

  // 进入时读取地址栏里的标签与要定位的工作项(可从通知、工作台直达)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const t = q.get("tab");
    if (t && (t === "gate" || TABS.some((x) => x.id === t))) setTab(t as DetailTab | "gate");
    const it = q.get("item");
    if (it) {
      setFocusItem(it);
      setTab("plan");
    }
    const nd = q.get("node");
    if (t === "intake" && nd) setFocusNode({ node: nd, line: q.get("line") ?? "" });
    // 台账节点直达:?tab=ledger&node=<nodeKey>(工作台与通知的「去看看」带过来)
    if (t === "ledger" && nd) setLedgerNode(nd);
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const p = await authFetch<ProjectView>(`/api/projects/${id}`, { cache: "no-store" });
      setProject(p);
      // 台账视图:404 = 存量项目(不是台账模式),其余失败也按存量处理,页面照旧
      const ledgerP = authFetch<LedgerView>(`/api/projects/${id}/ledger`, { cache: "no-store" }).catch(() => null);
      // 承接视图:有承接摘要的项目才拉(newFlow / branch 的唯一来源);失败按旧项目处理
      const intakeP = p.intake ? authFetch<IntakeView>(`/api/projects/${id}/intake`, { cache: "no-store" }).catch(() => null) : Promise.resolve(null);
      // 台账项目的大状态按承接环节说(intake.phase 在台账模式下就是 running / confirm / done)
      const phaseNow = p.intake?.phase ?? (p.completionStatus === "pending" ? "confirm" : p.status === "done" ? "done" : "running");
      // 承接视图先读到:动议线(核实后走了流程优化)的项目没有节点台账,「待确认」也落在「承接」
      const iv = await intakeP;
      setIntakeReady(true);
      const motionLine = iv?.newFlow === true && iv.branch?.value === "motion";
      // 地址栏没指定标签时的默认落点:台账项目在推进中 / 待确认时落在「节点台账」;
      // 承接还没走完的先进「承接」;其余进「概览」。只在第一次读到项目时定,之后不拽人
      const led = await ledgerP;
      setLedger(led);
      setIntakeView(iv);
      setTab((cur) => {
        if (cur) {
          // 落点已定;但地址栏指定的 ledger 还没进入推进中(还在分析)时回落到承接 / 概览
          return cur === "ledger" && phaseNow !== "running" && phaseNow !== "confirm" && phaseNow !== "done" ? (inIntakeStage(p) ? "intake" : "overview") : cur;
        }
        if (led && !motionLine && (phaseNow === "running" || phaseNow === "confirm")) return "ledger";
        return inIntakeStage(p) ? "intake" : "overview";
      });
      const [proc, its, cs, us] = await Promise.all([
        authFetch<FlowProcess>(`/api/admin/processes/${p.processId}`, { cache: "no-store" }),
        authFetch<WorkItem[]>(`/api/projects/${id}/items`, { cache: "no-store" }),
        authFetch<ProjectComment[]>(`/api/projects/${id}/comments`, { cache: "no-store" }),
        authFetch<UserDir[]>("/api/users", { cache: "no-store" }),
      ]);
      setProcess(proc);
      setItems(its ?? []);
      setComments(cs ?? []);
      setUsers(us ?? []);
    } catch (e) {
      if (e instanceof Error && /不存在/.test(e.message)) setMissing(true);
    }
  }, [id]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const goTab = useCallback((t: DetailTab, opts?: { item?: string; node?: string }) => {
    setTab(t);
    setFocusItem(opts?.item ?? null);
    if (t === "ledger") setLedgerNode(opts?.node ?? null);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", t);
    if (opts?.item) url.searchParams.set("item", opts.item);
    else url.searchParams.delete("item");
    if (opts?.node) url.searchParams.set("node", opts.node);
    else url.searchParams.delete("node");
    window.history.replaceState(null, "", url);
  }, []);

  const patchProject = useCallback(
    async (body: Record<string, unknown>) => {
      try {
        const p = await authFetch<ProjectView>(`/api/projects/${id}`, { method: "PATCH", body: JSON.stringify(body) });
        setProject(p);
        return p;
      } catch (e) {
        toast.error("保存失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
        return null;
      }
    },
    [id],
  );

  // 把整个项目交给一位 BH 管理(收回传空 userId);接口返回最新项目视图,替换本地状态即可
  const setManager = async (userId: string, name: string) => {
    setManagerBusy(true);
    try {
      const p = await authFetch<ProjectView>(`/api/projects/${id}/manager`, {
        method: "POST",
        body: JSON.stringify({ userId }),
      });
      setProject(p);
      toast.success(userId ? `已交给 ${name} 管理` : "已收回");
      setTransferOpen(false);
      setTakeBackAsk(false);
    } catch (e) {
      toast.error("操作失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setManagerBusy(false);
    }
  };

  if (!project && !missing) return <StateLine>加载中…</StateLine>;
  if (!project) {
    return (
      <>
        <PageHead title="项目不存在" size="md" back={{ href: "/projects", label: "流程项目" }} />
        <StateLine>这个项目不存在或已被删除。</StateLine>
      </>
    );
  }
  // 新流程(2026-12-25 起):有承接摘要但还没读到时先等一帧,免得先闪老界面再切换;
  // 老流程项目(intakeView.newFlow !== true)照旧走下面的旧外壳
  if (project.intake && !intakeReady) return <StateLine>加载中…</StateLine>;

  const cur = project.stages[project.currentStage - 1];
  // 台账模式的 CTO 评估没有模板评审人,表决只认 CTO(后端按 CTO 或签),不能回落到「能管理项目就能表决」
  const iCanReviewCurrent =
    project.status === "active" &&
    cur?.status === "in_review" &&
    !awaitingFinal(project) &&
    (ledger || cur.reviewerRole === "cto" ? project.can.reviewCTO : cur.reviewerRole === "handler" ? project.can.reviewHandler : project.can.manage);
  const openItems = items.filter((i) => i.status !== "done" && i.status !== "cancelled").length;
  const acceptStage = acceptStageOf(project);
  // 流程定义改的是 To-Be 工作副本:项目里的 PM / BH / TH、CTO 与管理员都能改,项目结束后锁定;
  // 提交人另有改单窗口——自己提交的需求还没被处理(等初级分析)时可自行修改
  const ended = project.status === "done" || project.status === "cancelled";
  // 流程图确认之后锁定:原因和方案都是按那张图写的,改图入口一并收起(服务端另有一道检查)。
  // 新流程项目的页头改图入口在 project-shell 里,按 GET /intake 的 branch.canEditChart 显隐,不走这里
  const chartLocked = !!project.chartConfirmed;
  const canEditFlow = (project.can.editFlow || canEditSubmission(me.id, project)) && !ended && !!process && !chartLocked;
  // 项目正停在承接阶段:这一段的指派、提交、评估、终审都在「承接」标签里,页头按钮直接带过去
  const atIntake = inIntakeStage(project);
  // ---- 台账模式(GET /api/projects/{id}/ledger 可用;存量项目 404):所有新旧分支都走 isLedger ----
  const isLedger = !!ledger;
  // 新流程(2026-12-25 起):PM 核实流程 → 分线(转科技经办 / 流程优化)。
  // 只有承接详情接口有 newFlow / branch——列表摘要判断不了分析中的新流程项目
  const newFlow = intakeView?.newFlow === true;
  const branchValue = intakeView?.branch?.value ?? null;
  // 动议线(核实后走了流程优化):后端对它也回一份空台账视图(confirm / 0 节点),
  // 所以凡是节点台账的文案与入口都要把它排掉——它的最终确认在「承接」的流程优化卡里
  const motionLine = newFlow && branchValue === "motion";
  // 台账项目的大状态:以承接环节为准(接口的 ledger.phase 在分析阶段也会说「running」,
  // 前端一律先看 intake.phase;没有承接摘要的项目按完成核准与项目状态兜底)
  const ledgerPhase =
    project.intake?.phase ?? (project.completionStatus === "pending" ? "confirm" : project.status === "done" ? "done" : "running");
  // 「节点台账」标签只在台账项目(转科技经办线)进入推进中(或之后)时出现;动议线任何阶段都没有
  const ledgerOpen = isLedger && !motionLine && (ledgerPhase === "running" || ledgerPhase === "confirm" || ledgerPhase === "done");
  // 行动引导:轮到当前用户做什么(完成核准 → 承接 → 表决 → PM 推进 → 提交人改单;详见 lib/action-guide.ts)
  const guideMissing = items.filter((i) => i.required && i.stageSeq === cur?.seq && i.status !== "done" && i.status !== "cancelled");
  const guideRaw = guideFor(me, project, guideMissing, { newFlow });
  // 台账/动议两条线的最终确认都不是「核准完成申请」:没有人申请,是系统自动提交的——
  // 台账线的面板在「节点台账」里;动议线的在「承接」的流程优化卡里,文案随线走
  const guide =
    guideRaw && project.completionStatus === "pending" && (isLedger || motionLine)
      ? motionLine
        ? { ...guideRaw, title: "动议已上报「已完成」，等你最终确认", detail: "通过后项目完成；退回则动议回到「优化中」。确认入口在「承接」的流程优化卡里。", cta: "去最终确认" }
        : { ...guideRaw, title: "全部节点已处理完,等你最终确认", detail: "通过后项目完成;个别节点要重做就点名退回,项目回到推进中。", cta: "去最终确认" }
      : guideRaw;
  // 「承接」标签只对第一个阶段是承接阶段的项目存在;地址栏写了 tab=intake 而项目没有承接阶段时回落到概览
  const intakeOpen = !!project.intake && !project.intake.legacy;
  const activeTab: DetailTab =
    tab === "gate"
      ? atIntake
        ? "intake"
        : "review"
      : tab === "intake" && !intakeOpen
        ? "overview"
        : tab === "ledger" && !ledgerOpen
          ? atIntake
            ? "intake"
            : "overview"
          : tab === "review" && isLedger
            ? "overview"
            : tab ?? "overview";
  const awaitFinal = project.status === "active" && !!project.intake?.finalPending && project.can.final;
  const awaitTriage = project.status === "active" && !project.hasPm && project.can.assign && !!project.intake;
  const intakePrimary = myIntakeAction(project);
  // 台账模式的元信息:逾期汇总(页头徽章)
  const ledgerOverdue = ledger ? ledger.summary.overdue1 + ledger.summary.overdue2 + ledger.summary.overdue3 : 0;
  const ledgerBadge = isLedger ? ledgerPhaseBadge(ledgerPhase, project.status, newFlow && project.completionStatus === "pending") : null;

  const ctx: DetailCtx = {
    project,
    me,
    users,
    process,
    items,
    comments,
    refresh: loadAll,
    patchProject,
    goTab,
    focusNode,
    setFocusNode,
    setMembersOpen,
    setUpdateOpen,
    setFlowChartOpen,
  };

  // 新流程(2026-12-25 起):整页走方案 A「一步一步走」外壳(project-shell.tsx),老界面不再渲染
  if (intakeView?.newFlow === true) {
    return <NewFlowShell ctx={ctx} intakeView={intakeView} ledger={ledger} setLedger={setLedger} ledgerNode={ledgerNode} setLedgerNode={setLedgerNode} />;
  }

  return (
    <>
      <PageHead
        title={project.name}
        size="md"
        back={{ href: "/projects", label: "流程项目" }}
        subtitle={process?.description || undefined}
      >
        {intakePrimary ? (
          <button type="button" onClick={() => goTab("intake")} className="btn btn-primary !h-10">
            {intakePrimary.includes("指派") ? <Users className="h-4 w-4" /> : <Route className="h-4 w-4" />} {intakePrimary}
          </button>
        ) : (
          project.can.assign && project.status === "active" && !project.hasPm && (
            <button type="button" onClick={() => setMembersOpen(true)} className="btn btn-primary !h-10">
              <Users className="h-4 w-4" /> 指派 PM
            </button>
          )
        )}
        {!atIntake && project.status === "active" && cur?.status === "in_progress" && project.can.manage && cur.gate && (
          <button type="button" onClick={() => goTab("review")} className="btn btn-primary !h-10">
            <FileSignature className="h-4 w-4" /> 提交 {cur.gate}
          </button>
        )}
        {!atIntake && iCanReviewCurrent && (
          <button type="button" onClick={() => goTab("review")} className="btn btn-primary !h-10">
            <FileSignature className="h-4 w-4" /> 去{cur.gate}表决
          </button>
        )}
        {/* 台账模式没有简报:进度由系统按节点状态自动汇总,不出现人工汇报入口 */}
        {project.can.manage && project.status === "active" && project.hasPm && !isLedger && (
          <button type="button" onClick={() => setUpdateOpen(true)} className="btn btn-glass !h-10">
            写简报
          </button>
        )}
        {/* 台账线等 PMO 最终确认:PMO 与管理员的直达入口;动议线的确认在「承接」的流程优化卡里,不放这颗 */}
        {isLedger && !motionLine && ledgerPhase === "confirm" && ledger?.can.confirm && (
          <button type="button" onClick={() => goTab("ledger")} className="btn btn-primary !h-10">
            <ListChecks className="h-4 w-4" /> 最终确认
          </button>
        )}
        {canAssignMembers(project.can) && project.status !== "done" && project.status !== "cancelled" && (
          <button type="button" onClick={() => setMembersOpen(true)} className="btn btn-glass !h-10">
            <UserCog className="h-4 w-4" /> 成员
          </button>
        )}
        {/* 交给 BH 管理 / 收回:项目 PM(CTO 与管理员兜底)的动作;被交给的 BH 自己不显示这两颗 */}
        {project.can.transfer && project.status === "active" && !project.managerId && project.hasPm && !project.can.isManager && (
          <button type="button" onClick={() => setTransferOpen(true)} className="btn btn-glass !h-10">
            <Users className="h-4 w-4" /> 交给 BH 管理
          </button>
        )}
        {project.can.takeBack && project.status === "active" && project.managerId && !project.can.isManager && (
          <button type="button" onClick={() => setTakeBackAsk(true)} className="btn btn-glass !h-10">
            <Undo2 className="h-4 w-4" /> 收回
          </button>
        )}
        {canEditFlow && (
          <button
            type="button"
            onClick={() => {
              setFlowEdit("chart");
              goTab("flow");
            }}
            className="btn btn-glass !h-10"
            title="修改当前流程定义（To-Be 工作副本）"
          >
            <Pencil className="h-4 w-4" /> 修改流程
          </button>
        )}
        <button type="button" onClick={() => setFlowChartOpen(true)} className="btn btn-glass !h-10">
          流程图
        </button>
        <ExportMenu id={project.id} name={project.name} />
      </PageHead>

      {/* 行动卡:轮到你才出现,轮不到时页面与现状一致;台账线带去「节点台账」,动议线带去「承接」 */}
      {guide && (
        <ActionGuideCard
          guide={guide}
          className="mb-4"
          onGo={(t) => {
            if (project.completionStatus === "pending" && t === "overview") {
              if (isLedger && !motionLine) return void goTab("ledger");
              if (motionLine) return void goTab("intake");
            }
            goTab(t);
          }}
          onEditSubmission={() => process && setEditSubmission(process)}
        />
      )}

      {/* 元信息 */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <span className={cn(statusClass(project.status), "!h-[24px]")}>{STATUS_LABEL[project.status]}</span>
        {project.status === "active" && project.progress && project.progress.state !== "ok" && !isLedger && (
          <span className={cn(progressChipClass(project.progress.state), "!h-[24px] !px-3 text-[12.5px]")}>
            <i className="dot" aria-hidden="true" />
            {PROGRESS_LABEL[project.progress.state]}
          </span>
        )}
        {isLedger && ledgerBadge ? (
          // 台账模式:项目只有一串状态,没有阶段
          <span className={cn(ledgerBadge.cls, "!h-[24px]")}><span className="dot" aria-hidden="true" />{ledgerBadge.label}</span>
        ) : (
          <>
            {project.status === "active" && cur && (
              <span className="badge badge-blue !h-[24px]">
                阶段 {cur.seq} · {cur.name} · {stageStatusText(project, cur.status)}
              </span>
            )}
            {project.status === "active" && <PendingOnBadge on={project.pendingOn} />}
          </>
        )}
        {isLedger && ledgerOverdue > 0 && (
          <span className="badge badge-warn !h-[24px]">
            逾期 {ledgerOverdue} 个节点{ledger && ledger.summary.maxOverdueDays > 0 ? ` · 最长 ${ledger.summary.maxOverdueDays} 天` : ""}
          </span>
        )}
        {project.status === "active" && <span className={cn(healthClass(project.health), "!h-[24px]")}>健康度 · {HEALTH_LABEL[project.health]}</span>}
        <span className={cn(priorityClass(project.priority), "!h-[24px]")}>优先级 {PRIORITY_LABEL[project.priority]}</span>
        {/* 整体交给 BH 管理中;被交到的 BH 看到的是对自己的说法 */}
        {project.managerId && (
          <span className="badge !h-[24px]" title="整个项目交给这位 BH 管理，TA 在这个项目里与 PM 同权">
            {project.can.isManager ? "由你代管" : `由 ${project.managerName || "BH"} 管理`}
          </span>
        )}
        {/* 被交给管理的 BH:进来就知道这是谁交给自己的 */}
        {project.can.isManager && (
          <span className="badge badge-plain !h-[24px]">这个项目由 {project.leadPmName || "PM"} 交给你管理</span>
        )}
        {/* 提交人:谁填的这条流程。存量数据解析不出账号时,只能退回表单里填的申报人,如实标成「申报人」 */}
        {project.createdByName ? (
          <span className="badge !h-[24px]" title="提交这条流程的人">
            提交人 {project.createdByName}
          </span>
        ) : project.applicant ? (
          <span className="badge !h-[24px]">申报人 {project.applicant}</span>
        ) : null}
        {project.stats.overdue > 0 && <span className="badge badge-warn !h-[24px] font-data">{project.stats.overdue} 项逾期</span>}
        {project.dueDate && <span className="font-data text-xs text-[color:var(--ink-2)]">目标 {project.dueDate}</span>}
      </div>

      {/* 台账模式:页面顶部是项目状态轨(老项目六格;新流程七格,含 PM 核实与流程优化 / CTO 评估的分叉) */}
      {isLedger && (
        <div className="mb-4 w-0 min-w-full overflow-x-auto">
          <LedgerLifeRail project={project} phase={ledgerPhase} newFlow={newFlow} branchValue={branchValue} />
        </div>
      )}

      {/* 标签栏:台账模式没有关卡评审,「评审」标签整个收起;「节点台账」进入推进中后出现 */}
      <div className="seg mb-4 max-w-[620px] overflow-x-auto">
        {TABS.filter(({ id: t }) => (t !== "intake" || intakeOpen) && (t !== "ledger" || ledgerOpen) && (t !== "review" || !isLedger)).map(({ id: t, label, icon: Icon }) => (
          <button key={t} type="button" onClick={() => goTab(t)} className={cn("gap-1.5", activeTab === t && "on")} aria-current={activeTab === t ? "page" : undefined}>
            <Icon className="h-3.5 w-3.5" />
            {label}
            {t === "plan" && openItems > 0 && <span className="font-data text-[11px] font-normal text-[color:var(--ink-3)]">{openItems}</span>}
            {/* 停在承接阶段时,待我表决的提示挂在「承接」上;此外 PMO 的初析指派与终审也在这里提示 */}
            {t === "intake" && (awaitTriage || awaitFinal) && !iCanReviewCurrent && <span className="size-1.5 rounded-full bg-[color:var(--amber)]" aria-label="等我处理" />}
            {t === (atIntake ? "intake" : "review") && cur?.status === "in_review" && iCanReviewCurrent && (
              <span className="size-1.5 rounded-full bg-[color:var(--red)]" aria-label="待我表决" />
            )}
            {t === "ledger" && !motionLine && ledgerPhase === "confirm" && ledger?.can.confirm && <span className="size-1.5 rounded-full bg-[color:var(--indigo)]" aria-label="等我确认" />}
          </button>
        ))}
      </div>

      {/* 标签内容:切换时 fadeRise 一次(240ms)。key=activeTab,只有切换标签才重放;
          页面刷新 / 数据重取不换 key,不会整页重放 */}
      <motion.div key={activeTab} {...tabMotion}>
        {activeTab === "intake" && <IntakeTab ctx={ctx} ledgerMode={isLedger} />}
        {activeTab === "ledger" && ledger && (
          <LedgerTab ledger={ledger} project={project} me={me} onLedger={setLedger} onRefresh={loadAll} focusNode={ledgerNode} onFocusConsumed={() => setLedgerNode(null)} />
        )}
        {activeTab === "overview" && (
          <OverviewTab
            ctx={ctx}
            onStatus={setStatusAsk}
            isLedger={isLedger}
            ledgerPhase={ledgerPhase}
            newFlow={newFlow}
            branchValue={branchValue}
            branchNodes={intakeView?.branch?.customNodes}
          />
        )}
        {activeTab === "plan" && <PlanTab ctx={ctx} focusItem={focusItem} clearFocus={() => setFocusItem(null)} />}
        {activeTab === "review" && <ReviewTab ctx={ctx} />}
        {activeTab === "flow" && <FlowTab ctx={ctx} autoEdit={flowEdit} onAutoEditDone={() => setFlowEdit(null)} />}
        {activeTab === "activity" && <ActivityTab ctx={ctx} />}
      </motion.div>

      {membersOpen && (
        <MembersDialog project={project} users={users} onClose={() => setMembersOpen(false)} onSaved={loadAll} />
      )}
      {updateOpen && <UpdateDialog ctx={ctx} onClose={() => setUpdateOpen(false)} />}
      {flowChartOpen && process && (
        <FlowChartModal onClose={() => setFlowChartOpen(false)} source={{ name: project.name, steps: process.steps }} />
      )}
      {/* 提交人(无岗位)从行动卡进入的改单弹层;保存后整页刷新 */}
      {editSubmission && (
        <EditProcessModal
          process={editSubmission}
          onClose={() => setEditSubmission(null)}
          onSaved={() => {
            setEditSubmission(null);
            void loadAll();
          }}
        />
      )}

      {statusAsk && <StatusDialog project={project} ask={statusAsk} onClose={() => setStatusAsk(null)} onSaved={loadAll} />}

      {/* 交给 BH 管理:只列这个项目里的 BH,一人一颗「交给 TA」 */}
      {transferOpen && (
        <Dialog onClose={() => setTransferOpen(false)} labelledBy="transfer-title" className="max-w-[480px]">
          <DialogHeader
            id="transfer-title"
            title="交给 BH 管理"
            subtitle="交给谁，谁就能像 PM 一样推进这个项目：排任务、提交评审、写简报。你随时可以收回。"
            onClose={() => setTransferOpen(false)}
          />
          {(() => {
            const handlers = project.members.filter((m) => m.role === "handler");
            if (handlers.length === 0) {
              return (
                <>
                  <p className="mt-4 text-[13px] leading-relaxed text-[color:var(--ink-2)]">这个项目还没有 BH，先添加一位 BH 再交给 TA 管理。</p>
                  <DialogActions>
                    <button type="button" onClick={() => setTransferOpen(false)} className="btn btn-glass">
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTransferOpen(false);
                        setMembersOpen(true);
                      }}
                      className="btn btn-primary"
                    >
                      <UserCog className="h-4 w-4" /> 去添加成员
                    </button>
                  </DialogActions>
                </>
              );
            }
            return (
              <div className="mt-4 grid gap-1.5">
                {handlers.map((m) => (
                  <div
                    key={m.userId}
                    className="flex items-center gap-3 rounded-2xl bg-white/55 px-3.5 py-2.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]"
                  >
                    <Avatar name={m.displayName} size={30} />
                    <span className="min-w-0 flex-1">
                      <b className="block truncate text-[14px] font-semibold text-neutral-900">{m.displayName}</b>
                      <span className="text-xs text-[color:var(--ink-2)]">BH · 业务经办</span>
                    </span>
                    <button
                      type="button"
                      disabled={managerBusy}
                      onClick={() => void setManager(m.userId, m.displayName)}
                      className="btn btn-primary !h-9 shrink-0 !px-4 text-[13px] disabled:opacity-50"
                    >
                      交给 TA
                    </button>
                  </div>
                ))}
              </div>
            );
          })()}
        </Dialog>
      )}

      {/* 收回:再确认一次,被收回的人会收到通知 */}
      {takeBackAsk && project.managerId && (
        <Dialog onClose={() => setTakeBackAsk(false)} labelledBy="takeback-title" className="max-w-[440px]">
          <DialogHeader
            id="takeback-title"
            title="收回"
            subtitle={`收回后，${project.managerName || "TA"} 就不能再替你管理这个项目。TA 会收到通知。`}
            onClose={() => setTakeBackAsk(false)}
          />
          <DialogActions>
            <button type="button" onClick={() => setTakeBackAsk(false)} className="btn btn-glass">
              取消
            </button>
            <button type="button" disabled={managerBusy} onClick={() => void setManager("", "")} className="btn btn-primary">
              确认收回
            </button>
          </DialogActions>
        </Dialog>
      )}
    </>
  );
}

/** 导出:Markdown 报告(给人看)或 JSON(完整数据) */
/** 导出:Markdown 报告(给人看)或 JSON(完整数据)。方案 A 外壳的页头也用 */
export function ExportMenu({ id, name }: { id: string; name: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const run = async (json: boolean) => {
    setOpen(false);
    try {
      const { blob, filename } = await authFetchBlob(`/api/projects/${id}/export${json ? "?format=json" : ""}`, {}, `${name}.${json ? "json" : "md"}`);
      saveBlob(blob, filename);
      toast.success("已导出", { description: filename });
    } catch (e) {
      if (!(e instanceof Error && e.message === "UNAUTHORIZED")) toast.error("导出失败", { description: e instanceof Error ? e.message : "请重试" });
    }
  };

  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-haspopup="menu" className="btn btn-glass !h-10">
        <Download className="h-4 w-4" /> 导出
        <ChevronDown className="h-3.5 w-3.5 opacity-60" />
      </button>
      {open && (
        <div
          role="menu"
          className="glass-card absolute right-0 top-[calc(100%+6px)] z-30 w-[240px] !rounded-[18px] p-1.5"
        >
          <button type="button" role="menuitem" onClick={() => void run(false)} className="flex w-full items-start gap-2.5 rounded-[13px] px-3 py-2.5 text-left transition hover:bg-white/70">
            <FileText className="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--tint)]" />
            <span>
              <span className="block text-[14px] font-semibold text-neutral-900">Markdown 报告</span>
              <span className="block text-xs text-[color:var(--ink-2)]">基本信息、需求承接、阶段与评审、工作项、简报、指标、时间线</span>
            </span>
          </button>
          <button type="button" role="menuitem" onClick={() => void run(true)} className="flex w-full items-start gap-2.5 rounded-[13px] px-3 py-2.5 text-left transition hover:bg-white/70">
            <Braces className="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--indigo-deep)]" />
            <span>
              <span className="block text-[14px] font-semibold text-neutral-900">JSON 数据</span>
              <span className="block text-xs text-[color:var(--ink-2)]">同一份内容的结构化形式，便于二次处理</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

/* ---------------- 推进结论条 + 需要你留意的 ---------------- */

/** 结论条的四种配色:琥珀=没动静、靛蓝=在等别人、红=已超期/卡住了、绿=顺利 */
const VERDICT_TONE: Record<"amber" | "indigo" | "red" | "green", { bg: string; bead: string; ring: string; shadow: string }> = {
  amber: { bg: "linear-gradient(180deg, rgba(255,247,235,0.9), rgba(255,243,224,0.72))", bead: "linear-gradient(180deg,#ffb340,var(--amber))", ring: "rgba(255,149,0,0.3)", shadow: "rgba(154,98,0,0.4)" },
  indigo: { bg: "linear-gradient(180deg, rgba(240,240,255,0.9), rgba(238,238,255,0.72))", bead: "linear-gradient(180deg,#7b79ff,var(--indigo))", ring: "rgba(88,86,214,0.3)", shadow: "rgba(70,68,200,0.4)" },
  red: { bg: "linear-gradient(180deg, rgba(255,241,240,0.9), rgba(255,236,235,0.72))", bead: "linear-gradient(180deg,#ff7a6e,var(--red))", ring: "rgba(255,59,48,0.3)", shadow: "rgba(201,38,29,0.4)" },
  green: { bg: "linear-gradient(180deg, rgba(238,250,241,0.9), rgba(232,248,236,0.72))", bead: "linear-gradient(180deg,#5bd97c,var(--green))", ring: "rgba(52,199,89,0.35)", shadow: "rgba(34,113,58,0.4)" },
};

const verdictToneOf = (state: ProgressUnit["state"]): "amber" | "indigo" | "red" | "green" => (state === "stall" ? "amber" : state === "wait" ? "indigo" : state === "ok" || state === "done" ? "green" : "red");

/**
 * 概览顶部的推进结论:一句话说清「这个项目现在怎么样、有什么要你处理」,下面只列要留意的几件,
 * 其余收进折叠条。每一行只有一颗按钮,按 unit.action 给(去写 / 提醒一下 / 我自己来写 / 确认 / 去看看)。
 */
function ProgressPanel({ ctx }: { ctx: DetailCtx }) {
  const { project, me, refresh, goTab, setFocusNode } = ctx;
  const prog = project.progress;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [foldOpen, setFoldOpen] = useState(false);
  /** 这次打开页面里已经提醒过的单元:再点就变成「我自己来写」(催过了还没用,收回自己写) */
  const [reminded, setReminded] = useState<Set<string>>(new Set());

  if (project.status !== "active" || !prog) return null;

  const atIntake = inIntakeStage(project);
  const open = prog.units.filter((u) => !u.done);
  const attention = open.slice(0, 6);
  const shown = new Set(attention.map((u) => u.key));
  const rest = prog.units.filter((u) => !shown.has(u.key));
  const doneRest = rest.filter((u) => u.done).length;
  const waitRest = rest.filter((u) => u.state === "wait").length;
  const todoRest = rest.filter((u) => u.state === "todo").length;

  const waitNames = [...new Set(prog.units.filter((u) => u.state === "wait").map((u) => u.ownerName).filter(Boolean))];
  const namePair = waitNames.slice(0, 2).join("、");
  const blockCount = prog.units.filter((u) => u.state === "block").length || prog.todo;

  // 结论句:每种状态一句,数字来自服务端的推进摘要;同一件事不在行动卡与结论条里说两遍
  const head =
    prog.state === "stall"
      ? prog.stalledDays > 0
        ? `这个项目 ${prog.stalledDays} 天没动了，还差 ${prog.todo + prog.waiting} 件事`
        : `还差 ${prog.todo + prog.waiting} 件事没做完`
      : prog.state === "wait"
        ? prog.stalledDays > 0
          ? prog.waitDays > 0
            ? `在等 ${namePair || "别人"}，已经 ${prog.waitDays} 天`
            : `在等 ${namePair || "别人"}，已经 ${prog.stalledDays} 天`
          : `在等 ${namePair || "别人"}`
        : prog.state === "late"
          ? `这一步晚了 ${prog.lateDays || prog.stalledDays} 天，还差 ${prog.todo + prog.waiting} 件事`
          : prog.state === "block"
            ? `有 ${blockCount} 件事卡住了`
            : "一切顺利，没有要你处理的事";
  const sub =
    prog.state === "stall"
      ? [prog.waiting > 0 ? `其中 ${prog.waiting} 件在等${namePair || "别人"}` : "", prog.mine > 0 ? `${prog.mine} 件要你自己写` : ""].filter(Boolean).join("，")
      : prog.state === "ok"
        ? ""
        : prog.reason;

  const tone = VERDICT_TONE[verdictToneOf(prog.state)];

  /** 一行上的「去写 / 去看看」:落到对应标签;节点带 node / line 参数,打开后滚到并聚焦输入框。
   *  台账节点落在「节点台账」,顺带打开那行的详情抽屉 */
  const goUnit = (u: ProgressUnit) => {
    const tab = unitTab(u);
    if (tab === "intake") {
      if (u.nodeKey && u.line) setFocusNode({ node: u.nodeKey, line: u.line });
      goTab("intake");
    } else if (tab === "ledger") {
      goTab("ledger", { node: u.nodeKey || undefined });
    } else {
      goTab(tab);
    }
  };

  /** 「提醒一下 / 我自己来写 / 确认」:写接口 + 刷新;失败时后端给的话直接给人看 */
  const runUnitAction = async (u: ProgressUnit) => {
    setBusyKey(u.key);
    try {
      if (u.action === "remind") {
        await authFetch(`/api/projects/${project.id}/progress/remind`, { method: "POST", body: JSON.stringify({ key: u.key }) });
        toast.success(`已提醒 ${u.ownerName || "对方"}`, { description: u.title });
        setReminded((prev) => new Set(prev).add(u.key));
      } else if (u.action === "takeover") {
        await authFetch(`/api/projects/${project.id}/intake/nodes/takeover`, { method: "POST", body: JSON.stringify({ line: u.line, key: u.nodeKey }) });
        toast.success("已收回，由你自己写", { description: u.title });
        setReminded((prev) => { const next = new Set(prev); next.delete(u.key); return next; });
      } else if (u.action === "confirm") {
        await authFetch(`/api/projects/${project.id}/intake/nodes/confirm`, { method: "POST", body: JSON.stringify({ line: u.line, key: u.nodeKey }) });
        toast.success("已确认", { description: u.title });
      }
      await refresh();
    } catch (e) {
      toast.error("操作没成功", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusyKey(null);
    }
  };

  /** 行上的按钮动作:交出去还没写的原因,今天提醒过之后就换成「我自己来写」——每行始终只有一颗按钮 */
  const actionOf = (u: ProgressUnit) =>
    u.action === "remind" && u.kind === "node" && project.can.manage && reminded.has(u.key) ? "takeover" : u.action;

  const rowButton = (u: ProgressUnit) => {
    const action = actionOf(u);
    const label = unitButtonLabel(action);
    if (!label || u.done) return null;
    if (action === "remind" || action === "takeover" || action === "confirm") {
      return (
        <button type="button" disabled={busyKey === u.key} onClick={() => void runUnitAction(u)} className="btn btn-glass !h-9 shrink-0 !px-4 text-[13px] disabled:opacity-50">
          {label}
        </button>
      );
    }
    return (
      <button type="button" onClick={() => goUnit(u)} className="btn btn-primary !h-9 shrink-0 !px-4 text-[13px]">
        {label}
      </button>
    );
  };

  const row = (u: ProgressUnit) => {
    const owner = u.ownerName && u.ownerId !== me.id ? `${u.ownerName} · ` : "";
    return (
      <div key={u.key} className="pm-item">
        <span className="pm-dot" style={{ background: progressDotColor(u.state) }} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <b className="block text-[14.5px] font-semibold leading-snug tracking-[-0.005em] text-neutral-900">
            {owner}
            {u.title}
          </b>
          <span className="mt-0.5 block text-[12.5px] leading-relaxed text-[color:var(--ink-2)]">{u.done ? "已完成" : unitNote(u)}</span>
        </span>
        {rowButton(u)}
      </div>
    );
  };

  const restDesc = [doneRest > 0 ? `已完成 ${doneRest} 件` : "", waitRest > 0 ? `在等别人 ${waitRest} 件` : "", todoRest > 0 ? `还没轮到 ${todoRest} 件` : ""]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      {/* 一句话结论 */}
      <div
        role="status"
        className="grid grid-cols-[40px_minmax(0,1fr)] items-center gap-3.5 rounded-[20px] px-4 py-3.5 sm:grid-cols-[40px_minmax(0,1fr)_auto]"
        style={{ background: tone.bg, boxShadow: `inset 0 1px 0 rgba(255,255,255,0.85), inset 0 0 0 0.5px ${tone.ring}, 0 8px 22px -14px ${tone.shadow}` }}
      >
        <span
          className="grid size-10 place-items-center rounded-[13px] text-white"
          style={{ background: tone.bead, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.35), 0 4px 10px -4px rgba(23,42,80,0.3)" }}
          aria-hidden="true"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            {prog.state === "ok" ? <path d="M9 12l2 2 4-4" /> : (
              <>
                <circle cx="12" cy="12" r="9" />
                <path d="M12 8v4m0 4h.01" />
              </>
            )}
          </svg>
        </span>
        <span className="min-w-0">
          <b className="block text-[15.5px] font-semibold leading-snug tracking-[-0.01em] text-neutral-900">{head}</b>
          {sub && <span className="mt-0.5 block break-words text-[13px] leading-relaxed text-[color:var(--ink-2)]">{sub}</span>}
        </span>
        {prog.state !== "ok" && (
          <button type="button" onClick={() => (atIntake ? goTab("intake") : goTab("plan"))} className="btn btn-primary col-span-2 !h-[38px] !px-5 text-[14px] sm:col-span-1">
            去处理
          </button>
        )}
      </div>

      {/* 需要你留意的:未完成的前 6 件,其余收进折叠条 */}
      {open.length > 0 && (
        <section className="glass-card p-5">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
            需要你留意的
            <span className="badge badge-plain !h-[20px] font-data text-[11px]">{open.length}</span>
          </h2>
          <div className="mt-3">
            {attention.map(row)}
            {rest.length > 0 && (
              <>
                {foldOpen && rest.map(row)}
                <button type="button" className="act-more !mt-2.5" aria-expanded={foldOpen} onClick={() => setFoldOpen((v) => !v)}>
                  {foldOpen ? "收起" : `其他 ${rest.length} 件事都不用管${restDesc ? `：${restDesc}` : ""}`}
                  <ChevronDown className={cn("h-4 w-4 transition-transform", foldOpen && "rotate-180")} aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        </section>
      )}
    </>
  );
}

/* ---------------- 概览 ---------------- */

export function OverviewTab({
  ctx,
  onStatus,
  isLedger,
  ledgerPhase,
  newFlow,
  branchValue,
  branchNodes,
}: {
  ctx: DetailCtx;
  onStatus: (s: "on_hold" | "active" | "done" | "cancelled") => void;
  isLedger: boolean;
  ledgerPhase: string;
  /** 新流程(2026-12-25 起):概览要列出分行自定义节点与原因(科技经办线) */
  newFlow?: boolean;
  branchValue?: "custom" | "motion" | null;
  /** 已标的分行自定义节点与原因(承接详情接口的 branch.customNodes) */
  branchNodes?: { key: string; reason: string }[];
}) {
  const { project, items, comments, users, process, patchProject, refresh } = ctx;
  const cur = project.stages[project.currentStage - 1];
  const required = items.filter((i) => i.required && i.stageSeq === cur.seq);
  const doneRequired = required.filter((i) => i.status === "done").length;
  const missingRequired = required.filter((i) => i.status !== "done" && i.status !== "cancelled");
  const latestUpdate = comments.find((c) => c.kind === "update");
  const canEdit = project.can.manage && project.status === "active";
  const conclusion = String(project.analysis?.conclusion ?? "");
  const pms = project.members.filter((m) => m.role === "pm");
  const handlers = project.members.filter((m) => m.role === "handler");
  const devs = project.members.filter((m) => m.role === "dev");
  const viewers = project.members.filter((m) => m.role === "viewer");
  const ctos = users.filter((u) => u.jobRole === "cto");
  const acceptStage = acceptStageOf(project);
  const acceptPassed = acceptStage?.status === "approved" || acceptStage?.status === "skipped";

  // 完成核准:PMO 通过/退回 PM 发起的完成申请(服务端逐请求校验,这里只是入口)
  const [completionBusy, setCompletionBusy] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const decideCompletion = async (decision: "approve" | "reject", note: string) => {
    setCompletionBusy(true);
    try {
      const p = await authFetch<ProjectView>(`/api/projects/${project.id}/completion`, {
        method: "POST",
        body: JSON.stringify({ decision, note }),
      });
      void refresh();
      setRejectOpen(false);
      setRejectNote("");
      toast.success(decision === "approve" ? "已核准完成" : "已退回申请", {
        description: decision === "approve" ? `「${project.name}」已标记为完成` : "项目继续推进，发起人已收到通知",
      });
    } catch (e) {
      if (!(e instanceof Error && e.message === "UNAUTHORIZED")) toast.error("操作失败", { description: e instanceof Error ? e.message : "请重试" });
    } finally {
      setCompletionBusy(false);
    }
  };

  const stageBody = useMemo(() => {
    if (!cur) return null;
    if (project.status !== "active") return null;
    if (cur.status === "in_review") {
      // 轮到你表决的提示由行动卡与页头按钮承担;这里把等待说明带上进度
      const votesDone = project.review?.reviewers?.filter((r) => r.decision !== "pending").length ?? 0;
      const votesTotal = project.review?.reviewers?.length ?? 0;
      return (
        <>
          <p className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">
            「{cur.gate}」评审中（{MODE_LABEL[cur.mode]} · 第 {project.review?.round ?? 1} 轮）。
            {votesTotal > 0 ? ` 已表决 ${votesDone}/${votesTotal}` : ""}，通过后自动进入下一阶段并通知全体成员。
          </p>
        </>
      );
    }
    if (cur.status === "in_progress") {
      if (!project.hasPm) {
        return <p className="text-[13px] leading-relaxed text-[color:var(--amber-deep)]">尚未指派 PM。指派后项目正式启动，进入「{cur.name}」。</p>;
      }
      if (!cur.gate) {
        return <p className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">流程已上线。持续跟踪运营指标，积累的优化项可以再次立项。</p>;
      }
      return (
        <p className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">
          完成下列必交付物后，由 PM 提交「{cur.gate}」（{cur.reviewerRole === "cto" ? "CTO" : "BH"}
          {MODE_LABEL[cur.mode]}）。
        </p>
      );
    }
    return null;
  }, [cur, project]);

  // 停在承接阶段时,「当前阶段」卡片解释这一段怎么走,并把人带到「承接」标签
  const atIntake = inIntakeStage(project);
  const intakePhase = project.intake?.phase ?? "done";
  const intakeBody: Record<string, string> = {
    triage: `流程已收集。自动诊断出线下节点 ${project.intake?.offline ?? 0} 个、系统不互通 ${project.intake?.interop ?? 0} 个、无法移动端 ${project.intake?.mobile ?? 0} 个，等 PMO 完成初级分析并指派 PM。`,
    assign: "PMO 已完成初级分析，等待指派一名或多名 PM 承接。",
    // 新流程的两个环节:PM 核实流程(标分行自定义节点、定线)与流程优化(动议在另一个系统)
    verify: "PM 正在核实流程图:把分行自定义的节点标出来并各写一句原因,然后定线——转给科技经办(整条按分行实施),或走流程优化(去另一个系统提动议)。",
    motion: project.completionStatus === "pending"
      ? "动议已上报「已完成」,等 PMO 最终确认;退回则回到「优化中」。"
      : "流程优化线:动议在另一个系统提交后,在「承接」里登记一条,之后持续上报进度(已提交 / 优化中 / 已完成)。",
    advance: "PM 正按优先级推进：① 线下节点转线上 → ② 系统不互通 → ③ 线上节点移动化。原因与解决方案齐备后，提交 CTO 做技术可行性评估。",
    assess: `CTO 正在评估技术可行性（${cur?.gate ?? ""}，第 ${project.review?.round ?? 1} 轮）。通过后整体流程与方案交 PMO 终审。`,
    final: "技术可行性评估已通过，等 PMO 终审；终审通过后进入下一阶段。",
    done: "",
    // 台账模式的两个环节:没有阶段与关卡,推进以问题节点为单位
    running: "分析已定责。项目按「节点台账」推进:每个问题节点一行,改状态、定负责人、盯结束日都在那里。",
    // 优化线的 confirm:等 PMO 最终确认的是动议,不是节点台账
    confirm:
      newFlow && branchValue === "motion"
        ? "动议已上报「已完成」,等 PMO 最终确认;通过后项目完成,退回则回到「优化中」。确认入口在「承接」的流程优化卡里。"
        : "全部问题节点都处理完了,等 PMO 最终确认;通过后项目完成。",
  };
  const intakeAction = myIntakeAction(project);

  const inlineSelect = "field !h-8 !px-2.5 !text-[13px] w-auto min-w-[64px]";

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        {/* 推进结论条 + 需要你留意的(行动卡下方、阶段进度上方) */}
        <ProgressPanel ctx={ctx} />
        {/* 阶段进度:台账模式没有阶段,状态轨已在页面顶部,这里只留当前状态说明 */}
        <section className="glass-card p-5">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">{isLedger ? "项目状态" : "阶段进度"}</h2>
          {/* w-0 + min-w-full:可横滑的宽内容不再把自身宽度报给祖先,窄屏下卡片不会被撑宽 */}
          <div className="w-0 min-w-full overflow-x-auto pb-1 pt-3">
            {!isLedger && <StageRail stages={project.stages} current={project.currentStage} finalSeq={awaitingFinal(project) ? project.currentStage : undefined} />}
          </div>

          {cur && (
            <div className="mt-4 rounded-2xl bg-white/55 p-4 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[15px] font-semibold text-neutral-900">
                  {isLedger ? "当前状态" : `当前：阶段 ${cur.seq} · ${cur.name}`}
                </h3>
                {/* 项目已结束(完成 / 取消 / 搁置)时显示项目状态,而不是阶段自己的"进行中" */}
                <span className={cn(project.status === "active" ? "badge badge-plain" : statusClass(project.status), "!h-[20px] text-[11px]")}>
                  {project.status === "active" ? (isLedger ? ledgerPhaseBadge(ledgerPhase, project.status).label : stageStatusText(project, cur.status)) : STATUS_LABEL[project.status]}
                </span>
                {cur.gate && !isLedger && <span className="badge badge-indigo !h-[20px] text-[11px]">{cur.gate}</span>}
                {cur.enteredAt && <span className="font-data text-[11px] text-[color:var(--ink-3)]">始于 {fmtDateTime(cur.enteredAt)}</span>}
                {!atIntake && !isLedger && (
                  <span className="badge badge-blue ml-auto !h-[20px] font-data text-[11px]">
                    必交付 {doneRequired}/{required.length}
                  </span>
                )}
              </div>
              {atIntake || isLedger ? (
                <>
                  {/* 承接阶段的准入条件是承接方案;模板里的必交付物在提交评估时自动记为完成,不在这里列 */}
                  <p className="mt-2 text-[13px] leading-relaxed text-[color:var(--ink-2)]">{intakeBody[intakePhase]}</p>
                  <div className="mt-3 flex flex-wrap gap-2.5">
                    <button type="button" onClick={() => ctx.goTab("intake")} className={cn("btn !h-10", intakeAction ? "btn-primary" : "btn-glass")}>
                      <Route className="h-4 w-4" aria-hidden="true" /> {intakeAction || "查看承接"}
                    </button>
                    {/* 台账项目进入推进中后,主出口是节点台账 */}
                    {isLedger && (ledgerPhase === "running" || ledgerPhase === "confirm" || ledgerPhase === "done") && (
                      <button type="button" onClick={() => ctx.goTab("ledger")} className="btn btn-primary !h-10">
                        <ListChecks className="h-4 w-4" aria-hidden="true" /> {ledgerPhase === "confirm" ? "去看最终确认" : "去节点台账"}
                      </button>
                    )}
                  </div>
                </>
              ) : (
                stageBody
              )}

              {!atIntake && required.length > 0 && (
                <ul className="mt-3 grid gap-1.5 sm:grid-cols-2">
                  {required.map((r) => (
                    <li key={r.id} className="flex items-center gap-2 text-[13px]">
                      <span
                        className={cn(
                          "grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-bold",
                          r.status === "done" ? "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]" : "bg-[rgba(120,120,128,0.12)] text-[color:var(--ink-3)]",
                        )}
                      >
                        {r.status === "done" ? "✓" : ""}
                      </span>
                      <span className={cn("min-w-0 flex-1 truncate", r.status === "done" ? "text-[color:var(--ink-2)] line-through" : "text-neutral-900")}>{r.title}</span>
                      <Link
                        href={`/projects/${project.id}?tab=plan&item=${r.id}`}
                        prefetch={false}
                        onClick={(e) => {
                          e.preventDefault();
                          ctx.goTab("plan", { item: r.id });
                        }}
                        className="text-xs font-medium text-[color:var(--tint)] hover:underline"
                      >
                        打开
                      </Link>
                    </li>
                  ))}
                </ul>
              )}

              {!atIntake && project.status === "active" && cur.gate && (
                <div className="mt-3.5 flex flex-wrap gap-2.5">
                  {cur.status === "in_progress" && project.can.manage && (
                    <button type="button" onClick={() => ctx.goTab("review")} className="btn btn-primary !h-10" disabled={missingRequired.length > 0}>
                      <FileSignature className="h-4 w-4" /> 提交 {cur.gate}
                    </button>
                  )}
                  {cur.status === "in_review" && (
                    <button type="button" onClick={() => ctx.goTab("review")} className="btn btn-glass !h-10">
                      查看评审
                    </button>
                  )}
                  {project.can.manage && (
                    <button type="button" onClick={() => ctx.setUpdateOpen(true)} className="btn btn-glass !h-10">
                      写简报
                    </button>
                  )}
                </div>
              )}
              {!atIntake && cur.status === "in_progress" && !project.can.manage && cur.gate && project.hasPm && (
                <p className="mt-3 text-xs text-[color:var(--ink-3)]">等待 PM 完成必交付物并提交评审。</p>
              )}
            </div>
          )}
        </section>

        {/* 新流程 · 科技经办线:核实时标的分行自定义节点与原因(只做标记,不进台账) */}
        {newFlow && branchValue === "custom" && (
          <section className="glass-card p-5">
            <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
              分行自定义节点
              <span className="badge !h-[20px] text-[11px]" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
                {(branchNodes ?? []).length} 个
              </span>
              <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">只做标记 · 整条流程由分行实施</span>
            </h2>
            <ul className="mt-3 grid gap-1.5">
              {(branchNodes ?? []).map((n) => {
                const meta = verifyNodeOf(process?.steps ?? [], n.key);
                return (
                  <li key={n.key} className="rounded-2xl bg-white/50 px-3.5 py-2.5 text-[13px] leading-relaxed shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
                    <b className="font-semibold text-neutral-900">{meta ? `${meta.step}. ${meta.name}${meta.countersign ? "(会签)" : ""}` : n.key}</b>
                    <p className="mt-0.5 text-[color:var(--ink-2)]">{n.reason}</p>
                  </li>
                );
              })}
              {(branchNodes ?? []).length === 0 && <li className="text-[13px] text-[color:var(--ink-3)]">没有标任何分行自定义节点。</li>}
            </ul>
          </section>
        )}

        {/* 流程概要 */}
        <section className="glass-card p-5">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
            流程概要
            <Link
              href={`/projects/${project.id}?tab=flow`}
              prefetch={false}
              onClick={(e) => {
                e.preventDefault();
                ctx.goTab("flow");
              }}
              className="ml-auto text-xs font-medium text-[color:var(--tint)] hover:underline"
            >
              As-Is / To-Be 对比 →
            </Link>
          </h2>
          {process ? (
            <ul className="mt-3 grid gap-1">
              {process.steps.map((s, i) => (
                <li key={s.id || i}>
                  <div className="flex items-center gap-3 rounded-2xl bg-white/50 px-3.5 py-2.5 text-[14px] shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
                    <span
                      className={cn(
                        "grid h-6 w-6 shrink-0 place-items-center text-[11px] font-bold",
                        isDecision(s)
                          ? "rotate-45 rounded-[7px] bg-[color:var(--purple-soft)] text-[color:var(--purple-deep)]"
                          : s.countersign
                            ? "rotate-45 rounded-[7px] bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]"
                            : "rounded-full bg-[color:var(--tint-soft)] text-[color:var(--tint-deep)]",
                      )}
                    >
                      <span className={s.countersign || isDecision(s) ? "-rotate-45" : undefined}>{i + 1}</span>
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium text-neutral-900">{s.name}</span>
                    <span className="shrink-0 text-xs text-[color:var(--ink-2)]">
                      {isDecision(s)
                        ? `判断 · ${s.options?.length ?? 0} 个情况`
                        : s.countersign
                          ? `${s.parties.length} 方并行 · ${OVERALL_MODE_LABEL[countersignMode(s)]}`
                          : s.mode === "online"
                            ? `线上 · ${s.online.systemName}`
                            : `线下 · ${s.offline.handlers.map((h) => h.department).filter(Boolean).join("、") || "经办待填"}`}
                    </span>
                  </div>
                  {isDecision(s) && <DecisionSummary step={s} className="mt-1" />}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-[13px] text-[color:var(--ink-3)]">读取流程定义中…</p>
          )}
        </section>
      </div>

      <aside className="grid grid-cols-[minmax(0,1fr)] gap-4">
        {/* 立项信息 */}
        <section className="glass-card p-5">
          <h2 className="text-[15px] font-semibold text-neutral-900">立项信息</h2>
          <dl className="mt-3 grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2.5 text-[13px]">
            <dt className="text-[color:var(--ink-2)]">申报人</dt>
            <dd className="font-medium text-neutral-900">{project.applicant || "—"}</dd>

            <dt className="text-[color:var(--ink-2)]">改造价值</dt>
            <dd>
              {canEdit ? (
                <select
                  aria-label="改造价值"
                  value={project.value}
                  onChange={(e) => void patchProject({ value: e.target.value })}
                  className={inlineSelect}
                >
                  <option value="">待评估</option>
                  {OVERALL.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="font-medium text-neutral-900">{project.value || "待评估"}</span>
              )}
            </dd>

            <dt className="text-[color:var(--ink-2)]">复杂度</dt>
            <dd>
              {canEdit ? (
                <select
                  aria-label="复杂度"
                  value={project.complexity}
                  onChange={(e) => void patchProject({ complexity: e.target.value })}
                  className={inlineSelect}
                >
                  <option value="">待评估</option>
                  {OVERALL.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="font-medium text-neutral-900">{project.complexity || "待评估"}</span>
              )}
            </dd>

            <dt className="text-[color:var(--ink-2)]">优先级</dt>
            <dd>
              {canEdit ? (
                <select
                  aria-label="优先级"
                  value={project.priority}
                  onChange={(e) => void patchProject({ priority: e.target.value })}
                  className={inlineSelect}
                >
                  {(["high", "medium", "low"] as const).map((v) => (
                    <option key={v} value={v}>
                      {PRIORITY_LABEL[v]}
                    </option>
                  ))}
                </select>
              ) : (
                <span className={cn(priorityClass(project.priority), "!h-[20px]")}>{PRIORITY_LABEL[project.priority]}</span>
              )}
            </dd>

            <dt className="text-[color:var(--ink-2)]">目标完成</dt>
            <dd>
              {canEdit ? (
                <input
                  type="date"
                  aria-label="目标完成日"
                  value={project.dueDate}
                  onChange={(e) => void patchProject({ dueDate: e.target.value })}
                  className={inlineSelect}
                />
              ) : (
                <span className="font-data font-medium text-neutral-900">{project.dueDate || "未设定"}</span>
              )}
            </dd>
          </dl>

          <div className="mt-4 border-t border-[color:var(--sep)] pt-3">
            <span className="text-[13px] text-[color:var(--ink-2)]">分析结论</span>
            {canEdit ? (
              <Textarea
                aria-label="分析结论"
                className="mt-1.5 min-h-[70px] !text-[13px]"
                defaultValue={conclusion}
                key={project.id + conclusion.length}
                placeholder="现状、痛点、改造方向与预期收益"
                onBlur={(e) => {
                  const v = e.target.value;
                  if (v !== conclusion) void patchProject({ analysis: { ...(project.analysis ?? {}), conclusion: v } });
                }}
              />
            ) : (
              <p className="mt-1 text-[13px] leading-relaxed text-neutral-900">{conclusion || "尚未填写分析结论"}</p>
            )}
          </div>

          {latestUpdate && (
            <div className="mt-4 rounded-2xl bg-[linear-gradient(180deg,rgba(240,240,255,0.45),rgba(255,255,255,0.4))] p-3 shadow-[inset_0_0_0_0.5px_rgba(88,86,214,0.22)]">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-[color:var(--indigo-deep)]">最新简报</span>
                <span className="text-[color:var(--ink-3)]">
                  {latestUpdate.authorDisplayName} · {fmtDateTime(latestUpdate.createdAt)}
                </span>
              </div>
              <p className="mt-1.5 line-clamp-3 text-[13px] leading-relaxed text-neutral-900">{latestUpdate.structured?.progress || latestUpdate.body}</p>
            </div>
          )}

          <div className="mt-4 flex flex-wrap gap-1.5">
            {[
              ["步骤", project.metrics.steps],
              ["线下占比", `${Math.round(project.metrics.offlineShare * 100)}%`],
              ["断点", project.metrics.breakpoints],
              ["系统", project.metrics.systems],
            ].map(([k, v]) => (
              <span key={String(k)} className="lg-chip px-2.5 py-1 text-[11px] text-[color:var(--ink-2)]">
                {k} <b className="font-data text-[13px] text-neutral-900">{v}</b>
              </span>
            ))}
          </div>
        </section>

        {/* 成员 */}
        <section className="glass-card p-5">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
            成员
            {canAssignMembers(project.can) && project.status !== "done" && project.status !== "cancelled" && (
              <button type="button" onClick={() => ctx.setMembersOpen(true)} className="ml-auto text-xs font-medium text-[color:var(--tint)] hover:underline">
                管理
              </button>
            )}
          </h2>
          <ul className="mt-3 space-y-2.5 text-[13px]">
            <MemberRow label="PM" full="项目经理" people={pms} leadId={project.leadPmId} hint={pms.length ? "" : project.intake && !project.intake.triageDone ? "待 PMO 初级分析后指派" : "未指派"} warn />
            <MemberRow label="BH" full="业务经办" people={handlers} managerId={project.managerId || undefined} hint={handlers.length ? "" : "尚未添加"} />
            {devs.length > 0 && <MemberRow label="TH" full="科技经办" people={devs} />}
            {viewers.length > 0 && <MemberRow label="PMO" full="项目管理办公室" people={viewers} />}
            <MemberRow label="CTO" full="首席技术官" people={ctos.map((u) => ({ userId: u.id, username: u.username, displayName: u.displayName, role: "pm" as const }))} hint={ctos.length ? "" : "未设置"} />
          </ul>
        </section>

        {/* 项目状态 */}
        <section className="glass-card p-5">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
            项目状态
            <span className={cn(statusClass(project.status), "ml-auto !h-[20px] text-[11px]")}>{STATUS_LABEL[project.status]}</span>
          </h2>
          {project.status === "done" || project.status === "cancelled" ? (
            <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
              项目已于 {fmtDateTime(project.completedAt ?? project.updatedAt)} {STATUS_LABEL[project.status]}。
              {project.status === "done" && "可在「流程」里查看 As-Is 与已发布版本的对比。"}
            </p>
          ) : (
            <>
              {/* 完成核准:申请后到 PMO 处形成待办;PMO 在这里通过/退回,申请人在这里看进度。
                  台账模式的最终确认在「节点台账」的确认面板里,这里不重复放按钮 */}
              {project.completionStatus === "pending" && !isLedger && (
                <div className="mt-3 rounded-2xl bg-[color:var(--amber-soft)] p-3.5 shadow-[inset_0_0_0_0.5px_rgba(245,158,11,0.25)]">
                  <p className="text-[13px] font-semibold text-[color:var(--amber-deep)]">
                    完成申请待 PMO 核准
                    {project.completionRequestedAt && <span className="ml-1.5 font-normal text-[color:var(--ink-2)]">{fmtDateTime(project.completionRequestedAt)}{project.completionRequestedByName ? ` · ${project.completionRequestedByName}` : ""}</span>}
                  </p>
                  {project.completionNote && <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-2)]">申请说明：{project.completionNote}</p>}
                  {project.can.assign && (
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      <button type="button" disabled={completionBusy} onClick={() => void decideCompletion("approve", "")} className="btn btn-primary !h-8 !px-3 text-[12px]">
                        核准完成
                      </button>
                      <button type="button" disabled={completionBusy} onClick={() => setRejectOpen(true)} className="btn btn-glass !h-8 !px-3 text-[12px]">
                        退回
                      </button>
                    </div>
                  )}
                </div>
              )}
              {project.completionStatus === "pending" && isLedger && !(newFlow && branchValue === "motion") && (
                <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
                  {project.can.assign ? "最终确认在「节点台账」里做:通过,或点名节点退回。" : "全部节点已处理完,等 PMO 最终确认。"}
                </p>
              )}
              {project.completionStatus === "pending" && newFlow && branchValue === "motion" && (
                <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
                  {project.can.assign ? "动议的最终确认在「承接」的流程优化卡里:通过,或退回(动议回到「优化中」)。" : "动议已上报「已完成」,等 PMO 最终确认。"}
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                {project.status === "active" && project.can.manage && (
                  <button type="button" onClick={() => onStatus("on_hold")} className="btn btn-glass !h-9 !px-3.5 text-[13px]">
                    搁置
                  </button>
                )}
                {project.status === "on_hold" && project.can.manage && (
                  <button type="button" onClick={() => onStatus("active")} className="btn btn-primary !h-9 !px-3.5 text-[13px]">
                    恢复推进
                  </button>
                )}
                {!isLedger && project.status === "active" && project.completionStatus !== "pending" && project.can.assign && (acceptPassed || project.can.isAdmin) && (
                  <button type="button" onClick={() => onStatus("done")} className="btn btn-glass !h-9 !px-3.5 text-[13px]" title="PMO 直接标记完成">
                    标记完成
                  </button>
                )}
                {!isLedger && project.status === "active" && project.completionStatus !== "pending" && project.can.manage && !project.can.assign && acceptPassed && (
                  <button type="button" onClick={() => onStatus("done")} className="btn btn-glass !h-9 !px-3.5 text-[13px]" title="提交完成申请，由 PMO 核准">
                    申请完成
                  </button>
                )}
                {project.can.skip && (
                  <button type="button" onClick={() => onStatus("cancelled")} className="btn btn-glass !h-9 !px-3.5 text-[13px] text-[color:var(--red-deep)]">
                    取消项目
                  </button>
                )}
              </div>
            </>
          )}
          <p className="mt-3 text-xs leading-relaxed text-[color:var(--ink-3)]">
            提交于 {fmtDateTime(project.createdAt)}
            {project.startedAt ? <> · 立项于 {fmtDateTime(project.startedAt)}（PMO 指派 PM）</> : project.status === "active" ? " · 等 PMO 指派 PM 后正式立项" : null}
          </p>
        </section>
      </aside>

      {/* 退回完成申请:附上原因,发起人与成员都会收到通知 */}
      {rejectOpen && (
        <Dialog onClose={() => setRejectOpen(false)} labelledBy="reject-title">
          <DialogHeader id="reject-title" title="退回完成申请" subtitle="退回后项目继续推进，发起人与成员会收到通知。" onClose={() => setRejectOpen(false)} />
          <div className="mt-4">
            <Field label="退回原因" hint="选填">
              <Textarea value={rejectNote} onChange={(e) => setRejectNote(e.target.value)} placeholder="例如：运营指标还差一个周期的数据，下月初再报" />
            </Field>
          </div>
          <DialogActions>
            <button type="button" onClick={() => setRejectOpen(false)} className="btn btn-glass">
              取消
            </button>
            <button type="button" disabled={completionBusy} onClick={() => void decideCompletion("reject", rejectNote.trim())} className="btn btn-primary">
              确认退回
            </button>
          </DialogActions>
        </Dialog>
      )}
    </div>
  );
}

/** 项目状态变更的确认弹层(搁置 / 恢复 / 完成 / 取消):老外壳与方案 A 外壳共用 */
export function StatusDialog({
  project,
  ask,
  onClose,
  onSaved,
}: {
  project: ProjectView;
  ask: "on_hold" | "active" | "done" | "cancelled";
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const acceptStage = acceptStageOf(project);
  const go = async () => {
    setBusy(true);
    try {
      await authFetch<ProjectView>(`/api/projects/${project.id}/status`, {
        method: "POST",
        body: JSON.stringify({ status: ask, note }),
      });
      toast.success(`项目${STATUS_LABEL[ask]}`);
      setNote("");
      await onSaved();
      onClose();
    } catch (e) {
      toast.error("操作失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog onClose={onClose} labelledBy="status-title">
      <DialogHeader
        id="status-title"
        title={{ on_hold: "搁置项目", active: "恢复推进", done: "标记项目完成", cancelled: "取消项目" }[ask]}
        subtitle={
          ask === "on_hold"
            ? "搁置后流程暂停推进，成员会收到通知；可随时恢复。"
            : ask === "done"
              ? project.can.assign
                ? `核准项目完成：${acceptStage?.name ?? "验收阶段"}已通过、复盘结束。完成后成员会收到通知。`
                : `提交完成申请：由 PMO 核准后项目才会标记完成，成员会收到核准结果的通知。`
              : "取消后项目不再推进，仍在等待的评审一并作废。"
        }
        onClose={onClose}
      />
      {ask !== "active" && (
        <div className="mt-4">
          <Field label="说明" hint={ask === "cancelled" ? "必填" : "选填"} required={ask === "cancelled"}>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={ask === "cancelled" ? "请说明取消原因" : "补充说明"} />
          </Field>
        </div>
      )}
      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          取消
        </button>
        <button
          type="button"
          disabled={busy || (ask === "cancelled" && !note.trim())}
          onClick={() => void go()}
          className={cn("btn", ask === "done" || ask === "active" ? "btn-primary" : "btn-glass")}
        >
          {{ on_hold: "搁置", active: "恢复", done: project.can.assign ? "标记完成" : "提交申请", cancelled: "确认取消" }[ask]}
        </button>
      </DialogActions>
    </Dialog>
  );
}

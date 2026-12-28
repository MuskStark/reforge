"use client";

/**
 * 方案 A「一步一步走」外壳：新流程项目（intakeView.newFlow === true)的整页。
 *   页头（返回 / 项目名 / 一个状态标签 / 一行副标题 / 右侧至多三个按钮）
 *   → 成员行（一行头像，名字 + 中文岗位，可点开管理）
 *   → 六步状态轨（全页唯一一条：初析 → 指派项目经理 → 核实 → 科技经办评估 / 流程优化 → 推进 → 最终确认）
 *   → 当前这一步的任务卡（卡头小进度 + 分段 + 底部固定操作栏）
 *   → 折叠条（动态 / 计划 / 流程图 / 概览 / 背景 · 自动诊断 / 成员 / 这一段怎么走;
 *     展开 = 沿用现有标签页的实现；URL ?tab= 继续可用，指定旧标签名时展开并滚过去）
 * 页头「修改流程图」：branch.canEditChart(后端新字段，可选）为 true 才出现；点击先弹确认（三种情形）,确认后
 * 打开现有的流程编辑界面（EditProcessModal,原样复用）。
 * 老流程项目（newFlow 为 false)不走这里（project-detail.tsx 分流）,行为保持现状。
 * Dialog 不走 portal,所以所有弹层都挂在页面根部，不进任何带背景模糊的卡片。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { BadgeCheck, Eye, Flag, ListChecks, Pencil, SquarePen, TriangleAlert, Undo2, UserCog } from "lucide-react";
import { toast } from "sonner";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { FlowProcess, IntakeView, LedgerView, MotionView, ProjectView, UserDir } from "@/lib/types";
import { canEditSubmission } from "@/lib/workbench";
import { STATUS_LABEL, fmtDate, fmtDateTime } from "@/lib/labels";
import { useFadeRise, DUR } from "@/lib/motion";
import { fetchMotion } from "@/components/projects/intake-action";
import { PageHead, StateLine } from "@/components/shell/app-shell";
import type { DetailCtx, DetailTab } from "@/components/projects/project-detail";
import { ExportMenu, OverviewTab, StatusDialog } from "@/components/projects/project-detail";
import { TaskCard, Fold } from "@/components/projects/project-task";
import { TriageTaskCard } from "@/components/projects/intake-triage";
import { VerifyTaskCard, BranchCard, MotionTaskCard, MotionConfirmCard } from "@/components/projects/intake-newflow";
import { AnalyzeTaskCard } from "@/components/projects/intake-solution";
import { AssessTaskCard } from "@/components/projects/intake-assessment";
import { LedgerTab, LedgerConfirmCard } from "@/components/projects/ledger-tab";
import { PlanTab } from "@/components/projects/plan-tab";
import { FlowTab } from "@/components/projects/flow-tab";
import { ActivityTab } from "@/components/projects/activity-tab";
import { MembersDialog, canAssignMembers } from "@/components/projects/members-dialog";
import { CountTiles } from "@/components/projects/intake-bits";
import { Avatar } from "@/components/projects/stage-rail";
import { EditProcessModal } from "@/components/followup/edit-process-modal";
import { Dialog, DialogActions, DialogHeader } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** 折叠条的身份；ledger / motion 是收尾卡里「看台账 / 看动议记录」用的额外两块 */
type FoldId = "activity" | "plan" | "flow" | "overview" | "diag" | "members" | "howto" | "ledger" | "motion";

/** 旧 ?tab= 参数 → 折叠条（不认识的落回任务卡） */
const TAB_TO_FOLD: Partial<Record<DetailTab, FoldId>> = {
  activity: "activity",
  plan: "plan",
  flow: "flow",
  overview: "overview",
};

const FOLD_META: { id: FoldId; label: string }[] = [
  { id: "activity", label: "动态" },
  { id: "plan", label: "计划" },
  { id: "flow", label: "流程图" },
  { id: "overview", label: "概览" },
  { id: "diag", label: "背景 · 自动诊断" },
  { id: "members", label: "成员" },
  { id: "howto", label: "这一段怎么走" },
];

export interface NewFlowShellProps {
  ctx: DetailCtx;
  intakeView: IntakeView;
  ledger: LedgerView | null;
  setLedger: (v: LedgerView | null) => void;
  /** 台账页要打开的节点详情抽屉（地址栏 node 参数 / 工作台直达） */
  ledgerNode: string | null;
  setLedgerNode: (v: string | null) => void;
}

export function NewFlowShell({ ctx, intakeView: v, ledger, setLedger, ledgerNode, setLedgerNode }: NewFlowShellProps) {
  const { project, me, users, process, refresh } = ctx;
  const phase = v.phase;
  const branchValue = v.branch?.value ?? null;
  const motionLine = branchValue === "motion";
  const pendingConfirm = project.completionStatus === "pending";
  const pmSide = project.can.manage;
  const done = project.status === "done";
  const inactive = project.status !== "active";

  // 页面骨架的入场：fadeRise 一次（420ms);减弱动态时 y 归零，只做透明度。
  // 必须挂最前面——后面的提前返回不能落在 hook 之后
  const enterMotion = useFadeRise(14, DUR.base);
  const taskMotion = useFadeRise(16, DUR.base);

  const [fold, setFoldState] = useState<FoldId | null>(null);
  const [focusItem, setFocusItem] = useState<string | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [statusAsk, setStatusAsk] = useState<"on_hold" | "active" | "done" | "cancelled" | null>(null);
  const [editAsk, setEditAsk] = useState<null | "first" | "analyze" | "motion">(null);
  const [editOpen, setEditOpen] = useState(false);
  const taskRef = useRef<HTMLDivElement>(null);

  // 动议线：动议视图在壳里统一拉一次（流程优化卡、最终确认卡与改图确认弹窗共用）
  const [mv, setMv] = useState<MotionView | null>(null);
  const reloadMotion = useCallback(async () => {
    if (!motionLine) return;
    try {
      setMv(await fetchMotion(project.id));
    } catch {
      // 非优化线项目后端 404:正常（改线过来的瞬间可能还没建）,静默
    }
  }, [motionLine, project.id]);
  useEffect(() => {
    void reloadMotion();
  }, [reloadMotion, project.version]);

  /** 「修改流程图」按当前阶段落进三种确认情形（a):还没定线 first;初步分析 / 评估中 analyze;已登记在途动议 motion。
   *  动议已作废、还没重新登记的（未提交动议）没有在途动议，改图不再作废什么，按 first 提示 */
  const editCaseOf = (): "first" | "analyze" | "motion" => {
    if (motionLine && mv?.motion) return "motion";
    if (phase === "verify" && !v.branch?.decided) return "first";
    if (phase === "advance" || phase === "assess") return "analyze";
    return "first";
  };
  // branch.canEditChart(后端新字段，可选）优先；取不到按阶段与权限兜底：推进中 / 待确认不出现
  const canEditChart =
    v.branch?.canEditChart ??
    (project.can.editFlow &&
      project.status === "active" &&
      (phase === "verify" || phase === "advance" || phase === "assess" || (phase === "motion" && !pendingConfirm)));

  /** 滚到任务卡 */
  const scrollToTask = useCallback(() => {
    window.setTimeout(() => taskRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
  }, []);

  /** 开一块折叠条并滚过去；foldTabSync 把它写进地址栏的 tab 参数（旧链接继续可用） */
  const openFold = useCallback(
    (id: FoldId | null) => {
      setFoldState(id);
      const url = new URL(window.location.href);
      const tabName = id === "activity" || id === "plan" || id === "flow" || id === "overview" || id === "ledger" ? id : null;
      if (tabName) url.searchParams.set("tab", tabName);
      else url.searchParams.delete("tab");
      window.history.replaceState(null, "", url);
      if (id) window.setTimeout(() => document.getElementById(`nf-fold-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    },
    [],
  );

  // 进入时读地址栏：指定旧标签名就展开对应折叠条并滚过去；没指定 / 指了 intake 就停在任务卡
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const t = q.get("tab");
    const it = q.get("item");
    if (it) {
      setFocusItem(it);
      setFoldState("plan");
    } else if (t && TAB_TO_FOLD[t as DetailTab]) {
      setFoldState(TAB_TO_FOLD[t as DetailTab]!);
    } else if (t === "ledger" && project.status !== "active" && !motionLine) {
      // 收尾期的旧链接 tab=ledger:展开台账折叠条（推进中时台账就是任务卡，不用动）
      setFoldState("ledger");
    }
    // 只在首帧读一次；之后由 openFold 自己维护地址栏
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 折叠条里各标签页的 goTab:在新外壳里改为「滚到任务卡 / 展开对应折叠条」，不让旧链接失效 */
  const shellGoTab = useCallback(
    (t: DetailTab, opts?: { item?: string; node?: string }) => {
      if (opts?.item) {
        setFocusItem(opts.item);
        openFold("plan");
        return;
      }
      if (t === "ledger") {
        if (opts?.node) setLedgerNode(opts.node);
        if (done) openFold("ledger");
        else scrollToTask();
        return;
      }
      if (t === "intake" || t === "review") {
        scrollToTask();
        return;
      }
      openFold(TAB_TO_FOLD[t] ?? null);
    },
    [done, openFold, scrollToTask, setLedgerNode],
  );

  const shellCtx: DetailCtx = useMemo(() => ({ ...ctx, goTab: shellGoTab }), [ctx, shellGoTab]);

  // ---- 页头：状态标签 + 副标题 + 右侧按钮 ----
  const submitter = project.createdByName || project.applicant || "";
  const stepNo = done ? 6 : phase === "triage" ? 1 : phase === "assign" ? 2 : phase === "verify" ? 3 : phase === "running" ? 5 : phase === "confirm" ? 6 : 4;
  const canTriage = v.can.triage;
  const statusTag = (() => {
    if (project.status === "done") return { label: "已完成", cls: "badge-ok" };
    if (project.status === "cancelled") return { label: "已取消", cls: "badge-warn" };
    if (project.status === "on_hold") return { label: "已搁置", cls: "badge-plain" };
    switch (phase) {
      case "triage":
        return { label: canTriage ? "待初级分析" : "待项目管理办公室初析", cls: "badge-amber" };
      case "assign":
        return { label: canTriage ? "等你指派项目经理" : "待指派项目经理", cls: "badge-amber" };
      case "verify":
        return { label: pmSide ? "待你核实" : "待项目经理核实", cls: "badge-amber" };
      case "advance":
        return { label: pmSide ? "等你写实施方案" : "等实施方案", cls: "badge-amber" };
      case "assess":
        return { label: project.can.reviewCTO ? "等你评估" : pmSide ? "等科技评估" : "科技评估中", cls: "badge-amber" };
      case "motion":
        return { label: mv?.motion ? "流程优化中" : "未提交动议", cls: "badge-amber" };
      case "final":
        return { label: "终审中", cls: "badge-amber" };
      case "running":
        return { label: "推进中", cls: "badge-blue" };
      case "confirm":
      case "done":
        return { label: project.can.assign ? "等你最终确认" : "等项目管理办公室确认", cls: "badge-indigo" };
      default:
        return { label: "进行中", cls: "badge-blue" };
    }
  })();
  const roleTag = (() => {
    if (project.can.isManager) return "由你代管";
    if (phase === "triage" && canTriage) return "由你初析";
    if (phase === "assign" && project.can.assign) return "由你指派";
    if (phase === "verify" && pmSide) return "由你核实";
    if (phase === "advance" && pmSide) return "由你推进";
    if (phase === "assess" && project.can.reviewCTO) return "由你评估";
    if ((phase === "confirm" || pendingConfirm) && project.can.assign) return "由你确认";
    return "";
  })();
  const subtitleParts = [
    project.managerId && !project.can.isManager ? `由 ${project.managerName || "业务经办"} 代管` : "",
    submitter ? `提交人 ${submitter}` : "",
    project.dueDate ? `目标 ${project.dueDate}` : "",
    `第 ${stepNo} 步 / 共 6 步`,
  ].filter(Boolean);

  // 评估中只有科技经办是「去评估」，项目经理一方是看进度
  const primaryLabel =
    phase === "confirm" || pendingConfirm ? (project.can.final ? "去确认" : "看进度") : phase === "assess" ? (project.can.reviewCTO ? "去评估" : "看进度") : phase === "running" ? "去台账" : "去处理";
  const headerPrimary = (
    <button type="button" onClick={scrollToTask} className="btn btn-primary !h-10">
      {primaryLabel}
    </button>
  );

  return (
    <>
      <motion.div {...enterMotion}>
        <PageHead
          title={
            <span className="flex flex-wrap items-center gap-3">
              {project.name}
              <span className={cn("badge !px-3", statusTag.cls)}>
                <span className="dot" aria-hidden="true" />
                {statusTag.label}
              </span>
            </span>
          }
          size="md"
          back={{ href: "/projects", label: "流程项目" }}
        >
          {canEditSubmission(me.id, project) && process && phase === "triage" && (
            <button type="button" onClick={() => setEditOpen(true)} className="btn btn-glass !h-10">
              <SquarePen className="h-4 w-4" /> 修改需求
            </button>
          )}
          {/* 核实阶段的任务卡里已有「修改流程图」，页头不再重复 */}
          {canEditChart && process && phase !== "verify" && (
            <button
              type="button"
              onClick={() => setEditAsk(editCaseOf())}
              className="btn btn-glass !h-10"
              title="修改流程图（改完自动保存；定了线之后改，已提交的动议要重新提交）"
            >
              <Pencil className="h-4 w-4" /> 修改流程图
            </button>
          )}
          <ExportMenu id={project.id} name={project.name} />
          {!inactive && headerPrimary}
        </PageHead>
      </motion.div>

      <div className="mt-3 grid gap-3">
        {/* 副标题：由谁代管 · 提交人 · 目标 · 第 N 步 */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-[color:var(--ink-2)]">
          {roleTag && (
            <span className="rounded-full bg-white/55 px-2.5 py-1 text-xs font-medium text-[color:var(--ink-2)] shadow-[inset_0_0_0_1px_var(--sep)]">{roleTag}</span>
          )}
          <span>{subtitleParts.join(" · ")}</span>
        </div>

        <MemberLine project={project} me={me} users={users} onOpen={setMembersOpen} />

        <LifeRail6 project={project} phase={phase} branchValue={branchValue} motionLine={motionLine} ledger={ledger} mv={mv} />

        {/* 当前这一步的任务卡；key 只在阶段 / 大状态切换时变——切换才播 fadeRise,刷新不重放 */}
        <motion.div ref={taskRef} key={`${project.status}:${phase}:${pendingConfirm ? "p" : ""}`} {...taskMotion} className="scroll-mt-6">
          <TaskBody
            ctx={shellCtx}
            v={v}
            ledger={ledger}
            setLedger={setLedger}
            ledgerNode={ledgerNode}
            setLedgerNode={setLedgerNode}
            mv={mv}
            reloadMotion={reloadMotion}
            canEditChart={canEditChart}
            onEditChart={() => setEditAsk(editCaseOf())}
            onOpenMembers={() => setMembersOpen(true)}
            onOpenLedgerFold={() => openFold("ledger")}
            onOpenMotionFold={() => openFold("motion")}
          />
        </motion.div>

        {/* 次级内容：核实结论（改线）条——设计稿 a-motion 里常驻在任务卡下面 */}
        {v.branch?.decided && (phase === "advance" || phase === "motion") && (
          <BranchCard v={v} project={project} process={process} onSaved={refresh} mode="strip" />
        )}

        {/* 折叠条：默认收起；动态 / 计划 / 流程图 / 概览是整块标签页（裸容器，弹层不被困） */}
        {FOLD_META.map(({ id, label }) => {
          const isOpen = fold === id;
          if (id === "activity") {
            return (
              <Fold key={id} id={id} title={label} open={isOpen} onToggle={(o) => (o ? openFold(id) : setFoldState(null))} bare flush>
                <ActivityTab ctx={shellCtx} />
              </Fold>
            );
          }
          if (id === "plan") {
            return (
              <Fold key={id} id={id} title={label} open={isOpen} onToggle={(o) => (o ? openFold(id) : setFoldState(null))} bare flush>
                <PlanTab ctx={shellCtx} focusItem={focusItem} clearFocus={() => setFocusItem(null)} />
              </Fold>
            );
          }
          if (id === "flow") {
            return (
              <Fold key={id} id={id} title={label} open={isOpen} onToggle={(o) => (o ? openFold(id) : setFoldState(null))} bare flush>
                <FlowTab ctx={shellCtx} />
              </Fold>
            );
          }
          if (id === "overview") {
            return (
              <Fold key={id} id={id} title={label} open={isOpen} onToggle={(o) => (o ? openFold(id) : setFoldState(null))} bare flush>
                <OverviewTab ctx={shellCtx} onStatus={setStatusAsk} isLedger={!!ledger} ledgerPhase={phase} newFlow branchValue={branchValue} branchNodes={v.branch?.customNodes} />
              </Fold>
            );
          }
          if (id === "diag") {
            return (
              <Fold key={id} id={id} title={label} open={isOpen} onToggle={(o) => (o ? setFoldState(id) : setFoldState(null))}>
                <CountTiles lines={v.lines} />
                <p className="mt-2.5 text-xs leading-relaxed text-[color:var(--ink-3)]">
                  按提交时的数据自动统计；同一节点可能同时计入两类。
                </p>
              </Fold>
            );
          }
          if (id === "members") {
            return (
              <Fold key={id} id={id} title={label} count={`成员 ${project.members.length} 人`} open={isOpen} onToggle={(o) => (o ? setFoldState(id) : setFoldState(null))}>
                <MembersBlock project={project} users={users} onOpen={setMembersOpen} />
              </Fold>
            );
          }
          return (
            <Fold key={id} id={id} title={label} open={isOpen} onToggle={(o) => (o ? setFoldState(id) : setFoldState(null))}>
              <HowTo />
            </Fold>
          );
        })}

        {/* 收尾期（已完成 / 已搁置 / 已取消）的记录入口：节点台账 / 动议记录 */}
        {inactive &&
          !motionLine &&
          ledger &&
          (() => {
            const isOpen = fold === "ledger";
            return (
              <Fold id="ledger" title="节点台账" open={isOpen} onToggle={(o) => (o ? openFold("ledger") : setFoldState(null))} bare flush>
                <LedgerTab ledger={ledger} project={project} me={me} onLedger={setLedger} onRefresh={refresh} focusNode={ledgerNode} onFocusConsumed={() => setLedgerNode(null)} hideConfirm />
              </Fold>
            );
          })()}
        {inactive &&
          motionLine &&
          (() => {
            const isOpen = fold === "motion";
            return (
              <Fold id="motion" title="动议记录" open={isOpen} onToggle={(o) => (o ? openFold("motion") : setFoldState(null))} bare flush>
                <MotionTaskCard project={project} me={me} onSaved={refresh} mv={mv} reloadMotion={reloadMotion} />
              </Fold>
            );
          })()}
      </div>

      {/* ---- 弹层：全部挂在页面根部（Dialog 不走 portal) ---- */}
      {membersOpen && <MembersDialog project={project} users={users} onClose={() => setMembersOpen(false)} onSaved={refresh} />}
      {statusAsk && <StatusDialog project={project} ask={statusAsk} onClose={() => setStatusAsk(null)} onSaved={refresh} />}

      {editAsk && (
        <EditChartAskDialog
          kind={editAsk}
          onClose={() => setEditAsk(null)}
          onConfirm={() => {
            setEditAsk(null);
            setEditOpen(true);
          }}
        />
      )}
      {editOpen && process && (
        <EditProcessModal
          process={process}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            setEditOpen(false);
            void refresh();
          }}
        />
      )}
    </>
  );
}

/* ============================================================
   任务卡分发：按阶段 / 大状态渲染对应的任务卡
   ============================================================ */

function TaskBody({
  ctx,
  v,
  ledger,
  setLedger,
  ledgerNode,
  setLedgerNode,
  mv,
  reloadMotion,
  canEditChart,
  onEditChart,
  onOpenMembers,
  onOpenLedgerFold,
  onOpenMotionFold,
}: {
  ctx: DetailCtx;
  v: IntakeView;
  ledger: LedgerView | null;
  setLedger: (lv: LedgerView | null) => void;
  ledgerNode: string | null;
  setLedgerNode: (v: string | null) => void;
  mv: MotionView | null;
  reloadMotion: () => Promise<void>;
  canEditChart: boolean;
  onEditChart: () => void;
  onOpenMembers: () => void;
  /** 收尾卡的两个记录入口：展开台账 / 动议折叠条 */
  onOpenLedgerFold: () => void;
  onOpenMotionFold: () => void;
}) {
  const { project, me, users, process, refresh, focusNode, setFocusNode } = ctx;
  const phase = v.phase;
  const motionLine = v.branch?.value === "motion";

  // 收尾：已完成 / 已搁置 / 已取消
  if (project.status === "done" || project.status === "cancelled" || project.status === "on_hold") {
    return <ClosingCard project={project} motionLine={motionLine} onResume={refresh} onOpenLedger={onOpenLedgerFold} onOpenMotion={onOpenMotionFold} />;
  }

  switch (phase) {
    case "triage":
    case "assign":
      return <TriageTaskCard v={v} project={project} me={me} users={users} process={process} onSaved={refresh} onOpenMembers={onOpenMembers} />;
    case "verify":
      return <VerifyTaskCard v={v} project={project} process={process} onSaved={refresh} canEditChart={canEditChart} onEditChart={onEditChart} />;
    case "advance":
    case "final":
      return (
        <AnalyzeTaskCard
          v={v}
          project={project}
          me={me}
          process={process}
          onSaved={refresh}
          focusNode={focusNode}
          onFocused={() => setFocusNode(null)}
          onAddMembers={onOpenMembers}
        />
      );
    case "assess":
      return <AssessTaskCard v={v} project={project} me={me} process={process} onSaved={refresh} />;
    case "motion":
      return <MotionTaskCard project={project} me={me} onSaved={refresh} mv={mv} reloadMotion={reloadMotion} />;
    case "confirm":
      return motionLine ? (
        <MotionConfirmCard project={project} mv={mv} onSaved={refresh} />
      ) : ledger ? (
        <LedgerConfirmCard ledger={ledger} project={project} onRefresh={refresh} />
      ) : (
        <StateLine>读取节点台账中…</StateLine>
      );
    case "running":
      return ledger ? (
        <LedgerTab ledger={ledger} project={project} me={me} onLedger={setLedger} onRefresh={refresh} focusNode={ledgerNode} onFocusConsumed={() => setLedgerNode(null)} hideConfirm />
      ) : (
        <StateLine>读取节点台账中…</StateLine>
      );
    case "done":
      return <ClosingCard project={project} motionLine={motionLine} onResume={refresh} onOpenLedger={onOpenLedgerFold} onOpenMotion={onOpenMotionFold} />;
    default:
      return <StateLine>这一步的面板还在路上。</StateLine>;
  }
}

/* ============================================================
   成员行（页头下一行头像）
   ============================================================ */

function MemberLine({ project, me, users, onOpen }: { project: ProjectView; me: SessionUser; users: UserDir[]; onOpen: (v: boolean) => void }) {
  const pms = project.members.filter((m) => m.role === "pm");
  const handlers = project.members.filter((m) => m.role === "handler");
  const devs = project.members.filter((m) => m.role === "dev");
  const viewers = project.members.filter((m) => m.role === "viewer");
  const ctos = users.filter((u) => u.jobRole === "cto");
  const canManageMembers = canAssignMembers(project.can) && project.status !== "done" && project.status !== "cancelled";

  const person = (id: string, name: string, label: string, accent?: boolean) => (
    <span key={id + label} className="nf-mp">
      <Avatar name={name} size={24} tone={accent ? "linear-gradient(180deg,#2b95ff,#0071e3)" : undefined} />
      {name}
      <span className="lbl">{label}</span>
    </span>
  );

  // 一行放不下就收起来：最多亮 5 个人，其余收成「+N」（名单在「成员」折叠条里）
  const entries = [
    ...(pms.length > 0
      ? pms.map((m) =>
          person(
            m.userId,
            m.displayName,
            `项目经理${project.leadPmId === m.userId ? " · 主负责" : ""}${m.userId === me.id ? " · 你" : ""}${project.managerId === m.userId ? " · 你在代管" : ""}`,
            m.userId === me.id || project.managerId === m.userId,
          ),
        )
      : [
          <span key="pm-pending" className="nf-mp">
            <Avatar name="?" size={24} />
            项目经理待指派
          </span>,
        ]),
    ...handlers.map((m) => person(m.userId, m.displayName, `业务经办${m.userId === me.id ? " · 你" : ""}`, m.userId === me.id)),
    ...devs.map((m) => person(m.userId, m.displayName, `科技经办${m.userId === me.id ? " · 你" : ""}`, m.userId === me.id)),
    ...viewers.map((m) => person(m.userId, m.displayName, `项目管理办公室${m.userId === me.id ? " · 你" : ""}`, m.userId === me.id)),
    ...ctos.map((u) => person(u.id, u.displayName, `首席技术官${u.id === me.id ? " · 你" : ""}`, u.id === me.id)),
  ];
  const shown = entries.slice(0, 5);
  const more = entries.length - shown.length;

  return (
    <div
      className={cn("nf-mrow", canManageMembers && "cursor-pointer transition hover:brightness-[1.03]")}
      onClick={canManageMembers ? () => onOpen(true) : undefined}
      role={canManageMembers ? "button" : undefined}
      title={canManageMembers ? "点开管理成员" : undefined}
    >
      {shown}
      {more > 0 && (
        <span className="nf-mmore tag-chip !h-[28px] !px-2 !text-[12px] font-medium text-[color:var(--ink-2)]" title="还有几位成员，名单在下方「成员」里">
          +{more}
        </span>
      )}
      <span className="aside">
        {pms.length > 0 ? (
          canManageMembers ? `成员 ${project.members.length} 人 · 点按管理` : `成员 ${project.members.length} 人`
        ) : (
          "完成初级分析后由项目管理办公室指派"
        )}
      </span>
    </div>
  );
}

/** 成员折叠条里的分组清单（沿用概览的成员卡内容） */
function MembersBlock({ project, users, onOpen }: { project: ProjectView; users: UserDir[]; onOpen: (v: boolean) => void }) {
  const pms = project.members.filter((m) => m.role === "pm");
  const handlers = project.members.filter((m) => m.role === "handler");
  const devs = project.members.filter((m) => m.role === "dev");
  const viewers = project.members.filter((m) => m.role === "viewer");
  const ctos = users.filter((u) => u.jobRole === "cto");
  const canManageMembers = canAssignMembers(project.can) && project.status !== "done" && project.status !== "cancelled";
  return (
    <div className="grid gap-2.5 text-[13px]">
      {[
        { label: "项目经理", people: pms, lead: true },
        { label: "业务经办", people: handlers },
        { label: "科技经办", people: devs },
        { label: "项目管理办公室", people: viewers },
      ]
        .filter((g) => g.people.length > 0)
        .map((g) => (
          <div key={g.label} className="flex flex-wrap items-center gap-2">
            <span className="w-[92px] shrink-0 text-[color:var(--ink-2)]">{g.label}</span>
            <span className="flex min-w-0 flex-1 flex-wrap gap-1.5">
              {g.people.map((m) => (
                <span key={m.userId} className="tag-chip !h-[28px] !text-[12px]">
                  <Avatar name={m.displayName} size={18} />
                  {m.displayName}
                  {g.lead && project.leadPmId === m.userId && <span className="badge badge-blue ml-1 !h-[20px] !px-1.5">主负责</span>}
                  {project.managerId === m.userId && <span className="badge badge-plain ml-1 !h-[20px] !px-1.5">代管</span>}
                </span>
              ))}
            </span>
          </div>
        ))}
      {ctos.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-[92px] shrink-0 text-[color:var(--ink-2)]">首席技术官</span>
          <span className="flex min-w-0 flex-1 flex-wrap gap-1.5">
            {ctos.map((u) => (
              <span key={u.id} className="tag-chip !h-[28px] !text-[12px]">
                <Avatar name={u.displayName} size={18} />
                {u.displayName}
              </span>
            ))}
          </span>
        </div>
      )}
      <p className="text-xs text-[color:var(--ink-3)]">主负责对整体推进负责；代管人与项目经理同权。</p>
      {canManageMembers && (
        <div>
          <button type="button" onClick={() => onOpen(true)} className="btn btn-glass !h-9 !px-4 text-[13px]">
            <UserCog className="h-4 w-4" aria-hidden="true" /> 管理成员
          </button>
        </div>
      )}
    </div>
  );
}

/* ============================================================
   六步状态轨（全页唯一一条）
   ============================================================ */

function LifeRail6({
  project,
  phase,
  branchValue,
  motionLine,
  ledger,
  mv,
}: {
  project: ProjectView;
  phase: string;
  branchValue: "custom" | "motion" | null;
  motionLine: boolean;
  ledger: LedgerView | null;
  mv: MotionView | null;
}) {
  const pendingConfirm = project.completionStatus === "pending";
  const no = done0(project);
  const cells: { label: string; sub: string; kind: "done" | "cur" | "todo" | "skip" }[] = [
    {
      label: "初析",
      sub: project.triageDoneAt ? `项目管理办公室 · ${fmtDate(project.triageDoneAt)}` : phase === "triage" ? "进行中" : "",
      kind: phase !== "triage" ? "done" : "cur",
    },
    {
      label: "指派项目经理",
      sub: project.startedAt ? `${project.leadPmName || "PM"} · ${fmtDate(project.startedAt)}` : phase === "triage" ? "完成初析后指派" : phase === "assign" ? "进行中" : "",
      kind: phase === "triage" ? "todo" : phase === "assign" ? "cur" : "done",
    },
    {
      label: "核实",
      sub:
        no > 3
          ? branchValue === "custom"
            ? "含分行自定义节点"
            : branchValue === "motion"
              ? "无分行自定义节点"
              : "已定线"
          : phase === "verify"
            ? "核对流程图 · 标节点"
            : "",
      kind: no > 3 ? "done" : phase === "verify" ? "cur" : "todo",
    },
    motionLine
      ? {
          label: "流程优化",
          sub: pendingConfirm || phase === "confirm" || phase === "done" ? "已上报「已完成」" : mv?.motion ? "进行中 · 定期上报" : phase === "motion" ? "未提交动议" : "",
          kind: pendingConfirm || phase === "confirm" || phase === "done" ? "done" : phase === "motion" ? "cur" : "todo",
        }
      : {
          label: "科技经办评估",
          sub:
            no > 4
              ? project.review?.status === "approved"
                ? `${project.review.decidedAt ? fmtDate(project.review.decidedAt) : ""} 通过`
                : "已通过"
              : phase === "advance"
                ? "等科技经办评估"
                : phase === "assess"
                  ? project.can.reviewCTO
                    ? "评估中 · 你"
                    : "已提交，等科技评估"
                  : "",
          kind: no > 4 ? "done" : phase === "advance" || phase === "assess" ? "cur" : "todo",
        },
    motionLine
      ? { label: "推进", sub: "未涉及", kind: "skip" as const }
      : {
          label: "推进",
          sub:
            phase === "done"
              ? "全部节点上线"
              : phase === "confirm"
                ? ledger
                  ? `${ledger.summary.done} / ${ledger.summary.total} 节点完成`
                  : "等最终确认"
                : phase === "running"
                  ? "节点台账 · 进行中"
                  : "等全部节点完成",
          kind: phase === "confirm" || phase === "done" ? "done" : phase === "running" ? "cur" : "todo",
        },
    {
      label: "最终确认",
      sub:
        project.status === "done"
          ? `项目管理办公室 · ${project.completedAt ? fmtDate(project.completedAt) : "已确认"}`
          : phase === "confirm" || pendingConfirm
            ? project.can.assign
              ? "等你确认"
              : "等项目管理办公室确认"
            : "项目管理办公室",
      kind: project.status === "done" ? "done" : phase === "confirm" || pendingConfirm ? "cur" : "todo",
    },
  ];
  return (
    <section className="nf-track-card glass-card" aria-label="项目进度">
      <div className="nf-track">
        {cells.map((c, i) => (
          <div key={c.label} className={cn("nf-tstep", c.kind)}>
            <span className="nf-tdot" role="img" aria-label={`${c.label}:${c.kind === "done" ? "已完成" : c.kind === "cur" ? "进行中" : c.kind === "skip" ? "未涉及" : "未开始"}`}>
              {c.kind === "done" ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg> : c.kind === "skip" ? "–" : i + 1}
            </span>
            <b>{c.label}</b>
            <small>{c.sub}</small>
          </div>
        ))}
      </div>
      <p className="nf-track-hint">左右滑动看全部 6 步</p>
    </section>
  );
}

/** 走到第几格（1 起；done 记 7)——与老轨（LedgerLifeRail)同一套口径 */
const done0 = (p: ProjectView): number => {
  const phase = p.intake?.phase ?? "";
  if (p.status === "done") return 7;
  if (phase === "confirm" || (phase === "motion" && p.completionStatus === "pending")) return 6;
  if (phase === "running") return 5;
  if (phase === "assess" || phase === "advance" || phase === "motion") return 4;
  if (phase === "verify") return 3;
  if (phase === "assign") return 2;
  return 1;
};

/* ============================================================
   收尾卡：已完成 / 已搁置 / 已取消
   ============================================================ */

function ClosingCard({
  project,
  motionLine,
  onResume,
  onOpenLedger,
  onOpenMotion,
}: {
  project: ProjectView;
  motionLine: boolean;
  /** 恢复推进成功后由外壳整页刷新 */
  onResume: () => Promise<void>;
  /** 展开节点台账 / 动议记录折叠条 */
  onOpenLedger: () => void;
  onOpenMotion: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const label = STATUS_LABEL[project.status];
  const when = project.completedAt ?? project.updatedAt;
  const resume = project.status === "on_hold" && project.can.manage;
  const doResume = async () => {
    setBusy(true);
    try {
      await authFetch(`/api/projects/${project.id}/status`, { method: "POST", body: JSON.stringify({ status: "active", note: "" }) });
      toast.success("已恢复推进");
      await onResume();
    } catch (e) {
      toast.error("操作失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <TaskCard
      icon={project.status === "done" ? <BadgeCheck /> : project.status === "on_hold" ? <Undo2 /> : <TriangleAlert />}
      title={`项目已${label}`}
      help={project.status === "done" ? "节点台账 / 动议记录在下面的入口，动态在折叠条里。" : undefined}
      bar={
        resume ? (
          <button type="button" disabled={busy} onClick={() => void doResume()} className="btn btn-primary !h-10 !px-5 disabled:opacity-50">
            恢复推进
          </button>
        ) : undefined
      }
    >
      <div className="grid gap-3 nf-inset pb-6 pt-3">
        {project.status === "done" && (
          <p className="text-[14px] leading-relaxed text-[color:var(--ink-2)]">
            项目已完成
            {when ? (
              <>
                {" "}
                · 完成于 <span className="font-data">{fmtDateTime(when)}</span>
              </>
            ) : null}
            。结论：{project.completionNote || "流程改造收尾，记录归档。"}
          </p>
        )}
        {project.status === "on_hold" && <p className="text-[14px] leading-relaxed text-[color:var(--ink-2)]">项目已搁置{project.completionNote ? ` · ${project.completionNote}` : ""}；恢复推进后从当前这一步继续。</p>}
        {project.status === "cancelled" && <p className="text-[14px] leading-relaxed text-[color:var(--ink-2)]">项目已取消{project.completionNote ? ` · ${project.completionNote}` : ""}；仍在等待的评审一并作废。</p>}
        <div className="flex flex-wrap gap-2.5">
          {!motionLine && (
            <button type="button" onClick={onOpenLedger} className="btn btn-glass !h-9 !px-4 text-[13px]">
              <ListChecks className="h-4 w-4" aria-hidden="true" /> 看节点台账
            </button>
          )}
          {motionLine && (
            <button type="button" onClick={onOpenMotion} className="btn btn-glass !h-9 !px-4 text-[13px]">
              <Flag className="h-4 w-4" aria-hidden="true" /> 看动议记录
            </button>
          )}
          <span className="inline-flex items-center gap-2 text-[13px] text-[color:var(--ink-2)]">
            <Eye className="h-4 w-4 text-[color:var(--tint)]" aria-hidden="true" /> 概览与动态在折叠条里
          </span>
        </div>
      </div>
    </TaskCard>
  );
}

/* ============================================================
   「修改流程图」确认弹窗（dialog-edit-chart.html:three cases)
   ============================================================ */

function EditChartAskDialog({ kind, onClose, onConfirm }: { kind: "first" | "analyze" | "motion"; onClose: () => void; onConfirm: () => void }) {
  const copy = {
    first: {
      tone: "default" as const,
      icon: <ListChecks className="h-5 w-5" />,
      body: <>现在改不影响任何东西，改完自动保存。</>,
    },
    analyze: {
      tone: "amber" as const,
      icon: <TriangleAlert className="h-5 w-5" />,
      body: (
        <>
          改后会<b>回到初步分析</b>：新增的节点要补写原因和方案，<b>已提交的评估会撤回</b>。
        </>
      ),
    },
    motion: {
      tone: "amber" as const,
      icon: <TriangleAlert className="h-5 w-5" />,
      body: (
        <>
          已提交动议，修改后<b>动议作废</b>，要到另一个系统重新提交。
        </>
      ),
    },
  }[kind];
  return (
    <Dialog onClose={onClose} labelledBy="edit-chart-title" className="max-w-[520px]">
      <DialogHeader id="edit-chart-title" tone={copy.tone} title="修改流程图？" onClose={onClose} />
      <p className="mt-1 text-[14px] leading-relaxed text-[color:var(--ink-2)]">{copy.body}</p>
      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          取消
        </button>
        <button type="button" onClick={onConfirm} className={cn("btn", kind === "first" ? "btn-primary" : "btn-primary text-[color:var(--red-deep)]")}>
          <SquarePen className="h-4 w-4" aria-hidden="true" /> 仍要修改
        </button>
      </DialogActions>
    </Dialog>
  );
}

/* ============================================================
   「这一段怎么走」折叠条
   ============================================================ */

function HowTo() {
  return (
    <ol className="grid list-decimal gap-1.5 pl-5 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
      <li>
        <b className="text-neutral-900">项目管理办公室</b>看自动诊断、做初析，再指派项目经理。
      </li>
      <li>
        <b className="text-neutral-900">项目经理核实</b>：先核对流程图，再标出分行自定义的节点，每个写一句原因。改图权限只给项目经理一方。
      </li>
      <li>
        <b className="text-neutral-900">二选一定线</b>：有 → 转给科技经办；没有 → 去另一个系统提交流程优化动议。
      </li>
      <li>科技经办线：写初步分析（原因 → 怎么线上化 + 结束日），提交后走科技评估，再进节点台账。</li>
      <li>流程优化线：持续上报动议进度，报「已完成」后等最终确认。</li>
      <li>两条线最后都由项目管理办公室最终确认收尾。</li>
    </ol>
  );
}

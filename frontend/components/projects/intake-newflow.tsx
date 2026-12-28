"use client";

/**
 * 新流程（2026-12-25 起）的专属面板，方案 A「一步一步走」的任务卡:
 *   VerifyTaskCard    核实流程——三小步：① 核对流程图（流程图固定在这一步，确认后在这里直接标）
 *                     → ② 标分行自定义节点（图上点选 + 会签与分支清单，各写一句原因）
 *                     → ③ 定线（一个按钮：没标节点 = 去提交流程优化，标了 = 转给科技经办）。改图走页头「修改流程图」（确认弹窗在外壳）。
 *   BranchCard        已定线后的核实结论条（strip):内容 + 有权限时展开改线编辑器。
 *   MotionTaskCard    流程优化——tracking(动议信息 / 三步状态链 / 上报时间线 / 上报表单）、
 *                     unsubmitted(登记表单）、resubmit(改图后动议作废：红色提示 + 灰显旧卡 + 重新登记）。
 *   MotionConfirmCard 动议线的最终确认：PMO 见动议信息 + 状态链 + 上报记录 + 底部操作栏（退回必填原因 / 通过）;
 *                     PM 一方是安静的等待卡。
 * 节点键的算法与键→节点的回显在 lib/intake.ts(flowStepKey / verifyNodes),与服务端同一份规则。
 */

import { useEffect, useMemo, useState } from "react";
import { motion } from "motion/react";
import { BadgeCheck, Check, CircleDot, Flag, Hourglass, ListChecks, RefreshCw, ScanSearch, TriangleAlert, Workflow } from "lucide-react";
import { toast } from "sonner";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { FlowProcess, FlowStep, IntakeView, MotionStatus, MotionView, ProjectView } from "@/lib/types";
import { MOTION_STATUS_LABEL, fmtDate, fmtDateTime, todayISO } from "@/lib/labels";
import { flowStepKey, verifyNodeLabel, verifyNodeOf, verifyNodes } from "@/lib/intake";
import { DUR, EASE_OUT, FADE_RISE, SCALE_FADE } from "@/lib/motion";
import { fetchMotion, postMotionProgress, putBranch, putMotion, useAction } from "@/components/projects/intake-action";
import { FlowGraph } from "@/components/flow-graph";
import { TaskCard, SubmitBar, StepChip, VSec } from "@/components/projects/project-task";
import { Dialog, DialogActions, DialogHeader, Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/** 一条已标（或正在标）的分行自定义节点：键 + 原因；名字与序号在渲染时从流程定义回查 */
interface MarkRow {
  key: string;
  reason: string;
}

/** 本地标记 ↔ 流程图高亮：只有主干节点（m: 键，普通步骤与判断）画在图上、能挂角标;
 *  会签子步骤与分支步骤只在图下方的清单里，不需要步骤 id。键的算法见 lib/intake.ts */
function markedStepIds(steps: FlowStep[], keys: string[]): string[] {
  const wanted = new Set(keys);
  const out: string[] = [];
  steps.forEach((s, i) => {
    // 会签主干不是节点（子步骤逐个算）,图上的会签容器不挂角标
    if (s.countersign) return;
    if (wanted.has(flowStepKey(steps, i)) && s.id) out.push(s.id);
  });
  return out;
}

/** 核实标记的共享状态：VerifyTaskCard(三小步）与 BranchCard 的改线编辑器共用同一套增删与回显 */
function useBranchMarks(v: IntakeView, canEdit: boolean) {
  const branch = v.branch;
  // 本地标记：从后端已存的结论起步（改线时原样带回来）,点流程图 / 勾清单增删，输入框写原因
  const [marks, setMarks] = useState<MarkRow[]>(() => (branch?.customNodes ?? []).map((n) => ({ key: n.key, reason: n.reason })));

  // 后端存的名字（库里只存键，读取时按流程图填 name;键在当前图上找不到时拿它兜底显示）
  const savedNames = useMemo(() => new Map((branch?.customNodes ?? []).map((n) => [n.key, n.name ?? ""])), [branch?.customNodes]);

  // 后端的结论变了（定线 / 改线成功后的刷新）:同步进来，免得本地旧数据盖掉
  useEffect(() => {
    if (!canEdit) return;
    setMarks((branch?.customNodes ?? []).map((n) => ({ key: n.key, reason: n.reason })));
    // 只跟着后端结论走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branch?.decided, branch?.value]);

  return { marks, setMarks, savedNames };
}

/* ============================================================
   VerifyTaskCard · 核实流程的三小步（a-verify)
   ============================================================ */

export function VerifyTaskCard({
  v,
  project,
  process,
  onSaved,
  canEditChart,
  onEditChart,
}: {
  v: IntakeView;
  project: ProjectView;
  process: FlowProcess | null;
  onSaved: () => Promise<void>;
  /** 现在能不能改流程图（页头与第 ① 步右上角的入口按它显隐） */
  canEditChart: boolean;
  /** 打开「修改流程图」的确认弹窗（弹窗与流程编辑器都挂在外壳） */
  onEditChart: () => void;
}) {
  const branch = v.branch;
  const decided = !!branch?.decided;
  // 核实环节的首次判断：后端的 branch.canDecide 只在这个环节为 true(PM 一方与 PMO)
  const canDecide = !!branch?.canDecide && project.status === "active";
  // 核对状态：GET /intake 的 chartChecked(后端 2026-12 底起给；取不到按「未核对」处理，不报错）。
  // PM 改了流程图后端会把它翻回 false,界面自动回到第 ① 步
  const chartChecked = v.chartChecked === true;
  // confirmChart 是可选字段（后端可能还没给）:PM 一方与管理员可以核对，取不到时按 manage 兜底
  const canCheck = (project.can.confirmChart ?? project.can.manage) && project.status === "active" && !chartChecked;
  const steps = process?.steps ?? [];
  const { marks, setMarks, savedNames } = useBranchMarks(v, canDecide);
  const [checking, setChecking] = useState(false);
  const { busy, run } = useAction(onSaved);

  const stepIds = useMemo(() => markedStepIds(steps, marks.map((m) => m.key)), [steps, marks]);
  const missingReason = marks.filter((m) => !m.reason.trim()).length;
  // 第③步只有一个按钮：标没标节点决定走向（2026-12-28 用户要求）
  const hasMark = marks.length > 0;
  // 会签子步骤与判断分支里的步骤：流程图画不出，在图下方的清单里逐个勾选
  const subNodes = useMemo(() => verifyNodes(steps).filter((n) => n.sub), [steps]);

  /** 标上 / 取消一个键（流程图点选与清单勾选共用）;取消时连原因一起清 */
  const toggleKey = (key: string) => {
    if (busy || !key || !chartChecked || !canDecide) return;
    setMarks((prev) => (prev.some((m) => m.key === key) ? prev.filter((m) => m.key !== key) : [...prev, { key, reason: "" }]));
  };

  /** 点流程图上的主干节点（普通步骤与判断）:没标的标上，已标的取消。
   *  会签容器点了不算——会签按有名字的子步骤逐个算，在图下方的清单里勾 */
  const toggle = (stepId: string | null) => {
    if (!stepId || busy || !chartChecked || !canDecide) return;
    const idx = steps.findIndex((s) => s.id === stepId);
    if (idx < 0) return;
    if (steps[idx].countersign) return;
    toggleKey(flowStepKey(steps, idx));
  };

  /** ① 的主按钮：确认这张流程图和实际办业务的步骤一致（POST /chart/check;后端实现中，取不到字段时按未核对兜底） */
  const checkChart = async () => {
    setChecking(true);
    try {
      await authFetch(`/api/projects/${project.id}/chart/check`, { method: "POST" });
      toast.success("已核对流程图", { description: "接下来标节点、定线。" });
      await onSaved();
    } catch (e) {
      toast.error("核对没成功", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请稍后重试" });
    } finally {
      setChecking(false);
    }
  };

  const decideCustom = async () => {
    const ok = await run("定线没成功", () => putBranch(project.id, "custom", marks.map((m) => ({ key: m.key, reason: m.reason.trim() }))));
    if (ok) toast.success("已定线：转给科技经办", { description: "接下来写初步分析。" });
  };

  const decideMotion = async () => {
    const ok = await run("定线没成功", () => putBranch(project.id, "motion", []));
    if (ok) toast.success("已定线：流程优化", { description: "到「流程优化动议」系统提交动议，回来登记。" });
  };

  const subMarked = subNodes.filter((n) => marks.some((m) => m.key === n.key)).length;
  const lineLabel = branch?.value === "custom" ? "含分行自定义 · 转科技经办" : branch?.value === "motion" ? "不含 · 流程优化线" : "";

  const lockAll = !chartChecked;

  return (
    <>
      <TaskCard
        icon={<ScanSearch />}
        title="核实流程"
        lede={<>先看流程图对不对，再<b>标节点</b>、<b>定线</b>。</>}
        help="改流程图的权限只给项目经理一方。"
      >
        <StepChip
          items={[
            { label: chartChecked ? "① 核对流程图 · 已核对" : "① 核对流程图 · 进行中", state: chartChecked ? "ok" : "cur" },
            { label: "② 标出分行自定义的节点", state: lockAll ? "lock" : "cur" },
            { label: "③ 定线", state: lockAll ? "lock" : "plain" },
          ]}
        />

        {/* ① 核对流程图：流程图固定在这一步，② 直接在这张图上标 */}
        <VSec
          no={1}
          state={chartChecked ? "ok" : "cur"}
          title="核对流程图"
          hint={!chartChecked ? "这张流程图和实际办业务的步骤一致吗？" : undefined}
          right={
            <>
              {chartChecked && <span className="badge badge-ok">已核对</span>}
              {canEditChart && (
                <button type="button" onClick={onEditChart} className="btn btn-glass !h-8 !px-3 text-[13px]">
                  <Workflow className="h-3.5 w-3.5" aria-hidden="true" /> 修改流程图
                </button>
              )}
            </>
          }
        >
          {steps.length > 0 ? (
            <div className="mt-2 overflow-hidden rounded-xl border border-black/5">
              <FlowGraph source={{ name: process?.name || project.name, steps }} markedStepIds={stepIds} onSelectStep={chartChecked && canDecide && !busy ? toggle : undefined} height="clamp(300px, 52vh, 620px)" />
            </div>
          ) : (
            <p className="mt-2 rounded-xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] text-[color:var(--amber-deep)]">还没读到流程定义。</p>
          )}
          {canCheck ? (
            <div className="mt-3">
              <button type="button" disabled={busy || checking} onClick={() => void checkChart()} className="btn btn-primary !h-10 !px-5 disabled:opacity-50">
                流程图没问题，下一步
              </button>
            </div>
          ) : !chartChecked ? (
            <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">流程图还没核对。等项目经理一方看过并确认之后，才能标节点、定线。</p>
          ) : null}
        </VSec>

        {/* ② 标出分行自定义的节点：直接在上面这张图上标 */}
        <VSec
          no={2}
          state={lockAll ? "lock" : "cur"}
          title="标出分行自定义的节点"
          hint={undefined}
          lockNote={lockAll ? "先核对流程图" : undefined}
          right={
            !lockAll && (
              <>
                <span className="badge" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
                  {marks.length > 0 ? `已标 ${marks.length} 个` : "还没标"}
                </span>
                {missingReason > 0 && <span className="text-[12px] text-[color:var(--red-deep)]">还差 {missingReason} 个原因</span>}
              </>
            )
          }
        >
          <p className="mt-1 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
            分行自己定的做法、总行系统覆盖不到的节点。在图上点一下标出来，各写一句原因。
          </p>
          <div className={cn(lockAll && "nf-locked nf-lockables")}>
            {marks.length > 0 ? (
              <div className="mt-2 grid gap-1.5">
                {marks.filter((m) => verifyNodeOf(steps, m.key)?.sub !== true).map((m) => (
                  <motion.div key={m.key} {...SCALE_FADE} className="flex flex-wrap items-center gap-2 rounded-xl bg-[color:var(--amber-soft)] px-3 py-2 shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.3)]">
                    <span className="badge shrink-0" style={{ background: "rgba(255,255,255,0.8)", color: "var(--amber-deep)" }}>
                      {verifyNodeLabel(steps, m.key, savedNames.get(m.key))}
                    </span>
                    <input
                      value={m.reason}
                      disabled={busy}
                      onChange={(e) => setMarks((prev) => prev.map((x) => (x.key === m.key ? { ...x, reason: e.target.value } : x)))}
                      placeholder="为什么会有这个自定义节点？"
                      aria-label={`「${verifyNodeLabel(steps, m.key, savedNames.get(m.key))}」是分行自定义节点的原因`}
                      className="field !h-8 min-w-[160px] flex-1 !px-2 !text-[13px]"
                    />
                    {!m.reason.trim() && <span className="shrink-0 text-[12px] text-[color:var(--red-deep)]">还没写</span>}
                    {canDecide && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setMarks((prev) => prev.filter((x) => x.key !== m.key))}
                        className="shrink-0 text-[12px] font-medium text-[color:var(--ink-2)] hover:text-[color:var(--red-deep)]"
                      >
                        取消标记
                      </button>
                    )}
                  </motion.div>
                ))}
              </div>
            ) : (
              <p className="mt-2 rounded-xl border border-dashed px-3 py-3 text-[13px] leading-relaxed text-[color:var(--ink-3)]" style={{ borderColor: "rgba(120,120,128,0.28)" }}>
                {lockAll ? "先核对流程图，再在图上点选要标的节点。" : "在图上点一下要标的节点，这里就会出现原因输入框。"}
              </p>
            )}

            {/* 会签与分支里的步骤：流程图只画主干，这些节点在这里逐个勾选（勾上出现原因输入框） */}
            {subNodes.length > 0 && (
              <div className="mt-3">
                <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
                  会签与分支里的步骤
                  <span className="badge" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
                    {subMarked} / {subNodes.length} 已标
                  </span>
                </p>
                <div className="mt-1.5 overflow-hidden rounded-xl bg-white/50 shadow-[inset_0_0_0_1px_var(--sep)]">
                  {subNodes.map((n, i) => {
                    const row = marks.find((m) => m.key === n.key);
                    const marked = !!row;
                    return (
                      <div key={n.key} className={cn("px-3 py-2", i > 0 && "border-t border-[color:var(--sep)]", marked && "bg-[color:var(--amber-soft)]")}>
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-2 text-[13px]">
                            <input
                              type="checkbox"
                              checked={marked}
                              disabled={busy || !canDecide || !chartChecked}
                              onChange={() => toggleKey(n.key)}
                              aria-label={`把「${n.name}（${n.path}）」标为分行自定义节点`}
                              className="accent-[color:var(--tint)]"
                            />
                            <b className="min-w-0 truncate font-medium text-neutral-900">{n.name}</b>
                            <span className="shrink-0 text-[12px] text-[color:var(--ink-2)]">第 {n.step} 步 · {n.path}</span>
                          </label>
                          {marked && <span className="badge shrink-0 !px-2" style={{ background: "rgba(255,255,255,0.8)", color: "var(--amber-deep)" }}>分行自定义</span>}
                          {marked && !row!.reason.trim() && <span className="shrink-0 text-[12px] text-[color:var(--red-deep)]">还没写原因</span>}
                        </div>
                        {marked && (
                          <input
                            value={row!.reason}
                            disabled={busy}
                            onChange={(e) => setMarks((prev) => prev.map((x) => (x.key === n.key ? { ...x, reason: e.target.value } : x)))}
                            placeholder="为什么会有这个自定义节点？"
                            aria-label={`「${n.name}（${n.path}）」是分行自定义节点的原因`}
                            className="field mt-1.5 !h-8 w-full !px-2 !text-[13px]"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </VSec>

        {/* ③ 定线：只有一个按钮（2026-12-28 用户要求）——没标分行自定义节点就是去提交流程优化，标了就是转给科技经办;
            按钮下面一句说清这条线怎么走、还缺什么 */}
        <VSec
          no={3}
          state={lockAll ? "lock" : "cur"}
          title="定线"
          last
          lockNote={lockAll ? "先核对流程图" : undefined}
          right={<span className="text-[12px] text-[color:var(--ink-3)]">定线后仍可改图</span>}
        >
          <div className={cn("grid content-start gap-1.5", lockAll && "nf-locked nf-lockables")}>
            <button
              type="button"
              disabled={busy || lockAll || !canDecide || missingReason > 0}
              title={lockAll ? "先核对流程图" : missingReason > 0 ? `还差 ${missingReason} 个节点的原因（必填）` : undefined}
              onClick={() => void (hasMark ? decideCustom() : decideMotion())}
              className="btn btn-primary !h-11 w-full disabled:opacity-50"
            >
              {hasMark ? (
                <>
                  <Workflow className="h-4 w-4" aria-hidden="true" /> 有分行自定义节点，转给科技经办
                </>
              ) : (
                <>
                  <ListChecks className="h-4 w-4" aria-hidden="true" /> 没有分行自定义节点，去提交流程优化
                </>
              )}
            </button>
            <p
              className={cn(
                "px-1 text-[12px] leading-relaxed",
                !lockAll && missingReason > 0 ? "text-[color:var(--red-deep)]" : "text-[color:var(--ink-3)]",
              )}
            >
              {!hasMark
                ? "在图上标了节点，这里就变成转给科技经办。"
                : missingReason > 0
                  ? `还差 ${missingReason} 个节点的原因。`
                  : "提交后由科技经办写初步分析。"}
            </p>
          </div>
          {decided && lineLabel && <p className="mt-2 text-[13px] text-[color:var(--ink-2)]">已定线：{lineLabel}。</p>}
        </VSec>
      </TaskCard>
    </>
  );
}

/* ============================================================
   BranchCard · 已定线后的结论条（strip 模式，含改线入口）
   ============================================================ */

export function BranchCard({
  v,
  project,
  process,
  onSaved,
  /** 保留参数以兼容旧调用；本组件现在只渲染结论条 */
  mode,
}: {
  v: IntakeView;
  project: ProjectView;
  process: FlowProcess | null;
  onSaved: () => Promise<void>;
  mode?: "verify" | "strip";
}) {
  void mode;
  const branch = v.branch;
  const decided = !!branch?.decided;
  const steps = process?.steps ?? [];
  // 改线（再判一次）在分析提交之前都可行：PUT /branch 的门是「项目在进行、停在分析、评审还没提交」,
  // branch.canDecide 到了 advance / motion 会变 false,所以这里按环节与身份自行判断（服务端仍有同一道闸）
  const mayDecide = project.can.isPM || project.can.isManager || project.can.isPMO || project.can.isAdmin;
  const canRebranch =
    decided && mayDecide && project.status === "active" && project.completionStatus !== "pending" && (v.phase === "advance" || v.phase === "motion");
  const { marks, setMarks, savedNames } = useBranchMarks(v, canRebranch);
  const [editing, setEditing] = useState(false);
  const [motionAsk, setMotionAsk] = useState(false);
  const { busy, run } = useAction(onSaved);

  const stepIds = useMemo(() => markedStepIds(steps, marks.map((m) => m.key)), [steps, marks]);
  const missingReason = marks.filter((m) => !m.reason.trim()).length;
  const subNodes = useMemo(() => verifyNodes(steps).filter((n) => n.sub), [steps]);
  const lineLabel = branch?.value === "custom" ? "含分行自定义 · 转科技经办" : branch?.value === "motion" ? "不含 · 流程优化线" : "";

  const toggleKey = (key: string) => {
    if (busy || !key) return;
    setMarks((prev) => (prev.some((m) => m.key === key) ? prev.filter((m) => m.key !== key) : [...prev, { key, reason: "" }]));
  };
  const toggle = (stepId: string | null) => {
    if (!stepId || busy) return;
    const idx = steps.findIndex((s) => s.id === stepId);
    if (idx < 0 || steps[idx].countersign) return;
    toggleKey(flowStepKey(steps, idx));
  };

  const decideCustom = async () => {
    const ok = await run("改线没成功", () => putBranch(project.id, "custom", marks.map((m) => ({ key: m.key, reason: m.reason.trim() }))));
    if (ok) {
      setEditing(false);
      toast.success("已改线：转给科技经办", { description: "已填的内容会保留。" });
    }
  };
  const decideMotion = async () => {
    const ok = await run("改线没成功", () => putBranch(project.id, "motion", []));
    if (ok) {
      setEditing(false);
      toast.success("已改线：流程优化", { description: "到「流程优化动议」系统提交动议，回来登记。" });
    }
  };

  const needMark = marks.length === 0;
  const enableHint = (ready: boolean) => ({
    initial: ready ? { opacity: 0.55, y: 1 } : false,
    animate: { opacity: 1, y: 0 },
    transition: { duration: DUR.base, ease: EASE_OUT },
  });

  const editor = (
    <div className="grid gap-3">
      <p className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">
        <b className="text-neutral-900">分行自己定的做法、总行系统覆盖不到的节点</b>，在图上点一下标出来，各写一句原因。
      </p>
      {steps.length > 0 ? (
        <div className="overflow-hidden rounded-2xl border border-black/5">
          <FlowGraph source={{ name: process?.name || project.name, steps }} markedStepIds={stepIds} onSelectStep={busy ? undefined : toggle} height="clamp(300px, 56vh, 640px)" />
        </div>
      ) : (
        <p className="rounded-2xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] text-[color:var(--amber-deep)]">还没读到流程定义。</p>
      )}

      {subNodes.length > 0 && (
        <div>
          <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
            会签与分支里的步骤
            <span className="badge" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
              {subNodes.filter((n) => marks.some((m) => m.key === n.key)).length} / {subNodes.length} 已标
            </span>
          </p>
          <div className="mt-1.5 grid gap-1.5">
            {subNodes.map((n) => {
              const row = marks.find((m) => m.key === n.key);
              const marked = !!row;
              return (
                <motion.div key={n.key} {...SCALE_FADE} className={cn("rounded-xl px-2 py-1.5", marked ? "bg-[color:var(--amber-soft)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.3)]" : "bg-white/45")}>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-2 text-[13px]">
                      <input
                        type="checkbox"
                        checked={marked}
                        disabled={busy}
                        onChange={() => toggleKey(n.key)}
                        aria-label={`把「${n.name}（${n.path}）」标为分行自定义节点`}
                        className="accent-[color:var(--tint)]"
                      />
                      <b className="min-w-0 truncate font-semibold text-neutral-900">{n.name}</b>
                      <span className="shrink-0 text-[12px] text-[color:var(--ink-2)]">第 {n.step} 步 · {n.path}</span>
                    </label>
                    {marked && !row!.reason.trim() && <span className="shrink-0 text-[12px] text-[color:var(--red-deep)]">还没写原因</span>}
                  </div>
                  {marked && (
                    <input
                      value={row!.reason}
                      disabled={busy}
                      onChange={(e) => setMarks((prev) => prev.map((x) => (x.key === n.key ? { ...x, reason: e.target.value } : x)))}
                      placeholder="为什么会有这个自定义节点？"
                      aria-label={`「${n.name}（${n.path}）」是分行自定义节点的原因`}
                      className="field mt-1.5 !h-8 w-full !px-2 !text-[13px]"
                    />
                  )}
                </motion.div>
              );
            })}
          </div>
        </div>
      )}

      <div>
        <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
          标为分行自定义的节点
          <span className="badge" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
            {marks.length} 个
          </span>
          <span className="text-[12px] font-normal text-[color:var(--red-deep)]">*</span>
          <span className="text-[12px] font-normal text-[color:var(--ink-3)]">每个节点一句「为什么会有这个自定义节点」</span>
        </p>
        {marks.length === 0 ? (
          <p className="mt-1.5 text-[13px] text-[color:var(--ink-3)]">在图上点一下或在上面的清单里勾选，这里就会出现原因输入框。</p>
        ) : (
          <div className="mt-1.5 grid gap-1.5">
            {marks.filter((m) => verifyNodeOf(steps, m.key)?.sub !== true).map((m) => {
              return (
                <motion.div key={m.key} {...SCALE_FADE} className="flex flex-wrap items-center gap-2 rounded-xl bg-white/45 px-2 py-1.5">
                  <span className="badge shrink-0" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
                    {verifyNodeLabel(steps, m.key, savedNames.get(m.key))}
                  </span>
                  <input
                    value={m.reason}
                    disabled={busy}
                    onChange={(e) => setMarks((prev) => prev.map((x) => (x.key === m.key ? { ...x, reason: e.target.value } : x)))}
                    placeholder="为什么会有这个自定义节点？"
                    aria-label={`「${verifyNodeLabel(steps, m.key, savedNames.get(m.key))}」是分行自定义节点的原因`}
                    className="field !h-8 min-w-[160px] flex-1 !px-2 !text-[13px]"
                  />
                  {!m.reason.trim() && <span className="shrink-0 text-[12px] text-[color:var(--red-deep)]">还没写</span>}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setMarks((prev) => prev.filter((x) => x.key !== m.key))}
                    className="shrink-0 text-[12px] font-medium text-[color:var(--ink-2)] hover:text-[color:var(--red-deep)]"
                  >
                    取消标记
                  </button>
                </motion.div>
              );
            })}
          </div>
        )}
      </div>

      <div className="grid gap-2 rounded-[18px] bg-white/50 p-3 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)] sm:grid-cols-2">
        <div className="grid content-start gap-1.5">
          <motion.div key={needMark || missingReason > 0 ? "off" : "on"} {...enableHint(!(needMark || missingReason > 0))} className="grid">
            <button
              type="button"
              disabled={busy || needMark || missingReason > 0}
              title={needMark ? "先在流程图上点选至少 1 个分行自定义的节点" : missingReason > 0 ? `还差 ${missingReason} 个节点的原因（必填）` : undefined}
              onClick={() => void decideCustom()}
              className="btn btn-primary !h-10 w-full disabled:opacity-50"
            >
              <Workflow className="h-4 w-4" aria-hidden="true" /> 有分行自定义节点，转给科技经办
            </button>
          </motion.div>
          <p className="text-[12px] leading-relaxed text-[color:var(--ink-3)]">
            {needMark ? "先在流程图上点选至少 1 个分行自定义的节点" : missingReason > 0 ? `还差 ${missingReason} 个节点的原因（必填）` : "提交后由科技经办写初步分析。"}
          </p>
        </div>
        <div className="grid content-start gap-1.5">
          <motion.div key={busy ? "off" : "on"} {...enableHint(!busy)} className="grid">
            <button
              type="button"
              disabled={busy}
              onClick={() => (marks.length > 0 ? setMotionAsk(true) : void decideMotion())}
              className="btn btn-glass !h-10 w-full"
            >
              <ListChecks className="h-4 w-4" aria-hidden="true" /> 没有分行自定义节点，去提交流程优化
            </button>
          </motion.div>
          <p className="text-[12px] leading-relaxed text-[color:var(--ink-3)]">
            {marks.length > 0
              ? `已标 ${marks.length} 个节点，改线会清掉这些标记。`
              : "到另一个系统提交流程优化动议，回来登记。"}
          </p>
        </div>
      </div>
    </div>
  );

  // 已定线后的结论条（还能改线时展开成改线编辑器）
  return (
    <>
      <section className="glass-card p-5">
        <h2 className="flex flex-wrap items-center gap-2 text-[14px] font-semibold text-neutral-900">
          <Workflow className="h-4 w-4 text-[color:var(--tint)]" aria-hidden="true" />
          核实结论
          <span className="badge badge-blue">{lineLabel}</span>
          {canRebranch && (
            <button type="button" onClick={() => setEditing((x) => !x)} className="ml-auto text-xs font-medium text-[color:var(--tint)] hover:underline">
              {editing ? "收起" : "改线"}
            </button>
          )}
        </h2>
        {!editing && (
          <div className="mt-2 grid gap-1">
            {(branch?.customNodes ?? []).map((n) => {
              return (
                <p key={n.key} className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">
                  <span className="font-medium text-neutral-900">{verifyNodeLabel(steps, n.key, n.name)}</span>
                  <span className="mx-1.5 text-[color:var(--ink-3)]">·</span>
                  {n.reason}
                </p>
              );
            })}
            {(branch?.customNodes ?? []).length === 0 && <p className="text-[13px] text-[color:var(--ink-2)]">动议与进度在「流程优化」卡里。</p>}
            {canRebranch && <p className="mt-1 text-[12px] leading-relaxed text-[color:var(--ink-3)]">分析提交前可以改线，已填的内容会保留。</p>}
          </div>
        )}
        {editing && canRebranch && <div className="mt-3">{editor}</div>}
      </section>
      {motionAsk && (
        <MotionSwitchDialog
          marks={marks.length}
          busy={busy}
          onClose={() => setMotionAsk(false)}
          onConfirm={() => {
            setMotionAsk(false);
            void decideMotion();
          }}
        />
      )}
    </>
  );
}

/** 改走流程优化前的确认：已标的节点会被清掉 */
function MotionSwitchDialog({ marks, busy, onClose, onConfirm }: { marks: number; busy: boolean; onClose: () => void; onConfirm: () => void }) {
  return (
    <Dialog onClose={onClose} labelledBy="motion-switch-title" className="max-w-[460px]">
      <DialogHeader
        id="motion-switch-title"
        title="改走流程优化线？"
        subtitle={`已标的 ${marks} 个节点会被清掉；流程优化到另一个系统提交，回来登记。`}
        onClose={onClose}
      />
      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          再想想
        </button>
        <button type="button" disabled={busy} onClick={onConfirm} className="btn btn-primary disabled:opacity-50">
          确定改线
        </button>
      </DialogActions>
    </Dialog>
  );
}

/* ============================================================
   动议线：三步状态链、动议信息、上报时间线（共用的小件）
   ============================================================ */

const MOTION_STEPS: { key: MotionStatus; label: string }[] = [
  { key: "submitted", label: "已提交" },
  { key: "in_progress", label: "优化中" },
  { key: "done", label: "已完成" },
];

/** 三步状态链：已走过的连线用 scaleX 从 0→1 过渡填充（240ms),不再闪换底色 */
function MotionChain({ status }: { status: MotionStatus }) {
  const curIdx = MOTION_STEPS.findIndex((s) => s.key === status);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {MOTION_STEPS.map((s, i) => (
        <span key={s.key} className="flex items-center gap-1.5">
          {i > 0 && (
            <span className="relative h-[2px] w-5 overflow-hidden rounded bg-[rgba(120,120,128,0.3)]" aria-hidden="true">
              <motion.span
                className="absolute inset-0 origin-left rounded bg-[color:var(--tint)]"
                initial={false}
                animate={{ scaleX: i <= curIdx ? 1 : 0 }}
                transition={{ duration: DUR.base, ease: EASE_OUT }}
              />
            </span>
          )}
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-3 py-1 text-[13px] font-semibold",
              i === curIdx
                ? status === "done"
                  ? "bg-[color:var(--green-soft)] text-[color:var(--green-deep)] shadow-[inset_0_0_0_1px_rgba(52,199,89,0.4)]"
                  : "bg-[color:var(--tint-soft)] text-[color:var(--tint-deep)] shadow-[inset_0_0_0_1px_rgba(0,113,227,0.35)]"
                : i < curIdx
                  ? "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]"
                  : "bg-white/60 text-[color:var(--ink-3)] shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.06)]",
            )}
          >
            {i < curIdx && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
            {i === curIdx && <CircleDot className="h-3.5 w-3.5" aria-hidden="true" />}
            {s.label}
          </span>
        </span>
      ))}
    </div>
  );
}

/** 动议信息（名称 / 提交人 / 提交日期 / 最近上报） */
function MotionInfoBox({ m }: { m: NonNullable<MotionView["motion"]> }) {
  return (
    <div className="rounded-2xl bg-white/55 px-4 py-3 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
      <b className="text-[14px] font-semibold text-neutral-900">{m.name}</b>
      <p className="mt-1 text-[13px] text-[color:var(--ink-2)]">
        提交人 {m.submitter || "—"} · 提交日期 {m.submittedAt ? fmtDate(m.submittedAt) : "—"}
        {m.updatedAt && <> · 最近上报 {fmtDateTime(m.updatedAt)} · {m.statusLabel || MOTION_STATUS_LABEL[m.status]}</>}
      </p>
      {m.stale && (
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: DUR.base, ease: EASE_OUT }}
          className="mt-2 rounded-xl bg-[color:var(--amber-soft)] px-3 py-2 text-[13px] font-medium text-[color:var(--amber-deep)]"
        >
          已 {m.daysSinceUpdate} 天没上报，有进展就回来报一次。
        </motion.p>
      )}
    </div>
  );
}

/** 上报记录时间线 */
function MotionTimeline({ m }: { m: NonNullable<MotionView["motion"]> }) {
  const updates = [...(m.updates ?? [])].sort((a, b) => a.at.localeCompare(b.at));
  if (updates.length === 0) return <p className="text-[13px] text-[color:var(--ink-3)]">还没有上报记录。</p>;
  return (
    <ol className="mt-2">
      {updates.map((u, i) => (
        <motion.li key={u.id} {...FADE_RISE} className="flex gap-3">
          <div className="flex w-[26px] shrink-0 flex-col items-center pt-1.5">
            <span
              className={cn(
                "z-[1] size-[9px] rounded-full ring-4 ring-white/80",
                u.status === "done" ? "bg-[color:var(--green)]" : u.status === "in_progress" ? "bg-[color:var(--tint)]" : "bg-[color:var(--indigo)]",
              )}
            />
            {i < updates.length - 1 && <span className="min-h-[18px] w-0.5 flex-1 bg-gradient-to-b from-[rgba(120,120,128,0.22)] to-[rgba(120,120,128,0.08)]" />}
          </div>
          <div className="min-w-0 flex-1 pb-3">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <b className="text-[13px] font-semibold text-neutral-900">{u.statusLabel || MOTION_STATUS_LABEL[u.status]}</b>
              <span className="text-[12px] tabular-nums text-[color:var(--ink-3)]">
                {u.by || "—"} · {fmtDateTime(u.at)}
              </span>
            </div>
            {u.note && <p className="mt-0.5 whitespace-pre-wrap text-[13px] leading-relaxed text-[color:var(--ink-2)]">{u.note}</p>}
          </div>
        </motion.li>
      ))}
    </ol>
  );
}

/** 动议线的小标题（动议信息 / 进展到哪一步 / 上报记录） */
function Blk({ title, count, children }: { title: string; count?: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
        {title}
        {count && <span className="badge badge-plain font-data">{count}</span>}
      </p>
      <div className="mt-1.5">{children}</div>
    </div>
  );
}

/* ============================================================
   MotionTaskCard · 流程优化（a-motion:tracking / unsubmitted / resubmit)
   ============================================================ */

export function MotionTaskCard({
  project,
  me,
  onSaved,
  /** 动议视图（外壳统一拉取后传入；null = 还在读） */
  mv,
  /** 重新拉取动议视图 */
  reloadMotion,
}: {
  project: ProjectView;
  me: SessionUser;
  onSaved: () => Promise<void>;
  mv: MotionView | null;
  reloadMotion: () => Promise<void>;
}) {
  void me;
  const { run } = useAction(onSaved);

  if (!mv) {
    return (
      <TaskCard icon={<Flag />} title="流程优化">
        <VSec no={1} title="动议" last>
          <p className="mt-1 text-[13px] text-[color:var(--ink-3)]">读取动议进度中…</p>
        </VSec>
      </TaskCard>
    );
  }

  const m = mv.motion;
  const voided = mv.voided ?? [];
  const resubmit = !m && voided.length > 0;

  return (
    <TaskCard
      icon={<Flag />}
      title="流程优化"
      tag={
        m ? (
          <span className={cn("badge", m.status === "done" ? "badge-ok" : m.status === "in_progress" ? "badge-blue" : "badge-indigo")}>
            {m.statusLabel || MOTION_STATUS_LABEL[m.status]}
          </span>
        ) : resubmit ? (
          <span className="badge badge-warn">未提交动议</span>
        ) : (
          <span className="badge badge-warn">未提交动议</span>
        )
      }
      lede={m ? undefined : resubmit ? "动议已作废，重新登记前项目停在「未提交动议」。" : undefined}
      help="动议在另一个系统提交，这里只登记与上报进度。"
    >
      {/* tracking:琥珀提示 */}
      {m && (
        <div className="nf-notice mt-3 flex items-start gap-2 rounded-xl bg-[color:var(--amber-soft)] text-[13px] leading-relaxed text-[color:var(--amber-deep)]">
          <RefreshCw className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            动议在<b>另一个系统「流程优化动议」</b>办理，有进展就回来上报。
          </span>
        </div>
      )}

      {/* resubmit:改了流程图，原动议作废 */}
      {resubmit && (
        <>
          <div className="nf-notice mt-3 flex items-start gap-2 rounded-xl bg-[color:var(--red-soft)] text-[13px] leading-relaxed text-[color:var(--red-deep)]">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              <b>改了流程图，动议已作废。</b>到另一个系统重新提交，回来重新登记。
            </span>
          </div>
          {voided.map((vd, i) => (
            <div key={i} className="nf-notice mt-2 rounded-xl bg-white/45 opacity-70 shadow-[inset_0_0_0_1px_var(--sep)]">
              <div className="flex flex-wrap items-center gap-2">
                <b className="text-[14px] font-semibold text-[color:var(--ink-2)]">{vd.name}</b>
                <span className="badge badge-plain">
                  已作废{vd.voidedAt ? ` · ${fmtDate(vd.voidedAt)}` : ""}
                  {vd.voidedReason ? `因${vd.voidedReason}` : "因修改流程图"}
                </span>
              </div>
              <p className="mt-1 text-[12px] text-[color:var(--ink-3)]">
                提交人 {vd.submitter || "—"}
                {vd.submittedAt ? ` · 原提交日期 ${fmtDate(vd.submittedAt)}` : ""}
              </p>
            </div>
          ))}
        </>
      )}

      {/* unsub:还没登记的提示 */}
      {!m && !resubmit && (
        <div className="nf-notice mt-3 flex items-start gap-2 rounded-xl bg-[color:var(--amber-soft)] text-[13px] leading-relaxed text-[color:var(--amber-deep)]">
          <RefreshCw className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>到另一个系统提交流程优化动议，提交后回来登记。</span>
        </div>
      )}

      {/* tracking:动议信息 + 状态链 + 上报时间线 + 上报表单 */}
      {m && (
        <div className="grid gap-4 nf-inset pb-1 pt-3">
          <Blk title="动议信息">
            <MotionInfoBox m={m} />
          </Blk>
          <Blk title="进展到哪一步">
            <MotionChain status={m.status} />
          </Blk>
          <Blk title="上报记录" count={`${(m.updates ?? []).length} 条`}>
            <MotionTimeline m={m} />
          </Blk>
          {mv.can.report ? (
            <MotionReport projectId={project.id} current={m.status} run={run} reload={reloadMotion} />
          ) : (
            <p className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">进度由项目经理一方上报，你现在只看。</p>
          )}
        </div>
      )}

      {/* unsubmitted / resubmit:空白的登记表单 */}
      {!m && mv.can.edit && (
        <div className="nf-inset pb-5 pt-3">
          <MotionRegister projectId={project.id} me={me} run={run} reload={reloadMotion} again={resubmit} />
        </div>
      )}
      {!m && !mv.can.edit && (
        <p className="nf-inset pb-5 pt-2 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
          {resubmit ? "等项目经理一方重新提交动议后，回来重新登记。" : "等项目经理一方提交动议后，回来在这里登记。"}
        </p>
      )}
    </TaskCard>
  );
}

/** 登记动议：动议名称 / 提交人 / 提交日期三个必填，缺什么在按钮上方一次说清；again = 改图作废后的重新登记 */
function MotionRegister({
  projectId,
  me,
  run,
  reload,
  again,
}: {
  projectId: string;
  me: SessionUser;
  run: (label: string, fn: () => Promise<unknown>, ok?: string) => Promise<boolean>;
  reload: () => Promise<void>;
  again?: boolean;
}) {
  const [name, setName] = useState("");
  const [submitter, setSubmitter] = useState(me.displayName || "");
  const [submittedAt, setSubmittedAt] = useState(todayISO());
  const [tried, setTried] = useState(false);
  const miss = [!name.trim() ? "动议名称" : "", !submitter.trim() ? "提交人" : "", !submittedAt ? "提交日期" : ""].filter(Boolean);

  const go = async () => {
    setTried(true);
    if (miss.length > 0) return;
    const ok = await run("登记没成功", () => putMotion(projectId, { name: name.trim(), submitter: submitter.trim(), submittedAt }));
    if (ok) {
      toast.success("已登记动议", { description: "动议每有进展，回来上报一次。" });
      await reload();
    }
  };

  return (
    <div className="rounded-2xl bg-white/50 p-4 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
      <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
        {again ? "重新登记动议" : "登记动议"}
        <span className="text-[12px] font-normal text-[color:var(--ink-3)]">三项必填</span>
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-[minmax(0,1fr)_150px_150px]">
        <Field label="动议名称" hint={again ? "在另一个系统重新提交时用的名称" : "在另一个系统提交时用的名称"} required>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={again ? "例：对公开户预约线上化动议（修订版）" : "如：报销流程优化动议"}
            aria-label="动议名称"
            className="field !h-10 !text-[13px]"
          />
        </Field>
        <Field label="提交人" required>
          <input value={submitter} onChange={(e) => setSubmitter(e.target.value)} placeholder="谁提的动议" aria-label="提交人" className="field !h-10 !text-[13px]" />
        </Field>
        <Field label="提交日期" required>
          <input type="date" value={submittedAt} onChange={(e) => setSubmittedAt(e.target.value)} aria-label="提交日期" className="field !h-10 !text-[13px]" />
        </Field>
      </div>
      {tried && miss.length > 0 && <p className="mt-1 text-[13px] text-[color:var(--red-deep)]">还差：{miss.join("、")}——补上才能登记。</p>}
      <div className="mt-3">
        <button type="button" onClick={() => void go()} className="btn btn-primary !h-10 !px-5">
          登记动议
        </button>
      </div>
    </div>
  );
}

/** 上报进度：状态下拉（默认 = 动议当前状态） + 一句说明（必填）,缺什么在按钮上一句话说明 */
function MotionReport({
  projectId,
  current,
  run,
  reload,
}: {
  projectId: string;
  current: MotionStatus;
  run: (label: string, fn: () => Promise<unknown>, ok?: string) => Promise<boolean>;
  reload: () => Promise<void>;
}) {
  // 默认值 = 动议当前的状态：已提交的默认报「已提交」，别替人多跳一步
  const [status, setStatus] = useState<MotionStatus>(current);
  const [note, setNote] = useState("");
  const [tried, setTried] = useState(false);
  const miss = !note.trim() ? ["一句说明"] : [];

  const go = async () => {
    setTried(true);
    if (miss.length > 0) return;
    const ok = await run("上报没成功", () => postMotionProgress(projectId, { status, note: note.trim() }));
    if (ok) {
      toast.success("已上报进度", { description: status === "done" ? "动议已完成，等项目管理办公室最终确认" : "记录已写入动议的时间线" });
      setNote("");
      await reload();
    }
  };

  return (
    <div className="rounded-2xl bg-white/50 p-4 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
      <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
        上报进度
        <span className="badge" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>说明必填</span>
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[13px] text-[color:var(--ink-2)]">
          状态
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as MotionStatus)}
            aria-label="上报的状态"
            className="field !h-9 w-auto !px-2 !text-[13px]"
          >
            {MOTION_STEPS.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => setTried(true)}
          placeholder="一句话说明进展或结论"
          aria-label="进度说明"
          className="field !h-9 min-w-[180px] flex-1 !px-2 !text-[13px]"
        />
        <button type="button" onClick={() => void go()} className="btn btn-primary !h-9 shrink-0 !px-4 text-[13px]">
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> 上报
        </button>
      </div>
      {tried && miss.length > 0 && <p className="mt-1.5 text-[12px] text-[color:var(--red-deep)]">还差：{miss.join("、")}。</p>}
      {status === "done" && <p className="mt-1.5 text-[12px] leading-relaxed text-[color:var(--ink-3)]">报「已完成」后等项目管理办公室最终确认。</p>}
    </div>
  );
}

/* ============================================================
   MotionConfirmCard · 动议线的最终确认（a-confirm ?line=motion)
   PMO:动议信息 + 状态链 + 上报记录 + 底部操作栏（退回必填原因 / 通过，项目完成）;
   PM 一方与旁观者：安静的等待卡。
   ============================================================ */

export function MotionConfirmCard({
  project,
  mv,
  onSaved,
}: {
  project: ProjectView;
  mv: MotionView | null;
  onSaved: () => Promise<void>;
}) {
  const m = mv?.motion ?? null;
  const canDecide = !!project.can.assign && project.status === "active";
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const decide = async (decision: "approve" | "reject") => {
    setBusy(true);
    try {
      await authFetch(`/api/projects/${project.id}/completion`, { method: "POST", body: JSON.stringify({ decision, note: note.trim() }) });
      toast.success(decision === "approve" ? "已通过最终确认，项目完成" : "已退回，动议回到「优化中」", {
        description: decision === "approve" ? `「${project.name}」已标记为完成` : "项目经理继续上报进度。",
      });
      setNote("");
      await onSaved();
    } catch (e) {
      toast.error("操作失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };

  // PM 一方 / 其他角色：安静的等待卡
  if (!canDecide) {
    const last = m?.updates?.length ? [...m.updates].sort((a, b) => a.at.localeCompare(b.at)).at(-1) : null;
    return (
      <TaskCard icon={<Flag />} title="动议已上报「已完成」">
        <div className="nf-notice mt-3 flex items-center gap-3 rounded-xl bg-white/55 shadow-[inset_0_0_0_1px_var(--sep)]">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[color:var(--indigo-soft)] text-[color:var(--indigo-deep)]">
            <Hourglass className="h-5 w-5" aria-hidden="true" />
          </span>
          <span className="min-w-0">
            <b className="block text-[14px] font-semibold text-neutral-900">等项目管理办公室最终确认</b>
            <span className="mt-0.5 block text-[13px] leading-relaxed text-[color:var(--ink-2)]">通过后项目完成；退回则回到「优化中」。</span>
          </span>
        </div>
        {m && (
          <div className="grid gap-4 nf-inset pb-5 pt-3">
            <Blk title="你上报到哪一步">
              <MotionChain status={m.status} />
            </Blk>
            {last && (
              <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
                <b className="font-semibold text-neutral-900">{last.statusLabel || MOTION_STATUS_LABEL[last.status]}</b>
                <span className="text-[color:var(--ink-2)]">{last.note}</span>
                <span className="text-[12px] tabular-nums text-[color:var(--ink-3)]">{fmtDateTime(last.at)}</span>
              </div>
            )}
          </div>
        )}
      </TaskCard>
    );
  }

  return (
    <TaskCard
      icon={<BadgeCheck />}
      title="最终确认"
      tag={<span className="badge badge-indigo">待确认</span>}
      lede={
        <>
          动议已完成。<b>通过</b>即结项，<b>退回</b>则回到「优化中」。
        </>
      }
      bar={
        <SubmitBar
          tone="info"
          text={note.trim() ? "退回原因已填" : "通过，或写一句退回原因后退回"}
          sub="退回必填原因；通过后项目完成。"
          actions={
            <>
              <span className="fld">
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="退回原因（必填）：哪里不行，写一句"
                  aria-label="退回原因"
                  className="field !h-10 !text-[13px]"
                />
              </span>
              <button type="button" disabled={busy || !note.trim()} onClick={() => void decide("reject")} className="btn btn-glass !h-10 !px-4 text-[color:var(--red-deep)] disabled:opacity-50">
                退回
              </button>
              <button type="button" disabled={busy} onClick={() => void decide("approve")} className="btn btn-primary !h-11 !px-5 disabled:opacity-50">
                通过，项目完成
              </button>
            </>
          }
        />
      }
    >
      {!m ? (
        <VSec no={1} title="动议" last>
          <p className="mt-1 text-[13px] text-[color:var(--ink-3)]">读取动议进度中…</p>
        </VSec>
      ) : (
        <div className="grid gap-4 nf-inset pb-1 pt-3">
          <Blk title="动议信息">
            <MotionInfoBox m={m} />
          </Blk>
          <Blk title="进展到哪一步">
            <MotionChain status={m.status} />
          </Blk>
          <Blk title="上报记录" count={`${(m.updates ?? []).length} 条`}>
            <MotionTimeline m={m} />
          </Blk>
        </div>
      )}
    </TaskCard>
  );
}

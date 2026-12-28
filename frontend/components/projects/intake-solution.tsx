"use client";

/**
 * PM 的分析定责页。存量模式（「PM 按优先级推进」环节）按四个问题并列走（2026-11-29 分析简化 v2):
 *   ① 流程是否完整——结构完整 / 有缺口；有缺口时「去补全」直达流程定义编辑，回来确认「结构完整」
 *   ② 原因分析——线下组、移动端组逐节点各写一条原因（不合并）,可按节点交由一位 BH;不互通的节点不写原因
 *   ③ 线上化方案——逐节点写一句「怎么线上化」并选总行 / 分行实施（选分行的必须移交 CTO);下方补充说明选填
 *   ④ 技术支持——无不互通且无分行实施时自选，否则锁定「必须移交 CTO」
 * 台账模式（2026-12-17 起）改成先后两步:
 *   ① 原因分析——全部问题节点（线下 → 移动端 → 不互通）逐个写「之前是什么原因造成的」，可交由 BH;流程完整性也在这一步
 *   ② 实施方案——原因写齐才解锁：逐节点「怎么线上化」+ 总行 / 分行实施 + 结束日 + 总行节点的负责人 BH
 *   原因没写齐时前端不发实施方案字段（服务端会整单 400「先完成原因分析，才能录入实施方案」）。
 * 旧的三条推进线 / 节点三态标注 / 技术点与批量标注退场；存量数据收进「历史承接记录」折叠区。
 * PM / CTO / 管理员能改全部；被交由的经办只能改自己节点的原因。申请 CTO 协助的入口在右栏团队卡片（intake-support.tsx)。
 */

import { createContext, useContext, useEffect, useState } from "react";
import { FileSignature, PencilLine, Workflow } from "lucide-react";
import { toast } from "sonner";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { FlowProcess, IntakeAssessment, IntakeLineKey, IntakePoint, IntakeView, NodeRef, ProjectView, Verdict } from "@/lib/types";
import { VERDICT_LABEL, fmtDateTime, isPastDay, mdDate, verdictClass } from "@/lib/labels";
import { ctoDemand, completenessText, firstReasonMissingNode, ledgerReasonMissing, nodePlanOf, problemNodes, reasonRows } from "@/lib/intake";
import { focusAnchor } from "@/lib/form-focus";
import { NodeChip, lineMeta } from "@/components/projects/intake-bits";
import { putSolution, useAction } from "@/components/projects/intake-action";
import { SummaryItems, SummaryItemsEditor } from "@/components/projects/intake-summary-items";
import { SupportDialog, SupportPanel } from "@/components/projects/intake-support";
import { TaskCard, SubmitBar, StepChip, VSec } from "@/components/projects/project-task";
import { EditProcessModal } from "@/components/followup/edit-process-modal";
import { Dialog, DialogActions, DialogHeader, Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

export function IntakeSolution({
  v,
  project,
  me,
  process,
  onSaved,
  focusNode,
  onFocused,
  ledgerMode,
  newFlow,
  onAddMembers,
  onGoFlow,
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  /** 当前工作副本的流程定义；「去补全」打开编辑器用 */
  process: FlowProcess | null;
  onSaved: () => Promise<void>;
  /** 从工作台 / 概览的「去写」带来的节点：打开后滚到并聚焦它的原因输入框 */
  focusNode?: { node: string; line: string } | null;
  /** 聚焦完成后通知调用方清掉（免得切回来又跳一次） */
  onFocused?: () => void;
  /** 台账模式：先原因分析（全部问题节点，含不互通）,原因写齐才解锁实施方案；提交后没有 PMO 终审 */
  ledgerMode?: boolean;
  /** 新流程（2026-12-25 起）:核实后走了科技经办线——整条按分行实施，不选总行 / 分行，提交后必走 CTO 评估 */
  newFlow?: boolean;
  /** 打开「成员」弹层：项目里还没有 BH 时，「交由 / 负责人」旁边给一个添加 BH 的直达入口 */
  onAddMembers?: () => void;
  /** 去「流程」标签看流程图（确认流程图那一步用） */
  onGoFlow: () => void;
}) {
  const [editOpen, setEditOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // 确认流程图：看过没问题才点；点了之后流程图锁定，才能开始写原因
  const confirmChart = async () => {
    setConfirming(true);
    try {
      await authFetch(`/api/projects/${project.id}/chart/confirm`, { method: "POST" });
      toast.success("流程图已确认", { description: "流程图自此锁定，可以开始写原因了" });
      await onSaved();
    } catch (e) {
      toast.error("确认没成功", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请稍后重试" });
    } finally {
      setConfirming(false);
    }
  };
  const support = v.ctoSupport;
  const demand = ctoDemand(v);
  const canEdit = v.can.edit;
  // 被 PMO 终审退回：退回意见放在最上面（台账模式没有终审，不会有这一条）
  const returned = !ledgerMode && v.phase === "advance" && v.finals[0]?.decision === "returned" ? v.finals[0] : null;

  // ---- 台账模式的分析两步：服务端给了 analysisStep / reasonsComplete 就听服务端的;
  // 字段还没到（旧后端）时按原因数据兜底推断，行为一致 ----
  const reasonsComplete = ledgerMode ? (v.reasonsComplete ?? ledgerReasonMissing(v).length === 0) : true;
  const step: "reason" | "plan" = ledgerMode ? (v.analysisStep ?? (reasonsComplete ? "plan" : "reason")) : "plan";
  const reasonsLeft = ledgerMode ? (v.reasonsLeft ?? ledgerReasonMissing(v).length) : 0;
  const firstMissing = ledgerMode ? firstReasonMissingNode(v) : undefined;
  const handlers = project.members.filter((m) => m.role === "handler");
  // 提交卡的缺项分开数：原因（含不互通）与实施方案（怎么线上化 / 结束日）
  const reasonMiss = ledgerMode ? v.missing.filter((m) => m.endsWith("的原因")) : [];
  const implMiss = ledgerMode ? v.missing.filter((m) => !m.endsWith("的原因")) : [];

  // 「去写」直达：等面板渲染完，滚到那个节点并聚焦原因输入框（再闪一下标出位置）
  useEffect(() => {
    if (!focusNode) return;
    const t = window.setTimeout(() => {
      focusAnchor(`intake-node-${focusNode.node}`);
      onFocused?.();
    }, 350);
    return () => window.clearTimeout(t);
    // 只跟着 focusNode 走：onFocused 是清理回调，不参与触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNode]);

  return (
    <AddMembersCtx.Provider value={onAddMembers ?? null}>
    <div className="grid gap-4">
      {returned && (
        <p className="rounded-2xl bg-[color:var(--red-soft)] px-4 py-3 text-[13px] leading-relaxed text-[color:var(--red-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,59,48,0.25)]">
          <b>PMO 已退回整改</b>
          <span className="ml-2 text-[11px] text-[color:var(--ink-3)]">
            {returned.decidedByName} · {fmtDateTime(returned.decidedAt)}
          </span>
          <br />
          {returned.note}
          <span className="text-[color:var(--ink-2)]">　按意见调整后重新提交（要不要 CTO 可以重新选）。</span>
        </p>
      )}
      {ledgerMode && !newFlow && !project.chartConfirmed ? (
        <section className="glass-card space-y-3 p-5">
          <div className="flex items-start gap-3">
            <span className="badge badge-plain mt-0.5 shrink-0 !h-7"><Workflow className="h-4 w-4" /></span>
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-base font-semibold">第一步：先看流程图有没有问题</h3>
              <p className="text-sm text-[color:var(--ink-2)]">
                后面的原因和方案都是按这张流程图的节点写的。确认之前可以随便改流程图；确认之后就锁定，不能再改。
              </p>
            </div>
          </div>
          {project.can.confirmChart ? (
            <div className="flex flex-wrap gap-3">
              <button type="button" className="btn btn-glass" onClick={onGoFlow}>看流程图 / 有问题先改</button>
              <button type="button" className="btn btn-primary disabled:opacity-50" onClick={() => void confirmChart()} disabled={confirming}>{confirming ? "正在确认…" : "流程图没问题，开始分析"}</button>
            </div>
          ) : (
            <p className="text-sm text-[color:var(--ink-2)]">流程图还没确认。等主负责 PM 看过并确认之后，才能开始写原因和方案。</p>
          )}
        </section>
      ) : canEdit ? (
        ledgerMode ? (
          <>
            {/* 步骤条：一眼看出现在在哪一步 */}
            <LedgerAnalysisSteps step={step} reasonsLeft={reasonsLeft} complete={reasonsComplete} newFlow={newFlow} />
            {/* ① 原因分析：全部问题节点（含不互通）写「之前是什么原因造成的」，可交由 BH;流程完整性也在这张卡 */}
            <ReasonsStepCard v={v} project={project} me={me} onSaved={onSaved} onEdit={() => setEditOpen(true)} complete={reasonsComplete} reasonsLeft={reasonsLeft} step={step} />
            {/* ② 实施方案：原因写齐才解锁；没写齐时整卡锁定，只发原因字段的请求（服务端会拒收实施方案字段）。
                新流程（科技经办线）:整条按分行实施，不选总行 / 分行，也不选负责人 */}
            <SolutionCard v={v} projectId={project.id} onSaved={onSaved} ledgerMode newFlow={newFlow} handlers={handlers} locked={step === "reason"} reasonsLeft={reasonsLeft} firstMissingNode={firstMissing} me={me} />
            <SupportCard v={v} demand={demand} ledgerMode={ledgerMode} newFlow={newFlow} />
          </>
        ) : (
          <>
            <CompletenessCard v={v} projectId={project.id} onEdit={() => setEditOpen(true)} onSaved={onSaved} />
            <ReasonsCard v={v} project={project} me={me} onSaved={onSaved} />
            <SolutionCard v={v} projectId={project.id} onSaved={onSaved} handlers={handlers} me={me} />
            <SupportCard v={v} demand={demand} />
          </>
        )
      ) : (
        <IntakeReadonly v={v} project={project} me={me} demand={demand} projectId={project.id} onSaved={onSaved} ledgerMode={ledgerMode} newFlow={newFlow} locked={step === "reason"} />
      )}

      {/* 提交 */}
      {canEdit && (
        <section className="glass-card p-5">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
            提交承接方案
            <span className={cn("badge ml-auto !h-[20px] text-[11px]", v.missing.length > 0 ? "badge-amber" : "badge-ok")}>
              {v.missing.length === 0
                ? newFlow || demand.locked
                  ? "方案已齐备 · 提交后进入 CTO 评估"
                  : "方案已齐备"
                : ledgerMode
                  ? [
                      reasonMiss.length > 0 && `还差 ${reasonMiss.length} 条原因`,
                      implMiss.length > 0 && `还差 ${implMiss.length} 项实施方案`,
                    ]
                      .filter(Boolean)
                      .join("、")
                  : `还差 ${v.missing.length} 项`}
            </span>
          </h2>
          {v.missing.length > 0 ? (
            ledgerMode ? (
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                {reasonMiss.length > 0 && (
                  <div>
                    <p className="text-xs font-semibold text-[color:var(--ink-2)]">原因（之前是什么原因造成的）</p>
                    <ul className="mt-1.5 grid gap-1.5">
                      {reasonMiss.map((m) => (
                        <li key={m} className="flex items-start gap-2 text-[13px]">
                          <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-[color:var(--red-soft)] text-[11px] font-bold text-[color:var(--red-deep)]">!</span>
                          <span className="font-medium text-neutral-900">{m}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {implMiss.length > 0 && (
                  <div>
                    <p className="text-xs font-semibold text-[color:var(--ink-2)]">实施方案（怎么线上化 / 结束日）</p>
                    <ul className="mt-1.5 grid gap-1.5">
                      {implMiss.map((m) => (
                        <li key={m} className="flex items-start gap-2 text-[13px]">
                          <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-[color:var(--red-soft)] text-[11px] font-bold text-[color:var(--red-deep)]">!</span>
                          <span className="font-medium text-neutral-900">{m}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ) : (
              <ul className="mt-3 grid gap-1.5 sm:grid-cols-2">
                {v.missing.map((m) => (
                  <li key={m} className="flex items-start gap-2 text-[13px]">
                    <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-[color:var(--red-soft)] text-[11px] font-bold text-[color:var(--red-deep)]">!</span>
                    <span className="font-medium text-neutral-900">{m}</span>
                  </li>
                ))}
              </ul>
            )
          ) : (
            <p className="mt-2 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
              {newFlow
                ? "原因、怎么线上化与结束日都已就绪；提交后必走 CTO 逐节点评估，通过即进入推进中（节点台账，全部在「分行」一组）。"
                : demand.locked
                  ? ledgerMode
                    ? "流程完整性、逐节点的原因、方案与结束日都已就绪；提交后移交 CTO 逐节点分析，通过即进入推进中。"
                    : "流程完整性、逐节点的原因与每个节点的线上化方案都已就绪；提交后移交 CTO 逐节点分析，结论交回并由 PMO 终审通过后才进入下一阶段。"
                  : ledgerMode
                    ? "流程完整性、逐节点的原因、方案与结束日都已就绪；不需要技术支持时，提交后直接进入推进中，按节点台账推进。"
                    : "流程完整性、逐节点的原因与每个节点的线上化方案都已就绪；不需要技术支持时提交后直接等 PMO 终审。"}
            </p>
          )}
          <div className="mt-3.5 flex flex-wrap items-center gap-2.5">
            {support.status !== "none" && (
              <span className="badge badge-indigo !h-[20px] text-[11px]" title={support.reason}>
                CTO 协助 · {support.status === "joined" ? `${support.joinedByName} 正在协助` : "等待响应"}
              </span>
            )}
            <button type="button" disabled={v.missing.length > 0} onClick={() => setSubmitOpen(true)} className="btn btn-primary ml-auto !h-10 disabled:opacity-50">
              <FileSignature className="h-4 w-4" aria-hidden="true" /> {newFlow ? "提交初步分析" : ledgerMode ? "提交分析定责" : "提交承接方案"}
            </button>
          </div>
        </section>
      )}

      {/* 存量项目：旧的线级方案 / 节点标注 / 技术点与历次评估收进只读历史 */}
      <LegacyHistory v={v} />

      {editOpen && process && (
        <EditProcessModal
          process={process}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            setEditOpen(false);
            void onSaved();
          }}
        />
      )}
      {submitOpen && <SubmitDialog v={v} demand={demand} projectId={project.id} ledgerMode={ledgerMode} newFlow={newFlow} onClose={() => setSubmitOpen(false)} onSaved={onSaved} />}
    </div>
    </AddMembersCtx.Provider>
  );
}

/** 「打开成员弹层」的入口：原因行的「交由」与方案行的「负责人」都只能选本项目里的 BH,
 *  项目里一个 BH 都没有时，下拉里只剩「我自己写 / PM 兼管」，看起来像坏了——给它一句说明和直达按钮。 */
const AddMembersCtx = createContext<(() => void) | null>(null);

function NoBhHint({ what }: { what: "交由" | "指定负责人" }) {
  const open = useContext(AddMembersCtx);
  return (
    <span className="shrink-0 text-[11.5px] text-[color:var(--ink-2)]" title="「交由」与「负责人」只能选本项目里的 BH（业务经办）">
      项目里还没有 BH，
      {open ? (
        <button type="button" onClick={open} className="font-medium text-[color:var(--tint)] hover:underline">
          去添加
        </button>
      ) : (
        "在页头「成员」里添加"
      )}
      后可{what}
    </span>
  );
}

/** 台账分析的步骤条：① 原因分析 → ② 实施方案；当前步高亮，一眼看出现在在哪一步 */
function LedgerAnalysisSteps({ step, reasonsLeft, complete, newFlow }: { step: "reason" | "plan"; reasonsLeft: number; complete: boolean; newFlow?: boolean }) {
  const items: { key: "reason" | "plan"; n: string; label: string; sub: string }[] = [
    { key: "reason", n: "①", label: "原因分析", sub: complete ? "已写齐" : `还差 ${reasonsLeft} 个节点的原因` },
    { key: "plan", n: "②", label: "实施方案", sub: complete ? "可录入" : "写完原因后解锁" },
  ];
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-[20px] px-4 py-3" style={{ background: "linear-gradient(180deg, rgba(255,255,255,0.62), rgba(255,255,255,0.44))", boxShadow: "inset 0 1px 0 rgba(255,255,255,0.9), inset 0 0 0 0.5px rgba(255,255,255,0.6), 0 10px 28px -22px rgba(23,42,80,0.3)" }} aria-label="分析进度">
      <span className="text-[13px] font-semibold text-neutral-900">{newFlow ? "PM 初步分析" : "PM 分析定责"}</span>
      {items.map((it, i) => (
        <span key={it.key} className="flex items-center gap-2">
          {i > 0 && <span className="h-[2px] w-6 rounded bg-[rgba(120,120,128,0.3)]" aria-hidden="true" />}
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-semibold",
              step === it.key ? "bg-[color:var(--tint-soft)] text-[color:var(--tint-deep)] shadow-[inset_0_0_0_1px_rgba(0,113,227,0.35)]" : "bg-white/60 text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.06)]",
            )}
          >
            {it.n} {it.label}
            <span className={cn("text-[11px] font-normal", step === it.key ? "text-[color:var(--tint-deep)]" : "text-[color:var(--ink-3)]")}>{it.sub}</span>
          </span>
        </span>
      ))}
      <span className="ml-auto text-[11.5px] text-[color:var(--ink-3)]">{newFlow ? "整条流程由分行实施；提交后移交 CTO 评估" : "先写齐原因，再录实施方案"}</span>
    </div>
  );
}

/** ① 流程是否完整：两态切换（改动即存）;有缺口时给「去补全」——打开流程定义编辑器，回来确认「结构完整」 */
function CompletenessCard({ v, projectId, onEdit, onSaved }: { v: IntakeView; projectId: string; onEdit: () => void; onSaved: () => Promise<void> }) {
  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        <span className="grid size-[22px] place-items-center rounded-full bg-[color:var(--tint-soft)] text-[13px] font-bold text-[color:var(--tint-deep)]">①</span>
        流程是否完整
        <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">人工核对</span>
      </h2>
      <CompletenessBlock v={v} projectId={projectId} onEdit={onEdit} onSaved={onSaved} />
    </section>
  );
}

/** 流程是否完整的表单体（存量模式的卡片①与台账模式的原因分析卡共用；台账下嵌在第一步卡里） */
function CompletenessBlock({ v, projectId, onEdit, onSaved }: { v: IntakeView; projectId: string; onEdit: () => void; onSaved: () => Promise<void> }) {
  const [note, setNote] = useState(v.completenessNote);
  const { busy, run } = useAction(onSaved);
  const set = (completeness: string) =>
    run("保存失败", () => putSolution(projectId, { completeness: completeness === v.completeness ? "" : completeness }));
  const saveNote = () => {
    if (note !== v.completenessNote) void run("保存失败", () => putSolution(projectId, { completenessNote: note }));
  };
  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-2.5">
        <div className="seg seg-mini w-fit" role="group" aria-label="流程是否完整">
          {(
            [
              ["complete", "结构完整"],
              ["gaps", "有缺口"],
            ] as const
          ).map(([val, label]) => (
            <button key={val} type="button" disabled={busy} className={cn(v.completeness === val && "on")} onClick={() => void set(val)}>
              {label}
            </button>
          ))}
        </div>
        {v.completeness === "gaps" && (
          <button type="button" onClick={onEdit} className="btn btn-glass !h-8 !px-3 text-[12.5px]">
            <PencilLine className="h-3.5 w-3.5" aria-hidden="true" /> 去补全
          </button>
        )}
      </div>
      {v.completeness === "gaps" && (
        <>
          <p className="mt-2 text-xs leading-relaxed text-[color:var(--ink-3)]">去补全直达流程定义编辑；改完回来确认「结构完整」才能提交。</p>
          <div className="mt-2.5">
            <Field label="缺口说明" hint="选填">
              <Textarea
                aria-label="缺口说明"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onBlur={saveNote}
                placeholder="如：行程预订被拒后没有写明退回到哪一步"
                className="min-h-[52px] !text-[13px]"
              />
            </Field>
          </div>
        </>
      )}
    </>
  );
}

/** 台账第一步 · ① 原因分析：全部问题节点（线下 → 移动端 → 不互通）逐个写「之前是什么原因造成的」,
 *  可按节点交由一位 BH;流程是否完整也归在这一步。没写齐时实施方案卡锁定、提交卡会分开数缺项。 */
function ReasonsStepCard({
  v,
  project,
  me,
  onSaved,
  onEdit,
  complete,
  reasonsLeft,
  step,
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  onSaved: () => Promise<void>;
  onEdit: () => void;
  complete: boolean;
  reasonsLeft: number;
  step: "reason" | "plan";
}) {
  const rows = problemNodes(v);
  const groups = (["offline", "mobile", "interop"] as const)
    .map((line) => ({ line: line as IntakeLineKey, rows: rows.filter((r) => r.cats[0] === line) }))
    .filter((g) => g.rows.length > 0);
  const handlers = project.members.filter((m) => m.role === "handler");
  const GROUP_LABEL: Record<IntakeLineKey, string> = { offline: "线下节点", mobile: "无法实现移动端节点", interop: "系统不互通节点" };
  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        <span className="grid size-[22px] place-items-center rounded-full bg-[color:var(--tint-soft)] text-[13px] font-bold text-[color:var(--tint-deep)]">①</span>
        原因分析
        <span className={cn("badge !h-[20px] text-[11px]", complete ? "badge-ok" : "badge-amber")}>
          {complete ? "原因已写齐" : `还差 ${reasonsLeft} 个节点`}
        </span>
        {step === "reason" && <span className="badge badge-blue ml-auto !h-[20px] text-[11px]">当前步骤</span>}
        {step === "plan" && <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">已完成</span>}
      </h2>
      <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
        每个问题节点都要写清楚「之前是什么原因造成的」——线下、无法实现移动端、系统不互通的节点都要写；可以交由一位 BH 代写。先确认流程是否完整。
      </p>

      <div className="mt-3 rounded-2xl bg-white/45 px-3.5 py-3 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
        <p className="text-[13px] font-semibold text-neutral-900">流程是否完整</p>
        <CompletenessBlock v={v} projectId={project.id} onEdit={onEdit} onSaved={onSaved} />
      </div>

      {groups.map((g) => (
        <div key={g.line} className="mt-3.5">
          <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
            <span className="badge !h-[20px] text-[11px]" style={{ background: lineMeta(g.line).soft, color: lineMeta(g.line).deep }}>
              {GROUP_LABEL[g.line]}
            </span>
            的原因
            <span className="text-[11px] font-normal text-[color:var(--red-deep)]">*</span>
            <span className="text-[11px] font-normal text-[color:var(--ink-3)]">逐个节点写，不合并</span>
          </p>
          <div className="mt-1.5 grid gap-1.5">
            {g.rows.map((r) => (
              <ReasonRow key={r.node.key} v={v} projectId={project.id} me={me} row={{ node: r.node, line: r.cats[0], alsoInterop: false }} handlers={handlers} project={project} onSaved={onSaved} ledger cats={r.cats} />
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}

/** ② 原因分析：线下组、移动端组逐节点各一条（单行紧凑：节点胶囊 + 输入 + 交由）,不互通的节点只提示不输入 */
function ReasonsCard({ v, project, me, onSaved }: { v: IntakeView; project: ProjectView; me: SessionUser; onSaved: () => Promise<void> }) {
  const rows = reasonRows(v);
  const interopNames = v.asIs.interop.map((n) => n.name);
  const offline = rows.filter((r) => r.line === "offline");
  const mobile = rows.filter((r) => r.line === "mobile");
  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        <span className="grid size-[22px] place-items-center rounded-full bg-[color:var(--tint-soft)] text-[13px] font-bold text-[color:var(--tint-deep)]">②</span>
        原因分析
        <span className="badge !h-[20px] text-[11px]" style={{ background: lineMeta("offline").soft, color: lineMeta("offline").deep }}>
          线下 {offline.length}
        </span>
        <span className="badge !h-[20px] text-[11px]" style={{ background: lineMeta("mobile").soft, color: lineMeta("mobile").deep }}>
          无法移动端 {mobile.length}
        </span>
        {v.asIs.interop.length > 0 && (
          <span className="badge !h-[20px] text-[11px]" style={{ background: lineMeta("interop").soft, color: lineMeta("interop").deep }}>
            不互通 {v.asIs.interop.length}
          </span>
        )}
      </h2>

      <ReasonGroup v={v} project={project} me={me} rows={offline} title="线下节点的原因" onSaved={onSaved} />
      <ReasonGroup v={v} project={project} me={me} rows={mobile} title="不支持移动端的原因" onSaved={onSaved} />

      <p className="mt-3 flex items-start gap-2 rounded-2xl bg-white/55 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
        <span className="shrink-0 text-[color:var(--tint)]">ⓘ</span>
        {interopNames.length > 0 ? (
          <span>
            检测到 <b className="text-neutral-900">{interopNames.length} 处系统不互通</b>（{interopNames.join("、")}）,
            PM 不写原因——提交后由 <b className="text-neutral-900">CTO 逐节点给出衔接结论</b>。
          </span>
        ) : (
          <span>本流程当前没有「系统不互通」节点，无需分析系统衔接。</span>
        )}
      </p>
    </section>
  );
}

function ReasonGroup({
  v,
  project,
  me,
  rows,
  title,
  onSaved,
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  rows: ReturnType<typeof reasonRows>;
  title: string;
  onSaved: () => Promise<void>;
}) {
  if (rows.length === 0) return null;
  // 项目里的 BH(业务经办）:「交由」按节点可选一位
  const handlers = project.members.filter((m) => m.role === "handler");
  return (
    <div className="mt-3.5">
      <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
        {title}
        <span className="text-[11px] font-normal text-[color:var(--red-deep)]">*</span>
        <span className="text-[11px] font-normal text-[color:var(--ink-3)]">逐个节点写成因，不合并</span>
      </p>
      <div className="mt-1.5 grid gap-1.5">
        {rows.map((r) => (
          <ReasonRow key={r.node.key} v={v} projectId={project.id} me={me} row={r} handlers={handlers} project={project} onSaved={onSaved} />
        ))}
      </div>
    </div>
  );
}

/** 一行原因：存量项目把旧线级原因预填进输入框（用户可改）,保存后落到逐节点的数据上。
 *  PM 交由时可以顺手定「几号前写完」；被交由的人看到自己的截止日，过截止日标红;
 *  对方写完的，PM 这里出现「等你确认」。
 *  台账模式（ledger):占位是用户原话的「之前是什么原因造成的」；结束日归第二步的实施方案,
 *  这里不再出现「几号前写完」（那也是 dueDate 列，免得原因没写齐时连原因一起被服务端拒收）。 */
function ReasonRow({
  v,
  projectId,
  me,
  row,
  handlers,
  project,
  onSaved,
  ledger,
  cats,
}: {
  v: IntakeView;
  projectId: string;
  me: SessionUser;
  /** 存量模式：线下 / 移动端行；台账模式：三类都可能（不互通也要写原因） */
  row: { node: NodeRef; line: IntakeLineKey; alsoInterop: boolean };
  handlers: ProjectView["members"];
  project?: ProjectView;
  onSaved: () => Promise<void>;
  /** 台账模式：占位与字段组合不同（不显示「几号前写完」） */
  ledger?: boolean;
  /** 台账模式：这个节点计入的类别（类别小标签） */
  cats?: IntakeLineKey[];
}) {
  const plan = nodePlanOf(v, row.node.key);
  const legacy = v.lines.find((l) => l.key === row.line)?.reason ?? "";
  const [reason, setReason] = useState(plan?.reason || legacy);
  const [due, setDue] = useState(plan?.dueDate ?? "");
  const { busy, run } = useAction(onSaved);
  // 台账模式：交给 BH 接管的节点只有接管人能写，PM 也只读（要改先收回）;没接管的照旧 PM 一方能写
  const takenOver = !!ledger && !!plan?.assigneeId;
  const canWriteReason = (!!plan?.assigneeId && plan.assigneeId === me.id) || (v.can.edit && !takenOver);
  const saveReason = () => {
    if (canWriteReason && reason !== (plan?.reason || legacy)) {
      void run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: row.line, reason }] }));
    }
  };
  const assign = (assigneeId: string) =>
    run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: row.line, assigneeId }] }), assigneeId ? (ledger ? "已交给 BH 接管" : "已交由分析") : ledger ? "已收回，改由 PM 接管" : undefined);
  /** 「几号前写完」：选填；收回给自己写时清掉（只在存量模式出现） */
  const saveDue = (value: string) => {
    if (value !== (plan?.dueDate ?? "")) {
      void run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: row.line, dueDate: value }] }), value ? "已记录写完的日子" : undefined);
    }
  };
  // 对方写完了：推进摘要里这件的按钮是「确认」，PM 点一下就算过
  const confirmUnit = project?.progress?.units.find((u) => u.nodeKey === row.node.key && u.line === row.line);
  const canConfirm = v.can.edit && !!plan?.assigneeId && confirmUnit?.action === "confirm";
  const confirm = () =>
    run("操作没成功", () => authFetch(`/api/projects/${projectId}/intake/nodes/confirm`, { method: "POST", body: JSON.stringify({ line: row.line, key: row.node.key }) }), "已确认");
  // 被交由的人：自己的截止日，过截止日用红字（台账模式不显示——结束日归第二步）
  const mineDue = !ledger && plan?.assigneeId === me.id && plan?.dueDate ? plan.dueDate : "";
  const mineOverdue = !!mineDue && isPastDay(mineDue);
  return (
    <div id={`intake-node-${row.node.key}`} className={cn("flex flex-wrap items-center gap-2 rounded-xl bg-white/45 px-2 py-1.5", !canWriteReason && "opacity-80")}>
      <NodeChip node={row.node} line={row.line} />
      {ledger && cats
        ? cats.map((c) => (
            <span key={c} className="badge shrink-0 !h-[19px] !px-2 text-[10.5px]" style={{ background: lineMeta(c).soft, color: lineMeta(c).deep }}>
              {c === "offline" ? "线下" : c === "mobile" ? "移动端" : "不互通"}
            </span>
          ))
        : row.alsoInterop && (
            <span className="badge !h-[19px] text-[10.5px]" style={{ background: lineMeta("interop").soft, color: lineMeta("interop").deep }}>
              不互通
            </span>
          )}
      <input
        value={reason}
        disabled={busy || !canWriteReason}
        onChange={(e) => setReason(e.target.value)}
        onBlur={saveReason}
        placeholder={canWriteReason ? (ledger ? "之前是什么原因造成的？" : `这个节点为什么是${row.line === "offline" ? "线下办理" : "不支持移动端"}？`) : ledger ? "由这个节点的接管人填写" : "由 PM 或被交由的经办填写"}
        aria-label={`「${row.node.name}」的原因`}
        className="field !h-8 min-w-[140px] flex-1 !px-2.5 !text-[12.5px] disabled:opacity-60"
      />
      {mineDue && (
        <span className={cn("shrink-0 text-[11px] tabular-nums", mineOverdue ? "font-semibold text-[color:var(--red-deep)]" : "text-[color:var(--indigo-deep)]")}>
          {mineOverdue ? `本来 ${mdDate(mineDue)} 要写完 · 已经晚了` : `${mdDate(mineDue)}前写完`}
        </span>
      )}
      {canConfirm && (
        <>
          <span className="badge badge-amber shrink-0 !h-[19px] text-[10.5px]">等你确认</span>
          <button type="button" disabled={busy} onClick={() => void confirm()} className="btn btn-primary shrink-0 !h-8 !px-3.5 text-[12.5px] disabled:opacity-50">
            确认
          </button>
        </>
      )}
      {v.can.edit && (
        <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[color:var(--ink-2)]">
          {ledger ? "接管" : "交由"}
          <select
            value={plan?.assigneeId ?? ""}
            disabled={busy}
            onChange={(e) => void assign(e.target.value)}
            aria-label={ledger ? `「${row.node.name}」交给谁接管` : `「${row.node.name}」的原因交由谁写`}
            className="field !h-8 w-auto min-w-[92px] !px-2 !text-[12px] disabled:opacity-60"
          >
            <option value="">{ledger ? "PM 自己接管" : "我自己写"}</option>
            {handlers.map((x) => (
              <option key={x.userId} value={x.userId}>
                {x.displayName}（BH）
              </option>
            ))}
          </select>
          {ledger && handlers.length === 0 && <NoBhHint what="交由" />}
        </label>
      )}
      {!ledger && v.can.edit && plan?.assigneeId && (
        <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[color:var(--ink-2)]">
          几号前写完
          <input
            type="date"
            value={due}
            disabled={busy}
            onChange={(e) => {
              setDue(e.target.value);
              saveDue(e.target.value);
            }}
            aria-label={`「${row.node.name}」几号前写完`}
            className="field !h-8 w-auto !px-2 !text-[12px] disabled:opacity-60"
          />
        </label>
      )}
      {plan?.assigneeName && !v.can.edit && <span className="shrink-0 text-[11px] text-[color:var(--ink-3)]">{ledger ? "由" : "交由"} {plan.assigneeName}{ledger ? " 接管" : ""}</span>}
      {ledger && v.can.edit && plan?.assigneeName && <span className="shrink-0 text-[11px] text-[color:var(--ink-3)]" title="交给 BH 接管的节点，原因与实施方案都由 TA 填，你只看；要改先在上面收回">由 {plan.assigneeName} 填写</span>}
    </div>
  );
}

/** ③ 线上化方案：全部问题节点按 node_key 去重后逐行写一句「怎么线上化」+ 选总行 / 分行（选分行琥珀高亮）;
 *  台账模式再加两样：结束日（每个节点必填，缺一个不能提交）与推进负责人——交给 BH 接管的节点负责人就是接管人
 *  (怎么线上化 / 总行或分行 / 结束日也都由 TA 填，其余人只读）;没接管的：总行节点可指定一位负责人 BH(不指定 = PM 兼管）,
 *  分行节点由 CTO 负责。
 *  下方补充说明选填，按条填写（一行一件事）。方案与实施方式是节点属性，同一节点跨线只算一行 */
function SolutionCard({
  v,
  projectId,
  onSaved,
  ledgerMode,
  newFlow,
  handlers,
  locked,
  reasonsLeft,
  firstMissingNode,
  me,
}: {
  v: IntakeView;
  projectId: string;
  onSaved: () => Promise<void>;
  ledgerMode?: boolean;
  /** 新流程（科技经办线）:整条按分行实施——不选总行 / 分行，不选负责人 */
  newFlow?: boolean;
  handlers: ProjectView["members"];
  me: SessionUser;
  /** 台账模式：原因没写齐时整卡锁定（服务端会拒收实施方案字段，这里不渲染可编辑控件） */
  locked?: boolean;
  reasonsLeft?: number;
  firstMissingNode?: ReturnType<typeof problemNodes>[number];
}) {
  const rows = problemNodes(v);
  const demand = ctoDemand(v);
  // 这张卡只在 v.can.edit 时渲染（见 IntakeSolution):能看到就能写，与服务端「管理者或推进线负责人」的校验对齐
  const canWrite = v.can.edit && !locked;
  const isLedger = !!ledgerMode;
  return (
    <section className={cn("glass-card p-5", locked && "opacity-70")}>
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        <span className="grid size-[22px] place-items-center rounded-full bg-[color:var(--tint-soft)] text-[13px] font-bold text-[color:var(--tint-deep)]">{isLedger ? "②" : "③"}</span>
        {isLedger ? "实施方案" : "线上化方案"}
        {isLedger ? (
          <>
            <span className={cn("badge !h-[20px] text-[11px]", locked ? "badge-plain" : "badge-blue")}>{locked ? "原因没写齐，先锁定" : "可录入"}</span>
            {newFlow && (
              <span className="badge !h-[20px] text-[11px]" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>整条流程由分行实施</span>
            )}
          </>
        ) : (
          <span className="badge badge-plain !h-[20px] text-[11px]">实施方式 ＋ 怎么线上化</span>
        )}
      </h2>

      {/* 锁定横幅：还有几个节点没写原因 + 「去写原因」跳到第一个缺的节点 */}
      {locked && (
        <div className="mt-3 flex flex-wrap items-center gap-2.5 rounded-2xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] leading-relaxed text-[color:var(--amber-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.3)]">
          <span>
            <b className="font-semibold">还有 {reasonsLeft ?? 0} 个节点没写原因</b>,写完才能录入实施方案。
          </span>
          {firstMissingNode && (
            <button
              type="button"
              onClick={() => focusAnchor(`intake-node-${firstMissingNode.node.key}`)}
              className="btn btn-primary ml-auto !h-8 !px-3.5 text-[12.5px]"
              title={`跳到「${firstMissingNode.node.name}」`}
            >
              去写原因
            </button>
          )}
        </div>
      )}

      <div className="mt-3.5">
        <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
          逐个节点写怎么线上化
          <span className="text-[11px] font-normal text-[color:var(--red-deep)]">*</span>
          <span className="text-[11px] font-normal text-[color:var(--ink-3)]">
            {newFlow
              ? "每个节点写一句它怎么线上化，并定好结束日；整条流程由分行实施，不用再选总行 / 分行"
              : isLedger
                ? "每个节点选一处落地（总行 / 分行）、写一句它怎么线上化，并定好结束日"
                : "每个节点选一处落地（总行 / 分行），并写一句它怎么线上化"}
          </span>
        </p>
        <div className={cn("mt-1.5 grid gap-1.5", locked && "pointer-events-none select-none")}>
          {rows.map((r) => (
            <PlanRow key={r.node.key} v={v} projectId={projectId} row={r} canWrite={canWrite} locked={locked} onSaved={onSaved} ledgerMode={ledgerMode} newFlow={newFlow} handlers={handlers} me={me} />
          ))}
        </div>
        <p className="mt-2 flex items-start gap-2 rounded-2xl bg-white/55 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
          <span className="shrink-0 text-[color:var(--amber)]">ⓘ</span>
          <span>
            {newFlow ? (
              <>
                整条流程由<b className="text-[color:var(--amber-deep)]">分行实施</b>,提交后<b className="text-[color:var(--amber-deep)]">必走 CTO 评估</b>,通过即进入节点台账（全部节点在「分行」一组）;
                核实时标的分行自定义节点只做标记，不进台账。
                <br />
                原因分析里<b className="text-[color:var(--amber-deep)]">交给 BH 接管</b>的节点，怎么线上化与结束日都由那位 BH 填，推进阶段也由 TA 负责，你只看不动；要改先在原因分析里收回。
              </>
            ) : (
              <>
                选「分行实施」的节点，流程将<b className="text-[color:var(--amber-deep)]">必须移交 CTO</b> 逐节点分析。
                {isLedger && (
                  <>
                    ，评估后由 CTO 排期开发。
                    <br />
                    原因分析里<b className="text-[color:var(--amber-deep)]">交给 BH 接管</b>的节点，怎么线上化、总行 / 分行、结束日都由那位 BH 填，推进阶段也由 TA 负责，你只看不动；要改先在原因分析里收回。
                    没接管的总行节点可以指定一位负责人 BH,不指定就由你兼管。
                  </>
                )}
                {demand.locked && demand.branch + demand.interop > 0 && (
                  <>
                    <br />
                    <span className="text-[color:var(--amber-deep)]">
                      {[
                        demand.branch > 0 && `${demand.branch} 个节点分行实施`,
                        demand.interop > 0 && `${demand.interop} 处系统不互通`,
                      ]
                        .filter(Boolean)
                        .join(" ＋ ")}
                      ——提交后将移交 CTO 逐节点分析。
                    </span>
                  </>
                )}
              </>
            )}
          </span>
        </p>
      </div>

      {(!isLedger || !locked) && (
        <div className="mt-3.5">
          <Field label="补充说明" hint="选填；有上面写不下的整体想法再写，一条一件事">
            <SummaryItemsEditor v={v} projectId={projectId} onSaved={onSaved} />
          </Field>
        </div>
      )}
    </section>
  );
}

/** 一行方案：节点胶囊 + 类别 + 「这个节点怎么线上化」一句话 + 总行 / 分行（分行琥珀高亮，交由 CTO 分析）。
 *  台账模式：行尾再加结束日（必填）与总行节点的负责人 BH(分行节点显示「CTO 负责」）。
 *  服务端说这个节点还缺方案或结束日时（v.missing),输入框下给一句红字提示。
 *  1280 视口下本栏内容宽只有 ~524px(580 栏 − 卡片 40 − 行内边距 16),所以这里比原因行更紧:
 *  类别标 !px-2、总行/分行按钮 !px-2 !text-[12px](只动本行，不改全局 .seg/.seg-mini),
 *  输入框在 xl 起把最小宽收到 120px(手机仍 160px、单独占一行）;常见 1–2 个类别都能单行放下 */
function PlanRow({
  v,
  projectId,
  row,
  canWrite: canEdit,
  locked,
  onSaved,
  ledgerMode,
  newFlow,
  handlers,
  me,
}: {
  v: IntakeView;
  projectId: string;
  row: ReturnType<typeof problemNodes>[number];
  /** 有管理权（PM 一方 / CTO / 管理员）且没被整卡锁定 */
  canWrite: boolean;
  /** 台账模式原因没写齐时的锁定态：控件只读、缺项提示不重复出现（横幅已经说了） */
  locked?: boolean;
  onSaved: () => Promise<void>;
  ledgerMode?: boolean;
  /** 新流程（科技经办线）:不选总行 / 分行（整条分行实施）,也不选负责人 */
  newFlow?: boolean;
  handlers: ProjectView["members"];
  me: SessionUser;
}) {
  const primary = row.cats[0];
  const planRow = nodePlanOf(v, row.node.key);
  const impl = planRow?.impl === "branch" ? "branch" : "hq";
  // 台账模式：交给 BH 接管的节点由接管人写（怎么线上化 / 总行或分行 / 结束日）,其余人（含 PM)只读；没接管的照旧管理者写
  const takenOver = !!ledgerMode && !!planRow?.assigneeId;
  const iTakeOver = !!planRow && planRow.assigneeId === me.id;
  const canWrite = takenOver ? iTakeOver : canEdit;
  const [plan, setPlan] = useState(planRow?.plan ?? "");
  const { busy, run } = useAction(onSaved);
  const missing = !locked && v.missing.includes(`「${row.node.name}」怎么线上化`);
  const dueMissingRow = !locked && ledgerMode && v.missing.includes(`「${row.node.name}」的结束日`);
  const setImpl = (next: "hq" | "branch") =>
    run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: primary, impl: next }] }), next === "branch" ? "已选分行实施：提交后必须移交 CTO" : undefined);
  const savePlan = () => {
    if (canWrite && plan !== (nodePlanOf(v, row.node.key)?.plan ?? "")) {
      void run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: primary, plan }] }));
    }
  };
  /** 台账模式：节点的结束日（推进阶段的分级与提醒按它算；提交分析时必填） */
  const [due, setDue] = useState(planRow?.dueDate ?? "");
  const saveDue = (value: string) => {
    setDue(value);
    if (value !== (nodePlanOf(v, row.node.key)?.dueDate ?? "")) {
      void run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: primary, dueDate: value }] }), value ? "已记录结束日" : undefined);
    }
  };
  /** 台账模式：没接管的总行节点的负责人 BH(空 = PM 兼管）;交给 BH 接管的节点负责人就是接管人，分行节点归 CTO */
  const setOwner = (ownerId: string) =>
    run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: primary, ownerId }] }), ownerId ? "已指定负责人" : "已收回，由 PM 兼管");
  return (
    <div
      className={cn(
        // gap-1.5(不是原因行的 gap-2):1280 视口下本栏只有 ~580px,加上 360px 右栏后一行放不下就要换行
        "flex flex-wrap items-center gap-1.5 rounded-xl px-2 py-1.5",
        impl === "branch" || newFlow
          ? "bg-[color:var(--amber-soft)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.3)]"
          : "bg-white/45",
      )}
    >
      <NodeChip node={row.node} line={primary} />
      {row.cats.map((c) => (
        <span key={c} className="badge shrink-0 !h-[19px] !px-2 text-[10.5px]" style={{ background: lineMeta(c).soft, color: lineMeta(c).deep }}>
          {c === "offline" ? "线下" : c === "mobile" ? "移动端" : "不互通"}
        </span>
      ))}
      <div className="min-w-[160px] flex-1 xl:min-w-[120px]">
        <input
          value={plan}
          readOnly={!canWrite}
          disabled={busy}
          onChange={(e) => setPlan(e.target.value)}
          onBlur={savePlan}
          placeholder={canWrite ? "这个节点怎么线上化？" : "由 PM 或推进线负责人填写"}
          aria-label={`「${row.node.name}」怎么线上化`}
          className="field !h-8 w-full !px-2.5 !text-[12.5px]"
        />
        {(missing || dueMissingRow) && (
          <p className="mt-1 truncate px-1 text-[11px] leading-relaxed text-[color:var(--red-deep)]">{dueMissingRow ? "还没定结束日" : "还没写"}</p>
        )}
      </div>
      {/* 新流程不再选总行 / 分行（整条由分行实施，卡头已写明）:输入框拿回全部宽度，1280 一行放得下 */}
      {!newFlow && (
        <div className="seg seg-mini ml-auto shrink-0" role="group" aria-label={`「${row.node.name}」的实施方式`}>
          <button type="button" disabled={busy || locked} className={cn("!px-2 !text-[12px]", impl === "hq" && "on")} onClick={() => void setImpl("hq")}>
            总行实施
          </button>
          <button type="button" disabled={busy || locked} className={cn("!px-2 !text-[12px]", impl === "branch" && "on")} onClick={() => void setImpl("branch")}>
            分行实施
          </button>
        </div>
      )}
      {ledgerMode && (
        <>
          <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[color:var(--ink-2)]">
            <span className="text-[color:var(--red-deep)]">*</span>结束日
            <input
              type="date"
              value={due}
              readOnly={!canWrite}
              disabled={busy || locked}
              onChange={(e) => saveDue(e.target.value)}
              aria-label={`「${row.node.name}」的结束日`}
              className="field !h-8 w-auto !px-2 !text-[12px] disabled:opacity-60"
            />
          </label>
          {takenOver ? (
            <span className="shrink-0 text-[11.5px] text-[color:var(--ink-2)]" title="交给 BH 接管的节点，推进由 TA 负责">
              由 {planRow?.assigneeName || "接管人"} 推进
            </span>
          ) : newFlow ? (
            // 新流程：全是分行节点，开发与测试由科技经办排期
            <span className="shrink-0 text-[11.5px] text-[color:var(--amber-deep)]" title="分行节点由科技经办排期开发；移交测试后由负责人推进">
              科技经办排期
            </span>
          ) : impl === "hq" ? (
            <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[color:var(--ink-2)]">
              负责人
              <select
                value={planRow?.ownerId ?? ""}
                disabled={busy || !canWrite}
                onChange={(e) => void setOwner(e.target.value)}
                aria-label={`「${row.node.name}」的负责人`}
                className="field !h-8 w-auto min-w-[96px] !px-2 !text-[12px] disabled:opacity-60"
              >
                <option value="">PM 兼管</option>
                {handlers.map((h) => (
                  <option key={h.userId} value={h.userId}>
                    {h.displayName}（BH）
                  </option>
                ))}
              </select>
              {ledgerMode && handlers.length === 0 && <NoBhHint what="指定负责人" />}
            </label>
          ) : (
            <span className="shrink-0 text-[11.5px] text-[color:var(--amber-deep)]" title="没交给 BH 接管的分行节点，开发与测试由 CTO 更新">
              CTO 负责
            </span>
          )}
        </>
      )}
    </div>
  );
}

/** 技术支持：有不互通或分行实施时锁定移交；否则两个单选，选「需要」时给 CTO 留话。
 *  存量模式是四问之一（序号④);台账模式的两步之外，不编号。
 *  新流程（科技经办线）固定移交：整条分行实施，提交后必走 CTO 评估。 */
function SupportCard({ v, demand, ledgerMode, newFlow }: { v: IntakeView; demand: ReturnType<typeof ctoDemand>; ledgerMode?: boolean; newFlow?: boolean }) {
  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        {!ledgerMode && <span className="grid size-[22px] place-items-center rounded-full bg-[color:var(--tint-soft)] text-[13px] font-bold text-[color:var(--tint-deep)]">④</span>}
        技术支持
      </h2>
      {newFlow ? (
        <div className="mt-3 rounded-[20px] bg-[linear-gradient(180deg,rgba(255,246,230,0.6),rgba(255,255,255,0.45))] p-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.25)]">
          <b className="text-[14px] font-semibold text-[color:var(--amber-deep)]">提交后必走 CTO 评估</b>
          <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-2)]">
            核实时整条流程定了分行实施，固定移交 CTO 逐节点分析，不可取消；评估通过即进入推进中（节点台账，全部在「分行」一组）,没有 PMO 终审。给 CTO 的话在提交时填写（选填）。
          </p>
        </div>
      ) : demand.locked ? (
        <div className="mt-3 rounded-[20px] bg-[linear-gradient(180deg,rgba(255,246,230,0.6),rgba(255,255,255,0.45))] p-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.25)]">
          <b className="text-[14px] font-semibold text-[color:var(--amber-deep)]">
            必须移交 CTO 分析（系统不互通 ×{demand.interop} · 分行实施 ×{demand.branch}）
          </b>
          <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-2)]">
            存在系统不互通、或有节点选了「分行实施」时固定移交，不可取消；分析结论交回后由 PM 跟进实施上线。给 CTO 的话在提交时填写（选填）。
          </p>
        </div>
      ) : (
        <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
          没有「系统不互通」的节点，也没有选分行实施——要不要请 CTO 评估由你定（提交前可选，默认不需要）;需要时给 CTO 留话（选填）。
        </p>
      )}
    </section>
  );
}

/** 没有管理权的人（被交由的经办、PMO 成员等）看到只读的现状；自己被交由的节点在原因区可写。
 *  台账模式下交给 TA 接管的节点，实施方案（怎么线上化 / 总行或分行 / 结束日）也在这里由 TA 填 */
function IntakeReadonly({
  v,
  project,
  me,
  demand,
  projectId,
  onSaved,
  ledgerMode,
  newFlow,
  locked,
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  demand: ReturnType<typeof ctoDemand>;
  projectId: string;
  onSaved: () => Promise<void>;
  ledgerMode?: boolean;
  /** 新流程（科技经办线）:实施方案不选总行 / 分行与负责人 */
  newFlow?: boolean;
  /** 台账模式：原因没写齐时实施方案整卡锁定（与服务端拒收实施方案字段对齐） */
  locked?: boolean;
}) {
  const rows = reasonRows(v);
  // 交给你写原因的节点：存量按线下 / 移动端行；台账模式下不互通的节点也会被交由，按全部问题节点找
  const mine: { node: NodeRef; cats: IntakeLineKey[] }[] = ledgerMode
    ? problemNodes(v)
        .filter((x) => (nodePlanOf(v, x.node.key)?.assigneeId ?? "") === me.id)
        .map((x) => ({ node: x.node, cats: x.cats }))
    : rows.filter((r) => nodePlanOf(v, r.node.key)?.assigneeId === me.id).map((r) => ({ node: r.node, cats: [r.line] as IntakeLineKey[] }));
  return (
    <div className="grid gap-4">
      <section className="glass-card p-5">
        <h2 className="text-[15px] font-semibold text-neutral-900">承接方案（只读）</h2>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
          <dt className="text-[color:var(--ink-2)]">流程是否完整</dt>
          <dd className="whitespace-pre-wrap text-neutral-900">{completenessText(v.completeness, v.completenessNote)}</dd>
          {v.summaryItems.some((s) => s.trim()) && (
            <>
              <dt className="text-[color:var(--ink-2)]">补充说明</dt>
              <dd className="text-neutral-900">
                <SummaryItems items={v.summaryItems} />
              </dd>
            </>
          )}
        </dl>
        {demand.locked && (
          <p className="mt-3 rounded-2xl bg-[color:var(--amber-soft)] px-3.5 py-2.5 text-[12.5px] text-[color:var(--amber-deep)]">
            必须移交 CTO 分析（系统不互通 ×{demand.interop} · 分行实施 ×{demand.branch}）；结论交回后由 PM 跟进实施上线。
          </p>
        )}
      </section>
      {mine.length > 0 ? (
        <section className="glass-card p-5">
          <h2 className="text-[15px] font-semibold text-neutral-900">{ledgerMode ? "交给你接管的节点" : "交给你分析的原因"}</h2>
          <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-2)]">
            {newFlow
              ? "这些节点交给你接管：原因、怎么线上化与结束日都由你填（整条流程由分行实施，不用选）;推进阶段也由你负责；提交由 PM 负责。"
              : ledgerMode
                ? "这些节点交给你接管：原因、怎么线上化、总行 / 分行实施、结束日都由你填，推进阶段也由你负责；提交由 PM 负责。"
                : "这些节点的原因交给你写；方案、完整性与提交由 PM 负责。"}
          </p>
          <div className="mt-2.5 grid gap-1.5">
            {mine.map((r) => (
              <ReasonRow key={r.node.key} v={v} projectId={projectId} me={me} row={{ node: r.node, line: r.cats[0], alsoInterop: false }} handlers={[]} project={project} onSaved={onSaved} ledger={ledgerMode} cats={r.cats} />
            ))}
          </div>
          {ledgerMode && (
            <>
              <h2 className="mt-4 text-[15px] font-semibold text-neutral-900">
                实施方案
                <span className={cn("ml-2 badge !h-[20px] text-[11px]", locked ? "badge-plain" : "badge-blue")}>{locked ? "原因没写齐，先锁定" : "可录入"}</span>
              </h2>
              {locked && <p className="mt-1 text-xs leading-relaxed text-[color:var(--amber-deep)]">全部节点（含别人接管的）的原因都写完后，才能录入实施方案。</p>}
              <div className={cn("mt-2.5 grid gap-1.5", locked && "pointer-events-none select-none opacity-70")}>
                {mine.map((r) => (
                  <PlanRow key={r.node.key} v={v} projectId={projectId} row={{ node: r.node, cats: r.cats }} canWrite={false} locked={locked} onSaved={onSaved} ledgerMode newFlow={newFlow} handlers={[]} me={me} />
                ))}
              </div>
            </>
          )}
        </section>
      ) : (
        <section className="glass-card p-5">
          <h2 className="text-[15px] font-semibold text-neutral-900">逐节点的原因</h2>
          <ReasonsReadonly v={v} />
        </section>
      )}
    </div>
  );
}

/** 逐节点原因的只读清单（评估、终审与回看都用它）:
 *  线下组、移动端组逐节点给原因与「怎么线上化」；只出现在不互通组里的节点,
 *  存量模式 PM 不写原因（只展示方案）,台账模式下也要写原因——写了就照实显示（按数据有无决定，存量界面一个字不变）。
 *  节点集合与顺序同编辑卡片的 problemNodes */
export function ReasonsReadonly({ v, defaultOpen = true }: { v: IntakeView; defaultOpen?: boolean }) {
  const rows = reasonRows(v);
  const interopOnly = v.asIs.interop.filter((n) => !rows.some((r) => r.node.key === n.key));
  // 台账模式下不互通节点也写原因：只要有一个写了，标题与尾注就按「有原因」的说法来（存量全是空，说法不变）
  const interopHasReason = interopOnly.some((n) => (nodePlanOf(v, n.key)?.reason ?? "").trim());
  return (
    <div className="mt-3 grid gap-3">
      {(["offline", "mobile"] as const).map((line) => {
        const group = rows.filter((r) => r.line === line);
        if (group.length === 0) return null;
        return (
          <details key={line} open={defaultOpen || undefined} className="rounded-2xl bg-white/55 p-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-[13px] [&::-webkit-details-marker]:hidden">
              <b className="font-semibold text-neutral-900">{line === "offline" ? "线下节点的原因" : "不支持移动端的原因"}</b>
              <span className="badge badge-plain !h-[19px] font-data text-[10.5px]">{group.length} 个 · 逐节点</span>
            </summary>
            <dl className="mt-2.5 grid gap-2">
              {group.map((r) => {
                const plan = nodePlanOf(v, r.node.key);
                return (
                  <div key={r.node.key} className="rounded-xl bg-white/45 px-2.5 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <NodeChip node={r.node} line={r.line} />
                      {r.alsoInterop && (
                        <span className="badge !h-[19px] text-[10.5px]" style={{ background: lineMeta("interop").soft, color: lineMeta("interop").deep }}>
                          不互通
                        </span>
                      )}
                      {plan?.ownerName && <span className="text-[11px] text-[color:var(--ink-3)]">负责人 {plan.ownerName}</span>}
                      {plan?.assigneeName && <span className="text-[11px] text-[color:var(--ink-3)]">交由 {plan.assigneeName}</span>}
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-neutral-900">{plan?.reason || "—"}</p>
                    <p className="mt-1 flex flex-wrap gap-x-2 text-[12.5px] leading-relaxed">
                      <span className="shrink-0 font-medium text-[color:var(--tint-deep)]">怎么线上化</span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-neutral-900">{(plan?.plan ?? "").trim() || "—"}</span>
                    </p>
                    {plan?.dueDate && <p className="mt-1 text-[11.5px] text-[color:var(--ink-2)]">结束日 <span className="font-data font-medium tabular-nums">{plan.dueDate}</span></p>}
                  </div>
                );
              })}
            </dl>
          </details>
        );
      })}
      {interopOnly.length > 0 && (
        <details open={defaultOpen || undefined} className="rounded-2xl bg-white/55 p-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-[13px] [&::-webkit-details-marker]:hidden">
            <b className="font-semibold text-neutral-900">{interopHasReason ? "不互通节点的原因与线上化方案" : "不互通节点的线上化方案"}</b>
            <span className="badge badge-plain !h-[19px] font-data text-[10.5px]">{interopOnly.length} 个 · 逐节点</span>
          </summary>
          <dl className="mt-2.5 grid gap-2">
            {interopOnly.map((n) => {
              const plan = nodePlanOf(v, n.key);
              return (
                <div key={n.key} className="rounded-xl bg-white/45 px-2.5 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <NodeChip node={n} line="interop" />
                    {plan?.ownerName && <span className="text-[11px] text-[color:var(--ink-3)]">负责人 {plan.ownerName}</span>}
                    {plan?.assigneeName && <span className="text-[11px] text-[color:var(--ink-3)]">交由 {plan.assigneeName}</span>}
                  </div>
                  {(plan?.reason ?? "").trim() && <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-neutral-900">{plan?.reason}</p>}
                  <p className="mt-1 flex flex-wrap gap-x-2 text-[12.5px] leading-relaxed">
                    <span className="shrink-0 font-medium text-[color:var(--tint-deep)]">怎么线上化</span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-neutral-900">{(plan?.plan ?? "").trim() || "—"}</span>
                  </p>
                  {plan?.dueDate && <p className="mt-1 text-[11.5px] text-[color:var(--ink-2)]">结束日 <span className="font-data font-medium tabular-nums">{plan.dueDate}</span></p>}
                </div>
              );
            })}
          </dl>
        </details>
      )}
      {interopOnly.length > 0 && !interopHasReason && (
        <p className="text-xs leading-relaxed text-[color:var(--ink-3)]">
          系统不互通（{interopOnly.map((n) => n.name).join("、")}）：PM 不写原因，由 CTO 逐节点给出衔接结论。
        </p>
      )}
    </div>
  );
}

/** 存量项目的历史承接记录：旧线级方案、节点三态标注、技术点与历次评估（只读，默认折叠） */
function LegacyHistory({ v }: { v: IntakeView }) {
  const hasPlans = v.lines.some((l) => l.reason.trim() || l.solution.trim() || l.nodes.some((n) => n.status !== "pending" || n.note.trim()));
  const hasPoints = v.points.length > 0;
  if (!hasPlans && !hasPoints) return null;
  return (
    <details className="glass-card p-5">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900 [&::-webkit-details-marker]:hidden">
        历史承接记录
        <span className="badge badge-plain !h-[20px] text-[11px]">精简前的线级方案与标注 · 只读</span>
      </summary>
      <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--ink-3)]">
        升级前写下的推进线原因与解决方案、节点处理状态和技术点保留在这里；旧线级原因已预填进上方每个节点的原因框，可继续修改。
      </p>
      {hasPlans && (
        <dl className="mt-3 grid gap-2.5 text-[12.5px]">
          {v.lines.map((l) => (
            <div key={l.key} className="rounded-2xl bg-white/55 px-3.5 py-2.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-bold" style={{ color: lineMeta(l.key).deep }}>
                  {lineMeta(l.key).mark}
                </span>
                <b className="font-semibold text-neutral-900">{lineMeta(l.key).title}</b>
                <div className="ml-auto flex flex-wrap gap-1.5">
                  {l.nodes.filter((n) => n.status !== "pending").map((n) => (
                    <NodeChip key={n.key} node={n} line={l.key} status={n.status} note={n.note} />
                  ))}
                </div>
              </div>
              {(l.reason.trim() || l.solution.trim()) && (
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px] leading-relaxed text-[color:var(--ink-2)]">
                  <dt className="font-semibold text-[color:var(--red-deep)]">原因</dt>
                  <dd className="whitespace-pre-wrap break-words text-neutral-900">{l.reason || "—"}</dd>
                  <dt className="font-semibold text-[color:var(--tint-deep)]">方案</dt>
                  <dd className="whitespace-pre-wrap break-words text-neutral-900">{l.solution || "—"}</dd>
                </dl>
              )}
            </div>
          ))}
        </dl>
      )}
      {hasPoints && (
        <div className="mt-3">
          <p className="text-[13px] font-semibold text-neutral-900">送 CTO 评估的技术点（机制已退场，历史保留）</p>
          <PointList points={v.points} renderExtra={(p) => <AssessmentLines assessments={p.assessments} label={`第 ${v.round} 轮 CTO 结论`} />} />
        </div>
      )}
    </details>
  );
}

/** 提交承接方案：走关卡引擎的评审接口；台账模式跳过 CTO 时服务端不起评审，直接进入推进中（没有 PMO 终审）。
 *  新流程（科技经办线）固定移交 CTO:整条分行实施，提交后必走评估，通过即进入推进中。 */
function SubmitDialog({
  v,
  demand,
  projectId,
  ledgerMode,
  newFlow,
  onClose,
  onSaved,
}: {
  v: IntakeView;
  demand: ReturnType<typeof ctoDemand>;
  projectId: string;
  ledgerMode?: boolean;
  newFlow?: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [wantCto, setWantCto] = useState(demand.locked);
  const { busy, run } = useAction(onSaved);
  const go = async () => {
    let skipped = false;
    const ok = await run("提交失败", async () => {
      const res = await authFetch<{ skipped?: boolean }>(`/api/projects/${projectId}/reviews`, {
        method: "POST",
        body: JSON.stringify({ summary: note.trim(), wantCto }),
      });
      skipped = !!res.skipped;
    });
    if (!ok) return;
    toast.success(
      skipped
        ? newFlow
          ? "已提交初步分析，进入推进中"
          : ledgerMode
            ? "已提交分析定责，进入推进中"
            : "已提交承接方案，等待 PMO 终审"
        : newFlow
          ? "已提交初步分析，移交科技经办评估"
          : ledgerMode
            ? "已提交分析定责，移交 CTO 评估"
            : "已提交承接方案，移交 CTO 分析",
      {
        description: skipped
          ? newFlow
            ? "项目已进入推进中，在「节点台账」按节点推进"
            : ledgerMode
              ? "没有需要 CTO 逐节点分析的地方，项目已进入推进中，在「节点台账」按节点推进"
              : "没有需要 CTO 逐节点分析的地方，PMO 终审通过后进入下一阶段"
          : newFlow
            ? "科技经办评估通过后即进入节点台账"
            : ledgerMode
              ? "CTO 逐节点评估通过后即进入推进中，在「节点台账」按节点推进"
              : "结论交回后由 PM 跟进实施上线；终审通过才进入下一阶段",
      },
    );
    onClose();
  };
  const locked = demand.locked || !!newFlow;
  return (
    <Dialog onClose={onClose} labelledBy="submit-title">
      <DialogHeader
        id="submit-title"
        tone={locked ? "indigo" : "default"}
        title={newFlow ? "提交初步分析" : ledgerMode ? "提交分析定责" : "提交承接方案"}
        subtitle={
          newFlow
            ? "整条流程按分行实施；提交后必走科技经办逐节点评估，通过即进入推进中。"
            : locked
              ? ledgerMode
                ? "存在系统不互通或分行实施的节点，提交后必须移交 CTO 逐节点分析；评估通过即进入推进中。"
                : "存在系统不互通或分行实施的节点，提交后必须移交 CTO 逐节点分析；结论交回并由 PMO 终审通过后才进入下一阶段。"
              : wantCto
                ? ledgerMode
                  ? "提交后 CTO 会评估整个方案；评估通过即进入推进中。"
                  : "提交后 CTO 会评估整个方案（没有逐节点对象时不逐项）;终审仍由 PMO 把关。"
                : ledgerMode
                  ? "提交后直接进入推进中，不经过 CTO 评估；每个问题节点在「节点台账」里推进。"
                  : "提交后直接等 PMO 终审，不经过 CTO 评估；终审通过后进入下一阶段。"
        }
        onClose={onClose}
      />
      {!locked && (
        <div className="mt-4">
          <Field label="要不要 CTO 评估">
            <div className="seg seg-mini w-fit" role="group" aria-label="要不要 CTO 评估">
              <button type="button" className={cn(!wantCto && "on")} onClick={() => setWantCto(false)}>
                不需要
              </button>
              <button type="button" className={cn(wantCto && "on")} onClick={() => setWantCto(true)}>
                需要
              </button>
            </div>
          </Field>
        </div>
      )}
      <div className="mt-4">
        <Field label={newFlow ? "给科技经办的话" : "给 CTO 的话"} hint="选填">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="如：商旅平台没有实时接口，请评估对接方式与回写时效" className="min-h-[76px] !text-[13px]" />
        </Field>
      </div>
      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          取消
        </button>
        <button type="button" disabled={busy || v.missing.length > 0} onClick={() => void go()} className="btn btn-primary disabled:opacity-50">
          {newFlow ? "提交给科技经办" : "提交"}
        </button>
      </DialogActions>
    </Dialog>
  );
}

/** 各评审人对一个技术点的结论（只读）:存量项目的历史承接记录里看 */
export function AssessmentLines({ assessments, label }: { assessments: IntakeAssessment[]; label?: string }) {
  if (assessments.length === 0) return null;
  return (
    <ul className="mt-2 grid gap-1">
      {label && <li className="text-[11px] font-medium text-[color:var(--ink-3)]">{label}</li>}
      {assessments.map((a) => (
        <li key={a.userId} className="flex flex-wrap items-start gap-x-1.5 gap-y-0.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
          <span className="shrink-0 font-medium text-neutral-900">{a.userName}</span>
          <span className={verdictClass(a.verdict)}>{VERDICT_LABEL[a.verdict]}</span>
          {a.note && <span className="w-full whitespace-pre-wrap sm:flex-1">{a.note}</span>}
        </li>
      ))}
    </ul>
  );
}

/** 技术点清单（只读）:技术点机制已退场，只在存量项目的历史承接记录与终审回看里出现 */
export function PointList({ points, renderExtra, emptyHint }: { points: IntakePoint[]; renderExtra?: (p: IntakePoint) => React.ReactNode; emptyHint?: string }) {
  if (points.length === 0) {
    return <p className="mt-3 text-[13px] text-[color:var(--ink-3)]">{emptyHint ?? "没有技术点记录。"}</p>;
  }
  return (
    <ul className="mt-3 grid gap-2">
      {points.map((p) => (
        <li key={p.id} className="rounded-2xl bg-white/55 px-3.5 py-2.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
          <div className="flex flex-wrap items-center gap-2">
            <b className="text-[13.5px] font-semibold text-neutral-900">{p.title}</b>
            <span className="ml-auto text-[11px] text-[color:var(--ink-3)]">{p.createdByName} 提出</span>
          </div>
          {p.note && <p className="mt-1 text-[12.5px] leading-relaxed text-[color:var(--ink-2)]">{p.note}</p>}
          {renderExtra?.(p)}
        </li>
      ))}
    </ul>
  );
}

/* ============================================================
   方案 A 任务卡 · 初步分析（新流程 · 科技经办线，a-analyze)
   两步小进度 ① 原因分析 → ② 实施方案；每个节点一行（名称、类别、怎么线上化、结束日、接管人）;
   「流程是否完整」、补充说明、申请科技经办协助收进折叠的「补充信息」;
   底部固定操作栏：还差 N 个节点的实施方案（nodesLeft / reasonNodesLeft,取不到退回本地推算）+ 提交给科技经办。
   ============================================================ */

export function AnalyzeTaskCard({
  v,
  project,
  me,
  process,
  onSaved,
  focusNode,
  onFocused,
  onAddMembers,
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  /** 当前工作副本的流程定义；「去补全」打开编辑器用 */
  process: FlowProcess | null;
  onSaved: () => Promise<void>;
  /** 从工作台 / 概览的「去写」带来的节点：打开后滚到并聚焦它的原因输入框 */
  focusNode?: { node: string; line: string } | null;
  onFocused?: () => void;
  /** 打开「成员」弹层：项目里还没有业务经办时，「接管」旁边给一个添加的直达入口 */
  onAddMembers?: () => void;
}) {
  const [editOpen, setEditOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [supportAsk, setSupportAsk] = useState<"request" | "withdraw" | null>(null);
  const canEdit = v.can.edit;
  const rows = problemNodes(v);
  const handlers = project.members.filter((m) => m.role === "handler");

  // 两步：服务端给了 analysisStep / reasonsComplete 就听服务端的；取不到按原因数据兜底推断
  const reasonsComplete = v.reasonsComplete ?? ledgerReasonMissing(v).length === 0;
  const step: "reason" | "plan" = v.analysisStep ?? (reasonsComplete ? "plan" : "reason");
  const reasonsLeft = v.reasonsLeft ?? ledgerReasonMissing(v).length;
  const firstMissing = firstReasonMissingNode(v);

  // 底部操作栏的数字：按节点数；后端 nodesLeft(2026-12 底）取不到时退回本地按「怎么线上化 / 结束日」推算
  const planLeftFallback = rows.filter((x) => {
    const p = nodePlanOf(v, x.node.key);
    return !(p?.plan ?? "").trim() || !(p?.dueDate ?? "").trim();
  }).length;
  const nodesLeft = v.nodesLeft ?? planLeftFallback;
  const ready = v.missing.length === 0;

  // 「去写」直达：等面板渲染完，滚到那个节点并聚焦原因输入框
  useEffect(() => {
    if (!focusNode) return;
    const t = window.setTimeout(() => {
      focusAnchor(`intake-node-${focusNode.node}`);
      onFocused?.();
    }, 350);
    return () => window.clearTimeout(t);
    // 只跟着 focusNode 走：onFocused 是清理回调，不参与触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNode]);

  return (
    <AddMembersCtx.Provider value={onAddMembers ?? null}>
      <TaskCard
        icon={<PencilLine />}
        title="初步分析：写实施方案"
        lede={
          <>
            每个节点写<b>原因</b>、<b>方案</b>和<b>结束日</b>，写完提交给科技经办。
          </>
        }
        stepchip={
          <StepChip
            items={[
              { label: reasonsComplete ? "① 原因分析 · 已写齐" : `① 原因分析 · 还差 ${reasonsLeft} 个节点`, state: reasonsComplete ? "ok" : "cur" },
              { label: reasonsComplete ? "② 实施方案 · 进行中" : "② 实施方案", state: reasonsComplete ? "cur" : "lock" },
            ]}
            tail="分行实施 · 提交后交科技经办评估"
          />
        }
        bar={
          <SubmitBar
            tone={ready ? "ok" : "amber"}
            text={ready ? "原因与实施方案都已齐备" : reasonsComplete ? (nodesLeft > 0 ? `还差 ${nodesLeft} 个节点的实施方案` : "还差几项提交前的收尾") : `还差 ${reasonsLeft} 个节点的原因`}
            actions={
              <>
                {!reasonsComplete && firstMissing && (
                  <button
                    type="button"
                    onClick={() => focusAnchor(`intake-node-${firstMissing.node.key}`)}
                    className="btn btn-glass !h-10 !px-4 text-[13px]"
                    title={`跳到「${firstMissing.node.name}」`}
                  >
                    去写原因
                  </button>
                )}
                {canEdit && (
                  <button type="button" disabled={!ready} onClick={() => setSubmitOpen(true)} className="btn btn-primary !h-11 !px-5 disabled:opacity-50">
                    <FileSignature className="h-4 w-4" aria-hidden="true" /> 提交给科技经办
                  </button>
                )}
              </>
            }
          />
        }
      >
        {/* ① 原因分析 */}
        <VSec
          no={1}
          state={reasonsComplete ? "ok" : "cur"}
          title="原因分析"
          right={
            <span className={cn("badge", reasonsComplete ? "badge-ok" : "badge-amber")}>
              {reasonsComplete ? "已写齐" : `还差 ${reasonsLeft} 个节点`}
            </span>
          }
        >
          <div className="mt-1.5 grid gap-1.5">
            {rows.map((r) => (
              <ReasonRow
                key={r.node.key}
                v={v}
                projectId={project.id}
                me={me}
                row={{ node: r.node, line: r.cats[0], alsoInterop: false }}
                handlers={handlers}
                project={project}
                onSaved={onSaved}
                ledger
                cats={r.cats}
              />
            ))}
            {rows.length === 0 && <p className="text-[13px] text-[color:var(--ink-3)]">这个流程没有诊断出要写原因的问题节点。</p>}
          </div>
        </VSec>

        {/* ② 实施方案：原因写齐才解锁 */}
        <VSec
          no={2}
          state={reasonsComplete ? "cur" : "lock"}
          title="实施方案"
          lockNote={!reasonsComplete ? "先写齐原因" : undefined}
          last
        >
          {!reasonsComplete && (
            <p className="mt-1 text-[13px] leading-relaxed text-[color:var(--amber-deep)]">
              还差 {reasonsLeft} 个节点的原因，写完才能录实施方案。
            </p>
          )}
          <div className={cn("mt-1.5 grid gap-1.5", !reasonsComplete && "nf-locked nf-lockables")}>
            {rows.map((r) => (
              <PlanRow
                key={r.node.key}
                v={v}
                projectId={project.id}
                row={r}
                canWrite={canEdit && reasonsComplete}
                locked={!reasonsComplete}
                onSaved={onSaved}
                ledgerMode
                newFlow
                handlers={handlers}
                me={me}
              />
            ))}
          </div>
        </VSec>

        {/* 补充信息（次级位置，默认收起）:流程是否完整 / 补充说明 / 申请科技经办协助 */}
        <details className="nf-inset mb-5 mt-4 rounded-2xl bg-white/40 shadow-[inset_0_0_0_1px_var(--sep)]">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2 text-[13px] font-medium text-[color:var(--ink-2)] [&::-webkit-details-marker]:hidden">
            补充信息
            <span className="text-[12px] font-normal text-[color:var(--ink-3)]">流程是否完整 · 补充说明 · 申请科技经办协助</span>
            <PencilLine className="ml-auto h-3.5 w-3.5 opacity-60" aria-hidden="true" />
          </summary>
          <div className="grid gap-3 border-t border-[color:var(--sep)] px-4 py-3">
            <div>
              <p className="text-[13px] font-semibold text-neutral-900">流程是否完整</p>
              <CompletenessBlock v={v} projectId={project.id} onEdit={() => setEditOpen(true)} onSaved={onSaved} />
            </div>
            <div>
              <p className="text-[13px] font-semibold text-neutral-900">补充说明</p>
              <p className="mt-0.5 text-[12px] text-[color:var(--ink-3)]">选填，一条一件事。</p>
              <SummaryItemsEditor v={v} projectId={project.id} onSaved={onSaved} />
            </div>
            <SupportPanel v={v} projectId={project.id} onSaved={onSaved} onAsk={setSupportAsk} />
          </div>
        </details>
      </TaskCard>

      {/* 弹层挂在任务卡外面：Dialog 不走 portal,带背景模糊的卡片是 fixed 的包含块 */}
      {editOpen && process && (
        <EditProcessModal
          process={process}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            setEditOpen(false);
            void onSaved();
          }}
        />
      )}
      {supportAsk && <SupportDialog action={supportAsk} projectId={project.id} onClose={() => setSupportAsk(null)} onSaved={onSaved} />}
      {submitOpen && <SubmitDialog v={v} demand={ctoDemand(v)} projectId={project.id} ledgerMode newFlow onClose={() => setSubmitOpen(false)} onSaved={onSaved} />}
    </AddMembersCtx.Provider>
  );
}

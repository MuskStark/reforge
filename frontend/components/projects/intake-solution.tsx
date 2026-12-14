"use client";

/**
 * PM 的承接方案(「PM 按优先级推进」环节),按四个问题走(2026-11-29 分析简化 v2):
 *   ① 流程是否完整——结构完整 / 有缺口;有缺口时「去补全」直达流程定义编辑,回来确认「结构完整」
 *   ② 原因分析——线下组、移动端组逐节点各写一条原因(不合并),可按节点交由一位 BH;不互通的节点不写原因
 *   ③ 线上化方案——逐节点写一句「怎么线上化」并选总行 / 分行实施(选分行的必须移交 CTO);下方补充说明选填
 *   ④ 技术支持——无不互通且无分行实施时自选,否则锁定「必须移交 CTO」
 * 旧的三条推进线 / 节点三态标注 / 技术点与批量标注退场;存量数据收进「历史承接记录」折叠区。
 * PM / CTO / 管理员能改全部;被交由的经办只能改自己节点的原因。申请 CTO 协助的入口在右栏团队卡片(intake-support.tsx)。
 */

import { useEffect, useState } from "react";
import { FileSignature, PencilLine } from "lucide-react";
import { toast } from "sonner";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { FlowProcess, IntakeAssessment, IntakePoint, IntakeView, ProjectView, Verdict } from "@/lib/types";
import { VERDICT_LABEL, fmtDateTime, isPastDay, mdDate, verdictClass } from "@/lib/labels";
import { ctoDemand, completenessText, nodePlanOf, problemNodes, reasonRows } from "@/lib/intake";
import { focusAnchor } from "@/lib/form-focus";
import { NodeChip, lineMeta } from "@/components/projects/intake-bits";
import { putSolution, useAction } from "@/components/projects/intake-action";
import { SummaryItems, SummaryItemsEditor } from "@/components/projects/intake-summary-items";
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
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  /** 当前工作副本的流程定义;「去补全」打开编辑器用 */
  process: FlowProcess | null;
  onSaved: () => Promise<void>;
  /** 从工作台 / 概览的「去写」带来的节点:打开后滚到并聚焦它的原因输入框 */
  focusNode?: { node: string; line: string } | null;
  /** 聚焦完成后通知调用方清掉(免得切回来又跳一次) */
  onFocused?: () => void;
}) {
  const [editOpen, setEditOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const support = v.ctoSupport;
  const demand = ctoDemand(v);
  const canEdit = v.can.edit;
  // 被 PMO 终审退回:退回意见放在最上面
  const returned = v.phase === "advance" && v.finals[0]?.decision === "returned" ? v.finals[0] : null;

  // 「去写」直达:等面板渲染完,滚到那个节点并聚焦原因输入框(再闪一下标出位置)
  useEffect(() => {
    if (!focusNode) return;
    const t = window.setTimeout(() => {
      focusAnchor(`intake-node-${focusNode.node}`);
      onFocused?.();
    }, 350);
    return () => window.clearTimeout(t);
    // 只跟着 focusNode 走:onFocused 是清理回调,不参与触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNode]);

  return (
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
      {canEdit ? (
        <>
          <CompletenessCard v={v} projectId={project.id} onEdit={() => setEditOpen(true)} onSaved={onSaved} />
          <ReasonsCard v={v} project={project} me={me} onSaved={onSaved} />
          <SolutionCard v={v} projectId={project.id} onSaved={onSaved} />
          <SupportCard v={v} demand={demand} />
        </>
      ) : (
        <IntakeReadonly v={v} project={project} me={me} demand={demand} projectId={project.id} onSaved={onSaved} />
      )}

      {/* 提交 */}
      {canEdit && (
        <section className="glass-card p-5">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
            提交承接方案
            <span className={cn("badge ml-auto !h-[20px] text-[11px]", v.missing.length > 0 ? "badge-amber" : "badge-ok")}>
              {v.missing.length > 0 ? `还差 ${v.missing.length} 项` : demand.locked ? "方案已齐备 · 提交后进入 CTO 评估" : "方案已齐备"}
            </span>
          </h2>
          {v.missing.length > 0 ? (
            <ul className="mt-3 grid gap-1.5 sm:grid-cols-2">
              {v.missing.map((m) => (
                <li key={m} className="flex items-start gap-2 text-[13px]">
                  <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-[color:var(--red-soft)] text-[11px] font-bold text-[color:var(--red-deep)]">!</span>
                  <span className="font-medium text-neutral-900">{m}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
              {demand.locked
                ? "流程完整性、逐节点的原因与每个节点的线上化方案都已就绪；提交后移交 CTO 逐节点分析，结论交回并由 PMO 终审通过后才进入下一阶段。"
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
              <FileSignature className="h-4 w-4" aria-hidden="true" /> 提交承接方案
            </button>
          </div>
        </section>
      )}

      {/* 存量项目:旧的线级方案 / 节点标注 / 技术点与历次评估收进只读历史 */}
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
      {submitOpen && <SubmitDialog v={v} demand={demand} projectId={project.id} onClose={() => setSubmitOpen(false)} onSaved={onSaved} />}
    </div>
  );
}

/** ① 流程是否完整:两态切换(改动即存);有缺口时给「去补全」——打开流程定义编辑器,回来确认「结构完整」 */
function CompletenessCard({ v, projectId, onEdit, onSaved }: { v: IntakeView; projectId: string; onEdit: () => void; onSaved: () => Promise<void> }) {
  const [note, setNote] = useState(v.completenessNote);
  const { busy, run } = useAction(onSaved);
  const set = (completeness: string) =>
    run("保存失败", () => putSolution(projectId, { completeness: completeness === v.completeness ? "" : completeness }));
  const saveNote = () => {
    if (note !== v.completenessNote) void run("保存失败", () => putSolution(projectId, { completenessNote: note }));
  };
  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        <span className="grid size-[22px] place-items-center rounded-full bg-[color:var(--tint-soft)] text-[13px] font-bold text-[color:var(--tint-deep)]">①</span>
        流程是否完整
        <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">人工核对</span>
      </h2>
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
    </section>
  );
}

/** ② 原因分析:线下组、移动端组逐节点各一条(单行紧凑:节点胶囊 + 输入 + 交由),不互通的节点只提示不输入 */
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
  // 项目里的 BH(业务经办):「交由」按节点可选一位
  const handlers = project.members.filter((m) => m.role === "handler");
  return (
    <div className="mt-3.5">
      <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
        {title}
        <span className="text-[11px] font-normal text-[color:var(--red-deep)]">*</span>
        <span className="text-[11px] font-normal text-[color:var(--ink-3)]">逐个节点写成因,不合并</span>
      </p>
      <div className="mt-1.5 grid gap-1.5">
        {rows.map((r) => (
          <ReasonRow key={r.node.key} v={v} projectId={project.id} me={me} row={r} handlers={handlers} project={project} onSaved={onSaved} />
        ))}
      </div>
    </div>
  );
}

/** 一行原因:存量项目把旧线级原因预填进输入框(用户可改),保存后落到逐节点的数据上。
 *  PM 交由时可以顺手定「几号前写完」;被交由的人看到自己的截止日,过截止日标红;
 *  对方写完的,PM 这里出现「等你确认」。 */
function ReasonRow({
  v,
  projectId,
  me,
  row,
  handlers,
  project,
  onSaved,
}: {
  v: IntakeView;
  projectId: string;
  me: SessionUser;
  row: ReturnType<typeof reasonRows>[number];
  handlers: ProjectView["members"];
  project?: ProjectView;
  onSaved: () => Promise<void>;
}) {
  const plan = nodePlanOf(v, row.node.key);
  const legacy = v.lines.find((l) => l.key === row.line)?.reason ?? "";
  const [reason, setReason] = useState(plan?.reason || legacy);
  const [due, setDue] = useState(plan?.dueDate ?? "");
  const { busy, run } = useAction(onSaved);
  const canWriteReason = v.can.edit || (!!plan?.assigneeId && plan.assigneeId === me.id);
  const saveReason = () => {
    if (canWriteReason && reason !== (plan?.reason || legacy)) {
      void run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: row.line, reason }] }));
    }
  };
  const assign = (assigneeId: string) =>
    run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: row.line, assigneeId }] }), assigneeId ? "已交由分析" : undefined);
  /** 「几号前写完」:选填;收回给自己写时清掉 */
  const saveDue = (value: string) => {
    if (value !== (plan?.dueDate ?? "")) {
      void run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: row.line, dueDate: value }] }), value ? "已记录写完的日子" : undefined);
    }
  };
  // 对方写完了:推进摘要里这件的按钮是「确认」,PM 点一下就算过
  const confirmUnit = project?.progress?.units.find((u) => u.nodeKey === row.node.key && u.line === row.line);
  const canConfirm = v.can.edit && !!plan?.assigneeId && confirmUnit?.action === "confirm";
  const confirm = () =>
    run("操作没成功", () => authFetch(`/api/projects/${projectId}/intake/nodes/confirm`, { method: "POST", body: JSON.stringify({ line: row.line, key: row.node.key }) }), "已确认");
  // 被交由的人:自己的截止日,过截止日用红字
  const mineDue = plan?.assigneeId === me.id && plan?.dueDate ? plan.dueDate : "";
  const mineOverdue = !!mineDue && isPastDay(mineDue);
  return (
    <div id={`intake-node-${row.node.key}`} className={cn("flex flex-wrap items-center gap-2 rounded-xl bg-white/45 px-2 py-1.5", !canWriteReason && "opacity-80")}>
      <NodeChip node={row.node} line={row.line} />
      {row.alsoInterop && (
        <span className="badge !h-[19px] text-[10.5px]" style={{ background: lineMeta("interop").soft, color: lineMeta("interop").deep }}>
          不互通
        </span>
      )}
      <input
        value={reason}
        disabled={busy || !canWriteReason}
        onChange={(e) => setReason(e.target.value)}
        onBlur={saveReason}
        placeholder={canWriteReason ? `这个节点为什么是${row.line === "offline" ? "线下办理" : "不支持移动端"}？` : "由 PM 或被交由的经办填写"}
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
          交由
          <select
            value={plan?.assigneeId ?? ""}
            disabled={busy}
            onChange={(e) => void assign(e.target.value)}
            aria-label={`「${row.node.name}」的原因交由谁写`}
            className="field !h-8 w-auto min-w-[92px] !px-2 !text-[12px] disabled:opacity-60"
          >
            <option value="">我自己写</option>
            {handlers.map((x) => (
              <option key={x.userId} value={x.userId}>
                {x.displayName}（BH）
              </option>
            ))}
          </select>
        </label>
      )}
      {v.can.edit && plan?.assigneeId && (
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
      {plan?.assigneeName && !v.can.edit && <span className="shrink-0 text-[11px] text-[color:var(--ink-3)]">交由 {plan.assigneeName}</span>}
    </div>
  );
}

/** ③ 线上化方案:全部问题节点按 node_key 去重后逐行写一句「怎么线上化」+ 选总行 / 分行(选分行琥珀高亮);
 *  下方补充说明选填,按条填写(一行一件事)。方案与实施方式是节点属性,同一节点跨线只算一行 */
function SolutionCard({ v, projectId, onSaved }: { v: IntakeView; projectId: string; onSaved: () => Promise<void> }) {
  const rows = problemNodes(v);
  const demand = ctoDemand(v);
  // 这张卡只在 v.can.edit 时渲染(见 IntakeSolution):能看到就能写,与服务端「管理者或推进线负责人」的校验对齐
  const canWrite = v.can.edit;
  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        <span className="grid size-[22px] place-items-center rounded-full bg-[color:var(--tint-soft)] text-[13px] font-bold text-[color:var(--tint-deep)]">③</span>
        线上化方案
        <span className="badge badge-plain !h-[20px] text-[11px]">实施方式 ＋ 怎么线上化</span>
      </h2>

      <div className="mt-3.5">
        <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
          逐个节点写怎么线上化
          <span className="text-[11px] font-normal text-[color:var(--red-deep)]">*</span>
          <span className="text-[11px] font-normal text-[color:var(--ink-3)]">每个节点选一处落地（总行 / 分行），并写一句它怎么线上化</span>
        </p>
        <div className="mt-1.5 grid gap-1.5">
          {rows.map((r) => (
            <PlanRow key={r.node.key} v={v} projectId={projectId} row={r} canWrite={canWrite} onSaved={onSaved} />
          ))}
        </div>
        <p className="mt-2 flex items-start gap-2 rounded-2xl bg-white/55 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
          <span className="shrink-0 text-[color:var(--amber)]">ⓘ</span>
          <span>
            选「分行实施」的节点,流程将<b className="text-[color:var(--amber-deep)]">必须移交 CTO</b> 逐节点分析。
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
          </span>
        </p>
      </div>

      <div className="mt-3.5">
        <Field label="补充说明" hint="选填；有上面写不下的整体想法再写，一条一件事">
          <SummaryItemsEditor v={v} projectId={projectId} onSaved={onSaved} />
        </Field>
      </div>
    </section>
  );
}

/** 一行方案:节点胶囊 + 类别 + 「这个节点怎么线上化」一句话 + 总行 / 分行(分行琥珀高亮,交由 CTO 分析)。
 *  服务端说这个节点还缺方案时(v.missing 里的「节点名」怎么线上化),行上加红「还差」标,输入框下给一句提示。
 *  1280 视口下本栏内容宽只有 ~524px(580 栏 − 卡片 40 − 行内边距 16),所以这里比原因行更紧:
 *  类别与「还差」标 !px-2、总行/分行按钮 !px-2 !text-[12px](只动本行,不改全局 .seg/.seg-mini),
 *  输入框在 xl 起把最小宽收到 120px(手机仍 160px、单独占一行);常见 1–2 个类别 ± 「还差」都能单行放下 */
function PlanRow({
  v,
  projectId,
  row,
  canWrite,
  onSaved,
}: {
  v: IntakeView;
  projectId: string;
  row: ReturnType<typeof problemNodes>[number];
  canWrite: boolean;
  onSaved: () => Promise<void>;
}) {
  const primary = row.cats[0];
  const impl = nodePlanOf(v, row.node.key)?.impl === "branch" ? "branch" : "hq";
  const [plan, setPlan] = useState(nodePlanOf(v, row.node.key)?.plan ?? "");
  const { busy, run } = useAction(onSaved);
  const missing = v.missing.includes(`「${row.node.name}」怎么线上化`);
  const setImpl = (next: "hq" | "branch") =>
    run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: primary, impl: next }] }), next === "branch" ? "已选分行实施：提交后必须移交 CTO" : undefined);
  const savePlan = () => {
    if (canWrite && plan !== (nodePlanOf(v, row.node.key)?.plan ?? "")) {
      void run("保存失败", () => putSolution(projectId, { nodes: [{ key: row.node.key, line: primary, plan }] }));
    }
  };
  return (
    <div
      className={cn(
        // gap-1.5(不是原因行的 gap-2):1280 视口下本栏只有 ~580px,加上 360px 右栏后一行放不下就要换行
        "flex flex-wrap items-center gap-1.5 rounded-xl px-2 py-1.5",
        impl === "branch"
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
      {missing && <span className="badge badge-warn shrink-0 !h-[19px] !px-2 text-[10.5px]">还差</span>}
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
        {missing && <p className="mt-1 truncate px-1 text-[11px] leading-relaxed text-[color:var(--red-deep)]">还没写</p>}
      </div>
      <div className="seg seg-mini ml-auto shrink-0" role="group" aria-label={`「${row.node.name}」的实施方式`}>
        <button type="button" disabled={busy} className={cn("!px-2 !text-[12px]", impl === "hq" && "on")} onClick={() => void setImpl("hq")}>
          总行实施
        </button>
        <button type="button" disabled={busy} className={cn("!px-2 !text-[12px]", impl === "branch" && "on")} onClick={() => void setImpl("branch")}>
          分行实施
        </button>
      </div>
    </div>
  );
}

/** ④ 技术支持:有不互通或分行实施时锁定移交;否则两个单选,选「需要」时给 CTO 留话 */
function SupportCard({ v, demand }: { v: IntakeView; demand: ReturnType<typeof ctoDemand> }) {
  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        <span className="grid size-[22px] place-items-center rounded-full bg-[color:var(--tint-soft)] text-[13px] font-bold text-[color:var(--tint-deep)]">④</span>
        技术支持
      </h2>
      {demand.locked ? (
        <div className="mt-3 rounded-[20px] bg-[linear-gradient(180deg,rgba(255,246,230,0.6),rgba(255,255,255,0.45))] p-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.25)]">
          <b className="text-[14px] font-semibold text-[color:var(--amber-deep)]">
            必须移交 CTO 分析（系统不互通 ×{demand.interop} · 分行实施 ×{demand.branch}）
          </b>
          <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-2)]">
            存在系统不互通、或有节点选了「分行实施」时固定移交,不可取消;分析结论交回后由 PM 跟进实施上线。给 CTO 的话在提交时填写(选填)。
          </p>
        </div>
      ) : (
        <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
          没有「系统不互通」的节点,也没有选分行实施——要不要请 CTO 评估由你定(提交前可选,默认不需要);需要时给 CTO 留话(选填)。
        </p>
      )}
    </section>
  );
}

/** 没有管理权的人(被交由的经办、PMO 成员等)看到只读的四问现状;自己被交由的节点在原因区可写 */
function IntakeReadonly({
  v,
  project,
  me,
  demand,
  projectId,
  onSaved,
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  demand: ReturnType<typeof ctoDemand>;
  projectId: string;
  onSaved: () => Promise<void>;
}) {
  const rows = reasonRows(v);
  const mine = rows.filter((r) => nodePlanOf(v, r.node.key)?.assigneeId === me.id);
  return (
    <div className="grid gap-4">
      <section className="glass-card p-5">
        <h2 className="text-[15px] font-semibold text-neutral-900">承接方案(只读)</h2>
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
            必须移交 CTO 分析（系统不互通 ×{demand.interop} · 分行实施 ×{demand.branch}）;结论交回后由 PM 跟进实施上线。
          </p>
        )}
      </section>
      {mine.length > 0 ? (
        <section className="glass-card p-5">
          <h2 className="text-[15px] font-semibold text-neutral-900">交给你分析的原因</h2>
          <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-2)]">这些节点的原因交给你写;方案、完整性与提交由 PM 负责。</p>
          <div className="mt-2.5 grid gap-1.5">
            {mine.map((r) => (
              <ReasonRow key={r.node.key} v={v} projectId={projectId} me={me} row={r} handlers={[]} project={project} onSaved={onSaved} />
            ))}
          </div>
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

/** 逐节点原因的只读清单(评估、终审与回看都用它):
 *  线下组、移动端组逐节点给原因与「怎么线上化」;只出现在不互通组里的节点 PM 不写原因,
 *  但「怎么线上化」是必填,这里也要给出一行(不写原因,只展示方案),节点集合与顺序同编辑卡片的 problemNodes */
export function ReasonsReadonly({ v, defaultOpen = true }: { v: IntakeView; defaultOpen?: boolean }) {
  const rows = reasonRows(v);
  const interopOnly = v.asIs.interop.filter((n) => !rows.some((r) => r.node.key === n.key));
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
                      {plan?.assigneeName && <span className="text-[11px] text-[color:var(--ink-3)]">交由 {plan.assigneeName}</span>}
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-neutral-900">{plan?.reason || "—"}</p>
                    <p className="mt-1 flex flex-wrap gap-x-2 text-[12.5px] leading-relaxed">
                      <span className="shrink-0 font-medium text-[color:var(--tint-deep)]">怎么线上化</span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-neutral-900">{(plan?.plan ?? "").trim() || "—"}</span>
                    </p>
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
            <b className="font-semibold text-neutral-900">不互通节点的线上化方案</b>
            <span className="badge badge-plain !h-[19px] font-data text-[10.5px]">{interopOnly.length} 个 · 逐节点</span>
          </summary>
          <dl className="mt-2.5 grid gap-2">
            {interopOnly.map((n) => {
              const plan = nodePlanOf(v, n.key);
              return (
                <div key={n.key} className="rounded-xl bg-white/45 px-2.5 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <NodeChip node={n} line="interop" />
                    {plan?.assigneeName && <span className="text-[11px] text-[color:var(--ink-3)]">交由 {plan.assigneeName}</span>}
                  </div>
                  <p className="mt-1 flex flex-wrap gap-x-2 text-[12.5px] leading-relaxed">
                    <span className="shrink-0 font-medium text-[color:var(--tint-deep)]">怎么线上化</span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-neutral-900">{(plan?.plan ?? "").trim() || "—"}</span>
                  </p>
                </div>
              );
            })}
          </dl>
        </details>
      )}
      {interopOnly.length > 0 && (
        <p className="text-xs leading-relaxed text-[color:var(--ink-3)]">
          系统不互通（{interopOnly.map((n) => n.name).join("、")}）:PM 不写原因,由 CTO 逐节点给出衔接结论。
        </p>
      )}
    </div>
  );
}

/** 存量项目的历史承接记录:旧线级方案、节点三态标注、技术点与历次评估(只读,默认折叠) */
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
        升级前写下的推进线原因与解决方案、节点处理状态和技术点保留在这里;旧线级原因已预填进上方每个节点的原因框,可继续修改。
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
          <p className="text-[13px] font-semibold text-neutral-900">送 CTO 评估的技术点(机制已退场,历史保留)</p>
          <PointList points={v.points} renderExtra={(p) => <AssessmentLines assessments={p.assessments} label={`第 ${v.round} 轮 CTO 结论`} />} />
        </div>
      )}
    </details>
  );
}

/** 提交承接方案:走关卡引擎的评审接口;跳过 CTO 时服务端不起评审,直接进入等终审 */
function SubmitDialog({
  v,
  demand,
  projectId,
  onClose,
  onSaved,
}: {
  v: IntakeView;
  demand: ReturnType<typeof ctoDemand>;
  projectId: string;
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
    toast.success(skipped ? "已提交承接方案，等待 PMO 终审" : "已提交承接方案，移交 CTO 分析", {
      description: skipped ? "没有需要 CTO 逐节点分析的地方,PMO 终审通过后进入下一阶段" : "结论交回后由 PM 跟进实施上线;终审通过才进入下一阶段",
    });
    onClose();
  };
  const locked = demand.locked;
  return (
    <Dialog onClose={onClose} labelledBy="submit-title">
      <DialogHeader
        id="submit-title"
        tone={locked ? "indigo" : "default"}
        title="提交承接方案"
        subtitle={
          locked
            ? "存在系统不互通或分行实施的节点,提交后必须移交 CTO 逐节点分析;结论交回并由 PMO 终审通过后才进入下一阶段。"
            : wantCto
              ? "提交后 CTO 会评估整个方案(没有逐节点对象时不逐项);终审仍由 PMO 把关。"
              : "提交后直接等 PMO 终审,不经过 CTO 评估;终审通过后进入下一阶段。"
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
        <Field label="给 CTO 的话" hint="选填">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="如：商旅平台没有实时接口,请评估对接方式与回写时效" className="min-h-[76px] !text-[13px]" />
        </Field>
      </div>
      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          取消
        </button>
        <button type="button" disabled={busy || v.missing.length > 0} onClick={() => void go()} className="btn btn-primary disabled:opacity-50">
          提交
        </button>
      </DialogActions>
    </Dialog>
  );
}

/** 各评审人对一个技术点的结论(只读):存量项目的历史承接记录里看 */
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

/** 技术点清单(只读):技术点机制已退场,只在存量项目的历史承接记录与终审回看里出现 */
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

"use client";

/**
 * PMO 的初级分析与指派：改造价值 / 复杂度 / 优先级 / 目标完成日、分析结论、流程是否完整,
 * 完成初级分析后指派一名或多名 PM(其中一名主负责）。管理员可以不做初级分析直接指派（兜底）。
 * 指派面板独立于环节：指派第一位 PM 后环节就进入「PM 推进」，但 PMO 之后仍可增补 PM、更换主负责。
 * 两种用法:
 *   IntakeTriage   老外壳「承接」标签里的卡片（老流程项目沿用）。
 *   TriageTaskCard 方案 A 外壳的任务卡（新流程项目）:① 看流程 ② 填初析 ③ 指派项目经理 + 底部操作栏。
 */

import { useState } from "react";
import { ClipboardList, UserPlus, Users } from "lucide-react";
import { toast } from "sonner";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { FlowProcess, IntakeView, ProjectView, UserDir } from "@/lib/types";
import { INTAKE_LINES, JOB_ROLE_LABEL, OVERALL, PRIORITY_LABEL, fmtDateTime } from "@/lib/labels";
import { completenessText } from "@/lib/intake";
import { useAction } from "@/components/projects/intake-action";
import { MemberChip } from "@/components/projects/stage-rail";
import { Avatar } from "@/components/projects/stage-rail";
import { FlowGraph } from "@/components/flow-graph";
import { TaskCard, SubmitBar, VSec } from "@/components/projects/project-task";
import { Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/** 分析结论的预填草稿：按自动诊断的数字与解决顺序拼一句，形如「共 N 个节点：线下 X、系统不互通 Y、无法移动端 Z。
 *  按优先级推进：①线下节点转线上 ②系统不互通 ③线上节点移动化」。只提到有节点的线，三类都为空时返回空串 */
export function diagnosisDraft(v: IntakeView): string {
  const SHORT: Record<string, string> = { offline: "线下", interop: "系统不互通", mobile: "无法移动端" };
  const parts = INTAKE_LINES.map(({ key }) => ({ short: SHORT[key], n: v.lines.find((l) => l.key === key)?.nodes.length ?? 0 })).filter((x) => x.n > 0);
  if (parts.length === 0) return "";
  const total = parts.reduce((a, x) => a + x.n, 0);
  return `共 ${total} 个节点：${parts.map((x) => `${x.short} ${x.n}`).join("、")}。按优先级推进：${INTAKE_LINES.map((l) => `${l.mark}${l.title}`).join(" ")}`;
}

export function IntakeTriage({ v, project, me, onSaved }: { v: IntakeView; project: ProjectView; me: SessionUser; onSaved: () => Promise<void> }) {
  const triaged = !!v.triageDoneAt;
  const conclusion = String(project.analysis?.conclusion ?? "");

  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        初级分析
        <span className="badge badge-plain !h-[20px] text-[11px]">PMO</span>
        {triaged && (
          <span className="badge badge-ok ml-auto !h-[20px] text-[11px]">
            {v.triageByName} · {v.triageDoneAt ? new Date(v.triageDoneAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : ""} 完成
          </span>
        )}
      </h2>
      <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
        {triaged ? "初级分析在指派 PM 后锁定。之后的改造价值、复杂度由 PM 在「概览」里维护。" : "先看自动诊断与流程本身，给出价值、复杂度与流程是否完整的判断；完成初级分析后才能指派 PM。"}
      </p>
      {v.can.triage ? <TriageForm key={project.id} project={project} v={v} triaged={triaged} onSaved={onSaved} /> : <TriageReadonly project={project} v={v} conclusion={conclusion} />}
    </section>
  );
}

/**
 * 指派 PM 承接：可以从下拉里连续选多名，一次指派（还没有主负责时，排在前面的是主负责）。
 * later:已经过了指派环节，面板放在当前环节的面板之后，只用来增补 PM、更换主负责。
 */
export function IntakeAssign({ v, project, users, me, onSaved, later }: { v: IntakeView; project: ProjectView; users: UserDir[]; me: SessionUser; onSaved: () => Promise<void>; later?: boolean }) {
  const base = `/api/projects/${project.id}`;
  const [picked, setPicked] = useState<UserDir[]>([]);
  const { busy, run } = useAction(onSaved);

  // 管理员可以不做初级分析直接指派；PMO 必须先完成初级分析
  const open = project.status === "active" && v.can.assign && (!!v.triageDoneAt || me.role === "admin");
  const pms = project.members.filter((m) => m.role === "pm");
  const has = new Set(pms.map((m) => m.userId));
  const isPicked = new Set(picked.map((u) => u.id));
  const candidates = users
    .filter((u) => !has.has(u.id) && !isPicked.has(u.id))
    .sort((a, b) => Number(b.jobRole === "pm") - Number(a.jobRole === "pm") || a.displayName.localeCompare(b.displayName, "zh-CN"));

  /** 指派选中的 PM:逐个到岗，全部完成后刷新一次 */
  const assign = () => {
    const list = picked;
    setPicked([]);
    void run(
      "指派失败",
      async () => {
        let done = 0;
        try {
          for (const u of list) {
            await authFetch(`${base}/members`, { method: "PUT", body: JSON.stringify({ userId: u.id, role: "pm", action: "add" }) });
            done++;
          }
        } finally {
          // 中途失败：已经到岗的先落到现在界面上，再把失败原因交给 run 提示
          if (done < list.length) void onSaved();
        }
      },
      list.length === 1
        ? `已指派 ${list[0].displayName}${pms.length === 0 ? "（主负责）" : ""}`
        : `已指派 ${list.map((u) => u.displayName).join("、")}${pms.length === 0 ? `，${list[0].displayName} 为主负责` : ""}`,
    );
  };

  /** 移除 PM、更换主负责 */
  const member = (body: Record<string, unknown>, ok: string) =>
    run("操作失败", () => authFetch(`${base}/members`, { method: "PUT", body: JSON.stringify(body) }), ok);

  return (
    <section className="glass-card p-5">
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        指派 PM 承接
        <span className="badge badge-blue !h-[20px] font-data text-[11px]">已指派 {pms.length} 名</span>
      </h2>
      <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
        {later ? "可以继续增补 PM，或更换主负责。" : "指派一名或多名项目经理，其中一名为主负责、对整体推进负责。PM 到岗后自行分配 BH，必要时申请 CTO 协助。"}
      </p>

      {pms.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {pms.map((m) => (
            <MemberChip
              key={m.userId}
              name={m.displayName}
              role="pm"
              lead={project.leadPmId === m.userId}
              onMakeLead={open ? () => void member({ userId: m.userId, role: "pm", action: "add", lead: true }, `已把主负责改为 ${m.displayName}`) : undefined}
              onRemove={open ? () => void member({ userId: m.userId, role: "pm", action: "remove" }, `已移除 ${m.displayName}`) : undefined}
              disabled={busy}
            />
          ))}
        </div>
      )}
      {pms.length === 0 && <p className="mt-3 text-xs font-medium text-[color:var(--amber-deep)]">尚未指派 PM。</p>}

      {!open && !v.triageDoneAt && project.status === "active" && v.can.assign && (
        <p className="mt-3 rounded-2xl bg-[color:var(--amber-soft)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[color:var(--amber-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.25)]">
          请先完成初级分析，再指派 PM。
        </p>
      )}

      {open && (
        <div className="mt-3">
          {picked.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-[color:var(--ink-2)]">
              <span>待指派{pms.length === 0 ? "（排在前的是主负责）" : ""}</span>
              {picked.map((u) => (
                <span key={u.id} className="tag-chip !h-[28px] !text-[12px]">
                  {u.displayName}
                  {u.jobRole !== "pm" && <span className="ml-1 text-[11px] text-[color:var(--amber-deep)]">岗位不是 PM</span>}
                  <button type="button" aria-label={`取消选择 ${u.displayName}`} disabled={busy} onClick={() => setPicked((p) => p.filter((x) => x.id !== u.id))} className="ml-1 disabled:opacity-50">
                    <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
                      <path d="M6 6l12 12M18 6 6 18" />
                    </svg>
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <div className="relative min-w-0 flex-1">
              {/* value 恒为空：选完一个人就回到占位项，方便接着选下一位 */}
              <select
                value=""
                aria-label="选择 PM"
                disabled={busy}
                onChange={(e) => {
                  const u = users.find((x) => x.id === e.target.value);
                  if (u) setPicked((p) => [...p, u]);
                }}
                className="field pr-9 disabled:opacity-50"
              >
                <option value="">{candidates.length ? (picked.length ? "继续选择项目经理…" : "选择项目经理…") : "没有可选的人"}</option>
                {candidates.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.displayName}
                    {u.jobRole === "pm" ? ` · ${JOB_ROLE_LABEL[u.jobRole]}` : ""}
                    {u.department ? ` · ${u.department}` : ""}
                  </option>
                ))}
              </select>
              <svg className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--ink-3)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 9.5l6 6 6-6" />
              </svg>
            </div>
            <button type="button" disabled={!picked.length || busy} onClick={assign} className="btn btn-primary shrink-0 disabled:opacity-50">
              <UserPlus className="h-4 w-4" aria-hidden="true" /> 指派{picked.length > 1 ? ` ${picked.length} 名` : ""}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** 初级分析表单的共享状态：老卡片（TriageForm)与新任务卡（TriageTaskCard)共用同一套字段、缺项判断与保存 */
export function useTriageDraft(project: ProjectView, v: IntakeView, onSaved: () => Promise<void>) {
  const [value, setValue] = useState(project.value);
  const [complexity, setComplexity] = useState(project.complexity);
  const [priority, setPriority] = useState(project.priority);
  const [dueDate, setDueDate] = useState(project.dueDate);
  // 分析结论为空时按自动诊断预填一句草稿，可改可清空；已写过的不覆盖
  const [conclusion, setConclusion] = useState(() => String(project.analysis?.conclusion ?? "") || diagnosisDraft(v));
  const [completeness, setCompleteness] = useState(v.completeness);
  const [completenessNote, setCompletenessNote] = useState(v.completenessNote);
  const { busy, run } = useAction(onSaved);

  const missing = [
    !OVERALL.includes(value as (typeof OVERALL)[number]) && "改造价值",
    !OVERALL.includes(complexity as (typeof OVERALL)[number]) && "复杂度",
    !completeness && "流程是否完整",
    !conclusion.trim() && "分析结论",
    completeness === "gaps" && !completenessNote.trim() && "流程的缺口说明",
  ].filter(Boolean) as string[];

  /** done:完成初级分析（服务端会再核一遍必填项） */
  const save = (done: boolean) =>
    run(
      done ? "完成初级分析失败" : "保存失败",
      () =>
        authFetch(`/api/projects/${project.id}/intake/triage`, {
          method: "PUT",
          body: JSON.stringify({ value, complexity, priority, dueDate, conclusion, completeness, completenessNote, done }),
        }),
      done ? "初级分析已完成，可以指派 PM 了" : "已保存",
    );

  return { value, setValue, complexity, setComplexity, priority, setPriority, dueDate, setDueDate, conclusion, setConclusion, completeness, setCompleteness, completenessNote, setCompletenessNote, missing, busy, save };
}

type TriageDraft = ReturnType<typeof useTriageDraft>;

/** 初级分析的字段区（4 个下拉 + 流程是否完整 + 分析结论）,老卡片与新任务卡共用 */
export function TriageFields({ d }: { d: TriageDraft }) {
  const select = "field !h-9 w-auto min-w-[88px] !text-[13px]";
  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Field label="改造价值">
          <select aria-label="改造价值" value={d.value} onChange={(e) => d.setValue(e.target.value)} className={select}>
            <option value="">待评估</option>
            {OVERALL.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="复杂度">
          <select aria-label="复杂度" value={d.complexity} onChange={(e) => d.setComplexity(e.target.value)} className={select}>
            <option value="">待评估</option>
            {OVERALL.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="优先级">
          <select aria-label="优先级" value={d.priority} onChange={(e) => d.setPriority(e.target.value as ProjectView["priority"])} className={select}>
            {(["high", "medium", "low"] as const).map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABEL[p]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="目标完成">
          <input type="date" aria-label="目标完成日" value={d.dueDate} onChange={(e) => d.setDueDate(e.target.value)} className={cn(select, "w-full")} />
        </Field>
      </div>

      <div className="mt-3.5 grid gap-3">
        <Field label="流程是否完整" hint="人工核对：有没有缺审批人、缺退回路径、步骤重复">
          <div className="seg seg-mini w-fit" role="group" aria-label="流程是否完整">
            {(
              [
                ["complete", "结构完整"],
                ["gaps", "有缺口"],
              ] as const
            ).map(([val, label]) => (
              <button key={val} type="button" className={cn(d.completeness === val && "on")} onClick={() => d.setCompleteness(d.completeness === val ? "" : val)}>
                {label}
              </button>
            ))}
          </div>
        </Field>
        {d.completeness === "gaps" && (
          <Field label="缺口在哪" hint="会转给 PM 在推进时补全">
            <Textarea aria-label="流程的缺口" value={d.completenessNote} onChange={(e) => d.setCompletenessNote(e.target.value)} placeholder="如：行程预订被拒后没有写明退回到哪一步" className="min-h-[56px] !text-[13px]" />
          </Field>
        )}
        <Field label="分析结论" hint="问题集中在哪里、建议怎么承接">
          <Textarea
            aria-label="分析结论"
            value={d.conclusion}
            onChange={(e) => d.setConclusion(e.target.value)}
            placeholder="如：12 个节点里 3 个线下、3 处系统不互通、4 个不支持移动端，建议指派 2 名 PM 分线推进"
            className="min-h-[76px] !text-[13px]"
          />
        </Field>
      </div>
    </>
  );
}

/** 初级分析的表单（还没指派 PM,可以改）:「保存」随时可用；「完成初级分析」要求必填项都已填好 */
function TriageForm({ project, v, triaged, onSaved }: { project: ProjectView; v: IntakeView; triaged: boolean; onSaved: () => Promise<void> }) {
  const d = useTriageDraft(project, v, onSaved);
  return (
    <div className="mt-3.5">
      <TriageFields d={d} />
      <div className="mt-3.5 flex flex-wrap items-center gap-2.5">
        <button type="button" disabled={d.busy} onClick={() => d.save(false)} className="btn btn-glass !h-10 disabled:opacity-50">
          {triaged ? "保存修改" : "保存"}
        </button>
        {!triaged && (
          <button type="button" disabled={d.busy || d.missing.length > 0} onClick={() => d.save(true)} className="btn btn-primary !h-10 disabled:opacity-50" title="完成后才能指派 PM">
            完成初级分析
          </button>
        )}
        {d.missing.length > 0 && !triaged && <span className="text-xs text-[color:var(--ink-3)]">完成前还需填写：{d.missing.join("、")}</span>}
      </div>
    </div>
  );
}

function TriageReadonly({ project, v, conclusion }: { project: ProjectView; v: IntakeView; conclusion: string }) {
  return (
    <dl className="mt-3.5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
      <dt className="text-[color:var(--ink-2)]">评估</dt>
      <dd className="text-neutral-900">
        改造价值 <b>{project.value || "待评估"}</b> · 复杂度 <b>{project.complexity || "待评估"}</b> · 优先级 <b>{PRIORITY_LABEL[project.priority]}</b>
        {project.dueDate && (
          <>
            {" "}
            · 目标 <span className="font-data">{project.dueDate}</span>
          </>
        )}
      </dd>
      <dt className="text-[color:var(--ink-2)]">流程是否完整</dt>
      <dd className="whitespace-pre-wrap text-neutral-900">{completenessText(v.completeness, v.completenessNote)}</dd>
      <dt className="text-[color:var(--ink-2)]">分析结论</dt>
      <dd className="whitespace-pre-wrap text-neutral-900">{conclusion || "—"}</dd>
    </dl>
  );
}

/* ============================================================
   方案 A 任务卡 · 初级分析与指派（a-triage)
   ============================================================ */

/** 指派 PM 的共享状态：已点选的人、候选列表与「指派」动作，老面板与新任务卡共用 */
export function useAssignPick(project: ProjectView, users: UserDir[], v: IntakeView, me: SessionUser, onSaved: () => Promise<void>) {
  const base = `/api/projects/${project.id}`;
  const [picked, setPicked] = useState<UserDir[]>([]);
  const { busy, run } = useAction(onSaved);

  // 管理员可以不做初级分析直接指派；PMO 必须先完成初级分析
  const open = project.status === "active" && v.can.assign && (!!v.triageDoneAt || me.role === "admin");
  const pms = project.members.filter((m) => m.role === "pm");
  const has = new Set(pms.map((m) => m.userId));
  const isPicked = new Set(picked.map((u) => u.id));
  const candidates = users
    .filter((u) => !has.has(u.id) && !isPicked.has(u.id))
    .sort((a, b) => Number(b.jobRole === "pm") - Number(a.jobRole === "pm") || a.displayName.localeCompare(b.displayName, "zh-CN"));

  const addPick = (id: string) => {
    const u = users.find((x) => x.id === id);
    if (u) setPicked((p) => [...p, u]);
  };
  const removePick = (id: string) => setPicked((p) => p.filter((x) => x.id !== id));

  /** 指派选中的 PM:逐个到岗，全部完成后刷新一次 */
  const assign = () => {
    const list = picked;
    setPicked([]);
    void run(
      "指派失败",
      async () => {
        let done = 0;
        try {
          for (const u of list) {
            await authFetch(`${base}/members`, { method: "PUT", body: JSON.stringify({ userId: u.id, role: "pm", action: "add" }) });
            done++;
          }
        } finally {
          // 中途失败：已经到岗的先落到现在界面上，再把失败原因交给 run 提示
          if (done < list.length) void onSaved();
        }
      },
      list.length === 1
        ? `已指派 ${list[0].displayName}${pms.length === 0 ? "（主负责）" : ""}`
        : `已指派 ${list.map((u) => u.displayName).join("、")}${pms.length === 0 ? `，${list[0].displayName} 为主负责` : ""}`,
    );
  };

  /** 移除 PM、更换主负责（已到岗之后的调整） */
  const member = (body: Record<string, unknown>, ok: string) =>
    run("操作失败", () => authFetch(`${base}/members`, { method: "PUT", body: JSON.stringify(body) }), ok);

  return { picked, candidates, addPick, removePick, assign, busy, open, pms, member, triaged: !!v.triageDoneAt };
}

/**
 * 初级分析与指派的任务卡（a-triage):① 看流程（缩略图 + 提交人 + 自动诊断） ② 填初析 ③ 指派项目经理,
 * 底部固定操作栏保留系统里的两步：「完成初级分析」与「指派」（设计稿合并成一个，系统里没完成初析不能指派）。
 * PMO / 管理员可操作；其他人看到只读的现状。
 */
export function TriageTaskCard({
  v,
  project,
  me,
  users,
  process,
  onSaved,
  onOpenMembers,
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  users: UserDir[];
  /** 当前工作副本的流程定义（卡①的缩略图） */
  process: FlowProcess | null;
  onSaved: () => Promise<void>;
  onOpenMembers?: () => void;
}) {
  const triaged = !!v.triageDoneAt;
  const conclusion = String(project.analysis?.conclusion ?? "");
  const d = useTriageDraft(project, v, onSaved);
  const a = useAssignPick(project, users, v, me, onSaved);
  const steps = process?.steps ?? [];
  const canEdit = v.can.triage;
  const canAssign = a.open;
  const submitter = project.createdByName || project.applicant || "";

  // 底部操作栏的一句话：没完成初析时列缺什么；完成了说指派的状态
  const assignPickText = a.picked.length > 0 ? `已选 ${a.picked.length} 名项目经理：${a.picked.map((u) => u.displayName).join("、")}${a.pms.length === 0 ? "（排在前的是主负责）" : ""}` : "";
  let barTone: "amber" | "ok" = d.missing.length > 0 ? "amber" : "ok";
  let barText = d.missing.length > 0 ? `还差 ${d.missing.length} 项必填` : triaged ? "初级分析已完成" : "必填已齐，可以完成初级分析";
  let barSub = d.missing.length > 0 ? `还差：${d.missing.join("、")}` : assignPickText || (triaged ? "可继续增补项目经理或更换主负责" : "完成后初析锁定，再点「指派」到岗");

  const barActions = (
    <>
      {canEdit && (
        <button type="button" disabled={d.busy} onClick={() => d.save(false)} className="btn btn-glass !h-10 !px-5 disabled:opacity-50">
          {triaged ? "保存修改" : "保存"}
        </button>
      )}
      {canEdit && !triaged && (
        <button type="button" disabled={d.busy || d.missing.length > 0} onClick={() => d.save(true)} className="btn btn-primary !h-10 !px-5 disabled:opacity-50" title="完成后才能指派项目经理">
          完成初级分析
        </button>
      )}
      {canAssign && (
        <button type="button" disabled={a.busy || a.picked.length === 0} onClick={a.assign} className="btn btn-primary !h-10 !px-5 disabled:opacity-50">
          <UserPlus className="h-4 w-4" aria-hidden="true" /> 指派{a.picked.length > 1 ? ` ${a.picked.length} 名` : ""}
        </button>
      )}
    </>
  );
  const showBar = canEdit || canAssign;
  if (!canEdit) {
    barTone = triaged ? "ok" : "amber";
    barText = triaged ? `初级分析已完成 · ${v.triageByName}` : "等项目管理办公室完成初级分析";
    barSub = triaged ? `完成于 ${v.triageDoneAt ? fmtDateTime(v.triageDoneAt) : ""}` : "完成后才能指派项目经理";
  }

  return (
    <TaskCard
      icon={<ClipboardList />}
      title="初级分析与指派"
      lede={
        canEdit || canAssign ? (
          <>先<b>看一遍流程</b>、给出<b>初析判断</b>，然后<b>指派项目经理</b>。完成初析后才能指派。</>
        ) : (
          <>流程已提交，由项目管理办公室做初级分析并指派项目经理。</>
        )
      }
      bar={showBar ? <SubmitBar tone={barTone} text={barText} sub={barSub} actions={barActions} /> : <SubmitBar tone={barTone} text={barText} sub={barSub} />}
    >
      {/* ① 看流程 */}
      <VSec no={1} title="看流程" hint="自动诊断按提交时的数据算">
        {steps.length > 0 ? (
          <div className="mt-2 rounded-xl bg-white/50 px-3 py-2 shadow-[inset_0_0_0_1px_var(--sep)]">
            <FlowGraph source={{ name: process?.name || project.name, steps }} height="clamp(260px, 44vh, 520px)" />
          </div>
        ) : (
          <p className="mt-2 rounded-xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] text-[color:var(--amber-deep)]">还没读到流程定义。</p>
        )}
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
          <span className="text-xs text-[color:var(--ink-3)]">提交人</span>
          <b className="font-medium text-neutral-900">{submitter || "—"}</b>
          <span>· {fmtDateTime(project.createdAt)} 提交</span>
          {process?.description?.trim() && (
            <>
              · <span className="text-xs text-[color:var(--ink-3)]">提交时说</span>
              <b className="font-medium text-neutral-900">{process.description}</b>
            </>
          )}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl bg-white/55 px-3 py-2 shadow-[inset_0_0_0_1px_var(--sep)]">
          <span className="text-xs text-[color:var(--ink-3)]">自动诊断</span>
          {v.lines.map((line) => {
            const m = INTAKE_LINES.find((l) => l.key === line.key);
            return (
              <span key={line.key} className="inline-flex items-baseline gap-1.5 text-[13px] text-[color:var(--ink-2)]">
                {m?.title ?? line.key}
                <b className="font-data text-[16px] font-semibold tabular-nums text-neutral-900">{line.nodes.length}</b>
                {line.remaining !== line.nodes.length && <span className="text-[12px] text-[color:var(--ink-3)]">当前剩 {line.remaining}</span>}
              </span>
            );
          })}
        </div>
      </VSec>

      {/* ② 填初析 */}
      <VSec
        no={2}
        state={triaged ? "ok" : canEdit ? "cur" : "plain"}
        title="填初析"
        hint={
          canEdit ? (
            <>
              带 <span className="text-[color:var(--red-deep)]">*</span> 为必填，完成前要填齐
            </>
          ) : undefined
        }
      >
        {canEdit ? (
          <div className="mt-2">
            <TriageFields d={d} />
          </div>
        ) : (
          <TriageReadonly project={project} v={v} conclusion={conclusion} />
        )}
      </VSec>

      {/* ③ 指派项目经理 */}
      <VSec
        no={3}
        state={a.pms.length > 0 ? "ok" : "plain"}
        title="指派项目经理"
        last
        hint={a.pms.length > 0 ? undefined : "排在前的是主负责"}
        right={a.pms.length > 0 ? <span className="badge badge-blue">已指派 {a.pms.length} 名</span> : undefined}
      >
        {a.pms.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {a.pms.map((m) => (
              <MemberChip
                key={m.userId}
                name={m.displayName}
                role="pm"
                lead={project.leadPmId === m.userId}
                onMakeLead={canAssign ? () => void a.member({ userId: m.userId, role: "pm", action: "add", lead: true }, `已把主负责改为 ${m.displayName}`) : undefined}
                onRemove={canAssign ? () => void a.member({ userId: m.userId, role: "pm", action: "remove" }, `已移除 ${m.displayName}`) : undefined}
                disabled={a.busy}
              />
            ))}
          </div>
        )}
        {a.pms.length === 0 && (
          <p className={cn("mt-2 text-[13px]", canAssign ? "text-[color:var(--amber-deep)]" : "text-[color:var(--ink-3)]")}>
            {canAssign ? "选一到多名项目经理，点「指派」到岗；之后仍可增补、更换主负责。" : "项目经理待指派 · 完成初级分析后由项目管理办公室指派。"}
          </p>
        )}
        {canAssign && (
          <div className="mt-2 grid gap-2">
            <div className="relative min-w-0 flex-1">
              {/* value 恒为空：选完一个人就回到占位项，方便接着选下一位 */}
              <select
                value=""
                aria-label="选择项目经理"
                disabled={a.busy}
                onChange={(e) => a.addPick(e.target.value)}
                className="field !h-10 pr-9 disabled:opacity-50"
              >
                <option value="">{a.candidates.length ? (a.picked.length ? "继续选择项目经理…" : "选择项目经理…") : "没有可选的人"}</option>
                {a.candidates.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.displayName}
                    {u.jobRole === "pm" ? ` · ${JOB_ROLE_LABEL[u.jobRole]}` : ""}
                    {u.department ? ` · ${u.department}` : ""}
                  </option>
                ))}
              </select>
              <svg className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--ink-3)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 9.5l6 6 6-6" />
              </svg>
            </div>
            {a.picked.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[13px] text-[color:var(--ink-2)]">
                <span>待指派{a.pms.length === 0 ? "（排在前的是主负责）" : ""}</span>
                {a.picked.map((u) => (
                  <span key={u.id} className="tag-chip !h-[28px] !text-[12px]">
                    <Avatar name={u.displayName} size={18} />
                    {u.displayName}
                    {u.jobRole !== "pm" && <span className="ml-1 text-[12px] text-[color:var(--amber-deep)]">岗位不是项目经理</span>}
                    <button type="button" aria-label={`取消选择 ${u.displayName}`} disabled={a.busy} onClick={() => a.removePick(u.id)} className="ml-1 disabled:opacity-50">
                      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
                        <path d="M6 6l12 12M18 6 6 18" />
                      </svg>
                    </button>
                  </span>
                ))}
              </div>
            )}
            <p className="text-xs leading-relaxed text-[color:var(--ink-3)]">
              指派后项目进入「等项目经理核实」；项目经理到岗后自行分配业务经办。
              {!triaged && me.role === "admin" && " 管理员可以不做初级分析直接指派。"}
            </p>
          </div>
        )}
        {!canAssign && a.pms.length === 0 && v.can.triage === false && triaged && (
          <p className="mt-2 text-xs text-[color:var(--ink-3)]">等项目管理办公室指派项目经理；到岗后项目正式立项。</p>
        )}
        {onOpenMembers && (
          <div className="mt-2.5">
            <button type="button" onClick={onOpenMembers} className="text-xs font-medium text-[color:var(--tint)] hover:underline">
              <Users className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />
              管理项目成员
            </button>
          </div>
        )}
      </VSec>
    </TaskCard>
  );
}

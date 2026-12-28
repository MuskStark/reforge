"use client";

/**
 * CTO 的技术可行性评估（「技术可行性评估」环节）,2026-11-29 分析简化 v2:
 * 打开看到的是整份分析——逐节点的原因与怎么线上化（只读）、补充说明、给 CTO 的话；存在不互通或分行实施的节点时,
 * 逐节点给结论（衔接 / 可行性，没填齐不能通过）,没有时直接给总体意见并表决。结论可以先存草稿，最后表决。
 * 业务取舍由 PM 负责，最终由 PMO 终审；结论交回后由 PM 跟进实施上线。
 * 存量项目（升级前的技术点）仍按旧规则逐点下结论，沿用上一轮的入口保留。
 */

import { useState } from "react";
import { Hourglass, ListChecks, ScanSearch, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { AnalysisKind, FlowProcess, IntakeLineKey, IntakePoint, IntakeView, NodeRef, ProjectView, Verdict } from "@/lib/types";
import { INTAKE_LINES, MODE_LABEL, VERDICT_LABEL, VERDICT_NOTE_HINT, fmtDateTime } from "@/lib/labels";
import { analysisDraftsFrom, analysisKey, analysisProblems, analysisTargets, carryPrevious, draftProblems, draftsClean, draftsFrom, nodeMeta, nodeLabel, nodePlanOf, type VerdictDraft } from "@/lib/intake";
import { useAction } from "@/components/projects/intake-action";
import { ReasonsReadonly } from "@/components/projects/intake-solution";
import { AssessmentLines, PointList } from "@/components/projects/intake-solution";
import { SummaryItems } from "@/components/projects/intake-summary-items";
import { TaskCard, SubmitBar, VSec } from "@/components/projects/project-task";
import { Dialog, DialogActions, DialogHeader, Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const VERDICTS: Verdict[] = ["feasible", "conditional", "infeasible"];

type Decision = "approve" | "reject";

/**
 * 一轮评估的面板。调用方用 key={v.reviewId} 挂载：换了一轮就重新起步,
 * 逐节点结论的草稿从这一轮里我已经保存的结论开始。
 */
export function IntakeAssessment({ v, project, me, onSaved, ledgerMode }: { v: IntakeView; project: ProjectView; me: SessionUser; onSaved: () => Promise<void>; ledgerMode?: boolean }) {
  const reviewId = v.reviewId;
  const pending = v.reviewStatus === "pending";
  const canAssess = v.can.assess && pending;
  const targets = analysisTargets(v);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => analysisDraftsFrom(v, me.id));
  // 存量项目：升级前录的技术点仍按旧规则逐点下结论
  const legacy = v.points.length > 0;
  const [pointDrafts, setPointDrafts] = useState<Record<string, VerdictDraft>>(() => draftsFrom(v.points, me.id));
  const [ask, setAsk] = useState<Decision | null>(null);
  const { busy, run } = useAction(onSaved);

  const reviewerName = v.reviewerRole === "cto" ? "CTO" : "BH";
  const nodeProblems = analysisProblems(targets, drafts);
  const pointProblems = draftProblems(v.points, pointDrafts);
  const problems = [...nodeProblems, ...pointProblems];
  const clean = draftsClean(v.points, pointDrafts, me.id);
  const others = (kind: AnalysisKind, key: string) => v.analyses.filter((a) => a.kind === kind && a.nodeKey === key && a.userId !== me.id);

  const setNode = (kind: AnalysisKind, nodeKey: string, conclusion: string) =>
    setDrafts((d) => ({ ...d, [analysisKey(kind, nodeKey)]: conclusion }));

  /** 已经写了的逐节点结论，表决时整份带上 */
  const nodePayload = () => {
    const out: { kind: AnalysisKind; nodeKey: string; conclusion: string }[] = [];
    for (const n of targets.interop) {
      const c = drafts[analysisKey("interop", n.key)]?.trim();
      if (c) out.push({ kind: "interop", nodeKey: n.key, conclusion: c });
    }
    for (const n of targets.branch) {
      const c = drafts[analysisKey("branch", n.key)]?.trim();
      if (c) out.push({ kind: "branch", nodeKey: n.key, conclusion: c });
    }
    return out;
  };

  /** 存量技术点：已经选了结论的，连同说明 */
  const pointPayload = () =>
    v.points.flatMap((p) => {
      const d = pointDrafts[p.id];
      return d?.verdict ? [{ pointId: p.id, verdict: d.verdict, note: d.note.trim() }] : [];
    });

  const save = () =>
    run(
      "保存失败",
      () =>
        authFetch(`/api/reviews/${reviewId}/assessment`, {
          method: "PUT",
          body: JSON.stringify({ nodeAnalyses: nodePayload(), ...(legacy ? { points: pointPayload() } : {}) }),
        }),
      "结论已保存，可以稍后再表决",
    );

  const decide = async (decision: Decision, comment: string) => {
    let status = "";
    const ok = await run("表决失败", async () => {
      status = (
        await authFetch<{ status: string }>(`/api/reviews/${reviewId}/decide`, {
          method: "POST",
          body: JSON.stringify({ decision, comment, nodeAnalyses: nodePayload(), ...(legacy ? { points: pointPayload() } : {}) }),
        })
      ).status;
    });
    if (!ok) return;
    toast.success(decision === "approve" ? (ledgerMode ? "已通过，项目进入推进中" : "已通过，转 PMO 终审") : "已退回修改", {
      description:
        status === "approved"
          ? ledgerMode
            ? "每个问题节点的台账已建立，在「节点台账」里按节点推进"
            : "分析结论与总体意见会随方案带给 PMO;终审通过后由 PM 跟进实施上线"
          : status === "rejected"
            ? "已退回 PM 修改，PM 调整后重新提交"
            : "已记录你的表决，等待其他评审人",
    });
    setAsk(null);
  };

  const withdraw = () => run("撤回失败", () => authFetch(`/api/reviews/${reviewId}/withdraw`, { method: "POST" }), "已撤回评估，回到 PM 推进，可修改后重新提交");

  const reviewers = project.review?.reviewers ?? [];
  const voted = reviewers.filter((r) => r.decision !== "pending").length;

  return (
    <div className="grid gap-4">
      {/* PM 交付的分析：逐节点原因与怎么线上化（只读）+ 补充说明 + 给 CTO 的话 */}
      <section className="glass-card p-5">
        <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
          {v.gate || "技术可行性评估"}
          {v.round > 0 && <span className="badge badge-indigo !h-[20px] text-[11px]">第 {v.round} 轮</span>}
          <span className="badge badge-plain !h-[20px] text-[11px]">
            {reviewerName}
            {MODE_LABEL[v.mode]}
          </span>
        </h2>
        <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
          {ledgerMode
            ? "看整个方案的技术可行性：不互通的节点逐处给衔接结论，选了分行实施的节点给可行性结论。业务取舍由 PM 负责；你通过后项目即进入推进中，按节点台账推进。"
            : "看整个方案的技术可行性：不互通的节点逐处给衔接结论，选了分行实施的节点给可行性结论。业务取舍由 PM 负责，最终由 PMO 终审；结论交回后由 PM 跟进实施上线。"}
        </p>
        <div className="mt-3">
          <ReasonsReadonly v={v} />
        </div>
        {(v.summaryItems.some((s) => s.trim()) || project.review?.summary) && (
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
            {v.summaryItems.some((s) => s.trim()) && (
              <>
                <dt className="shrink-0 text-[color:var(--ink-2)]">补充说明</dt>
                <dd className="text-neutral-900">
                  <SummaryItems items={v.summaryItems} />
                </dd>
              </>
            )}
            {project.review?.summary && (
              <>
                <dt className="shrink-0 text-[color:var(--ink-2)]">PM 给 CTO 的话</dt>
                <dd className="whitespace-pre-wrap text-neutral-900">{project.review.summary}</dd>
              </>
            )}
          </dl>
        )}
      </section>

      {/* 逐节点分析：只在不互通或分行实施节点存在时出现 */}
      {(targets.interop.length > 0 || targets.branch.length > 0) && (
        <section className="glass-card p-5">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
            逐节点分析
            <span className="text-[11px] font-normal text-[color:var(--red-deep)]">*</span>
            <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">结论交回后由 PM 跟进上线</span>
          </h2>
          <NodeAnalysisGroup
            v={v}
            kind="interop"
            title="系统不互通 · 衔接结论"
            nodes={targets.interop}
            canAssess={canAssess}
            busy={busy}
            drafts={drafts}
            others={others}
            onDraft={setNode}
            onSaved={onSaved}
          />
          <NodeAnalysisGroup
            v={v}
            kind="branch"
            title="分行实施 · 可行性结论"
            nodes={targets.branch}
            canAssess={canAssess}
            busy={busy}
            drafts={drafts}
            others={others}
            onDraft={setNode}
            onSaved={onSaved}
          />
        </section>
      )}

      {/* 存量项目的技术点：按旧规则逐点下结论 */}
      {legacy && (
        <section className="glass-card p-5">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
            技术点（存量）
            <span className="badge badge-plain !h-[20px] text-[11px]">升级前录入 · 逐点下结论</span>
          </h2>
          <PointList
            points={v.points}
            emptyHint="这个方案没有需要逐项评估的技术点，请给总体结论（通过或退回）。"
            renderExtra={(p) => {
              const d = pointDrafts[p.id] ?? { verdict: "" as Verdict | "", note: "" };
              const othersPts = p.assessments.filter((a) => a.userId !== me.id);
              return (
                <div className="mt-2">
                  <AssessmentLines assessments={othersPts} />
                  {canAssess ? (
                    <div className="rounded-2xl bg-white/60 p-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-medium text-neutral-900">你的结论</span>
                        <div className="seg seg-mini" role="group" aria-label={`「${p.title}」的结论`}>
                          {VERDICTS.map((val) => (
                            <button key={val} type="button" disabled={busy} className={cn(d.verdict === val && "on")} onClick={() => setPointDrafts((s) => ({ ...s, [p.id]: { verdict: val, note: d.note } }))}>
                              {VERDICT_LABEL[val]}
                            </button>
                          ))}
                        </div>
                      </div>
                      <Textarea
                        aria-label={`「${p.title}」的说明`}
                        value={d.note}
                        disabled={!d.verdict || busy}
                        onChange={(e) => setPointDrafts((s) => ({ ...s, [p.id]: { verdict: (d.verdict || "") as Verdict, note: e.target.value } }))}
                        placeholder={d.verdict ? VERDICT_NOTE_HINT[d.verdict] : "选定结论后填写说明"}
                        className={cn("mt-2 min-h-[48px] !text-[13px]", d.verdict !== "feasible" && !!d.verdict && !d.note.trim() && "!shadow-[inset_0_0_0_1.5px_var(--amber)]")}
                      />
                    </div>
                  ) : (
                    p.assessments.length === 0 && <p className="text-[11px] text-[color:var(--ink-3)]">还没有结论</p>
                  )}
                </div>
              );
            }}
          />
          {canAssess && v.points.some((p) => !pointDrafts[p.id]?.verdict && !!p.prevAssessments?.some((a) => a.userId === me.id && a.verdict)) && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const next = carryPrevious(v.points, pointDrafts, me.id);
                setPointDrafts(next.drafts);
                toast.success(`已沿用上一轮的 ${next.added} 条结论`, { description: "请重点看方案变过的技术点，确认后再表决" });
              }}
              className="btn btn-glass mt-2 !h-9 disabled:opacity-50"
              title="把上一轮我给过的结论抄到还没评的技术点上"
            >
              沿用上一轮结论
            </button>
          )}
        </section>
      )}

      {/* 我的表决：还不能通过的原因、保存与表决 */}
      {canAssess && (
        <section className="rounded-[22px] bg-[linear-gradient(180deg,rgba(240,240,255,0.5),rgba(255,255,255,0.45))] p-4 shadow-[inset_0_0_0_0.5px_rgba(88,86,214,0.25)]">
          <h3 className="text-[16px] font-bold text-[color:var(--indigo-deep)]">总体意见</h3>
          {problems.length > 0 ? (
            <ul className="mt-2.5 grid gap-1">
              {problems.map((s) => (
                <li key={s} className="text-xs leading-relaxed text-[color:var(--amber-deep)]">
                  {s}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
              {targets.interop.length + targets.branch.length > 0 ? "逐节点结论已齐，衔接不了或分行落地有困难的节点可以在总体意见里写明替代思路。" : "没有需要逐节点分析的对象，总体意见写完即可表决。"}
            </p>
          )}
          <div className="mt-1 flex flex-wrap gap-2.5">
            <button type="button" disabled={busy || (!clean && legacy)} onClick={() => void save()} className="btn btn-glass !h-10 disabled:opacity-50">
              保存结论
            </button>
            <button type="button" disabled={busy} onClick={() => setAsk("reject")} className="btn btn-glass !h-10 text-[color:var(--red-deep)] disabled:opacity-50">
              退回修改
            </button>
            <button type="button" disabled={busy || problems.length > 0} onClick={() => setAsk("approve")} className="btn btn-primary ml-auto !h-10 disabled:opacity-50">
              {ledgerMode ? "通过 · 进入推进中" : "通过 · 转 PMO 终审"}
            </button>
          </div>
        </section>
      )}

      {/* 评审人与表决进展 */}
      <section className="glass-card p-5">
        <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
          评审人
          {pending && <span className="badge badge-plain ml-auto !h-[20px] font-data text-[11px]">已表决 {voted}/{reviewers.length}</span>}
        </h2>
        <ul className="mt-3 grid gap-2">
          {reviewers.map((r) => (
            <li key={r.userId} className="flex items-center gap-2.5 rounded-xl bg-white/60 px-3 py-2 text-[13px]">
              <span className="font-semibold text-neutral-900">{r.displayName || r.username || "系统管理员"}</span>
              <span className={cn("badge ml-auto !h-[20px] text-[11px]", r.decision === "approve" && "badge-ok", r.decision === "reject" && "badge-warn", r.decision === "pending" && "badge-plain")}>
                {r.decision === "approve" ? "通过" : r.decision === "reject" ? "驳回" : "待表决"}
              </span>
            </li>
          ))}
          {reviewers.length === 0 && <li className="text-[13px] text-[color:var(--ink-2)]">这一轮没有登记评审人。</li>}
        </ul>
        {!canAssess && pending && <p className="mt-3 text-[13px] text-[color:var(--ink-2)]">等待{reviewerName}逐节点分析并表决。{ledgerMode ? "通过后项目即进入推进中。" : "通过后还要经 PMO 终审。"}</p>}
        {pending && (
          <p className="mt-2 text-xs text-[color:var(--ink-3)]">
            {v.mode === "any" ? "或签：首位表决人决定，通过即过、驳回即驳回。" : "会签：需全部评审人通过，任一驳回即驳回。"}
          </p>
        )}
      </section>

      {/* 待决时 PM / CTO / 管理员可以撤回，回去改方案 */}
      {pending && project.can.manage && (
        <button type="button" disabled={busy} onClick={() => void withdraw()} className="inline-flex items-center gap-1.5 px-1 text-xs font-medium text-[color:var(--ink-2)] hover:text-[color:var(--red-deep)] disabled:opacity-50">
          <Undo2 className="h-3.5 w-3.5" aria-hidden="true" /> 撤回本轮评估
        </button>
      )}

      {ask && (
        <DecideDialog
          key={ask}
          kind={ask}
          busy={busy}
          problems={problems}
          ledgerMode={ledgerMode}
          onClose={() => setAsk(null)}
          onDecide={(d, c) => void decide(d, c)}
        />
      )}
    </div>
  );
}

/** 一组逐节点结论：每处一行（节点胶囊 + 说明 + 输入框）;不互通的带「A ← B」衔接方向，分行实施的琥珀底 */
function NodeAnalysisGroup({
  v,
  kind,
  title,
  nodes,
  canAssess,
  busy,
  drafts,
  others,
  onDraft,
  onSaved,
}: {
  v: IntakeView;
  kind: AnalysisKind;
  title: string;
  nodes: NodeRef[];
  canAssess: boolean;
  busy: boolean;
  drafts: Record<string, string>;
  others: (kind: AnalysisKind, key: string) => { userId: string; userName: string; conclusion: string }[];
  onDraft: (kind: AnalysisKind, nodeKey: string, conclusion: string) => void;
  onSaved: () => Promise<void>;
}) {
  const { run } = useAction(onSaved);
  if (nodes.length === 0) return null;
  const branch = kind === "branch";
  return (
    <div className="mt-3.5">
      <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
        {title}
        <span className="text-[11px] font-normal text-[color:var(--ink-3)]">{nodes.length} 处 · 必填</span>
      </p>
      <div className="mt-1.5 grid gap-1.5">
        {nodes.map((n) => {
          const key = analysisKey(kind, n.key);
          const saved = others(kind, n.key);
          const saveDraft = (conclusion: string) =>
            run("保存失败", () =>
              authFetch(`/api/reviews/${v.reviewId}/assessment`, { method: "PUT", body: JSON.stringify({ nodeAnalyses: [{ kind, nodeKey: n.key, conclusion }] }) }),
            );
          return (
            <div
              key={n.key}
              className={cn(
                "rounded-xl px-2.5 py-2",
                branch ? "bg-[color:var(--amber-soft)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.3)]" : "bg-white/55",
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <NodeChipInline node={n} branch={branch} />
                {saved.map((a) => (
                  <span key={a.userId} className="rounded-full bg-white/80 px-2 py-0.5 text-[11px] text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.06)]" title={a.conclusion}>
                    {a.userName} 已给结论
                  </span>
                ))}
              </div>
              {/* PM 写的「这个节点怎么线上化」：评估人先看方案再下结论 */}
              <p className="mt-1.5 flex flex-wrap gap-x-2 text-[12.5px] leading-relaxed">
                <span className="shrink-0 font-medium text-[color:var(--tint-deep)]">怎么线上化</span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-neutral-900">{(nodePlanOf(v, n.key)?.plan ?? "").trim() || "—"}</span>
              </p>
              {canAssess ? (
                <Textarea
                  aria-label={`「${nodeLabel(n)}」的${branch ? "可行性结论" : "衔接结论"}`}
                  value={drafts[key] ?? ""}
                  disabled={busy}
                  onChange={(e) => onDraft(kind, n.key, e.target.value)}
                  onBlur={() => {
                    const c = drafts[key] ?? "";
                    if (c.trim()) void saveDraft(c);
                  }}
                  placeholder={branch ? "这个节点在各分行怎么落地?可行性如何" : "两个系统怎么衔接?接口、时效与责任方"}
                  className="mt-1.5 min-h-[48px] !text-[12.5px]"
                />
              ) : (
                <p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-relaxed text-neutral-900">
                  {(drafts[key] ?? "").trim() || (saved.length > 0 ? saved.map((a) => `${a.userName}:${a.conclusion}`).join(";") : "还没有结论")}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 逐节点结论行里的节点胶囊：不互通的带「A ← B」衔接方向，分行实施的琥珀字 */
function NodeChipInline({ node, branch }: { node: NodeRef; branch: boolean }) {
  return (
    <span
      title={nodeMeta(node) || undefined}
      className={cn(
        "inline-flex h-[27px] max-w-full items-center gap-1.5 rounded-full bg-white/85 pl-1 pr-2.5 text-[12.5px] font-medium shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.07),0_1px_3px_-1px_rgba(23,42,80,0.12)]",
        branch ? "text-[color:var(--amber-deep)]" : "text-neutral-900",
      )}
    >
      <span className="grid h-[19px] w-[19px] shrink-0 place-items-center rounded-full bg-[rgba(120,120,128,0.12)] text-[10.5px] font-bold tabular-nums text-[color:var(--ink-2)]">
        {node.step}
      </span>
      <span className="min-w-0 truncate">{nodeLabel(node)}</span>
      {node.from && (
        <span className="shrink-0 border-l border-[color:var(--sep)] pl-1.5 text-[11px] text-[color:var(--ink-2)]">
          {node.system || "—"} ← {node.from}
        </span>
      )}
    </span>
  );
}

/** 表决前的确认：退回必须写意见；通过说明结论与意见随方案带给 PMO(台账模式通过即进入推进中） */
function DecideDialog({
  kind,
  busy,
  problems,
  ledgerMode,
  onClose,
  onDecide,
}: {
  kind: Decision;
  busy: boolean;
  problems: string[];
  ledgerMode?: boolean;
  onClose: () => void;
  onDecide: (decision: Decision, comment: string) => void;
}) {
  const [comment, setComment] = useState("");
  const reject = kind === "reject";
  return (
    <Dialog onClose={onClose} labelledBy="decide-title">
      <DialogHeader
        id="decide-title"
        tone={reject ? "amber" : "indigo"}
        title={reject ? "退回修改" : ledgerMode ? "通过 · 进入推进中" : "通过 · 转 PMO 终审"}
        subtitle={
          reject
            ? "退回后回到 PM 分析，PM 修改后重新提交。请写明退回原因。"
            : ledgerMode
              ? "通过后项目进入推进中：改状态、盯结束日都在「节点台账」里。"
              : "通过后不直接进入下一阶段：分析结论与总体意见随方案交 PMO 终审，终审通过后由 PM 跟进实施上线。"
        }
        onClose={onClose}
      />
      {!reject && problems.length > 0 && (
        <ul className="mt-3 grid gap-1 rounded-2xl bg-[color:var(--amber-soft)] px-3.5 py-2.5">
          {problems.map((s) => (
            <li key={s} className="text-xs leading-relaxed text-[color:var(--amber-deep)]">
              {s}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4">
        <Field label={reject ? "退回原因" : "总体意见"} required={reject} hint={reject ? undefined : "选填；衔接不了的节点请写明替代思路"}>
          <Textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder={reject ? "如：衔接时效满足不了报销时效，请与业务确认后再提" : "如：两处衔接均可落地，费控写入接口需列入下季度排期"} className="min-h-[76px] !text-[13px]" />
        </Field>
      </div>
      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          取消
        </button>
        <button type="button" disabled={busy || (reject && !comment.trim())} onClick={() => onDecide(kind, comment.trim())} className={cn("btn", reject ? "btn-glass text-[color:var(--red-deep)]" : "btn-primary", "disabled:opacity-50")}>
          {reject ? "确认退回" : "确认通过"}
        </button>
      </DialogActions>
    </Dialog>
  );
}

/* ============================================================
   方案 A 任务卡 · 科技经办评估（a-assess)
   科技经办：提交摘要 → 逐节点一行（只读的原因 / 方案 / 结束日 + 一句可行性结论）→ 总体意见 → 评审人一行;
   底部固定操作栏：还差 N 个节点的结论 + 退回修改 / 通过，进入推进。
   PM 一方与旁观者：安静的等待卡（科技经办评估期间改流程图会撤回评估、回到初步分析——按新规则写）。
   存量项目（升级前的技术点）不在这里，老外壳照旧。
   ============================================================ */

/** 评估卡里的分组小标题 */
function BlkAssess({ title, count, children }: { title: string; count?: string; children: React.ReactNode }) {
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

/** 节点在推进线里的主类别（给行上的小标签用） */
function assessCatOf(v: Pick<IntakeView, "asIs">, key: string): IntakeLineKey | "" {
  for (const k of ["offline", "mobile", "interop"] as IntakeLineKey[]) {
    if (v.asIs[k].some((n) => n.key === key)) return k;
  }
  return "";
}

const assessCatMeta = (key: string) => {
  const m = INTAKE_LINES.find((l) => l.key === key);
  return m ?? { soft: "var(--fill)", deep: "var(--ink-2)" };
};

export function AssessTaskCard({
  v,
  project,
  me,
  process,
  onSaved,
}: {
  v: IntakeView;
  project: ProjectView;
  me: SessionUser;
  /** 当前工作副本的流程定义（分行自定义节点的显示名回查用） */
  process: FlowProcess | null;
  onSaved: () => Promise<void>;
}) {
  const reviewId = v.reviewId;
  const pending = v.reviewStatus === "pending";
  const canAssess = v.can.assess && pending;
  const targets = analysisTargets(v);
  void process;
  const [drafts, setDrafts] = useState<Record<string, string>>(() => analysisDraftsFrom(v, me.id));
  const [ask, setAsk] = useState<Decision | null>(null);
  const [overall, setOverall] = useState("");
  const { busy, run } = useAction(onSaved);

  const nodeCount = targets.interop.length + targets.branch.length;
  const customNodes = v.branch?.customNodes ?? [];
  const review = project.review;
  const reviewers = review?.reviewers ?? [];
  const voted = reviewers.filter((r) => r.decision !== "pending").length;
  const reviewerNames = reviewers.map((r) => r.displayName || r.username || "").filter(Boolean);
  const iAmSubmitter = project.can.manage || project.members.some((m) => m.role === "pm" && m.userId === me.id);
  const modeText = v.mode === "any" ? "首位表决人决定：通过即过、退回即退回" : "会签：需全部评审人通过，任一驳回即驳回";

  const problems = analysisProblems(targets, drafts);
  const others = (kind: AnalysisKind, key: string) => v.analyses.filter((a) => a.kind === kind && a.nodeKey === key && a.userId !== me.id);

  const setNode = (kind: AnalysisKind, nodeKey: string, conclusion: string) =>
    setDrafts((d) => ({ ...d, [analysisKey(kind, nodeKey)]: conclusion }));

  /** 已经写了的逐节点结论，表决时整份带上 */
  const nodePayload = () => {
    const out: { kind: AnalysisKind; nodeKey: string; conclusion: string }[] = [];
    for (const n of targets.interop) {
      const c = drafts[analysisKey("interop", n.key)]?.trim();
      if (c) out.push({ kind: "interop", nodeKey: n.key, conclusion: c });
    }
    for (const n of targets.branch) {
      const c = drafts[analysisKey("branch", n.key)]?.trim();
      if (c) out.push({ kind: "branch", nodeKey: n.key, conclusion: c });
    }
    return out;
  };

  const save = () =>
    run(
      "保存失败",
      () => authFetch(`/api/reviews/${reviewId}/assessment`, { method: "PUT", body: JSON.stringify({ nodeAnalyses: nodePayload() }) }),
      "结论已保存，可以稍后再表决",
    );

  const decide = async (decision: Decision, comment: string) => {
    let status = "";
    const ok = await run("表决失败", async () => {
      status = (
        await authFetch<{ status: string }>(`/api/reviews/${reviewId}/decide`, {
          method: "POST",
          body: JSON.stringify({ decision, comment, nodeAnalyses: nodePayload() }),
        })
      ).status;
    });
    if (!ok) return;
    toast.success(decision === "approve" ? "已通过，项目进入推进中" : "已退回修改", {
      description:
        status === "approved"
          ? "已进入节点台账"
          : status === "rejected"
            ? "项目经理调整后重新提交"
            : "已记录你的表决，等待其他评审人",
    });
    setAsk(null);
  };

  const withdraw = () => run("撤回失败", () => authFetch(`/api/reviews/${reviewId}/withdraw`, { method: "POST" }), "已撤回评估，回到初步分析");

  /** 提交摘要：提交人 · 时间 · 节点数（含几个分行自定义） */
  const sumbox = (
    <div className="rounded-2xl bg-white/60 px-4 py-3 text-[13px] leading-relaxed shadow-[inset_0_0_0_1px_var(--sep)]">
      <p className="text-neutral-900">
        提交人 <b className="font-semibold">{review?.submittedByName || project.leadPmName || "项目经理"}</b>
        {review?.submittedAt && (
          <>
            {" "}· <span className="font-data">{fmtDateTime(review.submittedAt)}</span>
          </>
        )}
        {" "}· <b className="font-semibold">{nodeCount} 个节点</b>
        {customNodes.length > 0 && (
          <>
            ，其中 <b className="font-semibold" style={{ color: "var(--amber-deep)" }}>{customNodes.length} 个</b>分行自定义
          </>
        )}
      </p>
    </div>
  );

  /** 一行节点：名称 + 类别、只读的原因 / 怎么线上化 / 结束日，以及可行性结论（可评时输入，否则展示） */
  const nodeRow = (kind: AnalysisKind, n: NodeRef, idx: number) => {
    const key = analysisKey(kind, n.key);
    const plan = nodePlanOf(v, n.key);
    const saved = others(kind, n.key);
    const isCustom = customNodes.some((c) => c.key === n.key);
    const cat = assessCatOf(v, n.key);
    const saveDraft = (conclusion: string) =>
      run("保存失败", () =>
        authFetch(`/api/reviews/${v.reviewId}/assessment`, { method: "PUT", body: JSON.stringify({ nodeAnalyses: [{ kind, nodeKey: n.key, conclusion }] }) }),
      );
    return (
      <div
        key={`${kind}:${n.key}`}
        className={cn(
          "rounded-2xl px-4 py-3",
          kind === "branch" ? "bg-[color:var(--amber-soft)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.3)]" : "bg-white/55 shadow-[inset_0_0_0_1px_var(--sep)]",
        )}
      >
        <p className="flex flex-wrap items-center gap-2 text-[14px] font-semibold text-neutral-900">
          <span className="font-data text-[13px] font-normal text-[color:var(--ink-2)]">{idx + 1}</span>
          {nodeLabel(n)}
          {cat && (
            <span className="badge !px-2" style={{ background: assessCatMeta(cat).soft, color: assessCatMeta(cat).deep }}>
              {cat === "offline" ? "线下" : cat === "mobile" ? "移动端" : "不互通"}
            </span>
          )}
          {isCustom && (
            <span className="badge !px-2" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
              分行自定义
            </span>
          )}
          {saved.map((a) => (
            <span key={a.userId} className="rounded-full bg-white/80 px-2 py-0.5 text-[12px] font-normal text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.06)]" title={a.conclusion}>
              {a.userName} 已给结论
            </span>
          ))}
        </p>
        <div className="mt-1.5 grid gap-1 text-[13px] leading-relaxed">
          {(plan?.reason ?? "").trim() && (
            <p className="flex flex-wrap gap-x-2">
              <span className="shrink-0 text-[color:var(--red-deep)]">原因</span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-neutral-900">{plan?.reason}</span>
            </p>
          )}
          <p className="flex flex-wrap gap-x-2">
            <span className="shrink-0 font-medium text-[color:var(--tint-deep)]">怎么线上化</span>
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-neutral-900">{(plan?.plan ?? "").trim() || "—"}</span>
          </p>
          {plan?.dueDate && (
            <p className="flex flex-wrap gap-x-2">
              <span className="shrink-0 text-[color:var(--ink-3)]">结束日</span>
              <span className="font-data font-medium tabular-nums text-neutral-900">{plan.dueDate}</span>
            </p>
          )}
        </div>
        {canAssess ? (
          <div className="mt-2">
            <label className="mb-1 block text-[12px] font-medium text-[color:var(--ink-2)]">
              可行性结论<span className="ml-0.5 text-[color:var(--red-deep)]">*</span>
            </label>
            <input
              value={drafts[key] ?? ""}
              disabled={busy}
              onChange={(e) => setNode(kind, n.key, e.target.value)}
              onBlur={() => {
                const c = drafts[key] ?? "";
                if (c.trim()) void saveDraft(c);
              }}
              placeholder={kind === "branch" ? "这个节点可行性如何？一句话结论" : "两个系统怎么衔接？一句话结论"}
              aria-label={`「${nodeLabel(n)}」的${kind === "branch" ? "可行性" : "衔接"}结论`}
              className="field !h-9 !text-[13px]"
            />
          </div>
        ) : (
          (drafts[key] ?? "").trim() && (
            <p className="mt-1.5 flex flex-wrap gap-x-2 text-[13px] leading-relaxed">
              <span className="shrink-0 text-[color:var(--tint-deep)]">结论</span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap text-neutral-900">{drafts[key]}</span>
            </p>
          )
        )}
      </div>
    );
  };

  const rowsAll = [...targets.interop.map((n) => ({ kind: "interop" as AnalysisKind, n })), ...targets.branch.map((n) => ({ kind: "branch" as AnalysisKind, n }))];

  // ---- PM 一方 / 旁观者：安静的等待卡 ----
  if (!canAssess) {
    return (
      <TaskCard icon={<Hourglass />} title="初步分析已提交，等科技经办评估">
        <div className="nf-notice mt-3 flex items-center gap-3 rounded-xl bg-white/55 shadow-[inset_0_0_0_1px_var(--sep)]">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[color:var(--indigo-soft)] text-[color:var(--indigo-deep)]">
            <ScanSearch className="h-5 w-5" aria-hidden="true" />
          </span>
          <span className="min-w-0">
            <b className="block text-[14px] font-semibold text-neutral-900">等科技经办逐节点给可行性结论</b>
            <span className="mt-0.5 block text-[13px] leading-relaxed text-[color:var(--ink-2)]">
              通过即进入节点台账；有问题的节点会点名退回。
              {iAmSubmitter && pending && <>评估期间<b>修改流程图会撤回这次评估</b>。</>}
            </span>
          </span>
        </div>
        {reviewers.length > 0 && (
          <div className="nf-inset pb-2 pt-3">
            <BlkAssess title="评审人" count={pending ? `已表决 ${voted}/${reviewers.length}` : undefined}>
              <p className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">
                {reviewerNames.join(" · ") || "—"}
                <span className="ml-2 text-[12px] text-[color:var(--ink-3)]">{modeText}</span>
              </p>
            </BlkAssess>
          </div>
        )}
        {pending && project.can.manage && (
          <div className="nf-inset pb-5 pt-2">
            <button type="button" disabled={busy} onClick={() => void withdraw()} className="inline-flex items-center gap-1.5 text-xs font-medium text-[color:var(--ink-2)] hover:text-[color:var(--red-deep)] disabled:opacity-50">
              <Undo2 className="h-3.5 w-3.5" aria-hidden="true" /> 撤回本轮评估，回初步分析
            </button>
          </div>
        )}
      </TaskCard>
    );
  }

  // ---- 科技经办（或可评估的人）:评估这份初步分析 ----
  return (
    <>
      <TaskCard
        icon={<ListChecks />}
        title="评估这份初步分析"
        help="逐个节点写一句可行性结论，都写了才能通过。"
        bar={
          <SubmitBar
            tone={problems.length > 0 ? "amber" : "ok"}
            text={problems.length > 0 ? `还差 ${problems.length} 个节点的结论` : "逐节点结论已齐，可以表决"}
            sub={problems.length > 0 ? problems[0] : "走不通的节点退回重写；通过后进入节点台账。"}
            actions={
              <>
                <button type="button" disabled={busy} onClick={() => void save()} className="btn btn-glass !h-10 !px-4 text-[13px] disabled:opacity-50">
                  保存结论
                </button>
                <button type="button" disabled={busy} onClick={() => setAsk("reject")} className="btn btn-glass !h-10 !px-4 text-[13px] text-[color:var(--red-deep)] disabled:opacity-50">
                  退回修改
                </button>
                <button type="button" disabled={busy || problems.length > 0} onClick={() => setAsk("approve")} className="btn btn-primary !h-11 !px-5 disabled:opacity-50">
                  通过，进入推进
                </button>
              </>
            }
          />
        }
      >
        <div className="nf-inset pt-3">{sumbox}</div>

        {/* 逐个节点：结论 */}
        <VSec
          no={1}
          state="cur"
          title="逐个节点：结论"
          hint="只补一句可行性结论"
          right={
            <span className={cn("badge", problems.length > 0 ? "badge-amber" : "badge-ok")}>
              {Math.max(nodeCount - problems.length, 0)} / {nodeCount} 已写
            </span>
          }
        >
          <div className="mt-2.5 grid gap-2">
            {rowsAll.map(({ kind, n }, idx) => nodeRow(kind, n, idx))}
            {rowsAll.length === 0 && <p className="text-[13px] text-[color:var(--ink-2)]">这一单没有需要逐节点给结论的对象，总体意见写完即可表决。</p>}
          </div>
        </VSec>

        {/* 总体意见 */}
        <VSec no={2} title="总体意见" last hint="选填">
          <Textarea value={overall} onChange={(e) => setOverall(e.target.value)} placeholder="补充说明" aria-label="总体意见" className="mt-1.5 min-h-[64px] !text-[13px]" />
        </VSec>
      </TaskCard>

      {ask && <DecideDialog key={ask} kind={ask} busy={busy} problems={problems} ledgerMode onClose={() => setAsk(null)} onDecide={(d, c) => void decide(d, c)} />}
    </>
  );
}

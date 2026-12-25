"use client";

/**
 * 新流程(2026-12-25 起)的两个专属面板:
 *   BranchCard  PM 核实流程——看流程图,把分行自定义的节点逐个标出来并各写一句原因,
 *               然后二选一定线:「有分行自定义节点,转给科技经办」/「没有,去提交流程优化」。
 *               已定线且还能改线(canDecide)时收成一条结论条 + 「改线」入口。
 *   MotionCard  流程优化线——顶部提示去另一个系统提动议;没登记时是登记表单,
 *               登记后显示动议信息、三步状态、进度时间线与「上报进度」;7 天没新进度给「已 N 天没上报」。
 *               动议上报完成后等 PMO 最终确认(PMO 通过 / 退回,退回回到「优化中」);PMO 与其他角色只读。
 * 节点键的算法与键→节点的回显在 lib/intake.ts(flowStepKey / verifyNodes),与服务端同一份规则。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { motion } from "motion/react";
import { FileSignature, ListChecks, RefreshCw, Workflow } from "lucide-react";
import { toast } from "sonner";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { FlowProcess, FlowStep, IntakeView, MotionStatus, MotionView, ProjectView } from "@/lib/types";
import { MOTION_STATUS_LABEL, fmtDate, fmtDateTime, todayISO } from "@/lib/labels";
import { flowStepKey, verifyNodeLabel, verifyNodeOf, verifyNodes } from "@/lib/intake";
import { DUR, EASE_OUT, FADE_RISE, SCALE_FADE } from "@/lib/motion";
import { fetchMotion, postMotionProgress, putBranch, putMotion, useAction } from "@/components/projects/intake-action";
import { FlowGraph } from "@/components/flow-graph";
import { Dialog, DialogActions, DialogHeader, Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/** 一条已标(或正在标)的分行自定义节点:键 + 原因;名字与序号在渲染时从流程定义回查 */
interface MarkRow {
  key: string;
  reason: string;
}

/** 本地标记 ↔ 流程图高亮:只有主干节点(m: 键,普通步骤与判断)画在图上、能挂角标;
 *  会签子步骤与分支步骤只在图下方的清单里,不需要步骤 id。键的算法见 lib/intake.ts */
function markedStepIds(steps: FlowStep[], keys: string[]): string[] {
  const wanted = new Set(keys);
  const out: string[] = [];
  steps.forEach((s, i) => {
    // 会签主干不是节点(子步骤逐个算),图上的会签容器不挂角标
    if (s.countersign) return;
    if (wanted.has(flowStepKey(steps, i)) && s.id) out.push(s.id);
  });
  return out;
}

/* ============================================================
   BranchCard · PM 核实流程(定线 / 改线)
   ============================================================ */

export function BranchCard({
  v,
  project,
  process,
  onSaved,
  /** verify = 核实环节,编辑器整卡展开;strip = 已定线后的结论条(有改线权限时展开编辑) */
  mode,
}: {
  v: IntakeView;
  project: ProjectView;
  process: FlowProcess | null;
  onSaved: () => Promise<void>;
  mode: "verify" | "strip";
}) {
  const branch = v.branch;
  const decided = !!branch?.decided;
  // 核实环节的首次判断:后端的 branch.canDecide 只在这个环节为 true
  const canDecide = !!branch?.canDecide && project.status === "active";
  // 改线(再判一次)在分析提交之前都可行:PUT /branch 的门是「项目在进行、停在分析、评审还没提交」,
  // branch.canDecide 到了 advance / motion 会变 false,所以这里按环节与身份自行判断(服务端仍有同一道闸)
  const mayDecide = project.can.isPM || project.can.isManager || project.can.isPMO || project.can.isAdmin;
  const canRebranch =
    decided && mayDecide && project.status === "active" && project.completionStatus !== "pending" && (v.phase === "advance" || v.phase === "motion");
  const steps = process?.steps ?? [];
  const [editing, setEditing] = useState(mode === "verify");
  // 本地标记:从后端已存的结论起步(改线时原样带回来),点流程图 / 勾清单增删,输入框写原因
  const [marks, setMarks] = useState<MarkRow[]>(() => (branch?.customNodes ?? []).map((n) => ({ key: n.key, reason: n.reason })));
  const [motionAsk, setMotionAsk] = useState(false);
  const { busy, run } = useAction(onSaved);

  // 后端存的名字(库里只存键,读取时按流程图填 name;键在当前图上找不到时拿它兜底显示)
  const savedNames = useMemo(() => new Map((branch?.customNodes ?? []).map((n) => [n.key, n.name ?? ""])), [branch?.customNodes]);
  // 会签子步骤与判断分支里的步骤:流程图画不出,在图下方的清单里逐个勾选
  const subNodes = useMemo(() => verifyNodes(steps).filter((n) => n.sub), [steps]);

  // 后端的结论变了(定线 / 改线成功后的刷新):同步进来,免得本地旧数据盖掉
  useEffect(() => {
    if (!editing || (!canDecide && !canRebranch)) return;
    setMarks((branch?.customNodes ?? []).map((n) => ({ key: n.key, reason: n.reason })));
    // 只跟着后端结论走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branch?.decided, branch?.value]);

  const stepIds = useMemo(() => markedStepIds(steps, marks.map((m) => m.key)), [steps, marks]);
  const missingReason = marks.filter((m) => !m.reason.trim()).length;
  const lineLabel = branch?.value === "custom" ? "含分行自定义节点 · 转科技经办线" : branch?.value === "motion" ? "不包含 · 流程优化线" : "";

  /** 标上 / 取消一个键(流程图点选与清单勾选共用);取消时连原因一起清 */
  const toggleKey = (key: string) => {
    if (busy || !key) return;
    setMarks((prev) => (prev.some((m) => m.key === key) ? prev.filter((m) => m.key !== key) : [...prev, { key, reason: "" }]));
  };

  /** 点流程图上的主干节点(普通步骤与判断):没标的标上,已标的取消。
   *  会签容器点了不算——会签按有名字的子步骤逐个算,在图下方的清单里勾 */
  const toggle = (stepId: string | null) => {
    if (!stepId || busy) return;
    const idx = steps.findIndex((s) => s.id === stepId);
    if (idx < 0) return;
    if (steps[idx].countersign) return;
    toggleKey(flowStepKey(steps, idx));
  };

  const decideCustom = async () => {
    const ok = await run("定线没成功", () => putBranch(project.id, "custom", marks.map((m) => ({ key: m.key, reason: m.reason.trim() }))));
    if (ok) {
      setEditing(false);
      toast.success("已定线:转给科技经办", { description: "整条流程按分行实施;接下来写初步分析(原因 → 怎么线上化 + 结束日),提交后由 CTO 评估。" });
    }
  };

  const decideMotion = async () => {
    const ok = await run("定线没成功", () => putBranch(project.id, "motion", []));
    if (ok) {
      setEditing(false);
      toast.success("已定线:流程优化", { description: "请到「流程优化动议」系统提交流程优化动议;回来在这里登记并持续上报进度。" });
    }
  };

  const needMark = marks.length === 0;
  const customHint = needMark
    ? "先在流程图上点选至少 1 个分行自定义的节点"
    : missingReason > 0
      ? `还差 ${missingReason} 个节点的原因(必填)`
      : "";
  // 主按钮从禁用变为可用的那一次:透明度 + 1px 上移轻提示(240ms),不循环。
  // key 在可用/不可用之间切换时重挂——变为可用才播,变回不可用直接到位。
  // 注意 key 必须直接写在 JSX 上,不能放进展开的对象里(React 会报 key 被展开的警告)
  const customReady = !needMark && missingReason === 0;
  const enableHint = (ready: boolean) => ({
    initial: ready ? { opacity: 0.55, y: 1 } : false,
    animate: { opacity: 1, y: 0 },
    transition: { duration: DUR.base, ease: EASE_OUT },
  });

  const editor = (
    <div className="grid gap-3">
      <p className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">
        逐个看流程图:<b className="text-neutral-900">分行自己定做法、总行系统覆盖不到的节点</b>就是分行自定义节点。
        主干上的步骤与判断在图上点一下标成「分行自定义」;会签里的子步骤、判断各情况里的步骤在下面的清单里勾选。
        每个标了的节点写一句「为什么会有这个自定义节点」(必填),标错了再点一下 / 取消勾选。
      </p>
      {steps.length > 0 ? (
        <div className="overflow-hidden rounded-2xl border border-black/5">
          <FlowGraph
            source={{ name: process?.name || project.name, steps }}
            markedStepIds={stepIds}
            onSelectStep={busy ? undefined : toggle}
            height="clamp(300px, 56vh, 640px)"
          />
        </div>
      ) : (
        <p className="rounded-2xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] text-[color:var(--amber-deep)]">
          还没读到流程定义。到「流程」标签确认流程图已经画好,再回来核实。
        </p>
      )}

      {/* 会签与分支里的步骤:流程图只画主干,这些节点在这里逐个勾选(勾上出现原因输入框) */}
      {subNodes.length > 0 && (
        <div>
          <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
            会签与分支里的步骤
            <span className="badge !h-[20px] text-[11px]" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
              {subNodes.filter((n) => marks.some((m) => m.key === n.key)).length} / {subNodes.length} 已标
            </span>
            <span className="text-[11px] font-normal text-[color:var(--ink-3)]">会签按有名字的子步骤逐个算;判断各情况里的步骤也各算一个</span>
          </p>
          <div className="mt-1.5 grid gap-1.5">
            {subNodes.map((n) => {
              const row = marks.find((m) => m.key === n.key);
              const marked = !!row;
              return (
                <motion.div key={n.key} {...SCALE_FADE} className={cn("rounded-xl px-2 py-1.5", marked ? "bg-[color:var(--amber-soft)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.3)]" : "bg-white/45")}>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-2 text-[12.5px]">
                      <input
                        type="checkbox"
                        checked={marked}
                        disabled={busy}
                        onChange={() => toggleKey(n.key)}
                        aria-label={`把「${n.name}（${n.path}）」标为分行自定义节点`}
                        className="accent-[color:var(--tint)]"
                      />
                      <b className="min-w-0 truncate font-semibold text-neutral-900">{n.name}</b>
                      <span className="shrink-0 text-[11px] text-[color:var(--ink-2)]">第 {n.step} 步 · {n.path}</span>
                    </label>
                    {marked && !row!.reason.trim() && <span className="shrink-0 text-[11px] text-[color:var(--red-deep)]">还没写原因</span>}
                  </div>
                  {marked && (
                    <input
                      value={row!.reason}
                      disabled={busy}
                      onChange={(e) => setMarks((prev) => prev.map((x) => (x.key === n.key ? { ...x, reason: e.target.value } : x)))}
                      placeholder="为什么会有这个自定义节点？"
                      aria-label={`「${n.name}（${n.path}）」是分行自定义节点的原因`}
                      className="field mt-1.5 !h-8 w-full !px-2.5 !text-[12.5px]"
                    />
                  )}
                </motion.div>
              );
            })}
          </div>
        </div>
      )}

      {/* 已标的节点与原因(必填;图上点选的主干节点列在这里,清单里勾的在上面的行里写原因) */}
      <div>
        <p className="flex flex-wrap items-baseline gap-2 text-[13px] font-semibold text-neutral-900">
          标为分行自定义的节点
          <span className="badge !h-[20px] text-[11px]" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
            {marks.length} 个
          </span>
          <span className="text-[11px] font-normal text-[color:var(--red-deep)]">*</span>
          <span className="text-[11px] font-normal text-[color:var(--ink-3)]">每个节点一句「为什么会有这个自定义节点」</span>
        </p>
        {marks.length === 0 ? (
          <p className="mt-1.5 text-[13px] text-[color:var(--ink-3)]">还没标。图上点一下要标的节点、或在上面的清单里勾选,这里就会出现原因输入框。</p>
        ) : (
          <div className="mt-1.5 grid gap-1.5">
            {marks.filter((m) => verifyNodeOf(steps, m.key)?.sub !== true).map((m) => {
              return (
                <motion.div key={m.key} {...SCALE_FADE} className="flex flex-wrap items-center gap-2 rounded-xl bg-white/45 px-2 py-1.5">
                  <span className="badge shrink-0 !h-[22px] text-[11.5px]" style={{ background: "var(--amber-soft)", color: "var(--amber-deep)" }}>
                    {verifyNodeLabel(steps, m.key, savedNames.get(m.key))}
                  </span>
                  <input
                    value={m.reason}
                    disabled={busy}
                    onChange={(e) => setMarks((prev) => prev.map((x) => (x.key === m.key ? { ...x, reason: e.target.value } : x)))}
                    placeholder="为什么会有这个自定义节点？"
                    aria-label={`「${verifyNodeLabel(steps, m.key, savedNames.get(m.key))}」是分行自定义节点的原因`}
                    className="field !h-8 min-w-[160px] flex-1 !px-2.5 !text-[12.5px]"
                  />
                  {!m.reason.trim() && <span className="shrink-0 text-[11px] text-[color:var(--red-deep)]">还没写</span>}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setMarks((prev) => prev.filter((x) => x.key !== m.key))}
                    className="shrink-0 text-[11.5px] font-medium text-[color:var(--ink-2)] hover:text-[color:var(--red-deep)]"
                  >
                    取消标记
                  </button>
                </motion.div>
              );
            })}
          </div>
        )}
      </div>

      {/* 二选一:按钮上直接写清后果;条件不满足时禁用并一句话说明缺什么 */}
      <div className="grid gap-2 rounded-[18px] bg-white/50 p-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)] sm:grid-cols-2">
        <div className="grid content-start gap-1.5">
          <motion.div key={customReady ? "on" : "off"} {...enableHint(customReady)} className="grid">
            <button
              type="button"
              disabled={busy || needMark || missingReason > 0}
              title={customHint || undefined}
              onClick={() => void decideCustom()}
              className="btn btn-primary !h-10 w-full disabled:opacity-50"
            >
              <Workflow className="h-4 w-4" aria-hidden="true" /> 有分行自定义节点，转给科技经办
            </button>
          </motion.div>
          <p className="text-[11.5px] leading-relaxed text-[color:var(--ink-3)]">
            {customHint || "整条流程按分行实施:你照旧写初步分析(原因 → 怎么线上化 + 结束日),提交后必走 CTO 评估,再进节点台账(全在「分行」一组)。"}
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
          <p className="text-[11.5px] leading-relaxed text-[color:var(--ink-3)]">
            {marks.length > 0
              ? `已标了 ${marks.length} 个节点:改走流程优化会清掉这些标记,确认前再想想。`
              : "本系统不再要求写节点的原因 / 方案 / 结束日;到另一个系统提交流程优化动议,回来登记并持续上报进度。"}
          </p>
        </div>
      </div>
    </div>
  );

  // 核实环节:整卡编辑器
  if (mode === "verify") {
    return (
      <>
        <section className="glass-card p-5">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
            <span className="badge badge-plain mt-0.5 shrink-0 !h-7"><Workflow className="h-4 w-4" /></span>
            第一步:核实流程
            {decided && lineLabel && <span className="badge badge-blue !h-[20px] text-[11px]">{lineLabel}</span>}
            <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">{canDecide ? "由 PM 一方与 PMO 核实" : "等主负责 PM 核实"}</span>
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
            看流程图,把分行自定义的节点标出来;然后二选一定线。定线之前流程图还能改,定线之后就锁定——后面的分析都按这张图写。
          </p>
          {canDecide ? (
            <div className="mt-3">{editor}</div>
          ) : decided ? (
            <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">已定线:{lineLabel}。分析提交之后不能再改线。</p>
          ) : (
            <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">流程图还没核实。等主负责 PM 标完分行自定义节点并定线之后,才能开始写分析。</p>
          )}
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

  // 已定线后的结论条(还能改线时展开成改线编辑器)
  return (
    <>
      <section className="glass-card p-5">
        <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
          <Workflow className="h-4 w-4 text-[color:var(--tint)]" aria-hidden="true" />
          核实结论
          <span className="badge badge-blue !h-[20px] text-[11px]">{lineLabel}</span>
          {canRebranch && (
            <button type="button" onClick={() => setEditing((x) => !x)} className="ml-auto text-xs font-medium text-[color:var(--tint)] hover:underline">
              {editing ? "收起" : "改线"}
            </button>
          )}
        </h2>
        {!editing && (
          <div className="mt-2.5 grid gap-1">
            {(branch?.customNodes ?? []).map((n) => {
              return (
                <p key={n.key} className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">
                  <span className="font-medium text-neutral-900">{verifyNodeLabel(steps, n.key, n.name)}</span>
                  <span className="mx-1.5 text-[color:var(--ink-3)]">·</span>
                  {n.reason}
                </p>
              );
            })}
            {(branch?.customNodes ?? []).length === 0 && (
              <p className="text-[13px] text-[color:var(--ink-2)]">没有标任何分行自定义节点;流程优化在另一个系统办理,动议与进度见下面的「流程优化」卡。</p>
            )}
            {canRebranch && (
              <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-3)]">
                分析提交之前,你与 PMO 都可以改线:转科技经办 ⇄ 流程优化;已填的内容会保留。
              </p>
            )}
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

/** 改走流程优化前的确认:已标的节点会被清掉 */
function MotionSwitchDialog({ marks, busy, onClose, onConfirm }: { marks: number; busy: boolean; onClose: () => void; onConfirm: () => void }) {
  return (
    <Dialog onClose={onClose} labelledBy="motion-switch-title" className="max-w-[460px]">
      <DialogHeader
        id="motion-switch-title"
        title="改走流程优化线?"
        subtitle={`已标的 ${marks} 个分行自定义节点会被清掉。之后流程优化在另一个系统办理:提交流程优化动议,回本系统登记并上报进度。`}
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
   MotionCard · 流程优化线(登记动议 + 上报进度)
   ============================================================ */

const MOTION_STEPS: { key: MotionStatus; label: string }[] = [
  { key: "submitted", label: "已提交" },
  { key: "in_progress", label: "优化中" },
  { key: "done", label: "已完成" },
];

export function MotionCard({
  project,
  me,
  onSaved,
}: {
  project: ProjectView;
  me: SessionUser;
  onSaved: () => Promise<void>;
}) {
  const [v, setV] = useState<MotionView | null>(null);
  const [gone, setGone] = useState(false);
  const { run } = useAction(onSaved);

  const load = useCallback(async () => {
    try {
      setV(await fetchMotion(project.id));
    } catch (e) {
      // 非优化线项目后端 404:正常(改线过来的瞬间可能还没建),静默不渲染
      if (e instanceof Error && /404|不存在|优化/.test(e.message)) setGone(true);
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load, project.version]);

  if (gone) return null;
  if (!v) {
    return (
      <section className="glass-card p-5">
        <h2 className="text-[15px] font-semibold text-neutral-900">流程优化</h2>
        <p className="mt-2 text-[13px] text-[color:var(--ink-3)]">读取动议进度中…</p>
      </section>
    );
  }

  const m = v.motion;
  const pendingConfirm = project.completionStatus === "pending";
  return (
    <>
      <section className="glass-card p-5">
        <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
          <ListChecks className="h-4 w-4 text-[color:var(--tint)]" aria-hidden="true" />
          流程优化
          {m && (
            <span className={cn("badge !h-[20px] text-[11px]", m.status === "done" ? "badge-ok" : m.status === "in_progress" ? "badge-blue" : "badge-indigo")}>
              {m.statusLabel || MOTION_STATUS_LABEL[m.status]}
            </span>
          )}
          {pendingConfirm && <span className="badge badge-indigo !h-[20px] text-[11px]">待 PMO 最终确认</span>}
          <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">{v.can.edit ? "由 PM 一方登记与上报" : "只读"}</span>
        </h2>

        {/* 顶部提示:动议在另一个系统提交 */}
        <p className="mt-2.5 rounded-2xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] leading-relaxed text-[color:var(--amber-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.25)]">
          流程优化动议要去<b>另一个系统「流程优化动议」</b>提交;这里不写节点的原因 / 方案 / 结束日。提到动议后回来登记一条,之后持续在这里上报进度。
        </p>

        {m ? (
          <MotionBody v={v} m={m} project={project} me={me} pendingConfirm={pendingConfirm} reload={load} run={run} />
        ) : v.can.edit ? (
          <MotionRegister projectId={project.id} me={me} run={run} reload={load} />
        ) : (
          <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">还没登记动议。等 PM 到另一个系统提交流程优化动议后,回来在这里登记。</p>
        )}
      </section>
    </>
  );
}

/** 登记动议:动议名称 / 提交人 / 提交日期三个必填,缺什么在按钮上方一次说清 */
function MotionRegister({
  projectId,
  me,
  run,
  reload,
}: {
  projectId: string;
  me: SessionUser;
  run: (label: string, fn: () => Promise<unknown>, ok?: string) => Promise<boolean>;
  reload: () => Promise<void>;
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
      toast.success("已登记动议", { description: "之后动议每有进展,回来上报一次进度:已提交 / 优化中 / 已完成。" });
      await reload();
    }
  };

  return (
    <div className="mt-3 grid gap-3">
      <p className="text-[13px] font-semibold text-neutral-900">登记动议 <span className="ml-1 text-[11px] font-normal text-[color:var(--red-deep)]">*均为必填</span></p>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <Field label="动议名称" hint="在另一个系统提交时用的名称" required>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="如:报销流程优化动议"
            aria-label="动议名称"
            className="field !h-10 !text-[13px]"
          />
        </Field>
        <div className="grid gap-2.5 sm:grid-cols-2">
          <Field label="提交人" required>
            <input value={submitter} onChange={(e) => setSubmitter(e.target.value)} placeholder="谁提的动议" aria-label="提交人" className="field !h-10 !text-[13px]" />
          </Field>
          <Field label="提交日期" required>
            <input type="date" value={submittedAt} onChange={(e) => setSubmittedAt(e.target.value)} aria-label="提交日期" className="field !h-10 !text-[13px]" />
          </Field>
        </div>
      </div>
      {tried && miss.length > 0 && (
        <p className="text-[12.5px] text-[color:var(--red-deep)]">还差:{miss.join("、")}——补上才能登记。</p>
      )}
      <div>
        <button type="button" onClick={() => void go()} className="btn btn-primary !h-10 !px-5">
          <FileSignature className="h-4 w-4" aria-hidden="true" /> 登记动议
        </button>
      </div>
    </div>
  );
}

/** 已登记的动议:信息、三步状态、时间线、上报表单与 PMO 最终确认 */
function MotionBody({
  v,
  m,
  project,
  me,
  pendingConfirm,
  reload,
  run,
}: {
  v: MotionView;
  m: NonNullable<MotionView["motion"]>;
  project: ProjectView;
  me: SessionUser;
  pendingConfirm: boolean;
  reload: () => Promise<void>;
  run: (label: string, fn: () => Promise<unknown>, ok?: string) => Promise<boolean>;
}) {
  void me;
  const updates = [...(m.updates ?? [])].sort((a, b) => a.at.localeCompare(b.at));
  const curIdx = MOTION_STEPS.findIndex((s) => s.key === m.status);

  return (
    <div className="mt-3 grid gap-3.5">
      {/* 动议信息 */}
      <div className="rounded-2xl bg-white/55 px-4 py-3 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
        <b className="text-[15px] font-semibold text-neutral-900">{m.name}</b>
        <p className="mt-1 text-[12.5px] text-[color:var(--ink-2)]">
          提交人 {m.submitter || "—"} · 提交日期 {m.submittedAt ? fmtDate(m.submittedAt) : "—"}
          {m.updatedAt && <> · 最近上报 {fmtDateTime(m.updatedAt)}</>}
        </p>
        {m.stale && !pendingConfirm && (
          <motion.p
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: DUR.base, ease: EASE_OUT }}
            className="mt-2 rounded-xl bg-[color:var(--amber-soft)] px-3 py-2 text-[12.5px] font-medium text-[color:var(--amber-deep)]"
          >
            已 {m.daysSinceUpdate} 天没上报——动议每有进展就回来报一次,别让流程停在这里。
          </motion.p>
        )}
      </div>

      {/* 三步状态:已走过的连线用 scaleX 从 0→1 过渡填充(240ms),不再闪换底色 */}
      <div>
        <p className="text-[13px] font-semibold text-neutral-900">进展到哪一步</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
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
                  "rounded-full px-3 py-1 text-[12.5px] font-semibold",
                  i === curIdx
                    ? m.status === "done"
                      ? "bg-[color:var(--green-soft)] text-[color:var(--green-deep)] shadow-[inset_0_0_0_1px_rgba(52,199,89,0.4)]"
                      : "bg-[color:var(--tint-soft)] text-[color:var(--tint-deep)] shadow-[inset_0_0_0_1px_rgba(0,113,227,0.35)]"
                    : i < curIdx
                      ? "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]"
                      : "bg-white/60 text-[color:var(--ink-3)] shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.06)]",
                )}
              >
                {s.label}
              </span>
            </span>
          ))}
        </div>
      </div>

      {/* 进度时间线 */}
      {updates.length > 0 && (
        <div>
          <p className="text-[13px] font-semibold text-neutral-900">
            上报记录
            <span className="badge badge-plain ml-2 !h-[19px] font-data text-[10.5px]">{updates.length} 条</span>
          </p>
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
                    <span className="text-[11px] tabular-nums text-[color:var(--ink-3)]">
                      {u.by || "—"} · {fmtDateTime(u.at)}
                    </span>
                  </div>
                  {u.note && <p className="mt-0.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[color:var(--ink-2)]">{u.note}</p>}
                </div>
              </motion.li>
            ))}
          </ol>
        </div>
      )}

      {/* 动议上报完成:等 PMO 最终确认(退回则回到「优化中」) */}
      {pendingConfirm ? (
        <div className="rounded-2xl bg-[linear-gradient(180deg,rgba(240,240,255,0.6),rgba(255,255,255,0.5))] px-4 py-3 text-[13px] leading-relaxed text-[color:var(--indigo-deep)] shadow-[inset_0_0_0_0.5px_rgba(88,86,214,0.28)]">
          动议已上报「已完成」,等 PMO 最终确认;退回的话动议回到「优化中」,继续上报。
          {project.can.assign && <PmoConfirm projectId={project.id} run={run} />}
        </div>
      ) : v.can.report ? (
        <MotionReport projectId={project.id} current={m.status} run={run} reload={reload} />
      ) : (
        <p className="text-[13px] leading-relaxed text-[color:var(--ink-2)]">进度由 PM 上报;你现在只看。</p>
      )}
    </div>
  );
}

/** 上报进度:状态下拉 + 一句说明(必填),缺什么在按钮上一句话说明 */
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
  // 默认值 = 动议当前的状态:已提交的默认报「已提交」,别替人多跳一步
  const [status, setStatus] = useState<MotionStatus>(current);
  const [note, setNote] = useState("");
  const [tried, setTried] = useState(false);
  const miss = !note.trim() ? ["一句说明"] : [];

  const go = async () => {
    setTried(true);
    if (miss.length > 0) return;
    const ok = await run("上报没成功", () => postMotionProgress(projectId, { status, note: note.trim() }));
    if (ok) {
      toast.success("已上报进度", { description: status === "done" ? "动议已完成,项目将交给 PMO 做最终确认" : "记录已写入动议的时间线" });
      setNote("");
      await reload();
    }
  };

  return (
    <div className="rounded-2xl bg-white/50 p-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
      <p className="text-[13px] font-semibold text-neutral-900">
        上报进度 <span className="ml-1 text-[11px] font-normal text-[color:var(--red-deep)]">说明必填</span>
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[12.5px] text-[color:var(--ink-2)]">
          状态
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as MotionStatus)}
            aria-label="上报的状态"
            className="field !h-9 w-auto !px-2.5 !text-[13px]"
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
          placeholder="一句说明:这步做了什么 / 有什么结论"
          aria-label="进度说明"
          className="field !h-9 min-w-[180px] flex-1 !px-2.5 !text-[12.5px]"
        />
        <button type="button" onClick={() => void go()} className="btn btn-primary !h-9 shrink-0 !px-4 text-[13px]">
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> 上报
        </button>
      </div>
      {tried && miss.length > 0 && <p className="mt-1.5 text-[12px] text-[color:var(--red-deep)]">还差:{miss.join("、")}——写一句这次进展是什么。</p>}
      {status === "done" && (
        <p className="mt-1.5 text-[12px] leading-relaxed text-[color:var(--ink-3)]">报「已完成」后,项目进入待 PMO 最终确认;PMO 退回则回到「优化中」。</p>
      )}
    </div>
  );
}

/** PMO 最终确认:通过 → 项目完成;退回(必填原因)→ 动议回到「优化中」 */
function PmoConfirm({ projectId, run }: { projectId: string; run: (label: string, fn: () => Promise<unknown>, ok?: string) => Promise<boolean> }) {
  const [note, setNote] = useState("");
  const [rejecting, setRejecting] = useState(false);

  const decide = (decision: "approve" | "reject") =>
    run(decision === "approve" ? "确认没成功" : "退回没成功", () =>
      authFetch(`/api/projects/${projectId}/completion`, { method: "POST", body: JSON.stringify({ decision, note: note.trim() }) }),
      decision === "approve" ? "已通过最终确认,项目完成" : "已退回,动议回到「优化中」",
    ).then((ok) => {
      if (ok) {
        setNote("");
        setRejecting(false);
      }
    });

  return (
    <div className="mt-2.5 border-t border-[rgba(88,86,214,0.18)] pt-2.5">
      {rejecting && (
        <div className="mb-2">
          <Field label="退回原因" hint="必填:说清哪里还要改" required>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="如:动议范围没覆盖掉那 3 个线下节点,补上再报" className="min-h-[60px] !text-[13px]" />
          </Field>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {rejecting ? (
          <>
            <button type="button" disabled={!note.trim()} onClick={() => void decide("reject")} className="btn btn-glass !h-9 !px-4 text-[13px] text-[color:var(--red-deep)] disabled:opacity-50">
              确认退回
            </button>
            <button type="button" onClick={() => setRejecting(false)} className="btn btn-glass !h-9 !px-4 text-[13px]">
              取消
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={() => setRejecting(true)} className="btn btn-glass !h-9 !px-4 text-[13px] text-[color:var(--red-deep)]">
              退回
            </button>
            <button type="button" onClick={() => void decide("approve")} className="btn btn-primary ml-auto !h-9 !px-4 text-[13px]">
              通过 · 项目完成
            </button>
          </>
        )}
      </div>
    </div>
  );
}

"use client";

/**
 * 节点详情抽屉(设计稿屏 B):右侧滑出,一个节点在这里答完「它现在怎么样、我能做什么」。
 *   原因 / 解决办法 / 负责人 → 状态串 → 改状态的按钮(每个允许的目标一颗,退回类警示色) →
 *   结束日与等级、改结束日表单(往后改必填原因;超项目目标完成日只有 PM / CTO / 管理员能改,提前说明并禁用) →
 *   状态轨迹(每次状态与结束日改动都留记录)。
 * 改状态必填一句说明;接口回写台账视图后由父组件替换本地状态,抽屉跟着刷新。
 */

import { useEffect, useMemo, useState } from "react";
import { motion } from "motion/react";
import { ArrowRightLeft, CalendarClock, X } from "lucide-react";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth";
import type { LedgerNode, LedgerView, ProjectView } from "@/lib/types";
import { LEDGER_GRADE_HINT, LEDGER_STATE_LABEL, fmtDateTime, ledgerStateClass } from "@/lib/labels";
import { useSlideIn } from "@/lib/motion";
import { LedgerGradePill, LedgerIdxBead, LedgerStateSteps, transitionMeta } from "@/components/projects/ledger-bits";
import { Dialog, DialogActions, DialogHeader, Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

export function LedgerDrawer({
  ledger,
  nodeKey,
  project,
  onClose,
  onChanged,
}: {
  ledger: LedgerView;
  nodeKey: string;
  project: ProjectView;
  onClose: () => void;
  /** 任何一次改状态 / 改结束日 / 改负责人成功后,把服务端回写的台账视图交给父组件 */
  onChanged: (v: LedgerView) => void;
}) {
  const n = ledger.nodes.find((x) => x.nodeKey === nodeKey);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // 抽屉的来与去:遮罩只做透明度,面板从右滑入(240ms);退出更快(ease-in,180ms)。
  // 由父组件的 AnimatePresence 挂载/卸载——关闭时真的从 DOM 拿掉。减弱动态时位移归零,只剩透明度
  const { panel, overlay } = useSlideIn("right", 56);

  if (!n) return null;
  return (
    <motion.div
      {...overlay}
      className="fixed inset-0 z-[70] flex justify-end bg-[rgba(18,26,48,0.22)] backdrop-blur-[3px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`节点详情:${n.name}`}
    >
      <motion.aside
        {...panel}
        className="flex w-full max-w-[480px] flex-col overflow-y-auto px-6 py-[22px]"
        style={{
          borderRadius: "30px 0 0 30px",
          background: "linear-gradient(180deg, rgba(255,255,255,0.9), rgba(255,255,255,0.72))",
          backdropFilter: "blur(36px) saturate(180%)",
          boxShadow: "inset 0 1px 0 rgba(255,255,255,0.98), inset 0 0 0 0.5px rgba(255,255,255,0.6), -30px 0 70px -30px rgba(12,22,48,0.4)",
        }}
      >
        <DrawerBody n={n} ledger={ledger} project={project} onClose={onClose} onChanged={onChanged} />
      </motion.aside>
    </motion.div>
  );
}

function DrawerBody({
  n,
  ledger,
  project,
  onClose,
  onChanged,
}: {
  n: LedgerNode;
  ledger: LedgerView;
  project: ProjectView;
  onClose: () => void;
  onChanged: (v: LedgerView) => void;
}) {
  const [askTo, setAskTo] = useState<LedgerNode["transitions"][number] | null>(null);
  const handlers = project.members.filter((m) => m.role === "handler");

  return (
    <div>
      {/* 头部:序号珠 + 名称 + 类别 / 实施方式 + 分级 */}
      <div className="flex items-start gap-2.5">
        <LedgerIdxBead node={n} size={38} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[22px] font-bold leading-tight tracking-[-0.02em] text-neutral-900">{n.name}</div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <span className="badge !h-[22px] text-[11.5px]" style={{ background: n.line === "interop" ? "var(--indigo-soft)" : n.line === "mobile" ? "var(--amber-soft)" : "var(--green-soft)", color: n.line === "interop" ? "var(--indigo-deep)" : n.line === "mobile" ? "var(--amber-deep)" : "var(--green-deep)" }}>
              {n.line === "offline" ? "线下节点" : n.line === "interop" ? "系统不互通" : "无法实现移动端节点"}
            </span>
            <span className="badge badge-plain !h-[22px] text-[11.5px]">{n.implLabel}</span>
          </div>
        </div>
        <LedgerGradePill grade={n.grade} label={n.gradeLabel} />
        <button type="button" onClick={onClose} aria-label="关闭详情" className="-mr-1 -mt-1 grid size-8 shrink-0 place-items-center rounded-full text-[color:var(--ink-2)] transition hover:bg-white/70">
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* 原因 / 解决办法 / 负责人 */}
      <dl className="mt-4 grid grid-cols-[76px_minmax(0,1fr)] gap-x-3 gap-y-2 text-[13.5px] leading-relaxed">
        <dt className="text-[color:var(--ink-2)]">原因</dt>
        <dd className="whitespace-pre-wrap break-words text-neutral-900">{n.reason || "—"}</dd>
        <dt className="text-[color:var(--ink-2)]">解决办法</dt>
        <dd className="whitespace-pre-wrap break-words text-neutral-900">{n.plan || "—"}</dd>
        <dt className="text-[color:var(--ink-2)]">负责人</dt>
        <dd className="text-neutral-900">
          {n.ownerIsCto ? (
            <>CTO · 开发阶段由 TA 更新</>
          ) : ledger.can.manage && handlers.length > 0 ? (
            <OwnerSelect n={n} projectId={project.id} handlers={handlers} onChanged={onChanged} />
          ) : n.ownerIsPm ? (
            <>{n.ownerName || "PM"}(PM 兼管)</>
          ) : (
            <>{n.ownerName}(BH)</>
          )}
        </dd>
      </dl>

      {/* 状态串 + 改状态的按钮 */}
      <div className="mt-5">
        <LedgerStateSteps n={n} />
        {n.can.state && n.transitions.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {n.transitions.map((to) => {
              const meta = transitionMeta(n.state, to);
              const rollback = meta.tone === "rollback";
              const pause = meta.tone === "pause";
              return (
                <button
                  key={to}
                  type="button"
                  onClick={() => setAskTo(to)}
                  className={cn(
                    "btn !h-9 !px-4 text-[13px]",
                    rollback ? "btn-glass text-[color:var(--red-deep)]" : pause ? "btn-glass text-[color:var(--amber-deep)]" : meta.label === "确认关闭" || meta.label === "确认已上线" || meta.label === "确认测试状态" ? "btn-primary" : "btn-glass",
                  )}
                >
                  {rollback && <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />}
                  {meta.label}
                </button>
              );
            })}
          </div>
        )}
        {!n.can.state && ledger.can.viewOnly && <p className="mt-3 text-[12.5px] text-[color:var(--ink-2)]">项目已不在推进中,节点状态已锁定。</p>}
        {!n.can.state && !ledger.can.viewOnly && (
          <p className="mt-3 text-[12.5px] text-[color:var(--ink-2)]">
            {n.waitingOn ? `现在轮到 ${n.waitingOn} 处理这一步。` : "这一步暂时不归你操作。"}
          </p>
        )}
        {n.stateNote && (
          <p className="mt-2.5 rounded-2xl bg-white/55 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
            最近一句说明:{n.stateNote}
            {n.stateByName && (
              <span className="ml-1 whitespace-nowrap text-[color:var(--ink-3)]">
                {n.stateByName} · {fmtDateTime(n.stateAt)}
              </span>
            )}
          </p>
        )}
      </div>

      {/* 结束日 + 改结束日 */}
      <DueCard n={n} ledger={ledger} projectId={project.id} onChanged={onChanged} />

      {/* 状态轨迹 */}
      <div className="mt-5 flex items-center gap-2">
        <b className="text-[15px] font-semibold text-neutral-900">状态轨迹</b>
        <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">每次改动都留记录</span>
      </div>
      <HistoryList n={n} />

      {askTo && (
        <StateNoteDialog
          n={n}
          to={askTo}
          projectId={project.id}
          onClose={() => setAskTo(null)}
          onDone={(v, autoConfirmed) => {
            setAskTo(null);
            onChanged(v);
            if (autoConfirmed) toast.success("全部节点都处理完了", { description: "项目已交给 PMO 做最终确认" });
          }}
        />
      )}
    </div>
  );
}

/** 总行节点的负责人改选(收回 = PM 兼管);只能给项目里的 BH。仅 PM 一方 / CTO / 管理员可见(ledger.can.manage) */
function OwnerSelect({ n, projectId, handlers, onChanged }: { n: LedgerNode; projectId: string; handlers: ProjectView["members"]; onChanged: (v: LedgerView) => void }) {
  const [busy, setBusy] = useState(false);
  const set = async (ownerId: string) => {
    if (ownerId === n.ownerId) return;
    setBusy(true);
    try {
      const v = await authFetch<LedgerView>(`/api/projects/${projectId}/ledger/owner`, {
        method: "PUT",
        body: JSON.stringify({ line: n.line, key: n.nodeKey, ownerId }),
      });
      onChanged(v);
      toast.success(ownerId ? "负责人已更新" : "已收回,由 PM 兼管");
    } catch (e) {
      toast.error("没有改成", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex items-center gap-1.5">
      <select
        value={n.ownerId}
        disabled={busy}
        onChange={(e) => void set(e.target.value)}
        aria-label={`「${n.name}」的负责人`}
        title="负责人是项目里的一位 BH;收回则由 PM 兼管"
        className="field !h-7 w-auto min-w-[104px] !px-2 !text-[12px] disabled:opacity-60"
      >
        <option value="">PM 兼管</option>
        {handlers.map((h) => (
          <option key={h.userId} value={h.userId}>
            {h.displayName}(BH)
          </option>
        ))}
      </select>
      <span className="text-[11px] text-[color:var(--ink-3)]">总行节点可改,收回则由 PM 兼管</span>
    </span>
  );
}

/** 改状态:每次都要写一句说明;退回类按钮在弹层里也提醒一句 */
export function StateNoteDialog({
  n,
  to,
  projectId,
  onClose,
  onDone,
}: {
  n: LedgerNode;
  to: string;
  projectId: string;
  onClose: () => void;
  onDone: (v: LedgerView, autoConfirmed: boolean) => void;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const meta = transitionMeta(n.state, to);
  const go = async () => {
    if (!note.trim()) {
      toast.error("写一句说明", { description: "每次改状态都要说明一下,别人打开台账才看得懂" });
      return;
    }
    setBusy(true);
    try {
      const res = await authFetch<{ ok: boolean; autoConfirmed: boolean; ledger: LedgerView }>(`/api/projects/${projectId}/ledger/state`, {
        method: "POST",
        body: JSON.stringify({ line: n.line, key: n.nodeKey, to, note: note.trim() }),
      });
      onDone(res.ledger, res.autoConfirmed);
    } catch (e) {
      toast.error("没有改成", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };
  const warn = meta.tone !== "forward";
  return (
    <Dialog onClose={onClose} labelledBy="state-title" className="max-w-[460px]">
      <DialogHeader
        id="state-title"
        tone={warn ? "amber" : "default"}
        title={meta.label}
        subtitle={`${n.name} · ${n.stateLabel} → ${LEDGER_STATE_LABEL[to] ?? to}${warn ? ";退回要说明原因,负责人会收到通知" : ""}`}
        onClose={onClose}
      />
      <div className="mt-4">
        <Field label="说明" required hint="一句话说明为什么改,记录在状态轨迹里">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={warn ? "如:验收发现回写还有遗漏,退回补齐" : "如:接口已排期,本周出联调版本"} className="min-h-[64px] !text-[13px]" />
        </Field>
      </div>
      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          取消
        </button>
        <button type="button" disabled={busy || !note.trim()} onClick={() => void go()} className={cn("btn", warn ? "btn-glass text-[color:var(--red-deep)]" : "btn-primary", "disabled:opacity-50")}>
          {meta.label.startsWith("确认") ? meta.label : `确认${meta.label}`}
        </button>
      </DialogActions>
    </Dialog>
  );
}

/** 结束日卡片:当前结束日与等级;can.due 时给改结束日的表单 */
function DueCard({ n, ledger, projectId, onChanged }: { n: LedgerNode; ledger: LedgerView; projectId: string; onChanged: (v: LedgerView) => void }) {
  const projectDue = ledger.projectDue;
  const [due, setDue] = useState(n.dueDate);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  // 保存中间输入:节点数据刷新(别的地方改了)但自己没动过时,不把用户的输入冲掉
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) setDue(n.dueDate);
  }, [n.dueDate, dirty]);
  const extending = !!due && !!n.dueDate && due > n.dueDate;
  const beyondDue = !!due && !!projectDue && due > projectDue;
  const canSave = !!due && due !== n.dueDate && (!extending || !!reason.trim()) && (!beyondDue || ledger.can.manage);
  const save = async () => {
    setBusy(true);
    try {
      const v = await authFetch<LedgerView>(`/api/projects/${projectId}/ledger/due`, {
        method: "PUT",
        body: JSON.stringify({ line: n.line, key: n.nodeKey, dueDate: due, reason: reason.trim() }),
      });
      setDirty(false);
      setReason("");
      onChanged(v);
      toast.success("结束日已更新");
    } catch (e) {
      toast.error("没有改成", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };
  const tone = n.overdueDays > 0 ? (n.grade === "overdue_3" ? "#a8201a" : "var(--red-deep)") : "inherit";
  const when = n.overdueDays > 0 ? `逾期 ${n.overdueDays} 天` : n.remainDays > 0 ? `还剩 ${n.remainDays} 天` : n.grade === "due_soon" ? "今天或这几天到期" : "";
  return (
    <div className="mt-5 rounded-[18px] bg-white/55 p-4 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.7),inset_0_0_0_0.5px_rgba(0,0,0,0.05)]">
      <div className="flex items-center">
        <b className="text-[14px] font-semibold text-neutral-900">结束日</b>
        <span className="ml-auto flex items-center gap-2">
          <span className="text-[20px] font-bold tabular-nums" style={{ color: tone }}>
            {n.dueDate ? `${n.dueDate.slice(5, 7)}-${n.dueDate.slice(8, 10)}` : "—"}
            {when && <span className="ml-1.5 text-[13px] font-semibold">{when}</span>}
          </span>
          <LedgerGradePill grade={n.grade} label={n.gradeLabel} className="!h-[23px] !text-[11.5px]" />
        </span>
      </div>
      {LEDGER_GRADE_HINT[n.grade] && <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-3)]">{n.gradeLabel}:{LEDGER_GRADE_HINT[n.grade]}。逾期会按级提醒负责人、PM、CTO 与 PMO,直到节点关闭。</p>}

      {!n.timed ? (
        <p className="mt-2.5 text-[12.5px] leading-relaxed text-[color:var(--ink-2)]">这个节点已关闭 / 已上线 / 暂不上线,不再按结束日计时。</p>
      ) : n.can.due ? (
        <div className="mt-3 rounded-[14px] bg-white/70 p-3.5 shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.05)]">
          <div className="flex items-center justify-between">
            <b className="text-[13.5px] font-semibold text-neutral-900">改结束日</b>
            <span className="text-[11.5px] text-[color:var(--ink-3)]">往后改必须写原因</span>
          </div>
          <div className="mt-2.5 grid gap-3">
            <Field label="新的结束日" required>
              <input
                type="date"
                value={due}
                onChange={(e) => {
                  setDirty(true);
                  setDue(e.target.value);
                }}
                aria-label="新的结束日"
                className="field !h-9 !text-[13px]"
              />
            </Field>
            <Field label="为什么改" required={extending} hint={extending ? "往后改必填" : "选填"}>
              <Textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={extending ? "如:对方系统的接口下周才就绪,联调顺延" : "往前改或当天改可以不写"}
                className="min-h-[56px] !text-[13px]"
              />
            </Field>
          </div>
          {beyondDue && (
            <p className="mt-2.5 text-[12px] leading-relaxed" style={{ color: "var(--amber-deep)" }}>
              新日期超出了项目目标完成日{projectDue ? ` ${projectDue.slice(5, 7)}-${projectDue.slice(8, 10)}` : ""}
              {ledger.can.manage ? ",可以改,但项目目标完成日可能也要跟着调。" : ",只有 PM、CTO 与管理员能改;请先与 PM 商量。"}
            </p>
          )}
          <div className="mt-3 flex justify-end gap-2.5">
            <button type="button" disabled={busy || !canSave} onClick={() => void save()} className="btn btn-primary !h-9 !px-4 text-[13px] disabled:opacity-50">
              保存
            </button>
          </div>
        </div>
      ) : (
        !ledger.can.viewOnly && (
          <p className="mt-2.5 text-[12.5px] leading-relaxed text-[color:var(--ink-2)]">结束日由 PM 一方与负责人维护;你现在改不了这一项。</p>
        )
      )}
    </div>
  );
}

/** 状态轨迹:每次状态变化与结束日改动(接口按新到旧给好) */
function HistoryList({ n }: { n: LedgerNode }) {
  const items = useMemo(() => n.history ?? [], [n.history]);
  if (items.length === 0) {
    return <p className="mt-3 text-[13px] text-[color:var(--ink-3)]">这个节点还没有改动记录;建立台账与之后的每次改动都会出现在这里。</p>;
  }
  return (
    <ol className="mt-3">
      {items.map((h, i) => {
        const isDue = h.kind === "node_due_changed";
        const title = isDue
          ? `结束日 ${h.from ? h.from.slice(5).replace("-", "-") : "(空)"} 改为 ${h.to ? h.to.slice(5).replace("-", "-") : "(空)"}`
          : `${LEDGER_STATE_LABEL[h.from ?? ""] ?? h.from} → ${LEDGER_STATE_LABEL[h.to ?? ""] ?? h.to}`;
        return (
          <li key={`${h.at}-${i}`} className="flex gap-3">
            <div className="flex w-[26px] shrink-0 flex-col items-center pt-1.5">
              <span
                className={cn(
                  "z-[1] grid size-[26px] shrink-0 place-items-center rounded-full bg-white/85 text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.06),0_2px_6px_-3px_rgba(23,42,80,0.25)]",
                )}
                aria-hidden="true"
              >
                {isDue ? <CalendarClock className="h-3.5 w-3.5 text-[color:var(--tint)]" /> : <ArrowRightLeft className={cn("h-3.5 w-3.5", h.to === "closed" || h.to === "online" ? "text-[color:var(--green-deep)]" : "text-[color:var(--tint)]")} />}
              </span>
              {i < items.length - 1 && <span className="min-h-[14px] w-[2px] flex-1 bg-[rgba(120,120,128,0.18)]" />}
            </div>
            <div className="min-w-0 flex-1 pb-3.5">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <b className="text-[13px] font-semibold leading-snug text-neutral-900">{title}</b>
                <span className="text-[11px] tabular-nums text-[color:var(--ink-3)]">
                  {fmtDateTime(h.at)} · {h.by || "系统"}
                </span>
              </div>
              {h.note && <p className="mt-0.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[color:var(--ink-2)]">{h.note}</p>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

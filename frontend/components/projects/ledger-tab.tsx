"use client";

/**
 * 「节点台账」标签页:台账模式的项目在推进中的主视图(设计稿屏 A)。
 *   总览条:系统按节点状态自动汇总的进度(没有人手写)、总行 / 分行两组计数、三类节点剩余数、结束日分级图例;
 *   分段筛选:全部 / 逾期 / 临期 / 等我处理;
 *   两组节点表:分行解决在上、总行解决在下,逾期三级排最前(服务端排好序);
 *   每行一个主操作:已移交测试 → 确认测试状态、已解决待确认 → 确认关闭、其余 → 看详情;能直接往下走的另给「推进」。
 * 「待 PMO 确认」时顶部换成最终确认面板:汇总(含暂不上线的节点与原因)、通过、退回(点名节点 + 原因);非 PMO 只读。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ListChecks } from "lucide-react";
import { toast } from "sonner";
import { authFetch, type SessionUser } from "@/lib/auth";
import type { LedgerNode, LedgerView, ProjectView } from "@/lib/types";
import { LEDGER_GRADE_LABEL, fmtDate, ledgerStateClass } from "@/lib/labels";
import { useValueFade } from "@/lib/motion";
import { Avatar } from "@/components/projects/stage-rail";
import { LedgerGradePill, LedgerIdxBead, ledgerDueLines, ledgerLineDot, nodeWaitsOnMe, transitionMeta } from "@/components/projects/ledger-bits";
import { LedgerDrawer, StateNoteDialog } from "@/components/projects/ledger-drawer";
import { Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

type Filter = "all" | "overdue" | "soon" | "mine";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "overdue", label: "逾期" },
  { key: "soon", label: "临期" },
  { key: "mine", label: "等我处理" },
];

export function LedgerTab({
  ledger,
  project,
  me,
  onLedger,
  onRefresh,
  focusNode,
  onFocusConsumed,
}: {
  ledger: LedgerView;
  project: ProjectView;
  me: SessionUser;
  /** 服务端回写的台账视图(改状态 / 改结束日 / 改负责人之后)替换本地状态 */
  onLedger: (v: LedgerView) => void;
  /** 项目级状态变了(最终确认通过 / 退回)时整页刷新 */
  onRefresh: () => Promise<void>;
  /** 从工作台 / 通知直达的节点:打开就弹它的详情抽屉;消费完由父组件清掉 */
  focusNode?: string | null;
  onFocusConsumed?: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [openNode, setOpenNode] = useState<string | null>(null);
  const [askTo, setAskTo] = useState<{ key: string; to: string } | null>(null);
  // 改状态 / 改结束日 / 改负责人后的确认反馈:被改的行做一次绿色薄纱淡出(900ms),不闪烁
  const [flashKeys, setFlashKeys] = useState<Set<string>>(new Set());
  const flashTimer = useRef<number | null>(null);

  /** 包一层 onLedger:对比新旧台账视图,找出这次真的变了的节点,给它们的行放一次高亮 */
  const handleLedger = (v: LedgerView) => {
    const changed = new Set<string>();
    for (const n of v.nodes) {
      const prev = ledger.nodes.find((x) => x.nodeKey === n.nodeKey);
      if (prev && (prev.state !== n.state || prev.dueDate !== n.dueDate || prev.ownerId !== n.ownerId)) changed.add(n.nodeKey);
    }
    onLedger(v);
    if (changed.size === 0) return;
    setFlashKeys(changed);
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlashKeys(new Set()), 950);
  };

  // 卸载时清掉定时器(长会话不留悬挂句柄)
  useEffect(() => {
    return () => {
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
    };
  }, []);

  // 直达:?tab=ledger&node=<nodeKey>;抽屉弹一次就把参数清掉,免得切回来又跳
  useEffect(() => {
    if (focusNode && ledger.nodes.some((n) => n.nodeKey === focusNode)) {
      setOpenNode(focusNode);
      onFocusConsumed?.();
    }
    // 只跟着 focusNode 走:onFocusConsumed 是清理回调,不参与触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNode]);
  const s = ledger.summary;
  const overdueAll = s.overdue1 + s.overdue2 + s.overdue3;
  // 汇总条里变化的数字:值变化时 240ms 的透明度过渡(key=值,变了才重放)
  const valueFade = useValueFade();

  const counts = useMemo(() => {
    const mine = ledger.nodes.filter((n) => nodeWaitsOnMe(n, me, project)).length;
    return { all: ledger.nodes.length, overdue: overdueAll, soon: s.dueSoon, mine };
  }, [ledger.nodes, me, project, overdueAll, s.dueSoon]);

  const visible = useMemo(() => {
    switch (filter) {
      case "overdue":
        return ledger.nodes.filter((n) => n.grade === "overdue_1" || n.grade === "overdue_2" || n.grade === "overdue_3");
      case "soon":
        return ledger.nodes.filter((n) => n.grade === "due_soon");
      case "mine":
        return ledger.nodes.filter((n) => nodeWaitsOnMe(n, me, project));
      default:
        return ledger.nodes;
    }
  }, [ledger.nodes, filter, me, project]);

  // 「总行实施」是默认值,没点过按钮库里 impl 是空串(后端按「不是分行就是总行」处理),这里口径要一致
  const branch = visible.filter((n) => n.impl === "branch");
  const hq = visible.filter((n) => n.impl !== "branch");
  const pct = s.total > 0 ? Math.round((s.done / s.total) * 100) : 0;
  const lastTouch = ledger.nodes.reduce<string>((acc, n) => (n.stateAt && n.stateAt > acc ? n.stateAt : acc), "");
  const askNode = askTo ? ledger.nodes.find((n) => n.nodeKey === askTo.key) : null;

  return (
    <div className="grid gap-4">
      {/* 待 PMO 确认:最终确认面板(通过 / 退回);非 PMO 只读 */}
      {ledger.phase === "confirm" && <ConfirmPanel ledger={ledger} project={project} onRefresh={onRefresh} />}

      {/* 系统自动汇总的总览条 */}
      <div className="grid items-stretch gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        <section className="flex flex-col justify-center rounded-[20px] p-5" style={{ background: "linear-gradient(180deg, rgba(255,255,255,0.66), rgba(255,255,255,0.48))", boxShadow: "inset 0 1px 0 rgba(255,255,255,0.9), inset 0 0 0 0.5px rgba(255,255,255,0.6), 0 10px 28px -22px rgba(23,42,80,0.3)" }}>
          <div className="flex items-baseline gap-2">
            <motion.b key={s.done} {...valueFade} className="text-[44px] font-bold leading-none tracking-[-0.03em] tabular-nums text-neutral-900">
              {s.done}
            </motion.b>
            <span className="text-[18px] font-medium text-[color:var(--ink-2)]">/ {s.total}</span>
            <span className="text-[15px] text-[color:var(--ink-2)]">个问题节点已关闭或上线</span>
          </div>
          <div className="mt-3.5 h-2 overflow-hidden rounded-full bg-[rgba(120,120,128,0.16)]">
            <i className="block h-full rounded-full" style={{ width: `${pct}%`, background: "linear-gradient(90deg, var(--tint-hi), var(--tint))" }} />
          </div>
          <p className="mt-3 text-xs leading-relaxed text-[color:var(--ink-3)]">
            这份进度由系统按节点状态自动生成,没有人手写。
            {lastTouch && <>最后一次状态更新:{fmtDate(lastTouch)}。</>}
          </p>
        </section>
        <div className="grid content-start gap-2">
          <div className="grid gap-2 sm:grid-cols-3">
            <TrackCard k="总行解决" v={s.hqLeft} unit="个还没关闭" />
            <TrackCard k="分行解决" v={s.branchLeft} unit="个还没上线" note={s.maxOverdueDays > 0 ? `最长逾期 ${s.maxOverdueDays} 天` : undefined} warn={s.maxOverdueDays > 0} />
            <TrackCard k="等 PM 确认" v={s.awaitingPm} unit="个节点" note={s.awaitingPm > 0 ? "确认关闭或确认测试" : undefined} />
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            <CatCard line="offline" label="线下节点" left={s.offlineLeft} total={s.total} />
            <CatCard line="interop" label="系统不互通" left={s.interopLeft} total={s.total} />
            <CatCard line="mobile" label="无法实现移动端" left={s.mobileLeft} total={s.total} />
          </div>
        </div>
      </div>

      {/* 台账 */}
      <section className="rounded-[20px] p-5" style={{ background: "linear-gradient(180deg, rgba(255,255,255,0.66), rgba(255,255,255,0.48))", boxShadow: "inset 0 1px 0 rgba(255,255,255,0.9), inset 0 0 0 0.5px rgba(255,255,255,0.6), 0 10px 28px -22px rgba(23,42,80,0.3)" }}>
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
            <ListChecks className="h-4 w-4 text-[color:var(--tint)]" aria-hidden="true" />
            节点台账
            <span className="badge badge-plain !h-[20px] text-[11px]">{s.total} 个节点 · 按要紧程度排</span>
          </h2>
          <div className="seg seg-mini ml-auto w-fit" role="group" aria-label="筛选节点">
            {FILTERS.map((f) => (
              <button key={f.key} type="button" className={cn(filter === f.key && "on")} onClick={() => setFilter(f.key)}>
                {f.label} {counts[f.key]}
              </button>
            ))}
          </div>
        </div>

        {/* 结束日分级图例 */}
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-[14px] px-3.5 py-2.5" style={{ background: "rgba(255,255,255,0.42)", boxShadow: "inset 0 0 0 0.5px rgba(255,255,255,0.65), inset 0 0 0 0.5px rgba(0,0,0,0.035)" }}>
          <span className="text-xs font-semibold text-[color:var(--ink-2)]">结束日分级</span>
          {(["normal", "due_soon", "overdue_1", "overdue_2", "overdue_3"] as const).map((g) => (
            <LedgerGradePill key={g} grade={g} label={LEDGER_GRADE_LABEL[g]} className="!h-[23px] !text-[12px]" />
          ))}
          <span className="ml-auto text-[11.5px] text-[color:var(--ink-2)]">只对在办的节点计时,关闭 / 上线后停止</span>
        </div>

        {s.total === 0 ? (
          <p className="mt-4 text-[13.5px] text-[color:var(--ink-2)]">这个流程没有诊断出要改造的问题节点。</p>
        ) : visible.length === 0 ? (
          <p className="mt-4 text-[13.5px] text-[color:var(--ink-2)]">
            {filter === "mine" ? "现在没有在等你的节点。" : filter === "overdue" ? "没有逾期的节点,一切都在正轨上。" : "没有临期的节点。"}
          </p>
        ) : (
          <>
            <NodeGroup title="分行解决" hint="待开发、开发中由 CTO 更新;移交测试后由负责人推进、PM 确认" nodes={branch} flash={flashKeys} onOpen={setOpenNode} onAsk={setAskTo} me={me} project={project} />
            <NodeGroup title="总行解决" hint="负责人 BH 推进(没指定则 PM 兼管),PM 确认后关闭" nodes={hq} flash={flashKeys} onOpen={setOpenNode} onAsk={setAskTo} me={me} project={project} />
          </>
        )}
      </section>

      {/* 节点详情抽屉:AnimatePresence 让它有来有去——关闭时真的卸载,退出比进入快 */}
      <AnimatePresence>
        {openNode && (
          <LedgerDrawer
            ledger={ledger}
            nodeKey={openNode}
            project={project}
            onClose={() => setOpenNode(null)}
            onChanged={handleLedger}
          />
        )}
      </AnimatePresence>

      {/* 行内确认 / 推进的「写说明」弹层 */}
      {askNode && askTo && (
        <StateNoteDialog
          n={askNode}
          to={askTo.to}
          projectId={project.id}
          onClose={() => setAskTo(null)}
          onDone={(v, auto) => {
            setAskTo(null);
            handleLedger(v);
            if (auto) toast.success("全部节点都处理完了", { description: "项目已交给 PMO 做最终确认" });
          }}
        />
      )}
    </div>
  );
}

/* ---- 总览条的小卡 ---- */

function TrackCard({ k, v, unit, note, warn }: { k: string; v: number; unit: string; note?: string; warn?: boolean }) {
  // 变化的数字:240ms 透明度过渡(key=值)
  const valueFade = useValueFade();
  return (
    <div className="rounded-[16px] px-4 py-3" style={{ background: "rgba(255,255,255,0.5)", boxShadow: "inset 0 0 0 0.5px rgba(255,255,255,0.7), inset 0 0 0 0.5px rgba(0,0,0,0.04)" }}>
      <div className="text-xs font-semibold text-[color:var(--ink-2)]">{k}</div>
      <div className="mt-1.5 flex items-baseline gap-1">
        <motion.b key={v} {...valueFade} className="text-[22px] font-bold leading-none tabular-nums text-neutral-900">
          {v}
        </motion.b>
        <small className="text-[13px] font-normal text-[color:var(--ink-2)]">{unit}</small>
      </div>
      {note && <div className={cn("mt-1 text-[11.5px]", warn ? "text-[color:var(--red-deep)]" : "text-[color:var(--ink-3)]")}>{note}</div>}
    </div>
  );
}

function CatCard({ line, label, left, total }: { line: string; label: string; left: number; total: number }) {
  return (
    <div className="flex items-center gap-2 rounded-[16px] px-4 py-2.5 text-[13px] font-medium" style={{ background: "rgba(255,255,255,0.5)", boxShadow: "inset 0 0 0 0.5px rgba(255,255,255,0.7), inset 0 0 0 0.5px rgba(0,0,0,0.04)" }}>
      <i className="size-[9px] shrink-0 rounded-full" style={{ background: ledgerLineDot(line) }} aria-hidden="true" />
      {label}
      <b className="ml-auto text-[15px] font-semibold tabular-nums text-neutral-900">
        {left}
        <small className="ml-0.5 text-[12px] font-normal text-[color:var(--ink-3)]"> / {total} 剩</small>
      </b>
    </div>
  );
}

/* ---- 一组节点表 ---- */

function NodeGroup({
  title,
  hint,
  nodes,
  flash,
  onOpen,
  onAsk,
  me,
  project,
}: {
  title: string;
  hint: string;
  nodes: LedgerNode[];
  /** 刚被改过的节点(行上放一次确认高亮淡出) */
  flash: Set<string>;
  onOpen: (key: string) => void;
  onAsk: (v: { key: string; to: string }) => void;
  me: SessionUser;
  project: ProjectView;
}) {
  if (nodes.length === 0) return null;
  const late = nodes.filter((n) => n.grade === "overdue_1" || n.grade === "overdue_2" || n.grade === "overdue_3").length;
  const soon = nodes.filter((n) => n.grade === "due_soon").length;
  return (
    <div className="mt-3.5 overflow-hidden rounded-[16px]" style={{ background: "rgba(255,255,255,0.55)", boxShadow: "inset 0 0 0 0.5px rgba(255,255,255,0.7), inset 0 0 0 0.5px rgba(0,0,0,0.035)" }}>
      <div className="flex flex-wrap items-center gap-2.5 px-4 py-3" style={{ background: "rgba(255,255,255,0.35)" }}>
        <b className="text-[15px] font-semibold text-neutral-900">{title}</b>
        <span className="text-[12.5px] text-[color:var(--ink-2)]">{hint}</span>
        {late > 0 ? (
          <span className="badge badge-warn ml-auto !h-[22px] text-[11.5px]">逾期 {late}</span>
        ) : soon > 0 ? (
          <span className="badge badge-amber ml-auto !h-[22px] text-[11.5px]">临期 {soon}</span>
        ) : (
          <span className="badge badge-plain ml-auto !h-[22px] text-[11.5px]">没有逾期</span>
        )}
      </div>
      {nodes.map((n) => (
        <NodeRow key={n.nodeKey} n={n} flash={flash.has(n.nodeKey)} onOpen={onOpen} onAsk={onAsk} me={me} project={project} />
      ))}
    </div>
  );
}

/* ---- 一行节点 ---- */

function NodeRow({
  n,
  flash,
  onOpen,
  onAsk,
  me,
  project,
}: {
  n: LedgerNode;
  /** 这次改动刚落在这一行:放一次绿色薄纱淡出(确认反馈,900ms 内结束,不闪烁) */
  flash: boolean;
  onOpen: (key: string) => void;
  onAsk: (v: { key: string; to: string }) => void;
  me: SessionUser;
  project: ProjectView;
}) {
  void project;
  const due = ledgerDueLines(n);
  const top = n.grade === "overdue_3";
  const late = n.grade === "overdue_1" || n.grade === "overdue_2";
  // 行内主操作:已移交测试 → 确认测试状态;已解决待确认 → 确认关闭
  const confirmTo = n.state === "handed_test" ? "testing" : n.state === "resolved" ? "closed" : "";
  const showConfirm = !!confirmTo && n.can.state;
  // 其余能直接往下走的状态:行内另给一颗「推进」(主操作仍是看详情)
  const forwardTo = !showConfirm && n.can.state ? n.transitions.find((to) => transitionMeta(n.state, to).tone === "forward") : null;
  const sub = [n.system && n.from ? `${n.system} ← ${n.from}` : n.system, n.waitingOn && n.waitingOnId !== me.id ? `等 ${n.waitingOn}` : ""].filter(Boolean).join(" · ");
  return (
    <div
      className={cn(
        "relative grid min-h-[60px] items-center gap-x-3 gap-y-1.5 px-4 py-2.5",
        "grid-cols-[34px_minmax(0,1fr)] md:grid-cols-[34px_minmax(0,1.7fr)_110px_118px_88px_118px_150px]",
        top && "bg-[rgba(168,32,26,0.07)] shadow-[inset_3px_0_0_#a8201a]",
        late && !top && "bg-[rgba(255,59,48,0.045)]",
      )}
    >
      {/* 确认反馈:整层薄纱做透明度淡出(globals.css 的 .row-flash),动画走完由父组件摘掉 */}
      {flash && <span className="row-flash" aria-hidden="true" />}
      <LedgerIdxBead node={n} />
      <div className="min-w-0">
        <b className="block truncate text-[15px] font-semibold leading-snug text-neutral-900">{n.name}</b>
        <span className="block truncate text-[12.5px] leading-snug text-[color:var(--ink-2)]">
          {sub || (n.stateNote ? n.stateNote : n.implLabel)}
        </span>
      </div>
      <span className={cn(ledgerStateClass(n.state), "!h-[24px] justify-self-start text-[12.5px]")}>{n.stateLabel}</span>
      <span className="hidden items-center gap-2 text-[13.5px] font-medium text-neutral-900 md:flex">
        <Avatar name={n.ownerIsCto ? "C" : n.ownerName || "?"} size={26} />
        <span className="truncate">{n.ownerIsCto ? "CTO" : n.ownerName || "PM"}</span>
      </span>
      <span className="hidden text-[14px] font-semibold tabular-nums md:block" style={{ color: due.tone }}>
        {due.main}
        <small className="block text-xs font-normal text-[color:var(--ink-2)]">{due.sub}</small>
      </span>
      <LedgerGradePill grade={n.grade} label={n.gradeLabel} className="hidden justify-self-start md:inline-flex" />
      <div className="col-span-2 flex justify-end gap-2 md:col-span-1">
        {showConfirm && (
          <button type="button" onClick={() => onAsk({ key: n.nodeKey, to: confirmTo })} className="btn btn-primary !h-8 shrink-0 !px-3 text-[12.5px]">
            {n.state === "handed_test" ? "确认测试状态" : "确认关闭"}
          </button>
        )}
        {forwardTo && (
          <button type="button" onClick={() => onAsk({ key: n.nodeKey, to: forwardTo })} className="btn btn-glass !h-8 shrink-0 !px-3 text-[12.5px]">
            推进
          </button>
        )}
        <button type="button" onClick={() => onOpen(n.nodeKey)} className="btn btn-glass !h-8 shrink-0 !px-3 text-[12.5px]">
          看详情
        </button>
      </div>
    </div>
  );
}

/* ---- 待 PMO 确认:最终确认面板 ---- */

function ConfirmPanel({
  ledger,
  project,
  onRefresh,
}: {
  ledger: LedgerView;
  project: ProjectView;
  onRefresh: () => Promise<void>;
}) {
  const s = ledger.summary;
  const paused = ledger.nodes.filter((n) => n.state === "paused_online");
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const canConfirm = ledger.can.confirm;

  const decide = async (decision: "approve" | "reject") => {
    setBusy(true);
    try {
      await authFetch(`/api/projects/${project.id}/completion`, {
        method: "POST",
        body: JSON.stringify({
          decision,
          note: note.trim(),
          ...(decision === "reject" ? { nodes: ledger.nodes.filter((n) => pick.has(n.nodeKey)).map((n) => ({ line: n.line, key: n.nodeKey })) } : {}),
        }),
      });
      if (decision === "approve") {
        toast.success("已通过最终确认", { description: `「${project.name}」已标记为完成` });
      } else {
        toast.success("已退回", { description: `点名了 ${pick.size} 个节点退回上一个状态,项目回到推进中` });
      }
      setPick(new Set());
      setNote("");
      await onRefresh();
    } catch (e) {
      toast.error("操作失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-[20px] p-5" style={{ background: "linear-gradient(180deg, rgba(240,240,255,0.6), rgba(255,255,255,0.5))", boxShadow: "inset 0 1px 0 rgba(255,255,255,0.9), inset 0 0 0 0.5px rgba(88,86,214,0.28), 0 10px 28px -22px rgba(23,42,80,0.3)" }}>
      <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
        全部节点已处理完,等最终确认
        <span className="badge badge-indigo !h-[22px] text-[11.5px]">{canConfirm ? "轮到 PMO 确认" : "等 PMO 确认"}</span>
        <span className="badge badge-plain ml-auto !h-[22px] text-[11.5px]">通过后项目完成;退回要点名节点并写原因</span>
      </h2>

      <div className="mt-3 grid gap-2 text-[13.5px] leading-relaxed text-neutral-900 sm:grid-cols-3">
        <div className="rounded-[16px] bg-white/60 px-4 py-3">
          已关闭或上线 <b className="font-semibold tabular-nums">{s.done}</b> / {s.total}
          {paused.length > 0 && (
            <>
              ,另有 <b className="font-semibold tabular-nums">{paused.length}</b> 个暂不上线
            </>
          )}
        </div>
        <div className="rounded-[16px] bg-white/60 px-4 py-3">
          总行还剩 <b className="font-semibold tabular-nums">{s.hqLeft}</b> · 分行还剩 <b className="font-semibold tabular-nums">{s.branchLeft}</b>
        </div>
        <div className="rounded-[16px] bg-white/60 px-4 py-3">
          {s.maxOverdueDays > 0 ? (
            <>
              最长逾期 <b className="font-semibold tabular-nums text-[color:var(--red-deep)]">{s.maxOverdueDays}</b> 天
            </>
          ) : (
            "没有逾期的节点"
          )}
        </div>
      </div>

      {paused.length > 0 && (
        <div className="mt-3 rounded-[16px] bg-white/60 px-4 py-3">
          <b className="text-[13.5px] font-semibold text-neutral-900">暂不上线的节点({paused.length} 个)</b>
          <ul className="mt-1.5 grid gap-1">
            {paused.map((n) => (
              <li key={n.nodeKey} className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
                <span className="font-medium text-neutral-900">{n.name}</span>
                <span className="text-[color:var(--ink-2)]">{n.stateNote || "没有写原因"}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {canConfirm ? (
        <div className="mt-4 border-t border-[rgba(88,86,214,0.18)] pt-3.5">
          <b className="text-[13.5px] font-semibold text-neutral-900">退回(可选)</b>
          <p className="mt-1 text-xs leading-relaxed text-[color:var(--ink-2)]">
            个别节点要重做时,勾选要退回的节点并写原因;已关闭的退回「已解决待确认」,已上线的退回「测试中」,其余不变。项目整体回到推进中。
          </p>
          <div className="mt-2 grid gap-1 sm:grid-cols-2">
            {ledger.nodes
              .filter((n) => n.state === "closed" || n.state === "online")
              .map((n) => (
                <label key={n.nodeKey} className="flex cursor-pointer items-center gap-2 rounded-xl px-2 py-1.5 text-[13px] transition hover:bg-white/70">
                  <input
                    type="checkbox"
                    checked={pick.has(n.nodeKey)}
                    onChange={(e) =>
                      setPick((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(n.nodeKey);
                        else next.delete(n.nodeKey);
                        return next;
                      })
                    }
                    className="accent-[color:var(--tint)]"
                  />
                  <span className="min-w-0 truncate font-medium text-neutral-900">{n.name}</span>
                  <span className="shrink-0 text-[11px] text-[color:var(--ink-3)]">{n.stateLabel}</span>
                </label>
              ))}
          </div>
          <div className="mt-2.5">
            <Field label="确认意见" hint={pick.size > 0 ? "退回必填" : "通过时可留一句存档说明(选填)"} required={pick.size > 0}>
              <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={pick.size > 0 ? "如:回写字段与分行台账对不上,请补齐后再提" : "如:三类节点全部落实,同意归档"} className="min-h-[64px] !text-[13px]" />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-2.5">
            <button
              type="button"
              disabled={busy || pick.size === 0 || !note.trim()}
              onClick={() => void decide("reject")}
              title={pick.size === 0 ? "勾选要退回的节点" : !note.trim() ? "退回要写原因" : undefined}
              className="btn btn-glass !h-10 !px-5 text-[color:var(--red-deep)] disabled:opacity-50"
            >
              退回选中的 {pick.size} 个节点
            </button>
            <button type="button" disabled={busy} onClick={() => void decide("approve")} className="btn btn-primary ml-auto !h-10 !px-5 disabled:opacity-50">
              通过 · 项目完成
            </button>
          </div>
        </div>
      ) : (
        <p className="mt-3 text-[13px] leading-relaxed text-[color:var(--ink-2)]">等 PMO 过一遍上面的汇总做最终确认;通过后项目完成,有问题的节点会被点名退回。</p>
      )}
    </section>
  );
}

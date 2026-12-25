"use client";

/**
 * 节点台账的基础件:项目六格状态轨、结束日分级胶囊、节点序号珠、状态串与迁移按钮的归类。
 * 只做展示与纯函数,不发请求;台账标签页(ledger-tab)与节点详情抽屉(ledger-drawer)由它们拼装。
 * 视觉照 design/liquid-glass/node-ledger.html 的屏 A / 屏 B:三类节点配色固定(线下=绿、不互通=靛、无法移动端=琥珀)。
 */

import { useId } from "react";
import { motion } from "motion/react";
import type { LedgerGrade, LedgerNode, LedgerNodeState, ProjectView } from "@/lib/types";
import { LEDGER_STATE_LABEL, fmtDate } from "@/lib/labels";
import { DUR, EASE_OUT } from "@/lib/motion";
import { cn } from "@/lib/utils";

/* ---- 三类节点的固定配色:线下 = 绿、系统不互通 = 靛、无法实现移动端 = 琥珀 ---- */

export function ledgerLineDot(line: string): string {
  if (line === "interop") return "var(--indigo)";
  if (line === "mobile") return "var(--amber)";
  return "var(--green)";
}

/** 节点序号珠:圆底按推进线配色 */
export function LedgerIdxBead({ node, size = 30 }: { node: Pick<LedgerNode, "line" | "step">; size?: number }) {
  return (
    <span
      className="grid shrink-0 place-items-center rounded-full font-bold tabular-nums"
      style={{
        width: size,
        height: size,
        fontSize: size >= 34 ? 15 : 12.5,
        background: cn(
          node.line === "interop" ? "var(--indigo-soft)" : node.line === "mobile" ? "var(--amber-soft)" : "var(--green-soft)",
        ),
        color: node.line === "interop" ? "var(--indigo-deep)" : node.line === "mobile" ? "var(--amber-deep)" : "var(--green-deep)",
      }}
      aria-hidden="true"
    >
      {node.step}
    </span>
  );
}

/* ---- 结束日分级胶囊(设计稿的 lv-*) ---- */

const GRADE_PILL: Record<string, { cls: string; dot: string }> = {
  normal: { cls: "bg-[rgba(120,120,128,0.1)] text-[color:var(--ink-2)]", dot: "var(--ink-3)" },
  due_soon: { cls: "bg-[rgba(255,214,10,0.2)] text-[#7a5a00]", dot: "#d99e00" },
  overdue_1: { cls: "bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]", dot: "var(--amber)" },
  overdue_2: { cls: "bg-[color:var(--red-soft)] text-[color:var(--red-deep)]", dot: "var(--red)" },
  overdue_3: { cls: "bg-[#a8201a] text-white shadow-[0_0_0_3.5px_rgba(168,32,26,0.14)]", dot: "#ffffff" },
  not_started: { cls: "bg-[rgba(120,120,128,0.1)] text-[color:var(--ink-3)]", dot: "transparent" },
  none: { cls: "bg-[rgba(120,120,128,0.1)] text-[color:var(--ink-3)]", dot: "transparent" },
};

/** 结束日分级胶囊:临期黄、一级橙、二级浅红、三级深红实底带红边;未开始 / 不计时为灰 */
export function LedgerGradePill({ grade, label, className }: { grade: LedgerGrade; label?: string; className?: string }) {
  const g = GRADE_PILL[grade] ?? GRADE_PILL.none;
  return (
    <span
      className={cn(
        "inline-flex h-[26px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[12.5px] font-semibold tabular-nums",
        g.cls,
        className,
      )}
    >
      {g.dot !== "transparent" && <i className="size-[7px] rounded-full" style={{ background: g.dot }} aria-hidden="true" />}
      {label ?? grade}
    </span>
  );
}

/* ---- 结束日列的两行字:日期 + 还剩 / 逾期几天 ---- */

export function ledgerDueLines(n: Pick<LedgerNode, "grade" | "dueDate" | "overdueDays" | "remainDays" | "state">): { main: string; sub: string; tone: string } {
  if (n.grade === "not_started") return { main: n.dueDate ? fmtDate(n.dueDate) : "—", sub: "未开始", tone: "var(--ink-2)" };
  if (n.grade === "none") return { main: n.dueDate ? fmtDate(n.dueDate) : "—", sub: "不计时", tone: "var(--ink-2)" };
  if (n.overdueDays > 0) return { main: fmtDate(n.dueDate), sub: `逾期 ${n.overdueDays} 天`, tone: n.grade === "overdue_3" ? "#a8201a" : "var(--red-deep)" };
  const sub = n.remainDays > 0 ? `还剩 ${n.remainDays} 天` : n.remainDays === 0 ? "今天到期" : "";
  return { main: fmtDate(n.dueDate), sub, tone: n.grade === "due_soon" ? "var(--amber-deep)" : "inherit" };
}

/* ---- 状态迁移:界面上每个目标状态一颗按钮;退回类用警示色 ---- */

/** 一条迁移怎么呈现:forward = 正常往下走,rollback = 退回(红色),pause = 暂不上线(琥珀) */
export type TransitionTone = "forward" | "rollback" | "pause";

const TRANSITION_META: Record<string, { label: string; tone: TransitionTone }> = {
  "pending_start>running": { label: "启动推进", tone: "forward" },
  "running>resolved": { label: "标记已解决", tone: "forward" },
  "resolved>closed": { label: "确认关闭", tone: "forward" },
  "resolved>running": { label: "退回推进中", tone: "rollback" },
  "pending_dev>developing": { label: "开始开发", tone: "forward" },
  "developing>handed_test": { label: "移交测试", tone: "forward" },
  "handed_test>testing": { label: "确认测试状态", tone: "forward" },
  "testing>ready_online": { label: "测试通过", tone: "forward" },
  "testing>developing": { label: "退回开发中", tone: "rollback" },
  "testing>paused_online": { label: "转暂不上线", tone: "pause" },
  "ready_online>online": { label: "确认已上线", tone: "forward" },
  "ready_online>paused_online": { label: "转暂不上线", tone: "pause" },
  "paused_online>testing": { label: "回到测试中", tone: "forward" },
  "online>testing": { label: "退回测试中", tone: "rollback" },
};

export function transitionMeta(from: string, to: string): { label: string; tone: TransitionTone } {
  return TRANSITION_META[`${from}>${to}`] ?? { label: LEDGER_STATE_LABEL[to] ?? to, tone: "forward" };
}

/* ---- 节点的状态串(抽屉里):总行 / 分行各一条主链,当前高亮、走过变绿 ---- */

const HQ_CHAIN: LedgerNodeState[] = ["pending_start", "running", "resolved", "closed"];
const BRANCH_CHAIN: LedgerNodeState[] = ["pending_dev", "developing", "handed_test", "testing", "ready_online", "online"];

/** 状态串的步骤:主链 + 现在是否停在链外(暂不上线) */
export function stateChain(n: Pick<LedgerNode, "impl" | "state">): { chain: LedgerNodeState[]; current: number; offChain: boolean } {
  const chain = n.impl === "branch" ? BRANCH_CHAIN : HQ_CHAIN;
  const idx = chain.indexOf(n.state as LedgerNodeState);
  // 暂不上线不在主链上:主链照画,另加一枚「暂不上线」标
  return { chain, current: idx, offChain: idx < 0 };
}

export function LedgerStateSteps({ n }: { n: Pick<LedgerNode, "impl" | "state"> }) {
  const { chain, current, offChain } = stateChain(n);
  return (
    <div>
      <div className="flex items-center">
        {chain.map((s, i) => (
          <span key={s} className="flex flex-1 items-center last:flex-none" aria-hidden="true">
            <span
              className={cn(
                "size-[11px] shrink-0 rounded-full",
                i === current
                  ? "bg-[color:var(--tint)] shadow-[0_0_0_3.5px_rgba(0,113,227,0.16)]"
                  : i < current
                    ? "bg-[color:var(--green)]"
                    : "bg-[rgba(120,120,128,0.22)]",
              )}
            />
            {i < chain.length - 1 && <span className={cn("h-[2px] flex-1", i < current ? "bg-[rgba(52,199,89,0.5)]" : "bg-[rgba(120,120,128,0.18)]")} />}
          </span>
        ))}
      </div>
      <div className="mt-1.5 flex justify-between text-[11px] font-medium leading-tight text-[color:var(--ink-2)]">
        {chain.map((s, i) => (
          <span key={s} className={cn("flex-1", i < chain.length - 1 && "pr-1", i === current && "font-semibold text-[color:var(--tint-deep)]", i === chain.length - 1 && "flex-none text-right")}>
            {LEDGER_STATE_LABEL[s]}
          </span>
        ))}
      </div>
      {offChain && (
        <p className="mt-2 flex items-center gap-2 text-[12px] text-[color:var(--ink-2)]">
          这个节点现在<b className="font-semibold text-[color:var(--amber-deep)]">暂不上线</b>,等最终确认时由 PMO 判断;可以回到测试中。
        </p>
      )}
    </div>
  );
}

/* ---- 「等我处理」筛选:这个节点现在是不是在等我 ---- */

/** 这个节点是不是在等当前登录人:等的人是自己;等 PM 一方时主负责 PM / 被交付管理的 BH 算;等 CTO 时 CTO 岗位算 */
export function nodeWaitsOnMe(n: LedgerNode, me: { id: string; jobRole: string }, project: ProjectView): boolean {
  if (n.waitingOnId) return n.waitingOnId === me.id;
  if (!n.waitingOn) return false;
  if (n.waitingOn === "CTO") return me.jobRole === "cto";
  if (n.waitingOn.startsWith("PM")) return me.id === project.leadPmId || (!!project.managerId && me.id === project.managerId);
  return n.waitingOnId === me.id;
}

/* ---- 项目六格状态轨:没有阶段与关卡,只有项目状态(设计稿的 life) ---- */

/**
 * 台账项目的状态轨:PMO 初析 → 指派 PM → PM 分析定责 → CTO 评估(需要时) → 推进中 → PMO 最终确认。
 * 新流程(2026-12-25 起,newFlow)变成七格:PMO 初析 → 指派 PM → PM 核实 → (流程优化 | CTO 评估) → 推进中 → PMO 最终确认,
 * 「流程优化」与「CTO 评估」是同一位置的两种走法(分线后只亮其中一种,优化线不经过推进中,该格记「未涉及」);
 * 老流程项目(newFlow 不传或 false)仍显示原来的六格。
 * phase:分析阶段传 project.intake.phase(triage / assign / verify / advance / assess / motion),之后传 running / confirm / done。
 */
export function LedgerLifeRail({
  project,
  phase,
  className,
  newFlow,
  branchValue,
}: {
  project: ProjectView;
  phase: string;
  className?: string;
  /** 新流程:七格(含 PM 核实与流程优化 / CTO 评估的分叉) */
  newFlow?: boolean;
  /** 分线结果:未判断为 null;custom = CTO 评估线,motion = 流程优化线 */
  branchValue?: "custom" | "motion" | null;
}) {
  const stage = project.stages[0];
  const review = project.review;
  const assessInvolved = !!review; // 台账模式没有别的关卡:有评审单就是走过 CTO 评估
  // 六格里走到第几格(1 起);done 时全部完成
  const now =
    phase === "done"
      ? 7
      : phase === "confirm" || (phase === "motion" && project.completionStatus === "pending")
        ? 6
        : phase === "running"
          ? 5
          : phase === "assess"
            ? 4
            : phase === "motion"
              ? 4
              : phase === "advance"
                ? 4
                : phase === "verify"
                  ? 3
                  : phase === "assign"
                    ? 2
                    : 1;
  const ctoSkipped = now > 4 && !assessInvolved; // 直接提交、没经过 CTO 评估:这一格记「未涉及」
  const motionLine = newFlow && branchValue === "motion";
  const runningDays = (() => {
    const since = stage?.exitedAt ?? project.startedAt;
    if (!since || now < 5) return 0;
    return Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 86_400_000));
  })();

  const cells: { label: string; sub: string; hint?: string; kind: "done" | "now" | "todo" | "skip"; n?: number }[] = [
    {
      label: "PMO 初析",
      sub: project.triageDoneAt ? fmtDate(project.triageDoneAt) : now === 1 ? "进行中" : "",
      kind: now > 1 ? (project.triageDoneAt ? "done" : "done") : "now",
    },
    {
      label: "指派 PM",
      sub: project.startedAt ? fmtDate(project.startedAt) : now === 2 ? "进行中" : "",
      kind: now > 2 ? "done" : now === 2 ? "now" : "todo",
    },
    newFlow
      ? {
          label: "PM 核实",
          sub:
            now > 3
              ? branchValue === "custom"
                ? "含分行自定义节点"
                : branchValue === "motion"
                  ? "转流程优化"
                  : "已定线"
              : now === 3
                ? "标分行自定义节点"
                : "",
          hint: now === 3 ? "看流程图,把分行自定义的节点标出来并写一句原因;然后定走科技经办还是流程优化" : undefined,
          kind: now > 3 ? "done" : now === 3 ? "now" : "todo",
        }
      : {
          label: "PM 分析定责",
          // 分析分两步:先原因分析(全部问题节点,含不互通),写齐后才录实施方案;悬停有完整说法
          sub: now > 3 ? (review?.submittedAt ? `${fmtDate(review.submittedAt)} 提交` : fmtDate(stage?.exitedAt ?? "")) : now === 3 ? "原因分析 → 实施方案" : "",
          hint: now === 3 ? "两步:① 原因分析(全部问题节点,含系统不互通)→ ② 实施方案(怎么线上化、总行 / 分行、结束日与负责人)" : undefined,
          kind: now > 3 ? "done" : now === 3 ? "now" : "todo",
        },
    // 第四格:两条线的分叉——custom 走 CTO 评估,motion 停在流程优化;还没定线时两样都写、灰着
    motionLine
      ? {
          label: "流程优化",
          sub: phase === "done" ? "已完成" : now > 4 ? "已上报完成,等 PMO 最终确认" : "动议在另一个系统提交后在这里上报进度",
          hint: "在另一个系统提交流程优化动议,回来登记并持续上报进度:已提交 / 优化中 / 已完成",
          kind: phase === "done" || now > 4 ? "done" : "now",
        }
      : newFlow
        ? {
            label: branchValue === "custom" ? "CTO 评估" : "流程优化 / CTO 评估",
            sub:
              branchValue === "custom"
                ? now > 4
                  ? review?.status === "approved"
                    ? `${fmtDate(review.decidedAt)} 通过`
                    : "已通过"
                  : now === 4
                    ? phase === "advance"
                      ? "PM 分析中,随后移交 CTO"
                      : "评估中"
                    : ""
                : "",
            kind: now > 4 ? "done" : now === 4 ? "now" : "todo",
          }
        : {
            label: "CTO 评估",
            sub: ctoSkipped ? "未涉及" : review?.status === "approved" ? `${fmtDate(review.decidedAt)} 通过` : now === 4 ? "评估中" : "",
            kind: ctoSkipped ? "skip" : now > 4 ? "done" : now === 4 ? "now" : "todo",
          },
    {
      label: "推进中",
      // 优化线没有节点台账:这一格记「未涉及」
      sub: motionLine ? "未涉及" : now > 5 ? "已完成" : now === 5 ? (runningDays > 0 ? `已 ${runningDays} 天` : "刚开始") : "等全部节点完成",
      kind: motionLine ? "skip" : now > 5 ? "done" : now === 5 ? "now" : "todo",
    },
    {
      label: "PMO 最终确认",
      sub: phase === "confirm" || (phase === "motion" && project.completionStatus === "pending") ? "待确认" : phase === "done" ? (project.completedAt ? `${fmtDate(project.completedAt)} 通过` : "已确认") : "等全部节点完成",
      kind: phase === "done" ? "done" : phase === "confirm" || (phase === "motion" && project.completionStatus === "pending") ? "now" : "todo",
    },
  ];

  // 「当前步」指示点的平滑移动:layoutId 在格与格之间做一次 morph(240ms)。
  // id 按实例生成——同一页面可能同时挂两条轨(项目页顶部 + 承接页),共享 id 会互相抢动画
  const nowId = `${useId()}-rail-now`;
  return (
    <ol
      className={cn("flex min-w-[620px] items-start rounded-[20px] px-4 py-4", className)}
      style={{
        background: "linear-gradient(180deg, rgba(255,255,255,0.62), rgba(255,255,255,0.44))",
        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.9), inset 0 0 0 0.5px rgba(255,255,255,0.6), inset 0 0 0 0.5px rgba(0,0,0,0.03), 0 10px 28px -22px rgba(23,42,80,0.3)",
      }}
      aria-label="项目状态"
    >
      {cells.map((c, i) => (
        <li key={c.label} className="flex min-w-0 flex-1 flex-col items-center text-center">
          <div className="flex w-full items-center">
            {/* 左连线:灰底 + 绿色填充层,走过的用 scaleX 从 0→1 过渡(transform,240ms) */}
            <span className={cn("relative h-[2.5px] flex-1 overflow-hidden rounded", i === 0 ? "bg-transparent" : "bg-[rgba(120,120,128,0.16)]")}>
              {i > 0 && (
                <motion.span
                  className="absolute inset-0 origin-left rounded bg-[rgba(52,199,89,0.5)]"
                  initial={false}
                  animate={{ scaleX: c.kind !== "todo" ? 1 : 0 }}
                  transition={{ duration: DUR.base, ease: EASE_OUT }}
                />
              )}
            </span>
            <motion.span
              {...(c.kind === "now" ? { layoutId: nowId, transition: { layout: { duration: DUR.base, ease: EASE_OUT } } } : {})}
              className={cn(
                "grid size-8 shrink-0 place-items-center rounded-full text-[13px] font-bold",
                c.kind === "done" && "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]",
                c.kind === "now" && "bg-gradient-to-b from-[#2b95ff] to-[#0071e3] text-white shadow-[0_0_0_4px_rgba(0,113,227,0.16),0_4px_12px_-4px_rgba(0,113,227,0.6)]",
                c.kind === "todo" && "bg-[rgba(120,120,128,0.14)] text-[color:var(--ink-3)]",
                c.kind === "skip" && "bg-[rgba(120,120,128,0.14)] text-[color:var(--ink-2)]",
              )}
              role="img"
              aria-label={`${c.label}:${c.kind === "done" ? "已完成" : c.kind === "now" ? "进行中" : c.kind === "skip" ? "未涉及" : "未开始"}`}
            >
              {c.kind === "done" ? "✓" : c.kind === "skip" ? "–" : i + 1}
            </motion.span>
            {/* 右连线:这一格已办结才点亮,同样走 scaleX */}
            <span className={cn("relative h-[2.5px] flex-1 overflow-hidden rounded", i === cells.length - 1 ? "bg-transparent" : "bg-[rgba(120,120,128,0.16)]")}>
              {i < cells.length - 1 && (
                <motion.span
                  className="absolute inset-0 origin-left rounded bg-[rgba(52,199,89,0.5)]"
                  initial={false}
                  animate={{ scaleX: c.kind === "done" ? 1 : 0 }}
                  transition={{ duration: DUR.base, ease: EASE_OUT }}
                />
              )}
            </span>
          </div>
          <span
            className={cn("mt-1.5 block px-1 text-[13px] font-semibold leading-tight", c.kind === "now" ? "text-[color:var(--tint-deep)]" : c.kind === "todo" ? "text-[color:var(--ink-3)]" : "text-[color:var(--ink-2)]")}
            title={c.hint}
          >
            {c.label}
          </span>
          <span className="mt-0.5 block min-h-[15px] px-1 text-[11px] leading-tight tabular-nums text-[color:var(--ink-3)]">{c.sub}</span>
        </li>
      ))}
    </ol>
  );
}

/** 台账项目当前的一句话状态(项目页元信息行与页头徽章用)。
 *  pending:优化线动议上报完成、正在等 PMO 最终确认(custom 线与老项目走 completionStatus 的同一机制,由调用方传) */
export function ledgerPhaseBadge(phase: string, status: string, pending = false): { label: string; cls: string } {
  if (status === "done") return { label: "已完成", cls: "badge badge-ok" };
  if (status === "cancelled") return { label: "已取消", cls: "badge badge-warn" };
  if (status === "on_hold") return { label: "已搁置", cls: "badge badge-plain" };
  if (phase === "confirm" || (phase === "motion" && pending)) return { label: "待 PMO 确认", cls: "badge badge-indigo" };
  if (phase === "motion") return { label: "流程优化中", cls: "badge badge-blue" };
  if (phase === "verify") return { label: "待 PM 核实", cls: "badge badge-amber" };
  if (phase === "running") return { label: "推进中", cls: "badge badge-blue" };
  if (phase === "assess") return { label: "CTO 评估中", cls: "badge badge-indigo" };
  if (phase === "advance") return { label: "PM 分析中", cls: "badge badge-blue" };
  if (phase === "assign") return { label: "待指派 PM", cls: "badge badge-amber" };
  return { label: "待 PMO 初析", cls: "badge badge-amber" };
}

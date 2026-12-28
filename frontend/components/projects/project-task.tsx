"use client";

/**
 * 方案 A「一步一步走」外壳的基础件：任务卡（卡头 + 小进度 + 分段）与底部固定操作栏、折叠条。
 * 只做结构，不带业务；各阶段的任务卡（intake-* / ledger-* / project-shell)由它们拼装。
 * 样式在 project-page.css(nf-*),颜色圆角全部沿用 globals.css 的 token。
 */

import type { ReactNode } from "react";
import { Check, ChevronDown, CircleCheck, CircleDot, CircleHelp, Info, Lock, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";

/** 一步小进度的状态：ok=已完成（绿勾）、cur=进行中（蓝）、lock=被锁定（锁）、plain=还没到 */
export type StepState = "ok" | "cur" | "lock" | "plain";

/** 卡头一行小进度：① 核对流程图 · 已核对 —— ② 标出分行自定义的节点 · 进行中 —— ③ 定线 */
export function StepChip({ items, tail }: { items: { label: string; state: StepState }[]; tail?: string }) {
  return (
    <div className="nf-stepchip" aria-label="当前步骤">
      {items.map((it, i) => (
        <span key={it.label} className="flex items-center gap-2">
          {i > 0 && <span className="nf-ln" aria-hidden="true" />}
          <span className={cn("s", it.state)}>
            {it.state === "ok" ? <Check aria-hidden="true" /> : it.state === "cur" ? <CircleDot aria-hidden="true" /> : it.state === "lock" ? <Lock aria-hidden="true" /> : null}
            {it.label}
          </span>
        </span>
      ))}
      {tail && <span className="nf-tail">{tail}</span>}
    </div>
  );
}

/** 分步区的一段：序号珠 + 标题 + 提示 + 右侧附件；locked 时整段降透明度、内容不可点 */
export function VSec({
  no,
  state = "plain",
  title,
  hint,
  right,
  lockNote,
  locked,
  last,
  className,
  children,
}: {
  /** 序号（1 起） */
  no: number;
  state?: StepState;
  title: string;
  hint?: ReactNode;
  /** 标题行右侧的附件（按钮 / 标签）,自动靠右 */
  right?: ReactNode;
  /** 锁定说明的一小句（如「先核对流程图」）,带小锁 */
  lockNote?: string;
  locked?: boolean;
  last?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("nf-vsec", no === 1 && "first", last && "last", className)}>
      <div className="nf-vsec-h">
        <span className={cn("nf-vno", state === "cur" && "cur", state === "ok" && "ok")}>{state === "ok" ? <Check aria-hidden="true" /> : no}</span>
        <b>{title}</b>
        {hint && <span className="hint">{hint}</span>}
        {lockNote && (
          <span className="nf-lock-note">
            <Lock aria-hidden="true" />
            {lockNote}
          </span>
        )}
        {right && <span className="ml-auto flex min-w-0 flex-wrap items-center gap-2">{right}</span>}
      </div>
      <div className={cn(locked && "nf-locked")}>{children}</div>
    </div>
  );
}

/** 底部固定操作栏的提示图标 */
export type BarTone = "amber" | "ok" | "info" | "red";

const BAR_ICON: Record<BarTone, ReactNode> = {
  amber: <TriangleAlert style={{ color: "var(--amber)" }} aria-hidden="true" />,
  ok: <CircleCheck style={{ color: "var(--green)" }} aria-hidden="true" />,
  info: <Info style={{ color: "var(--tint)" }} aria-hidden="true" />,
  red: <TriangleAlert style={{ color: "var(--red)" }} aria-hidden="true" />,
};

/** 底部固定操作栏：左边一句「还差什么」，右边主按钮（手机上通栏、上下叠放） */
export function SubmitBar({ tone, text, sub, actions }: { tone: BarTone; text: string; sub?: string; actions?: ReactNode }) {
  return (
    <div className="nf-submit-bar" role="status">
      {BAR_ICON[tone]}
      <span className="miss">
        <b>{text}</b>
        {sub && <span>{sub}</span>}
      </span>
      {actions && (
        <span className="actions flex flex-wrap items-center justify-end gap-2 [&_.spacer]:flex-1">{actions}</span>
      )}
      {!actions && <span className="spacer" />}
    </div>
  );
}

/** 任务卡容器：图标 + 标题 + 标签 + 一句导语 + 小进度 + 分段内容 + 底部操作栏 */
export function TaskCard({
  icon,
  title,
  tag,
  lede,
  stepchip,
  help,
  cardRef,
  children,
  bar,
}: {
  icon: ReactNode;
  title: string;
  /** 卡头标题旁的小标签（如「待确认」「优化中」） */
  tag?: ReactNode;
  lede?: ReactNode;
  stepchip?: ReactNode;
  /** 卡头右侧的问号说明（悬停显示） */
  help?: string;
  cardRef?: React.Ref<HTMLDivElement>;
  children: ReactNode;
  bar?: ReactNode;
}) {
  return (
    <section className="glass-card" aria-label={typeof title === "string" ? title : undefined}>
      <div ref={cardRef} className="nf-task-head">
        <span className="grid size-8 shrink-0 place-items-center [&>svg]:h-[22px] [&>svg]:w-[22px]" style={{ color: "var(--tint)" }} aria-hidden="true">
          {icon}
        </span>
        <h2>{title}</h2>
        {tag}
        <span className="flex-1" />
        {help && (
          <span title={help} className="grid size-7 cursor-help place-items-center rounded-lg text-[color:var(--ink-3)] hover:bg-white/50">
            <CircleHelp className="h-4 w-4" aria-hidden="true" />
          </span>
        )}
      </div>
      {lede && <p className="nf-task-lede">{lede}</p>}
      {stepchip}
      {children}
      {bar}
    </section>
  );
}

/** 折叠条（动态 / 计划 / 流程图 / 概览 / 背景 · 自动诊断 / 成员 / 这一段怎么走）:
 *  受控的 details;open 由父组件管，展开后内容沿用现有标签页的实现。
 *  bare = 展开时不套玻璃卡（整块标签页自带卡片；同时避免 backdrop-filter 祖先把 fixed 弹层困住）;
 *  收起时照旧套卡片，和别的折叠条长得一样 */
export function Fold({
  id,
  title,
  count,
  open,
  onToggle,
  flush,
  bare,
  children,
}: {
  id: string;
  title: string;
  /** 折叠条标题上的小字（条数 / 人 / 个数） */
  count?: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** true = 内容区少一层内边距（整块标签页自带卡片时用） */
  flush?: boolean;
  bare?: boolean;
  children: ReactNode;
}) {
  return (
    <details
      id={`nf-fold-${id}`}
      className={cn("nf-fold", (!bare || !open) && "glass-card")}
      open={open}
      onToggle={(e) => {
        const next = (e.currentTarget as HTMLDetailsElement).open;
        if (next !== open) onToggle(next);
      }}
    >
      <summary>
        {title}
        {count && <span className="n">{count}</span>}
        <span className="chev">
          <ChevronDown className="h-4 w-4" aria-hidden="true" />
        </span>
      </summary>
      <div className={cn("nf-fold-body", flush && "nf-flush")}>{children}</div>
    </details>
  );
}

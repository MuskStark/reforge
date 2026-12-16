"use client";

/**
 * 推进监控的展示小件:状态圆点、状态胶囊、带数字加粗的一句话说明。
 * 工作台与项目卡片共用;文案与配色见 lib/labels.ts(五种状态全部大白话)。
 */

import { Fragment } from "react";
import type { ProgressState } from "@/lib/types";
import { LEDGER_GRADE_LABEL, PROGRESS_LABEL, progressChipClass, progressDotColor } from "@/lib/labels";
import { cn } from "@/lib/utils";

/** 清单行左侧的状态圆点 */
export function StateDot({ state, className }: { state: ProgressState | "todo" | "done"; className?: string }) {
  return <span className={cn("size-2.5 shrink-0 rounded-full", className)} style={{ background: progressDotColor(state) }} aria-hidden="true" />;
}

/** 大白话状态胶囊(带色点) */
export function ProgressChip({ state, className }: { state: ProgressState | "todo" | "done"; className?: string }) {
  return (
    <span className={cn(progressChipClass(state), "!h-[22px] !px-2.5 text-[12px]", className)}>
      <i className="dot" aria-hidden="true" />
      {PROGRESS_LABEL[state]}
    </span>
  );
}

/** 服务端生成的一句话(推进原因):把里面的数字加粗,其余原样 */
export function ReasonText({ text }: { text: string }) {
  const parts = text.split(/(\d+)/);
  return (
    <>
      {parts.map((part, i) => (i % 2 === 1 ? <b key={i} className="font-semibold text-[color:var(--ink)]">{part}</b> : <Fragment key={i}>{part}</Fragment>))}
    </>
  );
}

/* ---- 节点台账的结束日分级(2026-12-16) ----
   四个等级的样式与设计稿 node-ledger.html 一致(临期黄、一级橙、二级浅红、三级深红实底带红边、
   未开始灰),列表卡片、PMO 总览、工作台与大屏共用这一份,改一处要同步设计稿。 */

/** 分级的圆点 / 色条颜色(卡片左侧色条、清单行圆点用) */
export function ledgerGradeColor(grade: string): string {
  switch (grade) {
    case "overdue_3":
      return "#a8201a";
    case "overdue_2":
      return "var(--red)";
    case "overdue_1":
      return "var(--amber)";
    case "due_soon":
      return "#d99e00";
    case "not_started":
      return "var(--ink-3)";
    case "normal":
      return "var(--green)";
    default:
      return "var(--ink-3)";
  }
}

/** 分级胶囊的样式(lv-*):在 .badge 形状上覆盖配色 */
export function ledgerGradeChipStyle(grade: string): React.CSSProperties {
  switch (grade) {
    case "due_soon":
      return { background: "rgba(255, 214, 10, 0.2)", color: "#7a5a00" };
    case "overdue_1":
      return { background: "var(--amber-soft)", color: "var(--amber-deep)" };
    case "overdue_2":
      return { background: "var(--red-soft)", color: "var(--red-deep)" };
    case "overdue_3":
      return { background: "#a8201a", color: "#fff", boxShadow: "0 0 0 3px rgba(168, 32, 26, 0.14)" };
    case "not_started":
      return { background: "var(--fill)", color: "var(--ink-3)" };
    default:
      return { background: "rgba(120, 120, 128, 0.1)", color: "var(--ink-2)" };
  }
}

/** 结束日分级胶囊(带色点):正常 / 临期 / 逾期一 / 二 / 三级 / 未开始 */
export function LedgerGradeChip({ grade, label, className }: { grade: string; label?: string; className?: string }) {
  const text = label || LEDGER_GRADE_LABEL[grade] || grade;
  return (
    <span className={cn("badge !h-[24px] !px-2.5 text-[12px]", className)} style={ledgerGradeChipStyle(grade)}>
      <i className="dot" aria-hidden="true" style={{ background: grade === "overdue_3" ? "#fff" : ledgerGradeColor(grade) }} />
      {text}
    </span>
  );
}

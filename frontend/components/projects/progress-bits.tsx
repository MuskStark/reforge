"use client";

/**
 * 推进监控的展示小件:状态圆点、状态胶囊、带数字加粗的一句话说明。
 * 工作台与项目卡片共用;文案与配色见 lib/labels.ts(五种状态全部大白话)。
 */

import { Fragment } from "react";
import type { ProgressState } from "@/lib/types";
import { PROGRESS_LABEL, progressChipClass, progressDotColor } from "@/lib/labels";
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

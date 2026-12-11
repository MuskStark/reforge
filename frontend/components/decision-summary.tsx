"use client";

import type { FlowStep } from "@/lib/types";
import { cn } from "@/lib/utils";

/**
 * 只读摘要里的判断节点展开(流程概要、跟进详情等紧凑列表用):
 * 每个情况一行,行内按顺序列出该情况的步骤;没有步骤 = 直接进入判断后面的下一步。
 */
export function DecisionSummary({ step, className }: { step: FlowStep; className?: string }) {
  const options = step.options ?? [];
  if (!options.length) {
    return <p className={cn("ml-9 text-xs text-[color:var(--ink-3)]", className)}>还没有配置情况</p>;
  }
  return (
    <div className={cn("ml-9 space-y-1", className)}>
      {options.map((o, j) => (
        <div key={o.id || j} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="shrink-0 rounded-lg bg-[color:var(--purple-soft)] px-1.5 py-0.5 text-[11px] font-semibold text-[color:var(--purple-deep)]">
            {o.label?.trim() || `情况${j + 1}`}
          </span>
          {o.steps.length === 0 ? (
            <span className="text-[11px] text-[color:var(--ink-3)]">直接进入下一步</span>
          ) : (
            o.steps.map((b, k) => (
              <span key={b.id || k} className="text-[11px] text-[color:var(--ink-2)]">
                {k > 0 && <span className="mr-1 text-[color:var(--ink-3)]">→</span>}
                {b.name || "未命名"}
                <span className={cn("ml-1 font-medium", b.mode === "online" ? "text-[color:var(--tint-deep)]" : "text-[color:var(--green-deep)]")}>
                  {b.mode === "online" ? "线上" : "线下"}
                </span>
              </span>
            ))
          )}
        </div>
      ))}
    </div>
  );
}

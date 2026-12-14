"use client";

/**
 * 流程项目卡片(看板 / 列表用):左侧色条按推进状态,右上角一颗大白话状态胶囊,
 * 副标题「{主负责 PM} · 第 N 步 {阶段名}」,下面一句服务端给的话(progress.reason)。
 * 没有百分比、没有进度条;整卡可点进详情,底部可带一个操作(如「指派 PM」)。
 */

import Link from "next/link";
import type { ProjectView } from "@/lib/types";
import { PROGRESS_LABEL, PRIORITY_LABEL, STATUS_LABEL, progressChipClass, progressDotColor, statusClass } from "@/lib/labels";
import { inIntakeStage } from "@/lib/intake";
import { ReasonText } from "@/components/projects/progress-bits";
import { PendingOnBadge } from "@/components/projects/stage-rail";
import { cn } from "@/lib/utils";

export function ProjectCard({ p, dense, footer }: { p: ProjectView; dense?: boolean; footer?: React.ReactNode }) {
  const stage = p.stages[p.currentStage - 1];
  const active = p.status === "active";
  const prog = active ? p.progress : undefined;
  const st = prog?.state;
  // 还停在承接阶段的项目:卡片下方的操作由看板按角色给(初级分析与指派)
  const atIntake = inIntakeStage(p);
  const who = p.leadPmName || "";

  return (
    <div className="glass-card overflow-hidden transition">
      {/* 左侧色条 = 推进状态 */}
      {st && (
        <span
          aria-hidden="true"
          className="absolute left-0 top-[18px] bottom-[18px] w-1 rounded-r-full"
          style={{ background: progressDotColor(st) }}
        />
      )}
      <Link href={`/projects/${p.id}`} prefetch={false} className={cn("block transition hover:-translate-y-0.5", dense ? "p-3.5" : "p-4", footer && "pb-3", st && "pl-[18px]")}>
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[15px] font-semibold leading-snug text-neutral-900" title={p.name}>
            {p.name}
          </span>
          {p.priority === "high" && <span className="badge badge-warn shrink-0 !h-[19px] !px-1.5 text-[10px]">优先 {PRIORITY_LABEL.high}</span>}
          {st && (
            <span className={cn(progressChipClass(st), "shrink-0 !h-[22px] !px-2.5 text-[11.5px]")}>
              <i className="dot" aria-hidden="true" />
              {PROGRESS_LABEL[st]}
            </span>
          )}
        </div>

        <div className="mt-1.5 truncate text-[11.5px] text-[color:var(--ink-3)]">
          {who ? `${who} · ` : ""}
          {p.managerName && `由 ${p.managerName} 代管 · `}
          {active ? `第 ${p.currentStage} 步 ${stage?.name ?? ""}` : STATUS_LABEL[p.status]}
        </div>

        {prog?.reason ? (
          <p className="mt-2.5 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
            <ReasonText text={prog.reason} />
          </p>
        ) : active ? (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="badge badge-plain !h-[20px] text-[11px]">第 {p.currentStage} 步 · {stage?.name ?? ""}</span>
            <PendingOnBadge on={p.pendingOn} />
            {atIntake && !st && <span className="text-[11px] text-[color:var(--ink-3)]">先做初级分析与指派，然后逐项写原因和方案</span>}
          </div>
        ) : null}
        {/* 在等 PMO、CTO 或经办处理时点明:这几类人扫一眼就知道哪些在等自己 */}
        {active && p.pendingOn && p.pendingOn !== "pm" && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <PendingOnBadge on={p.pendingOn} />
          </div>
        )}
      </Link>
      {footer && <div className="border-t border-[color:var(--sep)] px-3.5 py-2.5">{footer}</div>}
    </div>
  );
}

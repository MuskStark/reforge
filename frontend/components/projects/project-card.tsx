"use client";

/**
 * 流程项目卡片(看板 / 列表用):左侧色条按推进状态,右上角一颗大白话状态胶囊,
 * 副标题「{主负责 PM} · 第 N 步 {阶段名}」,下面一句服务端给的话(progress.reason)。
 * 没有百分比、没有进度条;整卡可点进详情,底部可带一个操作(如「指派 PM」)。
 * 台账模式的项目(2026-12-16,progress.ledger 存在)没有阶段轨:副标题与色条换成
 * 节点台账的自动汇总(已解决 X / 共 Y · 逾期 N 个节点),等级用状态色条;存量项目照旧。
 */

import Link from "next/link";
import { motion, useReducedMotion } from "motion/react";
import type { ProjectView } from "@/lib/types";
import { PROGRESS_LABEL, PRIORITY_LABEL, STATUS_LABEL, progressChipClass, progressDotColor, statusClass } from "@/lib/labels";
import { ledgerConfirming, ledgerOf, ledgerSummaryLine, worstOverdueGrade } from "@/lib/ledger-view";
import { inIntakeStage } from "@/lib/intake";
import { DUR, EASE_OUT, staggerDelay } from "@/lib/motion";
import { LedgerGradeChip, ReasonText, ledgerGradeColor } from "@/components/projects/progress-bits";
import { PendingOnBadge } from "@/components/projects/stage-rail";
import { cn } from "@/lib/utils";

export function ProjectCard({ p, dense, footer, riseIndex }: { p: ProjectView; dense?: boolean; footer?: React.ReactNode; /** 卡片网格里的错峰序号(50ms 一项,最多 8 项);不传就 0 延迟入场 */ riseIndex?: number }) {
  // 减弱动态:错峰与位移一并取消,内容立即到位
  const reduced = useReducedMotion();
  const stage = p.stages[p.currentStage - 1];
  const active = p.status === "active";
  const prog = active ? p.progress : undefined;
  const st = prog?.state;
  // 还停在承接阶段的项目:卡片下方的操作由看板按角色给(初级分析与指派)
  const atIntake = inIntakeStage(p);
  const who = p.leadPmName || "";
  // 台账模式:进度由系统按节点状态自动汇总;存量项目没有 progress.ledger,完全照旧
  const led = active ? ledgerOf(p) : undefined;
  const confirming = led ? ledgerConfirming(p) : false;
  // 新流程的两个环节(2026-12-25 起):列表摘要的 phase 判得出来;动议上报完成后 phase 由 motion 变 confirm
  const nfPhase = active ? p.intake?.phase : undefined;
  const isMotionLine = nfPhase === "motion" || (nfPhase === "confirm" && !led);
  const motionConfirming = isMotionLine && ledgerConfirming(p);
  const worst = led && !confirming ? worstOverdueGrade(led) : "";
  // 左侧色条:台账项目按最严重的逾期分级(待 PMO 确认用蓝,都在正常推进用绿)
  const barColor = led
    ? confirming
      ? "var(--indigo)"
      : worst
        ? ledgerGradeColor(worst)
        : "var(--green)"
    : isMotionLine || nfPhase === "verify"
      ? motionConfirming
        ? "var(--indigo)"
        : "var(--amber)"
      : st
        ? progressDotColor(st)
        : undefined;

  return (
    <motion.div
      // 首屏小错峰入场:透明度 + 14px 上移一次(240ms);筛选切换时新结果进入、旧结果直接消失(无退出动画)
      initial={{ opacity: 0, y: reduced ? 0 : 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        duration: reduced ? DUR.fast : DUR.base,
        ease: EASE_OUT,
        delay: reduced ? 0 : staggerDelay(riseIndex ?? 0),
      }}
      className="glass-card overflow-hidden transition"
    >
      {/* 左侧色条 = 推进状态(台账项目 = 最严重的逾期分级) */}
      {barColor && (
        <span aria-hidden="true" className="absolute left-0 top-[18px] bottom-[18px] w-1 rounded-r-full" style={{ background: barColor }} />
      )}
      <Link href={`/projects/${p.id}`} prefetch={false} className={cn("block transition hover:-translate-y-0.5", dense ? "p-3.5" : "p-4", footer && "pb-3", barColor && "pl-[18px]")}>
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[15px] font-semibold leading-snug text-neutral-900" title={p.name}>
            {p.name}
          </span>
          {p.priority === "high" && <span className="badge badge-warn shrink-0 !h-[19px] !px-1.5 text-[10px]">优先 {PRIORITY_LABEL.high}</span>}
          {led ? (
            confirming ? (
              <span className="badge badge-indigo shrink-0 !h-[22px] !px-2.5 text-[11.5px]">
                <i className="dot" aria-hidden="true" />
                待 PMO 确认
              </span>
            ) : (
              <span className="badge badge-blue shrink-0 !h-[22px] !px-2.5 text-[11.5px]">
                <i className="dot" aria-hidden="true" />
                推进中
              </span>
            )
          ) : isMotionLine ? (
            motionConfirming ? (
              <span className="badge badge-indigo shrink-0 !h-[22px] !px-2.5 text-[11.5px]">
                <i className="dot" aria-hidden="true" />
                待 PMO 确认
              </span>
            ) : (
              <span className="badge badge-blue shrink-0 !h-[22px] !px-2.5 text-[11.5px]">
                <i className="dot" aria-hidden="true" />
                流程优化中
              </span>
            )
          ) : nfPhase === "verify" ? (
            <span className="badge badge-amber shrink-0 !h-[22px] !px-2.5 text-[11.5px]">
              <i className="dot" aria-hidden="true" />
              待 PM 核实
            </span>
          ) : (
            st && (
              <span className={cn(progressChipClass(st), "shrink-0 !h-[22px] !px-2.5 text-[11.5px]")}>
                <i className="dot" aria-hidden="true" />
                {PROGRESS_LABEL[st]}
              </span>
            )
          )}
        </div>

        <div className="mt-1.5 truncate text-[11.5px] text-[color:var(--ink-3)]">
          {who ? `${who} · ` : ""}
          {p.managerName && `由 ${p.managerName} 代管 · `}
          {led
            ? confirming
              ? "全部节点已处理完，等 PMO 最终确认"
              : "节点台账推进中"
            : nfPhase === "verify"
              ? "等 PM 核实流程"
              : isMotionLine
                ? motionConfirming
                  ? "动议已完成，等 PMO 最终确认"
                  : "流程优化中"
                : active
                  ? `第 ${p.currentStage} 步 ${stage?.name ?? ""}`
                  : STATUS_LABEL[p.status]}
        </div>

        {led ? (
          <p className="mt-2.5 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
            <ReasonText text={ledgerSummaryLine(led, confirming)} />
          </p>
        ) : prog?.reason ? (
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
        {/* 台账项目有临期 / 逾期的节点时点出等级;在等 PMO、CTO 或经办处理时点明 */}
        {active && led && !confirming && (led.dueSoon > 0 || !!worst) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {[["overdue_3", led.overdue3], ["overdue_2", led.overdue2], ["overdue_1", led.overdue1], ["due_soon", led.dueSoon]].map(([g, n]) =>
              (n as number) > 0 ? (
                <LedgerGradeChip key={g as string} grade={g as string} label={`${LEDGER_SHORT[g as string]} ${n}`} className="!h-[20px] !px-2 text-[11px]" />
              ) : null,
            )}
          </div>
        )}
        {active && !led && p.pendingOn && p.pendingOn !== "pm" && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <PendingOnBadge on={p.pendingOn} />
          </div>
        )}
      </Link>
      {footer && <div className="border-t border-[color:var(--sep)] px-3.5 py-2.5">{footer}</div>}
    </motion.div>
  );
}

/** 紧凑处的等级简称(卡片小徽章用;全称见 LEDGER_GRADE_LABEL) */
const LEDGER_SHORT: Record<string, string> = {
  overdue_3: "逾期三级",
  overdue_2: "逾期二级",
  overdue_1: "逾期一级",
  due_soon: "临期",
};

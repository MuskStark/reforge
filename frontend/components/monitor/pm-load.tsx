"use client";

/**
 * 大屏左栏 ·「PM 负载」:每一位主负责 PM(含「整体交给 BH 管理」的代管人,按人头)一行——
 * 名字、在办节点数(推进中流程里还没关闭 / 上线 / 暂不上线的节点)、负责流程数、
 * 逾期几个、等 TA 确认几个、最紧的一个节点还剩几天;后端按负载从重到轻排。
 * 口径全池一致:各人在办之和 = 状态轨「推进中」在办各格之和(底部口径行写明)。
 * 放不下时折叠成「其余 N 位」并给出合计(用户允许翻页或折叠,这里选折叠:负载榜要看的是头部)。
 */

import { useRef } from "react";
import { DarkEmpty, useWindowCount } from "@/components/monitor/bits";
import type { LedgerPmRowData } from "@/lib/ledger-view";

/** 行高约 42px + 行距 4px:按可用高度折算常驻行数用 */
const ROW_H = 46;

export function PmLoad({ rows }: { rows: LedgerPmRowData[] }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const limit = useWindowCount(boxRef, ROW_H, 24);
  const paged = rows.length > limit;
  const visible = paged ? rows.slice(0, limit) : rows;
  const rest = paged ? rows.slice(limit) : [];
  const restActive = rest.reduce((n, r) => n + r.activeNodes, 0);
  const restOverdue = rest.reduce((n, r) => n + r.overdueNodes, 0);
  const totalActive = rows.reduce((n, r) => n + r.activeNodes, 0);

  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex items-baseline gap-2">
        <h2 className="text-[12px] font-semibold tracking-wide text-[color:var(--m-ink-2)]">PM 负载</h2>
        <span className="ml-auto font-data text-[10.5px] tabular-nums text-[color:var(--m-ink-3)]">{rows.length} 位 · 从重到轻</span>
      </div>
      {rows.length === 0 ? (
        <DarkEmpty text="还没有 PM 在推进流程。" />
      ) : (
        <>
          <div ref={boxRef} className="mt-1.5 min-h-0 flex-1 space-y-1 overflow-hidden">
            {visible.map((r) => {
              const overdue = (r.maxOverdueDays ?? 0) > 0;
              return (
                <div key={r.userId} className="rounded-[10px] px-2.5 py-1.5" style={{ background: "rgba(255,255,255,0.045)" }}>
                  <div className="flex min-w-0 items-center gap-2 leading-[16px]">
                    <span
                      aria-hidden="true"
                      className="grid size-[18px] shrink-0 place-items-center rounded-full text-[10px] font-semibold text-white"
                      style={{ background: "linear-gradient(180deg,#409cff,#0a84ff)" }}
                    >
                      {(r.name || "?").slice(0, 1)}
                    </span>
                    <b className="min-w-0 truncate text-[12.5px] font-semibold text-[color:var(--m-ink)]" title={r.name}>
                      {r.name || "—"}
                    </b>
                    <span className="font-data ml-auto shrink-0 whitespace-nowrap text-[11px] tabular-nums text-[color:var(--m-ink-2)]">
                      <b className="text-[13px] font-bold text-[color:var(--m-ink)]">{r.activeNodes}</b> 在办 · {r.flows} 条
                    </span>
                  </div>
                  <div className="font-data mt-[1px] flex min-w-0 items-center gap-2 pl-[26px] text-[11px] tabular-nums leading-[14px]">
                    {r.overdueNodes > 0 ? (
                      <span className="shrink-0 font-semibold" style={{ color: "var(--m-red)" }}>逾期 {r.overdueNodes}</span>
                    ) : (
                      <span className="shrink-0 text-[color:var(--m-ink-3)]">无逾期</span>
                    )}
                    {r.confirmNodes > 0 && (
                      <span className="shrink-0" style={{ color: "var(--m-amber-dim)" }}>等确认 {r.confirmNodes}</span>
                    )}
                    {overdue ? (
                      <span className="ml-auto shrink-0 whitespace-nowrap" style={{ color: "var(--m-red)" }}>
                        最紧 −{r.maxOverdueDays} 天
                      </span>
                    ) : typeof r.minRemainDays === "number" && r.minRemainDays >= 0 ? (
                      <span
                        className="ml-auto shrink-0 whitespace-nowrap"
                        style={{ color: r.minRemainDays <= 6 ? "var(--m-amber-dim)" : "var(--m-ink-2)" }}
                      >
                        最紧剩 {r.minRemainDays} 天
                      </span>
                    ) : (
                      <span className="ml-auto shrink-0 whitespace-nowrap text-[color:var(--m-ink-3)]">未开始计时</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {paged && (
            <p className="mt-1 shrink-0 font-data text-[10.5px] tabular-nums text-[color:var(--m-ink-3)]">
              其余 {rest.length} 位:在办 {restActive} · 逾期 {restOverdue}
            </p>
          )}
          <p className="mt-1 shrink-0 border-t text-[10.5px] leading-[14px] text-[color:var(--m-ink-3)]" style={{ borderColor: "var(--m-line)" }}>
            在办合计 {totalActive} = 推进中在办各格之和;整体交给 BH 管理的记代管人名下。
          </p>
        </>
      )}
    </div>
  );
}

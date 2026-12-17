"use client";

/**
 * 大屏主区 ·「节点矩阵墙」(2026-12-17 二次重做的主体形态):
 * 每条在途流程一行 —— 左:流程名 + 负责人;中:每个问题节点一格(格子颜色 = 状态 / 结束日分级,
 * 形状记号 = 未开始空心、等确认琥珀角标、了结实心暗绿、暂不上线斜纹,格内不放文字);
 * 右:逾期 N · 临期 N · 最紧 −X 天 / 剩 N 天(待确认的流程右列直接给「待 PMO 最终确认」)。
 * 只收推进中 / 待确认的流程(rows);待初析 / 待指派 / 分析中 / 评估中没有节点状态,留在左栏状态轨。
 * 排序:逾期三级多 → 二级 → 一级 → 临期多 → 待确认 → 正常,自动翻页时第一屏永远是最红的;
 * 每屏停 9 秒,翻到底回第一屏;右上有「第 N / M 页」的细页码,行数不足一屏时不翻页。
 * 格子与文字的颜色全部走 monitor-dark.css 的 --m-* 与 .mc-*(图例见页面底部)。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { usePagedTour } from "@/components/monitor/bits";
import type { LedgerCellData, LedgerProjectRowData } from "@/lib/ledger-view";

/** 格子的类:结束日分级(红 / 琥珀)优先覆盖底色;「等确认」保留在办底色并加琥珀角标 */
function cellClass(c: LedgerCellData): string {
  switch (c.grade) {
    case "overdue_3":
      return "mc mc-od3";
    case "overdue_2":
      return "mc mc-od2";
    case "overdue_1":
      return "mc mc-od1";
    case "due_soon":
      return "mc mc-soon";
  }
  switch (c.state) {
    case "closed":
    case "online":
      return "mc mc-settled";
    case "paused_online":
      return "mc mc-paused";
    case "resolved":
      return "mc mc-hq mc-wait";
    case "handed_test":
      return "mc mc-branch mc-wait";
    case "running":
      return "mc mc-hq";
    case "developing":
    case "testing":
    case "ready_online":
      return "mc mc-branch";
    default:
      return "mc mc-idle"; // 未开始(含未建档的空状态)
  }
}

/** 排序:三级多 → 二级 → 一级 → 临期多 → 待确认 → 正常(几天没动的在正常里靠前) */
function severity(r: LedgerProjectRowData): number[] {
  const confirm = r.phase === "confirm" ? 1 : 0;
  return [
    -(r.overdue3 ?? 0),
    -(r.overdue2 ?? 0),
    -(r.overdue1 ?? 0),
    -r.dueSoon,
    confirm,
    -r.stalledDays,
  ];
}

export function MatrixWall({ rows }: { rows: LedgerProjectRowData[] }) {
  const sorted = useMemo(() => [...rows].sort((a, b) => {
    const sa = severity(a);
    const sb = severity(b);
    for (let i = 0; i < sa.length; i++) {
      if (sa[i] !== sb[i]) return sa[i] - sb[i];
    }
    return a.projectName.localeCompare(b.projectName, "zh-CN");
  }), [rows]);

  const boxRef = useRef<HTMLDivElement | null>(null);
  const [page, setPage] = useState({ n: 1, total: 1 });
  const paged = page.total > 1;
  usePagedTour(boxRef, paged, 9000);

  // 页码:滚动容器即一屏,页数 = 内容高 / 视口高;翻页(自动或手动)时跟随更新
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const sync = () => {
      const total = Math.max(1, Math.ceil((el.scrollHeight - 4) / Math.max(1, el.clientHeight)));
      const n = Math.min(total, Math.round(el.scrollTop / Math.max(1, el.clientHeight)) + 1);
      setPage((prev) => (prev.n === n && prev.total === total ? prev : { n, total }));
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      ro.disconnect();
    };
  }, [sorted.length]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-baseline gap-2">
        <h2 className="text-[12px] font-semibold tracking-wide text-[color:var(--m-ink-2)]">节点矩阵</h2>
        <span className="text-[11px] text-[color:var(--m-ink-3)]">每格一个节点 · 颜色即状态,红=逾期(含义见底部图例)</span>
        {paged && (
          <span className="ml-auto font-data shrink-0 text-[11px] tabular-nums" style={{ color: "var(--m-ink-3)" }}>
            第 {page.n} / {page.total} 页
          </span>
        )}
      </div>
      <div ref={boxRef} className="m-scroll mt-1.5 min-h-0 flex-1 overflow-y-auto" style={{ scrollbarWidth: "thin" }}>
        <ul className="min-h-full grid content-start gap-[2px]">
          {sorted.map((r) => (
            <li
              key={r.projectId}
              className="grid items-center gap-x-3 rounded-[6px] px-2 leading-[22px]"
              style={{
                gridTemplateColumns: "minmax(150px, 220px) minmax(0, 1fr) 196px",
                minHeight: 22,
                background: (r.overdue3 ?? 0) > 0 ? "rgba(255,69,58,0.07)" : "transparent",
                boxShadow: "inset 0 -0.5px 0 rgba(255,255,255,0.06)",
              }}
            >
              {/* 流程名 + 负责人 */}
              <span className="flex min-w-0 items-baseline gap-1.5" title={`${r.projectName} · ${r.pm || "—"}`}>
                <b className="min-w-0 truncate text-[12.5px] font-semibold text-[color:var(--m-ink)]">{r.projectName}</b>
                <span className="shrink-0 truncate text-[10.5px] text-[color:var(--m-ink-3)]">{r.pm || "—"}</span>
              </span>
              {/* 节点格 */}
              <span className="flex min-w-0 flex-wrap content-center items-center gap-[3px] py-[1px]">
                {(r.cells ?? []).map((c, i) => (
                  <i key={i} className={cellClass(c)} aria-hidden="true" />
                ))}
              </span>
              {/* 右列计数 */}
              <RowTail r={r} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** 行尾的计数:逾期 / 临期非零才显示;最紧的节点用带符号的天数(负=已逾期) */
function RowTail({ r }: { r: LedgerProjectRowData }) {
  if (r.phase === "confirm") {
    return (
      <span className="text-right text-[11.5px] font-semibold" style={{ color: "var(--m-blue)" }}>
        待 PMO 最终确认
      </span>
    );
  }
  const overdue = r.maxOverdueDays > 0;
  return (
    <span className="font-data flex min-w-0 items-center justify-end gap-1.5 whitespace-nowrap text-right text-[11px] tabular-nums">
      {r.overdue > 0 && (
        <b className="font-semibold" style={{ color: "var(--m-red)" }}>逾期 {r.overdue}</b>
      )}
      {r.dueSoon > 0 && (
        <b style={{ color: "var(--m-amber-dim)" }}>临期 {r.dueSoon}</b>
      )}
      {overdue ? (
        <span style={{ color: "var(--m-red)" }}>最紧 −{r.maxOverdueDays} 天</span>
      ) : typeof r.minRemainDays === "number" && r.minRemainDays >= 0 ? (
        <span style={{ color: r.minRemainDays <= 6 ? "var(--m-amber-dim)" : "var(--m-ink-2)" }}>最紧剩 {r.minRemainDays} 天</span>
      ) : (
        <span className="text-[color:var(--m-ink-3)]">未开始计时</span>
      )}
    </span>
  );
}

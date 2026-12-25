"use client";

/**
 * 大屏主区 ·「节点矩阵墙」(2026-12-17 二次重做的主体形态;2026-12-23 每格带时间、在途全上墙):
 * 每条在途流程一行 —— 左:流程名 + 负责人 + 「推进 N 天」;步牌:现在停在哪一步、在这步停了几天;
 * 中:推进中 / 待确认的流程每个问题节点一格文案格(颜色 = 状态 / 结束日分级,格内写状态与天数:
 * 在办的写「在当前状态停了几天」如「开发中 12 天」,办结的写「从上台账到办结共几天」如「8 天完成」;
 * 推不出的只写状态不写数字;这些格固定排成一行不折行(.mcells,放不下先截状态文字保时间数字),
 * 分析中的流程还没有台账,这一列放「N 个问题节点待诊断」的说明;
 * 右:逾期 N · 临期 N · 最紧 −X 天 / 剩 N 天。
 * 行范围:待初析 → 待指派 → PM 分析中 → CTO 评估中 → 推进中 → 待确认六步都在墙上轮到;
 * 已完成 / 已搁置 / 已取消不上墙。排序:逾期三级多 → 二级 → 一级 → 临期多 → 停得久的在前,
 * 自动翻页时第一屏永远是最要紧的;每屏停 9 秒,右上有「第 N / M 页」的细页码,行数不足一屏时不翻页。
 * 格子与文字的颜色全部走 monitor-dark.css 的 --m-* 与 .mc-*(图例见页面底部)。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { usePagedTour } from "@/components/monitor/bits";
import type { LedgerCellData, LedgerFlowRowData } from "@/lib/ledger-view";

/** 格子文案:格内的状态叫法(大白话,与项目页状态名对应;已解决待确认 / 移交测试都是「等 PM 确认」一类) */
const CELL_LABEL: Record<string, string> = {
  pending_start: "待启动",
  running: "推进中",
  resolved: "等 PM 确认",
  closed: "已关闭",
  pending_dev: "待开发",
  developing: "开发中",
  handed_test: "已移交测试",
  testing: "测试中",
  ready_online: "待上线",
  online: "已上线",
  paused_online: "暂不上线",
};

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

/** 一格的时间拆三段:head / tail 是可让路的字(格子放不下先截),num 是天数(最后才截) */
function cellTimeParts(c: LedgerCellData): { head?: string; num: string; tail?: string } | null {
  const d = c.days;
  if (typeof d !== "number" || d < 0 || !c.daysKind) return null;
  if (c.daysKind === "done") {
    const tail = c.state === "paused_online" ? "天处理完" : "天完成";
    return d > 0 ? { num: String(d), tail } : { num: "当天", tail: "处理完" };
  }
  return d > 0 ? { head: "停", num: `${d} 天` } : { num: "今天起" };
}

/** 步骤牌的类:推进中青、待确认琥珀、评估靛蓝、流程优化蓝,其余中性灰 */
function stepClass(step: string): string {
  switch (step) {
    case "running":
      return "mstep mstep-run";
    case "confirm":
      return "mstep mstep-confirm";
    case "assess":
      return "mstep mstep-assess";
    case "motion":
      return "mstep mstep-motion";
    default:
      return "mstep mstep-plain";
  }
}

/** 步骤牌文字:在这步停了几天(推进中说「第 N 天」,待确认说「等 N 天」;起点推不出只写步名) */
function stepText(r: LedgerFlowRowData): string {
  if (r.stepDays < 0) return r.stepLabel;
  if (r.stepDays === 0) return `${r.stepLabel} · 今天进`;
  if (r.step === "confirm") return `${r.stepLabel} · 等 ${r.stepDays} 天`;
  return `${r.stepLabel} · ${r.stepDays} 天`;
}

/** 排序:逾期三级多 → 二级 → 一级 → 临期多 → 在当前步停得久的在前(逾期的红格永远排最前) */
function severity(r: LedgerFlowRowData): number[] {
  return [-(r.overdue3 ?? 0), -(r.overdue2 ?? 0), -(r.overdue1 ?? 0), -r.dueSoon, -Math.max(r.stepDays, 0)];
}

export function MatrixWall({ flows }: { flows: LedgerFlowRowData[] }) {
  const sorted = useMemo(() => [...flows].sort((a, b) => {
    const sa = severity(a);
    const sb = severity(b);
    for (let i = 0; i < sa.length; i++) {
      if (sa[i] !== sb[i]) return sa[i] - sb[i];
    }
    return a.projectName.localeCompare(b.projectName, "zh-CN");
  }), [flows]);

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
        <h2 className="text-[12px] font-semibold tracking-wide text-[color:var(--m-ink-2)]">在途流程</h2>
        <span className="text-[11px] text-[color:var(--m-ink-3)]">
          {sorted.length} 条 · 每格一个节点:颜色即状态,数字是停了几天(含义见底部图例)
        </span>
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
              className="mrow rounded-[6px] px-2 py-[2px] leading-[24px]"
              style={{
                minHeight: 28,
                background: (r.overdue3 ?? 0) > 0 ? "rgba(255,69,58,0.07)" : "transparent",
                boxShadow: "inset 0 -0.5px 0 rgba(255,255,255,0.06)",
              }}
            >
              {/* 流程名 + 负责人;推进中 / 待确认的流程给「推进 N 天」(在「推进中」这一步总共几天) */}
              <span className="flex min-w-0 items-baseline gap-1.5" title={`${r.projectName} · ${r.pm || "—"}`}>
                <b className="min-w-0 truncate text-[12.5px] font-semibold text-[color:var(--m-ink)]">{r.projectName}</b>
                <span className="shrink-0 truncate text-[10.5px] text-[color:var(--m-ink-3)]">{r.pm || "—"}</span>
                {r.runDays > 0 && (
                  <span className="font-data shrink-0 whitespace-nowrap text-[11px] font-semibold tabular-nums" style={{ color: "var(--m-cyan)" }}>
                    推进 {r.runDays} 天
                  </span>
                )}
                {r.runDays === 0 && (
                  <span className="font-data shrink-0 whitespace-nowrap text-[11px] tabular-nums" style={{ color: "var(--m-ink-3)" }}>
                    今天进推进
                  </span>
                )}
              </span>
              {/* 步骤牌:现在停在哪一步、在这步停了几天 */}
              <i className={stepClass(r.step)} title={stepText(r)}>
                {stepText(r)}
              </i>
              {/* 节点格(推进中 / 待确认)或诊断说明(还在分析的流程没有台账)。
                  格子固定排成一行(.mcells,monitor-dark.css):按节点先后从左到右,任何屏宽都不折行;
                  放不下时先压状态文字(.mc-t)再压时间里的修饰字(.mc-t2,如「停」「天完成」),
                  天数(.mc-d)最后才压;6 格起用更紧的内边距 / 字距(.mcells-dense) */}
              {(r.cells ?? []).length > 0 ? (
                <span className={`mcells py-[1px]${(r.cells ?? []).length > 5 ? " mcells-dense" : ""}`}>
                  {(r.cells ?? []).map((c, i) => {
                    const t = cellTimeParts(c);
                    const timeText = t ? (t.head ? `${t.head} ${t.num}${t.tail ?? ""}` : `${t.num}${t.tail ?? ""}`) : "";
                    return (
                      <i key={i} className={cellClass(c)} title={`${CELL_LABEL[c.state] ?? c.state}${timeText ? ` · ${timeText}` : ""}`}>
                        <span className="mc-t">{CELL_LABEL[c.state] ?? c.state}</span>
                        {t?.head && <span className="mc-t2">{t.head}</span>}
                        {t && <b className="mc-d">{t.num}</b>}
                        {t?.tail && <span className="mc-t2">{t.tail}</span>}
                      </i>
                    );
                  })}
                </span>
              ) : (
                <span className="truncate text-[11px]" style={{ color: "var(--m-ink-3)" }} title={r.step === "verify" ? "等 PM 核实流程" : r.step === "motion" ? "流程优化在另一个系统办理,这里只跟踪动议" : "还在分析,诊断出问题节点后建立台账"}>
                  {r.step === "verify"
                    ? r.total > 0
                      ? `等 PM 核实 · ${r.total} 个问题节点`
                      : "等 PM 核实流程"
                    : r.step === "motion"
                      ? "流程优化中 · 只跟踪动议"
                      : r.total > 0
                        ? `分析中 · 已诊断 ${r.total} 个问题节点`
                        : "分析中 · 还没诊断出问题节点"}
                </span>
              )}
              {/* 右列计数 */}
              <RowTail r={r} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** 行尾的计数:逾期 / 临期非零才显示;最紧的节点用带符号的天数(负=已逾期);待确认的行右列留空(步牌已说明) */
function RowTail({ r }: { r: LedgerFlowRowData }) {
  if (r.step === "confirm") return null;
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
      ) : r.overdue === 0 && r.dueSoon === 0 ? (
        <span className="text-[color:var(--m-ink-3)]">{r.cells.length > 0 ? "未开始计时" : ""}</span>
      ) : null}
    </span>
  );
}

"use client";

/**
 * PMO 进度总览(设计稿 design/liquid-glass/node-ledger.html 屏 C):
 *  - 顶部一行全池数字:条流程在推进 / 个问题节点 / 已关闭或上线 / 个节点逾期 / 条等 PMO 最终确认;
 *  - 「要盯的节点」按 逾期三级 / 二级 / 一级 / 临期 分四列,每张卡片:节点名、状态与逾期天数、
 *    所属流程、现在等谁;点卡片直达项目页节点台账的那一行(?tab=ledger&node=);
 *  - 「各流程进度」表:流程、PM、进度条、已完成 / 共、逾期、最长逾期、状态
 *    (顺利 / 没动静 N 天 / 待 PMO 最终确认 / 逾期三级 等)。
 * 数据来自 GET /api/overview?full=1 的 ledger 节 + 流程项目列表的推进摘要;进度由系统按节点
 * 结束日自动算,没有人工汇报。登录即可看全部,不做权限;无岗位的纯提交人看不到这个视图。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { authFetch } from "@/lib/auth";
import type { Overview, ProjectView } from "@/lib/types";
import { ledgerHref, worstOverdueGrade, type LedgerOverviewData, type LedgerProjectRowData } from "@/lib/ledger-view";
import { LedgerGradeChip, ledgerGradeColor } from "@/components/projects/progress-bits";
import { StateLine } from "@/components/shell/app-shell";

/** 四条泳道:逾期久的在前;三级 / 二级 / 一级的泳道带同色描边(设计稿同款) */
const WATCH_LANES: { grade: string; ring?: string }[] = [
  { grade: "overdue_3", ring: "inset 0 0 0 1.5px rgba(168, 32, 26, 0.35)" },
  { grade: "overdue_2", ring: "inset 0 0 0 1.5px rgba(255, 59, 48, 0.3)" },
  { grade: "overdue_1", ring: "inset 0 0 0 1.5px rgba(255, 149, 0, 0.3)" },
  { grade: "due_soon" },
];

export function LedgerOverview({ projects }: { projects: ProjectView[] }) {
  const [ov, setOv] = useState<Overview | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setOv(await authFetch<Overview>("/api/overview?full=1", { cache: "no-store" }));
    } catch {
      /* 会话失效由外壳处理 */
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // overview 接口的 ledger 节(类型在 lib/ledger-view.ts;lib/types.ts 的 Overview 还没有这个字段)
  const led: LedgerOverviewData | null = ov ? ((ov as Overview & { ledger?: LedgerOverviewData | null }).ledger ?? null) : null;

  /* 全池数字 */
  const pool = useMemo(() => {
    const rows = led?.rows ?? [];
    return {
      projects: led?.projects ?? 0,
      total: rows.reduce((n, r) => n + r.total, 0),
      done: rows.reduce((n, r) => n + r.done, 0),
      overdue: rows.reduce((n, r) => n + r.overdue, 0),
      confirm: rows.filter((r) => r.phase === "confirm").length,
    };
  }, [led]);

  /* 各流程进度行:总览的行 + 列表里的推进摘要(没动静天数列表里才算得到),要紧的在前 */
  const rows = useMemo(() => {
    const list = [...(led?.rows ?? [])];
    const byId = new Map(projects.map((p) => [p.id, p]));
    const severity = (r: LedgerProjectRowData): number => {
      const summary = (byId.get(r.projectId)?.progress as { ledger?: Parameters<typeof worstOverdueGrade>[0] } | null | undefined)?.ledger;
      const worst = summary ? worstOverdueGrade(summary) : r.overdue >= 7 ? "overdue_3" : r.overdue >= 4 ? "overdue_2" : r.overdue > 0 ? "overdue_1" : "";
      switch (worst) {
        case "overdue_3":
          return 0;
        case "overdue_2":
          return 1;
        case "overdue_1":
          return 2;
        default:
          return r.phase === "confirm" ? 3 : 4;
      }
    };
    return list.sort((a, b) => severity(a) - severity(b) || b.overdue - a.overdue || b.maxOverdueDays - a.maxOverdueDays);
  }, [led, projects]);

  if (!ov) return <StateLine>加载中…</StateLine>;

  const nodes = led?.nodes ?? [];

  return (
    <div className="space-y-4">
      {/* 全池数字 */}
      <div className="flex flex-wrap items-center gap-2">
        <PoolChip value={pool.projects} label="条流程在推进" />
        <PoolChip value={pool.total} label="个问题节点" />
        <PoolChip value={pool.done} label="已关闭或上线" />
        <PoolChip value={pool.overdue} label="个节点逾期" tone="amber" />
        <PoolChip value={pool.confirm} label="条等 PMO 最终确认" tone="blue" />
        <button type="button" onClick={() => void load()} className="btn btn-glass ml-auto !h-9 !px-3.5 text-[13px] disabled:opacity-40" disabled={refreshing}>
          <RefreshCw className={refreshing ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} aria-hidden="true" /> 刷新
        </button>
      </div>

      {/* 要盯的节点 */}
      <section className="glass-card p-5" aria-label="要盯的节点">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-[15px] font-semibold text-neutral-900">要盯的节点</h2>
          <span className="badge badge-plain ml-auto !h-[24px] text-[11.5px]">实时按结束日算，不用人报</span>
        </div>
        {nodes.length === 0 ? (
          <p className="mt-6 mb-2 text-center text-[13px] text-[color:var(--ink-3)]">
            {pool.projects === 0 ? "还没有台账模式的流程项目。" : "现在没有临期或逾期的节点，都在正常往前走。"}
          </p>
        ) : (
          <div className="mt-4 grid gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
            {WATCH_LANES.map(({ grade, ring }) => {
              const items = nodes.filter((n) => n.grade === grade);
              const count = items.length;
              return (
                <div key={grade} className="min-h-[190px] rounded-[18px] bg-white/55 p-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.7),inset_0_0_0_0.5px_rgba(0,0,0,0.035)]" style={ring ? { boxShadow: `rgba(255,255,255,0.7) 0 0 0 0.5px inset, ${ring}` } : undefined}>
                  <div className="mb-2.5 flex items-center gap-2">
                    <LedgerGradeChip grade={grade} />
                    <span className="ml-auto font-data text-[20px] font-bold leading-none tabular-nums" style={{ color: ledgerGradeColor(grade) }}>
                      {count}
                    </span>
                  </div>
                  {items.length === 0 ? (
                    <p className="mt-6 text-center text-xs text-[color:var(--ink-3)]">没有</p>
                  ) : (
                    <ul className="space-y-2">
                      {items.map((n) => (
                        <li key={n.projectId + n.nodeKey}>
                          <Link
                            href={ledgerHref(n.projectId, n.nodeKey)}
                            prefetch={false}
                            className="block rounded-[14px] bg-white/80 px-3 py-2.5 shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.05),0_1px_4px_-1px_rgba(23,42,80,0.12)] transition hover:-translate-y-0.5"
                          >
                            <b className="block text-[13.5px] font-semibold leading-snug text-neutral-900">{n.name}</b>
                            <span className="mt-0.5 block text-[12px] leading-snug text-[color:var(--ink-2)]">
                              {n.stateLabel} · {n.grade === "due_soon" ? `还剩 ${n.remainDays} 天` : `逾期 ${n.overdueDays} 天`}
                            </span>
                            <span className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-[color:var(--ink-3)]">
                              <span className="min-w-0 truncate">{n.projectName}</span>
                              {n.waitingOn && <span className="shrink-0">· {/^(PM |CTO$)/.test(n.waitingOn) ? `等 ${n.waitingOn}` : n.waitingOn}</span>}
                            </span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 各流程进度 */}
      <section className="glass-card p-5" aria-label="各流程进度">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-[15px] font-semibold text-neutral-900">各流程进度</h2>
          <span className="badge badge-plain ml-auto !h-[24px] text-[11.5px]">点流程名进去看逐节点台账</span>
        </div>
        {rows.length === 0 ? (
          <p className="mt-6 mb-2 text-center text-[13px] text-[color:var(--ink-3)]">还没有台账模式的流程项目。</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse">
              <thead>
                <tr className="text-left text-xs font-semibold text-[color:var(--ink-2)]">
                  <th className="px-3 py-2.5">流程</th>
                  <th className="px-3 py-2.5">PM</th>
                  <th className="px-3 py-2.5">进度</th>
                  <th className="px-3 py-2.5 text-right">已完成 / 共</th>
                  <th className="px-3 py-2.5 text-right">逾期</th>
                  <th className="px-3 py-2.5 text-right">最长逾期</th>
                  <th className="px-3 py-2.5">状态</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const p = projects.find((x) => x.id === r.projectId);
                  const briefLedger = (p?.progress as { ledger?: Parameters<typeof worstOverdueGrade>[0] } | null | undefined)?.ledger;
                  const worst = briefLedger ? worstOverdueGrade(briefLedger) : r.overdue >= 7 ? "overdue_3" : r.overdue >= 4 ? "overdue_2" : r.overdue > 0 ? "overdue_1" : "";
                  const stalled = r.stalledDays ?? 0;
                  const stall = stalled > 0 && r.overdue === 0 && r.awaitingPm === 0;
                  return (
                    <tr
                      key={r.projectId}
                      className="border-t border-[color:var(--sep)] text-[14px]"
                      style={worst === "overdue_3" ? { background: "rgba(168, 32, 26, 0.055)" } : undefined}
                    >
                      <td className="px-3 py-3 font-semibold">
                        <Link href={`/projects/${r.projectId}?tab=ledger`} prefetch={false} className="hover:underline" title={r.projectName}>
                          {r.projectName}
                        </Link>
                      </td>
                      <td className="px-3 py-3 text-[color:var(--ink-2)]">{r.pm || "—"}</td>
                      <td className="px-3 py-3">
                        <span className="inline-block h-1.5 w-24 overflow-hidden rounded-full bg-[rgba(120,120,128,0.16)] align-middle">
                          <span
                            className="block h-full rounded-full"
                            style={{ width: `${r.total > 0 ? Math.round((r.done / r.total) * 100) : 0}%`, background: "linear-gradient(90deg, var(--tint-hi), var(--tint))" }}
                          />
                        </span>
                      </td>
                      <td className="font-data px-3 py-3 text-right tabular-nums">
                        {r.done} / {r.total}
                      </td>
                      <td className="font-data px-3 py-3 text-right tabular-nums" style={r.overdue > 0 ? { color: ledgerGradeColor(worst), fontWeight: 600 } : undefined}>
                        {r.overdue}
                      </td>
                      <td className="font-data px-3 py-3 text-right tabular-nums" style={r.maxOverdueDays > 0 ? { color: ledgerGradeColor(worst), fontWeight: 600 } : undefined}>
                        {r.maxOverdueDays > 0 ? `${r.maxOverdueDays} 天` : "—"}
                      </td>
                      <td className="px-3 py-3">
                        {r.phase === "confirm" ? (
                          <span className="badge badge-blue !h-[24px] text-[12px]">
                            <i className="dot" aria-hidden="true" />
                            待 PMO 最终确认
                          </span>
                        ) : r.phase === "motion" ? (
                          <span className="badge badge-blue !h-[24px] text-[12px]">
                            <i className="dot" aria-hidden="true" />
                            流程优化中
                          </span>
                        ) : worst ? (
                          <LedgerGradeChip grade={worst} />
                        ) : stall ? (
                          <span className="badge badge-plain !h-[24px] text-[12px]">
                            <i className="dot" aria-hidden="true" />
                            没动静 {stalled} 天
                          </span>
                        ) : (
                          <span className="badge badge-ok !h-[24px] text-[12px]">
                            <i className="dot" aria-hidden="true" />
                            顺利
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-xs leading-relaxed text-[color:var(--ink-3)]">
          进度按节点状态自动汇总：节点关闭或上线记入「已完成 / 共」；逾期只对在办的节点按结束日计，关闭、上线或暂不上线后停止计时。
        </p>
      </section>
    </div>
  );
}

/** 顶部的一颗全池数字(lg-chip) */
function PoolChip({ value, label, tone }: { value: number; label: string; tone?: "amber" | "blue" }) {
  const color = tone === "amber" ? "var(--amber-deep)" : tone === "blue" ? "var(--tint-deep)" : "var(--ink)";
  return (
    <span className="lg-chip inline-flex items-baseline gap-1.5 px-3.5 py-1.5 text-[13px] text-[color:var(--ink-2)]">
      <b className="font-data text-[17px] font-semibold leading-none tabular-nums" style={{ color }}>
        {value}
      </b>
      {label}
    </span>
  );
}

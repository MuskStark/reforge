"use client";

/**
 * 监控大屏(专属路由 /monitor,为挂在墙上给 PMO 与领导看而设计;3–5 米外可读)。
 * 2026-12-17 二次重做:深色科技风(design/liquid-glass/monitor-screen.html 的方向)——
 * 深蓝黑底、青蓝与琥珀高亮、红色只给逾期;全站其它页面仍是浅色玻璃,深色只活在本页
 * `.monitor-dark` 作用域里(颜色全部走 monitor-dark.css 的 --m-* 变量,组件不写死色值)。
 * 版式:
 *  - 顶栏:系统名 · 实时/刷新失败徽标 · 大号时钟(数据更新于 N 秒前)· 全屏 · 返回
 *  - KPI 条:流程总数(附任务总数)/ 逾期节点(红,最宽,附最久逾期)/ 临期 / 等 PMO 最终确认 / 已完成
 *  - 左栏(约 340px):「流程停在哪一步」七步竖排(推进中常驻展开节点状态拆分)+「PM 负载」
 *  - 主区:在途流程墙(2026-12-23 起)——每条在途流程一行(待初析 → 待 PMO 确认六步都在,
 *    已完成 / 已搁置 / 已取消不上墙),步牌写现在停在哪一步、停了几天;推进中 / 待确认的
 *    每个问题节点一格文案格(颜色即状态,格内写状态与天数),逾期红格最扎眼;
 *    按要紧程度排序(逾期在前、停得久的在前),自动翻页(第一屏永远最要紧,右上角细页码)
 *  - 底部:图例一行(步牌 + 格子样式)· 最新动态跑马灯 · 口径说明
 * 数据来自 GET /api/overview?full=1,与进度总览(/projects?view=overview)同一份口径;
 * 每 30 秒刷新,失败亮「刷新失败」并保留旧数据,不整页闪烁。
 * 需登录;无岗位的纯提交人看不了全局统计,回工作台;会话失效回登录页。
 */

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Maximize2, Minimize2 } from "lucide-react";
import { authFetch, getToken, getUser } from "@/lib/auth";
import { seesAllProjects } from "@/lib/shell-nav";
import type { Overview } from "@/lib/types";
import { LEDGER_STEPS, type LedgerOverviewData } from "@/lib/ledger-view";
import { BrandMark, DarkPanel, GhostButton, LiveBadge } from "@/components/monitor/bits";
import { StepRail } from "@/components/monitor/step-rail";
import { PmLoad } from "@/components/monitor/pm-load";
import { MatrixWall } from "@/components/monitor/matrix";
import { EventTicker } from "@/components/monitor/event-ticker";
import "@/components/monitor/monitor-dark.css";

const REFRESH_MS = 30_000;

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export default function MonitorPage() {
  const router = useRouter();
  const now = useClock();
  const [data, setData] = useState<Overview | null>(null);
  const [denied, setDenied] = useState(false);
  const [updatedAgo, setUpdatedAgo] = useState(0);
  const [stale, setStale] = useState(false);
  const [isFull, setIsFull] = useState(false);

  const load = useCallback(async () => {
    try {
      const ov = await authFetch<Overview>("/api/overview?full=1", { cache: "no-store" });
      setData(ov);
      setUpdatedAgo(0);
      setStale(false);
    } catch (e) {
      if (e instanceof Error && e.message === "UNAUTHORIZED") {
        setDenied(true);
        return;
      }
      // 首次登录还没改密码:大屏的数据接口会被拒绝,回工作台先改密码
      if (e instanceof Error && (e as { code?: string }).code === "PASSWORD_CHANGE_REQUIRED") {
        router.replace("/work");
        return;
      }
      // 网络抖动:保留上一次的数据,亮出「刷新失败」,绝不静默停在旧数据上
      setStale(true);
    }
  }, [router]);

  useEffect(() => {
    if (!getToken()) {
      router.replace("/login");
      return;
    }
    // 大屏是全局视图:只有管理员 / PMO / CTO 能看,其余岗位回工作台(数据接口同样会拒绝)
    if (!seesAllProjects(getUser())) {
      router.replace("/work");
      return;
    }
    void load();
    const poll = setInterval(() => void load(), REFRESH_MS);
    const tick = setInterval(() => setUpdatedAgo((s) => s + 1), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [load, router]);

  // 会话失效 → 回登录页(本地会话已由 authFetch 清掉)
  useEffect(() => {
    if (denied) router.replace("/login");
  }, [denied, router]);

  useEffect(() => {
    const sync = () => setIsFull(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen?.().catch(() => {});
  };

  /* ---- 数据就位后从一份聚合里取全屏要用的数(全部是全量口径) ---- */
  const led: LedgerOverviewData | null = (data as (Overview & { ledger?: LedgerOverviewData | null }) | null)?.ledger ?? null;
  const steps = led?.steps ?? LEDGER_STEPS;
  const stepFlows = (k: string) => steps.find((s) => s.step === k)?.flows ?? 0;
  const nodes = led?.nodes ?? [];
  const flows = led?.flows ?? [];
  // 「等 PMO 最终确认」里既有节点台账线也有动议线(动议上报完成后走同一个完成机制),
  // 副标题随构成说:全是动议线就说「动议已完成」,混合的两样都点(动议线行没有节点,total 为 0)
  const confirmFlows = stepFlows("confirm");
  const motionConfirmFlows = (led?.rows ?? []).filter((r) => r.phase === "confirm" && r.total === 0).length;
  const confirmSub =
    confirmFlows <= 0
      ? "暂时没有"
      : motionConfirmFlows >= confirmFlows
        ? "动议已完成"
        : motionConfirmFlows > 0
          ? "节点已处理完 / 动议已完成"
          : "全部节点已处理完";
  const overdueNodes = nodes.filter((n) => n.grade !== "due_soon").length;
  const soonNodes = nodes.length - overdueNodes;
  const maxOverdueDays = nodes.reduce((m, n) => (n.grade !== "due_soon" ? Math.max(m, n.overdueDays) : m), 0);
  const totalTasks = steps.reduce((n, s) => n + s.tasks, 0);

  const time = now.toLocaleTimeString("zh-CN", { hour12: false });
  const date = now.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" });

  return (
    <main className="monitor-dark relative w-full overflow-x-clip">
      <div className="m-wallpaper" aria-hidden="true" />
      <div className="m-grid-dots" aria-hidden="true" />

      <div className="relative z-10 flex min-h-dvh flex-col gap-2.5 px-4 py-4 sm:px-6 lg:h-dvh lg:gap-3 lg:px-7">
        {/* 顶栏 */}
        <header className="flex shrink-0 items-center gap-x-4 gap-y-2">
          <div className="flex items-center gap-3">
            <BrandMark />
            <div>
              <h1 className="text-[clamp(19px,1.3vw,26px)] font-bold leading-none tracking-wide text-[color:var(--m-ink)]">流程再造 · 监控大屏</h1>
              <p className="mt-1 hidden text-[10px] uppercase tracking-[0.24em] text-[color:var(--m-ink-3)] sm:block">ReForge Process Overview</p>
            </div>
          </div>
          <LiveBadge stale={stale} />
          <div className="ml-auto text-right leading-none">
            <div className="font-data text-[clamp(24px,1.7vw,32px)] font-bold tabular-nums tracking-wide text-[color:var(--m-ink)]">{time}</div>
            <div className="font-data mt-1.5 text-[11px] tabular-nums text-[color:var(--m-ink-3)]">
              {date} · {data !== null ? `数据更新于 ${updatedAgo} 秒前` : "正在连接数据"}
            </div>
          </div>
          <div className="flex gap-2">
            <GhostButton onClick={toggleFullscreen} title={isFull ? "退出全屏" : "全屏显示"}>
              {isFull ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">{isFull ? "退出全屏" : "全屏"}</span>
            </GhostButton>
            {/* 从哪来回哪去;直接打开大屏(没有上一页)就回工作台 */}
            <GhostButton onClick={() => (window.history.length > 1 ? router.back() : router.push("/work"))} title="返回">
              返回
            </GhostButton>
          </div>
        </header>

        {data === null ? (
          /* 首次加载 / 彻底连不上:一句人话,不闪零 */
          <div className="grid flex-1 place-items-center">
            <div className="m-panel rounded-[16px] px-8 py-6 text-center text-[14px] text-[color:var(--m-ink-2)]">
              {stale ? "数据暂时连不上,正在自动重试;若一直失败请联系管理员。" : "正在加载数据…"}
            </div>
          </div>
        ) : (
          <>
            {/* KPI 条:逾期块红色加宽,是最该一眼看到的数字 */}
            <div className="grid shrink-0 grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-[1.1fr_1.5fr_1fr_1fr_1fr]">
              <Kpi label="流程总数" value={data.collected} sub={<>共 <b>{totalTasks}</b> 个任务 · 本月新增 <b>{data.monthlyNew}</b> 条</>} />
              <Kpi
                label="逾期节点"
                value={overdueNodes}
                tone="red"
                sub={overdueNodes > 0 ? <>最久的一个已逾期 <b>{maxOverdueDays}</b> 天</> : "没有逾期,都在正常往前走"}
              />
              <Kpi label="临期节点" value={soonNodes} tone="amber" sub="结束日在 7 天内的在办节点" />
              <Kpi label="等 PMO 最终确认" value={confirmFlows} tone="blue" sub={confirmSub} />
              <Kpi label="已完成" value={data.done} tone="green" sub={<>本月完成 <b>{data.monthlyDone}</b> 条</>} />
            </div>

            {/* 左栏 + 矩阵墙 */}
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-2.5 lg:grid-cols-[340px_minmax(0,1fr)]">
              <div className="flex min-h-0 flex-col gap-2.5">
                <DarkPanel className="min-h-0" bodyClassName="min-h-0">
                  <StepRail steps={steps} nodeStates={led?.nodeStates ?? []} />
                </DarkPanel>
                <DarkPanel className="min-h-0 flex-1" title="" bodyClassName="min-h-0">
                  <PmLoad rows={led?.pmLoad ?? []} />
                </DarkPanel>
              </div>
              <DarkPanel className="min-h-0" title="" bodyClassName="min-h-0">
                <MatrixWall flows={flows} />
              </DarkPanel>
            </div>

            {/* 图例:格子样式 + 文字,一格一义 */}
            <Legend />

            {/* 最新动态跑马灯 */}
            <EventTicker events={data.recentEvents ?? []} now={now} />

            {/* 口径说明 */}
            <footer className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-0.5 text-[10.5px] text-[color:var(--m-ink-3)]">
              <span>
                口径:任务 = 问题节点;进度由节点状态自动汇总,不用人报;逾期只对在办节点按结束日计,关闭 / 上线后停止;
                墙上收全部在途流程(已完成 / 已搁置 / 已取消不上墙),在办节点的时间是它在当前状态停的天数,办结节点是从上台账到办结共用几天。
              </span>
              <span className="ml-auto">数据每 30 秒自动刷新</span>
            </footer>
          </>
        )}
      </div>
    </main>
  );
}

/** KPI 大数字块:小标签 + 特大 mono 数字 + 一句补充;逾期块红底红字(列宽由网格模板放宽) */
function Kpi({
  label,
  value,
  sub,
  tone = "ink",
}: {
  label: string;
  value: number;
  sub?: React.ReactNode;
  tone?: "ink" | "red" | "amber" | "blue" | "green";
}) {
  const color: Record<string, string> = {
    ink: "var(--m-ink)",
    red: "var(--m-red)",
    amber: "var(--m-amber)",
    blue: "var(--m-blue)",
    green: "var(--m-green)",
  };
  return (
    <div
      className="m-panel relative min-w-0 overflow-hidden px-4 py-2.5"
      style={
        tone === "red"
          ? { background: "linear-gradient(180deg, rgba(255,69,58,0.14), rgba(255,69,58,0.06))", boxShadow: "inset 0 0 0 1px rgba(255,69,58,0.35), 0 22px 50px -24px rgba(0,0,0,0.65)" }
          : undefined
      }
    >
      <div className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-[color:var(--m-ink-2)]">
        <span className="truncate">{label}</span>
      </div>
      <div className="font-data mt-1 text-[clamp(28px,2.2vw,44px)] font-bold leading-none tracking-tight tabular-nums" style={{ color: color[tone] }}>
        {value}
      </div>
      {sub !== undefined && (
        <div className="mt-1 truncate text-[10.5px] text-[color:var(--m-ink-3)]" title={typeof sub === "string" ? sub : undefined}>
          {sub}
        </div>
      )}
    </div>
  );
}

/** 图例:节点格的每一义一个样式样例 + 文字;与 matrix.tsx 的 .mc-* / .mstep-* 同一套类 */
function Legend() {
  const cells: { cls: string; label: string }[] = [
    { cls: "mc mc-idle", label: "未开始" },
    { cls: "mc mc-hq", label: "总行在办" },
    { cls: "mc mc-branch", label: "分行在办" },
    { cls: "mc mc-hq mc-wait", label: "等 TA 确认(角标)" },
    { cls: "mc mc-settled", label: "已办结 · N 天完成" },
    { cls: "mc mc-paused", label: "暂不上线" },
    { cls: "mc mc-soon", label: "临期" },
    { cls: "mc mc-od1", label: "逾期一级" },
    { cls: "mc mc-od2", label: "逾期二级" },
    { cls: "mc mc-od3", label: "逾期三级" },
  ];
  const steps: { cls: string; label: string }[] = [
    { cls: "mstep mstep-plain", label: "分析各步" },
    { cls: "mstep mstep-assess", label: "评估中" },
    { cls: "mstep mstep-run", label: "推进中" },
    { cls: "mstep mstep-confirm", label: "待 PMO 确认" },
  ];
  return (
    <div className="m-panel flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5 text-[11px] text-[color:var(--m-ink-2)]">
      <span className="font-semibold text-[color:var(--m-ink-3)]">图例</span>
      <span className="inline-flex items-center gap-1.5" style={{ color: "var(--m-ink-3)" }}>
        步牌 =
        {steps.map((it) => (
          <i key={it.label} className={it.cls} style={{ height: 16, fontSize: 10, padding: "0 6px" }}>
            {it.label}
          </i>
        ))}
      </span>
      {cells.map((it) => (
        <span key={it.label} className="inline-flex items-center gap-1.5">
          <i className={`mc mc-sm ${it.cls.replace(/^mc /, "")}`} aria-hidden="true" />
          {it.label}
        </span>
      ))}
      <span className="inline-flex items-center" style={{ color: "var(--m-ink-3)" }}>
        在办格数字 = 在当前状态停的天数;办结格 = 从上台账到办结共用几天
      </span>
    </div>
  );
}

"use client";

/**
 * 数据大屏 · 全维度(专属路由 /monitor,为挂在墙上看而设计)
 * 暗色玻璃。整页按视口布局:不限宽度、行高按比例分配、图表按面板实测尺寸绘制,
 * 任何分辨率的屏幕都撑满、无滚动(小屏自动回退为正常滚动)。口径:
 *  - 顶部六个数:累计收集 / 在途项目 / 待评审 / 逾期预警 / 改造完成 / 按期完成率与平均周期
 *  - 第二行:近 6 个月趋势、在途项目的阶段分布、在途健康度构成
 *  - 第三行:PM 负载、申报部门 TOP5、线上系统涉及度、需求承接(全池诊断与承接积压)
 *  - 底部:最新动态跑马灯(全部节点性事件循环滚动)
 * 数据来自 /api/admin/overview?full=1,每 30 秒刷新。需登录;未登录或会话失效去 /login。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Maximize2, Minimize2 } from "lucide-react";
import { authFetch, getToken, getUser } from "@/lib/auth";
import type { Overview, OverviewCount, OverviewEvent, OverviewProgress, OverviewTrend } from "@/lib/types";
import type { LedgerOverviewData } from "@/lib/ledger-view";
import { cn } from "@/lib/utils";

const INK = "rgba(255,255,255,0.92)";
const INK2 = "rgba(255,255,255,0.62)";
const INK3 = "rgba(255,255,255,0.4)";
const C = { blue: "#0a84ff", cyan: "#64d2ff", green: "#30d158", amber: "#ff9f0a", red: "#ff453a", indigo: "#5e5ce6", violet: "#bf5af2" };

const cardStyle: React.CSSProperties = {
  background: "linear-gradient(180deg, rgba(255,255,255,0.085), rgba(255,255,255,0.045))",
  backdropFilter: "blur(24px) saturate(160%)",
  WebkitBackdropFilter: "blur(24px) saturate(160%)",
  boxShadow: "inset 0 1px 0 rgba(255,255,255,0.14), inset 0 0 0 0.5px rgba(255,255,255,0.09), 0 18px 44px -20px rgba(0,0,0,0.6)",
};

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** 容器实测尺寸:图表按面板实际像素绘制,任何屏幕都正好铺满面板 */
function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (!r) return;
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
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
      // 已进入推进中的台账项目由后端单列在「推进中」一格(key = ledger_running),不在「已立项 · 分析中」里
      const ov = await authFetch<Overview>("/api/admin/overview?full=1", { cache: "no-store" });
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
      // 网络抖动:保留上一次的数据,提示已过期
      setStale(true);
    }
  }, []);

  useEffect(() => {
    if (!getToken()) {
      router.replace("/login");
      return;
    }
    // 无岗位的纯提交人看不了全局统计(数据接口同样会拒绝),回工作台
    const u = getUser();
    if (u && u.role !== "admin" && !u.jobRole) {
      router.replace("/work");
      return;
    }
    void load();
    const poll = setInterval(() => void load(), 30_000);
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

  const time = now.toLocaleTimeString("zh-CN", { hour12: false });
  const date = now.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", weekday: "long" });

  const d = data;
  const overdueTotal = (d?.overdueItems ?? 0) + (d?.overdueStages ?? 0);
  const stageRows = useMemo(() => {
    const rows = (d?.byStage ?? []).map((n, i) => ({
      label: d?.stageNames?.[i] ?? `阶段 ${i + 1}`,
      value: n,
      color: stageColor(d?.stageKeys?.[i] ?? ""),
    }));
    return rows;
  }, [d]);
  // 大屏新增的台账聚合(overview.ledger;类型在 lib/ledger-view.ts)
  const ledgerData = (d as (Overview & { ledger?: LedgerOverviewData | null }) | null)?.ledger ?? null;
  // 需求承接:全池诊断按解决顺序排列,与需求池、承接页同一种配色(绿 = 线下、靛蓝 = 不互通、琥珀 = 无法移动端)
  const intakeRows = useMemo<BarRow[]>(
    () => [
      { label: "线下节点", value: d?.intake?.offline ?? 0, color: C.green, note: `涉及 ${d?.intake?.offlineAffected ?? 0} 条` },
      { label: "系统不互通", value: d?.intake?.interop ?? 0, color: C.indigo, note: `涉及 ${d?.intake?.interopAffected ?? 0} 条` },
      { label: "无法移动端", value: d?.intake?.mobile ?? 0, color: C.amber, note: `涉及 ${d?.intake?.mobileAffected ?? 0} 条` },
    ],
    [d],
  );
  const intakeAside = d?.intake
    ? [d.intake.triage > 0 ? `待初析 ${d.intake.triage}` : "", d.intake.final > 0 ? `待终审 ${d.intake.final}` : ""].filter(Boolean).join(" · ") || "承接无积压"
    : undefined;
  const pmRows = useMemo(
    () => (d?.pmLoad ?? []).map((x) => ({ label: x.name, value: x.active, note: loadNote(x.overdue, x.blocked) })),
    [d],
  );
  const healthSegments = [
    { label: "正常", value: d?.byHealth.on_track ?? 0, color: C.green },
    { label: "有风险", value: d?.byHealth.at_risk ?? 0, color: C.amber },
    { label: "已偏离", value: d?.byHealth.off_track ?? 0, color: C.red },
  ];
  const recentEvents = d?.recentEvents ?? [];

  return (
    <main className="relative w-full overflow-x-clip">
      {/* 暗色环境:深空 + 光场 + 网格点 */}
      <div
        className="fixed inset-0 z-0"
        aria-hidden="true"
        style={{
          background:
            "radial-gradient(64rem 44rem at 10% -12%, rgba(10,132,255,0.24), transparent 60%)," +
            "radial-gradient(54rem 38rem at 96% -6%, rgba(94,92,230,0.18), transparent 58%)," +
            "radial-gradient(60rem 42rem at 100% 108%, rgba(48,209,88,0.1), transparent 55%)," +
            "radial-gradient(48rem 34rem at -8% 110%, rgba(100,210,255,0.12), transparent 55%)," +
            "linear-gradient(180deg, #0b1020, #080c16)",
        }}
      />
      <div
        className="fixed inset-0 z-0 opacity-50"
        aria-hidden="true"
        style={{
          backgroundImage: "radial-gradient(rgba(255,255,255,0.07) 1px, transparent 1px)",
          backgroundSize: "26px 26px",
        }}
      />

      {/* 满视口布局:lg 以上高度锁定为一屏、两行图表按 3:2 分摊剩余高度;更小的屏回退为自然滚动 */}
      <div className="relative z-10 flex min-h-dvh flex-col gap-y-2.5 px-4 py-4 sm:gap-y-3 sm:px-6 sm:py-5 lg:h-dvh lg:px-8 xl:px-10">
        {/* 顶栏 */}
        <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-3">
          <div className="flex items-center gap-3">
            <BrandTile />
            <div>
              <h1 className="text-[clamp(20px,1.5vw,30px)] font-bold leading-none tracking-wide text-white/90">流程再造 · 运行监控大屏</h1>
              <p className="mt-1.5 hidden text-[clamp(10px,0.7vw,12px)] tracking-[0.24em] text-white/40 sm:block">REFORGE PROCESS REENGINEERING OVERVIEW</p>
            </div>
          </div>
          <span className="inline-flex items-center gap-2 rounded-full bg-[rgba(48,209,88,0.14)] px-4 py-2 text-[clamp(11px,0.72vw,13px)] font-semibold text-[#30d158]">
            <span className="relative flex h-[7px] w-[7px]">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#30d158] opacity-60" />
              <span className="relative inline-flex h-[7px] w-[7px] rounded-full bg-[#30d158]" />
            </span>
            {stale ? "连接中断" : "实时"}
          </span>
          <div className="ml-auto text-right">
            <div className="font-data text-[clamp(22px,1.6vw,32px)] font-bold leading-none tabular-nums tracking-wide text-white/90">{time}</div>
            <div className="font-data mt-1.5 text-[clamp(11px,0.72vw,13px)] tabular-nums text-white/40">
              {date} · 数据更新于 {updatedAgo} 秒前
            </div>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={toggleFullscreen}
              className="inline-flex items-center rounded-full bg-white/10 px-3.5 py-2 text-[clamp(11px,0.72vw,13px)] font-semibold text-white/80 transition hover:bg-white/20"
              title={isFull ? "退出全屏" : "全屏显示"}
            >
              {isFull ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              <span className="ml-1.5 hidden sm:inline">{isFull ? "退出全屏" : "全屏"}</span>
            </button>
            {/* 从哪来回哪去;直接打开大屏(没有上一页)就回工作台 */}
            <button
              type="button"
              onClick={() => (window.history.length > 1 ? router.back() : router.push("/work"))}
              className="rounded-full bg-white/10 px-3.5 py-2 text-[clamp(11px,0.72vw,13px)] font-semibold text-white/80 transition hover:bg-white/20"
            >
              返回
            </button>
          </div>
        </header>

        {/* 六个核心数 */}
        <div className="grid shrink-0 grid-cols-2 gap-3 sm:gap-3.5 lg:grid-cols-3 xl:grid-cols-6">
          <Kpi label="累计收集流程" value={d?.collected} color={INK} sub={<>本月新增 <b style={{ color: C.cyan }}>+{d?.monthlyNew ?? 0}</b></>} />
          <Kpi label="在途项目" value={d?.active} color={C.blue} sub={<>含搁置 <b style={{ color: d?.onHold ? C.amber : INK2 }}>{d?.onHold ?? 0}</b> 个</>} />
          <Kpi
            label="待评审"
            value={d?.pendingReviews}
            color={(d?.pendingReviews ?? 0) > 0 ? C.indigo : INK}
            sub={<>平均已等待 <b style={{ color: (d?.reviewWaitDays ?? 0) >= 3 ? C.amber : INK2 }}>{d?.reviewWaitDays ?? 0}</b> 天</>}
          />
          <Kpi
            label="逾期预警"
            value={overdueTotal}
            color={overdueTotal > 0 ? C.red : INK}
            sub={
              <>
                工作项 {d?.overdueItems ?? 0} · 阶段 {d?.overdueStages ?? 0}
                {(d?.blockedItems ?? 0) > 0 && (
                  <>
                    {" "}
                    · 阻塞 <b style={{ color: C.amber }}>{d?.blockedItems}</b>
                  </>
                )}
              </>
            }
          />
          <Kpi label="改造完成" value={d?.done} color={C.green} sub={<>本月完成 <b style={{ color: C.green }}>+{d?.monthlyDone ?? 0}</b></>} />
          <Kpi
            label="按期完成率 · 平均周期"
            value={
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span>{d ? pct(d.onTimeRate) : "—"}</span>
                <span style={{ fontSize: "0.62em", color: INK2 }}>
                  {d?.avgCycleDays != null ? (
                    <>
                      {d.avgCycleDays}
                      <span style={{ fontSize: "0.55em" }}> 天</span>
                    </>
                  ) : (
                    "—"
                  )}
                </span>
              </span>
            }
            color={INK}
            sub={d?.onTimeRate == null && d?.avgCycleDays == null ? "还没有带目标日期的已完成项目" : "已完成项目里按目标日期完成的比例"}
            small
          />
        </div>

        {/* 第二行:趋势 / 阶段分布 / 在途健康度。lg 以上与第三行按 3:2 分摊剩余高度 */}
        <div className="grid gap-3 sm:gap-3.5 lg:min-h-0 lg:flex-[2.8] lg:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,3fr)]">
          <Panel title="月度收集与完成趋势" accent={C.cyan} aside="近 6 个月">
            {d?.trend?.length ? <TrendChart data={d.trend} /> : <Empty />}
          </Panel>
          <Panel title="阶段分布（在途存量）" accent={C.indigo}>
            {stageRows.some((r) => r.value > 0) ? <Bars rows={stageRows} unit=" 个" /> : <Empty text="当前没有在途项目" />}
          </Panel>
          <Panel title="在途健康度" accent={C.green}>
            {d ? <Donut segments={healthSegments.filter((s) => s.value > 0)} total={d.active} legend={healthSegments} /> : <Empty />}
          </Panel>
        </div>

        {/* 第三行:负责人负载 / 申报部门 / 线上系统 / 需求承接 */}
        <div className="grid gap-3 sm:gap-3.5 md:grid-cols-2 lg:min-h-0 lg:flex-[2] xl:grid-cols-4">
          <Panel title="PM 负载（在办）" accent={C.amber} aside={d?.pmLoad?.length ? `人均在办 ${avg(d.pmLoad.map((x) => x.active))} 个` : undefined}>
            {pmRows.length ? <Bars rows={pmRows} unit=" 个" color={C.cyan} /> : <Empty text="还没有 PM 在推进项目" />}
          </Panel>
          <Panel title="申报部门 TOP5" accent={C.violet}>
            {d?.departmentTop?.length ? <Bars rows={toRows(d.departmentTop)} unit=" 条" color={C.violet} /> : <Empty />}
          </Panel>
          <Panel title="线上系统涉及度" accent={C.cyan} aside="已收集流程">
            {d?.systemTop?.length ? (
              <Bars rows={toRows(d.systemTop)} unit=" 条" color="linear-gradient(90deg,#0a84ff,#64d2ff)" wide />
            ) : (
              <Empty />
            )}
          </Panel>
          <Panel title="需求承接 · 全池诊断" accent={C.green} aside={intakeAside}>
            {d?.intake?.projects ? <Bars rows={intakeRows} unit=" 个" wide /> : <Empty text="还没有进入需求承接的流程" />}
          </Panel>
        </div>

        {/* 项目推进情况:要盯一下的项目 / 每一步平均花几天 / 现在大家都在等谁 */}
        <div className="grid gap-3 sm:gap-3.5 lg:min-h-0 lg:flex-[2.2]">
          <Panel title="项目推进情况" accent={C.amber} aside="全部在途项目 · 每 30 秒刷新">
            <ProgressTiles p={d?.progress ?? null} />
          </Panel>
        </div>

        {/* 节点台账进度(台账模式):要盯的节点按等级的个数 + 每条流程的完成数 / 逾期数 */}
        <div className="grid gap-3 sm:gap-3.5 lg:min-h-0 lg:flex-[1.8]">
          <Panel title="节点台账 · 要盯的节点与各流程进度" accent={C.red} aside="台账模式项目 · 按结束日自动分级,不用人报">
            <LedgerTiles led={ledgerData} />
          </Panel>
        </div>

        {/* 最新动态跑马灯:两份相同内容首尾相接,平移一份正好无缝循环;悬停暂停 */}
        <div className="flex shrink-0 items-center gap-x-5 rounded-[22px] px-5 py-3" style={cardStyle}>
          <span className="shrink-0 text-[clamp(12px,0.82vw,14px)] font-bold" style={{ color: C.cyan }}>
            最新动态
          </span>
          {recentEvents.length ? (
            <div
              className="min-w-0 flex-1 overflow-hidden py-0.5"
              style={{ maskImage: "linear-gradient(90deg, transparent, #000 3%, #000 97%, transparent)", WebkitMaskImage: "linear-gradient(90deg, transparent, #000 3%, #000 97%, transparent)" }}
            >
              <div className="ticker-track flex w-max">
                {[0, 1].map((copy) => (
                  <div key={copy} className="flex items-center gap-x-8 pr-8" aria-hidden={copy === 1}>
                    {recentEvents.map((e) => (
                      <EventItem key={e.id} e={e} now={now} />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <span className="text-[clamp(12px,0.82vw,14px)]" style={{ color: INK3 }}>
              还没有动态
            </span>
          )}
        </div>

        {/* 底部口径 */}
        <footer className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 text-[clamp(11px,0.7vw,13px)]" style={{ color: INK3 }}>
          <span>
            口径:在途 = 进行中的流程项目;逾期 = 已过截止日且未完成的工作项与阶段;健康度取 PM 最近一次简报;按期完成率与平均周期只统计已完成项目。
          </span>
          <span className="ml-auto">数据每 30 秒自动刷新</span>
        </footer>
      </div>
    </main>
  );
}

function BrandTile() {
  return (
    <span
      className="grid h-[38px] w-[38px] place-items-center rounded-[11px] text-white"
      style={{
        background: "linear-gradient(180deg,#409cff,#0a84ff)",
        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.35), 0 8px 22px -6px rgba(10,132,255,0.8)",
      }}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
        <circle cx="5" cy="6" r="2.4" />
        <circle cx="5" cy="18" r="2.4" />
        <circle cx="19" cy="12" r="2.4" />
        <path d="M7.3 6.9 16.7 11.1M7.3 17.1 16.7 12.9" />
      </svg>
    </span>
  );
}

function Kpi({
  label,
  value,
  color,
  sub,
  small,
}: {
  label: string;
  value: React.ReactNode;
  color: string;
  sub: React.ReactNode;
  small?: boolean;
}) {
  return (
    <div className="relative min-w-0 overflow-hidden rounded-[22px] px-4 py-3.5" style={cardStyle}>
      <div className="flex items-center gap-2 text-[clamp(12px,0.82vw,15px)] font-medium leading-snug" style={{ color: INK2 }}>
        <i className="h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />
        <span>{label}</span>
      </div>
      <div className="font-data mt-2.5 font-bold leading-none tabular-nums tracking-tight" style={{ color, fontSize: small ? "clamp(22px, 1.8vw, 34px)" : "clamp(30px, 2.6vw, 48px)" }}>
        {value ?? "—"}
      </div>
      <div className="mt-2 truncate text-[clamp(11px,0.72vw,13px)]" style={{ color: INK3 }} title={typeof sub === "string" ? sub : undefined}>
        {sub}
      </div>
    </div>
  );
}

function Panel({
  title,
  accent,
  aside,
  children,
}: {
  title: string;
  accent: string;
  aside?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-[22px]" style={cardStyle}>
      <div className="flex shrink-0 items-center gap-2 px-[18px] pt-3.5 text-[clamp(13px,0.9vw,16px)] font-semibold" style={{ color: INK2 }}>
        <span className="h-3.5 w-1 shrink-0 rounded-full" style={{ background: accent }} />
        {title}
        {aside && (
          <span className="ml-auto text-[clamp(10px,0.68vw,12px)] font-normal" style={{ color: INK3 }}>
            {aside}
          </span>
        )}
      </div>
      {/* 小屏给一个最小高度让图表有容身之处;lg 以上由行高分摊,面板自然填满 */}
      <div className="min-h-[190px] min-w-0 px-3 pb-3 pt-1.5 lg:min-h-0 lg:flex-1">{children}</div>
    </section>
  );
}

function Empty({ text = "暂无数据" }: { text?: string }) {
  return (
    <p className="grid h-full min-h-[150px] place-items-center text-[clamp(12px,0.8vw,14px)]" style={{ color: INK3 }}>
      {text}
    </p>
  );
}

/** 纵轴上限取"能被 4 整除"的整数,四条网格线上的刻度才都是整数 */
function niceMax(n: number) {
  for (const p of [1, 10, 100, 1000, 10000]) {
    for (const m of [4, 8, 12, 16, 20, 24, 32, 40, 60, 80]) {
      if (m * p >= n) return m * p;
    }
  }
  return 100000;
}

function monthLabel(iso: string) {
  const [y, m] = iso.split("-");
  return m === "01" ? `${y}年1月` : `${Number(m)}月`;
}

/** 近 6 个月双线图:收集(青,带面积)与完成(绿)。按面板实测像素绘制,窗口怎么变都铺满 */
function TrendChart({ data }: { data: OverviewTrend[] }) {
  const [ref, { w, h }] = useElementSize<HTMLDivElement>();
  const W = Math.max(320, w);
  const H = Math.max(170, h);
  const L = 44;
  const R = 20;
  const T = 34;
  const B = 34;
  // 字号 / 圆点 / 线宽随面板高度缩放,大屏上依然清晰可读
  const fs = Math.min(14, Math.max(10.5, H * 0.052));
  const dot = Math.max(3.2, H * 0.016);
  const stroke = Math.max(2.4, H * 0.011);
  const max = niceMax(Math.max(1, ...data.map((d) => Math.max(d.collected, d.done))));
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, data.length - 1);
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const line = (pick: (d: OverviewTrend) => number) => data.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(pick(d)).toFixed(1)}`).join(" ");
  const area = `${line((d) => d.collected)} L${x(data.length - 1).toFixed(1)} ${y(0)} L${x(0).toFixed(1)} ${y(0)} Z`;
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div ref={ref} className="h-full w-full">
      {w > 0 && h > 0 && (
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" role="img" aria-label={`近 ${data.length} 个月收集与完成趋势，月度最多 ${max} 条`}>
          <defs>
            <linearGradient id="monitor-trend-area" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={C.cyan} stopOpacity="0.32" />
              <stop offset="100%" stopColor={C.cyan} stopOpacity="0" />
            </linearGradient>
          </defs>
          {ticks.map((t) => (
            <g key={t}>
              <path d={`M${L} ${y(max * t)} H${W - R}`} stroke="rgba(255,255,255,0.08)" />
              <text x={L - 8} y={y(max * t) + fs * 0.32} textAnchor="end" fontSize={fs} fill={INK3}>
                {Math.round(max * t)}
              </text>
            </g>
          ))}
          <path d={area} fill="url(#monitor-trend-area)" />
          <path d={line((d) => d.done)} fill="none" stroke={C.green} strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" />
          <path d={line((d) => d.collected)} fill="none" stroke={C.cyan} strokeWidth={stroke * 1.08} strokeLinecap="round" strokeLinejoin="round" />
          {data.map((d, i) => (
            <g key={d.month}>
              <circle cx={x(i)} cy={y(d.done)} r={dot} fill={C.green}>
                <title>{`${d.month} · 完成 ${d.done}`}</title>
              </circle>
              <circle cx={x(i)} cy={y(d.collected)} r={i === data.length - 1 ? dot * 1.35 : dot} fill={C.cyan} stroke={i === data.length - 1 ? "#0a0e1a" : "none"} strokeWidth={stroke}>
                <title>{`${d.month} · 收集 ${d.collected}`}</title>
              </circle>
              <text x={x(i)} y={H - 11} textAnchor="middle" fontSize={fs} fill={INK3}>
                {monthLabel(d.month)}
              </text>
            </g>
          ))}
          <g fontSize={fs} fontWeight="600">
            <rect x={W - 152} y={10} width={fs * 0.9} height={3} rx={1.5} fill={C.cyan} />
            <text x={W - 136} y={fs + 8} fill={INK2}>
              收集
            </text>
            <rect x={W - 98} y={10} width={fs * 0.9} height={3} rx={1.5} fill={C.green} />
            <text x={W - 82} y={fs + 8} fill={INK2}>
              完成
            </text>
          </g>
        </svg>
      )}
    </div>
  );
}

interface BarRow {
  label: string;
  value: number;
  note?: string;
  color?: string;
}

function stageColor(key: string) {
  switch (key) {
    case "intake":
      return C.amber;
    case "pending_start":
      return "rgba(255,255,255,0.34)";
    case "ledger_running":
      return C.blue;
    case "require":
    case "design":
      return C.indigo;
    case "build":
    case "trial":
      return C.blue;
    case "accept":
      return C.green;
    case "operate":
      return C.cyan;
    default:
      return "rgba(255,255,255,0.4)";
  }
}

function loadNote(overdue: number, blocked: number) {
  // 紧凑写法(不留空格):数值列在四联小面板里只有一百来像素,省下的宽度留给条形
  return [overdue ? `${overdue}逾期` : "", blocked ? `${blocked}阻塞` : ""].filter(Boolean).join("·");
}

function toRows(list: OverviewCount[]): BarRow[] {
  return list.map((x) => ({ label: x.name, value: x.count }));
}

/** 横向条形:标签 / 条 / 数值。行按面板高度均分(auto-rows-fr),条宽变化带过渡,轮询刷新时能看出增减 */
function Bars({ rows, unit, color = "rgba(255,255,255,0.34)", wide }: { rows: BarRow[]; unit: string; color?: string; wide?: boolean }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  // 标签 / 数值列按面板宽度取百分比再设上限:四联小面板时条形仍有长度,超宽屏上又不至于拉得太开
  const labelWidth = wide ? "w-[26%] max-w-[118px]" : "w-[25%] max-w-[110px]";
  const valueWidth = rows.some((r) => r.note) ? "w-[44%] max-w-[160px]" : "w-[30%] max-w-[104px]";
  return (
    <ul className="grid h-full auto-rows-fr gap-x-3 px-1.5 pb-1" aria-label="条形分布">
      {rows.map((r) => (
        <li key={r.label} className="flex min-h-0 items-center gap-3 text-[clamp(12px,0.8vw,14px)]">
          <span className={`${labelWidth} shrink-0 truncate`} style={{ color: INK2 }} title={r.label}>
            {r.label}
          </span>
          <span className="h-[clamp(10px,1.4vh,18px)] min-w-0 flex-1 overflow-hidden rounded-full bg-white/10">
            <span
              className="block h-full rounded-full transition-[width] duration-700 ease-out"
              style={{ width: `${(r.value / max) * 100}%`, background: r.color ?? color, minWidth: r.value > 0 ? 6 : 0 }}
            />
          </span>
          <span className={`font-data ${valueWidth} shrink-0 whitespace-nowrap text-right text-[clamp(11px,0.72vw,13px)] tabular-nums`} style={{ color: INK2 }}>
            <b style={{ color: INK }}>{r.value}</b>
            {unit}
            {r.note && <span style={{ color: INK3, fontSize: "0.92em" }}> · {r.note}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** 岗位缩写:waitingOn 里的 role 是岗位代码,上墙用缩写 */
const ROLE_SHORT: Record<string, string> = { cto: "CTO", pm: "PM", handler: "BH", dev: "TH", viewer: "PMO" };

/**
 * 项目推进情况的三块小格:
 *   要盯一下的项目(好几天没动 / 已经晚了) · 每一步平均花几天(黄色=比平时慢) · 现在大家都在等谁。
 * 数字后面直接跟单位(天 / 个),不带小数、不带与平时相比的预期值。
 */
function ProgressTiles({ p }: { p: OverviewProgress | null }) {
  if (!p) return <Empty text="还没有推进数据" />;
  const stageMax = Math.max(1, ...p.stageDays.map((s) => s.avgDays));
  return (
    <div className="grid h-full min-h-0 gap-3 md:grid-cols-3 md:gap-3.5">
      {/* 要盯一下的项目 */}
      <div className="min-w-0 rounded-[18px] bg-white/5 px-4 py-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.09)]">
        <div className="mb-2.5 text-[clamp(11px,0.72vw,13px)] font-semibold text-white/55">要盯一下的项目</div>
        <div className="font-data text-[clamp(26px,2vw,42px)] font-bold leading-none tracking-tight text-[#ffb340]">
          {p.stalled}
          <small className="ml-1.5 text-[clamp(11px,0.72vw,13px)] font-medium tracking-normal text-white/55">个好几天没动</small>
        </div>
        <div className="font-data mt-2.5 text-[clamp(20px,1.5vw,30px)] font-bold leading-none tracking-tight text-[#ff6b61]">
          {p.late}
          <small className="ml-1.5 text-[clamp(11px,0.72vw,13px)] font-medium tracking-normal text-white/55">个已经晚了</small>
        </div>
        {p.longestStalledDays > 0 && (
          <div className="mt-3 truncate text-[clamp(11px,0.7vw,13px)] text-white/45">最久的一个已经 {Math.round(p.longestStalledDays)} 天没动静</div>
        )}
      </div>

      {/* 每一步平均花几天:条长按平均天数,hot(比平时慢)用黄色 */}
      <div className="min-w-0 rounded-[18px] bg-white/5 px-4 py-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.09)]">
        <div className="mb-3 text-[clamp(11px,0.72vw,13px)] font-semibold text-white/55">
          每一步平均花几天 <span className="font-normal text-white/45">· 黄色=比平时慢</span>
        </div>
        {p.stageDays.length === 0 ? (
          <Empty text="还没有阶段数据" />
        ) : (
          <ul className="grid content-start gap-2.5">
            {p.stageDays.map((s) => (
              <li key={s.key} className="grid grid-cols-[minmax(56px,30%)_minmax(0,1fr)_auto] items-center gap-2.5 text-[clamp(11px,0.72vw,13px)] text-white/70">
                <span className="truncate" title={s.name}>
                  {s.name}
                </span>
                <span className="h-[7px] overflow-hidden rounded-full bg-white/10">
                  <span
                    className="block h-full rounded-full transition-[width] duration-700 ease-out"
                    style={{
                      width: `${Math.max(3, Math.round((s.avgDays / stageMax) * 100))}%`,
                      background: s.hot ? "linear-gradient(90deg,#ff9500,#ffb340)" : "linear-gradient(90deg,#2b95ff,#6fb6ff)",
                      minWidth: s.avgDays > 0 ? 5 : 0,
                    }}
                  />
                </span>
                <b className={cn("whitespace-nowrap font-data font-semibold tabular-nums", s.hot ? "text-[#ffb340]" : "text-white")}>{Math.round(s.avgDays)} 天</b>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* 现在大家都在等谁:只统计别人等了这个人几天,不是考核个人 */}
      <div className="min-w-0 rounded-[18px] bg-white/5 px-4 py-3.5 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.09)]">
        <div className="mb-3 text-[clamp(11px,0.72vw,13px)] font-semibold text-white/55">现在大家都在等谁</div>
        {p.waitingOn.length === 0 ? (
          <Empty text="现在没有在等谁" />
        ) : (
          <ul className="grid content-start gap-2.5">
            {p.waitingOn.map((w) => (
              <li key={w.userId} className="flex items-center gap-2.5 text-[clamp(11px,0.72vw,13px)] text-white/70" title={`等他处理 ${w.units} 件事`}>
                <span
                  className="grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white"
                  style={{ background: "linear-gradient(180deg,#5a6478,#3a4254)" }}
                  aria-hidden="true"
                >
                  {(w.name || "?").slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {w.name}
                  {w.role && ROLE_SHORT[w.role] && <span className="ml-1 text-white/45">{ROLE_SHORT[w.role]}</span>}
                </span>
                <b className="whitespace-nowrap font-data font-semibold tabular-nums text-white">{w.days} 天</b>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * 节点台账的三块小格(台账模式):要盯的节点按 逾期三级 / 二级 / 一级 / 临期 的个数,
 * 右边是每条流程的完成数 / 逾期数。逾期只对在办节点按结束日计,系统自动,不用人报。
 */
function LedgerTiles({ led }: { led: LedgerOverviewData | null }) {
  if (!led || led.rows.length === 0) return <Empty text="还没有台账模式的流程项目" />;
  const gradeOf = (g: string) => led.nodes.filter((n) => n.grade === g).length;
  const lanes = [
    { g: "overdue_3", label: "逾期三级", color: "#ff453a" },
    { g: "overdue_2", label: "逾期二级", color: "#ff7369" },
    { g: "overdue_1", label: "逾期一级", color: C.amber },
    { g: "due_soon", label: "临期", color: "#ffd60a" },
  ];
  return (
    <div className="grid h-full min-h-0 gap-3 md:grid-cols-[minmax(200px,26%)_minmax(0,1fr)] md:gap-3.5">
      <div className="grid min-w-0 grid-cols-2 content-start gap-2.5">
        {lanes.map(({ g, label, color }) => (
          <div key={g} className="flex min-w-0 flex-col justify-center rounded-[18px] bg-white/5 px-4 py-3 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.09)]">
            <div className="text-[clamp(10px,0.68vw,12px)]" style={{ color: INK2 }}>
              {label}
            </div>
            <div className="font-data mt-1 text-[clamp(22px,1.8vw,34px)] font-bold leading-none tabular-nums" style={{ color }}>
              {gradeOf(g)}
              <small className="ml-1 text-[clamp(10px,0.66vw,12px)] font-medium tracking-normal" style={{ color: INK3 }}>
                个节点
              </small>
            </div>
          </div>
        ))}
      </div>
      <div className="min-w-0 rounded-[18px] bg-white/5 px-4 py-3 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.09)]">
        <div className="mb-2.5 text-[clamp(11px,0.72vw,13px)] font-semibold" style={{ color: INK2 }}>
          各流程进度 <span className="font-normal" style={{ color: INK3 }}>· 已完成 / 共 · 逾期按结束日算</span>
        </div>
        {led.rows.length === 0 ? (
          <Empty text="还没有台账流程" />
        ) : (
          <ul className="grid content-start gap-2.5">
            {led.rows.slice(0, 6).map((r) => {
              const confirm = r.phase === "confirm";
              return (
                <li key={r.projectId} className="grid grid-cols-[minmax(80px,24%)_minmax(0,1fr)_auto] items-center gap-2.5 text-[clamp(11px,0.72vw,13px)]" style={{ color: INK2 }}>
                  <span className="truncate" title={r.projectName}>
                    {r.projectName}
                  </span>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="h-[7px] min-w-0 flex-1 overflow-hidden rounded-full bg-white/10">
                      <span
                        className="block h-full rounded-full transition-[width] duration-700 ease-out"
                        style={{ width: `${r.total > 0 ? Math.max(2, Math.round((r.done / r.total) * 100)) : 0}%`, background: "linear-gradient(90deg,#2b95ff,#6fb6ff)", minWidth: r.done > 0 ? 5 : 0 }}
                      />
                    </span>
                    <b className="font-data whitespace-nowrap tabular-nums" style={{ color: INK }}>
                      {r.done}/{r.total}
                    </b>
                  </span>
                  <span className="whitespace-nowrap font-data tabular-nums" style={{ color: r.overdue > 0 ? "#ff7369" : confirm ? C.cyan : INK3 }}>
                    {r.overdue > 0
                      ? `逾期 ${r.overdue}${r.maxOverdueDays > 0 ? ` · 最长 ${r.maxOverdueDays} 天` : ""}`
                      : confirm
                        ? "待 PMO 最终确认"
                        : r.awaitingPm > 0
                          ? `等 PM 确认 ${r.awaitingPm}`
                          : "无逾期"}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {led.rows.length > 6 && (
          <div className="mt-2 text-[clamp(10px,0.66vw,12px)]" style={{ color: INK3 }}>
            还有 {led.rows.length - 6} 条流程都在正常推进
          </div>
        )}
      </div>
    </div>
  );
}

/** 环形图:各段按占在途总数的比例绕一圈,中间写在途总数。等比缩放铺满面板 */
function Donut({
  segments,
  total,
  legend,
}: {
  segments: { label: string; value: number; color: string }[];
  total: number;
  legend: { label: string; value: number; color: string }[];
}) {
  const r = 62;
  const circumference = 2 * Math.PI * r;
  let acc = 0;
  return (
    <svg viewBox="0 0 300 196" className="mx-auto block h-full w-full max-w-[520px]" preserveAspectRatio="xMidYMid meet" role="img" aria-label={`在途项目 ${total} 个：${legend.map((s) => `${s.label} ${s.value}`).join("，")}`}>
      <g transform="translate(150,92)">
        <circle r={r} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="18" />
        {segments.map((s) => {
          const len = (s.value / Math.max(1, total)) * circumference;
          const offset = acc;
          acc += len;
          return (
            <circle
              key={s.label}
              r={r}
              fill="none"
              stroke={s.color}
              strokeWidth="18"
              strokeDasharray={`${len} ${circumference - len}`}
              strokeDashoffset={-offset}
              transform="rotate(-90)"
            />
          );
        })}
        <text y="-2" textAnchor="middle" fontSize="30" fontWeight="700" fill={INK} className="font-data">
          {total}
        </text>
        <text y="18" textAnchor="middle" fontSize="11" fill={INK3}>
          在途项目
        </text>
      </g>
      <g fontSize="11" fill={INK2}>
        {legend.map((s, i) => (
          <g key={s.label} transform={`translate(${18 + i * 92},180)`}>
            <circle r="4" fill={s.color} />
            <text x="10" y="4">
              {s.label} <tspan className="font-data" fill={INK}>{s.value}</tspan>
            </text>
          </g>
        ))}
      </g>
    </svg>
  );
}

const EVENT_LABEL: Record<string, string> = {
  project_created: "提交流程",
  review_submitted: "提交评审",
  review_approved: "评审通过",
  review_rejected: "评审驳回",
  review_withdrawn: "撤回评审",
  review_admin_decided: "管理员裁决",
  stage_rewound: "回退阶段",
  stage_skipped: "跳过阶段",
  project_status: "变更项目状态",
  project_updated: "修改项目信息",
  intake_triaged: "完成初级分析",
  intake_final_passed: "PMO 终审通过",
  intake_final_returned: "PMO 退回整改",
  // 节点台账(2026-12-16)
  ledger_running: "进入推进中",
  ledger_confirm_pending: "全部节点处理完",
  node_ledger_created: "建立节点台账",
  node_state_changed: "节点推进",
  node_due_changed: "调整结束日",
  node_owner_changed: "节点换负责人",
};
const EVENT_DOT: Record<string, string> = {
  project_created: C.green,
  review_submitted: C.amber,
  review_approved: C.green,
  review_rejected: C.red,
  review_withdrawn: C.amber,
  stage_rewound: C.red,
  stage_skipped: C.amber,
  intake_triaged: C.indigo,
  intake_final_passed: C.green,
  intake_final_returned: C.red,
  ledger_running: C.green,
  ledger_confirm_pending: C.blue,
  node_ledger_created: C.indigo,
  node_state_changed: C.green,
  node_due_changed: C.amber,
  node_owner_changed: C.amber,
};

/** 上墙的一句话。需求承接阶段的评审是技术可行性评估:事件里带着 intake 标记的,不叫「评审」 */
function eventLabel(e: OverviewEvent): string {
  const intake = e.detail?.intake === true || e.detail?.awaitingFinal === true;
  switch (e.kind) {
    case "review_submitted":
      return intake ? "提交技术可行性评估" : EVENT_LABEL.review_submitted;
    case "review_approved":
      return intake ? "技术可行性评估通过" : EVENT_LABEL.review_approved;
    case "review_rejected":
      return intake ? "技术可行性评估退回" : EVENT_LABEL.review_rejected;
    case "review_withdrawn":
      return intake ? "撤回技术可行性评估" : EVENT_LABEL.review_withdrawn;
    default:
      return EVENT_LABEL[e.kind] ?? e.kind;
  }
}

function ago(iso: string, now: Date) {
  const s = Math.max(0, (now.getTime() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

function EventItem({ e, now }: { e: OverviewEvent; now: Date }) {
  return (
    <Link href={`/projects/${e.projectId}`} prefetch={false} className="inline-flex items-center gap-1.5 whitespace-nowrap transition hover:text-white" title={ago(e.createdAt, now)}>
      <span className="h-[5px] w-[5px] rounded-full" style={{ background: EVENT_DOT[e.kind] ?? "rgba(255,255,255,0.4)" }} />
      <span className="font-data" style={{ color: INK3 }}>
        {e.actor || "系统"}
      </span>
      <span>{eventLabel(e)}</span>
      <span className="max-w-[16em] truncate" style={{ color: INK }}>
        {e.projectName}
      </span>
    </Link>
  );
}

function pct(v: number | null | undefined) {
  return v == null ? "—" : `${Math.round(v * 100)}%`;
}

function avg(ns: number[]) {
  return ns.length ? (ns.reduce((a, b) => a + b, 0) / ns.length).toFixed(1).replace(/\.0$/, "") : "0";
}

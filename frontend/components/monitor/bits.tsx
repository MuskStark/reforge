"use client";

/**
 * 监控大屏(/monitor,深色科技风)的通用小件:玻璃面板、空态、品牌标、实时徽标,
 * 以及列表的窗口化(按可用高度算常驻几行)与自动翻页(无人操作也能看全)。
 * 颜色一律走 monitor-dark.css 里的 --m-* 变量,这里不写死色值;动画尊重 prefers-reduced-motion。
 */

import { useEffect, useRef, useState } from "react";

/** 玻璃面板:标题与右注记都缺省时不出头行(内容由子组件自带);lg 以上内容区由父行分摊高度 */
export function DarkPanel({
  title = "",
  aside,
  right,
  children,
  className,
  bodyClassName,
}: {
  title?: string;
  aside?: string;
  right?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  const hasHead = Boolean(title || aside || right);
  return (
    <section className={`m-panel flex min-h-0 min-w-0 flex-col overflow-hidden px-4 py-3 ${className ?? ""}`}>
      {hasHead && (
        <div className="flex shrink-0 items-center gap-2.5">
          {title && <h2 className="text-[13px] font-semibold tracking-wide text-[color:var(--m-ink-2)]">{title}</h2>}
          {aside && <span className="text-[11px] text-[color:var(--m-ink-3)]">{aside}</span>}
          {right && <span className="ml-auto flex items-center gap-2">{right}</span>}
        </div>
      )}
      <div className={`${hasHead ? "mt-2 " : ""}min-h-0 flex-1 ${bodyClassName ?? ""}`}>{children}</div>
    </section>
  );
}

/** 面板空态:一句人话,不白屏 */
export function DarkEmpty({ text }: { text: string }) {
  return (
    <p className="grid h-full min-h-[80px] place-items-center px-4 text-center text-[12.5px] text-[color:var(--m-ink-3)]">
      {text}
    </p>
  );
}

/** 品牌标:与外壳同一个小流程图记号(深色底上蓝渐变) */
export function BrandMark() {
  return (
    <span
      className="grid h-[36px] w-[36px] shrink-0 place-items-center rounded-[10px] text-white"
      style={{
        background: "linear-gradient(180deg,#409cff,#0a84ff)",
        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.35), 0 8px 22px -6px rgba(10,132,255,0.8)",
      }}
    >
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
        <circle cx="5" cy="6" r="2.4" />
        <circle cx="5" cy="18" r="2.4" />
        <circle cx="19" cy="12" r="2.4" />
        <path d="M7.3 6.9 16.7 11.1M7.3 17.1 16.7 12.9" />
      </svg>
    </span>
  );
}

/** 实时 / 刷新失败徽标(刷新失败必须看得出来,不能静默停在旧数据上) */
export function LiveBadge({ stale }: { stale: boolean }) {
  return (
    <span
      className="inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[11.5px] font-semibold"
      style={
        stale
          ? { background: "rgba(245,166,35,0.16)", color: "var(--m-amber-dim)" }
          : { background: "rgba(48,209,88,0.14)", color: "var(--m-green)" }
      }
    >
      <span
        className={stale ? "m-live-dot" : "m-live-dot"}
        aria-hidden="true"
        style={{ background: stale ? "var(--m-amber-dim)" : "var(--m-green)" }}
      />
      {stale ? "刷新失败 · 自动重试中" : "实时"}
    </span>
  );
}

/** 顶栏右侧的幽灵按钮(全屏 / 返回) */
export function GhostButton({
  onClick,
  title,
  children,
}: {
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11.5px] font-semibold text-[color:var(--m-ink-2)] transition hover:text-[color:var(--m-ink)]"
      style={{ borderColor: "rgba(255,255,255,0.16)", background: "rgba(255,255,255,0.05)" }}
    >
      {children}
    </button>
  );
}

/* ---- 列表的窗口化与自动翻页(上百条任务时大屏也要能看) ---- */

/** 按容器实测高度算能常驻几行:行高固定、留出汇总行的位置;量不出来时用 max 兜底 */
export function useWindowCount(ref: React.RefObject<HTMLDivElement | null>, rowH: number, reserve: number, min = 2, max = 12) {
  const [n, setN] = useState(max);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight;
      if (h <= 0) return;
      setN(Math.min(max, Math.max(min, Math.floor((h - reserve) / rowH))));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, rowH, reserve, min, max]);
  return n;
}

/**
 * 自动翻页:每 pageMs 向下翻一屏;到底后回到顶部,顶页(最要紧的前 N 条)多停 topDwell 轮。
 * 悬停暂停(有人凑近看)、页面切到后台暂停;系统开了「减少动态」就不动。
 */
export function usePagedTour(ref: React.RefObject<HTMLDivElement | null>, enabled: boolean, pageMs = 9000, topDwell = 2) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let hold = 0;
    const timer = window.setInterval(() => {
      if (document.hidden || el.matches(":hover")) return;
      const max = el.scrollHeight - el.clientHeight;
      if (max <= 8) return;
      if (hold > 0) {
        hold--;
        return;
      }
      if (el.scrollTop >= max - 8) {
        el.scrollTo({ top: 0, behavior: "smooth" });
        hold = topDwell;
        return;
      }
      el.scrollBy({ top: el.clientHeight, behavior: "smooth" });
    }, pageMs);
    return () => window.clearInterval(timer);
  }, [ref, enabled, pageMs, topDwell]);
}

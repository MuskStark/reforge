"use client";

/**
 * 动效规范(全站共用的一组小件):数值与 app/globals.css 的 --motion-* 变量同一套,改一处要同步另一处。
 * 原则:少而准;只动 transform 与 opacity;主元素先动、次元素 50ms 小错峰(上限 8 项,其余直接出现);
 * 缓动柔和(ease-out 进入、ease-in 更快退出),不弹跳、不循环。
 *
 * 减弱动态效果走两道保险:
 *  1. <MotionProvider reducedMotion="user"> 跟随系统偏好,motion 库把 transform / layout 动画降为即时;
 *  2. 下面每个变体工厂自己读 useReducedMotion,减弱时直接退化成只变透明度(或原位淡入)。
 */

import type { ReactNode } from "react";
import { motion, MotionConfig, useReducedMotion } from "motion/react";

/** 缓动(与 globals.css 的 --ease-out / --ease-in 同一条曲线) */
export const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];
export const EASE_IN: [number, number, number, number] = [0.4, 0, 1, 1];

/** 时长(秒;motion 用秒)。fast 150 / base 240 / enter 420 / exit 180,与 --motion-* 同一套 */
export const DUR = { fast: 0.15, base: 0.24, enter: 0.42, exit: 0.18 } as const;

/** 错峰步长:每项 50ms,最多 8 项——第 9 项起不加 delay,直接出现 */
export const staggerDelay = (index: number) => Math.min(Math.max(index, 0), 7) * 0.05;

/** 应用外壳(根布局)挂的统一开关:只包一层 Context、渲染结果与 children 完全一致,
 *  服务端与客户端首帧相同,不会水合不匹配。 */
export function MotionProvider({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}

/** fadeRise:默认入场(y 16→0 + 透明度,420ms);标签切换这类小切换传 duration 0.24。
 *  减弱动态时 y 归零,只做透明度。 */
export function useFadeRise(distance = 16, duration: number = DUR.enter) {
  const reduced = useReducedMotion();
  return {
    initial: { opacity: 0, y: reduced ? 0 : distance },
    animate: { opacity: 1, y: 0 },
    transition: { duration, ease: EASE_OUT },
  };
}

/** scaleFade:微强调(0.98→1,220ms)——角标、确认标记、弹层这类小件 */
export function useScaleFade() {
  const reduced = useReducedMotion();
  return {
    initial: { opacity: 0, scale: reduced ? 1 : 0.98 },
    animate: { opacity: 1, scale: 1 },
    transition: { duration: 0.22, ease: EASE_OUT },
  };
}

/** 列表项的小错峰入场(工作台分组、项目卡片):挂载时播一次,不逐项退出。
 *  减弱动态时错峰与位移一并取消——内容立即完整可见,不排队等 delay */
export function useStaggerItem(index: number, distance = 14) {
  const reduced = useReducedMotion();
  return {
    initial: { opacity: 0, y: reduced ? 0 : distance },
    animate: { opacity: 1, y: 0 },
    transition: {
      duration: reduced ? DUR.fast : DUR.base,
      ease: EASE_OUT,
      delay: reduced ? 0 : staggerDelay(index),
    },
  };
}

/** 抽屉 / 侧滑层:面板从右滑入 + 透明度(base);遮罩只做透明度;退出更快(ease-in,180ms)。
 *  用法:<AnimatePresence>{open && <Drawer/>}</AnimatePresence>,Drawer 根节点展开 panel/overlay。 */
export function useSlideIn(from: "right" | "left" = "right", distance = 56) {
  const reduced = useReducedMotion();
  const off = reduced ? 0 : from === "right" ? distance : -distance;
  return {
    panel: {
      initial: { opacity: 0, x: off },
      animate: { opacity: 1, x: 0 },
      exit: { opacity: 0, x: off, transition: { duration: DUR.exit, ease: EASE_IN } },
      transition: { duration: DUR.base, ease: EASE_OUT },
    },
    overlay: {
      initial: { opacity: 0 },
      animate: { opacity: 1 },
      exit: { opacity: 0, transition: { duration: DUR.exit, ease: EASE_IN } },
    },
  };
}

/** 数值 / 状态文本的轻过渡:配合 key={值} 使用,值变化时 240ms 的透明度过渡(0.35→1) */
export function useValueFade() {
  return {
    initial: { opacity: 0.35 },
    animate: { opacity: 1 },
    transition: { duration: DUR.base, ease: EASE_OUT },
  };
}

/* ---- 静态版(map 里逐项渲染时用, hooks 不能在循环里调用)。
   变换的减弱退化由 MotionProvider(reducedMotion="user") 全局兜底 ---- */

/** fadeRise 的静态版:新上报的进度记录、时间线条目进入(与 useFadeRise 同一套数值:420ms) */
export const FADE_RISE = {
  initial: { opacity: 0, y: 16 },
  animate: { opacity: 1, y: 0 },
  transition: { duration: DUR.enter, ease: EASE_OUT },
};

/** scaleFade 的静态版:标记角标、新增的标记行 */
export const SCALE_FADE = {
  initial: { opacity: 0, scale: 0.98 },
  animate: { opacity: 1, scale: 1 },
  transition: { duration: 0.22, ease: EASE_OUT },
};

/** 一次性入场包装(挂载时 fadeRise + 小错峰):工作台分组卡这类整卡进场。
 *  只在挂载时播一次;刷新 / 重渲染不重放;没有退出动画,列表筛选时旧项直接消失。 */
export function Rise({
  index = 0,
  distance = 14,
  className,
  children,
}: {
  /** 错峰序号:每项 50ms,最多 8 项 */
  index?: number;
  distance?: number;
  className?: string;
  children: ReactNode;
}) {
  const props = useStaggerItem(index, distance);
  return (
    <motion.div {...props} className={className}>
      {children}
    </motion.div>
  );
}

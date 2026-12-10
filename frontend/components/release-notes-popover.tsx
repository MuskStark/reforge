"use client";

/**
 * 发版自动弹窗:登录后打开页面时,若最新一条更新说明这个浏览器还没看过,约 1 秒后弹出来。
 * 挂在根布局(app/layout.tsx)而不是某个页面里:Dialog 不走 portal、原地渲染,
 * 放进页面会掉进 glass-card 这类 fixed 祖先的范围,遮罩和弹窗都会被困在卡片里。
 *
 * 这些情况这次先不弹,留到下次换页 / 窗口重新获得焦点再试:
 *  - 页面上已有别的弹窗([role="dialog"])或正全屏——别打断手头的事;
 *  - 没登录(登录页、收集表的登录门卡)——本来就轮不到它;
 *  - 数据大屏 /monitor——挂在墙上常年给人看,不能老弹;
 *  - 最新一条已经看过(localStorage 记着 id)——每个浏览器、每条更新只弹一次。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { ReleaseNotesDialog } from "@/components/release-notes-dialog";
import { getToken, getUser } from "@/lib/auth";
import { latestReleaseNote, markReleaseSeen, seenReleaseId, type ReleaseNote } from "@/lib/release-notes";

/** 首次进入:约 1 秒后再弹,让页面先把首屏落定 */
const FIRST_DELAY_MS = 1000;
/** 换页之后:稍等片刻再弹,别跟页面自己的首屏请求抢 */
const NAV_DELAY_MS = 800;
/** 窗口重新可见 / 获得焦点可能连着抖好几次:这么长时间内不重复判断(localStorage 不必读那么勤) */
const RETRY_THROTTLE_MS = 1500;

export function ReleaseNotesPopover() {
  const pathname = usePathname();
  // 初始一律是没有弹窗:localStorage 只在挂载后的 effect 里读,服务端与客户端首帧一致,不会水合不一致
  const [note, setNote] = useState<ReleaseNote | null>(null);
  const openRef = useRef(false);
  const triedAt = useRef(0);
  const firstNav = useRef(true);

  /** 这一轮到底能不能弹:全过一遍,有任何一条不满足就这次不弹 */
  const tryShow = useCallback(() => {
    if (openRef.current) return;
    if (typeof document === "undefined") return;
    if (document.querySelector('[role="dialog"]')) return;
    if (document.fullscreenElement) return;
    if (!getToken() || !getUser()) return;
    // 数据大屏挂在墙上,不弹
    if (window.location.pathname === "/monitor") return;
    const latest = latestReleaseNote();
    if (!latest || seenReleaseId() === latest.id) return;
    openRef.current = true;
    setNote(latest);
  }, []);

  // 首次挂载:约 1 秒后试一次;此后窗口重新可见 / 重新获得焦点时再试(带节流)
  useEffect(() => {
    const first = window.setTimeout(tryShow, FIRST_DELAY_MS);
    const throttled = () => {
      if (Date.now() - triedAt.current < RETRY_THROTTLE_MS) return;
      triedAt.current = Date.now();
      tryShow();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") throttled();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", throttled);
    return () => {
      window.clearTimeout(first);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", throttled);
    };
  }, [tryShow]);

  // 换页后再试一次(首挂载那次不算,上面已经有 1 秒的)。这里不节流:
  // 换页是明确的低频动作,而且刚登录跳转过来时必须补上判断,不能被节流吞掉
  useEffect(() => {
    if (firstNav.current) {
      firstNav.current = false;
      return;
    }
    const t = window.setTimeout(tryShow, NAV_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [pathname, tryShow]);

  /** Esc、点遮罩、点按钮都走这里:这条更新在这个浏览器里就算看过了 */
  const onClose = useCallback(() => {
    openRef.current = false;
    if (note) markReleaseSeen(note.id);
    setNote(null);
  }, [note]);

  if (!note) return null;
  return <ReleaseNotesDialog notes={[note]} onClose={onClose} />;
}

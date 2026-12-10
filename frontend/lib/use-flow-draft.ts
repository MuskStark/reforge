"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionUser } from "@/lib/auth";
import { FLOW_DRAFT_DEBOUNCE_MS, clearFlowDraft, clearRemoteFlowDraft, fetchRemoteFlowDraft, flowDraftIsEmpty, loadFlowDraft, putRemoteFlowDraft, sanitizeFlowDraft, saveFlowDraft } from "@/lib/flow-draft";
import { emptyProcess } from "@/lib/types";

type FormValue = ReturnType<typeof emptyProcess>;

export type FlowDraftModel = {
  /** 最近一次自动保存的时间(本机与服务器都存好了);没存过为 null,状态条不出现 */
  savedAt: number | null;
  /** 这次打开页面时恢复了草稿:恢复的那份是什么时候存的;没恢复为 null */
  restoredAt: number | null;
  /** 本机存好了,但服务器没存上(断网等):提示「换设备看不到」 */
  cloudFailed: boolean;
};

/**
 * 收集表(录入流程)的自动保存:本机浏览器与服务器各存一份,换设备、换浏览器也能接着填。
 *
 * - 打开页面:两边的草稿都取出来,谁新用谁;服务器较新就顺手写回本机,本机较新就顺手推到服务器。
 * - 填写中:停笔不到一秒先写本机,再推到服务器(排队,同一时刻只有一个请求在飞,永远发最新的一份)。
 * - 页面被隐藏(手机切后台、锁屏):本机立刻写;服务器用 keepalive 尽力推一次。
 * - 表单变回空白、点「清空重填」、提交成功:两边一起删(提交那条由后端自己删服务端的)。
 *
 * 同一个账号在两台设备上同时填,后保存的覆盖先保存的。
 */
export function useFlowDraft(me: SessionUser | null, draft: FormValue, setDraft: (v: FormValue) => void): FlowDraftModel & {
  /** 用户改过表单(恢复草稿的路上已经开始填了,就不能再用草稿覆盖) */
  markTouched: () => void;
  /** 「清空重填」 */
  discard: () => void;
  /** 提交成功 */
  submitted: () => void;
} {
  const uid = me ? me.id || `u:${me.username}` : null;
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [restoredAt, setRestoredAt] = useState<number | null>(null);
  const [cloudFailed, setCloudFailed] = useState(false);

  /** 还在等账号或还在取服务器草稿:这期间不存也不删,免得拿着「还没恢复的空表单」把草稿清掉 */
  const ready = useRef(false);
  const touched = useRef(false);
  /** 已经存好的那份表单(两边一致);表单还是它就不用再存 */
  const synced = useRef<FormValue | null>(null);
  /** 等着推到服务器的最新一份;inFlight 保证同一时刻只有一个请求 */
  const pendingCloud = useRef<FormValue | null>(null);
  const inFlight = useRef(false);

  const drainCloud = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      while (pendingCloud.current) {
        const v = pendingCloud.current;
        pendingCloud.current = null;
        try {
          await putRemoteFlowDraft(v);
          setCloudFailed(false);
        } catch {
          // 没推上去(断网、服务不可用):本机那份还在;联网后或下次改动再推
          setCloudFailed(true);
          break;
        }
      }
    } finally {
      inFlight.current = false;
    }
  }, []);
  const pushCloud = useCallback(
    (v: FormValue, keepalive = false) => {
      pendingCloud.current = v;
      if (inFlight.current) return;
      if (keepalive) {
        // 页面正在卸载,等不了排队:直接发一次带 keepalive 的请求
        void putRemoteFlowDraft(v, true)
          .then(() => {
            setCloudFailed(false);
          })
          .catch(() => setCloudFailed(true));
        pendingCloud.current = null;
        return;
      }
      void drainCloud();
    },
    [drainCloud],
  );

  /** 两边一起删(表单变回空白、清空重填) */
  const clearBoth = useCallback(() => {
    synced.current = null;
    pendingCloud.current = null;
    setSavedAt(null);
    setRestoredAt(null);
    setCloudFailed(false);
    if (uid) clearFlowDraft(uid);
    void clearRemoteFlowDraft().catch(() => {});
  }, [uid]);

  // 打开页面:取两边的草稿,谁新用谁。只做一次
  useEffect(() => {
    if (!uid || ready.current) return;
    let alive = true;
    (async () => {
      const local = loadFlowDraft(uid);
      let chosen: { savedAt: number; value: FormValue; from: "local" | "remote" } | null = local ? { ...local, from: "local" } : null;
      let remoteNewer = false;
      try {
        const remote = await fetchRemoteFlowDraft();
        if (remote && (!local || Date.parse(remote.updatedAt) > local.savedAt)) {
          const value = sanitizeFlowDraft(remote.value);
          if (value) {
            remoteNewer = true;
            chosen = { savedAt: Date.parse(remote.updatedAt), value, from: "remote" };
          }
        }
      } catch {
        /* 取不到服务器草稿(断网、登录过期):先用本机的;登录过期由 authFetch 自己处理 */
      }
      if (!alive) return;
      ready.current = true;
      if (chosen) {
        synced.current = chosen.value;
        if (!touched.current) {
          if (remoteNewer) saveFlowDraft(uid, chosen.value); // 服务器较新:写回本机
          setDraft(chosen.value);
          setSavedAt(chosen.savedAt);
          setRestoredAt(chosen.savedAt);
        } else {
          // 取服务器草稿的路上用户已经开始填了:以正在填的为准,不拿草稿覆盖;它会被当作新改动存起来
          synced.current = null;
        }
        if (chosen.from === "local" || touched.current) pushCloud(chosen.value); // 本机较新:推到服务器
      } else {
        synced.current = null;
      }
    })();
    return () => {
      alive = false;
    };
  }, [uid, setDraft, pushCloud]);

  // 填写中:停笔后先写本机,再推到服务器;表单变回空白就两边一起删
  useEffect(() => {
    if (!uid || !ready.current) return;
    if (draft === synced.current) return;
    if (flowDraftIsEmpty(draft)) {
      if (synced.current) clearBoth();
      synced.current = null;
      return;
    }
    const v = draft;
    const t = window.setTimeout(() => {
      synced.current = v;
      setSavedAt(saveFlowDraft(uid, v));
      setRestoredAt(null);
      pushCloud(v);
    }, FLOW_DRAFT_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [draft, uid, clearBoth, pushCloud]);

  // 手机端:切到别的应用或锁屏时系统会冻结甚至回收页面,等不到停笔后的延迟。页面一被隐藏就立刻存
  const latest = useRef({ draft, uid });
  latest.current = { draft, uid };
  useEffect(() => {
    const flush = () => {
      const { draft: d, uid: id } = latest.current;
      if (!id || !ready.current || d === synced.current || flowDraftIsEmpty(d)) return;
      synced.current = d;
      setSavedAt(saveFlowDraft(id, d));
      pushCloud(d, true);
    };
    // 断网时没推上去的,联网后再推一次
    const retry = () => {
      if (pendingCloud.current) void drainCloud();
      else if (cloudFailed && synced.current && !flowDraftIsEmpty(synced.current)) pushCloud(synced.current);
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", flush);
    window.addEventListener("online", retry);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", flush);
      window.removeEventListener("online", retry);
    };
  }, [cloudFailed, drainCloud, pushCloud]);

  return {
    savedAt,
    restoredAt,
    cloudFailed,
    markTouched: () => {
      touched.current = true;
    },
    discard: () => {
      clearBoth();
      setDraft({ ...emptyProcess(), applicant: me?.displayName || me?.username || "" });
    },
    submitted: () => {
      // 服务端那份由后端在提交成功时删;这里清本机的。表单随后会被重置成空白
      synced.current = null;
      pendingCloud.current = null;
      if (uid) clearFlowDraft(uid);
      setSavedAt(null);
      setRestoredAt(null);
      setCloudFailed(false);
    },
  };
}

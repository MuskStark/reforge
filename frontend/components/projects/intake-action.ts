"use client";

/**
 * 需求承接各面板共用的小件:统一的失败提示、通用的「执行—提示—刷新」、承接方案的写接口。
 * 只放与界面无关的薄封装;业务规则在 lib/intake.ts,服务端校验在 backend/intake_*.go。
 */

import { useState } from "react";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth";
import type { IntakeBranchValue, MotionStatus, MotionView } from "@/lib/types";

/** 把接口的失败变成一条提示;会话失效由外壳处理,不在这里重复弹 */
export const fail = (e: unknown, label: string) => toast.error(label, { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });

/** 通用的「执行—提示—刷新」:执行期间 busy;成功后提示并重新读取,返回 true */
export function useAction(onSaved: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const run = async (label: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) toast.success(ok);
      await onSaved();
      return true;
    } catch (e) {
      fail(e, label);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

/** 承接方案的写接口:只传要改的部分(流程是否完整 / 总述 / 推进线 / 节点) */
export const putSolution = (projectId: string, body: Record<string, unknown>) =>
  authFetch(`/api/projects/${projectId}/intake/solution`, { method: "PUT", body: JSON.stringify(body) });

/* ---- 新流程(2026-12-25 起):PM 核实后的分线与流程优化动议 ---- */

/** 定线 / 改线:custom 至少带 1 个已标节点且都有原因;motion 不能带任何已标节点 */
export const putBranch = (projectId: string, branch: IntakeBranchValue, nodes: { key: string; reason: string }[]) =>
  authFetch<{ ok: boolean; branch: IntakeBranchValue }>(`/api/projects/${projectId}/branch`, {
    method: "PUT",
    body: JSON.stringify({ branch, nodes }),
  });

/** 流程优化动议的完整视图(非优化线项目 404,调用方兜底) */
export const fetchMotion = (projectId: string) => authFetch<MotionView>(`/api/projects/${projectId}/motion`, { cache: "no-store" });

/** 登记动议(还没有动议时) */
export const putMotion = (projectId: string, body: { name: string; submitter: string; submittedAt: string }) =>
  authFetch(`/api/projects/${projectId}/motion`, { method: "PUT", body: JSON.stringify(body) });

/** 上报动议进度:submitted 已提交 | in_progress 优化中 | done 已完成,每条带一句说明 */
export const postMotionProgress = (projectId: string, body: { status: MotionStatus; note: string }) =>
  authFetch(`/api/projects/${projectId}/motion/progress`, { method: "POST", body: JSON.stringify(body) });

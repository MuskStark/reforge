"use client";

import { useEffect, useState } from "react";
import { AlertCircle, Check, RotateCcw } from "lucide-react";
import { draftTimeLabel } from "@/lib/flow-draft";

/**
 * 收集表顶部的草稿状态条(液态玻璃小牌):填写中显示「已自动保存 · 时间」;
 * 服务器没存上时(断网等)再给一枚琥珀色的「已存在本机,暂未同步到服务器」。
 * 打开页面时恢复了上次的草稿,就多一句「已恢复 … 自动保存的内容」和一个「清空重填」。
 * 清空是破坏性操作:点一次变成「确认清空」,几秒内再点才真的清。
 */
export function FlowDraftBar({ savedAt, restoredAt, cloudFailed, onDiscard }: { savedAt: number | null; restoredAt: number | null; cloudFailed: boolean; onDiscard: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  const [asking, setAsking] = useState(false);
  // 「刚刚 / N 分钟前」要跟着时间走,每分钟对一次表
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  useEffect(() => {
    if (!asking) return;
    const t = window.setTimeout(() => setAsking(false), 4000);
    return () => window.clearTimeout(t);
  }, [asking]);

  if (savedAt == null) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <span className="lg-chip inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] text-[color:var(--ink-2)]">
        <Check className="h-3.5 w-3.5 text-[color:var(--green-deep)]" aria-hidden="true" />
        已自动保存
        <span className="font-data text-[color:var(--ink-3)]">{draftTimeLabel(savedAt, now)}</span>
      </span>
      {cloudFailed && (
        <span className="lg-chip inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] text-[color:var(--amber-deep)]">
          <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
          已存在本机，暂未同步到服务器，换设备看不到
        </span>
      )}
      {restoredAt != null && (
        <>
          <span className="text-[13px] text-[color:var(--ink-2)]">
            已恢复草稿（{draftTimeLabel(restoredAt, now)}自动保存），可以接着填
          </span>
          <button
            type="button"
            onClick={() => {
              if (asking) {
                setAsking(false);
                onDiscard();
              } else {
                setAsking(true);
              }
            }}
            className="inline-flex h-11 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition hover:bg-[rgba(120,120,128,0.1)] active:scale-[0.97] sm:h-8"
            style={{ color: asking ? "var(--red-deep)" : "var(--tint)" }}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            {asking ? "再点一次确认清空" : "清空重填"}
          </button>
        </>
      )}
    </div>
  );
}

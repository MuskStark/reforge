"use client";

/**
 * 大屏底部的「最新动态」跑马灯:全部节点性事件(允许名单在 backend/overview.go 的 tickerKinds,
 * 细粒度动态不上墙)首尾相接循环滚动。两份相同内容首尾相接,平移一份正好无缝循环;
 * 悬停暂停(.ticker-track 自带)。没有动态时给一句人话。
 */

import Link from "next/link";
import type { OverviewEvent } from "@/lib/types";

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
  project_created: "var(--m-green)",
  review_submitted: "var(--m-amber-dim)",
  review_approved: "var(--m-green)",
  review_rejected: "var(--m-red)",
  review_withdrawn: "var(--m-amber-dim)",
  stage_rewound: "var(--m-red)",
  stage_skipped: "var(--m-amber-dim)",
  intake_triaged: "var(--m-indigo)",
  intake_final_passed: "var(--m-green)",
  intake_final_returned: "var(--m-red)",
  ledger_running: "var(--m-green)",
  ledger_confirm_pending: "var(--m-cyan)",
  node_ledger_created: "var(--m-indigo)",
  node_state_changed: "var(--m-green)",
  node_due_changed: "var(--m-amber-dim)",
  node_owner_changed: "var(--m-amber-dim)",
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
    <Link
      href={`/projects/${e.projectId}`}
      prefetch={false}
      className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] transition hover:text-[color:var(--m-cyan)]"
      title={ago(e.createdAt, now)}
    >
      <span className="size-[5px] shrink-0 rounded-full" style={{ background: EVENT_DOT[e.kind] ?? "var(--m-ink-3)" }} aria-hidden="true" />
      <span className="font-data shrink-0 text-[color:var(--m-ink-3)]">{e.actor || "系统"}</span>
      <span className="shrink-0 text-[color:var(--m-ink-2)]">{eventLabel(e)}</span>
      <span className="max-w-[16em] truncate font-medium text-[color:var(--m-ink)]">{e.projectName}</span>
    </Link>
  );
}

export function EventTicker({ events, now }: { events: OverviewEvent[]; now: Date }) {
  return (
    <div className="m-panel flex shrink-0 items-center gap-x-4 rounded-full px-4 py-[7px]">
      <span className="shrink-0 text-[11.5px] font-bold" style={{ color: "var(--m-cyan)" }}>最新动态</span>
      {events.length ? (
        <div
          className="min-w-0 flex-1 overflow-hidden py-0.5"
          style={{
            maskImage: "linear-gradient(90deg, transparent, #000 3%, #000 97%, transparent)",
            WebkitMaskImage: "linear-gradient(90deg, transparent, #000 3%, #000 97%, transparent)",
          }}
        >
          <div className="ticker-track flex w-max">
            {[0, 1].map((copy) => (
              <div key={copy} className="flex items-center gap-x-8 pr-8" aria-hidden={copy === 1}>
                {events.map((e) => (
                  <EventItem key={e.id} e={e} now={now} />
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <span className="text-[12px] text-[color:var(--m-ink-3)]">还没有动态</span>
      )}
    </div>
  );
}

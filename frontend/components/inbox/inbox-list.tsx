"use client";

/** 通知中心:评审、指派、@提及、逾期、阶段变动，以及需求承接的终审与 CTO 协助、节点台账的推进动态。 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  AtSign,
  BellOff,
  CalendarClock,
  CheckCheck,
  ClipboardCheck,
  FileSignature,
  FolderGit2,
  GitBranch,
  HeartPulse,
  LifeBuoy,
  MessageSquare,
  Stamp,
  Undo2,
  UserPlus,
  Waypoints,
} from "lucide-react";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth";
import type { NotificationItem } from "@/lib/types";
import { fmtDateTime } from "@/lib/labels";
import { AppShell, PageHead, StateLine, pokeNotifications } from "@/components/shell/app-shell";
import { cn } from "@/lib/utils";

type Row = NotificationItem & { target: string; Icon: typeof BellOff; tone: string };

/** 通知类型 → 图标、颜色、点开后的落点 */
export function describe(n: NotificationItem): { Icon: typeof BellOff; tone: string; target: string } {
  const base = `/projects/${n.projectId}`;
  const inProject = (tab?: string) => (n.projectId ? (tab ? `${base}?tab=${tab}` : base) : "");
  if (n.itemId) return { Icon: ClipboardCheck, tone: "bg-[color:var(--tint-soft)] text-[color:var(--tint-deep)]", target: inProject("plan") + `&item=${n.itemId}` };
  // 评审类通知落到「当前关卡」:承接阶段的技术可行性评估在「承接」标签里,其余关卡在「评审」标签里,由项目页按阶段决定
  if (n.kind.startsWith("review")) return { Icon: FileSignature, tone: "bg-[color:var(--indigo-soft)] text-[color:var(--indigo-deep)]", target: inProject("gate") };
  // 需求承接:终审与 CTO 协助都在「承接」标签里
  if (n.kind.startsWith("intake_")) {
    const tone =
      n.kind === "intake_final_passed" ? "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]" : n.kind === "intake_final_returned" ? "bg-[color:var(--red-soft)] text-[color:var(--red-deep)]" : "bg-[color:var(--indigo-soft)] text-[color:var(--indigo-deep)]";
    return { Icon: Stamp, tone, target: inProject("intake") };
  }
  if (n.kind.startsWith("cto_support")) {
    return { Icon: LifeBuoy, tone: n.kind === "cto_support_joined" ? "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]" : "bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]", target: inProject("intake") };
  }
  // 新流程(2026-12-25 起):定线 / 改线与流程优化动议,都落到「承接」标签(动议卡在那里)
  if (n.kind === "branch_decided" || n.kind.startsWith("motion_")) {
    switch (n.kind) {
      case "branch_decided":
        // 走优化线时标题就是「请到流程优化系统提交动议」的提醒,用琥珀;定线 / 改线本身也算个分岔
        return { Icon: GitBranch, tone: "bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]", target: inProject("intake") };
      case "motion_stale":
        // 7 天没新进度:琥珀提醒,不当错误
        return { Icon: AlertTriangle, tone: "bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]", target: inProject("intake") };
      case "motion_progress":
        return { Icon: CalendarClock, tone: "bg-[color:var(--indigo-soft)] text-[color:var(--indigo-deep)]", target: inProject("intake") };
      default:
        // motion_registered:登记 / 更新动议
        return { Icon: ClipboardCheck, tone: "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]", target: inProject("intake") };
    }
  }
  // 节点台账(2026-12-16):进入推进、待最终确认、节点逾期与节点的状态 / 结束日 / 负责人变化,都落到「台账」标签
  if (n.kind.startsWith("ledger_") || n.kind.startsWith("node_")) {
    switch (n.kind) {
      case "ledger_confirm_pending":
        return { Icon: Stamp, tone: "bg-[color:var(--indigo-soft)] text-[color:var(--indigo-deep)]", target: inProject("ledger") };
      case "ledger_running":
        return { Icon: Waypoints, tone: "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]", target: inProject("ledger") };
      case "node_overdue":
        return { Icon: AlertTriangle, tone: "bg-[color:var(--red-soft)] text-[color:var(--red-deep)]", target: inProject("ledger") };
      case "node_due_soon":
        return { Icon: CalendarClock, tone: "bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]", target: inProject("ledger") };
      case "node_due_changed":
        return { Icon: CalendarClock, tone: "bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]", target: inProject("ledger") };
      case "node_owner_changed":
        return { Icon: UserPlus, tone: "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]", target: inProject("ledger") };
      default:
        // node_ledger_created / node_state_changed 等
        return { Icon: Waypoints, tone: "bg-[color:var(--indigo-soft)] text-[color:var(--indigo-deep)]", target: inProject("ledger") };
    }
  }
  switch (n.kind) {
    case "overdue":
      return { Icon: AlertTriangle, tone: "bg-[color:var(--red-soft)] text-[color:var(--red-deep)]", target: inProject(n.reviewId ? "review" : "plan") };
    case "mentioned":
      return { Icon: AtSign, tone: "bg-[color:var(--tint-soft)] text-[color:var(--tint-deep)]", target: inProject("activity") };
    case "commented":
      return { Icon: MessageSquare, tone: "bg-[rgba(120,120,128,0.12)] text-[color:var(--ink-2)]", target: inProject("activity") };
    case "member_added":
      return { Icon: UserPlus, tone: "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]", target: inProject() };
    // 整体交给 BH 管理 / 收回:标题由后端直接给,这里只管图标与落点
    case "project_transferred":
      return { Icon: UserPlus, tone: "bg-[color:var(--green-soft)] text-[color:var(--green-deep)]", target: inProject() };
    case "project_taken_back":
      return { Icon: Undo2, tone: "bg-[rgba(120,120,128,0.12)] text-[color:var(--ink-2)]", target: inProject() };
    case "health":
      return { Icon: HeartPulse, tone: "bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]", target: inProject("overview") };
    case "stage_rewound":
    case "stage_skipped":
      return { Icon: GitBranch, tone: "bg-[color:var(--amber-soft)] text-[color:var(--amber-deep)]", target: inProject("review") };
    case "project_created":
    case "project_status":
    case "update_due":
    default:
      return { Icon: FolderGit2, tone: "bg-[rgba(120,120,128,0.12)] text-[color:var(--ink-2)]", target: inProject() };
  }
}

export function InboxList() {
  return <AppShell active="inbox">{() => <InboxBody />}</AppShell>;
}

function InboxBody() {
  const router = useRouter();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [only, setOnly] = useState<"all" | "unread">("all");

  const load = useCallback(async () => {
    try {
      const d = await authFetch<{ list: NotificationItem[]; unread: number }>("/api/notifications", { cache: "no-store" });
      setRows((d.list ?? []).map((x) => ({ ...x, ...describe(x) })));
      setUnread(d.unread);
    } catch {
      /* 会话失效由外壳处理 */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mark = async (body: { id?: string; all?: boolean }) => {
    try {
      await authFetch("/api/notifications/read", { method: "POST", body: JSON.stringify(body) });
      pokeNotifications();
      await load();
    } catch (e) {
      toast.error("操作失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    }
  };

  const shown = useMemo(() => (rows ?? []).filter((r) => only === "all" || !r.readAt), [rows, only]);

  if (!rows) return <StateLine>加载中…</StateLine>;

  return (
    <>
      <PageHead title="通知" subtitle="评审、指派、提及、逾期、阶段变动与节点台账的推进动态都会汇到这里。">
        {unread > 0 && (
          <button type="button" onClick={() => void mark({ all: true })} className="btn btn-glass !h-9 !px-3.5 text-[13px]">
            <CheckCheck className="h-3.5 w-3.5" /> 全部已读
          </button>
        )}
      </PageHead>

      <div className="mb-3 flex items-center gap-2">
        <div className="seg seg-mini">
          {(
            [
              ["all", "全部"],
              ["unread", "未读"],
            ] as const
          ).map(([v, label]) => (
            <button key={v} type="button" onClick={() => setOnly(v)} className={only === v ? "on" : undefined}>
              {label}
              {v === "unread" && unread > 0 ? <span className="font-data ml-1 text-[11px]">{unread}</span> : null}
            </button>
          ))}
        </div>
      </div>

      {shown.length === 0 ? (
        <section className="glass-card p-10 text-center">
          <BellOff className="mx-auto h-9 w-9 text-[color:var(--ink-3)]" />
          <h2 className="mt-3 text-[17px] font-semibold">{rows.length === 0 ? "还没有通知" : "没有未读通知"}</h2>
          <p className="mt-2 text-[13px] text-[color:var(--ink-2)]">有人指派任务、提交评审给你或 @你 时，会出现在这里。</p>
        </section>
      ) : (
        <ul className="grid gap-2">
          {shown.map((r) => {
            const isUnread = !r.readAt;
            return (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => {
                    if (isUnread) void mark({ id: r.id });
                    if (r.target) router.push(r.target);
                  }}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-2xl px-3.5 py-3 text-left transition hover:-translate-y-0.5",
                    isUnread ? "glass-card shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_1px_rgba(0,113,227,0.3),0_28px_64px_-28px_rgba(23,42,80,0.28)]" : "bg-white/35 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.6)]",
                  )}
                >
                  <span className={cn("grid h-9 w-9 shrink-0 place-items-center rounded-full", r.tone)}>
                    <r.Icon className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={cn("block text-[14px] leading-snug text-neutral-900", isUnread ? "font-semibold" : "font-medium")}>{r.title}</span>
                    <span className="font-data mt-0.5 block text-[11px] tabular-nums text-[color:var(--ink-3)]">{fmtDateTime(r.createdAt)}</span>
                  </span>
                  {isUnread && <span className="mt-2 size-2 shrink-0 rounded-full bg-[color:var(--tint)]" aria-label="未读" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

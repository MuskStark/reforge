"use client";

/**
 * 动态:不可变事件流(谁在什么时候做了什么)+ 项目级评论与简报。
 * 工作项上的评论在「计划」里打开该工作项查看。
 */

import { useEffect, useMemo, useState } from "react";
import { AtSign, Megaphone, MessageSquare } from "lucide-react";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth";
import type { FinalDecision, ProjectComment, ProjectEvent } from "@/lib/types";
import { FINAL_LABEL, HEALTH_LABEL, ITEM_STATUS_LABEL, ITEM_TYPE_LABEL, LEDGER_STATE_LABEL, PROJECT_ROLE_LABEL, STATUS_LABEL, fmtDateTime } from "@/lib/labels";
import { Avatar } from "@/components/projects/stage-rail";
import type { DetailCtx } from "@/components/projects/project-detail";
import { cn } from "@/lib/utils";

/** 台账事件 detail 里只带状态代码(没有 fromLabel / toLabel)时的兜底翻译 */
const LEDGER_STATE_FALLBACK = LEDGER_STATE_LABEL;

type Row =
  | { kind: "event"; id: string; at: string; e: ProjectEvent }
  | { kind: "comment"; id: string; at: string; c: ProjectComment }
  | { kind: "update"; id: string; at: string; c: ProjectComment };

const s = (v: unknown): string => (v == null ? "" : String(v));
const statusName = (code: string): string => (ITEM_STATUS_LABEL as Record<string, string>)[code] ?? code;
/** 历史事件里的"状态→done"之类内部写法翻成中文 */
const humanizeChange = (c: string): string => (c.includes("→") ? c.split("→").map(statusName).join(" → ") : c);
const n = (v: unknown): number => (typeof v === "number" ? v : Number(v) || 0);

/** 简报的「备注」:新简报取 note;存量四栏简报没有 note,把旧的下期计划 / 风险与阻塞 / 需要的支持带标签拼在一起 */
export function updateNoteText(st: ProjectComment["structured"]): string {
  if (!st) return "";
  if (st.note?.trim()) return st.note;
  return [
    st.next?.trim() && `下期计划：${st.next.trim()}`,
    st.risks?.trim() && `风险与阻塞：${st.risks.trim()}`,
    st.help?.trim() && `需要的支持：${st.help.trim()}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** 把一条事件翻译成一句话 */
export function eventLine(e: ProjectEvent): { title: string; body?: string; tone?: "ok" | "warn" | "info" | "amber" } {
  const d = e.detail ?? {};
  // 需求承接阶段的评审是技术可行性评估:按这个说法,不提关卡名
  const intake = d.intake === true;
  const review = intake ? "技术可行性评估" : s(d.gate);
  switch (e.kind) {
    case "project_created":
      return { title: d.migrated === true ? "由存量跟进数据迁入，建立流程项目" : "提交流程，等待 PMO 指派 PM 后立项", tone: "info" };
    case "project_updated":
      return { title: `更新了${(Array.isArray(d.fields) ? d.fields.map(String).join("、") : "")}`, body: s(d.note) };
    case "project_status":
      return { title: `项目状态：${STATUS_LABEL[s(d.from) as keyof typeof STATUS_LABEL] ?? s(d.from)} → ${STATUS_LABEL[s(d.to) as keyof typeof STATUS_LABEL] ?? s(d.to)}`, body: s(d.note), tone: d.to === "done" ? "ok" : d.to === "cancelled" ? "warn" : undefined };
    case "member_added":
      return d.started === true
        ? { title: `正式立项：PMO 指派 ${s(d.user)} 担任${s(d.role)}${d.lead === true ? "（主负责）" : ""}`, tone: "ok" }
        : { title: `${s(d.user)} 加入项目，担任${s(d.role)}${d.lead === true ? "（主负责）" : ""}`, tone: "ok" };
    case "member_removed":
      return { title: `${s(d.user)} 不再担任${s(d.role)}${d.last === true ? "；项目回到待指派" : ""}${d.manager === true ? "（同时不再由 TA 管理）" : ""}`, tone: "warn" };
    // 整体交给 BH 管理 / 收回:d.user 是被交给(或被收回)的人,交给时 d.by 是动手的 PM
    case "project_transferred":
      return { title: `${s(d.by) || e.actorName} 把项目交给 ${s(d.user)} 管理`, tone: "info" };
    case "project_taken_back":
      return { title: `${e.actorName} 收回了 ${s(d.user)} 的管理`, tone: "info" };
    case "review_submitted":
      return {
        title: `${intake ? "提交" : "提交 "}${review}（第 ${n(d.round)} 轮）`,
        body: [s(d.summary), Array.isArray(d.reviewers) && d.reviewers.length ? `评审人：${d.reviewers.map(String).join("、")}` : ""].filter(Boolean).join("\n"),
        tone: "info",
      };
    case "review_voted":
      return { title: `${d.decision === "approve" ? "表决通过" : "表决驳回"}${intake ? "" : " "}${review}`, body: s(d.comment), tone: d.decision === "approve" ? "ok" : "warn" };
    case "review_approved":
      return {
        title: d.awaitingFinal === true || intake ? "技术可行性评估通过" : `${s(d.gate)} 通过`,
        body: d.awaitingFinal === true || intake ? "等待 PMO 终审；终审通过后才进入下一阶段" : s(d.stageName) ? `「${s(d.stageName)}」完成` : undefined,
        tone: "ok",
      };
    case "review_rejected":
      return { title: intake ? "技术可行性评估被退回，PM 修改后重新提交" : `${s(d.gate)} 被驳回，退回修改`, tone: "warn" };
    case "review_withdrawn":
      // 改图或存量迁移撤回评估时带 note,说明为什么撤、接下来谁做
      return { title: intake ? `撤回技术可行性评估（第 ${n(d.round)} 轮）` : `撤回 ${s(d.gate)} 第 ${n(d.round)} 轮评审`, body: s(d.note) || undefined };
    case "review_admin_decided":
      return { title: `管理员裁决：${d.decision === "approve" ? "通过" : "驳回"}`, body: s(d.comment), tone: "amber" };
    // 需求承接
    case "intake_triaged": {
      const fields = Array.isArray(d.fields) ? d.fields.map(String).join("、") : "";
      return { title: d.done === true ? "完成初级分析" : "填写初级分析", body: fields ? `填写了 ${fields}` : undefined, tone: d.done === true ? "ok" : undefined };
    }
    // 节点台账(2026-12-16 流程重设计):推进以问题节点为单位,这些事件都来自台账
    case "node_ledger_created":
      return { title: `节点台账建立:「${s(d.nodeName)}」按${s(d.impl) === "branch" ? "分行解决" : "总行解决"}开始推进`, body: s(d.due) ? `结束日 ${s(d.due)}` : undefined, tone: "info" };
    case "node_state_changed":
      return {
        title: `「${s(d.nodeName)}」:${s(d.fromLabel) || LEDGER_STATE_FALLBACK[s(d.from)] || s(d.from)} → ${s(d.toLabel) || LEDGER_STATE_FALLBACK[s(d.to)] || s(d.to)}`,
        body: s(d.note),
        tone: d.to === "closed" || d.to === "online" ? "ok" : s(d.to) === "running" || s(d.to) === "developing" || s(d.to) === "testing" ? "amber" : undefined,
      };
    case "node_due_changed":
      return {
        title: `「${s(d.nodeName)}」的结束日 ${s(d.from) ? s(d.from).slice(5) : "(空)"} 改为 ${s(d.to) ? s(d.to).slice(5) : "(空)"}`,
        body: s(d.note),
        tone: d.extended === true ? "amber" : "info",
      };
    case "node_owner_changed":
      return { title: s(d.user) ? `「${s(d.nodeName)}」交给 ${s(d.user)} 推进` : `「${s(d.nodeName)}」收回,由 PM 兼管`, tone: "info" };
    case "ledger_running":
      return { title: "分析定责完成,进入推进中", body: "每个问题节点一行台账,改状态、盯结束日都在「节点台账」里", tone: "ok" };
    case "ledger_confirm_pending":
      // 动议线走同一个完成机制(detail.motion = true):等确认的是动议,不是节点台账
      return d.motion === true
        ? { title: "流程优化动议已完成，待 PMO 确认", body: s(d.note) || undefined, tone: "info" }
        : { title: "全部节点已处理完,待 PMO 确认", body: s(d.note), tone: "info" };
    // 升级到节点台账时,还停在第一阶段、没提交过评审的旧项目由系统一次性迁过来(初析、成员、已写的原因都在)
    case "project_migrated_to_ledger":
      return {
        title: `项目已迁到节点台账${d.fromCount ? `(原 ${s(d.fromCount)} 个阶段)` : ""}`,
        body: "没有阶段和关卡了:先做原因分析,再录实施方案,之后在「节点台账」里逐个节点推进",
        tone: "info",
      };
    // 老流程:PM 看过流程图没问题、确认并锁定;存量项目由系统按「已写过原因」补记。
    // 新流程(2026-12-28 起)定线之后 PM 仍可改图,所以带 viaBranch / migrated 的不说「锁定」
    case "chart_confirmed":
      return d.viaBranch === true || d.migrated === true
        ? { title: "流程图视为已核对", tone: "ok" }
        : d.backfill === true
        ? { title: "存量项目：已写过原因，视为已确认流程图", body: "流程图自此锁定，不能再改", tone: "ok" }
        : { title: "确认流程图没问题", body: "流程图自此锁定，可以开始写原因了", tone: "ok" };
    // 核实第①步(2026-12-28):PM 核对流程图没问题(detail 只有指纹等技术字段,不展示)
    case "chart_checked":
      return { title: "项目经理核对了流程图：和实际办业务的步骤一致", body: "接下来标出分行自定义的节点，再定线", tone: "ok" };
    // 新流程(2026-12-25 起):核实后的定线 / 改线(detail 带 branch / changed / note / nodes[{key,reason}])。
    // 启动补齐给存量项目也写一条 branch_decided:branch 为空串、带 backfill——那是切换标记,不是判断
    case "branch_decided": {
      const b = s(d.branch);
      if (b !== "custom" && b !== "motion") {
        return d.migrated === true
          ? { title: "存量评估中的项目已迁到新流程：原评估已撤回", body: s(d.note) || "请项目经理重新核实流程图并提交判断", tone: "info" }
          : { title: "存量项目切换到新流程：待项目经理核实流程图并提交判断", tone: "info" };
      }
      const toCustom = b === "custom";
      const dir = toCustom ? "转科技经办线（整条按分行实施）" : "转流程优化线（去另一个系统提动议）";
      const nodes = Array.isArray(d.nodes) ? (d.nodes as { reason?: unknown }[]) : [];
      const reasons = nodes.map((x) => s(x?.reason)).filter(Boolean);
      return {
        title: d.migrated === true ? `存量评估中的项目已迁到新流程：${dir}，评估接着评` : d.changed === true ? `改线：${dir}` : `核实流程定线：${dir}`,
        body: [s(d.note), nodes.length > 0 ? `已标 ${nodes.length} 个分行自定义节点` : "", ...reasons.slice(0, 3), reasons.length > 3 ? `……共 ${reasons.length} 条原因` : ""].filter(Boolean).join("\n") || undefined,
        tone: "info",
      };
    }
    // 流程优化动议:登记 / 更新(detail 带 name / submitter / submittedAt / updated)
    case "motion_registered":
      return {
        title: d.updated === true ? `更新了动议「${s(d.name)}」` : `登记了动议「${s(d.name)}」`,
        body: [s(d.submitter) && `提交人 ${s(d.submitter)}`, s(d.submittedAt) && `提交日期 ${s(d.submittedAt)}`].filter(Boolean).join(" · ") || undefined,
        tone: "ok",
      };
    // 动议进度上报(detail 带 status / statusLabel / note)
    case "motion_progress":
      return { title: `动议进度：${s(d.statusLabel) || s(d.status)}`, body: s(d.note) || undefined, tone: s(d.status) === "done" ? "ok" : "info" };
    // 动议 7 天没新进度(系统提醒;目前只有通知、不落项目事件,这里防御性配上)
    case "motion_stale":
      return { title: "动议好几天没有上报了", body: n(d.days) > 0 ? `已经 ${n(d.days)} 天没有新进度` : undefined, tone: "amber" };
    case "intake_solution_updated":
      return { title: "更新承接方案", body: Array.isArray(d.sections) ? d.sections.map(String).join("、") : undefined };
    case "intake_submitted":
      // 跳过 CTO 的提交:没有评审单,直接进入等终审
      return { title: "提交承接方案", body: "没有需要 CTO 逐节点分析的地方,直接等 PMO 终审", tone: "info" };
    case "intake_node_assigned":
      return { title: `把「${s(d.nodeName)}」的原因交给 ${s(d.user)} 分析`, tone: "info" };
    case "intake_node_analyzed":
      return { title: `给 ${n(d.count)} 个节点写了衔接 / 可行性结论（第 ${n(d.round)} 轮）`, tone: "info" };
    case "intake_node_confirmed":
      return { title: `确认了「${s(d.nodeName)}」的原因`, tone: "ok" };
    case "intake_node_taken_back":
      return { title: `把「${s(d.nodeName)}」的原因收回自己写`, body: s(d.user) ? `已告诉 ${s(d.user)}不用再写` : undefined, tone: "warn" };
    case "progress_reminded":
      return { title: `提醒 ${s(d.owner)}：${s(d.title)}还没完成`, tone: "amber" };
    case "intake_point_added":
      return { title: `新增技术点「${s(d.title)}」` };
    case "intake_point_updated":
      return { title: `修改技术点「${s(d.title)}」` };
    case "intake_point_deleted":
      return { title: `删除技术点「${s(d.title)}」`, tone: "warn" };
    case "intake_assessed":
      return { title: `给出 ${n(d.count)} 个技术点的结论（第 ${n(d.round)} 轮）`, tone: "info" };
    case "intake_final_passed":
      return { title: `PMO 终审：${FINAL_LABEL[s(d.decision) as FinalDecision] ?? s(d.decision)}`, body: s(d.note), tone: d.decision === "passed" ? "ok" : "amber" };
    case "intake_final_returned":
      return { title: "PMO 终审：退回整改", body: s(d.note), tone: "warn" };
    // 完成核准:申请 → PMO 通过/退回
    case "completion_requested":
      return { title: "申请标记项目完成，待 PMO 核准", body: s(d.note), tone: "info" };
    case "completion_approved":
      return { title: "PMO 核准：项目完成", body: s(d.note), tone: "ok" };
    case "completion_rejected":
      return { title: "PMO 退回完成申请，项目继续推进", body: s(d.note), tone: "warn" };
    case "intake_line_assigned":
      return { title: `把「${s(d.lineTitle)}」交给 ${s(d.user)} 负责`, tone: "info" };
    case "cto_support_requested":
      return { title: "申请 CTO 协助", body: s(d.note), tone: "info" };
    case "cto_support_withdrawn":
      return { title: "撤回 CTO 协助申请" };
    case "cto_support_joined":
      return { title: `${s(d.user)} 加入协助`, tone: "ok" };
    case "cto_support_released":
      return { title: s(d.user) ? `${s(d.user)} 结束协助` : "CTO 协助已结束", body: s(d.note) };
    case "stage_rewound":
      return { title: `退回到「${s(d.to)}」（原在「${s(d.from)}」）`, body: s(d.reason), tone: "warn" };
    case "stage_skipped":
      return { title: `跳过「${s(d.stage)}」`, body: s(d.reason), tone: "amber" };
    case "item_created":
      return { title: `新建${ITEM_TYPE_LABEL[s(d.type) as keyof typeof ITEM_TYPE_LABEL] ?? "工作项"}「${s(d.title)}」`, body: s(d.stage) ? `归属：${s(d.stage)}` : undefined };
    case "item_updated":
      return { title: `更新「${s(d.title)}」`, body: Array.isArray(d.changes) ? d.changes.map((c) => humanizeChange(String(c))).join("、") : undefined };
    case "item_status":
      return {
        title: `「${s(d.title)}」${statusName(s(d.from))} → ${statusName(s(d.to))}`,
        body: s(d.reason) ? `原因：${s(d.reason)}` : undefined,
        tone: d.to === "done" ? "ok" : d.to === "blocked" ? "warn" : undefined,
      };
    case "item_split":
      return { title: `把「${s(d.title)}」按成员拆成 ${n(d.count)} 条` };
    case "item_deleted":
      return { title: `删除工作项「${s(d.title)}」`, tone: "warn" };
    case "comment_added":
      return { title: "发表评论", body: s(d.excerpt) };
    case "project_update":
      return { title: "发布简报", body: s(d.excerpt), tone: d.health === "on_track" ? "ok" : "amber" };
    case "edited_form":
    case "edited_chart":
    case "legacy_edited_form":
    case "legacy_edited_chart":
      return { title: e.kind.includes("chart") ? "在流程图上修改了流程定义" : "编辑了流程表单", body: s(d.name) ? `「${s(d.name)}」· 共 ${n(d.steps)} 个步骤` : undefined };
    // 迁入的旧跟进时间线
    case "legacy_analyzed":
      return { title: String(d.pass) === "true" ? "需求分析通过" : "记录需求分析结论", tone: String(d.pass) === "true" ? "ok" : undefined };
    case "legacy_assigned":
      return { title: `指派 ${s(d.assignee)} 跟进`, tone: "info" };
    case "legacy_status":
      return { title: `状态变更：${STATUS_LABEL[s(d.from) as keyof typeof STATUS_LABEL] ?? s(d.from)} → ${STATUS_LABEL[s(d.to) as keyof typeof STATUS_LABEL] ?? s(d.to)}`, body: s(d.note) };
    case "legacy_stage":
      return { title: `推进阶段：${s(d.from)} → ${s(d.to)}`, tone: "ok" };
    default:
      return { title: e.kind.replace(/^legacy_/, ""), body: Object.keys(d).length ? JSON.stringify(d) : undefined };
  }
}

/** 事件色调对应的时间线圆点;承接标签页右栏的动态也用它 */
export const TONE_DOT = {
  ok: "bg-[color:var(--green)]",
  warn: "bg-[color:var(--red)]",
  info: "bg-[color:var(--indigo)]",
  amber: "bg-[color:var(--amber)]",
  plain: "bg-[rgba(120,120,128,0.4)]",
};

export function ActivityTab({ ctx }: { ctx: DetailCtx }) {
  const { project, users, comments } = ctx;
  const [events, setEvents] = useState<ProjectEvent[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    authFetch<ProjectEvent[]>(`/api/projects/${project.id}/events`, { cache: "no-store" })
      .then(setEvents)
      .catch(() => {});
  }, [project.id, project.version]);

  const rows = useMemo<Row[]>(() => {
    const cs: Row[] = comments
      .filter((c) => !c.itemId)
      .map((c) => ({ kind: c.kind === "update" ? "update" : "comment", id: `c${c.id}`, at: c.createdAt, c }));
    const es: Row[] = events.map((e) => ({ kind: "event", id: `e${e.id}`, at: e.createdAt, e }));
    return [...cs, ...es].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  }, [comments, events]);

  const post = async () => {
    if (!text.trim()) return;
    setBusy(true);
    try {
      await authFetch(`/api/projects/${project.id}/comments`, { method: "POST", body: JSON.stringify({ body: text.trim() }) });
      setText("");
      await ctx.refresh();
    } catch (e) {
      toast.error("发送失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };

  // @提及:选一个人,把「@显示名 」插到光标处
  const mention = (name: string) => {
    if (!name) return;
    setText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@${name} `);
    (document.getElementById("project-comment") as HTMLTextAreaElement | null)?.focus();
  };

  const latestUpdate = comments.find((c) => c.kind === "update");
  const updates = comments.filter((c) => c.kind === "update");

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
      <section className="glass-card p-5">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
          动态
          <span className="badge badge-plain ml-auto !h-[20px] font-data text-[11px]">{rows.length}</span>
        </h2>

        {project.can.comment && project.status !== "cancelled" && (
          <div className="mt-3 rounded-2xl bg-white/60 p-3 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(0,0,0,0.04)]">
            <textarea
              id="project-comment"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="写下进展说明、会议结论或补充信息…"
              aria-label="写评论"
              className="field !h-auto min-h-[76px] w-full !bg-transparent !text-[13px] !shadow-none focus:!shadow-none"
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <select value="" onChange={(e) => mention(e.target.value)} aria-label="提及某人" className="field !h-8 w-auto !px-2.5 !text-[12px]">
                <option value="">@提及</option>
                {users.map((u) => (
                  <option key={u.id} value={u.displayName}>
                    @{u.displayName}
                  </option>
                ))}
              </select>
              <span className="text-[11px] text-[color:var(--ink-3)]">被提及的人会收到通知</span>
              <button type="button" disabled={busy || !text.trim()} onClick={() => void post()} className="btn btn-primary ml-auto !h-9 !px-4 text-[13px] disabled:opacity-50">
                发送
              </button>
            </div>
          </div>
        )}

        {rows.length === 0 ? (
          <p className="mt-4 text-[13px] text-[color:var(--ink-3)]">暂无动态。指派、提交评审、表决、修改计划都会记录在这里。</p>
        ) : (
          <ol className="mt-4">
            {rows.map((r, i) => {
              const last = i === rows.length - 1;
              if (r.kind === "event") {
                const line = eventLine(r.e);
                return (
                  <li key={r.id} className="flex gap-3">
                    <div className="flex w-[30px] shrink-0 flex-col items-center pt-1">
                      <span className={cn("z-[1] size-[9px] rounded-full ring-4 ring-white/80", TONE_DOT[line.tone ?? "plain"])} />
                      {!last && <span className="min-h-[18px] w-0.5 flex-1 bg-gradient-to-b from-[rgba(120,120,128,0.22)] to-[rgba(120,120,128,0.08)]" />}
                    </div>
                    <div className="min-w-0 flex-1 pb-4">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <b className="text-[13.5px] font-semibold text-neutral-900">{line.title}</b>
                        <span className="text-[11px] tabular-nums text-[color:var(--ink-3)]">
                          {r.e.actorName || "系统"} · {fmtDateTime(r.at)}
                        </span>
                      </div>
                      {line.body && <p className="mt-0.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[color:var(--ink-2)]">{line.body}</p>}
                    </div>
                  </li>
                );
              }
              const c = r.c;
              const isUpdate = r.kind === "update";
              return (
                <li key={r.id} className="flex gap-3">
                  <div className="flex w-[30px] shrink-0 flex-col items-center pt-0.5">
                    <Avatar name={c.authorDisplayName} size={28} />
                    {!last && <span className="min-h-[18px] w-0.5 flex-1 bg-gradient-to-b from-[rgba(120,120,128,0.22)] to-[rgba(120,120,128,0.08)]" />}
                  </div>
                  <div className="min-w-0 flex-1 pb-4">
                    <div className={cn("rounded-2xl bg-white/60 px-3.5 py-2.5", isUpdate && "bg-[linear-gradient(180deg,rgba(240,240,255,0.5),rgba(255,255,255,0.5))] shadow-[inset_0_0_0_0.5px_rgba(88,86,214,0.22)]")}>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        {isUpdate ? <Megaphone className="h-3.5 w-3.5 text-[color:var(--indigo-deep)]" /> : <MessageSquare className="h-3.5 w-3.5 text-[color:var(--ink-3)]" />}
                        <b className="text-[13px] font-semibold text-neutral-900">{c.authorDisplayName}</b>
                        <span className="text-[11px] tabular-nums text-[color:var(--ink-3)]">
                          {isUpdate ? "发布简报" : "评论"} · {fmtDateTime(r.at)}
                        </span>
                        {isUpdate && (
                          <span className="badge badge-indigo !h-[18px] !px-2 text-[10px]">健康度见简报</span>
                        )}
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-neutral-900">{c.body}</p>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <aside className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <section className="glass-card p-5">
          <h2 className="inline-flex items-center gap-1.5 text-[15px] font-semibold text-neutral-900">
            <AtSign className="h-4 w-4 text-[color:var(--tint)]" /> 项目成员
          </h2>
          <ul className="mt-3 grid gap-1">
            {users
              .filter((u) => project.members.some((m) => m.userId === u.id) || u.jobRole === "cto")
              .sort((a, b) => Number(b.jobRole === "cto") - Number(a.jobRole === "cto"))
              .map((u) => {
                const role = u.jobRole === "cto" ? "CTO" : project.members.filter((m) => m.userId === u.id).map((m) => PROJECT_ROLE_LABEL[m.role]).join(" / ");
                return (
                  <li key={u.id}>
                    <button
                      type="button"
                      disabled={!project.can.comment}
                      onClick={() => mention(u.displayName)}
                      title={project.can.comment ? `在评论里提及 ${u.displayName}` : undefined}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition enabled:hover:bg-white/60 disabled:cursor-default"
                    >
                      <Avatar name={u.displayName} size={26} />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-neutral-900">{u.displayName}</span>
                      <span className="shrink-0 text-[11px] text-[color:var(--ink-3)]">{role}</span>
                    </button>
                  </li>
                );
              })}
          </ul>
        </section>

        {latestUpdate && (
          <section className="glass-card p-5">
            <h2 className="text-[15px] font-semibold text-neutral-900">简报</h2>
            <p className="mt-1 text-xs text-[color:var(--ink-2)]">
              共 {updates.length} 期 · 当前健康度 <b>{HEALTH_LABEL[project.health]}</b>
            </p>
            <dl className="mt-3 space-y-2.5 text-[13px]">
              {latestUpdate.structured?.progress && (
                <div>
                  <dt className="text-xs text-[color:var(--ink-2)]">本期进展</dt>
                  <dd className="mt-0.5 whitespace-pre-wrap leading-relaxed text-neutral-900">{latestUpdate.structured.progress}</dd>
                </div>
              )}
              {updateNoteText(latestUpdate.structured) && (
                <div>
                  <dt className="text-xs text-[color:var(--ink-2)]">备注</dt>
                  <dd className="mt-0.5 whitespace-pre-wrap leading-relaxed text-neutral-900">{updateNoteText(latestUpdate.structured)}</dd>
                </div>
              )}
            </dl>
            {project.can.manage && project.status === "active" && (
              <button type="button" onClick={() => ctx.setUpdateOpen(true)} className="btn btn-glass mt-3 !h-9 w-full !px-3 text-[13px]">
                写新一期简报
              </button>
            )}
          </section>
        )}

        <section className="glass-card p-5 text-xs leading-relaxed text-[color:var(--ink-2)]">
          <b className="text-[13px] text-neutral-900">这里记录什么</b>
          <p className="mt-1.5">所有关键动作都会自动留痕：成员变动、提交与表决、阶段回退或跳过、工作项变更、流程定义修改、简报。记录只追加、不可改，用作审计与交接依据。</p>
        </section>
      </aside>
    </div>
  );
}

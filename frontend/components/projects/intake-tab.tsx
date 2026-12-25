"use client";

/**
 * 项目工作区的「承接」标签:流程收集完成之后、改造实施之前的那一段——
 *   PMO 初级分析 → 指派 PM(一名或多名) → PM 按优先级推进 → CTO 技术可行性评估 → PMO 终审。
 * 顶部是生命周期轨与自动诊断;主体按当前环节换成对应角色的操作面板;右栏是承接团队、CTO 协助与承接动态。
 */

import { useCallback, useEffect, useState } from "react";
import { authFetch } from "@/lib/auth";
import type { IntakePhase, IntakeView, ProjectEvent } from "@/lib/types";
import { INTAKE_PHASE, STATUS_LABEL, fmtDateTime } from "@/lib/labels";
import { completenessText } from "@/lib/intake";
import { CountTiles, IntakeRail } from "@/components/projects/intake-bits";
import { IntakeAssign, IntakeTriage } from "@/components/projects/intake-triage";
import { IntakeSolution, ReasonsReadonly } from "@/components/projects/intake-solution";
import { IntakeAssessment } from "@/components/projects/intake-assessment";
import { IntakeFinal } from "@/components/projects/intake-final";
import { SupportDialog, SupportPanel } from "@/components/projects/intake-support";
import { SummaryItems } from "@/components/projects/intake-summary-items";
import { BranchCard, MotionCard } from "@/components/projects/intake-newflow";
import { LedgerLifeRail } from "@/components/projects/ledger-bits";
import { TONE_DOT, eventLine } from "@/components/projects/activity-tab";
import { MemberRow } from "@/components/projects/stage-rail";
import { canAssignMembers } from "@/components/projects/members-dialog";
import { StateLine } from "@/components/shell/app-shell";
import type { DetailCtx } from "@/components/projects/project-detail";
import { cn } from "@/lib/utils";

/** 承接动态只收与这一段有关的事件 */
const INTAKE_EVENTS = new Set([
  "project_created",
  "intake_triaged",
  "intake_solution_updated",
  "intake_submitted",
  "intake_node_assigned",
  "intake_node_analyzed",
  "intake_node_confirmed",
  "intake_node_taken_back",
  "progress_reminded",
  "intake_line_assigned",
  "intake_point_added",
  "intake_point_updated",
  "intake_point_deleted",
  "cto_support_requested",
  "cto_support_withdrawn",
  "cto_support_joined",
  "cto_support_released",
  "review_submitted",
  "intake_assessed",
  "review_voted",
  "review_approved",
  "review_rejected",
  "review_withdrawn",
  "intake_final_returned",
  "intake_final_passed",
  "member_added",
  "member_removed",
  "project_transferred",
  "project_taken_back",
  // 台账模式:分析提交并进入推进中(节点台账接管之后的事在「节点台账」与「动态」里)
  "ledger_running",
  // 新流程(2026-12-25 起):核实后的定线 / 改线与流程优化动议(动议卡就在本标签)
  "branch_decided",
  "motion_registered",
  "motion_progress",
]);

/** 细碎的改动:同一个人连续做这些时并成一条 */
const VERBOSE_EVENTS = new Set(["intake_solution_updated", "intake_point_added", "intake_point_updated", "intake_point_deleted"]);

type EventEntry = { event: ProjectEvent; count: number };

/**
 * 把连续的细碎改动并成一条(同一个人连续改方案、连续录技术点),
 * 免得 PM 填几个节点就把「指派 PM」这类关键节点刷出这条只有几行的动态。
 */
export function foldEvents(list: ProjectEvent[]): EventEntry[] {
  const out: EventEntry[] = [];
  for (const event of list) {
    const prev = out[out.length - 1];
    if (prev && VERBOSE_EVENTS.has(event.kind) && prev.event.kind === event.kind && prev.event.actorName === event.actorName) prev.count++;
    else out.push({ event, count: 1 });
  }
  return out;
}

export function IntakeTab({ ctx, ledgerMode }: { ctx: DetailCtx; ledgerMode?: boolean }) {
  const { project, me, users } = ctx;
  const [v, setV] = useState<IntakeView | null>(null);
  const [gone, setGone] = useState(false);
  const [events, setEvents] = useState<EventEntry[]>([]);
  // 申请 / 撤回 CTO 协助的对话框:挂在根节点上(放进右栏卡片会被卡片的背景模糊困住)
  const [supportAsk, setSupportAsk] = useState<"request" | "withdraw" | null>(null);

  // 承接的写操作都会让项目版本号 +1,所以跟着版本号重新读取;面板保存后只需刷新项目
  const load = useCallback(async () => {
    try {
      const [iv, ev] = await Promise.all([
        authFetch<IntakeView>(`/api/projects/${project.id}/intake`, { cache: "no-store" }),
        authFetch<ProjectEvent[]>(`/api/projects/${project.id}/events`, { cache: "no-store" }),
      ]);
      setV(iv);
      setEvents(foldEvents((ev ?? []).filter((e) => INTAKE_EVENTS.has(e.kind))).slice(0, 8));
    } catch (e) {
      if (e instanceof Error && /承接阶段/.test(e.message)) setGone(true);
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load, project.version]);

  if (gone) return <StateLine>这个项目的第一个阶段不是需求承接阶段。</StateLine>;
  if (!v) return <StateLine>读取承接进度中…</StateLine>;

  const phase = v.phase;
  const ended = project.status === "done" || project.status === "cancelled";
  const early = phase === "triage" || phase === "assign";
  // 新流程(2026-12-25 起):PM 核实流程 → 分线(转科技经办 / 流程优化);承接阶段用后端的 newFlow 字段判断
  // (台账模式的 ledgerOf 只有进入推进中后才有值,判断不了分析中的项目)
  const newFlow = v.newFlow === true;
  const branchValue = v.branch?.value ?? null;
  // 优化线:动议上报完成后 phase 由 motion 变 confirm(没有 progress.ledger,靠 branch.value 识别)
  const motionLine = newFlow && branchValue === "motion";
  // 台账模式:分析已定责(进入推进中之后),承接面板只读——推进都在「节点台账」里(优化线没有台账,不在这里)
  const ledgerAfter = ledgerMode && (phase === "running" || phase === "confirm" || phase === "done") && !motionLine;
  // 指派面板:PMO 与管理员在整个承接阶段都能增补 PM(终审通过后走「成员」管理)
  const assigning = !ended && v.can.assign && phase !== "done";
  const pms = project.members.filter((m) => m.role === "pm");
  const handlers = project.members.filter((m) => m.role === "handler");
  const devs = project.members.filter((m) => m.role === "dev");
  const ctos = users.filter((u) => u.jobRole === "cto").map((u) => ({ userId: u.id, username: u.username, displayName: u.displayName, role: "pm" as const }));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
        {project.status !== "active" && (
          <p className="rounded-2xl bg-[color:var(--amber-soft)] px-4 py-3 text-[13px] text-[color:var(--amber-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.25)]">
            项目已{STATUS_LABEL[project.status]}，需求承接暂停；恢复推进后从「{INTAKE_PHASE[phase].label}」继续。
          </p>
        )}

        {/* 生命周期轨 */}
        <section className="glass-card p-5">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
            需求承接
            <span className={cn("badge !h-[20px] text-[11px]", phase === "done" || ledgerAfter ? "badge-ok" : "badge-blue")}>{INTAKE_PHASE[phase].label}</span>
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
            {newFlow
              ? "指派 PM 后先核实流程:把分行自定义的节点标出来并各写一句原因,再定线——转给科技经办(整条按分行实施),或走流程优化(去另一个系统提动议)。"
              : ledgerMode
                ? "收集完成后先由 PMO 初级分析并指派 PM；PM 逐节点分析并给出整体线上化方案；有不互通或分行实施的节点时移交 CTO 逐节点分析，通过即进入推进中。"
                : "收集完成后先由 PMO 初级分析并指派 PM；PM 逐节点分析并给出整体线上化方案；有不互通或分行实施的节点时移交 CTO 逐节点分析，否则直接终审。"}
          </p>
          {/* w-0 + min-w-full:可横滑的宽内容不把卡片撑宽 */}
          <div className="w-0 min-w-full overflow-x-auto pb-1 pt-3">
            {newFlow ? (
              <LedgerLifeRail project={project} phase={phase} newFlow branchValue={branchValue} />
            ) : (
              <IntakeRail v={v} createdAt={project.createdAt} pmCount={pms.length} ledgerMode={ledgerMode} />
            )}
          </div>
        </section>

        {/* 自动诊断 */}
        <section className="glass-card p-5">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
            自动诊断
            <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">按收集数据自动统计</span>
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--ink-2)]">
            流程一提交就能算出三类节点各有多少。数量按流程提交时的样子统计；改过流程定义后，括注当前工作副本里还剩多少。
          </p>
          <CountTiles lines={v.lines} className="mt-3" />
          <details className="mt-3 text-xs leading-relaxed text-[color:var(--ink-3)]">
            <summary className="cursor-pointer">统计口径</summary>
            <ul className="mt-1.5 grid list-disc gap-0.5 pl-4">
              <li>线下节点：办理方式为「线下办理」的步骤，会签按内部子步骤计</li>
              <li>系统不互通节点：与上一步系统不同，且标注了「数据不互通」</li>
              <li>无法实现移动端节点：线上办理且「不支持移动端」</li>
              <li>同一节点可能同时计入两类</li>
            </ul>
          </details>
        </section>

        {/* 当前环节的操作面板 */}
        {early && <IntakeTriage v={v} project={project} me={me} onSaved={ctx.refresh} />}
        {assigning && early && <IntakeAssign v={v} project={project} users={users} me={me} onSaved={ctx.refresh} />}
        {/* 新流程 · PM 核实流程:标分行自定义节点、定线 */}
        {newFlow && phase === "verify" && (
          <BranchCard v={v} project={project} process={ctx.process} onSaved={ctx.refresh} mode="verify" />
        )}
        {phase === "advance" && (
          <>
            <IntakeSolution
              v={v}
              project={project}
              me={me}
              process={ctx.process}
              onSaved={ctx.refresh}
              focusNode={ctx.focusNode}
              onFocused={() => ctx.setFocusNode(null)}
              ledgerMode={ledgerMode}
              newFlow={newFlow}
              onAddMembers={() => ctx.setMembersOpen(true)}
              onGoFlow={() => ctx.goTab("flow")}
            />
            {/* 新流程 · 科技经办线:已定线的结论与「改线」入口(分析提交前 PM 与 PMO 都可改) */}
            {newFlow && v.branch?.decided && <BranchCard v={v} project={project} process={ctx.process} onSaved={ctx.refresh} mode="strip" />}
          </>
        )}
        {/* 新流程 · 流程优化线:动议登记与进度上报(动议在另一个系统提交);上报完成后 phase 变 confirm,
            PMO 的最终确认仍在这张卡里。改线入口在结论条里,由组件按环节与身份判断 */}
        {motionLine && (phase === "motion" || phase === "confirm") && (
          <>
            <MotionCard project={project} me={me} onSaved={ctx.refresh} />
            {v.branch?.decided && phase === "motion" && <BranchCard v={v} project={project} process={ctx.process} onSaved={ctx.refresh} mode="strip" />}
          </>
        )}
        {phase === "assess" && <IntakeAssessment key={v.reviewId} v={v} project={project} me={me} onSaved={ctx.refresh} ledgerMode={ledgerMode} />}
        {/* 台账模式没有 PMO 终审:分析定责完成后在「节点台账」推进,这里只给只读回看 */}
        {!ledgerMode && (phase === "final" || phase === "done") && <IntakeFinal v={v} project={project} me={me} onSaved={ctx.refresh} />}
        {ledgerAfter && <LedgerAfterReadonly v={v} phase={phase} onGoLedger={() => ctx.goTab("ledger")} />}
        {/* 过了指派环节之后,PMO / 管理员仍可增补 PM、更换主负责 */}
        {assigning && !early && <IntakeAssign later v={v} project={project} users={users} me={me} onSaved={ctx.refresh} />}
      </div>

      <aside className="grid grid-cols-[minmax(0,1fr)] gap-4">
        {/* 承接团队 */}
        <section className="glass-card p-5">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
            承接团队
            <span className="badge badge-plain ml-auto !h-[20px] font-data text-[11px]">PM×{pms.length}</span>
            {canAssignMembers(project.can) && !ended && (
              <button type="button" onClick={() => ctx.setMembersOpen(true)} className="text-xs font-medium text-[color:var(--tint)] hover:underline">
                管理
              </button>
            )}
          </h2>
          <ul className="mt-3 space-y-2.5 text-[13px]">
            <MemberRow
              label="PM"
              full="项目经理"
              people={pms}
              leadId={project.leadPmId}
              warn
              hint={v.triageDoneAt || me.role === "admin" ? "待 PMO 指派" : "待 PMO 初级分析后指派"}
            />
            <MemberRow label="BH" full="业务经办" people={handlers} hint={pms.length ? "尚未分配，由 PM 分配" : "指派 PM 后由 PM 分配"} />
            {devs.length > 0 && <MemberRow label="TH" full="科技经办" people={devs} />}
            <MemberRow label="CTO" full="首席技术官" people={ctos} hint="尚未设置 CTO 岗位" />
          </ul>
          <SupportPanel v={v} projectId={project.id} onSaved={ctx.refresh} onAsk={setSupportAsk} />
        </section>

        {/* 承接动态 */}
        <section className="glass-card p-5">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
            承接动态
            <span className="badge badge-plain ml-auto !h-[20px] font-data text-[11px]">{events.length}</span>
          </h2>
          {events.length === 0 ? (
            <p className="mt-3 text-[13px] text-[color:var(--ink-3)]">流程刚提交，还没有承接动作。</p>
          ) : (
            <ol className="mt-3">
              {events.map(({ event, count }, i) => {
                const line = eventLine(event);
                return (
                  <li key={event.id} className="flex gap-3">
                    <div className="flex w-[30px] shrink-0 flex-col items-center pt-1">
                      <span className={cn("z-[1] size-[9px] rounded-full ring-4 ring-white/80", TONE_DOT[line.tone ?? "plain"])} />
                      {i < events.length - 1 && <span className="min-h-[18px] w-0.5 flex-1 bg-gradient-to-b from-[rgba(120,120,128,0.22)] to-[rgba(120,120,128,0.08)]" />}
                    </div>
                    <div className="min-w-0 flex-1 pb-4">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <b className="text-[13px] font-semibold leading-snug text-neutral-900">
                          {line.title}
                          {count > 1 && <span className="ml-1 font-data text-[12px] text-[color:var(--tint)]">×{count}</span>}
                        </b>
                        <span className="text-[11px] tabular-nums text-[color:var(--ink-3)]">
                          {event.actorName || "系统"} · {fmtDateTime(event.createdAt)}
                        </span>
                      </div>
                      {line.body && <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-[12px] leading-relaxed text-[color:var(--ink-2)]">{line.body}</p>}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        <section className="glass-card p-5 text-xs leading-relaxed text-[color:var(--ink-2)]">
          <b className="text-[13px] text-neutral-900">这一段怎么走</b>
          {newFlow ? (
            <ol className="mt-1.5 grid list-decimal gap-1 pl-4">
              <li>PMO 看自动诊断，做初级分析，再指派一名或多名 PM</li>
              <li>PM 核实流程:在流程图上标出分行自定义的节点,每个写一句「为什么会有这个自定义节点」</li>
              <li>二选一定线:有 → 转科技经办(整条按分行实施);没有 → 去另一个系统提交流程优化动议,回来登记</li>
              <li>科技经办线:写初步分析(原因 → 怎么线上化 + 结束日),提交后必走 CTO 评估,再进节点台账(全在「分行」一组)</li>
              <li>流程优化线:持续上报动议进度(已提交 / 优化中 / 已完成),报「已完成」后等 PMO 最终确认</li>
              <li>两条线最后都由 PMO 最终确认收尾</li>
            </ol>
          ) : ledgerMode ? (
            <ol className="mt-1.5 grid list-decimal gap-1 pl-4">
              <li>PMO 看自动诊断，做初级分析，再指派一名或多名 PM（确定推进）</li>
              <li>第一步 原因分析：全部问题节点(含系统不互通)写「之前是什么原因造成的」,可交由 BH;确认流程是否完整</li>
              <li>第二步 实施方案：原因写齐后解锁,逐节点写怎么线上化、选总行 / 分行实施、定结束日与负责人 → 要不要 CTO</li>
              <li>有不互通或分行实施的节点时移交 CTO 逐节点分析；没有且不需要时提交后直接进入推进中</li>
              <li>推进以节点为单位,在「节点台账」里逐个处理;全部完成后 PMO 最终确认</li>
            </ol>
          ) : (
            <ol className="mt-1.5 grid list-decimal gap-1 pl-4">
              <li>PMO 看自动诊断，做初级分析，再指派一名或多名 PM</li>
              <li>PM 回答四个问题：流程是否完整 → 逐节点写原因（可交由 BH）→ 实施方式与整体方案 → 要不要 CTO</li>
              <li>有不互通或分行实施的节点时移交 CTO 逐节点分析；没有且不需要时跳过，直接终审</li>
              <li>整体流程与方案交回 PMO 终审，通过后由 PM 跟进实施上线</li>
            </ol>
          )}
        </section>
      </aside>

      {supportAsk && <SupportDialog action={supportAsk} projectId={project.id} onClose={() => setSupportAsk(null)} onSaved={ctx.refresh} />}
    </div>
  );
}

/** 台账项目分析定责完成后的只读回看:方案归档在这里,推进与最终确认都在「节点台账」 */
function LedgerAfterReadonly({ v, phase, onGoLedger }: { v: IntakeView; phase: IntakePhase; onGoLedger: () => void }) {
  return (
    <div className="grid gap-4">
      <p className="flex flex-wrap items-center gap-3 rounded-2xl bg-[linear-gradient(180deg,rgba(238,250,241,0.6),rgba(255,255,255,0.5))] px-4 py-3 text-[13px] leading-relaxed text-[color:var(--green-deep)] shadow-[inset_0_0_0_0.5px_rgba(52,199,89,0.3)]">
        <span>
          {phase === "confirm"
            ? "全部问题节点都已处理完,项目在等 PMO 最终确认。"
            : phase === "done"
              ? "项目已完成;下面的分析定责记录留档。"
              : "分析定责已完成,项目正按节点台账推进。"}
        </span>
        <button type="button" onClick={onGoLedger} className="btn btn-primary ml-auto !h-9 !px-4 text-[13px]">
          去节点台账
        </button>
      </p>
      <section className="glass-card p-5">
        <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-neutral-900">
          分析定责(已归档)
          <span className="badge badge-plain ml-auto !h-[20px] text-[11px]">逐节点的原因、方案、负责人与结束日</span>
        </h2>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
          <dt className="text-[color:var(--ink-2)]">流程是否完整</dt>
          <dd className="whitespace-pre-wrap text-neutral-900">{completenessText(v.completeness, v.completenessNote)}</dd>
          {v.summaryItems.some((s) => s.trim()) && (
            <>
              <dt className="text-[color:var(--ink-2)]">补充说明</dt>
              <dd className="text-neutral-900">
                <SummaryItems items={v.summaryItems} />
              </dd>
            </>
          )}
        </dl>
        <div className="mt-3">
          <ReasonsReadonly v={v} />
        </div>
      </section>
    </div>
  );
}

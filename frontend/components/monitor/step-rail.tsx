"use client";

/**
 * 大屏左栏 ·「流程停在哪一步」:七步竖排(待初析 → 待指派 → PM 分析中 → CTO 评估中 →
 * 推进中 → 待 PMO 确认 → 已完成),每步「N 条流程 · M 个任务」+ 比例条;
 * 推进中那一步下面常驻展开节点状态拆分(nodeStates,总行 / 分行两组),不用点开。
 * 数据来自 /api/overview?full=1 的 ledger.steps / ledger.nodeStates,与左栏宽度无关的全量口径。
 */

import { LEDGER_STEPS, type LedgerNodeStateCountData, type LedgerStepCountData } from "@/lib/ledger-view";

const STEP_COLOR: Record<string, string> = {
  triage: "var(--m-ink-3)",
  assign: "var(--m-ink-3)",
  verify: "var(--m-ink-2)",
  motion: "var(--m-blue)",
  advance: "var(--m-ink-2)",
  assess: "var(--m-indigo)",
  running: "var(--m-cyan)",
  confirm: "var(--m-amber-dim)",
  done: "var(--m-green)",
};

export function StepRail({ steps, nodeStates }: { steps: LedgerStepCountData[]; nodeStates: LedgerNodeStateCountData[] }) {
  const rail = steps.length ? steps : LEDGER_STEPS;
  const flows = rail.reduce((n, s) => n + s.flows, 0);
  const tasks = rail.reduce((n, s) => n + s.tasks, 0);
  const max = Math.max(1, ...rail.map((s) => s.flows));
  const running = rail.find((s) => s.step === "running");
  const states = nodeStates.length ? nodeStates : [{ state: "pending_start", label: "待启动", count: 0 }];
  // 总行四态在前,分行六态其后,暂不上线单列;全为 0 时整段收起
  const hq = states.filter((s) => ["pending_start", "running", "resolved", "closed"].includes(s.state));
  const br = states.filter((s) => ["pending_dev", "developing", "handed_test", "testing", "ready_online", "online", "paused_online"].includes(s.state));
  const runningTasks = running?.tasks ?? 0;

  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex items-baseline gap-2">
        <h2 className="text-[12px] font-semibold tracking-wide text-[color:var(--m-ink-2)]">流程停在哪一步</h2>
        <span className="ml-auto font-data text-[10.5px] tabular-nums text-[color:var(--m-ink-3)]">
          {flows} 条 · {tasks} 任务
        </span>
      </div>
      <ol className="mt-1.5 space-y-[3px]">
        {rail.map((s) => {
          const color = STEP_COLOR[s.step] ?? "var(--m-ink-3)";
          const on = s.flows > 0;
          return (
            <li key={s.step}>
              <div className="flex items-baseline gap-2 leading-[18px]">
                <i className="size-[7px] shrink-0 self-center rounded-full" aria-hidden="true" style={{ background: on ? color : "rgba(255,255,255,0.18)" }} />
                <span className="min-w-0 truncate text-[12.5px]" style={{ color: on ? "var(--m-ink)" : "var(--m-ink-3)" }}>
                  {s.label}
                </span>
                <span className="font-data ml-auto shrink-0 text-[11px] tabular-nums" style={{ color: on ? "var(--m-ink-2)" : "var(--m-ink-3)" }}>
                  {s.flows} 条 · {s.tasks} 任务
                </span>
              </div>
              <div className="ml-[13px] mt-[2px] h-[2px] overflow-hidden rounded-full" style={{ background: "rgba(255,255,255,0.08)" }} aria-hidden="true">
                <i
                  className="block h-full rounded-full transition-[width] duration-700 ease-out"
                  style={{ width: `${Math.round((s.flows / max) * 100)}%`, background: color, minWidth: s.flows > 0 ? 3 : 0 }}
                />
              </div>
              {/* 推进中:常驻展开节点状态拆分(总行 / 分行) */}
              {s.step === "running" && runningTasks > 0 && (
                <div className="mb-1 mt-1 space-y-[1px] pl-[13px]" style={{ borderLeft: "2px solid rgba(100,210,255,0.4)" }}>
                  <StateGroup label="总行" states={hq} />
                  <StateGroup label="分行" states={br} />
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** 一组(总行 / 分行)的状态小字:有节点的格亮起,没有的暗着但保留位置(与图例同序) */
function StateGroup({ label, states }: { label: string; states: LedgerNodeStateCountData[] }) {
  return (
    <p className="text-[10.5px] leading-[15px] text-[color:var(--m-ink-3)]">
      {label}
      {states.map((s) => (
        <span key={s.state} className="ml-1" style={{ color: s.count > 0 ? "var(--m-ink-2)" : "var(--m-ink-3)" }}>
          {s.label}
          <b className="font-data tabular-nums" style={{ color: s.count > 0 ? "var(--m-ink)" : "var(--m-ink-3)", fontWeight: s.count > 0 ? 600 : 400 }}>
            {" "}
            {s.count}
          </b>
        </span>
      ))}
    </p>
  );
}

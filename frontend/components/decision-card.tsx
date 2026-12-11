"use client";

import { motion } from "motion/react";
import { AlertCircle, ArrowDown, ArrowUp, Plus, Split, Trash2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { StepCard } from "@/components/step-card";
import { decisionIssueList, DECISION_MAX_OPTIONS, DECISION_MIN_OPTIONS, BRANCH_MAX_STEPS } from "@/lib/step-checks";
import { focusAnchor, issueAnchorId, optionAnchorId } from "@/lib/form-focus";
import type { FlowOption, FlowStep } from "@/lib/types";
import { emptyOption, emptyStep } from "@/lib/types";
import { cn } from "@/lib/utils";

/** 判断节点卡片提示条里最多直接列出几项缺失,其余的在各情况内部另有标注 */
const STRIP_LIMIT = 4;

/**
 * 判断节点情况与分支步骤的配置(表单式编辑器与流程图检查器共用,只写这一份):
 * 增删改情况(名称)、给每个情况添加/删除/上下移步骤。
 * 分支里的步骤复用 StepCard(inBranch 隐藏会签与前置会签控件)。
 * 所有修改都通过 onChange(patch) 不可变地写回,父组件决定落到哪份 steps 里。
 */
export function DecisionEditor({
  step,
  attempted = false,
  onChange,
}: {
  step: FlowStep;
  /** 已经点过提交:仍缺失的必填控件标红 */
  attempted?: boolean;
  onChange: (patch: Partial<FlowStep>) => void;
}) {
  const options = step.options ?? [];
  const issues = decisionIssueList(step);

  const patchOption = (optionId: string, patch: Partial<FlowOption>) =>
    onChange({ options: options.map((o) => (o.id === optionId ? { ...o, ...patch } : o)) });

  const addOption = () => {
    if (options.length >= DECISION_MAX_OPTIONS) return;
    onChange({ options: [...options, emptyOption()] });
  };

  const removeOption = (optionId: string) =>
    onChange({ options: options.filter((o) => o.id !== optionId) });

  const addBranchStep = (optionId: string) => {
    const o = options.find((x) => x.id === optionId);
    if (!o || o.steps.length >= BRANCH_MAX_STEPS) return;
    patchOption(optionId, { steps: [...o.steps, emptyStep()] });
  };

  const patchBranchStep = (optionId: string, stepId: string, patch: Partial<FlowStep>) => {
    const o = options.find((x) => x.id === optionId);
    if (!o) return;
    patchOption(optionId, { steps: o.steps.map((b) => (b.id === stepId ? { ...b, ...patch } : b)) });
  };

  const removeBranchStep = (optionId: string, stepId: string) => {
    const o = options.find((x) => x.id === optionId);
    if (!o) return;
    patchOption(optionId, { steps: o.steps.filter((b) => b.id !== stepId) });
  };

  const moveBranchStep = (optionId: string, stepId: string, dir: -1 | 1) => {
    const o = options.find((x) => x.id === optionId);
    if (!o) return;
    const i = o.steps.findIndex((b) => b.id === stepId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= o.steps.length) return;
    const steps = [...o.steps];
    [steps[i], steps[j]] = [steps[j], steps[i]];
    patchOption(optionId, { steps });
  };

  return (
    <div className="grid gap-3">
      {/* 还差什么:常驻,每一项可点击跳到对应控件(问题名在卡片头部,情况与分支步骤在下方) */}
      {issues.length > 0 && (
        <div
          aria-label="本判断节点还差的必填项"
          className={cn(
            "flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-2xl bg-[color:var(--red-soft)] px-3.5 py-2.5",
            attempted
              ? "shadow-[inset_0_0_0_0.5px_rgba(255,59,48,0.5)]"
              : "shadow-[inset_0_0_0_0.5px_rgba(255,59,48,0.28)]",
          )}
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[color:var(--red-deep)]">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            还差 {issues.length} 项必填
          </span>
          {issues.slice(0, STRIP_LIMIT).map((it) => (
            <button
              key={it.text}
              type="button"
              onClick={() => focusAnchor(issueAnchorId(step.id, it.field))}
              title="点击跳到这一项"
              className="rounded-full bg-white/80 px-2.5 py-1 text-xs font-medium text-[color:var(--red-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,59,48,0.3)] transition hover:bg-white active:scale-[0.97]"
            >
              {it.text}
            </button>
          ))}
          {issues.length > STRIP_LIMIT && (
            <span className="text-xs text-[color:var(--red-deep)]">另有 {issues.length - STRIP_LIMIT} 项在下方各情况里</span>
          )}
        </div>
      )}

      {/* 情况列表(数量不对时锚点落在这里) */}
      <div id={issueAnchorId(step.id, "options")} className="grid gap-3">
        {options.map((o, j) => (
          <div
            key={o.id}
            className="rounded-2xl bg-white/55 p-3 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.65),inset_0_0_0_0.5px_rgba(175,82,222,0.16)]"
          >
            <div className="flex items-center gap-2">
              <span
                className="grid h-6 w-6 shrink-0 place-items-center rounded-lg bg-[color:var(--purple-soft)] text-[color:var(--purple-deep)]"
                title="情况"
                aria-hidden="true"
              >
                <Split className="h-3.5 w-3.5" />
              </span>
              <Input
                id={optionAnchorId(o.id)}
                value={o.label}
                placeholder={`情况名称（必填），如：${j === 0 ? "是" : "否"}`}
                aria-label={`第 ${j + 1} 个情况的名称（必填）`}
                aria-invalid={attempted && !o.label.trim()}
                onChange={(e) => patchOption(o.id, { label: e.target.value })}
                className={cn("min-w-0 flex-1 font-medium", attempted && !o.label.trim() && "field-invalid")}
              />
              <button
                type="button"
                onClick={() => removeOption(o.id)}
                aria-label={`删除情况「${o.label.trim() || `第 ${j + 1} 个`}」`}
                title="删除这个情况（里面的步骤会一并删掉）"
                className="icon-btn icon-danger !h-11 !w-11 shrink-0 sm:!h-8 sm:!w-8"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>

            {o.steps.length === 0 ? (
              <p className="mt-2 rounded-xl bg-white/60 px-3 py-2 text-xs text-[color:var(--ink-2)]">
                这种情况不需要额外动作，选中它就直接走到判断后面的下一步。
              </p>
            ) : (
              <div className="mt-2.5 space-y-2.5">
                {o.steps.map((b, k) => (
                  <StepCard
                    key={b.id}
                    step={b}
                    steps={o.steps}
                    index={k}
                    total={o.steps.length}
                    attempted={attempted}
                    inBranch
                    onChange={(patch) => patchBranchStep(o.id, b.id, patch)}
                    onRemove={() => removeBranchStep(o.id, b.id)}
                    onMove={(dir) => moveBranchStep(o.id, b.id, dir)}
                  />
                ))}
              </div>
            )}

            <div className="mt-2.5">
              <button
                type="button"
                onClick={() => addBranchStep(o.id)}
                disabled={o.steps.length >= BRANCH_MAX_STEPS}
                title={o.steps.length >= BRANCH_MAX_STEPS ? `这种情况最多 ${BRANCH_MAX_STEPS} 步` : undefined}
                className="btn btn-glass !h-8 !px-3 text-xs"
              >
                <Plus className="h-3.5 w-3.5" /> 给「{o.label.trim() || `情况 ${j + 1}`}」添加步骤
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* 情况数量引导:不足时主动提示添加;到上限时说明 */}
      {options.length < DECISION_MIN_OPTIONS ? (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-[color:var(--red-soft)] px-3.5 py-2.5 text-xs font-medium text-[color:var(--red-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,59,48,0.3)]">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          判断至少要有 {DECISION_MIN_OPTIONS} 个情况（现在只有 {options.length} 个）
          <button
            type="button"
            onClick={addOption}
            className="rounded-full bg-white/85 px-2.5 py-1 font-semibold shadow-[inset_0_0_0_0.5px_rgba(255,59,48,0.3)] transition hover:bg-white"
          >
            添加一个情况
          </button>
        </div>
      ) : options.length >= DECISION_MAX_OPTIONS ? (
        <p className="text-xs text-[color:var(--ink-3)]">最多 {DECISION_MAX_OPTIONS} 个情况，已经到上限了</p>
      ) : (
        <div>
          <button type="button" onClick={addOption} className="btn btn-glass !h-9 !px-3.5 text-[13px]">
            <Plus className="h-4 w-4" /> 添加情况
          </button>
          <span className="ml-2.5 text-xs text-[color:var(--ink-3)]">
            {options.length}/{DECISION_MAX_OPTIONS} 个情况
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * 判断节点编辑卡片(液态玻璃,紫色环与冷紫底,与普通玻璃卡、琥珀会签卡一眼区分):
 * 问题名 / 情况与分支步骤(DecisionEditor) / 备注。
 * 必填引导与 StepCard 相同:顶部常驻"还差 N 项必填",attempted 之后缺失控件标红。
 */
export function DecisionCard({
  step,
  index,
  total,
  onChange,
  onRemove,
  onMove,
  attempted = false,
}: {
  step: FlowStep;
  /** 在整条流程里的位置(0 起) */
  index: number;
  total: number;
  onChange: (patch: Partial<FlowStep>) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
  /** 已经点过提交:仍缺失的必填控件标红 */
  attempted?: boolean;
}) {
  // 判断节点不能作为第一步:上移到第 2 位(再上移就成第一步)时禁用并说明
  const cannotMoveUp = index <= 1;

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ type: "spring", stiffness: 260, damping: 26 }}
      className="glass-card relative bg-[linear-gradient(180deg,rgba(248,241,255,0.55),rgba(250,244,255,0.38))] p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.95),inset_0_0_0_0.5px_rgba(255,255,255,0.6),inset_0_0_0_2px_rgba(175,82,222,0.28),0_2px_6px_-2px_rgba(23,42,80,0.08),0_24px_56px_-24px_rgba(110,50,140,0.3)] sm:p-5"
    >
      {/* 头部:问题名 + 徽章 + 排序/删除(序号在左侧轨道节点上) */}
      <div className="flex items-center gap-2 sm:gap-3">
        <Input
          id={issueAnchorId(step.id, "name")}
          value={step.name}
          placeholder="判断问题（必填），如：是否需要收费"
          aria-label="判断问题（必填）"
          aria-invalid={attempted && !step.name.trim()}
          onChange={(e) => onChange({ name: e.target.value })}
          className={cn("min-w-0 flex-1 font-medium", attempted && !step.name.trim() && "field-invalid")}
        />
        <span className="badge badge-purple hidden shrink-0 sm:inline-flex">
          <span className="dot" />判断节点
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            disabled={cannotMoveUp}
            onClick={() => onMove(-1)}
            aria-label="上移"
            title={cannotMoveUp ? "判断节点不能作为第一步" : "上移一步"}
            className="icon-btn !h-11 !w-11 sm:!h-8 sm:!w-8"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
          <button
            type="button"
            disabled={index === total - 1}
            onClick={() => onMove(1)}
            aria-label="下移"
            title="下移一步"
            className="icon-btn !h-11 !w-11 sm:!h-8 sm:!w-8"
          >
            <ArrowDown className="h-4 w-4" />
          </button>
          <button
            type="button"
            disabled={total === 1}
            onClick={onRemove}
            aria-label="删除判断节点"
            title="删除此判断（各情况里的步骤会一并删掉）"
            className="icon-btn icon-danger !h-11 !w-11 sm:!h-8 sm:!w-8"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="mt-4 grid gap-3.5">
        <DecisionEditor step={step} attempted={attempted} onChange={onChange} />

        {/* 备注 */}
        <div className="space-y-1.5">
          <Label htmlFor={`remark-${step.id}`} className="text-[color:var(--ink-2)]">
            备注 <span className="font-normal text-[color:var(--ink-3)]">选填</span>
          </Label>
          <Textarea
            id={`remark-${step.id}`}
            value={step.remark}
            placeholder="补充说明这个判断的背景、各情况的办理要求等"
            onChange={(e) => onChange({ remark: e.target.value })}
            className="min-h-[52px] text-sm"
          />
        </div>
      </div>
    </motion.div>
  );
}

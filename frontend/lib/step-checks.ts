import { countAllSteps, isDecision, type FlowStep, type StepMode } from "./types";
import { issueAnchorId } from "./form-focus";

/** 规范化子步骤（容忍旧数据缺字段） */
function normSub(raw: Partial<import("./types").SubStep>) {
  return {
    name: raw?.name ?? "",
    mode: (raw?.mode ?? "online") as "online" | "offline",
    online: raw?.online ?? { systemName: "", mobileSupported: null },
    offline: raw?.offline ?? { documents: [], handlers: [] },
  };
}

const validHandler = (h: { department: string; staff: string[] }) =>
  h.department.trim() || h.staff.some((x) => x.trim());

/** 会签整体办理方式：由各方已命名的内部子步骤聚合 */
export type OverallMode = StepMode | "mixed" | "unknown";

export const OVERALL_MODE_LABEL: Record<OverallMode, string> = {
  online: "线上",
  offline: "线下",
  mixed: "线上+线下",
  unknown: "未标注",
};

/**
 * 会签整体办理方式：全部子步骤线上 → online，全部线下 → offline，兼有 → mixed；
 * 没有任何已命名子步骤（单步签署）时无从判断 → unknown。
 */
export function countersignMode(step: FlowStep): OverallMode {
  let online = false;
  let offline = false;
  let named = false;
  for (const party of step.parties ?? []) {
    for (const raw of party.subSteps ?? []) {
      const sub = normSub(raw);
      if (!sub.name.trim()) continue;
      named = true;
      if (sub.mode === "offline") offline = true;
      else online = true;
    }
  }
  if (!named) return "unknown";
  if (online && offline) return "mixed";
  return online ? "online" : "offline";
}

/**
 * 线上主步骤 cur 相对上一步 prev 的「异构前置系统」列表（非空 = 须填写数据互通）：
 * 上一步为普通步骤取其系统；为会签则取每一方最后一个已命名子步骤（交接给本步骤的产出环节）的系统。
 * 只保留与本步骤系统不同的，按出现顺序去重。
 */
export function interopSystems(cur: FlowStep | undefined, prev: FlowStep | undefined): string[] {
  if (!cur || cur.countersign || cur.mode !== "online") return [];
  if (!prev) return [];
  const cSys = cur.online.systemName.trim();
  if (!cSys) return [];
  const out: string[] = [];
  const push = (sys: string) => {
    if (sys && sys !== cSys && !out.includes(sys)) out.push(sys);
  };
  if (!prev.countersign) {
    if (prev.mode === "online") push(prev.online.systemName.trim());
    return out;
  }
  for (const party of prev.parties ?? []) {
    const subs = (party.subSteps ?? []).map(normSub).filter((s) => s.name.trim());
    const last = subs[subs.length - 1];
    if (last && last.mode !== "offline") push(last.online.systemName.trim());
  }
  return out;
}

/** 相邻线上-线上系统不同：该步骤需填写数据互通的前置系统列表（供表单显隐与校验；空数组 = 不需要） */
export function needsInteropWithPrev(steps: FlowStep[], index: number): string[] {
  return interopSystems(steps[index], steps[index - 1]);
}

type Sub = ReturnType<typeof normSub>;

/**
 * 会签分支内子步骤 subs[index] 需填写数据互通时的前置子步骤（null = 不需要）：
 * 以「上一个已命名子步骤」为基准（与后端清理空行后的校验一致），二者均线上且系统不同才成立。
 */
export function subInteropPrev(subs: Partial<import("./types").SubStep>[], index: number): Sub | null {
  const cur = normSub(subs[index]);
  if (cur.mode !== "online") return null;
  const cSys = cur.online.systemName.trim();
  // 本步骤尚未选择系统:问题无从提出(系统名称本身另有必填校验)
  if (!cSys) return null;
  for (let k = index - 1; k >= 0; k--) {
    const p = normSub(subs[k]);
    if (!p.name.trim()) continue;
    if (p.mode !== "online") return null;
    const pSys = p.online.systemName.trim();
    return pSys && pSys !== cSys ? p : null;
  }
  return null;
}

/** 会签分支内相邻两个已命名子步骤的衔接是否为断点：线上↔线下切换，或已标注系统数据不互通 */
export function subLinkBroken(
  prev: Partial<import("./types").SubStep>,
  cur: Partial<import("./types").SubStep>,
): boolean {
  const a = normSub(prev);
  const b = normSub(cur);
  const aOff = a.mode === "offline";
  if (aOff !== (b.mode === "offline")) return true;
  if (aOff || b.mode !== "online") return false;
  const pSys = a.online.systemName.trim();
  return !!pSys && pSys !== b.online.systemName.trim() && b.online.dataInteroperable === false;
}

/** 缺失项对应的控件:点提示时据此滚过去并把焦点放进去(id 见 form-focus.ts 的 issueAnchorId) */
export type IssueField =
  | "name" // 步骤名称 / 判断问题
  | "system" // 线上处理系统
  | "mobile" // 是否支持移动端
  | "interop" // 与上一步系统的数据互通
  | "handlers" // 线下经办部门及人员
  | "parties" // 会签部门及人员
  | "options" // 判断节点的情况列表(数量不对)
  | { optionId: string; opt: "label" } // 判断节点某情况的名称
  | { anchorId: string } // 已生成好的锚点(判断分支内步骤的控件,锚点随分支步骤自身生成)
  | { subId: string; sub: "system" | "mobile" | "interop" | "handlers" }; // 会签方的内部子步骤

export interface StepIssue {
  /** 缺失项说明 */
  text: string;
  field: IssueField;
}

const ONLINE_SUB = "未选择线上系统";
const HANDLER_MISSING = "还没有添加经办部门及人员";

/**
 * 步骤完整度检查：返回还差的必填项（空数组 = 就绪）。与后端校验规则一致。
 * prev 为上一步骤（缺省时跳过依赖上一步的数据互通检查）。
 * 判断节点走 decisionIssueList(自带分支内步骤的检查,prev 无意义)。
 */
export function stepIssueList(step: FlowStep, prev?: FlowStep): StepIssue[] {
  if (isDecision(step)) return decisionIssueList(step);
  const issues: StepIssue[] = [];

  if (!step.name.trim()) issues.push({ text: "未填写步骤名称", field: "name" });

  if (step.countersign) {
    if (!step.parties.some(validHandler)) {
      issues.push({ text: "还没有添加会签部门及人员", field: "parties" });
      return issues;
    }
    step.parties.forEach((party, j) => {
      const dept = party.department.trim() || `会签方${j + 1}`;
      (party.subSteps ?? []).forEach((raw, k) => {
        const sub = normSub(raw);
        const subId = raw.id ?? "";
        const where = `「${dept}」的「${sub.name}」`;
        if (!sub.name.trim()) return;
        if (sub.mode === "online") {
          if (!sub.online.systemName.trim())
            issues.push({ text: `${where}${ONLINE_SUB}`, field: { subId, sub: "system" } });
          if (sub.online.mobileSupported == null)
            issues.push({ text: `${where}未选择是否支持移动端`, field: { subId, sub: "mobile" } });
          const p = subInteropPrev(party.subSteps ?? [], k);
          if (p && sub.online.dataInteroperable == null)
            issues.push({ text: `${where}未选择与「${p.name}」的系统是否数据互通`, field: { subId, sub: "interop" } });
        } else if (!sub.offline.handlers.some(validHandler)) {
          issues.push({ text: `${where}${HANDLER_MISSING}`, field: { subId, sub: "handlers" } });
        }
      });
    });
  } else {
    if (step.mode === "online") {
      if (!step.online.systemName.trim()) issues.push({ text: "未选择线上处理系统", field: "system" });
      if (step.online.mobileSupported == null) issues.push({ text: "未选择是否支持移动端", field: "mobile" });
      const prevSys = interopSystems(step, prev);
      if (prevSys.length && step.online.dataInteroperable == null)
        issues.push({ text: `未选择与上一步系统（${prevSys.join("、")}）是否数据互通`, field: "interop" });
    } else if (!step.offline.handlers.some(validHandler)) {
      issues.push({ text: `${HANDLER_MISSING}（线下办理必填）`, field: "handlers" });
    }
  }
  return issues;
}

/** 步骤完整度检查的说明文字列表（空数组 = 就绪） */
export function stepIssues(step: FlowStep, prev?: FlowStep): string[] {
  return stepIssueList(step, prev).map((i) => i.text);
}

/* ============================================================
   判断节点(与后端校验同口径):
   1. 问题名必填;情况至少 2 个、至多 8 个;每个情况名称必填且同一节点内不重复;
      情况里的步骤可为空(该情况直接走到判断后面的主线)。
   2. 分支内只能是普通步骤(线上/线下必填项照旧),不允许嵌套判断、会签、前置会签。
   3. 整条流程层面:判断节点不能是第一步;id 唯一;步骤总数(含分支)≤ 200,每个情况 ≤ 50 步。
   ============================================================ */

export const DECISION_MIN_OPTIONS = 2;
export const DECISION_MAX_OPTIONS = 8;
export const BRANCH_MAX_STEPS = 50;
/** 步骤总数上限(含判断分支内的步骤) */
export const MAX_TOTAL_STEPS = 200;

/** 判断节点及其分支的完整度检查(空数组 = 就绪)。错误信息带节点名,与后端一致 */
export function decisionIssueList(step: FlowStep): StepIssue[] {
  const issues: StepIssue[] = [];
  const node = step.name.trim() ? `判断节点「${step.name.trim()}」` : "判断节点";
  const options = step.options ?? [];

  if (!step.name.trim()) issues.push({ text: "未填写判断问题", field: "name" });
  if (options.length < DECISION_MIN_OPTIONS)
    issues.push({ text: `${node}至少要有 ${DECISION_MIN_OPTIONS} 个情况`, field: "options" });
  if (options.length > DECISION_MAX_OPTIONS)
    issues.push({ text: `${node}最多只能有 ${DECISION_MAX_OPTIONS} 个情况`, field: "options" });

  const seen = new Map<string, number>();
  options.forEach((o, j) => {
    const label = o.label.trim();
    const where = label ? `情况「${label}」` : `第 ${j + 1} 个情况`;
    if (!label) {
      issues.push({ text: `${node}${where}没有填写名称`, field: { optionId: o.id, opt: "label" } });
    } else {
      const firstAt = seen.get(label);
      if (firstAt != null)
        issues.push({
          text: `${node}的情况名称「${label}」重复了，请改成不同的说法`,
          field: { optionId: o.id, opt: "label" },
        });
      else seen.set(label, j);
    }
    if (o.steps.length > BRANCH_MAX_STEPS)
      issues.push({ text: `${node}${where}最多只能有 ${BRANCH_MAX_STEPS} 步`, field: "options" });

    o.steps.forEach((b, k) => {
      // 分支内只允许普通步骤(界面已拦,这里是防线);不再递归判断节点,避免无限展开
      if (isDecision(b)) {
        issues.push({ text: `${node}${where}里不能再套判断节点，请改成普通步骤`, field: "options" });
        return;
      }
      if (b.countersign)
        issues.push({ text: `${node}${where}里不能使用会签`, field: "options" });
      if (b.waitFor?.stepId)
        issues.push({ text: `${node}${where}里不能设置前置会签条件`, field: "options" });
      // 分支内第一条没有「上一步」,跳过依赖上一步的数据互通检查
      const prevBranch = k > 0 ? o.steps[k - 1] : undefined;
      for (const it of stepIssueList(b, prevBranch)) {
        issues.push({
          text: `${node}${where}里${b.name.trim() ? `「${b.name.trim()}」` : "有一个步骤"}${it.text}`,
          // 分支内控件的锚点按分支步骤自身的 id 生成,直接带上成品锚点
          field: { anchorId: issueAnchorId(b.id, it.field) },
        });
      }
    });
  });
  return issues;
}

/** 判断节点及其分支的完整度说明文字列表(空数组 = 就绪) */
export function decisionIssues(step: FlowStep): string[] {
  return decisionIssueList(step).map((i) => i.text);
}

/**
 * 整条流程的结构校验(判断节点位置、id 唯一、数量上限):界面在添加/移动时已主动拦,
 * 这里是提交前的最后一道防线,与后端口径一致。返回说明文字(没有对应控件,不做锚点跳转)。
 */
export function flowStructureIssues(steps: FlowStep[]): string[] {
  const out: string[] = [];
  if (steps[0] && isDecision(steps[0])) out.push("判断节点不能作为第一步");

  const stepIds = new Set<string>();
  const dupSteps = new Set<string>();
  const optionIds = new Set<string>();
  const dupOptions = new Set<string>();
  const visit = (s: FlowStep) => {
    if (stepIds.has(s.id)) dupSteps.add(s.id);
    else stepIds.add(s.id);
    if (isDecision(s)) {
      for (const o of s.options ?? []) {
        if (optionIds.has(o.id)) dupOptions.add(o.id);
        else optionIds.add(o.id);
        o.steps.forEach(visit);
      }
    }
  };
  steps.forEach(visit);
  if (dupSteps.size) out.push("有步骤的编号重复了，请把相关步骤删掉重新添加");
  if (dupOptions.size) out.push("有判断情况的编号重复了，请把相关情况删掉重新添加");
  if (countAllSteps(steps) > MAX_TOTAL_STEPS)
    out.push(`步骤总数（含判断分支里的步骤）不能超过 ${MAX_TOTAL_STEPS}`);
  return out;
}

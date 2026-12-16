import type { AnalysisKind, CtoSupport, Diagnosis, ImplMode, IntakeAssessment, IntakeLine, IntakeLineKey, IntakeNode, IntakePoint, IntakeView, NodeRef, ProjectView, StageStatus, Verdict } from "@/lib/types";
import { INTAKE_LINES, STAGE_STATUS_LABEL } from "@/lib/labels";

/**
 * 需求承接的纯函数:诊断结果的取数、评估结论的汇总、工作台里的待办口径。
 * 不发请求、不含界面;组件与工作台共用,保证两处的算法一致。
 * 规则与服务端同一份(backend/intake.go),改一处要同步另一处。
 */

export const isIntakeLine = (key: string): key is IntakeLineKey => INTAKE_LINES.some((l) => l.key === key);

export function nodesOf(d: Diagnosis | null | undefined, line: IntakeLineKey): NodeRef[] {
  return d?.[line] ?? [];
}

export const countOf = (d: Diagnosis | null | undefined, line: IntakeLineKey): number => nodesOf(d, line).length;

/** 三类节点合计(同一节点可能计入两类) */
export const diagnosisTotal = (d: Diagnosis | null | undefined): number =>
  countOf(d, "offline") + countOf(d, "interop") + countOf(d, "mobile");

/** 流程定义被改过之后,当前工作副本的诊断与提交时不一样了 */
export const diagnosisChanged = (asIs: Diagnosis, current: Diagnosis): boolean =>
  INTAKE_LINES.some(({ key }) => countOf(asIs, key) !== countOf(current, key));

/** 一条推进线里已经定了方案的节点占比(无需处理也算有结论) */
export function planProgress(line: Pick<IntakeLine, "nodes">): number {
  if (line.nodes.length === 0) return 0;
  return Math.round((line.nodes.filter((n) => n.status !== "pending").length / line.nodes.length) * 100);
}

/** 节点的显示名:会签子步骤带上会签方 */
export function nodeLabel(n: NodeRef): string {
  return n.path ? `${n.name}（${n.path}）` : n.name;
}

/** 节点补充说明:所在系统;不互通的还有上一衔接处的系统 */
export function nodeMeta(n: NodeRef): string {
  if (n.from) return `${n.system || "—"} ← ${n.from}`;
  return n.system || "";
}

export function myAssessment(point: IntakePoint, userId: string): IntakeAssessment | undefined {
  if (!userId) return undefined;
  return point.assessments.find((a) => a.userId === userId);
}

/** 评估草稿:评审人正在编辑的结论,表决时整份带上 */
export interface VerdictDraft {
  verdict: Verdict | "";
  note: string;
}

/** 复评时,把上一轮我给过的结论抄到这一轮还没评的技术点上;返回新的草稿与沿用了几条 */
export function carryPrevious(points: IntakePoint[], drafts: Record<string, VerdictDraft>, userId: string): { drafts: Record<string, VerdictDraft>; added: number } {
  const out = { ...drafts };
  let added = 0;
  for (const p of points) {
    if (out[p.id]?.verdict) continue;
    const mine = p.prevAssessments?.find((a) => a.userId === userId);
    if (mine?.verdict) {
      out[p.id] = { verdict: mine.verdict as Verdict, note: mine.note };
      added++;
    }
  }
  return { drafts: out, added };
}

/** 从这一轮里我已经给出的结论生成草稿(可以先存一部分,下次回来接着评) */
export function draftsFrom(points: IntakePoint[], userId: string): Record<string, VerdictDraft> {
  const out: Record<string, VerdictDraft> = {};
  for (const p of points) {
    const mine = myAssessment(p, userId);
    out[p.id] = { verdict: mine?.verdict ?? "", note: mine?.note ?? "" };
  }
  return out;
}

/** 这份草稿还不能通过的原因:没结论的、附条件没写条件的、不可行没给替代方案的。
 *  与服务端通过前的校验同一份规则(backend/intake_review.go 的 assessmentProblemTx)。 */
export function draftProblems(points: IntakePoint[], drafts: Record<string, VerdictDraft>): string[] {
  const out: string[] = [];
  for (const p of points) {
    const d = drafts[p.id];
    if (!d?.verdict) out.push(`「${p.title}」还没有结论`);
    else if (d.verdict === "conditional" && !d.note.trim()) out.push(`「${p.title}」有条件可行的技术点要写明条件`);
    else if (d.verdict === "infeasible" && !d.note.trim()) out.push(`「${p.title}」不可行的技术点必须给出替代方案`);
  }
  return out;
}

/** 草稿里各类结论的数量(未下结论的计入 none) */
export function draftCounts(points: IntakePoint[], drafts: Record<string, VerdictDraft>): Record<Verdict | "none", number> {
  const out: Record<Verdict | "none", number> = { feasible: 0, conditional: 0, infeasible: 0, none: 0 };
  for (const p of points) out[drafts[p.id]?.verdict || "none"]++;
  return out;
}

/** 草稿与这一轮里已保存的结论是否一致 */
export function draftsClean(points: IntakePoint[], drafts: Record<string, VerdictDraft>, userId: string): boolean {
  return points.every((p) => {
    const d = drafts[p.id];
    const saved = myAssessment(p, userId);
    return !!d && (d.verdict || "") === (saved?.verdict ?? "") && d.note === (saved?.note ?? "");
  });
}

export function completenessText(status: string, note: string): string {
  if (status === "complete") return note.trim() ? `结构完整：${note.trim()}` : "结构完整";
  if (status === "gaps") return note.trim() ? `有缺口，待补全：${note.trim()}` : "有缺口，待补全";
  return "尚未确认";
}

/* ---- 分析简化 v2(2026-11-29):逐节点的原因、怎么线上化与 CTO 的移交条件 ----
   规则与服务端同一份(backend/intake_store.go 的 intakeMissing、backend/intake.go 的 branchNodeKeys),改一处要同步另一处。 */

/** 全部问题节点按 node_key 去重(双计入只出现一次),按 线下 → 移动端 → 不互通 的顺序,带类别标签 */
export interface ProblemNode {
  node: NodeRef;
  /** 这个节点计入了哪几类(小标签用) */
  cats: IntakeLineKey[];
}

export function problemNodes(v: Pick<IntakeView, "asIs">): ProblemNode[] {
  const out: ProblemNode[] = [];
  const seen = new Map<string, ProblemNode>();
  for (const key of ["offline", "mobile", "interop"] as IntakeLineKey[]) {
    for (const node of nodesOf(v.asIs, key)) {
      const hit = seen.get(node.key);
      if (hit) {
        if (!hit.cats.includes(key)) hit.cats.push(key);
        continue;
      }
      const row: ProblemNode = { node, cats: [key] };
      seen.set(node.key, row);
      out.push(row);
    }
  }
  return out;
}

/** 要写原因的节点:线下组的每个节点 + 移动端组的每个节点,各写各的、不合并。
 *  既不互通又不支持移动端的节点只在移动端写(alsoInterop = 带不互通标签);只不互通的节点不写原因。 */
export function reasonRows(v: Pick<IntakeView, "asIs">): { node: NodeRef; line: "offline" | "mobile"; alsoInterop: boolean }[] {
  const interop = new Set(nodesOf(v.asIs, "interop").map((n) => n.key));
  const out: { node: NodeRef; line: "offline" | "mobile"; alsoInterop: boolean }[] = [];
  for (const node of nodesOf(v.asIs, "offline")) out.push({ node, line: "offline", alsoInterop: false });
  for (const node of nodesOf(v.asIs, "mobile")) out.push({ node, line: "mobile", alsoInterop: interop.has(node.key) });
  return out;
}

/** 逐节点的承接数据(原因 / 实施方式 / 交由):同一节点跨线只算一份,从任意一条线里取 */
export function nodePlanOf(v: Pick<IntakeView, "lines">, key: string): IntakeNode | undefined {
  for (const line of v.lines) {
    const hit = line.nodes.find((n) => n.key === key);
    if (hit) return hit;
  }
  return undefined;
}

/** 实施方式是节点属性:同一 node_key 跨线只写一行,读时任取一份 */
export const implOf = (v: Pick<IntakeView, "lines">, key: string): ImplMode | "" => nodePlanOf(v, key)?.impl ?? "";

/** 选了分行实施的节点标识(按问题节点的展示顺序去重) */
export function branchKeys(v: Pick<IntakeView, "asIs" | "lines">): string[] {
  return problemNodes(v)
    .filter((x) => implOf(v, x.node.key) === "branch")
    .map((x) => x.node.key);
}

/** 强制移交 CTO 的两种情形:诊断存在系统不互通节点,或有节点选了分行实施——命中任一即锁定,不可取消 */
export function ctoDemand(v: Pick<IntakeView, "asIs" | "lines">): { locked: boolean; interop: number; branch: number } {
  const interop = countOf(v.asIs, "interop");
  const branch = branchKeys(v).length;
  return { locked: interop > 0 || branch > 0, interop, branch };
}

/* ---- 补充说明按条填写(2026-12-14 起,选填):一行一件事,保存整组覆盖、空条丢弃;
   必填的是逐节点方案——每个问题节点一句「怎么线上化」。上限数与缺项判断都与服务端同一份
   (backend/intake.go 的 maxIntakeSummaryItems、backend/intake_store.go 的 intakeMissing),改一处要同步另一处。 ---- */

/** 一次保存的条数上限(与服务端同一数) */
export const MAX_SUMMARY_ITEMS = 30;

/** 逐节点方案的缺项:问题节点没写一句「怎么线上化」时,v.missing 里对应的那串字(与服务端同一串) */
export function planMissing(v: Pick<IntakeView, "asIs" | "lines">): string[] {
  return problemNodes(v)
    .filter((x) => !(nodePlanOf(v, x.node.key)?.plan ?? "").trim())
    .map((x) => `「${x.node.name}」怎么线上化`);
}

/** 逐节点结束日的缺项(台账模式提交分析时必填):问题节点没定结束日时,v.missing 里对应的那串字。
 *  与服务端同一份规则(backend/intake_store.go 的 intakeMissing,requireDue 分支),改一处要同步另一处。 */
export function dueMissing(v: Pick<IntakeView, "asIs" | "lines">): string[] {
  return problemNodes(v)
    .filter((x) => !(nodePlanOf(v, x.node.key)?.dueDate ?? "").trim())
    .map((x) => `「${x.node.name}」的结束日`);
}

/* ---- 台账模式的分析两步(2026-12-16 起):先原因分析(全部问题节点,含系统不互通),原因写齐才解锁实施方案。
   与服务端同一份规则(backend/intake_store.go 的 intakeMissing:不互通节点也给「的原因」),改一处要同步另一处。 ---- */

/** 台账模式的原因缺项:全部问题节点(线下 → 移动端 → 不互通,双计入只算一次)没写
 *  「之前是什么原因造成的」时,v.missing 里对应的那串字(与服务端同一串)。 */
export function ledgerReasonMissing(v: Pick<IntakeView, "asIs" | "lines">): string[] {
  return problemNodes(v)
    .filter((x) => !(nodePlanOf(v, x.node.key)?.reason ?? "").trim())
    .map((x) => `「${x.node.name}」的原因`);
}

/** 台账模式的实施方案缺项:怎么线上化 + 结束日,单独列出(原因没写齐时服务端会拒收实施方案字段,
 *  所以原因与实施方案的缺项要分开数、分开提示)。 */
export function ledgerImplMissing(v: Pick<IntakeView, "asIs" | "lines">): string[] {
  return problemNodes(v).flatMap((x) => {
    const p = nodePlanOf(v, x.node.key);
    const out: string[] = [];
    if (!(p?.plan ?? "").trim()) out.push(`「${x.node.name}」怎么线上化`);
    if (!(p?.dueDate ?? "").trim()) out.push(`「${x.node.name}」的结束日`);
    return out;
  });
}

/** 原因还没写齐时,第一个缺原因的节点(「去写原因」跳过去滚动聚焦用) */
export function firstReasonMissingNode(v: Pick<IntakeView, "asIs" | "lines">): ProblemNode | undefined {
  return problemNodes(v).find((x) => !(nodePlanOf(v, x.node.key)?.reason ?? "").trim());
}

/** CTO 逐节点分析的对象:不互通节点(衔接结论)+ 选了分行实施的节点(可行性结论) */
export function analysisTargets(v: Pick<IntakeView, "asIs" | "lines">): { interop: NodeRef[]; branch: NodeRef[] } {
  const branch = new Set(branchKeys(v));
  return {
    interop: nodesOf(v.asIs, "interop"),
    branch: problemNodes(v)
      .filter((x) => branch.has(x.node.key))
      .map((x) => x.node),
  };
}

/** 逐节点结论的草稿键:「kind:nodeKey」 */
export const analysisKey = (kind: AnalysisKind, nodeKey: string): string => `${kind}:${nodeKey}`;

/** 从这一轮里我已经给出的结论生成草稿(可以先存一部分,下次回来接着写) */
export function analysisDraftsFrom(v: Pick<IntakeView, "analyses">, userId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of v.analyses) {
    if (a.userId === userId) out[analysisKey(a.kind, a.nodeKey)] = a.conclusion;
  }
  return out;
}

/** 这些逐节点结论还不能通过的原因:没写齐的精确到节点。
 *  与服务端通过前的校验同一份规则(backend/intake_review.go 的 nodeAnalysisProblemTx)。 */
export function analysisProblems(targets: { interop: NodeRef[]; branch: NodeRef[] }, drafts: Record<string, string>): string[] {
  const out: string[] = [];
  for (const n of targets.interop) {
    if (!drafts[analysisKey("interop", n.key)]?.trim()) out.push(`「${nodeLabel(n)}」的衔接结论还没写`);
  }
  for (const n of targets.branch) {
    if (!drafts[analysisKey("branch", n.key)]?.trim()) out.push(`「${nodeLabel(n)}」的可行性结论还没写`);
  }
  return out;
}

/** 申请 CTO 协助现状的一句话 */
export function supportText(s: CtoSupport): string {
  switch (s.status) {
    case "requested":
      return `${s.requestedByName || "PM"} 已申请 CTO 协助，等待响应`;
    case "joined":
      return `${s.joinedByName || "CTO"} 正在协助`;
    default:
      return "未申请";
  }
}

export const isIntakeDone = (p: ProjectView): boolean => !p.intake || p.intake.phase === "done";

/** 项目当前正停在承接阶段(还没通过) */
export const inIntakeStage = (p: ProjectView): boolean =>
  p.status === "active" && !!p.intake && p.currentStage === p.intake.seq && p.intake.phase !== "done";

/** 直达项目的「承接」标签 */
export const intakeHref = (p: Pick<ProjectView, "id">): string => `/projects/${p.id}?tab=intake`;

/** 工作台里的当前用户;岗位决定在承接上的角色,与服务端 caps 同一口径 */
export interface IntakeActor {
  id: string;
  role: string;
  jobRole: string;
}

/** 需要我做的终审:PMO 岗位与管理员 */
export const needsMyFinal = (p: ProjectView, me: IntakeActor): boolean =>
  p.status === "active" && !!p.intake?.finalPending && (me.role === "admin" || me.jobRole === "viewer");

/** 需要我做的初级分析与指派:还没有 PM 的在途项目,PMO 岗位与管理员 */
export const needsMyTriage = (p: ProjectView, me: IntakeActor): boolean =>
  p.status === "active" && !p.hasPm && (me.role === "admin" || me.jobRole === "viewer");

/** 一条待决评审是不是技术可行性评估(是的话直达「承接」标签,而不是普通的评审页) */
export const isIntakeReview = (r: { projectId: string; stageSeq: number }, p: ProjectView | undefined): boolean =>
  !!p?.intake && p.intake.seq === r.stageSeq && p.intake.phase === "assess";

/** 承接阶段在等 PMO 终审:关卡已通过,但阶段状态在数据上仍是「评审中」(方案继续锁定到终审结束) */
export const awaitingFinal = (p: ProjectView) => p.status === "active" && !!p.intake?.finalPending;

/** 阶段状态的显示名:等终审的承接阶段说成「待终审」,不说「评审中」 */
export function stageStatusText(p: ProjectView, status: StageStatus): string {
  return status === "in_review" && awaitingFinal(p) ? "待终审" : STAGE_STATUS_LABEL[status];
}

/** 现在轮到我进「承接」里做什么:页头的主按钮与概览的引导共用。没有就是空串。
 *  次序按流程先后:初析指派 → PM 推进 → CTO 评估 → PMO 终审。 */
export function myIntakeAction(p: ProjectView): string {
  if (p.status !== "active" || !p.intake) return "";
  if (!p.hasPm) return p.can.assign ? (p.intake.triageDone || !p.can.triage ? "指派 PM" : "初级分析与指派") : "";
  if (!inIntakeStage(p)) return "";
  const cur = p.stages[p.currentStage - 1];
  if (cur?.status === "in_progress" && p.intake.phase === "advance" && p.can.manage) return "提交承接方案";
  // 等终审时阶段仍是「评审中」,但关卡已经通过,评审人没有可表决的东西
  if (cur?.status === "in_review" && !awaitingFinal(p)) {
    const reviewer = cur.reviewerRole === "cto" ? p.can.reviewCTO : cur.reviewerRole === "handler" ? p.can.reviewHandler : p.can.manage;
    if (reviewer) return "评估承接方案";
  }
  if (p.intake.finalPending && p.can.final) return "终审";
  return "";
}

/** 全池诊断:一组项目提交时诊断出的三类节点合计 */
export interface PoolDiagnosis {
  projects: number;
  offline: number;
  interop: number;
  mobile: number;
  /** 各类节点涉及多少条流程 */
  affected: Record<IntakeLineKey, number>;
}

export function poolDiagnosis(projects: ProjectView[]): PoolDiagnosis {
  const out: PoolDiagnosis = { projects: 0, offline: 0, interop: 0, mobile: 0, affected: { offline: 0, interop: 0, mobile: 0 } };
  for (const p of projects) {
    const s = p.intake;
    if (!s) continue;
    out.projects++;
    out.offline += s.offline;
    out.interop += s.interop;
    out.mobile += s.mobile;
    if (s.offline > 0) out.affected.offline++;
    if (s.interop > 0) out.affected.interop++;
    if (s.mobile > 0) out.affected.mobile++;
  }
  return out;
}

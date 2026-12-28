import { genId } from "@/lib/utils";

export type StepMode = "online" | "offline";

/** 经办方：部门 + 涉及人员（线下办理用） */
export interface Handler {
  department: string;
  staff: string[];
}

/** 会签方内部的子步骤（会签内部可能存在多步），与主步骤同样采集线上/线下属性 */
export interface SubStep {
  id: string;
  name: string;
  mode: StepMode;
  online: OnlineInfo;
  offline: OfflineInfo;
}

/** 会签方：部门 + 涉及人员 + 内部子步骤（各方并行、内部顺序执行） */
export interface CountersignParty {
  id: string;
  department: string;
  staff: string[];
  subSteps: SubStep[];
}

export interface OnlineInfo {
  systemName: string;
  /** 是否支持移动端：必选（null=未选择） */
  mobileSupported: boolean | null;
  /** 与前一线上节点的系统是否数据互通：相邻系统不同时必填（null=未填写）；
   *  上一步为会签时，比较对象是各方最后一个子步骤的系统 */
  dataInteroperable?: boolean | null;
}

export interface OfflineInfo {
  documents: string[];
  handlers: Handler[];
}

/** 管理员维护的线上系统库条目（前台表单下拉选择） */
export interface SystemOption {
  id: string;
  name: string;
}

/** 前置会签依赖：等待指定会签步骤（可选：仅某个会签方）通过后方可执行 */
export interface WaitFor {
  stepId: string;
  partyId?: string;
}

/**
 * 判断节点的一个情况：情况名 + 该情况下要走的步骤。
 * steps 可为空 = 这种情况直接走到判断节点后面的主线（不需要额外动作）。
 */
export interface FlowOption {
  id: string;
  label: string;
  steps: FlowStep[];
}

export interface FlowStep {
  id: string;
  name: string;
  mode: StepMode;
  countersign: boolean;
  online: OnlineInfo;
  offline: OfflineInfo;
  parties: CountersignParty[];
  waitFor: WaitFor | null;
  remark: string;
  /** 节点种类：缺省或 "step" 为普通步骤（存量数据没有这个字段，一律按普通步骤处理） */
  kind?: "step" | "decision";
  /** 判断节点的情况列表（仅 kind === "decision" 时有效；普通步骤不带这个字段） */
  options?: FlowOption[];
}

export interface AnalysisInfo {
  conclusion: string;
  value: string;
  complexity: string;
  priority: string;
  analyst: string;
  passedAt: string;
}

export interface FlowProcess {
  id: string;
  name: string;
  description: string;
  applicant: string;
  steps: FlowStep[];
  createdAt: string;
  updatedAt: string;
  /** 跟进体系(docs/followup-plan.md) */
  followStatus?: FollowStatus;
  assigneeId?: string;
  assigneeName?: string;
  dueDate?: string;
  stage?: number;
  analysis?: AnalysisInfo | null;
}

export type FollowStatus = "analyzing" | "unassigned" | "following" | "review" | "done" | "shelved";

/** 跟进动态(followup_events) */
export interface FollowEvent {
  id: string;
  processId: string;
  actorId: string;
  actorName: string;
  kind: "analyzed" | "assigned" | "status" | "stage" | "edited_form" | "edited_chart";
  detail?: Record<string, unknown>;
  createdAt: string;
}

/** 改造阶段名(0..5,与后端 stageNames 一致) */
export const STAGE_NAMES = ["未开始", "需求确认", "方案设计", "系统改造", "试运行", "验收"] as const;

export const FOLLOW_STATUS_LABEL: Record<FollowStatus, string> = {
  analyzing: "需求分析",
  unassigned: "待指派",
  following: "跟进中",
  review: "待验收",
  done: "已完成",
  shelved: "已搁置",
};

export function emptyHandler(): Handler {
  return { department: "", staff: [] };
}

export function emptySubStep(): SubStep {
  return {
    id: genId(),
    name: "",
    mode: "online",
    online: { systemName: "", mobileSupported: null },
    offline: { documents: [], handlers: [] },
  };
}

/** 旧数据兜底：缺省 mode/online/offline 的子步骤补默认值 */
export function normalizeSubStep(s: Partial<SubStep>): SubStep {
  return {
    id: s.id ?? genId(),
    name: s.name ?? "",
    mode: s.mode ?? "online",
    online: s.online ?? { systemName: "", mobileSupported: null },
    offline: s.offline ?? { documents: [], handlers: [] },
  };
}

export function emptyParty(): CountersignParty {
  return { id: genId(), department: "", staff: [], subSteps: [emptySubStep()] };
}

/** 旧数据（无 subSteps 字段）读取兜底 */
export function normalizeParty(p: Partial<CountersignParty>): CountersignParty {
  return {
    id: p.id ?? genId(),
    department: p.department ?? "",
    staff: p.staff ?? [],
    subSteps: (p.subSteps ?? [])
      .filter((s) => s && s.name)
      .map((s) => normalizeSubStep(s)),
  };
}

export function emptyStep(name = "", id = genId()): FlowStep {
  return {
    id,
    name,
    mode: "online",
    countersign: false,
    online: { systemName: "", mobileSupported: null },
    offline: { documents: [], handlers: [] },
    parties: [],
    waitFor: null,
    remark: "",
  };
}

/* ---- 判断节点(流程判断) ---- */

/** 是否判断节点:kind 缺省按普通步骤处理,旧数据语义不变 */
export function isDecision(s: FlowStep): boolean {
  return s.kind === "decision";
}

/** 判断节点的一个空情况 */
export function emptyOption(label = ""): FlowOption {
  return { id: genId(), label, steps: [] };
}

/**
 * 判断节点构造:先给「是 / 否」两个情况,常见二选一直接可用,需要更多情况再添加。
 * id 由调用方传入随机 id —— 首屏初始 state 不能含随机数(避免 hydration mismatch)。
 */
export function emptyDecision(id: string, name = ""): FlowStep {
  return {
    ...emptyStep(name, id),
    kind: "decision",
    options: [emptyOption("是"), emptyOption("否")],
  };
}

/** 分支内只允许普通步骤:嵌套的判断、会签、前置会签条件一律清掉(校验规则的归一化兜底) */
export function asPlainBranchStep(s: FlowStep): FlowStep {
  return {
    id: s.id,
    name: s.name ?? "",
    mode: s.mode === "offline" ? "offline" : "online",
    countersign: false,
    online: s.online ?? { systemName: "", mobileSupported: null },
    offline: s.offline ?? { documents: [], handlers: [] },
    parties: [],
    waitFor: null,
    remark: s.remark ?? "",
  };
}

/**
 * 判断节点归一化:清掉普通步骤/会签专属的线上线下、会签与前置会签配置(判断节点没有这些属性),
 * 情况列表兜底,分支内步骤降级为普通步骤。读取旧数据或后端透传的脏字段时使用。
 */
export function normalizeDecision(s: Partial<FlowStep>): FlowStep {
  return {
    id: s.id ?? genId(),
    name: s.name ?? "",
    mode: "online",
    countersign: false,
    online: { systemName: "", mobileSupported: null },
    offline: { documents: [], handlers: [] },
    parties: [],
    waitFor: null,
    remark: s.remark ?? "",
    kind: "decision",
    options: (s.options ?? []).map((o) => ({
      id: o?.id || genId(),
      label: o?.label ?? "",
      steps: (o?.steps ?? []).map(asPlainBranchStep),
    })),
  };
}

/** 全部步骤数(含判断节点分支内的步骤) */
export function countAllSteps(steps: FlowStep[]): number {
  return steps.reduce(
    (n, s) => n + (isDecision(s) ? (s.options ?? []).reduce((m, o) => m + o.steps.length, 0) : 0),
    steps.length,
  );
}

export function emptyProcess(): { name: string; description: string; applicant: string; steps: FlowStep[] } {
  return {
    name: "",
    description: "",
    applicant: "",
    // 首屏初始步骤用固定 id，保证 SSR 与 CSR 一致（后续新增步骤仅在客户端生成随机 id）
    steps: [emptyStep("", "step-initial")],
  };
}

/* ============================================================
   端到端流程管理(docs/process-management-architecture.md)
   ============================================================ */

/**
 * 全局岗位。显示名一律用英文缩写(lib/labels.ts):CTO、PM 项目经理、BH 业务经办、TH 科技经办、PMO 项目管理办公室。
 * 存储代码沿用历史取值,所以代码与缩写并非字面对应。
 */
export type JobRole = "cto" | "pm" | "handler" | "dev" | "viewer";

/** 项目角色(按项目授予;CTO 是全局岗位,不在此列):PM、BH、TH、PMO */
export type ProjectRole = "pm" | "handler" | "dev" | "viewer";

export interface FlowMetrics {
  steps: number;
  onlineSteps: number;
  offlineSteps: number;
  /** 线下步骤 / 全部步骤 */
  offlineShare: number;
  /** 线上↔线下衔接数 + 相邻线上步骤系统不互通数(与流程图虚线同口径) */
  breakpoints: number;
  systems: number;
  mobileSteps: number;
  /** 支持移动端的线上步骤 / 全部线上步骤 */
  mobileShare: number;
  countersigns: number;
}

export type ProjectStatus = "active" | "on_hold" | "cancelled" | "done";
export type StageStatus = "pending" | "in_progress" | "in_review" | "approved" | "skipped";
export type Priority = "high" | "medium" | "low";
export type Health = "on_track" | "at_risk" | "off_track";

export interface Project {
  id: string;
  processId: string;
  name: string;
  status: ProjectStatus;
  currentStage: number;
  priority: Priority;
  value: string;
  complexity: string;
  analysis: Record<string, unknown> | null;
  health: Health;
  dueDate: string;
  startedAt: string | null;
  completedAt: string | null;
  /** 乐观并发版本号(每次项目级写操作 +1) */
  version: number;
  /** 提交人的用户 ID;匿名时代提交的存量项目为空串(工作台「我提交的」按此过滤) */
  createdBy: string;
  /** 提交这条流程的人的显示名;解析不出账号时为空串 */
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  /** ---- 需求承接 ---- */
  /** 主负责 PM 的用户 ID;为空时取最早到岗的 PM */
  leadPmId: string;
  /** PMO 完成初级分析的时间 */
  triageDoneAt: string | null;
  /** "" | pending:技术可行性评估已通过,正在等 PMO 终审 */
  finalStatus: string;
  /** ---- 完成核准:申请后在 PMO 处形成待办,核准通过才标记完成 ---- */
  /** "" | pending | approved */
  completionStatus: string;
  /** 发起完成申请的时间 */
  completionRequestedAt: string | null;
  /** 发起人的用户 ID */
  completionRequestedBy: string;
  /** 申请时附的说明 */
  completionNote: string;
}

/** 申请 CTO 协助的现状 */
export interface CtoSupport {
  status: "none" | "requested" | "joined";
  reason: string;
  requestedById: string;
  requestedByName: string;
  requestedAt: string | null;
  joinedById: string;
  joinedByName: string;
  joinedAt: string | null;
}

export interface StageView {
  seq: number;
  key: string;
  name: string;
  status: StageStatus;
  gate: string;
  reviewerRole: "cto" | "handler" | "";
  mode: "all" | "any" | "";
  enteredAt: string | null;
  exitedAt: string | null;
  dueDate: string;
  rounds: number;
}

export interface MemberView {
  userId: string;
  username: string;
  displayName: string;
  role: ProjectRole;
}

export interface GateReviewer {
  userId: string;
  username: string;
  displayName: string;
  role: string;
  decision: "pending" | "approve" | "reject";
  comment: string;
  decidedAt: string | null;
}

export interface GateReview {
  id: string;
  projectId: string;
  stageSeq: number;
  round: number;
  status: "pending" | "approved" | "rejected" | "withdrawn";
  summary: string;
  submittedByName: string;
  submittedAt: string;
  decidedAt: string | null;
  mode: "all" | "any" | "";
  reviewerRole: "cto" | "handler" | "";
  reviewers: GateReviewer[];
}

export interface PendingReview extends GateReview {
  projectName: string;
  priority: Priority;
  waitingDays: number;
}

export interface ItemStats {
  total: number;
  done: number;
  overdue: number;
  blocked: number;
  openRequired: number;
  /** 未完成的必交付物标题 */
  missing: string[];
}

export interface HandlerHint {
  raw: string;
  userId: string;
  displayName: string;
  matched: boolean;
}

/** 当前用户在该项目里的能力(服务端仍然逐请求校验,这里只做显隐) */
export interface ProjectCaps {
  view: boolean;
  manage: boolean;
  /** 修改流程定义(表单与流程图):管理员、CTO,以及项目里的 PM、BH、TH */
  editFlow: boolean;
  /** 确认流程图没问题(台账项目、还没确认时):PM 一方与管理员 */
  confirmChart?: boolean;
  /** 指派 / 更换 PM:PMO 岗位与管理员 */
  assign: boolean;
  /** 分配 BH(业务经办):管理员、PM */
  assignHandler: boolean;
  /** 分配 TH(科技经办):管理员、CTO */
  assignDev: boolean;
  /** 添加 PMO 成员:管理员 */
  assignViewer: boolean;
  skip: boolean;
  comment: boolean;
  createItem: boolean;
  reviewCTO: boolean;
  reviewHandler: boolean;
  /** 需求承接的初级分析:PMO 岗位与管理员 */
  triage: boolean;
  /** 需求承接的终审:PMO 岗位与管理员 */
  final: boolean;
  /** 把整个项目交给一位 BH 管理:项目 PM、CTO 与管理员 */
  transfer: boolean;
  /** 收回交给 BH 的管理:同一批人 */
  takeBack: boolean;
  isPM: boolean;
  isHandler: boolean;
  /** 我是项目被交给管理的 BH:在本项目里与 PM 同权 */
  isManager: boolean;
  isCTO: boolean;
  /** 岗位为 PMO(项目管理办公室) */
  isPMO: boolean;
  isAdmin: boolean;
}

export interface ProjectView extends Project {
  /** 流程图是否已确认:台账项目由 PM 确认过(或存量项目已写过原因);确认后流程图锁定,分析以它为准。非台账项目恒为 true */
  chartConfirmed: boolean;
  /** 待谁处理:pmo(待 PMO 初析、指派或终审) | admin(待指派) | pm | cto | handler | "" */
  pendingOn: "pmo" | "admin" | "pm" | "cto" | "handler" | "";
  applicant: string;
  countersignN: number;
  hasPm: boolean;
  leadPmName: string;
  /** 整个项目交给哪位 BH 管理;"" = 没有交付,PM 保留全权 */
  managerId: string;
  managerName: string;
  /** 完成申请发起人的显示名(能解析到才带) */
  completionRequestedByName?: string;
  stages: StageView[];
  members: MemberView[];
  /** 当前阶段最新一轮评审(无则 null) */
  review: GateReview | null;
  stats: ItemStats;
  handlerHints: HandlerHint[];
  metrics: FlowMetrics;
  /** 需求承接的摘要;项目的第一个阶段不是承接阶段时为 null(完整内容见 IntakeView) */
  intake: IntakeSummary | null;
  /** 申请 CTO 协助的现状 */
  ctoSupport: CtoSupport;
  /** 推进摘要:一句话说明 + 几件没做完(列表接口带 brief;详情接口带完整 Progress) */
  progress: Progress;
  can: ProjectCaps;
}

/* ============================================================
   节点台账(2026-12-16 流程重设计):台账模式的项目没有任何阶段与关卡,
   推进以问题节点为单位;进度由系统按节点状态自动汇总,没有人工汇报。
   接口与状态机在 backend/ledger.go / ledger_http.go / ledger_store.go,改一处要同步另一处。
   ============================================================ */

/** 台账项目的大状态:分析(待初析 / 待指派 / PM 分析中 / CTO 评估中)→ 推进中 → 待 PMO 确认 → 已完成 */
export type LedgerPhase = "intake" | "running" | "confirm" | "done";

/** 台账节点的状态取值(总行 4 个 / 分行 6 个 / 暂不上线) */
export type LedgerNodeState =
  | "pending_start" // 总行 · 待启动(不计时)
  | "running" // 总行 · 推进中
  | "resolved" // 总行 · 已解决待确认(PM 确认后关闭)
  | "closed" // 总行 · 已关闭(终点)
  | "pending_dev" // 分行 · 待开发(不计时)
  | "developing" // 分行 · 开发中
  | "handed_test" // 分行 · 已移交测试(PM 确认测试状态)
  | "testing" // 分行 · 测试中
  | "ready_online" // 分行 · 测试通过待上线
  | "online" // 分行 · 已上线(终点)
  | "paused_online"; // 分行 · 暂不上线(最终确认时由 PMO 判断)

/** 结束日分级(系统算好,前端只显示) */
export type LedgerGrade = "normal" | "due_soon" | "overdue_1" | "overdue_2" | "overdue_3" | "not_started" | "none";

/** 一个节点的状态 / 结束日改动记录(来自 events 时间线,新到旧) */
export interface LedgerHistoryItem {
  kind: string; // node_state_changed | node_due_changed
  at: string;
  by: string;
  from?: string;
  to?: string;
  note?: string;
}

/** 台账里的一个问题节点(GET /api/projects/{id}/ledger 的 nodes[] 一项) */
export interface LedgerNode {
  /** 这个节点第一次出现的推进线(offline | interop | mobile) */
  line: IntakeLineKey;
  lineTitle: string;
  nodeKey: string;
  name: string;
  /** 主步骤序号(1 起) */
  step: number;
  path?: string;
  system?: string;
  from?: string;
  impl: "hq" | "branch";
  implLabel: string;
  state: LedgerNodeState | "";
  stateLabel: string;
  stateNote: string;
  stateAt: string | null;
  stateByName: string;
  /** 负责人:总行节点是项目里的一位 BH(空 = PM 兼管);分行节点恒为空(负责人是 CTO 岗位) */
  ownerId: string;
  ownerName: string;
  ownerIsPm: boolean;
  ownerIsCto: boolean;
  dueDate: string;
  grade: LedgerGrade;
  gradeLabel: string;
  overdueDays: number;
  remainDays: number;
  /** 这个状态是否按结束日计时(在办) */
  timed: boolean;
  reason: string;
  plan: string;
  /** 现在等谁(显示名或岗位名;没有要等的人为空) */
  waitingOn: string;
  waitingOnId: string;
  /** 当前登录人能不能改状态 / 改结束日(服务端逐请求校验,这里只做显隐) */
  can: { state: boolean; due: boolean };
  /** 当前允许改到的目标状态(can.state 时才有值) */
  transitions: LedgerNodeState[];
  history: LedgerHistoryItem[];
}

/** 台账摘要:进度由系统按节点状态自动汇总(没有人工填写) */
export interface LedgerSummary {
  total: number;
  done: number;
  running: number;
  notStart: number;
  hqLeft: number;
  branchLeft: number;
  offlineLeft: number;
  interopLeft: number;
  mobileLeft: number;
  dueSoon: number;
  overdue1: number;
  overdue2: number;
  overdue3: number;
  maxOverdueDays: number;
  awaitingPm: number;
}

/** 台账完整视图(GET /api/projects/{id}/ledger);存量项目 404 = 不是台账模式 */
export interface LedgerView {
  phase: LedgerPhase;
  projectName: string;
  /** 项目目标完成日(改节点结束日的边界) */
  projectDue: string;
  status: ProjectStatus;
  completionStatus: string;
  summary: LedgerSummary;
  nodes: LedgerNode[];
  can: { manage: boolean; confirm: boolean; viewOnly: boolean };
}

/* ============================================================
   需求承接(流程收集完成之后、改造实施之前)
   收集完成 → PMO 初级分析 → 指派 PM → PM 按优先级推进 → CTO 技术可行性评估 → PMO 终审
   ============================================================ */

/** 承接所处环节;running / confirm 是台账模式特有(分析提交后进入推进中,全部节点处理完待 PMO 确认);
 *  verify / motion 是新流程特有(2026-12-25 起:PM 核实流程 → 分线,优化线停在 motion) */
export type IntakePhase = "triage" | "assign" | "verify" | "advance" | "assess" | "final" | "done" | "running" | "confirm" | "motion";

/** 三条推进线;数组顺序即解决顺序 */
export type IntakeLineKey = "offline" | "interop" | "mobile";

/** 节点的处理状态(2026-11-29 精简后只保留存量,界面不再写) */
export type PlanStatus = "pending" | "planned" | "na";

/** 节点的实施方式:总行统一实施,或分行各自实施(选分行的必须移交 CTO) */
export type ImplMode = "hq" | "branch";

/** CTO 逐节点结论的两类 */
export type AnalysisKind = "interop" | "branch";

/** 评审人对技术点的结论 */
export type Verdict = "feasible" | "conditional" | "infeasible";

/** PMO 终审结论 */
export type FinalDecision = "passed" | "passed_with_notes" | "returned";

/** 自动诊断出的一个节点。key 是稳定标识,逐节点的处理状态按它关联 */
export interface NodeRef {
  key: string;
  /** 主步骤序号(1 起) */
  step: number;
  name: string;
  /** 会签子步骤所在的会签方 */
  path?: string;
  /** 线上节点所在的系统 */
  system?: string;
  /** 系统不互通:上一步(或会签各方)的系统 */
  from?: string;
}

/** 一组步骤的三类节点诊断。同一节点可能同时出现在两类里 */
export interface Diagnosis {
  steps: number;
  onlineSteps: number;
  /** 办理方式为「线下办理」的节点 */
  offline: NodeRef[];
  /** 与上一步系统不同、且标注了「数据不互通」的节点 */
  interop: NodeRef[];
  /** 线上办理、但不支持移动端的节点 */
  mobile: NodeRef[];
}

/** 项目列表里的承接摘要 */
export interface IntakeSummary {
  /** 承接阶段已过去却没有做过任何承接动作（上线前就立项的项目，或该阶段被跳过）：不展示「承接完成」 */
  legacy?: boolean;
  phase: IntakePhase;
  seq: number;
  triageDone: boolean;
  finalPending: boolean;
  /** 提交时诊断出的三类节点数 */
  offline: number;
  interop: number;
  mobile: number;
}

export interface IntakeNode extends NodeRef {
  status: PlanStatus;
  note: string;
  /** v2:这个节点为什么是线下 / 不支持移动端;实施方式与被交由的经办(按 node_key 跨线同一份) */
  reason: string;
  impl: ImplMode | "";
  /** v2:这个节点怎么线上化(一句);空串 = 还没写,提交前每个问题节点都要写 */
  plan: string;
  /** 交由别人写时约定的「几号前写完」;"YYYY-MM-DD" 或空(选填) */
  dueDate?: string;
  assigneeId: string;
  assigneeName: string;
  /** 台账负责人:交给 BH 接管的节点(总行或分行)= 接管人,有权改状态;没接管的总行节点是项目里的一位 BH(空 = PM 兼管);没接管的分行节点归 CTO,恒为空 */
  ownerId?: string;
  ownerName?: string;
  updatedByName: string;
  updatedAt: string | null;
}

/** 一条推进线:自动诊断出的节点、原因、解决方案与负责人 */
export interface IntakeLine {
  key: IntakeLineKey;
  reason: string;
  solution: string;
  ownerId: string;
  ownerName: string;
  updatedByName: string;
  updatedAt: string | null;
  nodes: IntakeNode[];
  /** 当前工作副本里仍未消除的节点数(流程定义被修改后,用来和提交时对比) */
  remaining: number;
}

export interface IntakeAssessment {
  userId: string;
  userName: string;
  verdict: Verdict;
  note: string;
  decidedAt: string;
}

/** 送 CTO 评估的技术点(机制已退场;存量项目收进只读历史) */
export interface IntakePoint {
  id: string;
  line: IntakeLineKey | "";
  title: string;
  note: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  /** 最近一轮评审里各位评审人的结论 */
  assessments: IntakeAssessment[];
  /** 复评(第 2 轮起)时上一轮里各位评审人的结论:没变过的技术点可以直接沿用 */
  prevAssessments?: IntakeAssessment[];
}

/** CTO 对一个节点的分析结论:系统不互通节点给衔接结论,分行实施的节点给可行性结论 */
export interface NodeAnalysis {
  kind: AnalysisKind;
  nodeKey: string;
  userId: string;
  userName: string;
  conclusion: string;
  decidedAt: string;
}

/** PMO 终审的一次结论 */
export interface IntakeFinal {
  id: string;
  reviewId: string;
  round: number;
  decision: FinalDecision;
  note: string;
  decidedByName: string;
  decidedAt: string;
}

/** 当前登录人在承接里能做什么(服务端逐请求校验,这里只做显隐) */
export interface IntakeCaps {
  /** 现在就能做初级分析(还没指派 PM) */
  triage: boolean;
  assign: boolean;
  /** 能改承接方案的全部内容 */
  edit: boolean;
  /** 是某几条推进线的负责人,能改自己那几条 */
  editLines: boolean;
  requestCto: boolean;
  /** CTO:可以响应正在等待的协助申请 */
  joinCto: boolean;
  /** 现在就能给技术点下结论并表决 */
  assess: boolean;
  /** 现在就能终审 */
  final: boolean;
  manage: boolean;
}

/** 承接的完整视图 */
export interface IntakeView {
  /** 承接阶段已过去却没有做过任何承接动作,见 IntakeSummary.legacy */
  legacy?: boolean;
  phase: IntakePhase;
  seq: number;
  stageName: string;
  gate: string;
  reviewerRole: "cto" | "handler" | "";
  mode: "all" | "any" | "";
  /** 最近一轮评审 */
  reviewId: string;
  round: number;
  reviewStatus: string;
  triageDoneAt: string | null;
  triageByName: string;
  leadPmId: string;
  leadPmName: string;
  finalPending: boolean;
  /** 提交时的诊断(推进与评估的工作清单) */
  asIs: Diagnosis;
  /** 当前工作副本的诊断(流程定义被修改后用来对比) */
  current: Diagnosis;
  /** 流程是否完整:complete | gaps | ""(尚未确认) */
  completeness: string;
  completenessNote: string;
  /** 补充说明(选填):逐节点方案写不下的整体想法;没有也不算缺项 */
  summary: string;
  summaryItems: string[];
  lines: IntakeLine[];
  points: IntakePoint[];
  /** 最近一轮评审里各位评审人的逐节点结论(跳过 CTO 的路径没有) */
  analyses: NodeAnalysis[];
  /** 历次终审结论,新到旧 */
  finals: IntakeFinal[];
  ctoSupport: CtoSupport;
  /** 提交评估前还差什么(与服务端提交时的校验同一份规则;台账模式下不互通节点也给「的原因」) */
  missing: string[];
  /** 当前登录人是哪几条推进线的负责人 */
  ownLines: IntakeLineKey[];
  can: IntakeCaps;
  /** ---- 台账模式的分析两步(2026-12-16 起服务端返回;存量项目没有这些字段,界面照旧) ----
   *  确定推进后先做原因分析(全部问题节点,含系统不互通),原因写齐后才解锁实施方案的录入。 */
  /** 现在在哪一步:reason = 还在原因分析;plan = 原因已齐,可录入实施方案 */
  analysisStep?: "reason" | "plan";
  /** 原因是否全部写齐(全部问题节点,含系统不互通) */
  reasonsComplete?: boolean;
  /** 还没写原因的节点数 */
  reasonsLeft?: number;
  /** ---- 新流程(2026-12-25 起):PM 核实流程并分线;老项目(含老台账模式)没有这些字段,界面照旧 ---- */
  /** 新流程项目:PM 接手后先核实流程、标分行自定义节点,再定走科技经办还是流程优化 */
  newFlow?: boolean;
  /** PM 核实的结论与已标节点(还没判断时 decided = false,chartConfirmed 也是 false) */
  branch?: IntakeBranch;
  /** ---- 新流程 · 后端补充字段(2026-12 底实现中;取不到时前端按未核对 / 本地推算兜底) ---- */
  /** 核实环节:PM 是否已确认「流程图和实际办业务的步骤一致」。PM 改了流程图后端会把它翻回 false */
  chartChecked?: boolean;
  /** 还没写「怎么线上化」的问题节点数(按节点数;取不到时用 missing 里的「怎么线上化」条数推算) */
  nodesLeft?: number;
  /** 还没写原因的问题节点数(按节点数;取不到时用本地算法推算) */
  reasonNodesLeft?: number;
}

/* ---- 新流程:PM 核实 → 分线 →(custom)科技经办线 / (motion)流程优化线 ---- */

/** 分线的两条线:custom = 含分行自定义节点,整条按分行实施、移交科技经办;motion = 流程优化,去另一个系统提动议 */
export type IntakeBranchValue = "custom" | "motion";

/** PM 核实的结论(GET /api/projects/{id}/intake 的 branch) */
export interface IntakeBranch {
  /** 是否已经定线 */
  decided: boolean;
  /** 定在哪条线;还没判断为 null */
  value: IntakeBranchValue | null;
  /** 还能不能(改)线:分析提交之前 PM 与 PMO 都可以 */
  canDecide: boolean;
  /** 现在能不能改流程图(后端按阶段给:核实的定线之前、初步分析与评估中、动议上报完成之前;取不到时前端按阶段与身份兜底) */
  canEditChart?: boolean;
  /** 已标的分行自定义节点与原因(custom);改走 motion 时必须为空。
   *  库里只存键;name 是后端读取时按流程图填的(键在当前图上找不到就为空,前端显示兜底) */
  customNodes: { key: string; reason: string; name?: string; byName?: string; at?: string }[];
}

/** 动议进度的三种状态:已提交 → 优化中 → 已完成 */
export type MotionStatus = "submitted" | "in_progress" | "done";

/** 动议进度的一条上报记录 */
export interface MotionUpdate {
  id: string;
  status: MotionStatus;
  statusLabel: string;
  /** 上报时附的一句说明 */
  note: string;
  at: string;
  by: string;
}

/** 流程优化动议(GET /api/projects/{id}/motion;非优化线项目 404) */
export interface MotionView {
  /** 还没登记动议时为 null */
  motion: null | {
    name: string;
    submitter: string;
    submittedAt: string;
    status: MotionStatus;
    statusLabel: string;
    updatedAt: string;
    /** 全部上报记录 */
    updates: MotionUpdate[];
    /** 距最近一次上报过了几天 */
    daysSinceUpdate: number;
    /** 超过 7 天没新进度 */
    stale: boolean;
  };
  /** 登记 / 上报的权限(PM 一方;PMO 与其他角色只读) */
  can: { edit: boolean; report: boolean };
  /** 已作废的动议(改了流程图之后原动议作废;后端 2026-12 底起返回,取不到按没有处理) */
  voided?: {
    name: string;
    submitter?: string;
    submittedAt?: string;
    /** 作废时间 */
    voidedAt?: string;
    /** 作废原因(如「因修改流程图」) */
    voidedReason?: string;
  }[];
}

/* ============================================================
   推进监控(progress):每个项目、每个人此刻"要做什么"。
   状态只有五种说法(见 lib/labels.ts 的 PROGRESS_LABEL),全部是大白话;
   每行的话(progress.reason / unit.title)由服务端生成,前端不拼术语。
   ============================================================ */

/** 一个项目的推进状态:顺利 / 在等别人 / 没动静 / 已超期 / 卡住了 */
export type ProgressState = "ok" | "wait" | "stall" | "late" | "block";

/** 一件待办属于哪类:某一步的原因、整体方案、技术支持、工作项、关卡、台账节点、PMO 最终确认…… */
export type ProgressUnitKind = "node" | "impl" | "summary" | "support" | "item" | "review" | "final" | "ledger" | "confirm";

/** 对这一件待办,界面上唯一的那颗按钮该做什么;"" = 不放按钮 */
export type ProgressUnitAction = "write" | "remind" | "takeover" | "confirm" | "view" | "";

/** 一件还没做完(或刚做完)的事 */
export interface ProgressUnit {
  key: string;
  kind: ProgressUnitKind;
  /** 所属的线(如 offline / mobile);节点类才有 */
  line: string;
  /** 节点标识(节点类才有) */
  nodeKey: string;
  /** 界面上直接显示的一句:「「某某」的原因」「整体方案」 */
  title: string;
  /** 分组名(服务端的口径,界面不直接显示) */
  group: string;
  ownerId: string;
  ownerName: string;
  /** 五种状态 + todo(还没做)/ done(已完成) */
  state: ProgressState | "todo" | "done";
  /** 已经几天了(等待 / 没写 / 超期,按状态取义) */
  days: number;
  /** "YYYY-MM-DD" 或 "" */
  dueDate: string;
  done: boolean;
  /** 是不是当前登录人自己的事 */
  mine: boolean;
  action: ProgressUnitAction;
}

/** 项目列表里的推进摘要(GET /api/projects 每项带) */
export interface ProgressBrief {
  state: ProgressState;
  /** 直接给人看的一句:「还有 4 条原因和整体方案没写」 */
  reason: string;
  /** 已经几天没有进展(今天有进展为 0) */
  stalledDays: number;
  /** 在等别人:等得最久的那件已经几天(没有在等的为 0) */
  waitDays: number;
  /** 已超期:晚得最久的那件晚了几天(没有超期的为 0) */
  lateDays: number;
  /** 还差几件 / 在等别人几件 / 要你自己写几件 / 已完成几件 */
  todo: number;
  waiting: number;
  mine: number;
  done: number;
}

/** 项目详情里的推进全貌(GET /api/projects/{id} 带) */
export interface Progress extends ProgressBrief {
  expectedDays: number;
  /** 要留意的在前,done 在最后;永远为数组 */
  units: ProgressUnit[];
}

/** 当前登录人该做、还没做完的事,跨全部在途项目(GET /api/me/progress) */
export interface MyProgressGroup {
  projectId: string;
  projectName: string;
  leadPmName: string;
  /** 第几步 / 共几步 */
  stageNo: number;
  stageCount: number;
  stageName: string;
  units: ProgressUnit[];
}

export type ItemType = "task" | "deliverable" | "issue" | "risk" | "change";
export type ItemStatus = "todo" | "in_progress" | "blocked" | "in_review" | "done" | "cancelled";

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface ItemLink {
  toId: string;
  toTitle: string;
  toStatus: ItemStatus;
  kind: "blocks" | "relates";
  /** out = 我指向别人;in = 别人指向我 */
  direction?: "in" | "out";
}

export interface WorkItem {
  id: string;
  projectId: string;
  projectName: string;
  stageSeq: number;
  type: ItemType;
  title: string;
  body: string;
  status: ItemStatus;
  priority: Priority;
  assigneeId: string;
  assigneeName: string;
  assigneeDisplayName: string;
  parentId: string;
  dueDate: string;
  blockReason: string;
  labels: string[];
  checklist: ChecklistItem[];
  required: boolean;
  doneAt: string | null;
  children?: WorkItem[];
  links?: ItemLink[];
  /** 创建人用户 ID */
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface ProjectComment {
  id: string;
  projectId: string;
  itemId: string;
  itemTitle: string;
  reviewId: string;
  kind: "comment" | "update";
  body: string;
  /** 简报:本期进展 + 备注;旧简报是固定四栏(progress + next/risks/help),展示与导出时拼进「备注」 */
  structured: { progress?: string; note?: string; next?: string; risks?: string; help?: string } | null;
  mentions: string[];
  authorId: string;
  authorName: string;
  authorDisplayName: string;
  createdAt: string;
}

export interface ProcessVersion {
  id: string;
  processId: string;
  projectId: string;
  version: number;
  kind: "as_is" | "to_be" | "published";
  steps?: FlowStep[];
  metrics: FlowMetrics;
  note: string;
  createdByName: string;
  createdAt: string;
}

export interface ProjectEvent {
  id: number;
  projectId: string;
  scope: string;
  targetId: string;
  actorName: string;
  kind: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface NotificationItem {
  id: string;
  kind: string;
  projectId: string;
  itemId: string;
  reviewId: string;
  title: string;
  readAt: string | null;
  createdAt: string;
}

export interface OverviewTrend {
  /** YYYY-MM */
  month: string;
  collected: number;
  done: number;
}

export interface OverviewLoad {
  userId: string;
  name: string;
  active: number;
  overdue: number;
  blocked: number;
}

export interface OverviewCount {
  name: string;
  count: number;
}

export interface OverviewEvent {
  id: number;
  projectId: string;
  projectName: string;
  actor: string;
  kind: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

/** 数据大屏上的需求承接:全池诊断(已立项流程的三类节点合计)与承接环节上的积压 */
export interface IntakeOverview {
  /** 第一个阶段是承接阶段的已立项流程数 */
  projects: number;
  offline: number;
  interop: number;
  mobile: number;
  /** 有这类节点的流程数 */
  offlineAffected: number;
  interopAffected: number;
  mobileAffected: number;
  /** 待 PMO 初级分析或指派 PM 的在途项目 */
  triage: number;
  /** 技术可行性评估已通过、等 PMO 终审的在途项目 */
  final: number;
}

/** 数据大屏 · 项目推进情况(?full=1 时的三块聚合) */
export interface OverviewProgress {
  /** 好几天没动的项目数 */
  stalled: number;
  /** 已经晚了的项目数 */
  late: number;
  /** 最久没动的那个已经几天 */
  longestStalledDays: number;
  /** 每一步平均花几天;hot = 比平时慢(界面上用黄色点出) */
  stageDays: { key: string; name: string; avgDays: number; expectedDays: number; hot: boolean }[];
  /** 现在大家在等谁:等了这个人几件事、几天 */
  waitingOn: { userId: string; name: string; role: string; days: number; units: number }[];
}

export interface Overview {
  collected: number;
  monthlyNew: number;
  active: number;
  onHold: number;
  cancelled: number;
  done: number;
  /** 本月完成的项目数 */
  monthlyDone: number;
  /** 各阶段在途项目数(与 stageKeys / stageNames 一一对应;第一个阶段拆成「待立项」与「已立项 · 分析中」两格,下标 0、1) */
  byStage: number[];
  /** 阶段标识:后台改过模板(改名、增减阶段)后,新旧项目的同一阶段按它归并 */
  stageKeys: string[];
  /** 阶段名称取当前模板 */
  stageNames: string[];
  pendingReviews: number;
  reviewWaitDays: number;
  overdueItems: number;
  blockedItems: number;
  /** 当前阶段已过截止日的在途项目数 */
  overdueStages: number;
  byHealth: Record<Health, number>;
  /** 兼容旧大屏 */
  following: number;
  /** 以下维度只在 ?full=1 时返回(数据大屏用),基础接口里为 null */
  onTimeRate: number | null;
  avgCycleDays: number | null;
  trend: OverviewTrend[] | null;
  pmLoad: OverviewLoad[] | null;
  departmentTop: OverviewCount[] | null;
  systemTop: OverviewCount[] | null;
  /** 只在 ?full=1 时返回:需求承接的全池诊断与积压 */
  intake: IntakeOverview | null;
  /** 只在 ?full=1 时返回:项目推进情况(没动静 / 已超期 / 每步平均几天 / 在等谁) */
  progress: OverviewProgress | null;
  recentEvents: OverviewEvent[] | null;
}

/** 阶段模板的一个阶段:后台可改,项目建立时把当时的模板快照进项目 */
export interface StageTemplate {
  seq: number;
  /** 阶段标识,不可改;design = 通过时留存 To-Be 基线,accept = 通过时留存已发布版本且通过后才可标记项目完成 */
  key: string;
  name: string;
  /** 出口关卡名;空 = 无门禁 */
  gate: string;
  reviewerRole: "cto" | "handler" | "";
  /** all = 会签;any = 或签 */
  mode: "all" | "any" | "";
  /** 必交付物:未完成不能提交评审 */
  required: string[];
  /** 流程提交后自动生成的默认任务 */
  tasks: string[];
  /** 这一步一般要几天(1–365):用来算阶段截止日;过半还没动静会提醒 PM */
  expectedDays: number;
}

export type ChannelKind = "wecom" | "dingtalk" | "feishu" | "email";

/** 外部通知渠道(Webhook 地址与口令是凭据,接口只返回脱敏值) */
export interface NotifyChannel {
  id: string;
  name: string;
  kind: ChannelKind;
  /** 查询参数已打码;传回修改接口表示"不改" */
  webhook: string;
  secretSet: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPassSet: boolean;
  smtpFrom: string;
  recipients: string;
  /** 转发的通知类型 */
  kinds: string[];
  enabled: boolean;
  lastError: string;
  lastSentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NotifyChannelList {
  list: NotifyChannel[];
  /** 全部可转发的通知类型 */
  kinds: { kind: string; label: string }[];
  /** 新渠道的默认转发范围 */
  defaultKinds: string[];
}

/** 新建 / 修改渠道的请求体;没写的字段保持不变 */
export interface NotifyChannelInput {
  name?: string;
  kind?: ChannelKind;
  webhook?: string;
  secret?: string;
  clearSecret?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPass?: string;
  clearPass?: boolean;
  smtpFrom?: string;
  recipients?: string;
  kinds?: string[];
  enabled?: boolean;
}

/** 用户目录里的一个人(登录可见,不含系统角色) */
export interface UserDir {
  id: string;
  username: string;
  displayName: string;
  department: string;
  jobRole: JobRole;
}

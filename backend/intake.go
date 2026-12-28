package main

import (
	"encoding/json"
	"strings"
	"time"
)

// ---- 需求承接(intake):流程收集完成之后、改造实施之前的承接闭环 ----
//
//	收集完成 → PMO 初级分析 → 指派 PM(一名或多名) → PM 按优先级推进
//	          → CTO 技术可行性评估 → PMO 终审 → 进入后续阶段
//
// 三类节点由收集数据自动诊断,解决顺序固定:① 线下节点转线上 → ② 系统不互通 → ③ 线上节点移动化。
// 承接挂在模板里标识为 intake 的阶段上,且只在它是第一个阶段时生效(见 docs/process-management-architecture.md 第 21 节):
// 这一段还没有 PM,初析与指派必须发生在阶段启动之前。

const keyIntake = "intake"

// 承接所处环节
const (
	PhaseTriage  = "triage"  // 待 PMO 初级分析
	PhaseAssign  = "assign"  // 初析已完成,待指派 PM
	PhaseAdvance = "advance" // PM 按优先级推进
	PhaseAssess  = "assess"  // CTO 技术可行性评估(关卡评审中)
	PhaseFinal   = "final"   // PMO 终审(存量七阶段模式)
	PhaseDone    = "done"    // 承接完成 / 项目完成
	// 台账模式(2026-12-16)在承接环节之后没有 PMO 终审,换成这两段:
	PhaseRunning = "running" // 推进中:分析已定责,按节点台账推进
	PhaseConfirm = "confirm" // 待 PMO 确认:全部节点处理完,等 PMO 最终确认
	// 台账新流程(2026-12-25 PM 接手改造)在「PM 分析」之前多两段,老流程项目不产生:
	PhaseVerify = "verify" // PM 核实中:看流程图、标分行自定义节点,还没提交分支判断
	PhaseMotion = "motion" // 流程优化中:已判断走优化线,登记动议并追加进度(不经过 CTO)
)

// 三条推进线;切片顺序即解决顺序
const (
	LineOffline = "offline"
	LineInterop = "interop"
	LineMobile  = "mobile"
)

var intakeLineKeys = []string{LineOffline, LineInterop, LineMobile}

// 节点的处理状态(2026-11-29 精简后不再写新值,只保留存量数据)
const (
	PlanPending = "pending" // 待定
	PlanPlanned = "planned" // 方案已定
	PlanNa      = "na"      // 无需处理
)

// 节点的实施方式:总行统一实施,或分行各自实施(选分行的必须移交 CTO)
const (
	ImplHQ     = "hq"     // 总行实施(默认)
	ImplBranch = "branch" // 分行实施
)

// CTO 逐节点结论的两类
const (
	AnalysisInterop = "interop" // 系统不互通 · 衔接结论
	AnalysisBranch  = "branch"  // 分行实施 · 可行性结论
)

// 评审人对技术点的结论
const (
	VerdictFeasible    = "feasible"
	VerdictConditional = "conditional"
	VerdictInfeasible  = "infeasible"
)

// PMO 终审结论
const (
	FinalPassed      = "passed"
	FinalPassedNotes = "passed_with_notes"
	FinalReturned    = "returned"
)

// FinalPending projects.final_status 的取值:CTO 评估已通过,正在等 PMO 终审
const FinalPending = "pending"

// projects.completion_status 的取值:完成核准——申请后在 PMO 处形成待办,核准通过才标记完成
const (
	CompletionPending  = "pending"  // 待 PMO 核准
	CompletionApproved = "approved" // 已核准并标记完成
)

// PendingPMO "待谁处理"里 PMO 的代码(与岗位、成员角色的代码无关,只在 pendingOn 里出现)
const PendingPMO = "pmo"

// 申请 CTO 协助的状态
const (
	SupportNone      = "none"
	SupportRequested = "requested"
	SupportJoined    = "joined"
)

// 各类文本的长度上限(按字符计)
const (
	maxIntakeText     = 4000 // 原因、方案、总述、初析结论
	maxIntakeNote     = 2000 // 技术点说明、评估意见、终审意见
	maxIntakeNodeNote = 500
	maxIntakePoints   = 100
	maxIntakeNodes    = 500 // 单次请求最多改动的节点数

	maxIntakeSummaryItems = 30 // 补充说明(原整体线上化方案条目)单次保存的条数上限
)

var (
	validIntakeLines    = map[string]bool{LineOffline: true, LineInterop: true, LineMobile: true}
	validImpls          = map[string]bool{ImplHQ: true, ImplBranch: true}
	validAnalysisKinds  = map[string]bool{AnalysisInterop: true, AnalysisBranch: true}
	validVerdicts       = map[string]bool{VerdictFeasible: true, VerdictConditional: true, VerdictInfeasible: true}
	validFinalDecisions = map[string]bool{FinalPassed: true, FinalPassedNotes: true, FinalReturned: true}
)

// ---- 自动诊断 ----

// NodeRef 诊断出的一个节点。Key 是稳定标识(主步骤用步骤 ID,会签子步骤用子步骤 ID,
// 判断节点的分支内步骤见 branchKey;ID 为空或重复时退回按位置),承接方案里逐节点的处理状态按它关联。
type NodeRef struct {
	Key    string `json:"key"`
	Step   int    `json:"step"` // 主步骤序号(1 起;分支内步骤是其判断节点的序号)
	Name   string `json:"name"`
	Path   string `json:"path,omitempty"`   // 会签子步骤所在的会签方 / 分支步骤所在的情况
	System string `json:"system,omitempty"` // 线上节点所在的系统
	From   string `json:"from,omitempty"`   // 系统不互通:上一步(或会签各方)的系统
}

// Diagnosis 一组步骤的三类节点诊断。三个列表都按步骤顺序排列;同一节点可能同时出现在两类里。
// 口径与收集表的必填项一一对应,流程一提交就能算,不需要人工录入。
type Diagnosis struct {
	Steps       int       `json:"steps"`
	OnlineSteps int       `json:"onlineSteps"`
	Offline     []NodeRef `json:"offline"` // 办理方式为「线下办理」的节点
	Interop     []NodeRef `json:"interop"` // 与上一步系统不同、且标注了「数据不互通」的节点
	Mobile      []NodeRef `json:"mobile"`  // 线上办理、但不支持移动端的节点
}

func (d *Diagnosis) count(line string) int {
	switch line {
	case LineOffline:
		return len(d.Offline)
	case LineInterop:
		return len(d.Interop)
	case LineMobile:
		return len(d.Mobile)
	}
	return 0
}

func (d *Diagnosis) refs(line string) []NodeRef {
	switch line {
	case LineOffline:
		return d.Offline
	case LineInterop:
		return d.Interop
	case LineMobile:
		return d.Mobile
	}
	return nil
}

// hasAny 是否三类里有一类非空
func (d Diagnosis) hasAny() bool { return len(d.Offline)+len(d.Interop)+len(d.Mobile) > 0 }

// stepKey 主步骤的稳定标识:优先用步骤 ID;ID 为空或与前面某一步重复时退回按位置。
// 带 ID 的标识写成「前缀 + ID 长度 + 冒号 + ID」,按位置的写成「前缀 + # + 序号」——
// 井号不是数字,两者不可能相同,客户端随便填什么 ID 都不会撞键。
func stepKey(steps []Step, i int) string {
	id := strings.TrimSpace(steps[i].ID)
	if id == "" {
		return "m:#" + itoa(i+1)
	}
	for j := 0; j < i; j++ {
		if strings.TrimSpace(steps[j].ID) == id {
			return "m:#" + itoa(i+1)
		}
	}
	return "m:" + itoa(len(id)) + ":" + id
}

// subKey 会签子步骤的稳定标识,规则同 stepKey(在同一主步骤内查重);带上主步骤序号,免得跨步骤撞键
func subKey(step int, subs []SubStep, k int) string {
	id := strings.TrimSpace(subs[k].ID)
	if id == "" {
		return "c:" + itoa(step) + ":#" + itoa(k+1)
	}
	for j := 0; j < k; j++ {
		if strings.TrimSpace(subs[j].ID) == id {
			return "c:" + itoa(step) + ":#" + itoa(k+1)
		}
	}
	return "c:" + itoa(step) + ":" + itoa(len(id)) + ":" + id
}

// branchKey 判断节点分支内步骤的稳定标识:「b:」+ 判断节点的标识(见 stepKey)+ 分支内标识,
// 分支内标识的规则同 stepKey(优先用步骤 ID,为空或与同一判断节点里其他分支步骤重复时退回按位置)。
// seen 登记本判断节点里已用掉的分支步骤 ID(跨情况查重);存量主步骤的键不受影响(前缀不同)
func branchKey(dkey string, seen map[string]bool, s *Step, k int) string {
	id := strings.TrimSpace(s.ID)
	if id == "" || seen[id] {
		return "b:" + dkey + ":#" + itoa(k+1)
	}
	seen[id] = true
	return "b:" + dkey + ":" + itoa(len(id)) + ":" + id
}

// Diagnose 按收集数据诊断三类节点。与 ComputeMetrics / 流程图虚线同一口径:
//   - 线下节点:主步骤、已命名的会签子步骤或分支步骤,办理方式为线下
//   - 无法实现移动端:线上节点里「不支持移动端」的(旧数据没选的不计)
//   - 系统不互通:主步骤对上一步(普通步骤或会签)的系统、会签方内部相邻两个子步骤之间、
//     分支内相邻两个步骤之间,系统不同且标注了「数据不互通」——结论记在后一个节点上,
//     所以按节点而不是按衔接计数
//
// 判断节点本身计一步(没有办理方式),各情况里的分支步骤按并集计入,归属记在所在情况上
func Diagnose(steps []Step) Diagnosis {
	d := Diagnosis{Offline: []NodeRef{}, Interop: []NodeRef{}, Mobile: []NodeRef{}}
	for i, s := range steps {
		d.Steps++
		if isDecision(s) {
			seen := map[string]bool{} // 同一判断节点内的分支步骤 ID 查重(空/重复退回按位置)
			dkey := stepKey(steps, i)
			for j := range s.Options {
				opt := &s.Options[j]
				path := strings.TrimSpace(opt.Label)
				if path == "" {
					path = "情况" + itoa(j+1)
				}
				for k := range opt.Steps {
					bs := &opt.Steps[k]
					d.Steps++
					ref := NodeRef{Key: branchKey(dkey, seen, bs, k), Step: i + 1, Name: bs.Name, Path: path}
					if stepMode(*bs) == "offline" {
						ref.System = ""
						d.Offline = append(d.Offline, ref)
						continue
					}
					d.OnlineSteps++
					ref.System = strings.TrimSpace(bs.Online.SystemName)
					if bs.Online.MobileSupported != nil && !*bs.Online.MobileSupported {
						d.Mobile = append(d.Mobile, ref)
					}
					if k > 0 && stepNotInterop(opt.Steps, k) {
						ref.From = strings.TrimSpace(opt.Steps[k-1].Online.SystemName)
						d.Interop = append(d.Interop, ref)
					}
				}
			}
			continue
		}
		if s.Countersign {
			for _, pt := range s.Parties {
				// 只看已命名的子步骤(空行在保存时已被清理,这里再防一次旧数据)
				named := make([]SubStep, 0, len(pt.SubSteps))
				for _, sub := range pt.SubSteps {
					if strings.TrimSpace(sub.Name) != "" {
						named = append(named, sub)
					}
				}
				party := strings.TrimSpace(pt.Department)
				if party == "" {
					party = "会签方"
				}
				for k, sub := range named {
					d.Steps++
					ref := NodeRef{Key: subKey(i+1, named, k), Step: i + 1, Name: sub.Name, Path: party, System: strings.TrimSpace(sub.Online.SystemName)}
					if !subOnline(sub) {
						ref.System = ""
						d.Offline = append(d.Offline, ref)
						continue
					}
					d.OnlineSteps++
					if sub.Online.MobileSupported != nil && !*sub.Online.MobileSupported {
						d.Mobile = append(d.Mobile, ref)
					}
					if k > 0 && laneNotInterop(named[k-1], sub) {
						ref.From = strings.TrimSpace(named[k-1].Online.SystemName)
						d.Interop = append(d.Interop, ref)
					}
				}
			}
			continue
		}
		ref := NodeRef{Key: stepKey(steps, i), Step: i + 1, Name: s.Name}
		if stepMode(s) == "offline" {
			d.Offline = append(d.Offline, ref)
			continue
		}
		d.OnlineSteps++
		ref.System = strings.TrimSpace(s.Online.SystemName)
		if s.Online.MobileSupported != nil && !*s.Online.MobileSupported {
			d.Mobile = append(d.Mobile, ref)
		}
		if stepNotInterop(steps, i) {
			ref.From = prevSystemLabel(steps, i)
			d.Interop = append(d.Interop, ref)
		}
	}
	return d
}

// prevSystemLabel 主步骤 i 的上一步交接到这里的系统:上一步是会签时是各方末位子步骤的系统
func prevSystemLabel(steps []Step, i int) string {
	prev := steps[i-1]
	if prev.Countersign {
		return strings.Join(countersignExitSystems(prev.Parties, strings.TrimSpace(steps[i].Online.SystemName)), "、")
	}
	return strings.TrimSpace(prev.Online.SystemName)
}

// ---- 承接方案的数据形状 ----

// completeness 流程完整性的结论
const (
	Complete = "complete" // 结构完整
	HasGaps  = "gaps"     // 有缺口,待补全
)

var validCompleteness = map[string]bool{Complete: true, HasGaps: true}

// CtoSupport 申请 CTO 协助的现状(存在 projects.cto_support)
type CtoSupport struct {
	Status          string     `json:"status"`
	Reason          string     `json:"reason"`
	RequestedByID   string     `json:"requestedById"`
	RequestedByName string     `json:"requestedByName"`
	RequestedAt     *time.Time `json:"requestedAt"`
	JoinedByID      string     `json:"joinedById"`
	JoinedByName    string     `json:"joinedByName"`
	JoinedAt        *time.Time `json:"joinedAt"`
}

// parseSupport 解析申请 CTO 协助的现状;没有记录或状态不认识时按「未申请」处理
func parseSupport(raw []byte) CtoSupport {
	var s CtoSupport
	if json.Unmarshal(raw, &s) == nil && (s.Status == SupportRequested || s.Status == SupportJoined) {
		return s
	}
	return CtoSupport{Status: SupportNone}
}

// NodeView 诊断出的节点 + 承接方案里对它的处理。
// Reason / Plan / Impl / Assignee 是逐节点的数据,按 node_key 跨线去重后填进每条线的同名节点(同一节点
// 计入两类时,两处视图里的值相同);Status / Note 是 2026-11-29 精简前的标注,只保留存量。
// OwnerID 是台账负责人(总行节点是项目里的一位 BH,空 = PM 兼管;分行节点归 CTO,恒为空);
// DueDate 是节点的结束日——台账模式提交分析时必填,推进阶段的分级与提醒都按它算。
type NodeView struct {
	NodeRef
	Status        string     `json:"status"`
	Note          string     `json:"note"`
	Reason        string     `json:"reason"`
	Plan          string     `json:"plan"` // 这个节点怎么线上化(每条一句话,必填)
	Impl          string     `json:"impl"`
	AssigneeID    string     `json:"assigneeId"`
	AssigneeName  string     `json:"assigneeName"`
	OwnerID       string     `json:"ownerId"`
	OwnerName     string     `json:"ownerName"`
	DueDate       string     `json:"dueDate"`
	UpdatedByName string     `json:"updatedByName"`
	UpdatedAt     *time.Time `json:"updatedAt"`
}

// NodeAnalysis CTO 对一个节点的分析结论:系统不互通节点给衔接结论,分行实施的节点给可行性结论。
// 每一轮评审、每位评审人各一份;结论交回后由 PM 跟进实施上线。
type NodeAnalysis struct {
	Kind       string    `json:"kind"` // interop | branch
	NodeKey    string    `json:"nodeKey"`
	UserID     string    `json:"userId"`
	UserName   string    `json:"userName"`
	Conclusion string    `json:"conclusion"`
	DecidedAt  time.Time `json:"decidedAt"`
}

// LineView 一条推进线:自动诊断出的节点、原因、解决方案与负责人
type LineView struct {
	Key           string     `json:"key"`
	Reason        string     `json:"reason"`
	Solution      string     `json:"solution"`
	OwnerID       string     `json:"ownerId"`
	OwnerName     string     `json:"ownerName"`
	UpdatedByName string     `json:"updatedByName"`
	UpdatedAt     *time.Time `json:"updatedAt"`
	Nodes         []NodeView `json:"nodes"`
	// 当前工作副本里仍未消除的节点数(流程定义被修改后,用来和立项时对比)
	Remaining int `json:"remaining"`
}

// IntakeAssessment 评审人对一个技术点的结论
type IntakeAssessment struct {
	UserID    string    `json:"userId"`
	UserName  string    `json:"userName"`
	Verdict   string    `json:"verdict"`
	Note      string    `json:"note"`
	DecidedAt time.Time `json:"decidedAt"`
}

// IntakePoint 送 CTO 评估的技术点
type IntakePoint struct {
	ID            string    `json:"id"`
	Line          string    `json:"line"`
	Title         string    `json:"title"`
	Note          string    `json:"note"`
	CreatedBy     string    `json:"-"` // users.id
	CreatedByName string    `json:"createdByName"`
	CreatedAt     time.Time `json:"createdAt"`
	UpdatedAt     time.Time `json:"updatedAt"`
	// 最近一轮评审里各位评审人的结论
	Assessments []IntakeAssessment `json:"assessments"`
	// 复评(第 2 轮起)时上一轮里各位评审人的结论:没变过的技术点可以直接沿用
	PrevAssessments []IntakeAssessment `json:"prevAssessments,omitempty"`
}

// IntakeFinal PMO 终审的一次结论
type IntakeFinal struct {
	ID            string    `json:"id"`
	ReviewID      string    `json:"reviewId"`
	Round         int       `json:"round"`
	Decision      string    `json:"decision"`
	Note          string    `json:"note"`
	DecidedByName string    `json:"decidedByName"`
	DecidedAt     time.Time `json:"decidedAt"`
}

// IntakeSummary 项目列表里的承接摘要(完整内容见 GET /api/projects/{id}/intake)
type IntakeSummary struct {
	Phase        string `json:"phase"`
	Seq          int    `json:"seq"`
	TriageDone   bool   `json:"triageDone"`
	FinalPending bool   `json:"finalPending"`
	// 立项时(As-Is)诊断出的三类节点数
	Offline int `json:"offline"`
	Interop int `json:"interop"`
	Mobile  int `json:"mobile"`
	// 承接阶段已经过去,却没有走完过承接:需求承接上线前就立项并通过的项目,或这个阶段被直接跳过
	Legacy bool `json:"legacy"`
	// 新流程项目(台账模式且写过 branch_decided 事件):工作台据此区分「待我核实流程」等新环节
	NewFlow bool `json:"newFlow"`
}

// branchInfo 新流程的分支判断现状(GET /intake 的 branch 字段)。
// decided 按「已写出 custom / motion」算——立项切换标记(branch 为空)不算判断;
// value 未判断时为 null。canDecide = 还没判断且当前登录人有权限、项目停在进行中;
// canEditChart = 当前登录人此刻能不能改这张流程图的步骤(2026-12-28 按第 2、5 条算:
// PM 一方在 核实 / 初步分析 / 科技经办评估中 / 流程优化 能改,管理员兜底,PMO 不能)。
type branchInfo struct {
	Decided      bool               `json:"decided"`
	Value        *string            `json:"value"` // "custom" | "motion" | null
	CanDecide    bool               `json:"canDecide"`
	CanEditChart bool               `json:"canEditChart"`
	CustomNodes  []branchCustomNode `json:"customNodes"`
}

// IntakeView 承接的完整视图
type IntakeView struct {
	Phase        string `json:"phase"`
	Seq          int    `json:"seq"`
	Legacy       bool   `json:"legacy"` // 见 IntakeSummary.Legacy
	StageName    string `json:"stageName"`
	Gate         string `json:"gate"`
	ReviewerRole string `json:"reviewerRole"`
	Mode         string `json:"mode"`
	// 最近一轮评审(提交评估后才有)
	ReviewID     string     `json:"reviewId"`
	Round        int        `json:"round"`
	ReviewStatus string     `json:"reviewStatus"`
	TriageDoneAt *time.Time `json:"triageDoneAt"`
	TriageByName string     `json:"triageByName"`
	LeadPmID     string     `json:"leadPmId"`
	LeadPmName   string     `json:"leadPmName"`
	FinalPending bool       `json:"finalPending"`

	AsIs    Diagnosis `json:"asIs"`
	Current Diagnosis `json:"current"`

	Completeness     string `json:"completeness"`
	CompletenessNote string `json:"completenessNote"`
	Summary          string `json:"summary"` // 补充说明的整段文本:条目用换行拼接(旧数据即原文);可选,不再是必填的整体方案
	// 补充说明的条目(空条已丢弃;旧数据只有整段时按一条返回)
	SummaryItems []string       `json:"summaryItems"`
	Lines        []LineView     `json:"lines"`
	Points       []*IntakePoint `json:"points"`
	// 最近一轮评审里各位评审人的逐节点结论(没有评审、或这一轮还没人写时为空)
	Analyses   []NodeAnalysis `json:"analyses"`
	Finals     []*IntakeFinal `json:"finals"`
	CtoSupport CtoSupport     `json:"ctoSupport"`
	// 提交评估前还差什么(与服务端提交时的校验同一份规则)
	Missing []string `json:"missing"`
	// 台账模式(2026-12-16 原因分析先行):当前在原因分析还是可以录实施方案。存量项目恒为空 / false / 0——
	// 存量项目系统不互通的节点仍不写原因,没有「原因先行」这道门
	AnalysisStep    string `json:"analysisStep"`    // reason:还有节点没写原因 | plan:原因已全齐,可以录实施方案
	ReasonsComplete bool   `json:"reasonsComplete"` // 全部问题节点(含不互通)的原因是否写齐
	ReasonsLeft     int    `json:"reasonsLeft"`     // 还差几个节点的原因
	// 当前登录人是哪几条推进线的负责人(能改自己那一条的原因、方案与节点状态)
	OwnLines []string `json:"ownLines"`
	// 当前这张流程图是否已核对(2026-12-28 核实三小步的第①步)。老流程项目与非台账项目恒为 true;
	// 新流程未定线时,最近一次核对之后图又改过(指纹对不上)即为 false,要重新核对才能定线;
	// 已定线后不再要求重新核对,恒为 true
	ChartChecked bool `json:"chartChecked"`
	// 「还差几项」按节点数(2026-12-28):nodesLeft = 还没写齐实施方案的问题节点数——原因 /
	// 怎么线上化 / 结束日(台账)任缺其一就算一个;reasonNodesLeft = 还没写原因的问题节点数。
	// 与 missing[] 同一份节点口径,只是按节点数汇总(missing[] 按字段的口径保留不动)
	NodesLeft       int `json:"nodesLeft"`
	ReasonNodesLeft int `json:"reasonNodesLeft"`
	// 新流程(2026-12-25):老流程项目恒为 false(前端不出现核实步骤);新流程未判断时 chartConfirmed
	// 对前端表现为 false(写不了原因),判断之后为 true——判断取代确认成为流程图的锁点
	NewFlow bool            `json:"newFlow"`
	Branch  branchInfo      `json:"branch"`
	Can     map[string]bool `json:"can"`
}

// ---- 环节与规则的纯函数 ----

// intakeStage 承接所在的阶段:模板里标识为 intake 的那一个,且必须是第一个阶段。
// 不是第一个阶段时承接不生效——初析与指派发生在 PM 到岗之前,只有第一阶段能等。
func (pr *Project) intakeStage() (StageTemplate, bool) {
	t, ok := templateAt(pr.template(), 1)
	if !ok || t.Key != keyIntake {
		return StageTemplate{}, false
	}
	return t, true
}

// intakeReview 序号 seq 的阶段上那一轮评审,是不是需求承接的技术可行性评估。
// 是的话事件与通知里都按「技术可行性评估」来说,不提关卡名。
func (pr *Project) intakeReview(seq int) bool {
	st, ok := pr.intakeStage()
	return ok && st.Seq == seq
}

// awaitingFinal 承接阶段的技术可行性评估已通过、正在等 PMO 终审。此时阶段状态在数据上仍是「评审中」
// (方案继续锁定到终审结束),但对外的说法是「待终审」——评审人已经没有要表决的东西。
func awaitingFinal(pr *Project, seq int) bool {
	return pr.FinalStatus == FinalPending && pr.intakeReview(seq)
}

// intakeLegacy 承接阶段已经过去,却没有走完过承接:需求承接上线前就立项并通过第一阶段的项目,或这个阶段被直接跳过。
// 只看「终审通过时间」这一个标记——不能拿「有没有做过初级分析」来推断,管理员可以不做初级分析直接指派 PM,
// 升级前指派的 PM 也不会留下主负责的记录。界面上不把这类项目当成「承接完成」来展示。
func intakeLegacy(pr *Project, phase string) bool {
	return phase == PhaseDone && pr.IntakePassedAt == nil
}

// intakePhase 承接所处环节。st 是承接阶段(project_stages 里序号 1 的那一行)的现状。
// 台账模式没有 PMO 终审:阶段通过即「推进中」,全部节点处理完自动「待 PMO 确认」,核准通过即完成。
// 新流程项目(ledger 且已写 branch_decided 事件)在 PM 到岗后细分:没判断是「PM 核实中」,
// 判断走优化线是「流程优化中」(动议完成后系统自动置待确认,回到上一格的 PhaseConfirm),
// 判断走 CTO 线照旧是「PM 分析中」。newFlow / branch 由调用方按库里的事件给出,老流程两值皆空。
func intakePhase(pr *Project, st ProjectStage, hasPM bool, newFlow bool, branch string) string {
	if pr.ledger() {
		if pr.Status == ProjDone {
			return PhaseDone
		}
		if pr.CompletionStatus == CompletionPending {
			return PhaseConfirm
		}
		if st.Status == StageApproved || pr.CurrentStage > 1 {
			return PhaseRunning
		}
		if pr.FinalStatus == FinalPending { // 台账模式不应出现;防御
			return PhaseAssess
		}
		switch {
		case st.Status == StageInReview:
			return PhaseAssess
		case hasPM:
			if newFlow {
				switch branch {
				case BranchMotion:
					return PhaseMotion
				case "": // 还没判断:PM 核实流程图
					return PhaseVerify
				}
			}
			return PhaseAdvance
		case pr.TriageDoneAt != nil:
			return PhaseAssign
		}
		return PhaseTriage
	}
	if st.Status == StageApproved || st.Status == StageSkipped || pr.CurrentStage > 1 {
		return PhaseDone
	}
	if pr.FinalStatus == FinalPending {
		return PhaseFinal
	}
	switch {
	case st.Status == StageInReview:
		return PhaseAssess
	case hasPM:
		return PhaseAdvance
	case pr.TriageDoneAt != nil:
		return PhaseAssign
	}
	return PhaseTriage
}

// assessmentConclusion 一轮通过的技术可行性评估 Overall 结论:全部可行 = 通过;
// 有附条件或不可行(已给替代方案)的技术点 = 有条件通过
func assessmentConclusion(verdicts []string) string {
	for _, v := range verdicts {
		if v != VerdictFeasible {
			return "conditional"
		}
	}
	return "pass"
}

// verdictProblem 这个结论是否还缺说明:附条件要写明条件,不可行必须给出替代方案
func verdictProblem(verdict, note string) string {
	switch verdict {
	case VerdictConditional:
		if strings.TrimSpace(note) == "" {
			return "有条件可行的技术点要写明条件"
		}
	case VerdictInfeasible:
		if strings.TrimSpace(note) == "" {
			return "不可行的技术点必须给出替代方案"
		}
	}
	return ""
}

// intakeLineTitle 推进线的名称(界面、导出与提示共用)
func intakeLineTitle(line string) string {
	switch line {
	case LineOffline:
		return "线下节点转线上"
	case LineInterop:
		return "系统不互通"
	case LineMobile:
		return "线上节点移动化"
	}
	return line
}

// branchNodeKeys 选了分行实施的节点(按诊断顺序去重;实施方式是节点属性,同一节点跨线只算一份)。
// 返回的是节点标识,配合 nodeNames 拿显示名。
func branchNodeKeys(d Diagnosis, plans map[string]NodePlan) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, line := range []string{LineOffline, LineMobile, LineInterop} {
		for _, ref := range d.refs(line) {
			if !seen[ref.Key] && plans[ref.Key].Impl == ImplBranch {
				seen[ref.Key] = true
				out = append(out, ref.Key)
			}
		}
	}
	return out
}

// branchNodeKeysFor 走「分行可行性结论」的节点清单。老流程按实施方式选( branchNodeKeys);
// 新流程判断包含分行自定义节点(custom)后整条按分行实施,全部问题节点都要 CTO 给可行性结论。
func branchNodeKeysFor(branch string, d Diagnosis, plans map[string]NodePlan) []string {
	if branch != BranchCustom {
		return branchNodeKeys(d, plans)
	}
	keys := []string{}
	for _, ref := range problemNodeRefs(d) {
		keys = append(keys, ref.Key)
	}
	return keys
}

// problemNodeRefs 全部问题节点(三类诊断里出现过的节点,按 node_key 去重,双计入只保留第一次),
// 按 线下 → 移动端 → 不互通 的顺序排列,与前端 problemNodes 同一份清单。线上化方案与实施方式
// 按这份清单逐节点检查(原因除外——只不互通的节点不写原因)
func problemNodeRefs(d Diagnosis) []NodeRef {
	seen := map[string]bool{}
	out := []NodeRef{}
	for _, line := range []string{LineOffline, LineMobile, LineInterop} {
		for _, ref := range d.refs(line) {
			if seen[ref.Key] {
				continue
			}
			seen[ref.Key] = true
			out = append(out, ref)
		}
	}
	return out
}

// nodeNames 一组节点标识 → 显示名(以诊断里第一次出现的名字为准;不在诊断里跳过)
func nodeNames(d Diagnosis, keys []string) map[string]string {
	out := map[string]string{}
	for _, line := range intakeLineKeys {
		for _, ref := range d.refs(line) {
			if _, ok := out[ref.Key]; !ok {
				out[ref.Key] = ref.Name
			}
		}
	}
	names := make(map[string]string, len(keys))
	for _, k := range keys {
		if n := out[k]; n != "" {
			names[k] = n
		}
	}
	return names
}

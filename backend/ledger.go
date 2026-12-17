package main

// 节点台账(2026-12-16 流程重设计):台账模式的项目没有阶段轨与关卡,推进以问题节点为单位。
// 每个问题节点一行台账,有自己的状态串与结束日(due_date),进度由节点状态自动汇总,没有人工汇报。
//
//	总行解决(hq):待启动 → 推进中 → 已解决待确认 → 已关闭(PM 不认可可从「已解决待确认」退回「推进中」)
//	分行解决(branch):待开发 → 开发中 → 已移交测试 → 测试中 → 测试通过待上线 → 已上线
//	  退回:测试中 → 开发中;已上线 → 测试中;暂不上线 ⇄ 测试中(均必填原因)
//
// 每次改状态必填一句说明;结束日的每次改动留记录(全部写进 events 时间线)。
// 按结束日自动分级(只对「在办」的节点计时),分级对应通知见 ledger_store.go 的 scanLedgerNodes。

import (
	"time"
)

// ---- 节点台账状态 ----

// 总行解决
const (
	NodeStatePendingStart = "pending_start" // 待启动(不计时)
	NodeStateRunning      = "running"       // 推进中(计时)
	NodeStateResolved     = "resolved"      // 已解决待确认(计时;PM 确认后关闭)
	NodeStateClosed       = "closed"        // 已关闭(终点)
)

// 分行解决
const (
	NodeStatePendingDev  = "pending_dev"  // 待开发(不计时)
	NodeStateDeveloping  = "developing"   // 开发中(计时)
	NodeStateHandedTest  = "handed_test"  // 已移交测试(计时;移交后由 PM 一方确认)
	NodeStateTesting     = "testing"      // 测试中(计时)
	NodeStateReadyOnline = "ready_online" // 测试通过待上线(计时)
	NodeStateOnline      = "online"       // 已上线(终点)
)

// 两类共用的特殊状态
const (
	NodeStatePaused = "paused_online" // 暂不上线(分行;终点之一,最终确认时由 PMO 判断)
)

// nodeStateLabels 状态的中文名(界面、导出与提示共用)
var nodeStateLabels = map[string]string{
	NodeStatePendingStart: "待启动",
	NodeStateRunning:      "推进中",
	NodeStateResolved:     "已解决待确认",
	NodeStateClosed:       "已关闭",
	NodeStatePendingDev:   "待开发",
	NodeStateDeveloping:   "开发中",
	NodeStateHandedTest:   "已移交测试",
	NodeStateTesting:      "测试中",
	NodeStateReadyOnline:  "测试通过待上线",
	NodeStateOnline:       "已上线",
	NodeStatePaused:       "暂不上线",
}

func nodeStateLabel(s string) string {
	if l, ok := nodeStateLabels[s]; ok {
		return l
	}
	return s
}

// nodeStateImpl 每个状态属于哪一类解决方式(总行 / 分行)
func nodeStateImpl(s string) string {
	switch s {
	case NodeStatePendingStart, NodeStateRunning, NodeStateResolved, NodeStateClosed:
		return ImplHQ
	case NodeStatePendingDev, NodeStateDeveloping, NodeStateHandedTest, NodeStateTesting, NodeStateReadyOnline, NodeStateOnline, NodeStatePaused:
		return ImplBranch
	}
	return ""
}

// nodeTimed 这个状态是否按结束日计时(在办)。待启动 / 待开发不计时;已关闭 / 已上线 / 暂不上线不计时。
func nodeTimed(s string) bool {
	switch s {
	case NodeStateRunning, NodeStateResolved, NodeStateDeveloping, NodeStateHandedTest, NodeStateTesting, NodeStateReadyOnline:
		return true
	}
	return false
}

// nodeFinished 节点是否处理完(计入「已关闭或上线」)。暂不上线也算全部处理完、可进入待 PMO 确认,
// 但不计入完成数(它没有关闭也没有上线)。
func nodeFinished(s string) bool { return s == NodeStateClosed || s == NodeStateOnline }

// nodeSettled 节点是否不再需要任何人动作(含暂不上线):最终确认的门槛按它判断。
func nodeSettled(s string) bool { return nodeFinished(s) || s == NodeStatePaused }

// nodeTransitions 合法的状态迁移(from → 允许的 to 集合)。每一次改状态都要写一句说明;
// 已关闭没有出口(只有 PMO 最终确认退回时点名回到上一个状态)。
var nodeTransitions = map[string][]string{
	NodeStatePendingStart: {NodeStateRunning},
	NodeStateRunning:      {NodeStateResolved},
	NodeStateResolved:     {NodeStateClosed, NodeStateRunning},
	NodeStatePendingDev:   {NodeStateDeveloping},
	NodeStateDeveloping:   {NodeStateHandedTest},
	NodeStateHandedTest:   {NodeStateTesting},
	NodeStateTesting:      {NodeStateReadyOnline, NodeStateDeveloping, NodeStatePaused},
	NodeStateReadyOnline:  {NodeStateOnline, NodeStatePaused},
	NodeStatePaused:       {NodeStateTesting},
	NodeStateOnline:       {NodeStateTesting},
	NodeStateClosed:       {},
}

// validNodeTransition 是否允许 from → to
func validNodeTransition(from, to string) bool {
	for _, t := range nodeTransitions[from] {
		if t == to {
			return true
		}
	}
	return false
}

// nodeStateAllowedTo 一组可选的目标状态(界面上按它渲染按钮)
func nodeStateAllowedTo(from string) []string { return nodeTransitions[from] }

// canChangeNodeState 谁能改这个节点的状态(服务端逐请求校验;管理员始终可以):
//   - 分行节点:「已移交测试」之前(待开发 → 开发中 → 已移交测试)只能 CTO 改——交给 BH 接管的也一样,
//     开发归 CTO 排期;移交之后由节点负责人(交给 BH 接管时就是接管人)与 PM 一方(PM 与被整体交付的 BH)改,
//     CTO 不再插手;
//   - 总行节点:节点负责人(项目里的一位 BH;为空时 PM 兼管)与 PM 一方;总行的推进不是 CTO 的事,
//     CTO 不能改(2026-12-17 用户明确:CTO 只管分行待开发这一段)。
func canChangeNodeState(impl, from string, c caps, isOwner bool) bool {
	if c.Admin {
		return true
	}
	if impl == ImplBranch {
		if from == NodeStatePendingDev || from == NodeStateDeveloping {
			return c.CTO
		}
		return isOwner || c.PM || c.Manager
	}
	return isOwner || c.PM || c.Manager
}

// ---- 结束日分级 ----

// ledgerThresholds 逾期分级的四个天数阈值(集中一处;可在后台设置覆盖,见 app_settings):
//
//	Soon  = 7:距结束日还剩 ≥ 7 天为正常,0–6 天为临期
//	Over1 = 3:逾期 1–3 天为逾期一级
//	Over2 = 6:逾期 4–6 天为逾期二级(含 7 以内 but < 7,7 起为三级,见 Over3)
//	Over3 = 7:逾期 ≥ 7 天为逾期三级(与设计稿一致:逾期 7 天即三级,「逾期 7 天以上」含 7)
type ledgerThresholds struct {
	Soon  int `json:"ledgerDueSoonDays"`
	Over1 int `json:"ledgerOverdue1Days"`
	Over2 int `json:"ledgerOverdue2Days"`
	Over3 int `json:"ledgerOverdue3Days"`
}

// defaultLedgerThresholds 默认值即规则定的数字
func defaultLedgerThresholds() ledgerThresholds {
	return ledgerThresholds{Soon: 7, Over1: 3, Over2: 6, Over3: 7}
}

// normalize 阈值要为正且逐级递增,配置错了退回默认
func (th ledgerThresholds) normalize() ledgerThresholds {
	def := defaultLedgerThresholds()
	fix := func(v, def int) int {
		if v <= 0 || v > 365 {
			return def
		}
		return v
	}
	th.Soon, th.Over1, th.Over2, th.Over3 = fix(th.Soon, def.Soon), fix(th.Over1, def.Over1), fix(th.Over2, def.Over2), fix(th.Over3, def.Over3)
	if th.Over1 >= th.Over2 {
		th.Over2 = th.Over1 + 1
	}
	if th.Over2 >= th.Over3 {
		th.Over3 = th.Over2 + 1
	}
	return th
}

// 分级取值
const (
	NodeGradeNormal     = "normal"      // 正常(还剩 7 天以上)
	NodeGradeSoon       = "due_soon"    // 临期(还剩 0–6 天)
	NodeGradeOverdue1   = "overdue_1"   // 逾期一级(1–3 天)
	NodeGradeOverdue2   = "overdue_2"   // 逾期二级(4–6 天)
	NodeGradeOverdue3   = "overdue_3"   // 逾期三级(≥ 7 天)
	NodeGradeNotStarted = "not_started" // 待启动 / 待开发:未开始,不计时
	NodeGradeOffClock   = "none"        // 已关闭 / 已上线 / 暂不上线:不计时
)

var nodeGradeSeverity = map[string]int{
	NodeGradeOverdue3: 0, NodeGradeOverdue2: 1, NodeGradeOverdue1: 2, NodeGradeSoon: 3,
	NodeGradeNormal: 4, NodeGradeNotStarted: 5, NodeGradeOffClock: 6,
}

// nodeGradeLabel 分级的中文名
func nodeGradeLabel(g string) string {
	switch g {
	case NodeGradeNormal:
		return "正常"
	case NodeGradeSoon:
		return "临期"
	case NodeGradeOverdue1:
		return "逾期一级"
	case NodeGradeOverdue2:
		return "逾期二级"
	case NodeGradeOverdue3:
		return "逾期三级"
	case NodeGradeNotStarted:
		return "未开始"
	}
	return "不计时"
}

// nodeOverdue 逾期等级(只对逾期而言):0 = 未逾期
func nodeOverdue(daysPast int, th ledgerThresholds) string {
	switch {
	case daysPast <= 0:
		return ""
	case daysPast <= th.Over1:
		return NodeGradeOverdue1
	case daysPast <= th.Over2:
		return NodeGradeOverdue2
	default:
		return NodeGradeOverdue3
	}
}

// daysUntilFull 距 YYYY-MM-DD 还有几个整天(今天 → 明天 = 1,今天 → 今天 = 0,已过为负);
// 格式不合法返回 0。与 daysPastDate 的差别是不把负数钳成 0——临期分级要数「还剩几天」。
func daysUntilFull(now time.Time, due string) int {
	if due == "" {
		return 0
	}
	t, err := time.ParseInLocation("2006-01-02", due, now.Location())
	if err != nil {
		return 0
	}
	a := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	b := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location())
	return int(b.Sub(a).Hours() / 24)
}

// ledgerGrade 按结束日分级。state 决定是否计时(在办才计);now 与 due 都是服务器本地日期口径。
// 返回分级、逾期天数(未逾期为 0)与剩余天数(已逾期为 0)。
func ledgerGrade(now time.Time, due string, state string, th ledgerThresholds) (grade string, overdueDays, remainDays int) {
	if !nodeTimed(state) {
		if state == NodeStatePendingStart || state == NodeStatePendingDev {
			return NodeGradeNotStarted, 0, 0
		}
		return NodeGradeOffClock, 0, 0
	}
	past := daysPastDate(now, due)
	if past > 0 {
		return nodeOverdue(past, th), past, 0
	}
	// 未逾期:剩余天数 = 截止日 - 今天(当天为 0,算临期)
	remainDays = daysUntilFull(now, due)
	if remainDays >= th.Soon {
		return NodeGradeNormal, 0, remainDays
	}
	return NodeGradeSoon, 0, remainDays
}

// ---- 台账摘要(进度由节点状态自动汇总;没有人工汇报) ----

// LedgerSummary 一个台账项目按节点状态自动汇总的进度:
// 已完成数 / 总数、总行与分行各剩几个、三类节点各剩几个、逾期各等级个数与最长逾期天数、等 PM 确认的节点数。
type LedgerSummary struct {
	Total          int `json:"total"`      // 问题节点总数
	Done           int `json:"done"`       // 已关闭或已上线
	Running        int `json:"running"`    // 在办(计时中)
	NotStart       int `json:"notStart"`   // 待启动 / 待开发
	HqLeft         int `json:"hqLeft"`     // 总行解决还剩几个(未关闭)
	BranchLeft     int `json:"branchLeft"` // 分行解决还剩几个(未上线)
	OfflineLeft    int `json:"offlineLeft"`
	InteropLeft    int `json:"interopLeft"`
	MobileLeft     int `json:"mobileLeft"`
	DueSoon        int `json:"dueSoon"`
	Overdue1       int `json:"overdue1"`
	Overdue2       int `json:"overdue2"`
	Overdue3       int `json:"overdue3"`
	MaxOverdueDays int `json:"maxOverdueDays"` // 最长逾期天数(没有逾期为 0)
	AwaitingPM     int `json:"awaitingPm"`     // 等 PM 确认的节点数(已解决待确认 + 已移交测试)
}

// ledgerSummaryOf 纯函数:由一组台账节点汇总。nodes 的 Grade / Timed 由调用方按当前日期算好。
func ledgerSummaryOf(nodes []LedgerNode) LedgerSummary {
	s := LedgerSummary{}
	for _, n := range nodes {
		s.Total++
		if nodeFinished(n.State) {
			s.Done++
		}
		switch {
		case nodeTimed(n.State):
			s.Running++
		case n.State == NodeStatePendingStart || n.State == NodeStatePendingDev:
			s.NotStart++
		}
		if !nodeSettled(n.State) {
			if n.Impl == ImplBranch {
				s.BranchLeft++
			} else {
				s.HqLeft++
			}
		}
		switch n.Line {
		case LineOffline:
			if !nodeSettled(n.State) {
				s.OfflineLeft++
			}
		case LineInterop:
			if !nodeSettled(n.State) {
				s.InteropLeft++
			}
		case LineMobile:
			if !nodeSettled(n.State) {
				s.MobileLeft++
			}
		}
		switch n.Grade {
		case NodeGradeSoon:
			s.DueSoon++
		case NodeGradeOverdue1:
			s.Overdue1++
		case NodeGradeOverdue2:
			s.Overdue2++
		case NodeGradeOverdue3:
			s.Overdue3++
		}
		if n.OverdueDays > s.MaxOverdueDays {
			s.MaxOverdueDays = n.OverdueDays
		}
		if n.State == NodeStateResolved || n.State == NodeStateHandedTest {
			s.AwaitingPM++
		}
	}
	return s
}

// hasLedgerOverdue 摘要里是否有逾期节点(列表筛选「有逾期节点」用)
func (s LedgerSummary) hasOverdue() bool {
	return s.Overdue1+s.Overdue2+s.Overdue3 > 0
}

// 台账项目的大状态(GET /api/projects/{id}/ledger 的 phase、大屏 ledger.rows 的 phase)
const (
	PhaseLedgerIntake  = "intake"  // 还在分析(唯一阶段未通过:待初析 / 待指派 / PM 分析中 / CTO 评估中;细分环节看 /intake)
	PhaseLedgerRunning = "running" // 推进中
	PhaseLedgerConfirm = "confirm" // 待 PMO 确认
	PhaseLedgerDone    = "done"    // 已完成
)

// ledgerPhaseOf 台账项目所处的大状态(纯函数,curStatus 是它当前阶段——唯一那个阶段——的 status)。
func ledgerPhaseOf(pr *Project, curStatus string) string {
	if pr.Status == ProjDone {
		return PhaseLedgerDone
	}
	if pr.CompletionStatus == CompletionPending {
		return PhaseLedgerConfirm
	}
	if curStatus == StageApproved {
		return PhaseLedgerRunning
	}
	return PhaseLedgerIntake
}

// ---- 台账节点(读取视图与进度共用的中间结构) ----

// LedgerNode 一个问题节点的台账现状。Diagnosis 部分来自立项时的流程(与承接分析同一份),
// 台账部分来自 intake_node_plans 的扩展列。
type LedgerNode struct {
	Line      string // offline | interop | mobile(该节点第一次出现的推进线)
	NodeKey   string `json:"nodeKey"`
	Name      string
	Step      int
	Path      string
	System    string
	From      string
	Impl      string // hq | branch
	State     string
	StateNote string
	StateAt   *time.Time
	StateBy   string
	OwnerID   string // 负责人;总行节点为项目里的 BH(空 = PM 兼管),分行节点为空(负责人是 CTO 岗位)
	DueDate   string
	Reason    string
	Plan      string
	// 派生(按当前日期与阈值算出)
	Grade       string `json:"-"`
	OverdueDays int    `json:"-"`
	RemainDays  int    `json:"-"`
}

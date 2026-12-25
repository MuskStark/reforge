package main

// 推进监控(2026-11-30):给非技术的 PM 与业务经办回答「现在该做什么」。
// 界面原则见设计稿 design/liquid-glass/progress-monitor.html:状态只有五种大白话——
// 顺利 ok、在等别人 wait、没动静 stall、已超期 late、卡住了 block;
// 每个单元一行,只带「谁 + 什么事 + 几天」三个要素。
// 判定逻辑只写在 computeProgress 这一处:列表、详情、工作台、大屏与提醒共用。

import (
	"context"
	"database/sql"
	"errors"
	"sort"
	"strings"
	"time"
)

// 推进状态的取值(项目级与单元级共用一套词)
const (
	ProgOK    = "ok"
	ProgWait  = "wait"
	ProgStall = "stall"
	ProgLate  = "late"
	ProgBlock = "block"
	// 单元级独有:该写了(todo)与已完成(done);ok 只出现在项目级
	ProgTodo = "todo"
	ProgDone = "done"
)

// ProgressUnit 一个要留意(或已经完成)的单元
type ProgressUnit struct {
	Key       string `json:"key"`       // 项目内唯一: "node:<line>:<nodeKey>" | "impl" | "summary" | "support" | "item:<id>" | "review" | "final"
	Kind      string `json:"kind"`      // node | impl | summary | support | item | review | final
	Line      string `json:"line"`      // 仅 node: offline | interop | mobile
	NodeKey   string `json:"nodeKey"`   // 仅 node
	Title     string `json:"title"`     // 大白话标题,如 「纸质归档」的原因 / 线上化方案 / 实施方式 / 测试报告
	Group     string `json:"group"`     // 原因 | 线上化方案 | 协助 | 材料 | 评审
	OwnerID   string `json:"ownerId"`   // 现在该动的人;空 = 还没轮到具体的人
	OwnerName string `json:"ownerName"` // 显示名
	State     string `json:"state"`     // ok | wait | stall | late | block | todo | done
	Days      int    `json:"days"`      // 在当前状态下待了几天
	DueDate   string `json:"dueDate"`   // YYYY-MM-DD 或 ""
	Done      bool   `json:"done"`
	Mine      bool   `json:"mine"`   // 当前登录人就是该动的人
	Action    string `json:"action"` // write | remind | takeover | confirm | view | ""
}

// Progress 一个项目的完整推进状态(详情接口)
type Progress struct {
	State        string         `json:"state"`        // 项目级: ok | wait | stall | late | block,严重度 late > block > stall > wait > ok
	Reason       string         `json:"reason"`       // 一句话,如 "还有 4 条原因和线上化方案没写"
	StalledDays  int            `json:"stalledDays"`  // 几天没有进展;今天有进展为 0
	ExpectedDays int            `json:"expectedDays"` // 当前阶段的 expectedDays
	WaitDays     int            `json:"waitDays"`     // 在等的单元里等得最久的天数(没有则 0)
	LateDays     int            `json:"lateDays"`     // 已超期的单元里过了截止日几天(最多那个;没有则 0)
	Todo         int            `json:"todo"`         // 还没完成、该 PM 自己做的单元数
	Waiting      int            `json:"waiting"`      // 在等别人的单元数
	Mine         int            `json:"mine"`         // 其中该当前登录人做的
	Done         int            `json:"done"`         // 已完成单元数
	Units        []ProgressUnit `json:"units"`        // 要留意的在前(late, block, stall, wait),todo 其后,done 最后;永远非 nil
	// 台账模式(2026-12-16):推进单元就是节点,另附按节点状态自动汇总的台账摘要(没有人工汇报)。
	// 非台账项目为 nil
	Ledger *LedgerSummary `json:"ledger,omitempty"`
}

// ProgressBrief 列表场景的摘要(详情给完整版)
type ProgressBrief struct {
	State       string         `json:"state"`
	Reason      string         `json:"reason"`
	StalledDays int            `json:"stalledDays"`
	WaitDays    int            `json:"waitDays"`
	LateDays    int            `json:"lateDays"`
	Todo        int            `json:"todo"`
	Waiting     int            `json:"waiting"`
	Mine        int            `json:"mine"`
	Done        int            `json:"done"`
	Ledger      *LedgerSummary `json:"ledger,omitempty"`
}

// brief 摘要
func (p Progress) brief() ProgressBrief {
	return ProgressBrief{State: p.State, Reason: p.Reason, StalledDays: p.StalledDays,
		WaitDays: p.WaitDays, LateDays: p.LateDays,
		Todo: p.Todo, Waiting: p.Waiting, Mine: p.Mine, Done: p.Done, Ledger: p.Ledger}
}

// ---- 日期小工具(全部按服务器本地日期算整天,向下取整) ----

// daysSinceFull 从 t 到 now 过去了几个整天;today - yesterday = 1,today - today = 0
func daysSinceFull(now time.Time, t *time.Time) int {
	if t == nil || t.IsZero() {
		return 0
	}
	return dayDiff(now, *t)
}

// dayDiff now 与 t 之间的整天差(now 的日期更晚为正)
func dayDiff(now, t time.Time) int {
	a := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	b := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location())
	d := int(a.Sub(b).Hours() / 24)
	if d < 0 {
		return 0
	}
	return d
}

// daysPastDate 距 YYYY-MM-DD 已经过去了几天(过了为正,当天为 0);格式不合法返回 -1
func daysPastDate(now time.Time, due string) int {
	if due == "" {
		return -1
	}
	t, err := time.ParseInLocation("2006-01-02", due, now.Location())
	if err != nil {
		return -1
	}
	return dayDiff(now, t)
}

// daysBetween 一段时间用了几天(有起止才算,算不出填 0)
func daysBetween(from, to *time.Time) int {
	if from == nil || to == nil {
		return 0
	}
	d := dayDiff(*to, *from)
	if d < 0 {
		return 0
	}
	return d
}

// stallThreshold 「没动静」的天数门槛:ceil(预期天数 / 2),至少 1 天
func stallThreshold(expectedDays int) int {
	t := (expectedDays + 1) / 2
	if t < 1 {
		t = 1
	}
	return t
}

// unitRank 单元排序的严重度:要留意的在前(late, block, stall, wait),todo 其后,done 最后
func unitRank(state string) int {
	switch state {
	case ProgLate:
		return 0
	case ProgBlock:
		return 1
	case ProgStall:
		return 2
	case ProgWait:
		return 3
	case ProgTodo:
		return 4
	}
	return 5
}

// progRank 项目级严重度:late > block > stall > wait > ok
func progRank(state string) int {
	switch state {
	case ProgLate:
		return 0
	case ProgBlock:
		return 1
	case ProgStall:
		return 2
	case ProgWait:
		return 3
	}
	return 4
}

// sortUnits 稳定排序:同严重度里保持业务顺序(诊断顺序、工作项顺序)
func sortUnits(units []ProgressUnit) {
	sort.SliceStable(units, func(i, j int) bool { return unitRank(units[i].State) < unitRank(units[j].State) })
}

// progressFilterMatch ?progress= 筛选:ok|wait|stall|late|block;attention = 没动静 + 已超期 + 卡住了;
// ledger_overdue = 有逾期节点的台账项目(列表筛选用)
func progressFilterMatch(state, want string, ledger *LedgerSummary) bool {
	if want == "ledger_overdue" {
		return ledger != nil && ledger.hasOverdue()
	}
	if want == "attention" {
		return state == ProgStall || state == ProgLate || state == ProgBlock
	}
	return state == want
}

// ---- 纯计算 ----

// progressInput progressOf 从库里取出的那份现状。拆成纯数据是为了把规则单元测试到:不连库也能跑
type progressInput struct {
	Now          time.Time
	MeID         string       // 当前登录人(纯函数用它判断 Mine;不放 actor,免得测试里造空字段)
	Stage        ProjectStage // 当前阶段现状(数据异常时为零值)
	StageOK      bool         // 当前阶段行是否存在
	ExpectedDays int          // 当前阶段的预期天数
	HasPM        bool
	LeadID       string // 主负责 PM
	LeadName     string
	ManagerID    string // 整体交付的 BH(已校验仍在项目里且是 BH);PM 手上的事也算他的,见 leadMine
	AsIs         []Step // 立项时的流程(自动诊断的基准)
	Plans        map[string]NodePlan
	Names        map[string]string // userID → 显示名
	Review       *GateReview       // 当前阶段最近一轮评审(没有则 nil)
	ReviewMine   bool              // 我是这一轮还没表决的评审人
	Items        []*WorkItem       // 在途的工作项(todo / in_progress / blocked / in_review)
	LastProgress *time.Time        // 最近一条进展事件的时间(没有则 nil)
	Caps         caps              // 当前登录人在这个项目里的能力
	// 台账模式(2026-12-16):推进单元换成节点。LedgerNodes 带每个节点的台账现状(分级已按 Thresholds 算好)
	LedgerNodes []LedgerNode
	Thresholds  ledgerThresholds
	// 台账模式(进入 intakePlanUnits 时按项目填好):交给 BH 接管的节点,方案与结束日归接管人写
	Ledger bool
	// 台账新流程(2026-12-25):NewFlow = 写过 branch_decided 事件;Branch 是已判断的分支
	// (custom / motion;空 = 还没判断)。老流程项目两值皆空,行为与改造前一致
	NewFlow bool
	Branch  string
	// Motion 流程优化动议的现状(Branch == motion 时由取数填;没有动议为 nil),给动议单元用
	Motion *motionBrief
}

// motionBrief 推进单元要用的动议最小现状
type motionBrief struct {
	Status    string
	UpdatedAt *time.Time
}

// leadMine 主负责 PM 手上的事是否也算当前登录人的:PM 本人,或被 PM 交付管理整个项目的那位 BH
func (in *progressInput) leadMine() bool {
	if in.LeadID == "" {
		return false
	}
	return in.LeadID == in.MeID || (in.ManagerID != "" && in.ManagerID == in.MeID)
}

// problemKeys 问题节点的标识(三类里任一类出现即算,按 node_key 跨线去重;清单同 intake.go 的 problemNodeRefs)
func problemKeys(d Diagnosis) []string {
	refs := problemNodeRefs(d)
	out := make([]string, len(refs))
	for i, ref := range refs {
		out[i] = ref.Key
	}
	return out
}

// intakeNodeUnits 承接阶段的逐节点单元(线下 + 移动端,口径与 intakeMissing 一致;系统不互通不算)。
// ledger(台账模式):交给 BH 接管的节点由接管人写,写完就算完成,没有「PM 确认」这一步
func intakeNodeUnits(d Diagnosis, plans map[string]NodePlan, in progressInput, ledger bool) []ProgressUnit {
	out := []ProgressUnit{}
	for _, line := range []string{LineOffline, LineMobile} {
		for _, ref := range d.refs(line) {
			pl := plans[ref.Key]
			u := ProgressUnit{
				Key: "node:" + line + ":" + ref.Key, Kind: "node", Line: line, NodeKey: ref.Key,
				Group: "原因", Title: "「" + ref.Name + "」的原因",
			}
			// 没给节点单独设截止日时,按所在阶段的截止日
			if due := pl.DueDate; due != "" {
				u.DueDate = due
			} else {
				u.DueDate = in.Stage.DueDate
			}
			confirmed := pl.ConfirmedAt != nil
			reasonEmpty := strings.TrimSpace(pl.Reason) == ""
			switch {
			case reasonEmpty && pl.AssigneeID == "":
				// 还没交给别人:该主负责 PM 自己写(项目交给哪位 BH 管理时,那位 BH 也能写)
				u.State, u.OwnerID, u.OwnerName = ProgTodo, in.LeadID, in.LeadName
				u.Days = daysSinceFull(in.Now, in.Stage.EnteredAt)
				if in.leadMine() {
					u.Mine, u.Action = true, "write"
				}
			case reasonEmpty:
				// 交出去了还没写:等被交由的经办;过了截止日就是已超期
				u.State = ProgWait
				if d := daysPastDate(in.Now, u.DueDate); d > 0 {
					u.State = ProgLate
				}
				u.OwnerID, u.OwnerName = pl.AssigneeID, in.Names[pl.AssigneeID]
				u.Days = daysSinceFull(in.Now, pl.AssignedAt)
				switch {
				case in.MeID == pl.AssigneeID:
					u.Mine, u.Action = true, "write"
				case in.Caps.manage():
					u.Action = "remind"
				}
			case pl.AssigneeID != "" && !confirmed && !ledger:
				// 写完了等 PM 确认(存量模式)
				u.State, u.OwnerID, u.OwnerName = ProgWait, in.LeadID, in.LeadName
				u.Title = "确认「" + ref.Name + "」的原因"
				u.Days = daysSinceFull(in.Now, pl.ReasonAt)
				if in.Caps.manage() {
					u.Action = "confirm"
				}
				if in.leadMine() {
					u.Mine = true
				}
			default:
				// PM 自己写的、接管人写的(台账模式不用确认),或已确认的:完成。Days 填用了几天
				u.State, u.Done = ProgDone, true
				start := pl.AssignedAt
				if start == nil {
					start = in.Stage.EnteredAt
				}
				u.Days = daysBetween(start, pl.ReasonAt)
			}
			out = append(out, u)
		}
	}
	return out
}

// planUnitOwner 方案类单元的归属:缺这项的节点里,有没交给别人的就归主负责 PM,否则归第一个接管人
// (台账模式下交给 BH 的节点,怎么线上化 / 结束日由接管人写)。mineBy 说当前登录人算不算要写的人
func planUnitOwner(keys []string, plans map[string]NodePlan, in progressInput) (ownerID, ownerName string, mine bool) {
	if len(keys) == 0 {
		return "", "", false
	}
	// 存量模式没有接管:方案始终归主负责 PM
	if !in.Ledger {
		return in.LeadID, in.LeadName, in.leadMine()
	}
	first := plans[keys[0]]
	if first.AssigneeID == "" {
		return in.LeadID, in.LeadName, in.leadMine()
	}
	for _, k := range keys {
		if plans[k].AssigneeID == "" && in.leadMine() {
			return in.LeadID, in.LeadName, true
		}
		if a := plans[k].AssigneeID; a != "" && a == in.MeID {
			mine = true
		}
	}
	return first.AssigneeID, in.Names[first.AssigneeID], mine
}

// intakePlanUnits 承接阶段的实施方式与线上化方案单元。线上化方案(2026-12-14 起)按节点写,
// 全部问题节点都写了才算完成;补充说明(整体方案条目)可选,不再是一条单元。
// 台账模式另有一条「结束日」单元,并把没点过的实施方式按默认的总行算;
// 新流程 custom 分支整条按分行实施,实施方式不再是要做的事
func intakePlanUnits(d Diagnosis, in progressInput, ledger bool) []ProgressUnit {
	in.Ledger = ledger
	out := []ProgressUnit{}
	keys := problemKeys(d)
	impl := ProgressUnit{Key: "impl", Kind: "impl", Group: "线上化方案", Title: "实施方式"}
	implMissing := []string{}
	for _, key := range keys {
		// 「总行实施」是默认值:没点过按钮库里是空,台账模式按已选总行算;custom 分支强制分行,不算缺
		if in.Plans[key].Impl == "" && !ledger && in.Branch != BranchCustom {
			implMissing = append(implMissing, key)
		}
	}
	if len(implMissing) > 0 {
		impl.State = ProgTodo
		impl.OwnerID, impl.OwnerName, impl.Mine = planUnitOwner(implMissing, in.Plans, in)
		impl.Days = daysSinceFull(in.Now, in.Stage.EnteredAt)
		if impl.Mine {
			impl.Action = "write"
		}
	} else {
		impl.State, impl.Done = ProgDone, true
	}
	out = append(out, impl)

	summaryMissing := []string{}
	for _, key := range keys {
		if strings.TrimSpace(in.Plans[key].Plan) == "" {
			summaryMissing = append(summaryMissing, key)
		}
	}
	summary := ProgressUnit{Key: "summary", Kind: "summary", Group: "线上化方案", Title: "线上化方案"}
	if len(summaryMissing) > 0 {
		summary.State = ProgTodo
		summary.OwnerID, summary.OwnerName, summary.Mine = planUnitOwner(summaryMissing, in.Plans, in)
		summary.Days = daysSinceFull(in.Now, in.Stage.EnteredAt)
		if summary.Mine {
			summary.Action = "write"
		}
	} else {
		summary.State, summary.Done = ProgDone, true
	}
	out = append(out, summary)

	if ledger {
		dueMissing := []string{}
		for _, key := range keys {
			if strings.TrimSpace(in.Plans[key].DueDate) == "" {
				dueMissing = append(dueMissing, key)
			}
		}
		due := ProgressUnit{Key: "due", Kind: "impl", Group: "线上化方案", Title: "节点结束日"}
		if len(dueMissing) > 0 {
			due.State = ProgTodo
			due.OwnerID, due.OwnerName, due.Mine = planUnitOwner(dueMissing, in.Plans, in)
			due.Days = daysSinceFull(in.Now, in.Stage.EnteredAt)
			if due.Mine {
				due.Action = "write"
			}
		} else {
			due.State, due.Done = ProgDone, true
		}
		out = append(out, due)
	}
	return out
}

// intakeSupportUnit CTO 协助请求:已申请、还没人加入才算一条
func intakeSupportUnit(pr *Project, in progressInput) []ProgressUnit {
	sup := parseSupport(pr.CtoSupport)
	if sup.Status != SupportRequested {
		return nil
	}
	u := ProgressUnit{Key: "support", Kind: "support", Group: "协助", State: ProgWait,
		Title: "协助请求：" + trimRunesKeep(sup.Reason, 20), OwnerName: "首席技术官"}
	u.Days = daysSinceFull(in.Now, sup.RequestedAt)
	return []ProgressUnit{u}
}

// reviewUnit 当前阶段有待决评审:等关卡评审人表态。intake 的是技术可行性评估,说法不同
func reviewUnit(pr *Project, in progressInput) []ProgressUnit {
	if in.Review == nil || in.Review.Status != ReviewPending {
		return nil
	}
	role := "首席技术官"
	title := "等首席技术官回复技术评估"
	if !pr.intakeReview(in.Review.StageSeq) {
		switch in.Review.ReviewerRole {
		case RoleHandler:
			role = "业务经办"
		case RoleCTO:
			role = "首席技术官"
		default:
			role = "评审人"
		}
		title = "等" + role + "评审"
	}
	u := ProgressUnit{Key: "review", Kind: "review", Group: "评审", State: ProgWait,
		Title: title, OwnerName: role, DueDate: in.Stage.DueDate}
	u.Days = daysSinceFull(in.Now, &in.Review.SubmittedAt)
	if in.ReviewMine {
		u.Mine, u.Action = true, "view"
	}
	return []ProgressUnit{u}
}

// finalUnit 等 PMO 终审(承接阶段特有)
func finalUnit(pr *Project, in progressInput) []ProgressUnit {
	if pr.FinalStatus != FinalPending {
		return nil
	}
	u := ProgressUnit{Key: "final", Kind: "final", Group: "评审", State: ProgWait,
		Title: "等项目管理办公室终审", OwnerName: "项目管理办公室", DueDate: in.Stage.DueDate}
	// 从评估通过(或直接提交)算起:有评审单用它的定论时间,跳过 CTO 的从阶段进入评审起算
	start := in.Stage.EnteredAt
	if in.Review != nil && in.Review.DecidedAt != nil {
		start = in.Review.DecidedAt
	}
	u.Days = daysSinceFull(in.Now, start)
	if in.Caps.finalReview() {
		u.Mine, u.Action = true, "view"
	}
	return []ProgressUnit{u}
}

// itemUnits 工作项单元:当前阶段的必交付物逐条一条;其余在途的只在阻塞或过截止日时才算
func itemUnits(in progressInput) []ProgressUnit {
	out := []ProgressUnit{}
	if !in.StageOK || (in.Stage.Status != StageInProgress && in.Stage.Status != StageInReview) {
		return out
	}
	for _, it := range in.Items {
		required := it.Required && it.StageSeq == in.Stage.Seq
		overdue := daysPastDate(in.Now, it.DueDate) > 0
		if !required && it.Status != ItemBlocked && !overdue {
			continue
		}
		u := ProgressUnit{Key: "item:" + it.ID, Kind: "item", Group: "材料", Title: it.Title, DueDate: it.DueDate}
		switch {
		case it.Status == ItemBlocked:
			u.State = ProgBlock
		case overdue:
			u.State = ProgLate
		default:
			u.State = ProgTodo
		}
		u.OwnerID = it.AssigneeID
		if u.OwnerID == "" {
			u.OwnerID = in.LeadID
		}
		u.OwnerName = in.Names[u.OwnerID]
		u.Days = daysSinceFull(in.Now, &it.UpdatedAt)
		switch {
		case u.OwnerID != "" && u.OwnerID == in.MeID:
			u.Mine, u.Action = true, "view"
		case in.leadMine() && u.OwnerID == in.LeadID:
			// 没指派人的交付物算在主负责 PM 头上,交付管理的 BH 也算自己的
			u.Mine, u.Action = true, "view"
		case in.Caps.manage() && u.OwnerID != "":
			u.Action = "remind"
		}
		out = append(out, u)
	}
	return out
}

// ledgerUnits 台账模式进入推进中后的推进单元:每个问题节点一条。
// 已关闭 / 已上线 / 暂不上线 → done;已解决待确认 / 已移交测试 → wait(等 PM 确认,owner 是主负责 PM,
// 与普通在办节点区分开);逾期各级 → late;其余在办与待启动 / 待开发 → todo
// (负责人在 node.OwnerID,分行在办阶段等 CTO 时 owner 置空由 OwnerName 说话)。
func ledgerUnits(nodes []LedgerNode, in progressInput) []ProgressUnit {
	out := []ProgressUnit{}
	for _, n := range nodes {
		u := ProgressUnit{
			Key: "ledger:" + n.NodeKey, Kind: "ledger", Line: n.Line, NodeKey: n.NodeKey,
			Group: "节点台账", Title: n.Name, DueDate: n.DueDate, State: ProgTodo,
		}
		if nodeTimed(n.State) {
			u.Days = n.RemainDays
			if n.OverdueDays > 0 {
				u.Days = n.OverdueDays
			}
		}
		switch {
		case nodeSettled(n.State):
			u.State, u.Done = ProgDone, true
		case n.State == NodeStateResolved || n.State == NodeStateHandedTest:
			// 等 PM 确认(确认关闭 / 确认测试状态):wait,owner 是主负责 PM
			u.State = ProgWait
			u.OwnerID, u.OwnerName = in.LeadID, in.LeadName
			if n.StateAt != nil {
				u.Days = daysSinceFull(in.Now, n.StateAt)
			}
			if in.leadMine() {
				u.Mine, u.Action = true, "confirm"
			}
		case n.OverdueDays > 0:
			u.State = ProgLate
			u.OwnerID, u.OwnerName = ledgerWaitOwner(n, in)
			if u.OwnerID != "" && u.OwnerID == in.MeID {
				u.Mine, u.Action = true, "view"
			} else if in.Caps.manage() && u.OwnerID != "" {
				u.Action = "remind"
			}
		case n.State == NodeStatePendingStart || n.State == NodeStatePendingDev:
			// 未开始:该节点负责人(或 PM 兼管)启动;分行节点等 CTO 排期(交给 BH 接管的也一样)
			if n.Impl == ImplBranch {
				u.OwnerName = "首席技术官"
			} else {
				u.OwnerID, u.OwnerName = ledgerWaitOwner(n, in)
				if in.leadMine() || (u.OwnerID != "" && u.OwnerID == in.MeID) {
					u.Mine, u.Action = true, "view"
				}
			}
		default:
			u.OwnerID, u.OwnerName = ledgerWaitOwner(n, in)
			if u.OwnerID != "" && u.OwnerID == in.MeID {
				u.Mine, u.Action = true, "view"
			} else if in.Caps.manage() && u.OwnerID != "" {
				u.Action = "remind"
			}
		}
		out = append(out, u)
	}
	return out
}

// ledgerWaitOwner 台账节点现在该动的人:负责人(交给 BH 接管的节点 = 接管人;没接管的总行节点 = 分析时指定的 BH,
// 空 = PM 兼管 → 主负责 PM);分行节点待开发与开发中等 CTO(owner 置空,由 OwnerName 说话),移交后等负责人 / PM 一方。
func ledgerWaitOwner(n LedgerNode, in progressInput) (string, string) {
	switch {
	case n.Impl == ImplBranch && (n.State == NodeStatePendingDev || n.State == NodeStateDeveloping):
		return "", "首席技术官"
	case n.State == NodeStateResolved || n.State == NodeStateHandedTest:
		return in.LeadID, in.LeadName // 等 PM 确认
	case n.OwnerID != "":
		return n.OwnerID, in.Names[n.OwnerID]
	default:
		return in.LeadID, in.LeadName // 总行节点未指定负责人:PM 兼管
	}
}

// confirmUnit 台账模式等 PMO 最终确认:全部节点处理完后的唯一一条
func confirmUnit(in progressInput) []ProgressUnit {
	u := ProgressUnit{Key: "confirm", Kind: "confirm", Group: "评审", State: ProgWait,
		Title: "等项目管理办公室最终确认", OwnerName: "项目管理办公室"}
	if in.Caps.finalReview() {
		u.Mine, u.Action = true, "view"
	}
	return []ProgressUnit{u}
}

// verifyUnit 新流程「PM 核实中」:看流程图、标分行自定义节点、提交判断——判断之前分析写不了
func verifyUnit(in progressInput) []ProgressUnit {
	u := ProgressUnit{Key: "verify", Kind: "verify", Group: "核实", State: ProgTodo,
		Title: "核实流程图，标出分行自定义节点并提交判断"}
	u.OwnerID, u.OwnerName = in.LeadID, in.LeadName
	u.Days = daysSinceFull(in.Now, in.Stage.EnteredAt)
	if in.leadMine() || in.Caps.PMO {
		u.Mine = true
	}
	if in.leadMine() {
		u.Action = "write"
	}
	return []ProgressUnit{u}
}

// motionUnits 新流程「流程优化中」:没登记动议先登记;登记了就等新的进度(7 天没动由提醒说话)
func motionUnits(in progressInput) []ProgressUnit {
	u := ProgressUnit{Key: "motion", Kind: "motion", Group: "流程优化", State: ProgTodo}
	u.OwnerID, u.OwnerName = in.LeadID, in.LeadName
	if in.Motion == nil {
		u.Title = "登记流程优化动议"
		u.Days = daysSinceFull(in.Now, in.Stage.EnteredAt)
	} else if in.Motion.Status != MotionDone {
		u.Title = "上报流程优化动议进度（" + motionStatusLabel(in.Motion.Status) + "）"
		if in.Motion.UpdatedAt != nil {
			u.Days = daysSinceFull(in.Now, in.Motion.UpdatedAt)
		}
	} else {
		// 动议已完成:等 PMO 最终确认,由 confirmUnit 说话,这里不再出一条
		return nil
	}
	if in.leadMine() {
		u.Mine, u.Action = true, "write"
	}
	return []ProgressUnit{u}
}

// computeProgress 推进状态的判定规则,只写这一处。pr 只用到它的状态、承接标记与 CTO 协助现状
func computeProgress(pr *Project, me actor, in progressInput) Progress {
	p := Progress{State: ProgOK, Reason: "一切顺利", Units: []ProgressUnit{}, ExpectedDays: in.ExpectedDays}
	// 进展事件:最近一条距今的整天数;没有任何进展事件时,从当前阶段进入(或项目创建)算起
	p.StalledDays = 0
	switch {
	case in.LastProgress != nil:
		p.StalledDays = daysSinceFull(in.Now, in.LastProgress)
	case in.Stage.EnteredAt != nil:
		p.StalledDays = daysSinceFull(in.Now, in.Stage.EnteredAt)
	default:
		created := pr.CreatedAt
		p.StalledDays = daysSinceFull(in.Now, &created)
	}
	// 项目不在进行中、或还在等指派 PM:一律顺利,没有可数的单元
	if pr.Status != ProjActive || !in.HasPM || !in.StageOK {
		return p
	}
	threshold := stallThreshold(in.ExpectedDays)

	// 单元:台账模式(阶段已通过 = 推进中/待确认)的单元就是节点;其余按承接阶段与其他阶段分
	st, isIntake := pr.intakeStage()
	cur := in.Stage
	intakeLive := isIntake && cur.Seq == st.Seq
	isLedger := pr.ledger() && intakeLive && cur.Status == StageApproved && len(in.LedgerNodes) > 0
	var led LedgerSummary
	if isLedger {
		// 先按当前日期与阈值分级(纯函数路径下调用方可能没预分级),再出单元与摘要
		th := in.Thresholds
		if th.Soon <= 0 {
			th = defaultLedgerThresholds()
		}
		gradeNodes(in.Now, in.LedgerNodes, th)
		p.Units = append(p.Units, ledgerUnits(in.LedgerNodes, in)...)
		if pr.CompletionStatus == CompletionPending {
			p.Units = append(p.Units, confirmUnit(in)...)
		}
		// 台账摘要:进度由节点状态自动汇总
		led = ledgerSummaryOf(in.LedgerNodes)
		p.Ledger = &led
	} else if intakeLive && cur.Status == StageInProgress {
		d := Diagnose(in.AsIs)
		switch {
		case in.NewFlow && in.Branch == BranchMotion:
			// 优化线:三类节点不写原因 / 方案,要盯的只有动议本身(不经过 CTO)
			p.Units = append(p.Units, motionUnits(in)...)
		case in.NewFlow && in.Branch == "":
			// 还没判断:先核实流程图(老流程的原因 / 方案单元不出现)
			p.Units = append(p.Units, verifyUnit(in)...)
		default:
			p.Units = append(p.Units, intakeNodeUnits(d, in.Plans, in, pr.ledger())...)
			p.Units = append(p.Units, intakePlanUnits(d, in, pr.ledger())...)
			p.Units = append(p.Units, intakeSupportUnit(pr, in)...)
		}
		p.Units = append(p.Units, reviewUnit(pr, in)...)
	} else if intakeLive && cur.Status == StageInReview {
		// 方案已锁定:只剩评审与终审要盯,协助请求还开着也继续等
		p.Units = append(p.Units, intakeSupportUnit(pr, in)...)
		p.Units = append(p.Units, reviewUnit(pr, in)...)
		p.Units = append(p.Units, finalUnit(pr, in)...)
	} else {
		p.Units = append(p.Units, itemUnits(in)...)
		p.Units = append(p.Units, reviewUnit(pr, in)...)
	}

	// 单元级「没动静」:该 PM 自己写的单元,项目停了半个预期天数还没动
	for i := range p.Units {
		u := &p.Units[i]
		if u.State == ProgTodo && u.OwnerID != "" && p.StalledDays >= threshold {
			u.State = ProgStall
		}
	}
	sortUnits(p.Units)

	// 计数与项目级状态
	// 「晚了几天」分两种:这一步自己的截止日过了,还是只有其中几件事过了各自的截止日。
	// 台账模式没有阶段:阶段截止日不参与计时,晚与不晚只看节点的结束日分级
	stageLateDays := 0
	if !isLedger {
		stageLateDays = daysPastDate(in.Now, cur.DueDate)
	}
	lateDays, lateUnits := 0, 0
	if stageLateDays > 0 {
		lateDays = stageLateDays
	}
	waitNames := []string{}
	blocks := 0
	for _, u := range p.Units {
		if u.Done {
			p.Done++
			continue
		}
		switch u.State {
		case ProgTodo, ProgStall:
			if in.LeadID != "" && u.OwnerID == in.LeadID {
				p.Todo++
			}
		case ProgWait, ProgLate, ProgBlock:
			p.Waiting++
			if u.State == ProgBlock {
				blocks++
			}
			if u.State == ProgWait {
				if u.Days > p.WaitDays {
					p.WaitDays = u.Days
				}
				if u.OwnerName != "" && !containsStr(waitNames, u.OwnerName) {
					waitNames = append(waitNames, u.OwnerName)
				}
			}
		}
		if u.Mine {
			p.Mine++
		}
		// 「晚了几天」:先按当前阶段的截止日算,阶段没设(或不足)时取超期单元里最多的那个
		if u.State == ProgLate {
			lateUnits++
			if d := daysPastDate(in.Now, u.DueDate); d > 0 {
				if d > lateDays {
					lateDays = d
				}
				if d > p.LateDays {
					p.LateDays = d
				}
			}
		}
	}
	// 台账模式:lateDays = 最长逾期天数(由节点分级汇总,与列表 / 大屏同一口径)
	if isLedger {
		p.LateDays = led.MaxOverdueDays
		lateDays = led.MaxOverdueDays
	}

	switch {
	// 台账模式:项目级状态只由节点等级与等 PM 确认的节点决定,阶段截止日不参与
	case isLedger && led.Overdue1+led.Overdue2+led.Overdue3 > 0:
		p.State = ProgLate
		p.Reason = "逾期 " + itoa(led.Overdue1+led.Overdue2+led.Overdue3) + " 个节点，最长 " + itoa(led.MaxOverdueDays) + " 天"
	case isLedger && led.AwaitingPM > 0:
		p.State = ProgWait
		p.Reason = "等 PM 确认 " + itoa(led.AwaitingPM) + " 个节点"
	case len(p.Units) > 0 && containsState(p.Units, ProgLate):
		p.State = ProgLate
		p.Reason = "这一步晚了 " + itoa(lateDays) + " 天，还差 " + itoa(p.Todo+p.Waiting) + " 件事"
		if stageLateDays <= 0 {
			// 这一步本身没晚,只是其中几件事晚了:别把整步说成晚了
			p.Reason = "有 " + itoa(lateUnits) + " 件事已经晚了，还差 " + itoa(p.Todo+p.Waiting) + " 件事"
		}
	case blocks > 0:
		p.State = ProgBlock
		p.Reason = "有 " + itoa(blocks) + " 件事卡住了"
	// 「没动静」只说 PM 自己手上还有事没做的;事都交出去了就算「在等别人」,不怪 PM
	case p.StalledDays >= threshold && p.Todo > 0:
		p.State = ProgStall
		p.Reason = itoa(p.StalledDays) + " 天没动了，还差 " + itoa(p.Todo+p.Waiting) + " 件事"
	case containsState(p.Units, ProgWait):
		p.State = ProgWait
		p.Reason = "在等 " + waitPhrase(waitNames)
	}
	return p
}

// waitPhrase 在等谁:最多报两个名字,多了只说人数
func waitPhrase(names []string) string {
	if len(names) > 2 {
		return itoa(len(names)) + " 个人"
	}
	return strings.Join(names, "、")
}

func containsStr(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func containsState(units []ProgressUnit, state string) bool {
	for _, u := range units {
		if u.State == state {
			return true
		}
	}
	return false
}

// CapsUserID 当前登录人的 ID(给纯函数用;actor 不放进 input,免得测试里造一堆空字段)
func (in *progressInput) CapsUserID() string { return in.MeID }

// ---- 取数 ----

// progressOf 算一个项目的推进状态。详情、工作台与提醒都从这里走;判定规则只在 computeProgress 一处
func progressOf(ctx context.Context, q runner, pr *Project, me actor) (Progress, error) {
	in, err := loadProgressInput(ctx, q, pr, me)
	if err != nil {
		return Progress{}, err
	}
	return computeProgress(pr, me, *in), nil
}

// loadProgressInput 取齐判定要用的数据(每个项目十来条小查询;列表与大屏按项目循环调用)
func loadProgressInput(ctx context.Context, q runner, pr *Project, me actor) (*progressInput, error) {
	in := &progressInput{Now: time.Now(), MeID: me.ID, Names: map[string]string{}}
	stages, err := stagesTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	if cur, ok := currentStageOf(pr, stages); ok {
		in.Stage, in.StageOK = cur, true
		in.ExpectedDays = pr.expectedDaysAt(cur.Seq)
	}
	if in.AsIs, _, err = asIsStepsTx(ctx, q, pr.ID); err != nil {
		return nil, err
	}
	if in.Plans, err = loadNodePlansTx(ctx, q, pr.ID); err != nil {
		return nil, err
	}
	// 台账模式:推进单元是节点,取台账现状与分级阈值;新流程再取分支判断与动议现状
	if pr.ledger() {
		if in.LedgerNodes, err = loadLedgerNodesTx(ctx, q, pr); err != nil {
			return nil, err
		}
		in.Thresholds = loadLedgerThresholds(ctx, q)
		if exists, val, err := branchStateTx(ctx, q, pr); err != nil {
			return nil, err
		} else if exists {
			in.NewFlow, in.Branch = true, val
		}
		if in.Branch == BranchMotion {
			if m, has, err := loadMotionTx(ctx, q, pr.ID); err != nil {
				return nil, err
			} else if has {
				t := m.UpdatedAt
				in.Motion = &motionBrief{Status: m.Status, UpdatedAt: &t}
			}
		}
	}
	// 成员与主负责 PM
	rows, err := q.QueryContext(ctx, `SELECT m.user_id, u.username, u.display_name, m.role, m.created_at
		FROM project_members m JOIN users u ON u.id = m.user_id
		WHERE m.project_id = $1 ORDER BY m.created_at, u.username`, pr.ID)
	if err != nil {
		return nil, err
	}
	members := []MemberView{}
	for rows.Next() {
		var m MemberView
		var dn string
		if err := rows.Scan(&m.UserID, &m.Username, &dn, &m.Role, &m.AddedAt); err != nil {
			rows.Close()
			return nil, err
		}
		m.DisplayName = displayNameOr(dn, m.Username)
		if m.Role == RolePM {
			in.HasPM = true
		}
		if m.Role == RoleHandler && m.UserID == pr.ManagerID {
			in.ManagerID = m.UserID // 整体交付的 BH 还在项目里且是 BH 才算数
		}
		members = append(members, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	in.LeadID, in.LeadName = leadPmOf(pr, members)
	// 显示名:全量用户目录很小,一次取齐
	urows, err := q.QueryContext(ctx, `SELECT id, COALESCE(NULLIF(display_name, ''), username) FROM users`)
	if err != nil {
		return nil, err
	}
	for urows.Next() {
		var id, name string
		if err := urows.Scan(&id, &name); err != nil {
			urows.Close()
			return nil, err
		}
		in.Names[id] = name
	}
	urows.Close()
	if err := urows.Err(); err != nil {
		return nil, err
	}
	if in.Caps, err = loadCaps(ctx, q, pr.ID, &me); err != nil {
		return nil, err
	}
	// 当前阶段最近一轮评审(有没有都要:评审单元看 pending,终审单元看定论时间)
	rv, err := scanReview(q.QueryRowContext(ctx, `SELECT `+reviewCols+` FROM gate_reviews r
		LEFT JOIN users su ON su.id = r.submitted_by
		WHERE r.project_id = $1 AND r.stage_seq = $2 ORDER BY r.round DESC LIMIT 1`, pr.ID, in.Stage.Seq), pr.template())
	if err == nil {
		in.Review = rv
		if rv.Status == ReviewPending && me.ID != "" {
			var one int
			if err := q.QueryRowContext(ctx, `SELECT 1 FROM gate_reviewers WHERE review_id = $1 AND user_id = $2 AND decision = 'pending'`,
				rv.ID, me.ID).Scan(&one); err == nil {
				in.ReviewMine = true
			} else if !errors.Is(err, sql.ErrNoRows) {
				return nil, err
			}
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if in.Items, err = queryItems(ctx, q, `SELECT `+itemCols+itemFrom+` WHERE w.project_id = $1
		AND w.status IN ('todo','in_progress','blocked','in_review') ORDER BY w.sort_key, w.created_at`, pr.ID); err != nil {
		return nil, err
	}
	// 最近一条进展事件(白名单见 progressEventKinds)
	var last sql.NullTime
	if err := q.QueryRowContext(ctx, `SELECT max(created_at) FROM events
		WHERE project_id = $1 AND kind = ANY($2) AND (kind <> 'item_status' OR detail->>'to' <> 'todo')`,
		pr.ID, progressEventKinds).Scan(&last); err != nil {
		return nil, err
	}
	if last.Valid {
		t := last.Time
		in.LastProgress = &t
	}
	return in, nil
}

// progressEventKinds 算「几天没动了」时的进展事件白名单(按现有代码里实际的 kind 取值):
// 节点原因 / 线上化方案 / 实施方式的写入(intake_solution_updated)、节点确认(intake_node_confirmed)、
// 工作项状态变为非 todo 的任何变化(item_status 由查询按 detail.to 过滤掉退回 todo)、
// 评审的提交 / 表决 / 通过 / 驳回 / 管理员裁决、跳过 CTO 的方案提交(intake_submitted)、
// 进入阶段(回退 / 跳过;正常通过即 review_approved)、加入成员、申请 / 加入 CTO 协助、
// 台账模式的状态与结束日改动(node_state_changed / node_due_changed)与进入推进中(ledger_running)、
// 新流程的分支判断与动议登记 / 进度(branch_decided / motion_registered / motion_progress)。
var progressEventKinds = []string{
	"intake_solution_updated", "intake_node_confirmed",
	"review_submitted", "review_voted", "review_approved", "review_rejected", "review_admin_decided",
	"intake_submitted", "stage_rewound", "stage_skipped",
	"member_added", "cto_support_requested", "cto_support_joined",
	"item_status",
	"node_state_changed", "node_due_changed", "ledger_running",
	eventBranchDecided, eventMotionRegistered, eventMotionProgress,
}

// stalledDaysTx 项目「几天没动了」:最近一条进展事件(progressEventKinds 白名单)距今的整天数;
// 没有进展事件时从当前阶段进入(或项目创建)算起。与 computeProgress 里 p.StalledDays 的口径完全一致,
// 给大屏 ledger.rows 等不走完整推进判定的场景单独取数用。
func stalledDaysTx(ctx context.Context, q runner, pr *Project, stageEnteredAt *time.Time) (int, error) {
	var last sql.NullTime
	if err := q.QueryRowContext(ctx, `SELECT max(created_at) FROM events
		WHERE project_id = $1 AND kind = ANY($2) AND (kind <> 'item_status' OR detail->>'to' <> 'todo')`,
		pr.ID, progressEventKinds).Scan(&last); err != nil {
		return 0, err
	}
	if last.Valid {
		t := last.Time
		return daysSinceFull(time.Now(), &t), nil
	}
	if stageEnteredAt != nil {
		return daysSinceFull(time.Now(), stageEnteredAt), nil
	}
	created := pr.CreatedAt
	return daysSinceFull(time.Now(), &created), nil
}

// lastProgressEventsOf 一组项目各自最近一条进展事件的时间(批量版,大屏聚合用):
// 查询与 stalledDaysTx 的那条完全同一口径(同一份 progressEventKinds 白名单与 item_status 过滤),
// 逐项目「几天没动」在调用方按同一条回退规则(阶段进入 / 项目创建)计算。
func (s *postgresStore) lastProgressEventsOf(ctx context.Context, ids []string) (map[string]time.Time, error) {
	out := map[string]time.Time{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT project_id, max(created_at) FROM events
		WHERE project_id = ANY($1) AND kind = ANY($2) AND (kind <> 'item_status' OR detail->>'to' <> 'todo')
		GROUP BY project_id`, ids, progressEventKinds)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pid string
		var last sql.NullTime
		if err := rows.Scan(&pid, &last); err != nil {
			return nil, err
		}
		if last.Valid {
			out[pid] = last.Time
		}
	}
	return out, rows.Err()
}

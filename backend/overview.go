package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
)

// ---- 组合聚合:工作台与数据大屏共用 ----

type overviewTrend struct {
	Month     string `json:"month"` // YYYY-MM
	Collected int    `json:"collected"`
	Done      int    `json:"done"`
}

type overviewLoad struct {
	UserID  string `json:"userId"`
	Name    string `json:"name"`
	Active  int    `json:"active"`
	Overdue int    `json:"overdue"`
	Blocked int    `json:"blocked"`
}

type overviewNamedCount struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

type overviewEvent struct {
	ID          int64           `json:"id"`
	ProjectID   string          `json:"projectId"`
	ProjectName string          `json:"projectName"`
	Actor       string          `json:"actor"`
	Kind        string          `json:"kind"`
	Detail      json.RawMessage `json:"detail"`
	CreatedAt   time.Time       `json:"createdAt"`
}

// overview 聚合数据。基础部分(计数、阶段分布、待评审、逾期、健康度)工作台与大屏都用,每次都算;
// 带 ?full=1 时再附加趋势、负载、来源、系统涉及度与最新动态(大屏专用)。
type overview struct {
	Collected      int                  `json:"collected"`
	MonthlyNew     int                  `json:"monthlyNew"`
	Active         int                  `json:"active"`
	OnHold         int                  `json:"onHold"`
	Cancelled      int                  `json:"cancelled"`
	Done           int                  `json:"done"`
	Following      int                  `json:"following"` // 兼容旧大屏:等于 active
	ByStage        []int                `json:"byStage"`   // 与 stageKeys / stageNames 一一对应;需求承接阶段拆成「待立项」与「已立项 · 分析中」两格
	StageKeys      []string             `json:"stageKeys"`
	StageNames     []string             `json:"stageNames"`
	PendingReviews int                  `json:"pendingReviews"`
	ReviewWaitDays float64              `json:"reviewWaitDays"`
	OverdueItems   int                  `json:"overdueItems"`
	BlockedItems   int                  `json:"blockedItems"`
	OverdueStages  int                  `json:"overdueStages"`
	ByHealth       map[string]int       `json:"byHealth"`
	MonthlyDone    int                  `json:"monthlyDone"`
	OnTimeRate     *float64             `json:"onTimeRate"`   // 按期完成率;没有可比数据时为 null
	AvgCycleDays   *float64             `json:"avgCycleDays"` // 已完成项目从启动到完成的平均天数;没有数据时为 null
	Trend          []overviewTrend      `json:"trend"`
	PMLoad         []overviewLoad       `json:"pmLoad"`
	DepartmentTop  []overviewNamedCount `json:"departmentTop"`
	SystemTop      []overviewNamedCount `json:"systemTop"`
	RecentEvents   []overviewEvent      `json:"recentEvents"`
	Intake         *IntakeOverview      `json:"intake,omitempty"`   // 需求承接:全池诊断与承接环节的积压(见 intake_store.go)
	Progress       *progressOverview    `json:"progress,omitempty"` // 推进监控:大屏的三块聚合(见 progress.go)
	Ledger         *ledgerOverview      `json:"ledger,omitempty"`   // 台账模式:按等级分组的节点清单与每条流程的进度(见 ledger_store.go)
}

// ledgerOverview 大屏的台账聚合(2026-12-16;2026-12-17 大屏重做二次扩充):
//   - Steps:状态轨——全部台账项目停在七步(待初析 → 待指派 → PM 分析中 → CTO 评估中 →
//     推进中 → 待 PMO 确认 → 已完成)里的哪一步,每步给「N 条流程 · M 个任务」两个数。
//     任务按问题节点算:分析中的流程节点还在分析,按诊断出的问题节点数计(与项目页台账同一份,
//     按 node_key 去重);推进中的按该流程全部节点计(在办与已关闭 / 已上线的都在内,拆分见 NodeStates);
//     待确认与已完成的按已处理完计。
//   - NodeStates:推进中流程的节点按台账状态拆分(固定顺序,合计 = 推进中那一步的任务数)。
//   - Nodes:要盯的节点清单(临期与逾期各级;按等级分组由前端按 grade 渲染),每条带项目名、节点名、
//     状态、逾期天数、现在等谁
//   - Rows:每条台账流程的完成数 / 逾期数 / 最长逾期天数 / 最紧剩余天数与所处大状态(仍只收推进中 / 待确认,
//     PMO 进度总览用);大屏矩阵墙 2026-12-23 起改用 Flows——全部在途流程一行,带所在步与停留天数
//   - Flows:大屏矩阵墙的行,每条在途台账流程一条(待初析 → 待 PMO 确认六步都在;已完成 / 已搁置 /
//     已取消不上墙),见 ledgerFlowRow
//   - PMLoad:PM 负载(主负责 PM 与「整体交给 BH 管理」的代管人按人头,每条流程只记在一个人名下),
//     见 ledgerPmRow。
//
// 整份聚合固定 8 条查询:主查询一条,加上 As-Is 基线 / 台账列 / PM 成员 / 最近进展事件 /
// 节点状态事件首末时间五条批量查询,外加阈值与用户名各一条——与项目数无关。原先「每个项目十来条小查询」
// 的写法在几百条流程时会放大成上千条(文档 24.9 的已知限制),2026-12-17 大屏重做时批量化。
type ledgerOverview struct {
	Projects   int                    `json:"projects"` // 台账模式在推进的项目数(推进中 + 待确认)
	Steps      []ledgerStepCount      `json:"steps"`
	NodeStates []ledgerNodeStateCount `json:"nodeStates"`
	Nodes      []ledgerNodeCard       `json:"nodes"`
	Rows       []ledgerProjectRow     `json:"rows"`
	Flows      []ledgerFlowRow        `json:"flows"`
	PMLoad     []ledgerPmRow          `json:"pmLoad"`
}

// ledgerStepCount 状态轨上的一步:「N 条流程 · M 个任务」
type ledgerStepCount struct {
	Step  string `json:"step"` // triage | assign | advance | assess | running | confirm | done
	Label string `json:"label"`
	Flows int    `json:"flows"` // 停在这一步的流程数
	Tasks int    `json:"tasks"` // 这一步的任务数(问题节点;口径见 ledgerOverview)
}

// ledgerSteps 大屏状态轨的九步(2026-12-25 起加「PM 核实中」「流程优化中」两步,老流程项目不落这两格)。
// 顺序就是流程的先后;在分析的拆到细分环节(待初析 / 待指派 / PM 核实中 / PM 分析中 /
// 流程优化中 / CTO 评估中),与承接页、进度总览的口径一致(intakePhase / ledgerPhaseOf)。
func ledgerStepSlots() []ledgerStepCount {
	return []ledgerStepCount{
		{Step: "triage", Label: "待初析"},
		{Step: "assign", Label: "待指派"},
		{Step: "verify", Label: "PM 核实中"},
		{Step: "advance", Label: "PM 分析中"},
		{Step: "motion", Label: "流程优化中"},
		{Step: "assess", Label: "CTO 评估中"},
		{Step: "running", Label: "推进中"},
		{Step: "confirm", Label: "待 PMO 确认"},
		{Step: "done", Label: "已完成"},
	}
}

// stepAdd 给状态轨上的一步记账(找不到时忽略,调用方只传 ledgerSteps 里有的 step)
func stepAdd(steps []ledgerStepCount, step string, tasks int) {
	for i := range steps {
		if steps[i].Step == step {
			steps[i].Flows++
			steps[i].Tasks += tasks
			return
		}
	}
}

// ledgerNodeStateCount 推进中流程的节点按台账状态的一格
type ledgerNodeStateCount struct {
	State string `json:"state"`
	Label string `json:"label"`
	Count int    `json:"count"`
}

// ledgerNodeStateSlots 推进中节点的状态拆分格:总行四态 + 分行六态 + 暂不上线,固定顺序,
// 数目为 0 的格也带,合计 = 推进中那一步的任务数(状态为空的节点理论上不存在,不计入任何格)。
func ledgerNodeStateSlots() []ledgerNodeStateCount {
	states := []string{
		NodeStatePendingStart, NodeStateRunning, NodeStateResolved, NodeStateClosed,
		NodeStatePendingDev, NodeStateDeveloping, NodeStateHandedTest, NodeStateTesting,
		NodeStateReadyOnline, NodeStateOnline, NodeStatePaused,
	}
	out := make([]ledgerNodeStateCount, 0, len(states))
	for _, s := range states {
		out = append(out, ledgerNodeStateCount{State: s, Label: nodeStateLabel(s)})
	}
	return out
}

func nodeStateAdd(states []ledgerNodeStateCount, state string) {
	for i := range states {
		if states[i].State == state {
			states[i].Count++
			return
		}
	}
}

// ledgerPmRow PM 负载的一行(主负责 PM 或整体交付的代管人,按人头):
//   - Flows:在途(未完成)且记在 TA 名下的流程数,分析中的也算——分析也是 TA 的活
//   - ActiveNodes:在办节点 = 已进入推进中的流程里还没关闭 / 上线 / 暂不上线的节点
//     (分析中的流程还没有台账,不计);全体 PM 的在办之和 = 状态轨「推进中」在办各格的合计
//   - OverdueNodes / ConfirmNodes:在办里逾期的、等 TA 确认(已解决待确认 + 已移交测试)的
//   - MinRemainDays / MaxOverdueDays:最紧在办节点还剩几天(没有计时中的为 -1)、最久逾期天数(无逾期为 0)
type ledgerPmRow struct {
	UserID         string `json:"userId"`
	Name           string `json:"name"`
	Flows          int    `json:"flows"`
	ActiveNodes    int    `json:"activeNodes"`
	OverdueNodes   int    `json:"overdueNodes"`
	ConfirmNodes   int    `json:"confirmNodes"`
	MinRemainDays  int    `json:"minRemainDays"`
	MaxOverdueDays int    `json:"maxOverdueDays"`
}

// ledgerNodeCard 要盯的节点卡片
type ledgerNodeCard struct {
	ProjectID   string `json:"projectId"`
	ProjectName string `json:"projectName"`
	NodeKey     string `json:"nodeKey"`
	Name        string `json:"name"`
	Line        string `json:"line"`
	Impl        string `json:"impl"`
	State       string `json:"state"`
	StateLabel  string `json:"stateLabel"`
	Grade       string `json:"grade"`
	GradeLabel  string `json:"gradeLabel"`
	OverdueDays int    `json:"overdueDays"`
	RemainDays  int    `json:"remainDays"`
	DueDate     string `json:"dueDate"`
	WaitingOn   string `json:"waitingOn"` // 现在等谁(显示名或岗位名)
}

// ledgerNodeCell 矩阵墙上的一格(2026-12-17 大屏二次重做;2026-12-23 起带停留天数)。
// 格子按节点在流程里的先后(步骤序号 → 路径 → 节点标识)排列。Days/DaysKind 的口径:
//   - "state":还没办结的节点,在当前状态里已经停了几天。每次状态变更都写 state_at(进入当前状态的时刻),
//     缺失时退回该节点最近一次台账事件(node_state_changed / node_ledger_created),再退回建档时间
//     (只对待启动 / 待开发这两个初始状态);实在没有为 -1,墙上只显示状态不显示数字
//   - "done":已经办结(已关闭 / 已上线 / 暂不上线)的节点,从上台账(建档)到办结一共用了几天。
//     建档时刻 = 该节点最早一条台账事件(建档与事件同笔写入,同一时刻),退回 intake_passed_at;
//     办结时刻 = state_at,退回最近一条台账事件;两头有一个推不出就为 -1,不编数
type ledgerNodeCell struct {
	State    string `json:"state"`
	Grade    string `json:"grade"`
	Days     int    `json:"days"`     // 见 DaysKind;推不出为 -1
	DaysKind string `json:"daysKind"` // state | done | ""(推不出)
}

// ledgerFlowRow 大屏矩阵墙的一行(2026-12-23 扩充):每条在途台账流程一条——六步(待初析 / 待指派 /
// PM 分析中 / CTO 评估中 / 推进中 / 待 PMO 确认)都上墙,已完成 / 已搁置 / 已取消不上墙。
// 与 Rows(仍只收推进中 / 待确认,PMO 进度总览用)并存;分析中的流程还没有台账,Cells 为空,
// 墙上以「步骤 · 已停 N 天」的牌子代替节点格。
//   - StepDays:在当前这一步已经停了几天。起点按步取(见 flowStepAnchorOf):待初析 = 立项时间,
//     待指派 = 初析完成时间,PM 分析中 = 现任最早一位 PM 到岗时间,CTO 评估中 = 最近一轮评审提交时间,
//     推进中 = 进入推进中时间(intake_passed_at),待确认 = 转待确认时间;起点缺失时为 -1,墙上不显示数字
//   - RunDays:在「推进中」这一步总共几天——推进中 = 到现在为止;待确认 = 从进入推进中到转待确认;
//     其余步骤不适用,为 -1
type ledgerFlowRow struct {
	ProjectID      string           `json:"projectId"`
	ProjectName    string           `json:"projectName"`
	PM             string           `json:"pm"`
	Step           string           `json:"step"`     // triage | assign | advance | assess | running | confirm
	StepLabel      string           `json:"stepLabel"`
	StepDays       int              `json:"stepDays"` // 在当前步停了几天;起点缺失为 -1
	RunDays        int              `json:"runDays"`  // 在「推进中」总共几天;不适用 / 推不出为 -1
	Total          int              `json:"total"`    // 问题节点数(分析中 = 诊断数;推进后 = 台账全部节点)
	Done           int              `json:"done"`
	Overdue        int              `json:"overdue"`
	Overdue1       int              `json:"overdue1"`
	Overdue2       int              `json:"overdue2"`
	Overdue3       int              `json:"overdue3"`
	DueSoon        int              `json:"dueSoon"`
	AwaitingPM     int              `json:"awaitingPm"`
	MaxOverdueDays int              `json:"maxOverdueDays"`
	MinRemainDays  int              `json:"minRemainDays"`
	Cells          []ledgerNodeCell `json:"cells"` // 推进中 / 待确认才有;分析中为空
}

// ledgerProjectRow 每条流程的台账进度
type ledgerProjectRow struct {
	ProjectID      string           `json:"projectId"`
	ProjectName    string           `json:"projectName"`
	PM             string           `json:"pm"`
	Phase          string           `json:"phase"`       // running | confirm(分析中的台账项目不进这份聚合)
	StalledDays    int              `json:"stalledDays"` // 几天没动(与列表接口 progress.stalledDays 同一口径)
	Total          int              `json:"total"`
	Done           int              `json:"done"`
	Overdue        int              `json:"overdue"`
	Overdue1       int              `json:"overdue1"` // 逾期一级 / 二级 / 三级的节点数(矩阵排序与右列计数用)
	Overdue2       int              `json:"overdue2"`
	Overdue3       int              `json:"overdue3"`
	MaxOverdueDays int              `json:"maxOverdueDays"`
	DueSoon        int              `json:"dueSoon"`
	AwaitingPM     int              `json:"awaitingPm"`
	MinRemainDays  int              `json:"minRemainDays"` // 最紧的在办节点还剩几天(计时中的;没有时为 -1)
	Cells          []ledgerNodeCell `json:"cells"`         // 全部节点的格(含已了结),按流程内先后排
}

// progressOverview 大屏「项目推进情况」的三块聚合:要盯的项目、每一步平均花几天、现在大家都在等谁
type progressOverview struct {
	Stalled            int             `json:"stalled"`            // 没动静(active 且 state=stall)的项目数
	Late               int             `json:"late"`               // 已超期(state=late)的项目数
	LongestStalledDays int             `json:"longestStalledDays"` // 最长的没动静天数
	StageDays          []stageDaysStat `json:"stageDays"`
	WaitingOn          []waitingOnStat `json:"waitingOn"`
}

// stageDaysStat 每个阶段平均花几天(已离开的在途的都算;avgDays 保留一位小数)
type stageDaysStat struct {
	Key          string  `json:"key"`
	Name         string  `json:"name"`
	AvgDays      float64 `json:"avgDays"`
	ExpectedDays int     `json:"expectedDays"`
	Hot          bool    `json:"hot"` // 平均天数超过预期
}

// waitingOnStat 现在大家在等谁:所有没完成、在等某个具体用户的单元,按人汇总
type waitingOnStat struct {
	UserID string `json:"userId"`
	Name   string `json:"name"`
	Role   string `json:"role"`
	Days   int    `json:"days"`  // 等这个人的单元里最长的天数
	Units  int    `json:"units"` // 在等这个人的单元数
}

func (s *postgresStore) handleOverview(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	// 大屏 / 进度总览是全局视图,列出的是全部流程:只给看全局的人(管理员、PMO、CTO);
	// 前端导航对其他人已隐藏,这里兜底(见 visibility.go)
	if !a.seesAllProjects() {
		writeError(w, http.StatusForbidden, "数据大屏与进度总览仅对管理员、PMO、CTO 开放")
		return
	}
	ov, err := s.buildOverview(r.Context(), r.URL.Query().Get("full") == "1")
	if err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, ov)
}

func (s *postgresStore) buildOverview(ctx context.Context, full bool) (*overview, error) {
	ov := &overview{ByHealth: map[string]int{"on_track": 0, "at_risk": 0, "off_track": 0}}
	err := s.db.QueryRowContext(ctx, `SELECT
		(SELECT count(*) FROM processes),
		(SELECT count(*) FROM processes WHERE created_at >= date_trunc('month', now())),
		(SELECT count(*) FROM projects WHERE status = 'active'),
		(SELECT count(*) FROM projects WHERE status = 'on_hold'),
		(SELECT count(*) FROM projects WHERE status = 'cancelled'),
		(SELECT count(*) FROM projects WHERE status = 'done'),
		(SELECT count(*) FROM projects WHERE status = 'done' AND completed_at >= date_trunc('month', now()))`).
		Scan(&ov.Collected, &ov.MonthlyNew, &ov.Active, &ov.OnHold, &ov.Cancelled, &ov.Done, &ov.MonthlyDone)
	if err != nil {
		return nil, err
	}
	ov.Following = ov.Active

	if err := s.stageDistribution(ctx, ov); err != nil {
		return nil, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT count(*), COALESCE(avg(extract(epoch FROM now() - submitted_at)) / 86400.0, 0)
		FROM gate_reviews WHERE status = 'pending'`).Scan(&ov.PendingReviews, &ov.ReviewWaitDays); err != nil {
		return nil, err
	}
	ov.ReviewWaitDays = float64(int(ov.ReviewWaitDays*10)) / 10
	// 连表后 status / due_date 两张表都有,必须带表别名
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FILTER (WHERE w.due_date IS NOT NULL AND w.due_date < CURRENT_DATE),
		count(*) FILTER (WHERE w.status = 'blocked')
		FROM work_items w JOIN projects pr ON pr.id = w.project_id
		WHERE pr.status = 'active' AND w.status IN ('todo','in_progress','blocked','in_review')`).Scan(&ov.OverdueItems, &ov.BlockedItems); err != nil {
		return nil, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT count(*)
		FROM projects pr JOIN project_stages ps ON ps.project_id = pr.id AND ps.seq = pr.current_stage
		WHERE pr.status = 'active' AND ps.status IN ('in_progress','in_review')
		  AND ps.due_date IS NOT NULL AND ps.due_date < CURRENT_DATE`).Scan(&ov.OverdueStages); err != nil {
		return nil, err
	}
	hrows, err := s.db.QueryContext(ctx, `SELECT health, count(*) FROM projects WHERE status = 'active' GROUP BY health`)
	if err != nil {
		return nil, err
	}
	for hrows.Next() {
		var h string
		var n int
		if err := hrows.Scan(&h, &n); err != nil {
			hrows.Close()
			return nil, err
		}
		ov.ByHealth[h] = n
	}
	hrows.Close()
	if err := hrows.Err(); err != nil {
		return nil, err
	}
	if !full {
		return ov, nil
	}
	if err := s.overviewFull(ctx, ov); err != nil {
		return nil, err
	}
	return ov, nil
}

// stageDistribution 在途项目的阶段分布。各项目按自己的模板快照取阶段标识,再按当前模板的顺序排列
// 后台改过模板(改名、增减阶段)之后,新旧项目的同一个阶段仍能落在一起。
// 台账项目进入推进中(唯一阶段已通过)后不再落回「已立项 · 分析中」,单列一格「推进中」。
func (s *postgresStore) stageDistribution(ctx context.Context, ov *overview) error {
	current, err := loadStageTemplates(ctx, s.db)
	if err != nil {
		return err
	}
	// 第一个阶段(需求承接)分两格:还没指派 PM 的在「待立项」;PMO 指派了 PM 就算正式立项,记在「已立项 · 分析中」。
	// 口径与看板一致(lib/labels.ts laneOf)
	rows, err := s.db.QueryContext(ctx, `SELECT pr.current_stage, pr.template,
		EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = pr.id AND m.role = $1),
		COALESCE((SELECT st.status FROM project_stages st WHERE st.project_id = pr.id AND st.seq = pr.current_stage), '')
		FROM projects pr WHERE pr.status = 'active'`, RolePM)
	if err != nil {
		return err
	}
	defer rows.Close()
	keys, names := []string{}, []string{}
	counts := map[string]int{}
	ensure := func(key, name string) {
		if _, ok := counts[key]; !ok {
			keys = append(keys, key)
			names = append(names, name)
			counts[key] = 0
		}
	}
	for _, t := range current {
		if t.Key == keyIntake {
			ensure(keyPendingStart, "待立项")
		}
		name := t.Name
		if t.Key == keyIntake {
			name = startedName
		}
		ensure(t.Key, name)
	}
	if ledgerMode(current) {
		ensure(keyLedgerRunning, ledgerRunningName)
	}
	for rows.Next() {
		var seq int
		var raw []byte
		var hasPM bool
		var stageStatus string
		if err := rows.Scan(&seq, &raw, &hasPM, &stageStatus); err != nil {
			return err
		}
		tpl := parseTemplate(raw)
		// 台账项目进入推进中 / 待确认(阶段已通过):单列「推进中」,不再算「分析中」
		if ledgerMode(tpl) && stageStatus == StageApproved {
			ensure(keyLedgerRunning, ledgerRunningName)
			counts[keyLedgerRunning]++
			continue
		}
		key, name := fmt.Sprintf("stage_%d", seq), fmt.Sprintf("阶段 %d", seq)
		if t, ok := templateAt(tpl, seq); ok {
			key, name = t.Key, t.Name
			if t.Key == keyIntake {
				name = startedName
				if !hasPM {
					key = keyPendingStart
				}
			}
		}
		ensure(key, name)
		counts[key]++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	ov.StageKeys, ov.StageNames, ov.ByStage = keys, names, make([]int, len(keys))
	for i, k := range keys {
		ov.ByStage[i] = counts[k]
	}
	return nil
}

func (s *postgresStore) overviewFull(ctx context.Context, ov *overview) error {
	// 按期完成率:有目标完成日且已完成的项目里,按期完成所占比例
	var withDue, onTime int
	if err := s.db.QueryRowContext(ctx, `SELECT count(*),
		count(*) FILTER (WHERE pr.completed_at::date <= pr.due_date)
		FROM projects pr WHERE pr.status = 'done' AND pr.completed_at IS NOT NULL AND pr.due_date IS NOT NULL`).
		Scan(&withDue, &onTime); err != nil {
		return err
	}
	if withDue > 0 {
		v := float64(int(float64(onTime)/float64(withDue)*1000)) / 1000
		ov.OnTimeRate = &v
	}
	var cycles int
	var avg float64
	// 周期 = 启动到完成;补建 / 迁入的历史项目可能带着早于启动时间的完成时间,负时长按 0 计
	if err := s.db.QueryRowContext(ctx, `SELECT count(*), COALESCE(avg(GREATEST(0, extract(epoch FROM pr.completed_at - pr.started_at))) / 86400.0, 0)
		FROM projects pr WHERE pr.status = 'done' AND pr.completed_at IS NOT NULL AND pr.started_at IS NOT NULL`).Scan(&cycles, &avg); err != nil {
		return err
	}
	if cycles > 0 {
		avg = float64(int(avg*10)) / 10
		ov.AvgCycleDays = &avg
	}
	// 需求承接:全池诊断(三类节点合计)与承接环节上的积压
	pool, err := s.intakePool(ctx)
	if err != nil {
		return err
	}
	ov.Intake = pool

	// 推进监控:要盯的项目、每一步平均花几天、现在大家都在等谁
	if err := s.progressAggregates(ctx, ov); err != nil {
		return err
	}

	// 台账模式:按等级分组的节点清单与每条流程的进度
	if err := s.ledgerAggregates(ctx, ov); err != nil {
		return err
	}

	// 近 6 个月:每月新收集的流程数与完成的项目数
	trows, err := s.db.QueryContext(ctx, `WITH m AS (
		SELECT generate_series(date_trunc('month', now()) - interval '5 months', date_trunc('month', now()), interval '1 month') AS start
	)
	SELECT to_char(m.start, 'YYYY-MM'),
		(SELECT count(*) FROM processes p WHERE p.created_at >= m.start AND p.created_at < m.start + interval '1 month'),
		(SELECT count(*) FROM projects pr WHERE pr.completed_at >= m.start AND pr.completed_at < m.start + interval '1 month')
	FROM m ORDER BY m.start`)
	if err != nil {
		return err
	}
	ov.Trend = []overviewTrend{}
	for trows.Next() {
		var p overviewTrend
		if err := trows.Scan(&p.Month, &p.Collected, &p.Done); err != nil {
			trows.Close()
			return err
		}
		ov.Trend = append(ov.Trend, p)
	}
	trows.Close()
	if err := trows.Err(); err != nil {
		return err
	}

	// 项目经理负载:在办项目数,以及这些项目里逾期 / 阻塞的工作项
	lrows, err := s.db.QueryContext(ctx, `WITH pm AS (
		SELECT m.user_id, pr.id AS project_id FROM project_members m JOIN projects pr ON pr.id = m.project_id
		WHERE m.role = 'pm' AND pr.status = 'active'
	)
	SELECT pm.user_id, COALESCE(NULLIF(u.display_name, ''), u.username), count(DISTINCT pm.project_id),
		count(w.id) FILTER (WHERE w.due_date IS NOT NULL AND w.due_date < CURRENT_DATE),
		count(w.id) FILTER (WHERE w.status = 'blocked')
	FROM pm JOIN users u ON u.id = pm.user_id
	LEFT JOIN work_items w ON w.project_id = pm.project_id AND w.status IN ('todo','in_progress','blocked','in_review')
	GROUP BY pm.user_id, u.display_name, u.username
	ORDER BY 3 DESC, 2 LIMIT 8`)
	if err != nil {
		return err
	}
	ov.PMLoad = []overviewLoad{}
	for lrows.Next() {
		var x overviewLoad
		if err := lrows.Scan(&x.UserID, &x.Name, &x.Active, &x.Overdue, &x.Blocked); err != nil {
			lrows.Close()
			return err
		}
		ov.PMLoad = append(ov.PMLoad, x)
	}
	lrows.Close()
	if err := lrows.Err(); err != nil {
		return err
	}

	// 申报部门 TOP5:申报人是自由填写的姓名,按显示名 / 用户名对上用户后取其部门
	drows, err := s.db.QueryContext(ctx, `SELECT COALESCE(NULLIF(u.department, ''), '未登记部门') AS dept, count(*)
		FROM processes p
		LEFT JOIN LATERAL (
			SELECT department FROM users
			WHERE department <> '' AND (display_name = p.applicant OR username = p.applicant)
			ORDER BY created_at LIMIT 1
		) u ON true
		GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 5`)
	if err != nil {
		return err
	}
	ov.DepartmentTop = []overviewNamedCount{}
	for drows.Next() {
		var x overviewNamedCount
		if err := drows.Scan(&x.Name, &x.Count); err != nil {
			drows.Close()
			return err
		}
		ov.DepartmentTop = append(ov.DepartmentTop, x)
	}
	drows.Close()
	if err := drows.Err(); err != nil {
		return err
	}

	if ov.SystemTop, err = s.systemTop(ctx); err != nil {
		return err
	}

	// 最新动态:只取节点性事件(允许名单),细粒度动态不上墙
	erows, err := s.db.QueryContext(ctx, `SELECT e.id, e.project_id, COALESCE(pr.name, ''), e.actor_name, e.kind, e.detail, e.created_at
		FROM events e LEFT JOIN projects pr ON pr.id = e.project_id
		WHERE e.kind = ANY($1) AND (e.kind <> 'intake_triaged' OR e.detail->>'done' = 'true')
		ORDER BY e.created_at DESC, e.id DESC LIMIT 12`, tickerKinds)
	if err != nil {
		return err
	}
	ov.RecentEvents = []overviewEvent{}
	for erows.Next() {
		var e overviewEvent
		if err := erows.Scan(&e.ID, &e.ProjectID, &e.ProjectName, &e.Actor, &e.Kind, &e.Detail, &e.CreatedAt); err != nil {
			erows.Close()
			return err
		}
		ov.RecentEvents = append(ov.RecentEvents, e)
	}
	erows.Close()
	return erows.Err()
}

// progressAggregates 大屏的推进监控聚合:逐个在途项目算一遍推进状态,
// 汇总「要盯的项目」与「大家在等谁」;阶段平均天数另查(含已离开的阶段)。
func (s *postgresStore) progressAggregates(ctx context.Context, ov *overview) error {
	po := &progressOverview{StageDays: []stageDaysStat{}, WaitingOn: []waitingOnStat{}}
	ov.Progress = po
	prs, err := listProjects(ctx, s.db, `WHERE pr.status = 'active'`)
	if err != nil {
		return err
	}
	// 所有人都在等谁:owner 是具体用户的未完成 wait / late / block 单元,按人汇总
	type wait struct {
		units int
		days  int
	}
	waiting := map[string]*wait{}
	for _, pr := range prs {
		p, err := progressOf(ctx, s.db, pr, actor{})
		if err != nil {
			return err
		}
		switch p.State {
		case ProgStall:
			po.Stalled++
		case ProgLate:
			po.Late++
		}
		if p.StalledDays > po.LongestStalledDays {
			po.LongestStalledDays = p.StalledDays
		}
		for _, u := range p.Units {
			if u.Done || u.OwnerID == "" {
				continue
			}
			switch u.State {
			case ProgWait, ProgLate, ProgBlock:
				w := waiting[u.OwnerID]
				if w == nil {
					w = &wait{}
					waiting[u.OwnerID] = w
				}
				w.units++
				if u.Days > w.days {
					w.days = u.Days
				}
			}
		}
	}
	if len(waiting) > 0 {
		users, err := s.ListUsers()
		if err != nil {
			return err
		}
		byID := map[string]*User{}
		for _, u := range users {
			byID[u.ID] = u
		}
		for id, w := range waiting {
			name := ""
			role := ""
			if u := byID[id]; u != nil {
				name, role = displayName(u), u.JobRole
			}
			po.WaitingOn = append(po.WaitingOn, waitingOnStat{UserID: id, Name: name, Role: role, Days: w.days, Units: w.units})
		}
		// 等得最久的在前,最多 5 人
		sort.Slice(po.WaitingOn, func(i, j int) bool {
			if po.WaitingOn[i].Days != po.WaitingOn[j].Days {
				return po.WaitingOn[i].Days > po.WaitingOn[j].Days
			}
			return po.WaitingOn[i].Units > po.WaitingOn[j].Units
		})
		if len(po.WaitingOn) > 5 {
			po.WaitingOn = po.WaitingOn[:5]
		}
	}
	if po.StageDays, err = s.stageDayStats(ctx); err != nil {
		return err
	}
	return nil
}

// ledgerAggregates 大屏的台账聚合:出五样东西——
//   - Steps:全部台账项目(在办 + 已完成)停在七步状态轨的哪一步,「N 条流程 · M 个任务」;
//     还在分析的按细分环节报(待初析 / 待指派 / PM 分析中 / CTO 评估中,口径与 intakePhase 一致),
//     任务数按诊断出的问题节点计;
//   - NodeStates:推进中流程的节点按台账状态的拆分;
//   - Nodes:「要盯的节点」(临期 + 逾期各级,按等级由前端分组),只对已进入推进中 / 待确认的项目算;
//   - Rows:「各流程进度」表,同样只收推进中 / 待确认——还在分析的项目还没有台账,由需求承接的
//     全池诊断与推进监控的单元说话;
//   - Flows:大屏矩阵墙的行(2026-12-23),全部在途的台账项目一条,带所在步与停留天数——
//     用户要求「每条在途需求都上墙,显示流转到了哪一步、停了多久」;
//   - PMLoad:PM 负载(主负责 PM 与整体交付的代管人按人头)。
//
// 全部取数批量化:与项目数无关的固定几条查询(见 ledgerOverview 的注释),几百条流程也不放大。
func (s *postgresStore) ledgerAggregates(ctx context.Context, ov *overview) error {
	lo := &ledgerOverview{
		Steps: ledgerStepSlots(), NodeStates: ledgerNodeStateSlots(),
		Nodes: []ledgerNodeCard{}, Rows: []ledgerProjectRow{}, Flows: []ledgerFlowRow{}, PMLoad: []ledgerPmRow{},
	}
	ov.Ledger = lo

	// 主查询:在办与已完成的台账项目都进状态轨;状态轨 / 进度行 / 大屏墙 / PM 负载要用的字段一次带全
	// (搁置 / 取消的项目不上轨——大屏只回答「推得怎么样」)。评审提交时间用相关子查询取当前阶段
	// 最近一轮(CTO 评估中的「在这步停了几天」按它算),索引 idx_reviews_project 正好覆盖
	rows, err := s.db.QueryContext(ctx, `SELECT pr.id, pr.name, pr.status, pr.completion_status, pr.triage_done_at,
		COALESCE(pr.lead_pm_id,''), COALESCE(pr.manager_id,''), pr.created_at,
		EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = pr.id AND m.role = $1),
		COALESCE((SELECT st.status FROM project_stages st WHERE st.project_id = pr.id AND st.seq = pr.current_stage), ''),
		(SELECT st.entered_at FROM project_stages st WHERE st.project_id = pr.id AND st.seq = pr.current_stage),
		pr.intake_passed_at, pr.completion_requested_at,
		(SELECT g.submitted_at FROM gate_reviews g WHERE g.project_id = pr.id AND g.stage_seq = pr.current_stage ORDER BY g.round DESC LIMIT 1),
		pr.template
		FROM projects pr WHERE pr.status IN ('active','done') ORDER BY pr.updated_at DESC`, RolePM)
	if err != nil {
		return err
	}
	type proj struct {
		id, name, status, completion, stageStatus, leadPM, manager string
		triaged                                                    sql.NullTime
		created                                                    time.Time
		hasPM                                                      bool
		stageEntered, intakePassed, completionReq, reviewSubmitted sql.NullTime
	}
	var prs []proj
	for rows.Next() {
		var x proj
		var raw []byte
		if err := rows.Scan(&x.id, &x.name, &x.status, &x.completion, &x.triaged, &x.leadPM, &x.manager, &x.created,
			&x.hasPM, &x.stageStatus, &x.stageEntered, &x.intakePassed, &x.completionReq, &x.reviewSubmitted, &raw); err != nil {
			rows.Close()
			return err
		}
		if !ledgerMode(parseTemplate(raw)) {
			continue
		}
		prs = append(prs, x)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	ids := make([]string, 0, len(prs))
	for _, p := range prs {
		ids = append(ids, p.id)
	}

	// ---- 批量取数(四条查询,与项目数无关) ----
	// 1) As-Is 基线:每个项目的问题节点都从它来(与 loadLedgerNodesTx 同一份诊断,按 node_key 去重)
	asIs, err := asIsStepsOf(ctx, s.db, ids)
	if err != nil {
		return err
	}
	diags := map[string][]LedgerNode{}
	for pid, steps := range asIs {
		diags[pid] = ledgerNodesFrom(steps, nil)
	}
	// 2) 台账列(intake_node_plans):双线计入的节点按 loadNodePlansTx 同一条规则合并
	plansOf, err := s.nodePlansOf(ctx, ids)
	if err != nil {
		return err
	}
	// 3) 主负责 PM 成员:lead_pm_id 还在 PM 名单里就用它,否则取最早到岗的 PM(与 leadPMIDTx 同口径);
	//    到岗时间顺带记下(现任最早一位 PM 何时进的项目 = 「PM 分析中」这一步的起点)
	pmMembers := map[string][]string{}
	firstPMAt := map[string]time.Time{}
	if len(ids) > 0 {
		mrows, err := s.db.QueryContext(ctx, `SELECT project_id, user_id, created_at FROM project_members
			WHERE role = $1 AND project_id = ANY($2) ORDER BY project_id, created_at, user_id`, RolePM, ids)
		if err != nil {
			return err
		}
		for mrows.Next() {
			var pid, uid string
			var at time.Time
			if err := mrows.Scan(&pid, &uid, &at); err != nil {
				mrows.Close()
				return err
			}
			if _, seen := firstPMAt[pid]; !seen {
				firstPMAt[pid] = at
			}
			pmMembers[pid] = append(pmMembers[pid], uid)
		}
		mrows.Close()
		if err := mrows.Err(); err != nil {
			return err
		}
	}
	// 4) 最近一条进展事件(「几天没动」,与 stalledDaysTx 同一口径)
	lastEvents, err := s.lastProgressEventsOf(ctx, ids)
	if err != nil {
		return err
	}
	// 5) 节点状态事件的首末时间(一条批量):最早一条 ≈ 节点上台账(建档)的时刻——办结节点
	//    「从建档到办结」的起点;最新一条 = 当前状态的进入时刻——state_at 意外缺失时的兜底。
	//    每次状态变更与建档都写事件(见 changeNodeStateTx / initLedgerTx),所以有台账的节点都有
	nodeFirst, nodeLast := map[string]time.Time{}, map[string]time.Time{}
	if len(ids) > 0 {
		erows, err := s.db.QueryContext(ctx, `SELECT project_id, detail->>'nodeKey' AS node_key,
			min(created_at), max(created_at) FROM events
			WHERE project_id = ANY($1) AND kind IN ('node_ledger_created','node_state_changed')
			  AND detail->>'nodeKey' <> ''
			GROUP BY 1, 2`, ids)
		if err != nil {
			return err
		}
		for erows.Next() {
			var pid, nk string
			var first, last time.Time
			if err := erows.Scan(&pid, &nk, &first, &last); err != nil {
				erows.Close()
				return err
			}
			key := pid + "\x00" + nk
			nodeFirst[key], nodeLast[key] = first, last
		}
		erows.Close()
		if err := erows.Err(); err != nil {
			return err
		}
	}

	// 全局一次:分级阈值与用户名表(不再逐项目查)
	th := loadLedgerThresholds(ctx, s.db)
	userByID := map[string]string{}
	if users, err := s.ListUsers(); err == nil {
		for _, u := range users {
			userByID[u.ID] = displayName(u)
		}
	}
	// 6) 分支判断(批量):每个项目最近一次 branch_decided 的分支与时间——新流程项目据此落
	//    「PM 核实中 / 流程优化中」两格,custom 的台账节点全部按分行算
	type branchDecided struct {
		value string
		at    time.Time
	}
	branches := map[string]branchDecided{}
	if len(ids) > 0 {
		brows, err := s.db.QueryContext(ctx, `SELECT DISTINCT ON (project_id) project_id, COALESCE(detail->>'branch',''), created_at
			FROM events WHERE project_id = ANY($1) AND kind = '`+eventBranchDecided+`' ORDER BY project_id, id DESC`, ids)
		if err != nil {
			return err
		}
		for brows.Next() {
			var pid, val string
			var at time.Time
			if err := brows.Scan(&pid, &val, &at); err != nil {
				brows.Close()
				return err
			}
			branches[pid] = branchDecided{value: val, at: at}
		}
		brows.Close()
		if err := brows.Err(); err != nil {
			return err
		}
	}

	now := time.Now()
	// PM 负载的归集:每条流程只记一个人——整体交给 BH 管理的记代管人,其余记主负责 PM
	pmAggs := map[string]*ledgerPmRow{}
	pmOf := func(p proj) string {
		if p.manager != "" {
			return p.manager
		}
		lead := p.leadPM
		members := pmMembers[p.id]
		if lead == "" || len(members) == 0 || !containsID(members, lead) {
			if len(members) > 0 {
				lead = members[0]
			} else {
				lead = ""
			}
		}
		return lead
	}
	stalledOf := func(p proj) int {
		if t, ok := lastEvents[p.id]; ok {
			tt := t
			return daysSinceFull(now, &tt)
		}
		if p.stageEntered.Valid {
			t := p.stageEntered.Time
			return daysSinceFull(now, &t)
		}
		t := p.created
		return daysSinceFull(now, &t)
	}

	for _, p := range prs {
		// 这个项目的全部问题节点(诊断 + 台账列合并),按当前日期与阈值分级;
		// 新流程 custom 分支整条按分行实施,节点全部按分行口径算
		nodes := diags[p.id]
		if plans := plansOf[p.id]; len(plans) > 0 {
			nodes = ledgerNodesFrom(asIs[p.id], plans)
		}
		forceBranchImpl(branches[p.id].value, nodes)
		gradeNodes(now, nodes, th)
		tasks := len(nodes)
		summary := ledgerSummaryOf(nodes)

		// 状态轨:按大状态落格;已完成的不再出 rows(它已经没有在办的节点了)。
		// step 记下它停在哪一步,大屏墙的行(flows)按它落
		var inRows bool
		var step, stepLabel string
		switch {
		case p.status == ProjDone:
			stepAdd(lo.Steps, "done", tasks)
		case p.completion == CompletionPending:
			stepAdd(lo.Steps, "confirm", tasks) // 待确认的项目也进 rows:节点还挂着「待 PMO 最终确认」的牌
			inRows = true
			step, stepLabel = "confirm", "待 PMO 确认"
		case p.stageStatus == StageApproved:
			stepAdd(lo.Steps, "running", tasks)
			inRows = true
			step, stepLabel = "running", "推进中"
			// 推进中的节点按台账状态拆分(状态为空的节点理论上不存在,不计入任何格)
			for _, nd := range nodes {
				if nd.State != "" {
					nodeStateAdd(lo.NodeStates, nd.State)
				}
			}
		case p.stageStatus == StageInReview:
			stepAdd(lo.Steps, "assess", tasks)
			step, stepLabel = "assess", "CTO 评估中"
		case p.hasPM:
			// 新流程的细分:没判断在「PM 核实中」;判断走优化线在「流程优化中」;
			// custom 与老流程一样落「PM 分析中」(键不存在 = 老流程,没有切换标记)
			b, isNew := branches[p.id]
			switch {
			case isNew && b.value == BranchMotion:
				stepAdd(lo.Steps, "motion", tasks)
				step, stepLabel = "motion", "流程优化中"
			case isNew && b.value == "":
				stepAdd(lo.Steps, "verify", tasks)
				step, stepLabel = "verify", "PM 核实中"
			default:
				stepAdd(lo.Steps, "advance", tasks)
				step, stepLabel = "advance", "PM 分析中"
			}
		case p.triaged.Valid:
			stepAdd(lo.Steps, "assign", tasks)
			step, stepLabel = "assign", "待指派"
		default:
			stepAdd(lo.Steps, "triage", tasks)
			step, stepLabel = "triage", "待初析"
		}

		// PM 负载:流程数(分析中的也算,已完成的不算——它不再是任何人的负载);
		// 在办 / 逾期 / 等确认 / 最紧只对有台账的(推进中、待确认)算
		if p.status != ProjDone {
			if owner := pmOf(p); owner != "" {
				a := pmAggs[owner]
				if a == nil {
					a = &ledgerPmRow{UserID: owner, Name: userByID[owner], MinRemainDays: -1}
					pmAggs[owner] = a
				}
				a.Flows++
				if inRows {
					for _, nd := range nodes {
						if nodeFinished(nd.State) || nd.State == NodeStatePaused {
							continue
						}
						a.ActiveNodes++
						if nd.Grade == NodeGradeOverdue1 || nd.Grade == NodeGradeOverdue2 || nd.Grade == NodeGradeOverdue3 {
							a.OverdueNodes++
							if nd.OverdueDays > a.MaxOverdueDays {
								a.MaxOverdueDays = nd.OverdueDays
							}
						}
						if nd.State == NodeStateResolved || nd.State == NodeStateHandedTest {
							a.ConfirmNodes++
						}
						if (nd.Grade == NodeGradeNormal || nd.Grade == NodeGradeSoon) && (a.MinRemainDays == -1 || nd.RemainDays < a.MinRemainDays) {
							a.MinRemainDays = nd.RemainDays
						}
					}
				}
			}
		}

		// ---- 大屏墙的一行(flows):在途的都上墙,六步都在内;已完成 / 已搁置 / 已取消不进 ----
		if p.status == ProjActive && step != "" {
			leadName := userByID[pmOf(p)]
			fr := ledgerFlowRow{
				ProjectID: p.id, ProjectName: p.name, PM: leadName,
				Step: step, StepLabel: stepLabel,
				StepDays: -1, RunDays: -1, MinRemainDays: -1,
				Total:    summary.Total, Done: summary.Done,
				Overdue:  summary.Overdue1 + summary.Overdue2 + summary.Overdue3,
				Overdue1: summary.Overdue1, Overdue2: summary.Overdue2, Overdue3: summary.Overdue3,
				DueSoon:  summary.DueSoon, AwaitingPM: summary.AwaitingPM, MaxOverdueDays: summary.MaxOverdueDays,
				Cells: []ledgerNodeCell{},
			}
			// 「在这步停了几天」:起点按步取(口径见 ledgerFlowRow 注释);起点意外缺失时不显示数字
			var anchor *time.Time
			switch step {
			case "triage":
				anchor = &p.created
			case "assign":
				if p.triaged.Valid {
					anchor = &p.triaged.Time
				}
			case "verify":
				// 核实从 PM 到岗起算(与「PM 分析中」同一把起点)
				if t, ok := firstPMAt[p.id]; ok {
					anchor = &t
				}
			case "advance":
				if t, ok := firstPMAt[p.id]; ok {
					anchor = &t
				}
			case "motion":
				// 优化从提交判断那天起算
				if b, ok := branches[p.id]; ok && !b.at.IsZero() {
					t := b.at
					anchor = &t
				} else if t, ok := firstPMAt[p.id]; ok {
					anchor = &t
				}
			case "assess":
				if p.reviewSubmitted.Valid {
					anchor = &p.reviewSubmitted.Time
				}
			case "running":
				if p.intakePassed.Valid {
					anchor = &p.intakePassed.Time
				}
			case "confirm":
				if p.completionReq.Valid {
					anchor = &p.completionReq.Time
				}
			}
			if anchor != nil {
				fr.StepDays = dayDiff(now, *anchor)
			}
			switch step {
			case "running":
				if p.intakePassed.Valid {
					fr.RunDays = dayDiff(now, p.intakePassed.Time)
				}
			case "confirm":
				// 在「推进中」总共几天:从进入推进中到转待确认(转待确认时间缺失时到今天为止)
				if p.intakePassed.Valid {
					end := now
					if p.completionReq.Valid {
						end = p.completionReq.Time
					}
					fr.RunDays = dayDiff(end, p.intakePassed.Time)
				}
			}
			if inRows {
				fr.MinRemainDays = minRemainOf(nodes)
				fr.Cells = ledgerFlowCells(now, p.id, nodes, p.intakePassed, nodeFirst, nodeLast)
			}
			lo.Flows = append(lo.Flows, fr)
		}

		if !inRows {
			continue
		}
		// 走到这里的只有推进中 / 待确认:出「要盯的节点」与进度行
		leadName := userByID[pmOf(p)]
		row := ledgerProjectRow{
			ProjectID: p.id, ProjectName: p.name, PM: leadName,
			Phase:       phaseOf(p.status, p.completion, p.stageStatus),
			StalledDays: stalledOf(p),
		}
		lo.Projects++
		row.MinRemainDays = minRemainOf(nodes)
		for _, nd := range nodes {
			if nodeFinished(nd.State) || nd.State == NodeStatePaused {
				continue
			}
			if nd.Grade == NodeGradeSoon || nd.Grade == NodeGradeOverdue1 || nd.Grade == NodeGradeOverdue2 || nd.Grade == NodeGradeOverdue3 {
				waiting := ""
				switch {
				case nd.State == NodeStateResolved || nd.State == NodeStateHandedTest:
					waiting = "PM " + leadName
				case nd.Impl == ImplBranch && (nd.State == NodeStatePendingDev || nd.State == NodeStateDeveloping):
					waiting = "CTO"
				case nd.OwnerID != "":
					waiting = userByID[nd.OwnerID]
				default:
					waiting = "PM " + leadName
				}
				lo.Nodes = append(lo.Nodes, ledgerNodeCard{
					ProjectID: p.id, ProjectName: p.name, NodeKey: nd.NodeKey, Name: nd.Name,
					Line: nd.Line, Impl: nd.Impl, State: nd.State, StateLabel: nodeStateLabel(nd.State),
					Grade: nd.Grade, GradeLabel: nodeGradeLabel(nd.Grade),
					OverdueDays: nd.OverdueDays, RemainDays: nd.RemainDays, DueDate: nd.DueDate, WaitingOn: waiting,
				})
			}
		}
		row.Total, row.Done = summary.Total, summary.Done
		row.Overdue = summary.Overdue1 + summary.Overdue2 + summary.Overdue3
		row.Overdue1, row.Overdue2, row.Overdue3 = summary.Overdue1, summary.Overdue2, summary.Overdue3
		row.MaxOverdueDays, row.DueSoon, row.AwaitingPM = summary.MaxOverdueDays, summary.DueSoon, summary.AwaitingPM
		row.Cells = ledgerFlowCells(now, p.id, nodes, p.intakePassed, nodeFirst, nodeLast)
		lo.Rows = append(lo.Rows, row)
	}

	// PM 负载按从重到轻排:在办节点多的在前,同数看逾期、等确认、流程数
	for _, a := range pmAggs {
		lo.PMLoad = append(lo.PMLoad, *a)
	}
	sort.Slice(lo.PMLoad, func(i, j int) bool {
		a, b := lo.PMLoad[i], lo.PMLoad[j]
		if a.ActiveNodes != b.ActiveNodes {
			return a.ActiveNodes > b.ActiveNodes
		}
		if a.OverdueNodes != b.OverdueNodes {
			return a.OverdueNodes > b.OverdueNodes
		}
		if a.ConfirmNodes != b.ConfirmNodes {
			return a.ConfirmNodes > b.ConfirmNodes
		}
		if a.Flows != b.Flows {
			return a.Flows > b.Flows
		}
		return a.Name < b.Name
	})
	return nil
}

// containsID 判断 id 是否在列表里(小列表,线性即可)
func containsID(list []string, id string) bool {
	for _, x := range list {
		if x == id {
			return true
		}
	}
	return false
}

// minRemainOf 最紧的在办节点还剩几天(只数计时中的正常 / 临期,逾期的另有 maxOverdueDays 说话);没有为 -1
func minRemainOf(nodes []LedgerNode) int {
	min := -1
	for _, nd := range nodes {
		if nodeFinished(nd.State) || nd.State == NodeStatePaused {
			continue
		}
		if nd.Grade == NodeGradeNormal || nd.Grade == NodeGradeSoon {
			if min == -1 || nd.RemainDays < min {
				min = nd.RemainDays
			}
		}
	}
	return min
}

// ledgerFlowCells 一条流程的矩阵格(带停留天数):按节点在流程里的先后(步骤序号 → 路径 → 节点标识)
// 排序,rows 与大屏墙的 flows 共用这一份。格子的含义靠大屏图例说明;天数的口径见 ledgerNodeCell。
// nodeFirst / nodeLast 以「项目 ID + 节点标识」为键(见 ledgerAggregates 的第 5 条批量查询)。
func ledgerFlowCells(now time.Time, projectID string, nodes []LedgerNode, ledgerAt sql.NullTime, nodeFirst, nodeLast map[string]time.Time) []ledgerNodeCell {
	sorted := make([]LedgerNode, len(nodes))
	copy(sorted, nodes)
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].Step != sorted[j].Step {
			return sorted[i].Step < sorted[j].Step
		}
		if sorted[i].Path != sorted[j].Path {
			return sorted[i].Path < sorted[j].Path
		}
		return sorted[i].NodeKey < sorted[j].NodeKey
	})
	cells := make([]ledgerNodeCell, 0, len(sorted))
	for _, nd := range sorted {
		var first, last *time.Time
		if t, ok := nodeFirst[projectID+"\x00"+nd.NodeKey]; ok {
			tt := t
			first = &tt
		}
		if t, ok := nodeLast[projectID+"\x00"+nd.NodeKey]; ok {
			tt := t
			last = &tt
		}
		days, kind := flowCellDays(now, nd, ledgerAt, first, last)
		cells = append(cells, ledgerNodeCell{State: nd.State, Grade: nd.Grade, Days: days, DaysKind: kind})
	}
	return cells
}

// flowCellDays 矩阵格的停留天数(口径见 ledgerNodeCell 注释):
// 办结节点(已关闭 / 已上线 / 暂不上线)给「从上台账到办结」的总天数(kind=done);
// 其余有状态的节点给「在当前状态里已停几天」(kind=state)。推不出时返回 -1 与空串。
func flowCellDays(now time.Time, nd LedgerNode, ledgerAt sql.NullTime, first, last *time.Time) (int, string) {
	if nodeSettled(nd.State) {
		end := nd.StateAt
		if end == nil {
			end = last
		}
		start := first
		if start == nil && ledgerAt.Valid {
			t := ledgerAt.Time
			start = &t
		}
		if end == nil || start == nil {
			return -1, ""
		}
		return dayDiff(*end, *start), "done"
	}
	if nd.State == "" {
		return -1, ""
	}
	start := nd.StateAt
	if start == nil {
		start = last // 最近一次状态变更事件 = 当前状态的进入时刻(每次变更都写事件)
	}
	if start == nil && (nd.State == NodeStatePendingStart || nd.State == NodeStatePendingDev) && ledgerAt.Valid {
		t := ledgerAt.Time // 初始状态是建档那笔写下的,建档时间就是进入状态的时间
		start = &t
	}
	if start == nil {
		return -1, ""
	}
	return dayDiff(now, *start), "state"
}

// phaseOf 台账项目的大状态(ledgerPhaseOf 的散装版:主查询不再取整只 Project)
func phaseOf(status, completion, stageStatus string) string {
	if status == ProjDone {
		return PhaseLedgerDone
	}
	if completion == CompletionPending {
		return PhaseLedgerConfirm
	}
	if stageStatus == StageApproved {
		return PhaseLedgerRunning
	}
	return PhaseLedgerIntake
}

// stageDayStats 每个阶段平均花几天:已离开(entered_at → exited_at)与仍在途(entered_at → now)
// 的都算,按阶段标识归并,按当前模板的顺序排;hot = 平均天数超过这个阶段的预期天数。
// 后台改过模板之后,新旧项目的同一个阶段仍按标识落在一起(与 stageDistribution 同一口径)。
func (s *postgresStore) stageDayStats(ctx context.Context) ([]stageDaysStat, error) {
	current, err := loadStageTemplates(ctx, s.db)
	if err != nil {
		return nil, err
	}
	type agg struct {
		name       string
		sum, count float64
		expected   int
	}
	order := []string{}
	aggs := map[string]*agg{}
	ensure := func(key, name string, expected int) *agg {
		if a, ok := aggs[key]; ok {
			return a
		}
		a := &agg{name: name, expected: expected}
		aggs[key] = a
		order = append(order, key)
		return a
	}
	for _, t := range current {
		ensure(t.Key, t.Name, expectedDaysOf(t))
	}
	rows, err := s.db.QueryContext(ctx, `SELECT ps.seq, ps.status, ps.entered_at, ps.exited_at, pr.template
		FROM project_stages ps JOIN projects pr ON pr.id = ps.project_id
		WHERE ps.entered_at IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	now := time.Now()
	for rows.Next() {
		var seq int
		var status string
		var tpl []byte
		var entered, exited sql.NullTime
		if err := rows.Scan(&seq, &status, &entered, &exited, &tpl); err != nil {
			return nil, err
		}
		// 台账项目进入推进中(唯一的阶段已通过)后,这个「阶段」不再是停留中的一步:不算阶段停留天数。
		// 还在分析中的台账项目照常计入「分析定责」的平均停留
		if ledgerMode(parseTemplate(tpl)) && (status == StageApproved || status == StageSkipped) {
			continue
		}
		key, name := fmt.Sprintf("stage_%d", seq), fmt.Sprintf("阶段 %d", seq)
		expected := 10
		if t, ok := templateAt(parseTemplate(tpl), seq); ok {
			key, name, expected = t.Key, t.Name, expectedDaysOf(t)
		}
		exit := now
		if exited.Valid {
			exit = exited.Time
		}
		days := exit.Sub(entered.Time).Hours() / 24
		if days < 0 {
			days = 0
		}
		a := ensure(key, name, expected)
		a.sum, a.count = a.sum+days, a.count+1
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]stageDaysStat, 0, len(order))
	for _, key := range order {
		a := aggs[key]
		if a.count == 0 {
			continue // 没有数据就不会误导:这一步不出现
		}
		avg := float64(int(a.sum/a.count*10)) / 10
		out = append(out, stageDaysStat{Key: key, Name: a.name, AvgDays: avg, ExpectedDays: a.expected, Hot: avg > float64(a.expected)})
	}
	return out, nil
}

// tickerKinds 大屏"最新动态"只展示这些节点性事件。用允许名单而不是排除名单:
// 逐票表决、逐条建任务、评论这类细粒度动态不上墙,以后新增的事件类型也不会意外漏上来。
// 需求承接里上墙的是三个节点:完成初级分析、终审通过、终审退回(intake_triaged 只取「完成」的那一条,
// 中途的填写也是这个类型,由上面的查询按 detail.done 过滤)。
var tickerKinds = []string{
	"project_created", "review_submitted", "review_approved", "review_rejected", "review_withdrawn", "review_admin_decided",
	"stage_rewound", "stage_skipped", "project_status",
	"intake_triaged", "intake_final_passed", "intake_final_returned",
}

// systemTop 线上系统涉及度:要读全部流程定义,是大屏里最重的一项,所以缓存 30 秒(大屏自己也是 30 秒刷一次)。
// 缓存挂在 store 实例上(见 postgresStore.systemTopCache)。
func (s *postgresStore) systemTop(ctx context.Context) ([]overviewNamedCount, error) {
	s.systemTopCache.Lock()
	if s.systemTopCache.data != nil && time.Since(s.systemTopCache.at) < 30*time.Second {
		data := s.systemTopCache.data
		s.systemTopCache.Unlock()
		return data, nil
	}
	s.systemTopCache.Unlock()

	procs, err := s.List()
	if err != nil {
		return nil, err
	}
	counts := map[string]int{}
	for _, p := range procs {
		seen := map[string]bool{}
		for _, name := range processSystems(p) {
			if !seen[name] {
				seen[name] = true
				counts[name]++
			}
		}
	}
	out := topNamedCounts(counts, 8)
	s.systemTopCache.Lock()
	s.systemTopCache.at, s.systemTopCache.data = time.Now(), out
	s.systemTopCache.Unlock()
	return out, nil
}

// processSystems 一条流程里线上步骤引用的系统(去重;口径与流程改善指标的"涉及系统数"一致,
// 判断节点分支内的线上步骤同样计入)
func processSystems(p *Process) []string {
	var out []string
	seen := map[string]bool{}
	add := func(name string) {
		if n := strings.TrimSpace(name); n != "" && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	for _, st := range p.Steps {
		if isDecision(st) {
			for _, opt := range st.Options {
				for _, bs := range opt.Steps {
					if stepMode(bs) == "online" {
						add(bs.Online.SystemName)
					}
				}
			}
			continue
		}
		if st.Countersign {
			for _, pt := range st.Parties {
				for _, sub := range pt.SubSteps {
					if strings.TrimSpace(sub.Name) != "" && subOnline(sub) {
						add(sub.Online.SystemName)
					}
				}
			}
			continue
		}
		if stepMode(st) == "online" {
			add(st.Online.SystemName)
		}
	}
	return out
}

// topNamedCounts 按数量从多到少(同数按名称)取前 n 项
func topNamedCounts(counts map[string]int, n int) []overviewNamedCount {
	out := make([]overviewNamedCount, 0, len(counts))
	for k, v := range counts {
		out = append(out, overviewNamedCount{Name: k, Count: v})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Name < out[j].Name
	})
	if len(out) > n {
		out = out[:n]
	}
	return out
}

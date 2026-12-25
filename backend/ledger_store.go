package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
)

// 台账模式的存储与调度:节点台账扩展现有 intake_node_plans 表(按 node_key 去重的那份),
// 不另起一套节点表;结束日的语义沿用它的 due_date 列。改动记录与状态变化写进 events。

// settingsSchema 极简键值设置表(幂等):后台设置用,目前只放逾期分级的四个天数阈值。
// 节点台账的五列(owner_id / state / state_note / state_at / state_by)加在 intakeSchema 里。
const settingsSchema = `
CREATE TABLE IF NOT EXISTS app_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);`

// ---- 设置:逾期分级的四个天数阈值 ----

const (
	settingDueSoon  = "ledger_due_soon_days"
	settingOverdue1 = "ledger_overdue1_days"
	settingOverdue2 = "ledger_overdue2_days"
	settingOverdue3 = "ledger_overdue3_days"
)

// loadLedgerThresholds 读阈值设置;没配置或配置坏了按默认值(单条主键查询,表极小)。
func loadLedgerThresholds(ctx context.Context, q runner) ledgerThresholds {
	th := defaultLedgerThresholds()
	rows, err := q.QueryContext(ctx, `SELECT key, value FROM app_settings WHERE key = ANY($1)`,
		[]string{settingDueSoon, settingOverdue1, settingOverdue2, settingOverdue3})
	if err != nil {
		return th
	}
	defer rows.Close()
	vals := map[string]int{}
	for rows.Next() {
		var k, v string
		if rows.Scan(&k, &v) == nil {
			var n int
			if _, err := fmt.Sscanf(v, "%d", &n); err == nil {
				vals[k] = n
			}
		}
	}
	if v, ok := vals[settingDueSoon]; ok {
		th.Soon = v
	}
	if v, ok := vals[settingOverdue1]; ok {
		th.Over1 = v
	}
	if v, ok := vals[settingOverdue2]; ok {
		th.Over2 = v
	}
	if v, ok := vals[settingOverdue3]; ok {
		th.Over3 = v
	}
	return th.normalize()
}

// saveThresholdsTx 写阈值设置(仅管理员;UPERT,幂等)
func saveThresholdsTx(ctx context.Context, q runner, th ledgerThresholds) error {
	for k, v := range map[string]int{
		settingDueSoon: th.Soon, settingOverdue1: th.Over1, settingOverdue2: th.Over2, settingOverdue3: th.Over3,
	} {
		if _, err := q.ExecContext(ctx, `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
			ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, k, itoa(v)); err != nil {
			return err
		}
	}
	return nil
}

// ---- 台账节点读取 ----

// gradeNodes 按当前日期与阈值给一组节点算分级
func gradeNodes(now time.Time, nodes []LedgerNode, th ledgerThresholds) {
	for i := range nodes {
		nodes[i].Grade, nodes[i].OverdueDays, nodes[i].RemainDays = ledgerGrade(now, nodes[i].DueDate, nodes[i].State, th)
	}
}

// loadLedgerNodesTx 一个项目的台账节点:问题节点按诊断顺序(线下 → 移动端 → 不互通去重),
// 台账数据按 node_key 从 intake_node_plans 合并读出。还没有台账(分析未提交)的节点 state 为空。
// 新流程判断 custom 后整条按分行实施:全部节点按分行口径出(建档即待开发,推进归 CTO 线)。
func loadLedgerNodesTx(ctx context.Context, q runner, pr *Project) ([]LedgerNode, error) {
	asIs, _, err := asIsStepsTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	plans, err := loadNodePlansTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	branch, err := projectBranchTx(ctx, q, pr)
	if err != nil {
		return nil, err
	}
	nodes := ledgerNodesFrom(asIs, plans)
	forceBranchImpl(branch, nodes)
	return nodes, nil
}

// forceBranchImpl 新流程 custom 分支:全部台账节点按分行实施算(调用方已有分支取值时复用,
// 大屏的批量聚合不走逐项目查询)
func forceBranchImpl(branch string, nodes []LedgerNode) {
	if branch != BranchCustom {
		return
	}
	for i := range nodes {
		nodes[i].Impl = ImplBranch
	}
}

// ledgerNodesFrom 一份 As-Is 步骤 + 台账列 → 这个项目的台账节点。
// loadLedgerNodesTx 与大屏的批量聚合(overview.go 的 ledgerAggregates)共用这一份,
// 节点清单与顺序完全一致,改一处要同步另一处。plans 为 nil 时节点只有诊断信息(state 为空)。
func ledgerNodesFrom(asIs []Step, plans map[string]NodePlan) []LedgerNode {
	d := Diagnose(asIs)
	out := []LedgerNode{}
	for _, ref := range problemNodeRefs(d) {
		pl := plans[ref.Key]
		out = append(out, LedgerNode{
			Line: firstLineOf(ref.Key, d), NodeKey: ref.Key, Name: ref.Name, Step: ref.Step,
			Path: ref.Path, System: ref.System, From: ref.From,
			Impl: pl.Impl, State: pl.State, StateNote: pl.StateNote, StateAt: pl.StateAt, StateBy: pl.StateBy,
			OwnerID: pl.OwnerID, DueDate: pl.DueDate, Reason: pl.Reason, Plan: pl.Plan,
		})
	}
	return out
}

// firstLineOf 节点第一次出现的推进线(线下 → 移动端 → 不互通的顺序,与 problemNodeRefs 一致)
func firstLineOf(key string, d Diagnosis) string {
	for _, line := range []string{LineOffline, LineMobile, LineInterop} {
		for _, ref := range d.refs(line) {
			if ref.Key == key {
				return line
			}
		}
	}
	return ""
}

// initLedgerTx 进入「推进中」时建立台账:每个问题节点一行,按实施方式给初始状态
// (总行待启动 / 分行待开发),结束日沿用分析时填的 due_date。幂等:已有状态的不动。
// 返回建立台账的节点数(0 = 之前已建过)。
func initLedgerTx(ctx context.Context, tx *sql.Tx, pr *Project, a *actor) (int, error) {
	nodes, err := loadLedgerNodesTx(ctx, tx, pr)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, nd := range nodes {
		if nd.State != "" {
			continue
		}
		state := NodeStatePendingStart
		if nd.Impl == ImplBranch {
			state = NodeStatePendingDev
		}
		// 负责人:交给 BH 接管的节点(总行或分行)就是接管人,接管人有权改状态;没接管的分行节点是 CTO 岗位
		// (owner_id 留空);没接管的总行节点用分析时指定的 BH(可能为空 = PM 兼管)
		if _, err := tx.ExecContext(ctx, `UPDATE intake_node_plans SET state = $3, state_note = $4, state_at = now(), state_by = $5,
			owner_id = CASE WHEN assignee_id <> '' THEN assignee_id ELSE owner_id END
			WHERE project_id = $1 AND node_key = $2 AND state = ''`,
			pr.ID, nd.NodeKey, state, "进入推进中", userIDOf(a)); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

func userIDOf(a *actor) string {
	if a == nil {
		return ""
	}
	return a.ID
}

// allNodesSettledTx 全部问题节点都已关闭 / 已上线 / 暂不上线(最终确认的门槛)
func allNodesSettledTx(ctx context.Context, q runner, pr *Project) (bool, int, error) {
	nodes, err := loadLedgerNodesTx(ctx, q, pr)
	if err != nil {
		return false, 0, err
	}
	if len(nodes) == 0 {
		return false, 0, nil
	}
	waiting := 0
	for _, n := range nodes {
		if !nodeSettled(n.State) {
			waiting++
		}
	}
	return waiting == 0, waiting, nil
}

// maybeAutoConfirmTx 全部节点处理完后,项目自动从「推进中」切到「待 PMO 确认」:不用 PM 提交,
// 写 completion_status = pending,通知 PMO 岗位(管理员不因为身份被当成确认的经办人)。幂等:只在 running 态切换。
func maybeAutoConfirmTx(ctx context.Context, tx *sql.Tx, pr *Project) error {
	if pr.Status != ProjActive || pr.CompletionStatus != "" || pr.FinalStatus != "" {
		return nil
	}
	ok, _, err := allNodesSettledTx(ctx, tx, pr)
	if err != nil || !ok {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE projects SET completion_status = $2, completion_requested_at = now(),
		completion_requested_by = '', completion_note = '全部节点已处理完,系统自动提交最终确认' WHERE id = $1`,
		pr.ID, CompletionPending); err != nil {
		return err
	}
	if err := addEventTx(ctx, tx, pr.ID, "project", "", nil, "ledger_confirm_pending", map[string]any{
		"auto": true, "note": "全部节点已关闭、上线或暂不上线",
	}); err != nil {
		return err
	}
	pmos, err := usersWithJobTx(ctx, tx, RoleViewer)
	if err != nil {
		return err
	}
	// 最终确认的待办只发 PMO 岗位(2026-12-23 用户定的:管理员不因为身份被当成节点的经办人)
	return notifyManyTx(ctx, tx, userIDs(pmos), "ledger_confirm_pending", pr.ID, "", "",
		"「"+pr.Name+"」的全部节点已处理完,请你最终确认", "ledger_confirm_pending:"+pr.ID)
}

// ---- 台账视图 ----

// ledgerNodeView GET /api/projects/{id}/ledger 里的一个节点
type ledgerNodeView struct {
	Line        string              `json:"line"`
	LineTitle   string              `json:"lineTitle"`
	NodeKey     string              `json:"nodeKey"`
	Name        string              `json:"name"`
	Step        int                 `json:"step"`
	Path        string              `json:"path,omitempty"`
	System      string              `json:"system,omitempty"`
	From        string              `json:"from,omitempty"`
	Impl        string              `json:"impl"`
	ImplLabel   string              `json:"implLabel"`
	State       string              `json:"state"`
	StateLabel  string              `json:"stateLabel"`
	StateNote   string              `json:"stateNote"`
	StateAt     *time.Time          `json:"stateAt"`
	StateByName string              `json:"stateByName"`
	OwnerID     string              `json:"ownerId"`
	OwnerName   string              `json:"ownerName"` // 空 + OwnerIsPM = PM 兼管;分行节点恒为空(负责人是 CTO)
	OwnerIsPM   bool                `json:"ownerIsPm"`
	OwnerIsCTO  bool                `json:"ownerIsCto"`
	DueDate     string              `json:"dueDate"`
	Grade       string              `json:"grade"`
	GradeLabel  string              `json:"gradeLabel"`
	OverdueDays int                 `json:"overdueDays"`
	RemainDays  int                 `json:"remainDays"`
	Timed       bool                `json:"timed"`
	Reason      string              `json:"reason"`
	Plan        string              `json:"plan"`
	WaitingOn   string              `json:"waitingOn"` // 现在等谁(显示名或岗位名;没有要等的人为空)
	WaitingOnID string              `json:"waitingOnId"`
	Can         map[string]bool     `json:"can"`
	Transitions []string            `json:"transitions"` // 当前允许的目标状态
	History     []ledgerHistoryItem `json:"history"`
}

// ledgerHistoryItem 一个节点的状态 / 结束日改动记录(取自 events 时间线)
type ledgerHistoryItem struct {
	Kind string    `json:"kind"` // node_state_changed | node_due_changed
	At   time.Time `json:"at"`
	By   string    `json:"by"`
	From string    `json:"from,omitempty"`
	To   string    `json:"to,omitempty"`
	Note string    `json:"note,omitempty"`
}

// LedgerView 台账的完整视图
type LedgerView struct {
	Phase       string           `json:"phase"` // running | confirm | done(分析阶段看 /intake)
	ProjectName string           `json:"projectName"`
	ProjectDue  string           `json:"projectDue"` // 项目目标完成日(改结束日的边界)
	Status      string           `json:"status"`
	Completion  string           `json:"completionStatus"`
	Summary     LedgerSummary    `json:"summary"`
	Nodes       []ledgerNodeView `json:"nodes"`
	Can         map[string]bool  `json:"can"`
}

// sortLedgerNodes 按要紧程度排:逾期久的在前,其余按剩余天数,未开始的最后
func sortLedgerNodes(nodes []ledgerNodeView) {
	sort.SliceStable(nodes, func(i, j int) bool {
		si, sj := nodeGradeSeverity[nodes[i].Grade], nodeGradeSeverity[nodes[j].Grade]
		if si != sj {
			return si < sj
		}
		if nodes[i].Grade == NodeGradeOverdue1 || nodes[i].Grade == NodeGradeOverdue2 || nodes[i].Grade == NodeGradeOverdue3 {
			return nodes[i].OverdueDays > nodes[j].OverdueDays
		}
		return nodes[i].DueDate < nodes[j].DueDate
	})
}

// waitingOnOf 这个节点现在等谁(卡片上的一句)
func waitingOnOf(n ledgerNodeView) (string, string) {
	switch {
	case nodeFinished(n.State) || n.State == NodeStatePaused:
		return "", ""
	case n.State == NodeStateResolved || n.State == NodeStateHandedTest:
		return "PM", "" // 等 PM 确认(确认关闭 / 确认测试状态)
	case n.Impl == ImplBranch && (n.State == NodeStatePendingDev || n.State == NodeStateDeveloping):
		return "CTO", ""
	case n.OwnerID != "":
		return n.OwnerName, n.OwnerID
	default:
		return n.OwnerName, "" // PM 兼管(OwnerName 已填主负责 PM)
	}
}

// buildLedgerView 台账完整视图。names 是用户目录;th 是分级阈值。
func buildLedgerView(ctx context.Context, q runner, pr *Project, a *actor, c caps, names map[string]string, leadID, leadName string, th ledgerThresholds) (*LedgerView, error) {
	nodes, err := loadLedgerNodesTx(ctx, q, pr)
	if err != nil {
		return nil, err
	}
	phase, err := ledgerPhaseTx(ctx, q, pr)
	if err != nil {
		return nil, err
	}
	gradeNodes(time.Now(), nodes, th)
	v := &LedgerView{
		Phase:       phase,
		ProjectName: pr.Name,
		ProjectDue:  pr.DueDate,
		Status:      pr.Status,
		Completion:  pr.CompletionStatus,
		Nodes:       []ledgerNodeView{},
		Can:         map[string]bool{},
	}
	// 节点的状态与结束日改动记录:一次查出,按节点归并
	history, err := ledgerHistoryTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	active := pr.Status == ProjActive && pr.CompletionStatus != CompletionPending && pr.FinalStatus == ""
	for _, nd := range nodes {
		nv := ledgerNodeView{
			Line: nd.Line, LineTitle: intakeLineTitle(nd.Line), NodeKey: nd.NodeKey, Name: nd.Name, Step: nd.Step,
			Path: nd.Path, System: nd.System, From: nd.From,
			Impl: nd.Impl, ImplLabel: implLabel(nd.Impl),
			State: nd.State, StateLabel: nodeStateLabel(nd.State), StateNote: nd.StateNote, StateAt: nd.StateAt,
			StateByName: names[nd.StateBy],
			OwnerID:     nd.OwnerID, DueDate: nd.DueDate,
			Grade: nd.Grade, GradeLabel: nodeGradeLabel(nd.Grade), OverdueDays: nd.OverdueDays, RemainDays: nd.RemainDays,
			Timed:  nodeTimed(nd.State),
			Reason: nd.Reason, Plan: nd.Plan,
			Can:         map[string]bool{},
			Transitions: []string{},
			History:     history[nd.NodeKey],
		}
		if nv.History == nil {
			nv.History = []ledgerHistoryItem{}
		}
		// 负责人:交给 BH 接管的节点(总行或分行) = 接管人;没接管的总行节点 = 分析时指定的 BH(空 = PM 兼管,
		// 显示主负责 PM);没接管的分行节点 = CTO 岗位
		isOwner := nd.OwnerID != "" && a != nil && nd.OwnerID == a.ID
		switch {
		case nd.Impl == ImplBranch && nd.OwnerID == "":
			nv.OwnerIsCTO = true
		case nd.OwnerID != "":
			nv.OwnerName = names[nd.OwnerID]
		default:
			nv.OwnerName, nv.OwnerIsPM = leadName, true
		}
		nv.WaitingOn, nv.WaitingOnID = waitingOnOf(nv)
		if nv.WaitingOnID == "" && nv.WaitingOn == "PM" && leadName != "" {
			nv.WaitingOn = "PM " + leadName
		}
		if nd.State != "" && a != nil {
			nv.Can["state"] = active && canChangeNodeState(nd.Impl, nd.State, c, isOwner)
			nv.Can["due"] = active && canChangeNodeDue(nd, c, isOwner, pr.DueDate, nd.DueDate)
			if nv.Can["state"] {
				nv.Transitions = nodeStateAllowedTo(nd.State)
			}
		}
		v.Nodes = append(v.Nodes, nv)
	}
	sortLedgerNodes(v.Nodes)
	// 汇总按节点全集算(与排序无关),口径与列表、大屏、导出一致
	v.Summary = ledgerSummaryOf(nodes)
	v.Can = map[string]bool{
		"manage":   c.manage(),
		"confirm":  c.assign() && pr.Status == ProjActive && pr.CompletionStatus == CompletionPending,
		"viewOnly": !active,
	}
	return v, nil
}

func implLabel(impl string) string {
	if impl == ImplBranch {
		return "分行解决"
	}
	return "总行解决"
}

// ledgerHistoryTx 一个项目里全部节点的状态与结束日改动记录,按 node_key 归并(新到旧)
func ledgerHistoryTx(ctx context.Context, q runner, projectID string) (map[string][]ledgerHistoryItem, error) {
	rows, err := q.QueryContext(ctx, `SELECT kind, detail, actor_name, created_at FROM events
		WHERE project_id = $1 AND kind IN ('node_state_changed','node_due_changed')
		ORDER BY created_at DESC, id DESC`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]ledgerHistoryItem{}
	for rows.Next() {
		var kind, by string
		var detail []byte
		var at time.Time
		if err := rows.Scan(&kind, &detail, &by, &at); err != nil {
			return nil, err
		}
		var d struct {
			NodeKey string `json:"nodeKey"`
			From    string `json:"from"`
			To      string `json:"to"`
			Note    string `json:"note"`
		}
		_ = json.Unmarshal(detail, &d)
		if d.NodeKey == "" {
			continue
		}
		out[d.NodeKey] = append(out[d.NodeKey], ledgerHistoryItem{Kind: kind, At: at, By: by, From: d.From, To: d.To, Note: d.Note})
	}
	return out, rows.Err()
}

// enterLedgerRunningTx 台账模式进入「推进中」:唯一的阶段记为已通过(数据上就是它 approved)、
// 写 intake_passed_at、留下 To-Be 基线快照(最终确认通过时才留已发布版)、建立节点台账,
// 通知全体成员。CTO 评估通过(它不是关卡)与不需要评估的直接提交都走这里。调用方已持锁。
func enterLedgerRunningTx(ctx context.Context, tx *sql.Tx, pr *Project, st StageTemplate, a *actor, viaCto bool) error {
	stages, err := stagesTx(ctx, tx, pr.ID)
	if err != nil {
		return err
	}
	if err := advanceAfterApprovalTx(ctx, tx, pr, stages, st.Seq, false); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE projects SET intake_passed_at = now(), final_status = '', final_review_id = '' WHERE id = $1`, pr.ID); err != nil {
		return err
	}
	// To-Be 基线快照在进入推进中时留(存量模式是 G3 通过时留;台账模式没有 G3)
	p, err := processStepsTx(ctx, tx, pr.ProcessID)
	if err != nil {
		return err
	}
	if err := snapshotVersionTx(ctx, tx, pr.ID, p, "to_be", "进入推进中时的流程定义（To-Be 基线）", userIDOf(a)); err != nil {
		return err
	}
	// 台账建档:每个问题节点按实施方式给初始状态(总行待启动 / 分行待开发),结束日沿用分析时填的
	if n, err := initLedgerTx(ctx, tx, pr, a); err != nil {
		return err
	} else if n > 0 {
		nodes, err := loadLedgerNodesTx(ctx, tx, pr)
		if err != nil {
			return err
		}
		for _, nd := range nodes {
			if nd.State == "" {
				continue
			}
			if err := addEventTx(ctx, tx, pr.ID, "ledger", "", a, "node_ledger_created", map[string]any{
				"nodeKey": nd.NodeKey, "nodeName": nd.Name, "line": nd.Line, "impl": nd.Impl,
				"state": nd.State, "due": nd.DueDate, "owner": nd.OwnerID,
			}); err != nil {
				return err
			}
		}
	}
	// 协助只为分析段而设:进入推进中,还在等待响应或进行中的 CTO 协助一并结束
	if sup := parseSupport(pr.CtoSupport); sup.Status != SupportNone {
		if _, err := tx.ExecContext(ctx, `UPDATE projects SET cto_support = '{"status":"none"}'::jsonb WHERE id = $1`, pr.ID); err != nil {
			return err
		}
		if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, "cto_support_released", map[string]any{
			"user": sup.JoinedByName, "note": "进入推进中，协助自动结束",
		}); err != nil {
			return err
		}
	}
	if err := addEventTx(ctx, tx, pr.ID, "project", "", a, "ledger_running", map[string]any{
		"viaCto": viaCto, "note": "分析定责完成，进入推进中",
	}); err != nil {
		return err
	}
	members, err := memberUserIDsTx(ctx, tx, pr.ID)
	if err != nil {
		return err
	}
	return notifyManyTx(ctx, tx, members, "ledger_running", pr.ID, "", "",
		"「"+pr.Name+"」分析定责完成，进入推进中", "ledger_running:"+pr.ID+":"+timeNowKey())
}

// ---- 改状态 ----

type nodeStateIn struct {
	Line string `json:"line"`
	Key  string `json:"key"`
	To   string `json:"to"`
	Note string `json:"note"`
}

// changeNodeStateTx 台账节点的状态迁移。调用方已持有项目行锁。校验顺序:权限 → 状态。
func changeNodeStateTx(ctx context.Context, tx *sql.Tx, pr *Project, in nodeStateIn, a *actor, c caps) (LedgerNode, error) {
	nodes, err := loadLedgerNodesTx(ctx, tx, pr)
	if err != nil {
		return LedgerNode{}, err
	}
	var nd *LedgerNode
	for i := range nodes {
		if nodes[i].NodeKey == in.Key {
			nd = &nodes[i]
			break
		}
	}
	if nd == nil {
		return LedgerNode{}, notFound("没有这个节点,请刷新后重试")
	}
	if nd.State == "" {
		return LedgerNode{}, badRequest("「" + nd.Name + "」还没有进入台账(分析提交并进入推进中后才有台账)")
	}
	if !validNodeTransition(nd.State, in.To) {
		return LedgerNode{}, badRequest("「" + nd.Name + "」不能从「" + nodeStateLabel(nd.State) + "」改为「" + nodeStateLabel(in.To) + "」")
	}
	isOwner := nd.OwnerID != "" && nd.OwnerID == a.ID
	if !canChangeNodeState(nd.Impl, nd.State, c, isOwner) {
		return LedgerNode{}, noPermission()
	}
	if pr.Status != ProjActive {
		return LedgerNode{}, badRequest("项目不在进行中")
	}
	if pr.CompletionStatus == CompletionPending {
		return LedgerNode{}, badRequest("已提交 PMO 最终确认,节点状态已锁定;请等确认结论或由 PMO 退回")
	}
	note := trimRunes(in.Note, 500)
	if note == "" {
		return LedgerNode{}, badRequest("每次改状态都要写一句说明")
	}
	if _, err := tx.ExecContext(ctx, `UPDATE intake_node_plans SET state = $3, state_note = $4, state_at = now(), state_by = $5, updated_by = $5, updated_at = now()
		WHERE project_id = $1 AND node_key = $2`, pr.ID, nd.NodeKey, in.To, note, a.ID); err != nil {
		return LedgerNode{}, err
	}
	if err := addEventTx(ctx, tx, pr.ID, "ledger", "", a, "node_state_changed", map[string]any{
		"nodeKey": nd.NodeKey, "nodeName": nd.Name, "line": nd.Line, "impl": nd.Impl,
		"from": nd.State, "to": in.To, "fromLabel": nodeStateLabel(nd.State), "toLabel": nodeStateLabel(in.To), "note": note,
	}); err != nil {
		return LedgerNode{}, err
	}
	// 通知:节点回到在办/进入确认时告诉该知道的人——退回(到在办)通知负责人,进入「已解决待确认」「已移交测试」通知 PM 一方
	if err := notifyNodeStateTx(ctx, tx, pr, nd.Name, nd.OwnerID, nd.Impl, nd.State, in.To, note); err != nil {
		return LedgerNode{}, err
	}
	out := *nd
	out.State, out.StateNote, out.StateBy = in.To, note, a.ID
	return out, nil
}

// notifyNodeStateTx 状态变化的通知:退回上一个状态时通知节点负责人(分行待开发 / 开发中是全体 CTO);
// 进入「已解决待确认」「已移交测试」「测试通过待上线」时通知 PM 一方(主负责 PM 与被交付的 BH)。
func notifyNodeStateTx(ctx context.Context, tx *sql.Tx, pr *Project, nodeName, ownerID, impl, from, to, note string) error {
	text := "「" + pr.Name + "」的节点「" + nodeName + "」：" + nodeStateLabel(from) + " → " + nodeStateLabel(to)
	if note != "" {
		text += "（" + note + "）"
	}
	rolledBack := to == NodeStateRunning || to == NodeStateDeveloping || to == NodeStateTesting
	if rolledBack {
		if impl == ImplBranch && (from == NodeStatePendingDev || from == NodeStateDeveloping) {
			ctos, err := usersWithJobTx(ctx, tx, RoleCTO)
			if err != nil {
				return err
			}
			return notifyManyTx(ctx, tx, userIDs(ctos), "node_state_changed", pr.ID, "", "", text, "node_state:"+pr.ID+":"+nodeName+":"+to+":"+timeNowKey())
		}
		if ownerID != "" {
			return notifyTx(ctx, tx, ownerID, "node_state_changed", pr.ID, "", "", text, "node_state:"+pr.ID+":"+nodeName+":"+to+":"+timeNowKey())
		}
	}
	if to == NodeStateResolved || to == NodeStateHandedTest || to == NodeStateReadyOnline {
		pms, err := pmSideIDsTx(ctx, tx, pr)
		if err != nil {
			return err
		}
		return notifyManyTx(ctx, tx, pms, "node_state_changed", pr.ID, "", "", text, "node_state:"+pr.ID+":"+nodeName+":"+to+":"+timeNowKey())
	}
	return nil
}

// pmSideIDsTx PM 一方:项目的全部 PM 与被整体交付的 BH
func pmSideIDsTx(ctx context.Context, q runner, pr *Project) ([]string, error) {
	pms, err := memberUserIDsByRoleTx(ctx, q, pr.ID, RolePM)
	if err != nil {
		return nil, err
	}
	if pr.ManagerID != "" {
		var one int
		if err := q.QueryRowContext(ctx, `SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2 AND role = $3`,
			pr.ID, pr.ManagerID, RoleHandler).Scan(&one); err == nil {
			pms = append(pms, pr.ManagerID)
		} else if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}
	return uniq(pms), nil
}

// ---- 改结束日 ----

// canChangeNodeDue 谁能改结束日:PM(PM 一方)、CTO、管理员任何时候都能改;
// 节点负责人只能改到不超过项目目标完成日。新日期晚于项目目标完成日时只有 PM / CTO / 管理员能改。
// 已关闭 / 已上线 / 暂不上线的节点不再计时,谁都不能再改。
func canChangeNodeDue(nd LedgerNode, c caps, isOwner bool, projectDue, newDue string) bool {
	if !nodeTimed(nd.State) && nd.State != "" {
		return false
	}
	if c.PM || c.Manager || c.CTO || c.Admin {
		return true
	}
	if !isOwner {
		return false
	}
	if projectDue == "" {
		return true // 没有目标完成日时负责人不受这条边界限制
	}
	if newDue == "" || newDue <= projectDue {
		return true
	}
	return false
}

type nodeDueIn struct {
	Line    string `json:"line"`
	Key     string `json:"key"`
	DueDate string `json:"dueDate"`
	Reason  string `json:"reason"`
}

// changeNodeDueTx 改节点的结束日(due_date)。往后改必须写原因;每次改动留记录。调用方已持锁。
func changeNodeDueTx(ctx context.Context, tx *sql.Tx, pr *Project, in nodeDueIn, a *actor, c caps) (LedgerNode, error) {
	if in.DueDate != "" && !validDate(in.DueDate) {
		return LedgerNode{}, badRequest("结束日格式应为 YYYY-MM-DD")
	}
	nodes, err := loadLedgerNodesTx(ctx, tx, pr)
	if err != nil {
		return LedgerNode{}, err
	}
	var nd *LedgerNode
	for i := range nodes {
		if nodes[i].NodeKey == in.Key {
			nd = &nodes[i]
			break
		}
	}
	if nd == nil {
		return LedgerNode{}, notFound("没有这个节点,请刷新后重试")
	}
	if nd.State == "" {
		return LedgerNode{}, badRequest("「" + nd.Name + "」还没有进入台账")
	}
	// 已关闭 / 已上线 / 暂不上线的节点不计时了:结束日随之冻结(权限制的前置检查,PM 一样被拒)
	if !nodeTimed(nd.State) {
		return LedgerNode{}, badRequest("「" + nd.Name + "」" + nodeStateLabel(nd.State) + "，不再计时，不能修改结束日")
	}
	isOwner := nd.OwnerID != "" && nd.OwnerID == a.ID
	if !canChangeNodeDue(*nd, c, isOwner, pr.DueDate, in.DueDate) {
		return LedgerNode{}, noPermission()
	}
	if pr.Status != ProjActive {
		return LedgerNode{}, badRequest("项目不在进行中")
	}
	if pr.CompletionStatus == CompletionPending {
		return LedgerNode{}, badRequest("已提交 PMO 最终确认,节点结束日已锁定;请等确认结论或由 PMO 退回")
	}
	extending := in.DueDate > nd.DueDate && nd.DueDate != ""
	if extending && strings.TrimSpace(in.Reason) == "" {
		return LedgerNode{}, badRequest("结束日往后改必须写明原因")
	}
	if in.DueDate == nd.DueDate {
		return LedgerNode{}, conflict("结束日没有变化")
	}
	if in.DueDate != "" && pr.DueDate != "" && in.DueDate > pr.DueDate && !(c.PM || c.Manager || c.CTO || c.Admin) {
		return LedgerNode{}, badRequest("新结束日超出了项目目标完成日,只有 PM、CTO 与管理员能改")
	}
	if _, err := tx.ExecContext(ctx, `UPDATE intake_node_plans SET due_date = NULLIF($3,'')::date, updated_by = $4, updated_at = now()
		WHERE project_id = $1 AND node_key = $2`, pr.ID, nd.NodeKey, in.DueDate, a.ID); err != nil {
		return LedgerNode{}, err
	}
	if err := addEventTx(ctx, tx, pr.ID, "ledger", "", a, "node_due_changed", map[string]any{
		"nodeKey": nd.NodeKey, "nodeName": nd.Name, "line": nd.Line, "impl": nd.Impl,
		"from": nd.DueDate, "to": in.DueDate, "note": strings.TrimSpace(in.Reason), "extended": extending,
	}); err != nil {
		return LedgerNode{}, err
	}
	out := *nd
	out.DueDate = in.DueDate
	return out, nil
}

// ---- 改负责人 ----

type nodeOwnerIn struct {
	Line    string `json:"line"`
	Key     string `json:"key"`
	OwnerID string `json:"ownerId"`
}

// changeNodeOwnerTx 改总行节点的负责人(项目里的 BH;空 = PM 兼管)。分行节点负责人是 CTO 岗位,不能指定。
func changeNodeOwnerTx(ctx context.Context, tx *sql.Tx, pr *Project, in nodeOwnerIn, a *actor, c caps) (LedgerNode, error) {
	if !c.manage() {
		return LedgerNode{}, noPermission()
	}
	if pr.Status != ProjActive || pr.CompletionStatus == CompletionPending {
		return LedgerNode{}, badRequest("项目不在进行中，或已提交 PMO 最终确认")
	}
	nodes, err := loadLedgerNodesTx(ctx, tx, pr)
	if err != nil {
		return LedgerNode{}, err
	}
	var nd *LedgerNode
	for i := range nodes {
		if nodes[i].NodeKey == in.Key {
			nd = &nodes[i]
			break
		}
	}
	if nd == nil {
		return LedgerNode{}, notFound("没有这个节点,请刷新后重试")
	}
	if nd.Impl == ImplBranch {
		return LedgerNode{}, badRequest("分行实施的节点要么交给 BH 接管(负责人就是接管人),要么由 CTO 负责,不能在这里换负责人")
	}
	ownerID := strings.TrimSpace(in.OwnerID)
	if ownerID != "" {
		var role string
		if err := tx.QueryRowContext(ctx, `SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2`, pr.ID, ownerID).Scan(&role); errors.Is(err, sql.ErrNoRows) {
			return LedgerNode{}, badRequest("负责人必须是这个项目里的 BH（业务经办）")
		} else if err != nil {
			return LedgerNode{}, err
		} else if role != RoleHandler {
			return LedgerNode{}, badRequest("负责人必须是这个项目里的 BH（业务经办）")
		}
	}
	if ownerID == nd.OwnerID {
		return LedgerNode{}, conflict("负责人没有变化")
	}
	if _, err := tx.ExecContext(ctx, `UPDATE intake_node_plans SET owner_id = $3, updated_by = $4, updated_at = now()
		WHERE project_id = $1 AND node_key = $2`, pr.ID, nd.NodeKey, ownerID, a.ID); err != nil {
		return LedgerNode{}, err
	}
	var who string
	if ownerID != "" {
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1`, ownerID).Scan(&who); err != nil {
			return LedgerNode{}, err
		}
	}
	if err := addEventTx(ctx, tx, pr.ID, "ledger", "", a, "node_owner_changed", map[string]any{
		"nodeKey": nd.NodeKey, "nodeName": nd.Name, "line": nd.Line, "impl": nd.Impl, "user": who, "userId": ownerID,
	}); err != nil {
		return LedgerNode{}, err
	}
	if ownerID != "" && ownerID != a.ID {
		if err := notifyTx(ctx, tx, ownerID, "node_owner_changed", pr.ID, "", "",
			"「"+pr.Name+"」的节点「"+nd.Name+"」交给你推进", "node_owner:"+pr.ID+":"+nd.NodeKey+":"+timeNowKey()); err != nil {
			return LedgerNode{}, err
		}
	}
	out := *nd
	out.OwnerID = ownerID
	return out, nil
}

// nodeRefIn 点名一个台账节点的请求体片段(推进线 + 节点标识)
type nodeRefIn struct {
	Line string `json:"line"`
	Key  string `json:"key"`
}

// rollbackLedgerNodesTx PMO 最终确认退回时点名节点退回上一个状态:
// 已关闭 → 已解决待确认;已上线 → 测试中;其余状态不变。原因必填(随退回意见写入状态说明与事件)。
// 调用方已持有项目行锁;权限(completion 的 assign)由调用方校验。
func rollbackLedgerNodesTx(ctx context.Context, tx *sql.Tx, pr *Project, nodes []nodeRefIn, reason string, a *actor) error {
	if strings.TrimSpace(reason) == "" {
		return badRequest("退回节点必须写明原因")
	}
	if len(nodes) > maxIntakeNodes {
		return badRequest("一次最多退回 " + itoa(maxIntakeNodes) + " 个节点")
	}
	all, err := loadLedgerNodesTx(ctx, tx, pr)
	if err != nil {
		return err
	}
	byKey := map[string]LedgerNode{}
	for _, nd := range all {
		byKey[nd.NodeKey] = nd
	}
	seen := map[string]bool{}
	for _, in := range nodes {
		nd, ok := byKey[in.Key]
		if !ok {
			return badRequest("有节点不在这份台账里（可能已被调整），请刷新后重试")
		}
		if seen[in.Key] {
			return badRequest("同一个节点只能出现一次")
		}
		seen[in.Key] = true
		to := ""
		switch nd.State {
		case NodeStateClosed:
			to = NodeStateResolved
		case NodeStateOnline:
			to = NodeStateTesting
		default:
			continue // 其余状态不变
		}
		if _, err := tx.ExecContext(ctx, `UPDATE intake_node_plans SET state = $3, state_note = $4, state_at = now(), state_by = $5, updated_by = $5, updated_at = now()
			WHERE project_id = $1 AND node_key = $2`, pr.ID, nd.NodeKey, to, reason, userIDOf(a)); err != nil {
			return err
		}
		if err := addEventTx(ctx, tx, pr.ID, "ledger", "", a, "node_state_changed", map[string]any{
			"nodeKey": nd.NodeKey, "nodeName": nd.Name, "line": nd.Line, "impl": nd.Impl,
			"from": nd.State, "to": to, "fromLabel": nodeStateLabel(nd.State), "toLabel": nodeStateLabel(to),
			"note": reason, "byFinalConfirm": true,
		}); err != nil {
			return err
		}
		if err := notifyNodeStateTx(ctx, tx, pr, nd.Name, nd.OwnerID, nd.Impl, nd.State, to, reason); err != nil {
			return err
		}
	}
	return nil
}

// ---- 每日分级提醒 ----

// scanLedgerNodes 按结束日自动分级并通知(台账模式的「汇报」就是它:系统自动,没有人工定期汇报):
//   - 临期 → 节点负责人,进入时一次
//   - 逾期一级 → 负责人 + PM,进入时一次
//   - 逾期二级 → 负责人 + PM + 全体 CTO,每天一次
//   - 逾期三级 → 上面全部 + PMO(没有 PMO 岗位时管理员兜底),每天一次
//
// 节点关闭 / 上线(以及暂不上线)后不再计时、不再提醒。
func scanLedgerNodes(ctx context.Context, st *postgresStore) error {
	// 台账项目:模板快照只有一个 intake 阶段、已进入推进中(阶段已通过)、且还没提交最终确认
	rows, err := st.db.QueryContext(ctx, `SELECT pr.id, pr.name, COALESCE(pr.due_date::text,''), pr.manager_id, pr.template
		FROM projects pr JOIN project_stages ps ON ps.project_id = pr.id AND ps.seq = pr.current_stage
		WHERE pr.status = 'active' AND pr.completion_status = '' AND pr.final_status = ''
		  AND ps.status = 'approved'`)
	if err != nil {
		return err
	}
	type proj struct {
		id, name, due, manager string
		ledger                 bool
	}
	var prs []proj
	for rows.Next() {
		var x proj
		var raw []byte
		if err := rows.Scan(&x.id, &x.name, &x.due, &x.manager, &raw); err != nil {
			rows.Close()
			return err
		}
		if !ledgerMode(parseTemplate(raw)) {
			continue
		}
		x.ledger = true
		prs = append(prs, x)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	now := time.Now()
	for _, p := range prs {
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			pr, err := getProject(ctx, tx, p.id, false)
			if err != nil || pr == nil {
				return err
			}
			nodes, err := loadLedgerNodesTx(ctx, tx, pr)
			if err != nil {
				return err
			}
			th := loadLedgerThresholds(ctx, tx)
			gradeNodes(now, nodes, th)
			pms, err := pmSideIDsTx(ctx, tx, pr)
			if err != nil {
				return err
			}
			ctos, err := usersWithJobTx(ctx, tx, RoleCTO)
			if err != nil {
				return err
			}
			pmos, err := usersWithJobTx(ctx, tx, RoleViewer)
			if err != nil {
				return err
			}
			pmoIDs := userIDs(pmos)
			if len(pmoIDs) == 0 {
				if admins, err := usersWithRoleTx(ctx, tx, "admin"); err != nil {
					return err
				} else {
					pmoIDs = userIDs(admins)
				}
			}
			for _, nd := range nodes {
				if nd.Grade == "" || nd.Grade == NodeGradeNormal || nd.Grade == NodeGradeOffClock || nd.Grade == NodeGradeNotStarted {
					continue
				}
				// 收件人按等级:负责人 = 交给 BH 接管的节点的接管人,或没接管的总行节点的 BH(空 = PM 一方);
				// 没接管的分行节点负责人是 CTO 岗位
				ownerIDs := []string{}
				if nd.OwnerID != "" {
					ownerIDs = []string{nd.OwnerID}
				} else if nd.Impl != ImplBranch {
					ownerIDs = pms
				}
				switch nd.Grade {
				case NodeGradeSoon:
					if err := notifyManyTx(ctx, tx, ownerIDs, "node_due_soon", pr.ID, "", "",
						"「"+pr.Name+"」的节点「"+nd.Name+"」还有 "+itoa(nd.RemainDays)+" 天到结束日",
						"node_due_soon:"+pr.ID+":"+nd.NodeKey+":"+nd.DueDate); err != nil {
						return err
					}
				case NodeGradeOverdue1:
					if err := notifyManyTx(ctx, tx, uniq(append(ownerIDs, pms...)), "node_overdue", pr.ID, "", "",
						"「"+pr.Name+"」的节点「"+nd.Name+"」已逾期 "+itoa(nd.OverdueDays)+" 天",
						"node_overdue:"+pr.ID+":"+nd.NodeKey+":1:"+nd.DueDate); err != nil {
						return err
					}
				case NodeGradeOverdue2:
					if err := notifyManyTx(ctx, tx, uniq(append(append(ownerIDs, pms...), userIDs(ctos)...)), "node_overdue", pr.ID, "", "",
						"「"+pr.Name+"」的节点「"+nd.Name+"」已逾期 "+itoa(nd.OverdueDays)+" 天",
						"node_overdue:"+pr.ID+":"+nd.NodeKey+":2:"+todayKey()); err != nil {
						return err
					}
				case NodeGradeOverdue3:
					all := uniq(append(append(append(ownerIDs, pms...), userIDs(ctos)...), pmoIDs...))
					if err := notifyManyTx(ctx, tx, all, "node_overdue", pr.ID, "", "",
						"「"+pr.Name+"」的节点「"+nd.Name+"」已逾期 "+itoa(nd.OverdueDays)+" 天，请尽快过问",
						"node_overdue:"+pr.ID+":"+nd.NodeKey+":3:"+todayKey()); err != nil {
						return err
					}
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// ledgerStageStatusTx 台账项目当前阶段的状态(它只有这一个阶段;查不到时为空串)
func ledgerStageStatusTx(ctx context.Context, q runner, pr *Project) (string, error) {
	var status string
	err := q.QueryRowContext(ctx, `SELECT COALESCE(ps.status, '') FROM projects x
		LEFT JOIN project_stages ps ON ps.project_id = x.id AND ps.seq = x.current_stage
		WHERE x.id = $1`, pr.ID).Scan(&status)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return status, err
}

// ledgerPhaseTx 台账项目所处的大状态(连库版,见 ledger.go 的 ledgerPhaseOf):
// intake(还在分析)→ running(推进中)→ confirm(待 PMO 确认)→ done(已完成)。
func ledgerPhaseTx(ctx context.Context, q runner, pr *Project) (string, error) {
	status, err := ledgerStageStatusTx(ctx, q, pr)
	if err != nil {
		return "", err
	}
	return ledgerPhaseOf(pr, status), nil
}

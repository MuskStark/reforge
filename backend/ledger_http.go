package main

// 台账模式的接口:项目页的节点台账(GET)、改状态、改结束日、改负责人,以及后台的分级阈值设置。
// 服务端逐请求校验权限(见 ledger.go 的 canChangeNodeState / canChangeNodeDue),前端只做显隐。

import (
	"context"
	"database/sql"
	"net/http"
	"time"
)

func registerLedgerRoutes(mux *http.ServeMux, st *postgresStore) {
	mux.HandleFunc("GET /api/projects/{id}/ledger", st.handleGetLedger)
	mux.HandleFunc("POST /api/projects/{id}/ledger/state", st.handleLedgerState)
	mux.HandleFunc("PUT /api/projects/{id}/ledger/due", st.handleLedgerDue)
	mux.HandleFunc("PUT /api/projects/{id}/ledger/owner", st.handleLedgerOwner)
	mux.HandleFunc("GET /api/admin/settings", st.handleGetSettings)
	mux.HandleFunc("PUT /api/admin/settings", st.handlePutSettings)
}

// ledgerViewOf 读出台账的完整视图;项目不存在或不是台账模式时返回 nil
func (s *postgresStore) ledgerViewOf(ctx context.Context, a *actor, id string) (*LedgerView, error) {
	pr, err := getProject(ctx, s.db, id, false)
	if err != nil {
		return nil, err
	}
	if pr == nil || (a != nil && !joblessSees(a, pr)) {
		return nil, nil
	}
	if !pr.ledger() {
		return nil, nil
	}
	users, err := s.ListUsers()
	if err != nil {
		return nil, err
	}
	names := userNames(users)
	leadID, leadName := "", ""
	var members []MemberView
	mrows, err := s.db.QueryContext(ctx, `SELECT m.user_id, u.username, u.display_name, m.role, m.created_at
		FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = $1 ORDER BY m.created_at, u.username`, id)
	if err != nil {
		return nil, err
	}
	for mrows.Next() {
		var m MemberView
		var dn string
		if err := mrows.Scan(&m.UserID, &m.Username, &dn, &m.Role, &m.AddedAt); err != nil {
			mrows.Close()
			return nil, err
		}
		m.DisplayName = displayNameOr(dn, m.Username)
		members = append(members, m)
	}
	mrows.Close()
	if err := mrows.Err(); err != nil {
		return nil, err
	}
	leadID, leadName = leadPmOf(pr, members)
	c := caps{}
	if a != nil {
		if c, err = loadCaps(ctx, s.db, id, a); err != nil {
			return nil, err
		}
	}
	return buildLedgerView(ctx, s.db, pr, a, c, names, leadID, leadName, loadLedgerThresholds(ctx, s.db))
}

// writeLedger 回写台账视图
func (s *postgresStore) writeLedger(w http.ResponseWriter, r *http.Request, a *actor, id string) {
	v, err := s.ledgerViewOf(r.Context(), a, id)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if v == nil {
		writeError(w, http.StatusNotFound, "项目不存在，或它不是台账模式的项目")
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (s *postgresStore) handleGetLedger(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	s.writeLedger(w, r, a, pathID(r))
}

// handleLedgerState POST /api/projects/{id}/ledger/state —— 改节点的台账状态。
// 请求体 {line, key, to, note}:to 必须是当前状态允许的目标,note 必填(每次改状态都要一句说明)。
// 全部节点处理完后项目自动进入「待 PMO 确认」(响应里带 autoConfirmed)。
func (s *postgresStore) handleLedgerState(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body nodeStateIn
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if nodeStateImpl(body.To) == "" {
		writeError(w, http.StatusBadRequest, "目标状态不合法")
		return
	}
	autoConfirmed := false
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, _ []ProjectStage, a *actor, c caps) error {
		if !pr.ledger() {
			return badRequest("这个项目不是台账模式的项目")
		}
		if _, err := changeNodeStateTx(ctx, tx, pr, body, a, c); err != nil {
			return err
		}
		// 全部节点都已关闭 / 已上线 / 暂不上线:自动切到「待 PMO 确认」并通知 PMO
		if pr.CompletionStatus == "" {
			if ok, _, err := allNodesSettledTx(ctx, tx, pr); err != nil {
				return err
			} else if ok {
				if err := maybeAutoConfirmTx(ctx, tx, pr); err != nil {
					return err
				}
				autoConfirmed = true
			}
		}
		return nil
	}) {
		return
	}
	v, err := s.ledgerViewOf(r.Context(), a, pathID(r))
	if err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "autoConfirmed": autoConfirmed, "ledger": v})
}

// handleLedgerDue PUT /api/projects/{id}/ledger/due —— 改节点的结束日。
// 请求体 {line, key, dueDate, reason}:往后改必须写原因;每次改动留记录(时间线可见);
// 新日期晚于项目目标完成日时只有 PM(PM 一方)、CTO、管理员能改,节点负责人只能改到不超过目标完成日。
func (s *postgresStore) handleLedgerDue(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body nodeDueIn
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, _ []ProjectStage, a *actor, c caps) error {
		if !pr.ledger() {
			return badRequest("这个项目不是台账模式的项目")
		}
		_, err := changeNodeDueTx(ctx, tx, pr, body, a, c)
		return err
	}) {
		return
	}
	s.writeLedger(w, r, a, pathID(r))
}

// handleLedgerOwner PUT /api/projects/{id}/ledger/owner —— 改总行节点的负责人(项目里的一位 BH,空 = PM 兼管)。
// 分行节点由 CTO 负责,不能指定。仅 PM 一方 / CTO / 管理员。
func (s *postgresStore) handleLedgerOwner(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body nodeOwnerIn
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, _ []ProjectStage, a *actor, c caps) error {
		if !pr.ledger() {
			return badRequest("这个项目不是台账模式的项目")
		}
		_, err := changeNodeOwnerTx(ctx, tx, pr, body, a, c)
		return err
	}) {
		return
	}
	s.writeLedger(w, r, a, pathID(r))
}

// ---- 后台设置:逾期分级的四个天数阈值(仅管理员) ----

// settingsView GET/PUT /api/admin/settings 的请求与响应体
type settingsView struct {
	LedgerDueSoonDays  int `json:"ledgerDueSoonDays"`  // 距结束日还剩少于它为临期(默认 7)
	LedgerOverdue1Days int `json:"ledgerOverdue1Days"` // 逾期 1..N 天为逾期一级(默认 3)
	LedgerOverdue2Days int `json:"ledgerOverdue2Days"` // 逾期 ..N 天为逾期二级(默认 6;7 起为三级)
	LedgerOverdue3Days int `json:"ledgerOverdue3Days"` // 逾期 ≥ N 天为逾期三级(默认 7)
}

func (t ledgerThresholds) view() settingsView {
	return settingsView{LedgerDueSoonDays: t.Soon, LedgerOverdue1Days: t.Over1, LedgerOverdue2Days: t.Over2, LedgerOverdue3Days: t.Over3}
}

func (v settingsView) thresholds() ledgerThresholds {
	return ledgerThresholds{Soon: v.LedgerDueSoonDays, Over1: v.LedgerOverdue1Days, Over2: v.LedgerOverdue2Days, Over3: v.LedgerOverdue3Days}.normalize()
}

func (s *postgresStore) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	writeJSON(w, http.StatusOK, loadLedgerThresholds(r.Context(), s.db).view())
}

func (s *postgresStore) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	var body settingsView
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	// 只传了部分字段时,没传的(0)按当前值保持
	cur := loadLedgerThresholds(r.Context(), s.db)
	if body.LedgerDueSoonDays == 0 {
		body.LedgerDueSoonDays = cur.Soon
	}
	if body.LedgerOverdue1Days == 0 {
		body.LedgerOverdue1Days = cur.Over1
	}
	if body.LedgerOverdue2Days == 0 {
		body.LedgerOverdue2Days = cur.Over2
	}
	if body.LedgerOverdue3Days == 0 {
		body.LedgerOverdue3Days = cur.Over3
	}
	th := body.thresholds()
	if err := s.withTx(r.Context(), func(tx *sql.Tx) error {
		return saveThresholdsTx(r.Context(), tx, th)
	}); err != nil {
		writeErr(w, r, err)
		return
	}
	audit(r, "settings.update", "settings", "ledger_thresholds", "soon", th.Soon, "over1", th.Over1, "over2", th.Over2, "over3", th.Over3)
	writeJSON(w, http.StatusOK, th.view())
}

// ledgerExportOf 导出用的台账数据(节点 + 汇总;时间线里另有每次改动)
func ledgerExportOf(ctx context.Context, q runner, pr *Project, names map[string]string) (*LedgerView, error) {
	nodes, err := loadLedgerNodesTx(ctx, q, pr)
	if err != nil {
		return nil, err
	}
	phase, err := ledgerPhaseTx(ctx, q, pr)
	if err != nil {
		return nil, err
	}
	gradeNodes(time.Now(), nodes, loadLedgerThresholds(ctx, q))
	v := &LedgerView{
		Phase: phase, ProjectName: pr.Name, ProjectDue: pr.DueDate,
		Status: pr.Status, Completion: pr.CompletionStatus,
		Nodes: []ledgerNodeView{}, Can: map[string]bool{},
	}
	for _, nd := range nodes {
		nv := ledgerNodeView{
			Line: nd.Line, LineTitle: intakeLineTitle(nd.Line), NodeKey: nd.NodeKey, Name: nd.Name, Step: nd.Step,
			Path: nd.Path, System: nd.System, From: nd.From,
			Impl: nd.Impl, ImplLabel: implLabel(nd.Impl),
			State: nd.State, StateLabel: nodeStateLabel(nd.State), StateNote: nd.StateNote, StateAt: nd.StateAt,
			StateByName: names[nd.StateBy],
			OwnerID:     nd.OwnerID, OwnerName: names[nd.OwnerID],
			DueDate: nd.DueDate, Grade: nd.Grade, GradeLabel: nodeGradeLabel(nd.Grade),
			OverdueDays: nd.OverdueDays, RemainDays: nd.RemainDays, Timed: nodeTimed(nd.State),
			Reason: nd.Reason, Plan: nd.Plan,
			Can: map[string]bool{}, Transitions: []string{}, History: []ledgerHistoryItem{},
		}
		v.Nodes = append(v.Nodes, nv)
	}
	sortLedgerNodes(v.Nodes)
	v.Summary = ledgerSummaryOf(nodes)
	return v, nil
}

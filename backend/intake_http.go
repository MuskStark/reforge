package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

// registerIntakeRoutes 需求承接的接口(规则见 docs/process-management-architecture.md 第 21 节)。
// 承接挂在项目的第一个阶段(标识 intake)上,所以路径都挂在项目下;
// 指派 PM 仍走 PUT /api/projects/{id}/members,提交评估仍走 POST /api/projects/{id}/reviews。
func registerIntakeRoutes(mux *http.ServeMux, st *postgresStore) {
	mux.HandleFunc("GET /api/projects/{id}/intake", st.handleGetIntake)
	mux.HandleFunc("PUT /api/projects/{id}/intake/triage", st.handleIntakeTriage)
	mux.HandleFunc("PUT /api/projects/{id}/intake/solution", st.handleIntakeSolution)
	mux.HandleFunc("POST /api/projects/{id}/intake/nodes/confirm", st.handleIntakeNodeConfirm)
	mux.HandleFunc("POST /api/projects/{id}/intake/nodes/takeover", st.handleIntakeNodeTakeover)
	mux.HandleFunc("POST /api/projects/{id}/intake/cto-support", st.handleIntakeSupport)
	mux.HandleFunc("POST /api/projects/{id}/intake/final", st.handleIntakeFinal)
	mux.HandleFunc("POST /api/projects/{id}/intake/points", st.handleCreatePoint)
	mux.HandleFunc("PATCH /api/intake/points/{id}", st.handlePatchPoint)
	mux.HandleFunc("DELETE /api/intake/points/{id}", st.handleDeletePoint)
	mux.HandleFunc("PUT /api/reviews/{id}/assessment", st.handleSaveAssessment)
}

// intakeViewOf 读出承接的完整视图;项目不存在、没有承接阶段或对无岗位用户不可见时返回 nil
func (s *postgresStore) intakeViewOf(ctx context.Context, a *actor, id string) (*IntakeView, error) {
	pr, err := getProject(ctx, s.db, id, false)
	if err != nil {
		return nil, err
	}
	if pr == nil || (a != nil && !joblessSees(a, pr)) {
		return nil, nil
	}
	st, ok := pr.intakeStage()
	if !ok {
		return nil, nil
	}
	bundle, err := loadBundle(ctx, s.db, []string{id})
	if err != nil {
		return nil, err
	}
	users, err := s.ListUsers()
	if err != nil {
		return nil, err
	}
	// a 为 nil 时只读(导出用):不解析任何人的能力
	c := caps{}
	if a != nil {
		if c, err = loadCaps(ctx, s.db, id, a); err != nil {
			return nil, err
		}
	}
	var cur ProjectStage
	for _, x := range bundle.stages[id] {
		if x.Seq == st.Seq {
			cur = x
		}
	}
	v, err := buildIntakeView(ctx, s.db, pr, st, cur, hasPM(bundle.members[id]), bundle.procs[pr.ProcessID], bundle.asis[id], a, c, userNames(users))
	if err != nil {
		return nil, err
	}
	v.LeadPmID, v.LeadPmName = leadPmOf(pr, bundle.members[id])
	return v, nil
}

func hasPM(members []MemberView) bool {
	for _, m := range members {
		if m.Role == RolePM {
			return true
		}
	}
	return false
}

// writeIntake 回写承接的完整视图
func (s *postgresStore) writeIntake(w http.ResponseWriter, r *http.Request, a *actor, id string) {
	v, err := s.intakeViewOf(r.Context(), a, id)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if v == nil {
		writeError(w, http.StatusNotFound, "项目不存在，或它的第一个阶段不是需求承接阶段")
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (s *postgresStore) handleGetIntake(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	s.writeIntake(w, r, a, pathID(r))
}

// intakeContextTx 承接类写操作的公共校验:项目在进行中、第一个阶段是承接阶段。返回承接阶段
func intakeContextTx(pr *Project) (StageTemplate, error) {
	st, ok := pr.intakeStage()
	if !ok {
		return StageTemplate{}, badRequest("这个项目的第一个阶段不是需求承接阶段")
	}
	if pr.Status != ProjActive {
		return StageTemplate{}, badRequest("项目不在进行中")
	}
	return st, nil
}

// ---- PMO 初级分析 ----

// handleIntakeTriage PUT /api/projects/{id}/intake/triage —— PMO 的初级分析:改造价值、复杂度、优先级、
// 目标完成日、分析结论与流程是否完整。done=true 表示完成初级分析(之后才能指派 PM)。
// 只在还没指派 PM 时可改;PM 到岗后这几项归 PM 维护(PATCH /api/projects/{id})。
func (s *postgresStore) handleIntakeTriage(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		Value            *string `json:"value"`
		Complexity       *string `json:"complexity"`
		Priority         *string `json:"priority"`
		DueDate          *string `json:"dueDate"`
		Conclusion       *string `json:"conclusion"`
		Completeness     *string `json:"completeness"`
		CompletenessNote *string `json:"completenessNote"`
		Done             bool    `json:"done"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	// 取值校验与 PATCH /api/projects/{id} 同一口径
	if body.Priority != nil && !validPriorities[*body.Priority] {
		writeError(w, http.StatusBadRequest, "优先级取值不合法")
		return
	}
	if body.Value != nil && *body.Value != "" && !validLevel(*body.Value) {
		writeError(w, http.StatusBadRequest, "改造价值应为 高 / 中 / 低")
		return
	}
	if body.Complexity != nil && *body.Complexity != "" && !validLevel(*body.Complexity) {
		writeError(w, http.StatusBadRequest, "复杂度应为 高 / 中 / 低")
		return
	}
	if body.DueDate != nil && *body.DueDate != "" && !validDate(*body.DueDate) {
		writeError(w, http.StatusBadRequest, "目标完成日格式应为 YYYY-MM-DD")
		return
	}
	if body.Completeness != nil && *body.Completeness != "" && !validCompleteness[*body.Completeness] {
		writeError(w, http.StatusBadRequest, "流程完整性的结论不合法")
		return
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		c, err := loadCaps(r.Context(), tx, pr.ID, a)
		if err != nil {
			return err
		}
		if !c.triage() {
			return noPermission()
		}
		if _, err := intakeContextTx(pr); err != nil {
			return err
		}
		if pms, err := memberUserIDsByRoleTx(r.Context(), tx, pr.ID, RolePM); err != nil {
			return err
		} else if len(pms) > 0 || stages[0].Status != StagePending {
			return badRequest("已经指派了 PM，初级分析不能再修改")
		}
		ctx := r.Context()
		changed := []string{}
		set := func(label, query string, args ...any) error {
			if _, err := tx.ExecContext(ctx, query, args...); err != nil {
				return err
			}
			changed = append(changed, label)
			return nil
		}
		if body.Value != nil {
			if err := set("改造价值", `UPDATE projects SET value = $2 WHERE id = $1`, pr.ID, *body.Value); err != nil {
				return err
			}
		}
		if body.Complexity != nil {
			if err := set("复杂度", `UPDATE projects SET complexity = $2 WHERE id = $1`, pr.ID, *body.Complexity); err != nil {
				return err
			}
		}
		if body.Priority != nil {
			if err := set("优先级", `UPDATE projects SET priority = $2 WHERE id = $1`, pr.ID, *body.Priority); err != nil {
				return err
			}
		}
		if body.DueDate != nil {
			if err := set("目标完成日", `UPDATE projects SET due_date = NULLIF($2,'')::date WHERE id = $1`, pr.ID, *body.DueDate); err != nil {
				return err
			}
		}
		if body.Conclusion != nil {
			// 分析结论与其他分析字段同存一个 JSON 对象,只覆盖 conclusion 一项
			one, _ := json.Marshal(map[string]string{"conclusion": trimRunes(*body.Conclusion, maxIntakeText)})
			if err := set("分析结论", `UPDATE projects SET analysis = COALESCE(analysis, '{}'::jsonb) || $2::jsonb WHERE id = $1`, pr.ID, string(one)); err != nil {
				return err
			}
		}
		if body.Completeness != nil || body.CompletenessNote != nil {
			if err := saveIntakeReviewTx(ctx, tx, pr.ID, body.Completeness, body.CompletenessNote, nil, nil, a.ID); err != nil {
				return err
			}
			changed = append(changed, "流程是否完整")
		}
		if body.Done && pr.TriageDoneAt == nil {
			// 以落库后的值为准:这次请求可以边填边完成
			var value, complexity, conclusion string
			if err := tx.QueryRowContext(ctx, `SELECT value, complexity, COALESCE(analysis->>'conclusion','') FROM projects WHERE id = $1`, pr.ID).
				Scan(&value, &complexity, &conclusion); err != nil {
				return err
			}
			row, err := loadIntakeRowTx(ctx, tx, pr.ID)
			if err != nil {
				return err
			}
			missing := []string{}
			if !validLevel(value) {
				missing = append(missing, "改造价值")
			}
			if !validLevel(complexity) {
				missing = append(missing, "复杂度")
			}
			if !validCompleteness[row.Completeness] {
				missing = append(missing, "流程是否完整")
			}
			if strings.TrimSpace(conclusion) == "" {
				missing = append(missing, "分析结论")
			}
			if len(missing) > 0 {
				return badRequest("完成初级分析前请先填写：" + strings.Join(missing, "、"))
			}
			if _, err := tx.ExecContext(ctx, `UPDATE projects SET triage_done_at = now(), triage_by = $2 WHERE id = $1`, pr.ID, a.ID); err != nil {
				return err
			}
			changed = append(changed, "完成初级分析")
		}
		if len(changed) == 0 {
			return nil
		}
		return addEventTx(ctx, tx, pr.ID, "intake", "", a, "intake_triaged", map[string]any{
			"done": body.Done || pr.TriageDoneAt != nil, "fields": changed,
		})
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeIntake(w, r, a, pathID(r))
}

// ---- PM 的承接方案 ----

// handleIntakeSolution PUT /api/projects/{id}/intake/solution —— 承接方案:流程是否完整,逐节点的
// 原因 / 线上化方案 / 实施方式 / 交由(按节点粒度,同一节点跨线只算一份;plan 是「这个节点怎么线上化」
// 的一句话,PM 写、每个问题节点必填),可选的补充说明(按条填写:summaryItems 是条目数组,空条丢弃、
// 一次最多 30 条;旧版的整段 summary 仍然接受,两者同给时以条目为准;2026-12-14 起不再是必填的整体方案),
// 以及旧版的三条推进线(存量兼容,不再必填)。
// PM、CTO、管理员能改全部;推进线的负责人可以改自己那条的节点(含线上化方案);被交由的经办只能改
// 自己节点的原因。只能在 PM 推进时修改。
func (s *postgresStore) handleIntakeSolution(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	type lineIn struct {
		Key      string  `json:"key"`
		Reason   *string `json:"reason"`
		Solution *string `json:"solution"`
		OwnerID  *string `json:"ownerId"`
	}
	type nodeIn struct {
		Key        string  `json:"key"`
		Line       string  `json:"line"`
		Reason     *string `json:"reason"`
		Plan       *string `json:"plan"` // 这个节点怎么线上化(PM / 推进线负责人写)
		Impl       *string `json:"impl"`
		AssigneeID *string `json:"assigneeId"`
		DueDate    *string `json:"dueDate"` // 这个节点的结束日(YYYY-MM-DD;台账模式提交分析时必填)
		OwnerID    *string `json:"ownerId"` // 台账负责人:总行节点是项目里的一位 BH;分行节点归 CTO,不能指定
	}
	var body struct {
		Completeness     *string   `json:"completeness"`
		CompletenessNote *string   `json:"completenessNote"`
		Summary          *string   `json:"summary"`
		SummaryItems     *[]string `json:"summaryItems"`
		Lines            []lineIn  `json:"lines"`
		Nodes            []nodeIn  `json:"nodes"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if body.Completeness != nil && *body.Completeness != "" && !validCompleteness[*body.Completeness] {
		writeError(w, http.StatusBadRequest, "流程完整性的结论不合法")
		return
	}
	if len(body.Lines) > len(intakeLineKeys) {
		writeError(w, http.StatusBadRequest, "推进线最多 "+itoa(len(intakeLineKeys))+" 条")
		return
	}
	seenLine := map[string]bool{}
	for _, l := range body.Lines {
		if !validIntakeLines[l.Key] {
			writeError(w, http.StatusBadRequest, "推进线不合法")
			return
		}
		if seenLine[l.Key] {
			writeError(w, http.StatusBadRequest, "同一条推进线只能出现一次")
			return
		}
		seenLine[l.Key] = true
	}
	if len(body.Nodes) > maxIntakeNodes {
		writeError(w, http.StatusBadRequest, "一次最多修改 "+itoa(maxIntakeNodes)+" 个节点")
		return
	}
	// 同一个节点在同一笔请求里只出现一次(实施方式与交由都是节点属性)
	seenNode := map[string]bool{}
	for _, n := range body.Nodes {
		if !validIntakeLines[n.Line] {
			writeError(w, http.StatusBadRequest, "节点所属的推进线不合法")
			return
		}
		if n.Key == "" || seenNode[n.Key] {
			writeError(w, http.StatusBadRequest, "同一个节点只能出现一次")
			return
		}
		seenNode[n.Key] = true
		if n.Impl != nil && !validImpls[*n.Impl] {
			writeError(w, http.StatusBadRequest, "实施方式只能是总行实施或分行实施")
			return
		}
		if n.DueDate != nil && *n.DueDate != "" && !validDate(*n.DueDate) {
			writeError(w, http.StatusBadRequest, "节点结束日格式应为 YYYY-MM-DD")
			return
		}
		if n.Reason != nil {
			t := trimRunes(*n.Reason, maxIntakeText)
			n.Reason = &t
		}
		if n.Plan != nil {
			t := trimRunes(*n.Plan, maxIntakeText)
			n.Plan = &t
		}
	}
	// 整体线上化方案按条填写:去首尾空白(限长)后丢弃空条;与旧版 summary 同时给时以条目为准
	items := []string{}
	if body.SummaryItems != nil {
		if len(*body.SummaryItems) > maxIntakeSummaryItems {
			writeError(w, http.StatusBadRequest, "线上化方案一次最多 "+itoa(maxIntakeSummaryItems)+" 条")
			return
		}
		for _, s := range *body.SummaryItems {
			if t := trimRunes(s, maxIntakeText); t != "" {
				items = append(items, t)
			}
		}
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		ctx := r.Context()
		c, err := loadCaps(ctx, tx, pr.ID, a)
		if err != nil {
			return err
		}
		if _, err := intakeContextTx(pr); err != nil {
			return err
		}
		// 还没确认流程图:原因与方案都先不收(见 chart_confirm.go);新流程还没提交判断同样不收
		if err := requireChartConfirmed(ctx, tx, pr); err != nil {
			return err
		}
		// 分支判断之后的行为:优化线(motion)三类节点只读展示,原因 / 方案 / 结束日都不收——
		// PM 在本系统只登记流程优化动议(见 /motion);custom 整条按分行实施,实施方式字段一律按分行算
		_, branchVal, err := branchStateTx(ctx, tx, pr)
		if err != nil {
			return err
		}
		if branchVal == BranchMotion {
			return badRequest("流程优化线不填原因与实施方案：三类节点只做只读展示，请在「流程优化动议」里登记与上报")
		}
		if branchVal == BranchCustom {
			for i := range body.Nodes {
				branchImpl := ImplBranch
				body.Nodes[i].Impl = &branchImpl // 强制分行:忽略请求里的总行 / 分行选择
			}
		}
		// 权限:整体字段与方案要能管理项目;逐节点的数据,管理者或被交由的经办(只能改自己节点的原因)。
		// 权限校验先于状态校验——与项目里其他接口一致
		global := body.Completeness != nil || body.CompletenessNote != nil || body.Summary != nil || body.SummaryItems != nil
		lines, err := loadLinesTx(ctx, tx, pr.ID)
		if err != nil {
			return err
		}
		owns := func(line string) bool { return a.ID != "" && c.member() && lines[line].OwnerID == a.ID }
		if global && !c.manage() {
			return noPermission()
		}
		for _, l := range body.Lines {
			if !c.manage() && !owns(l.Key) {
				return noPermission()
			}
			// 推进线的负责人由 PM(或 CTO / 管理员)指定:负责人可以改自己那条的原因、方案与节点,但不能换人
			if l.OwnerID != nil && !c.manage() {
				return noPermission()
			}
		}
		if stages[0].Status != StageInProgress {
			return conflict("承接方案只能在 PM 推进时修改；评估进行中请先撤回评审")
		}
		// 节点必须确实在立项时的诊断结果里(已被消除的不能再标);交由对象必须是项目的参与成员
		asIs, _, err := asIsStepsTx(ctx, tx, pr.ID)
		if err != nil {
			return err
		}
		diag := Diagnose(asIs)
		known := map[string]map[string]bool{}
		for _, key := range intakeLineKeys {
			known[key] = map[string]bool{}
			for _, ref := range diag.refs(key) {
				known[key][ref.Key] = true
			}
		}
		merged, err := loadNodePlansTx(ctx, tx, pr.ID)
		if err != nil {
			return err
		}
		for _, n := range body.Nodes {
			if !known[n.Line][n.Key] {
				return badRequest("有节点不在「" + intakeLineTitle(n.Line) + "」的诊断结果里（可能已被消除），请刷新后重试")
			}
			cur := merged[n.Key]
			// 接管:台账模式的节点交给一位 BH 后,原因与实施方案(怎么线上化 / 实施方式 / 结束日)都归这位 BH 写,
			// 其他人(含 PM / CTO / 管理员)只读,要改先收回。换人与收回本身不受限
			takenOver := pr.ledger() && cur.AssigneeID != "" && cur.AssigneeID != a.ID
			if n.AssigneeID == nil && takenOver {
				var who string
				if err := tx.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1`, cur.AssigneeID).Scan(&who); err != nil {
					return err
				}
				return &apiError{http.StatusForbidden, "「" + nodeNames(diag, []string{n.Key})[n.Key] + "」交给了 " + who + " 接管，要改请先收回"}
			}
			// 接管人只能改自己节点的内容;换人与推进负责人归 PM 一方(或推进线负责人)。
			// 存量模式(七阶段)没有接管:被交由的经办只能写原因,实施方案字段仍归 PM 一方
			if c.manage() || owns(n.Line) {
				continue
			}
			implFields := n.Impl != nil || n.Plan != nil || n.DueDate != nil
			if n.AssigneeID != nil || n.OwnerID != nil || cur.AssigneeID != a.ID || (implFields && !pr.ledger()) {
				return noPermission()
			}
		}
		// 台账模式:原因分析先行——还有任何问题节点(含系统不互通)没写原因时,实施方案字段
		// (怎么线上化 / 实施方式 / 结束日 / 负责人)一律不能写;只写原因与交由的请求不受影响。
		// 整笔拒绝,一个字段都不落库。原因从全齐变回不齐时已写的实施方案保留,只是不能再改。
		// custom 分支的实施方式是系统强制写分行,不算用户改了实施方案(否则只写原因的请求也被拦)
		if pr.ledger() && ledgerReasonsLeft(diag, merged) > 0 {
			for _, n := range body.Nodes {
				cur := merged[n.Key]
				implChanged := n.Impl != nil && *n.Impl != cur.Impl && branchVal != BranchCustom
				if (n.Plan != nil && *n.Plan != cur.Plan) ||
					implChanged ||
					(n.DueDate != nil && *n.DueDate != cur.DueDate) ||
					(n.OwnerID != nil && *n.OwnerID != cur.OwnerID) {
					return badRequest("先完成原因分析，才能录入实施方案")
				}
			}
		}
		for _, n := range body.Nodes {
			if n.AssigneeID != nil && *n.AssigneeID != "" {
				ok, err := isProjectMemberTx(ctx, tx, pr.ID, *n.AssigneeID)
				if err != nil {
					return err
				}
				if !ok {
					return badRequest("「交由」的对象必须是项目的参与成员（PM / BH / TH）")
				}
				// 台账模式的接管人是这个节点的推进负责人:必须是项目里的 BH
				if pr.ledger() {
					var role string
					if err := tx.QueryRowContext(ctx, `SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2`, pr.ID, *n.AssigneeID).Scan(&role); err != nil {
						return err
					}
					if role != RoleHandler {
						return badRequest("接管节点的必须是这个项目里的 BH（业务经办）")
					}
				}
			}
			// 台账负责人:PM 自己接管的节点里,总行节点可以指定一位 BH 推进(不指定 = PM 兼管);
			// 分行节点归 CTO。交给 BH 接管的节点负责人就是接管人——上面的只读校验已经拦住了另指
			if n.OwnerID != nil && *n.OwnerID != "" {
				impl := ""
				if n.Impl != nil {
					impl = *n.Impl
				} else {
					impl = merged[n.Key].Impl
				}
				if impl == ImplBranch {
					return badRequest("分行实施的节点由 CTO 负责，不能指定负责人")
				}
				var role string
				err := tx.QueryRowContext(ctx, `SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2`,
					pr.ID, *n.OwnerID).Scan(&role)
				if errors.Is(err, sql.ErrNoRows) || (err == nil && role != RoleHandler) {
					return badRequest("节点负责人必须是这个项目里的 BH（业务经办）")
				}
				if err != nil {
					return err
				}
			}
		}
		for _, l := range body.Lines {
			if l.OwnerID != nil && *l.OwnerID != "" {
				ok, err := isProjectMemberTx(ctx, tx, pr.ID, *l.OwnerID)
				if err != nil {
					return err
				}
				if !ok {
					return badRequest("推进线的负责人必须是项目的参与成员（PM / BH / TH）")
				}
			}
		}
		changed := []string{}
		if global {
			// 按条填写时两个口径一起写:summary_items 整体覆盖,summary 同步成条目的换行拼接;
			// 只写旧版整段 summary 时由 saveIntakeReviewTx 把 summary_items 清空
			summary, summaryItems := body.Summary, (*[]string)(nil)
			if body.SummaryItems != nil {
				joined := strings.Join(items, "\n")
				summary, summaryItems = &joined, &items
			}
			if err := saveIntakeReviewTx(ctx, tx, pr.ID, body.Completeness, body.CompletenessNote, summary, summaryItems, a.ID); err != nil {
				return err
			}
			if body.SummaryItems != nil {
				changed = append(changed, "整体线上化方案 ×"+itoa(len(items))+" 条")
			} else if body.Summary != nil {
				changed = append(changed, "整体线上化方案")
			}
			if body.Completeness != nil || body.CompletenessNote != nil {
				changed = append(changed, "流程是否完整")
			}
		}
		for _, l := range body.Lines {
			before := lines[l.Key].OwnerID
			if err := saveLineTx(ctx, tx, pr.ID, l.Key, l.Reason, l.Solution, l.OwnerID, a.ID); err != nil {
				return err
			}
			changed = append(changed, intakeLineTitle(l.Key))
			// 换了负责人:告诉接手的人,并在动态里记一笔(自己接手的不必通知自己)
			if after := deref(l.OwnerID); after != "" && after != before && after != a.ID {
				title := intakeLineTitle(l.Key)
				var name string
				if err := tx.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1`, after).Scan(&name); err != nil {
					return err
				}
				if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, "intake_line_assigned", map[string]any{
					"line": l.Key, "lineTitle": title, "user": name, "userId": after,
				}); err != nil {
					return err
				}
				if err := notifyTx(ctx, tx, after, "intake_line_assigned", pr.ID, "", "",
					"「"+pr.Name+"」的推进线「"+title+"」交给你负责", "intake_line_assigned:"+pr.ID+":"+l.Key+":"+after+":"+timeNowKey()); err != nil {
					return err
				}
			}
		}
		// 逐节点的写入:原因、线上化方案、实施方式、交由。换了交由的人要通知,动态里也记一笔
		nodeNames := nodeNames(diag, func() []string {
			keys := make([]string, 0, len(body.Nodes))
			for _, n := range body.Nodes {
				keys = append(keys, n.Key)
			}
			return keys
		}())
		reasons, plans, impls, assignees, dues, owners := 0, 0, 0, 0, 0, 0
		for _, n := range body.Nodes {
			if err := saveNodeTx(ctx, tx, pr.ID, n.Line, n.Key, n.Reason, n.Plan, n.Impl, n.AssigneeID, n.DueDate, n.OwnerID, a.ID, pr.ledger()); err != nil {
				return err
			}
			if n.Reason != nil {
				reasons++
			}
			if n.Plan != nil {
				plans++
			}
			if n.Impl != nil {
				impls++
			}
			if n.AssigneeID != nil {
				assignees++
			}
			if n.DueDate != nil {
				dues++
			}
			if n.OwnerID != nil {
				owners++
			}
			after := deref(n.AssigneeID)
			if after != "" && after != merged[n.Key].AssigneeID && after != a.ID {
				name := nodeNames[n.Key]
				var who string
				if err := tx.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1`, after).Scan(&who); err != nil {
					return err
				}
				if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, "intake_node_assigned", map[string]any{
					"nodeKey": n.Key, "nodeName": name, "user": who, "userId": after,
				}); err != nil {
					return err
				}
				assigned := "「" + pr.Name + "」的节点「" + name + "」的原因交给你分析"
				if pr.ledger() {
					assigned = "「" + pr.Name + "」的节点「" + name + "」交给你接管：原因、怎么线上化、总行 / 分行实施与结束日都由你填"
				}
				if err := notifyTx(ctx, tx, after, "intake_node_assigned", pr.ID, "", "",
					assigned, "intake_node_assigned:"+pr.ID+":"+n.Key+":"+after+":"+timeNowKey()); err != nil {
					return err
				}
			}
		}
		if reasons > 0 {
			changed = append(changed, "节点原因 ×"+itoa(reasons))
		}
		if plans > 0 {
			changed = append(changed, "线上化方案 ×"+itoa(plans))
		}
		if impls > 0 {
			changed = append(changed, "实施方式 ×"+itoa(impls))
		}
		if assignees > 0 {
			changed = append(changed, "节点交由 ×"+itoa(assignees))
		}
		if dues > 0 {
			changed = append(changed, "节点结束日 ×"+itoa(dues))
		}
		if owners > 0 {
			changed = append(changed, "节点负责人 ×"+itoa(owners))
		}
		if len(changed) == 0 {
			return nil
		}
		return addEventTx(ctx, tx, pr.ID, "intake", "", a, "intake_solution_updated", map[string]any{"sections": changed})
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeIntake(w, r, a, pathID(r))
}

// ---- 节点原因的确认与收回 ----

// nodeActionIn 确认 / 收回某个节点原因的请求体:推进线 + 节点标识
type nodeActionIn struct {
	Line string `json:"line"`
	Key  string `json:"key"`
}

// intakeNodeActionTx 确认 / 收回的公共校验:推进线与节点要合法、项目在进行中、第一个阶段是承接阶段、
// 处于 PM 推进(阶段进行中)。权限(manage)由调用方先校验。返回合并后的节点数据与节点名。
func intakeNodeActionTx(ctx context.Context, tx *sql.Tx, pr *Project, stages []ProjectStage, in nodeActionIn) (NodePlan, string, error) {
	if !validIntakeLines[in.Line] {
		return NodePlan{}, "", badRequest("节点所属的推进线不合法")
	}
	if _, err := intakeContextTx(pr); err != nil {
		return NodePlan{}, "", err
	}
	if stages[0].Status != StageInProgress {
		return NodePlan{}, "", badRequest("只能在 PM 推进时确认或收回节点的原因")
	}
	if err := requireChartConfirmed(ctx, tx, pr); err != nil {
		return NodePlan{}, "", err
	}
	asIs, _, err := asIsStepsTx(ctx, tx, pr.ID)
	if err != nil {
		return NodePlan{}, "", err
	}
	diag := Diagnose(asIs)
	known := map[string]bool{}
	for _, line := range []string{LineOffline, LineMobile, LineInterop} {
		for _, ref := range diag.refs(line) {
			known[ref.Key] = true
		}
	}
	if !known[in.Key] {
		return NodePlan{}, "", badRequest("有节点不在原因分析的诊断结果里（可能已被消除），请刷新后重试")
	}
	merged, err := loadNodePlansTx(ctx, tx, pr.ID)
	if err != nil {
		return NodePlan{}, "", err
	}
	name := nodeNames(diag, []string{in.Key})[in.Key]
	return merged[in.Key], name, nil
}

// handleIntakeNodeConfirm POST /api/projects/{id}/intake/nodes/confirm —— PM 确认 BH 写的节点原因(仅存量模式):
// 要求已交由、原因非空、还没确认过。确认后这个节点在推进监控里就算完成。
func (s *postgresStore) handleIntakeNodeConfirm(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body nodeActionIn
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, stages []ProjectStage, _ *actor, c caps) error {
		if !c.manage() {
			return noPermission()
		}
		// 台账模式没有「PM 确认 BH 写的原因」这一步:交给 BH 接管的节点 BH 写完就算数,PM 只看
		if pr.ledger() {
			return badRequest("交给 BH 接管的节点写完就算数，不用确认；要改请先收回")
		}
		pl, name, err := intakeNodeActionTx(ctx, tx, pr, stages, body)
		if err != nil {
			return err
		}
		// 状态校验在权限之后:三种不满足都要说清差什么
		if strings.TrimSpace(pl.Reason) == "" {
			return badRequest("「" + name + "」的原因还没写，不用确认")
		}
		if pl.AssigneeID == "" {
			return badRequest("「" + name + "」的原因是 PM 自己写的，不需要确认")
		}
		if pl.ConfirmedAt != nil {
			return conflict("「" + name + "」的原因已经确认过了")
		}
		if _, err := tx.ExecContext(ctx, `UPDATE intake_node_plans SET confirmed_at = now(), confirmed_by = $3, updated_by = $3, updated_at = now()
			WHERE project_id = $1 AND node_key = $2`, pr.ID, body.Key, a.ID); err != nil {
			return err
		}
		var who string
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1`, pl.AssigneeID).Scan(&who); err != nil {
			return err
		}
		if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, "intake_node_confirmed", map[string]any{
			"line": body.Line, "nodeKey": body.Key, "nodeName": name, "user": who, "userId": pl.AssigneeID,
		}); err != nil {
			return err
		}
		return notifyTx(ctx, tx, pl.AssigneeID, "intake_node_confirmed", pr.ID, "", "",
			a.name()+"已确认你写的「"+name+"」的原因", "intake_node_confirmed:"+pr.ID+":"+body.Key+":"+timeNowKey())
	}) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleIntakeNodeTakeover POST /api/projects/{id}/intake/nodes/takeover —— PM 把交给 BH 的节点收回来自己接管:
// 存量模式要求原因还没写(写了就不能收回,让 PM 直接确认);台账模式随时能收(没有确认这一步)。收回后清掉交由人。
func (s *postgresStore) handleIntakeNodeTakeover(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body nodeActionIn
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, stages []ProjectStage, _ *actor, c caps) error {
		if !c.manage() {
			return noPermission()
		}
		pl, name, err := intakeNodeActionTx(ctx, tx, pr, stages, body)
		if err != nil {
			return err
		}
		if pl.AssigneeID == "" {
			return badRequest("「" + name + "」没有交给 BH 接管，不用收回")
		}
		// 存量模式:原因写了就不能收回,让 PM 直接确认。台账模式没有确认这一步,交给 BH 的节点 PM 只读,
		// 要改就得先收回——所以什么时候都能收,BH 写过的原因与方案原样留下,收回后归 PM 改
		if strings.TrimSpace(pl.Reason) != "" && !pr.ledger() {
			return badRequest("「" + name + "」的原因已经写了，不能收回；可以直接确认")
		}
		// 台账模式的结束日是实施方案的一部分:收回交由不清它(存量模式照旧连截止日一起清)
		takeoverSQL := `UPDATE intake_node_plans SET assignee_id = '', assigned_at = NULL, due_date = NULL, updated_by = $3, updated_at = now()
			WHERE project_id = $1 AND node_key = $2`
		if pr.ledger() {
			takeoverSQL = `UPDATE intake_node_plans SET assignee_id = '', assigned_at = NULL, updated_by = $3, updated_at = now()
				WHERE project_id = $1 AND node_key = $2`
		}
		if _, err := tx.ExecContext(ctx, takeoverSQL, pr.ID, body.Key, a.ID); err != nil {
			return err
		}
		var who string
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1`, pl.AssigneeID).Scan(&who); err != nil {
			return err
		}
		if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, "intake_node_taken_back", map[string]any{
			"line": body.Line, "nodeKey": body.Key, "nodeName": name, "user": who, "userId": pl.AssigneeID,
		}); err != nil {
			return err
		}
		takenBack := "「" + name + "」的原因" + a.name() + "收回去自己写了，你不用再写"
		if pr.ledger() {
			takenBack = "「" + name + "」" + a.name() + "收回去了，你不用再管这个节点"
		}
		return notifyTx(ctx, tx, pl.AssigneeID, "intake_node_taken_back", pr.ID, "", "",
			takenBack, "intake_node_taken_back:"+pr.ID+":"+body.Key+":"+timeNowKey())
	}) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ---- 申请 CTO 协助 ----

// handleIntakeSupport POST /api/projects/{id}/intake/cto-support —— PM 申请 CTO 协助，CTO 响应。
//
//	request  PM 发起申请(须写明需要协助的事项),通知全部 CTO
//	withdraw PM 撤回还没人响应的申请
//	join     CTO 响应,加入协助
//	release  PM 或协助中的 CTO 结束协助
func (s *postgresStore) handleIntakeSupport(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		Action string `json:"action"`
		Note   string `json:"note"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	body.Note = trimRunes(body.Note, maxIntakeNote)
	if body.Action != "request" && body.Action != "withdraw" && body.Action != "join" && body.Action != "release" {
		writeError(w, http.StatusBadRequest, "action 不合法")
		return
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		ctx := r.Context()
		c, err := loadCaps(ctx, tx, pr.ID, a)
		if err != nil {
			return err
		}
		if err := requireChartConfirmed(ctx, tx, pr); err != nil {
			return err
		}
		if _, err := intakeContextTx(pr); err != nil {
			return err
		}
		// 新流程的优化线不经过首席技术官:不申请、不协助
		if _, branchVal, err := branchStateTx(ctx, tx, pr); err != nil {
			return err
		} else if branchVal == BranchMotion {
			return badRequest("流程优化线不经过首席技术官，不能申请协助")
		}
		sup := parseSupport(pr.CtoSupport)
		who := sup.JoinedByName // 结束协助时,事件里要记下是谁
		now := time.Now()
		kind, text, user := "", "", ""
		switch body.Action {
		case "request":
			if !c.manage() {
				return noPermission()
			}
			if stages[0].Status != StageInProgress {
				return badRequest("只能在 PM 推进时申请 CTO 协助")
			}
			if sup.Status != SupportNone {
				return conflict("已经申请过 CTO 协助")
			}
			if body.Note == "" {
				return badRequest("申请 CTO 协助要写明需要协助的事项")
			}
			sup = CtoSupport{Status: SupportRequested, Reason: body.Note, RequestedByID: a.ID, RequestedByName: a.name(), RequestedAt: &now}
			kind, text = "cto_support_requested", "「"+pr.Name+"」申请首席技术官协助："+body.Note
		case "withdraw":
			if !c.manage() {
				return noPermission()
			}
			if sup.Status != SupportRequested {
				return conflict("没有等待响应的 CTO 协助申请")
			}
			sup = CtoSupport{Status: SupportNone}
			kind, text = "cto_support_withdrawn", "「"+pr.Name+"」撤回了首席技术官协助申请"
		case "join":
			if !c.CTO && !c.Admin {
				return noPermission()
			}
			if sup.Status != SupportRequested {
				return conflict("这个项目没有等待响应的 CTO 协助申请")
			}
			sup.Status, sup.JoinedByID, sup.JoinedByName, sup.JoinedAt = SupportJoined, a.ID, a.name(), &now
			kind, text, user = "cto_support_joined", a.name()+" 已加入「"+pr.Name+"」，协助需求承接", a.name()
		case "release":
			if !c.CTO && !c.Admin && !c.manage() {
				return noPermission()
			}
			if sup.Status != SupportJoined {
				return conflict("当前没有 CTO 在协助这个项目")
			}
			sup = CtoSupport{Status: SupportNone}
			kind, text, user = "cto_support_released", "「"+pr.Name+"」的首席技术官协助已结束", who
		}
		raw, _ := json.Marshal(sup)
		if _, err := tx.ExecContext(ctx, `UPDATE projects SET cto_support = $2::jsonb WHERE id = $1`, pr.ID, string(raw)); err != nil {
			return err
		}
		if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, kind, map[string]any{"note": body.Note, "user": user}); err != nil {
			return err
		}
		// 申请与撤回告诉全部 CTO(系统里还没有 CTO 岗位时告诉管理员);响应与结束告诉 PM
		if kind == "cto_support_requested" || kind == "cto_support_withdrawn" {
			to, err := usersWithJobTx(ctx, tx, RoleCTO)
			if err != nil {
				return err
			}
			if len(to) == 0 {
				if to, err = usersWithRoleTx(ctx, tx, "admin"); err != nil {
					return err
				}
			}
			return notifyManyTx(ctx, tx, userIDs(to), kind, pr.ID, "", "", text, kind+":"+pr.ID+":"+timeNowKey())
		}
		pms, err := memberUserIDsByRoleTx(ctx, tx, pr.ID, RolePM)
		if err != nil {
			return err
		}
		return notifyManyTx(ctx, tx, pms, kind, pr.ID, "", "", text, kind+":"+pr.ID+":"+timeNowKey())
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeIntake(w, r, a, pathID(r))
}

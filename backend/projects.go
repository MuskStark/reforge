package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

// registerProjectRoutes 流程项目的全部接口(架构见 docs/process-management-architecture.md 第 12 节)
func registerProjectRoutes(mux *http.ServeMux, st *postgresStore) {
	// 项目
	mux.HandleFunc("GET /api/projects", st.handleListProjects)
	mux.HandleFunc("GET /api/projects/{id}", st.handleGetProject)
	mux.HandleFunc("PATCH /api/projects/{id}", st.handlePatchProject)
	mux.HandleFunc("POST /api/projects/{id}/status", st.handleProjectStatus)
	// 完成核准:PMO 对完成申请的通过/退回(申请由 POST status {status:"done"} 发起)
	mux.HandleFunc("POST /api/projects/{id}/completion", st.handleCompletionDecision)
	mux.HandleFunc("PUT /api/projects/{id}/members", st.handleMembers)
	// 整体交付:PM 把整个项目交给一位 BH 管理(收回传空 userId),交付后该 BH 与 PM 同权
	mux.HandleFunc("POST /api/projects/{id}/manager", st.handleProjectManager)
	mux.HandleFunc("POST /api/projects/{id}/stages/{seq}/enter", st.handleStageEnter)
	mux.HandleFunc("POST /api/projects/{id}/stages/{seq}/skip", st.handleStageSkip)
	mux.HandleFunc("GET /api/projects/{id}/events", st.handleProjectEvents)
	// 关卡评审
	mux.HandleFunc("GET /api/projects/{id}/reviews", st.handleListReviews)
	mux.HandleFunc("POST /api/projects/{id}/reviews", st.handleSubmitReview)
	// PM 确认流程图没问题(确认前写不了原因与方案,确认后流程图锁定;见 chart_confirm.go)
	mux.HandleFunc("POST /api/projects/{id}/chart/confirm", st.handleConfirmChart)
	// PM 核对流程图(2026-12-28 新流程核实三小步的第①步;定线前必须已核对且核对后图没改过)
	mux.HandleFunc("POST /api/projects/{id}/chart/check", st.handleCheckChart)
	mux.HandleFunc("POST /api/reviews/{id}/decide", st.handleDecideReview)
	mux.HandleFunc("POST /api/reviews/{id}/withdraw", st.handleWithdrawReview)
	mux.HandleFunc("GET /api/reviews/pending", st.handlePendingReviews)
	// 工作项
	mux.HandleFunc("GET /api/projects/{id}/items", st.handleListItems)
	mux.HandleFunc("POST /api/projects/{id}/items", st.handleCreateItem)
	mux.HandleFunc("PATCH /api/items/{id}", st.handlePatchItem)
	mux.HandleFunc("DELETE /api/items/{id}", st.handleDeleteItem)
	mux.HandleFunc("POST /api/items/{id}/links", st.handleLinkItem)
	mux.HandleFunc("DELETE /api/items/{id}/links", st.handleUnlinkItem)
	mux.HandleFunc("POST /api/items/{id}/split", st.handleSplitItem)
	mux.HandleFunc("GET /api/me/items", st.handleMyItems)
	// 评论与简报
	mux.HandleFunc("GET /api/projects/{id}/comments", st.handleListComments)
	mux.HandleFunc("POST /api/projects/{id}/comments", st.handleCreateComment)
	mux.HandleFunc("POST /api/projects/{id}/updates", st.handleProjectUpdate)
	// 流程版本
	mux.HandleFunc("GET /api/projects/{id}/versions", st.handleVersions)
	mux.HandleFunc("GET /api/projects/{id}/versions/{version}", st.handleVersionSteps)
	mux.HandleFunc("GET /api/projects/{id}/compare", st.handleCompare)
	// 通知与聚合
	mux.HandleFunc("GET /api/notifications", st.handleNotifications)
	mux.HandleFunc("POST /api/notifications/read", st.handleReadNotifications)
	mux.HandleFunc("GET /api/overview", st.handleOverview)
	mux.HandleFunc("GET /api/admin/overview", st.handleOverview) // 旧大屏沿用此路径
	// 导出:项目清单(CSV;GET 导出全部或某状态,POST {ids} 导出所选)与单个项目报告(Markdown / JSON)
	mux.HandleFunc("GET /api/projects/export.csv", st.handleExportProjectsCSV)
	mux.HandleFunc("POST /api/projects/export.csv", st.handleExportProjectsCSV)
	mux.HandleFunc("GET /api/projects/{id}/export", st.handleExportProject)
}

func pathID(r *http.Request) string { return strings.TrimSpace(r.PathValue("id")) }

// seqParam 解析路径里的阶段序号。上限只是防胡填的粗边界:每个项目有几个阶段取决于它立项时的模板,
// 是否越界由各接口在拿到项目后按"只能操作当前 / 更早的阶段"的规则判断。
func seqParam(w http.ResponseWriter, r *http.Request) (int, bool) {
	seq, err := strconv.Atoi(r.PathValue("seq"))
	if err != nil || seq < 1 || seq > maxStages {
		writeError(w, http.StatusBadRequest, "阶段序号不合法")
		return 0, false
	}
	return seq, true
}

// stageStatusOf 项目里某个序号的阶段现状
func stageStatusOf(stages []ProjectStage, seq int) (ProjectStage, bool) {
	if seq < 1 || seq > len(stages) {
		return ProjectStage{}, false
	}
	return stages[seq-1], true
}

// ---- 列表与详情 ----

func (s *postgresStore) handleListProjects(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	where, args := "", []any{}
	if !a.seesAllProjects() {
		// PM / BH / TH 只看自己是成员的项目与自己提交的需求;纯提交人只看自己提交的(见 visibility.go)
		where, args = "WHERE "+visibleProjectCond("$1"), []any{a.ID}
	} else if r.URL.Query().Get("view") == "mine" {
		// 看全局的人点「我参与的」:按项目成员过滤(受限账号本来就只看得到自己参与的,不必再筛)
		where = `WHERE EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = pr.id AND m.user_id = $1)`
		args = append(args, a.ID)
	}
	projects, err := listProjects(r.Context(), s.db, where, args...)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	ids := make([]string, 0, len(projects))
	for _, pr := range projects {
		ids = append(ids, pr.ID)
	}
	bundle, err := loadBundle(r.Context(), s.db, ids)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	wantPending, wantStatus, query := r.URL.Query().Get("pending"), r.URL.Query().Get("status"), strings.TrimSpace(r.URL.Query().Get("q"))
	wantProgress := r.URL.Query().Get("progress")
	out := []*ProjectView{}
	for _, pr := range projects {
		c, err := loadCaps(r.Context(), s.db, pr.ID, a)
		if err != nil {
			writeErr(w, r, err)
			return
		}
		v := bundle.view(pr, nil, c)
		// 推进监控的摘要:每个项目都算一份(判定规则只在 progress.go 一处)
		p, err := progressOf(r.Context(), s.db, pr, *a)
		if err != nil {
			writeErr(w, r, err)
			return
		}
		brief := p.brief()
		v.Progress = &brief
		if wantPending != "" && v.PendingOn != wantPending {
			continue
		}
		if wantStatus != "" && v.Status != wantStatus {
			continue
		}
		// 搜索同时匹配提交人的实时显示名(created_by 解析)与表单里的申报人文字:
		// 用户改名后按新名字也能搜到这条流程
		if query != "" && !strings.Contains(strings.ToLower(v.Name+" "+v.CreatedByName+" "+v.Applicant), strings.ToLower(query)) {
			continue
		}
		if wantProgress != "" && !progressFilterMatch(v.Progress.State, wantProgress, v.Progress.Ledger) {
			continue
		}
		out = append(out, v)
	}
	// 不按状态筛选时,要紧的排前面:状态严重度(late, block, stall, wait, ok)优先,
	// 其次没动静的天数多的在前,最后按创建时间
	if wantStatus == "" {
		sort.SliceStable(out, func(i, j int) bool {
			bi, bj := out[i].Progress, out[j].Progress
			if bi == nil || bj == nil {
				return bj == nil && bi != nil
			}
			if ri, rj := progRank(bi.State), progRank(bj.State); ri != rj {
				return ri < rj
			}
			if bi.StalledDays != bj.StalledDays {
				return bi.StalledDays > bj.StalledDays
			}
			return out[i].CreatedAt.After(out[j].CreatedAt)
		})
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *postgresStore) handleGetProject(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	pr, err := getProject(r.Context(), s.db, pathID(r), false)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	// 可见性已由 guardVisibility 在路由入口判过(不可见 = 404);这里只处理真的不存在
	if pr == nil {
		writeError(w, http.StatusNotFound, "项目不存在")
		return
	}
	bundle, err := loadBundle(r.Context(), s.db, []string{pr.ID})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	users, err := s.ListUsers()
	if err != nil {
		writeErr(w, r, err)
		return
	}
	c, err := loadCaps(r.Context(), s.db, pr.ID, a)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	// 详情带完整的推进状态(单元按「要留意的在前」排序,见 progress.go)
	p, err := progressOf(r.Context(), s.db, pr, *a)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		*ProjectView
		Progress *Progress `json:"progress"`
	}{bundle.view(pr, users, c), &p})
}

// ---- 修改 ----

func (s *postgresStore) handlePatchProject(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		Priority     *string         `json:"priority"`
		Value        *string         `json:"value"`
		Complexity   *string         `json:"complexity"`
		DueDate      *string         `json:"dueDate"`
		StageDueDate *string         `json:"stageDueDate"` // 当前阶段的截止日(YYYY-MM-DD;空串清除)
		Analysis     json.RawMessage `json:"analysis"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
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
	if body.StageDueDate != nil && *body.StageDueDate != "" && !validDate(*body.StageDueDate) {
		writeError(w, http.StatusBadRequest, "阶段截止日格式应为 YYYY-MM-DD")
		return
	}
	analysis := ""
	if len(body.Analysis) > 0 && string(body.Analysis) != "null" {
		var obj map[string]any
		if json.Unmarshal(body.Analysis, &obj) != nil || obj == nil {
			writeError(w, http.StatusBadRequest, "分析报告必须是 JSON 对象")
			return
		}
		if len(body.Analysis) > 16*1024 {
			writeError(w, http.StatusBadRequest, "分析报告过长")
			return
		}
		analysis = string(body.Analysis)
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, _ []ProjectStage) error {
		c, err := loadCaps(r.Context(), tx, pr.ID, a)
		if err != nil {
			return err
		}
		if !c.manage() {
			return noPermission()
		}
		if pr.Status == ProjDone || pr.Status == ProjCancelled {
			return badRequest("项目已结束，不能再修改")
		}
		changed := []string{}
		if body.Priority != nil {
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET priority = $2 WHERE id = $1`, pr.ID, *body.Priority); err != nil {
				return err
			}
			changed = append(changed, "优先级")
		}
		if body.Value != nil {
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET value = $2 WHERE id = $1`, pr.ID, *body.Value); err != nil {
				return err
			}
			changed = append(changed, "改造价值")
		}
		if body.Complexity != nil {
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET complexity = $2 WHERE id = $1`, pr.ID, *body.Complexity); err != nil {
				return err
			}
			changed = append(changed, "复杂度")
		}
		if body.DueDate != nil {
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET due_date = NULLIF($2,'')::date WHERE id = $1`, pr.ID, *body.DueDate); err != nil {
				return err
			}
			changed = append(changed, "目标完成日")
		}
		if body.StageDueDate != nil {
			// 当前阶段的截止日:推进监控「这一步晚了几天」的基准
			if _, err := tx.ExecContext(r.Context(), `UPDATE project_stages SET due_date = NULLIF($3,'')::date WHERE project_id = $1 AND seq = $2`,
				pr.ID, pr.CurrentStage, *body.StageDueDate); err != nil {
				return err
			}
			changed = append(changed, "阶段截止日")
		}
		if analysis != "" {
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET analysis = $2::jsonb WHERE id = $1`, pr.ID, analysis); err != nil {
				return err
			}
			changed = append(changed, "分析报告")
		}
		if len(changed) == 0 {
			return nil
		}
		return addEventTx(r.Context(), tx, pr.ID, "project", "", a, "project_updated", map[string]any{"fields": changed})
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeProject(w, r, a, pathID(r))
}

// writeProject 回写项目完整视图
func (s *postgresStore) writeProject(w http.ResponseWriter, r *http.Request, a *actor, id string) {
	pr, err := getProject(r.Context(), s.db, id, false)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if pr == nil {
		writeError(w, http.StatusNotFound, "项目不存在")
		return
	}
	bundle, err := loadBundle(r.Context(), s.db, []string{id})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	users, err := s.ListUsers()
	if err != nil {
		writeErr(w, r, err)
		return
	}
	c, err := loadCaps(r.Context(), s.db, id, a)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, bundle.view(pr, users, c))
}

func (s *postgresStore) handleProjectStatus(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		Status string `json:"status"`
		Note   string `json:"note"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	body.Note = trimRunes(body.Note, 500)
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		c, err := loadCaps(r.Context(), tx, pr.ID, a)
		if err != nil {
			return err
		}
		// 状态权限分档:取消 = 管理员/CTO(skip);搁置/恢复 = manage;完成走核准流,见下方 done 分支
		if body.Status == ProjCancelled {
			if !c.skip() {
				return noPermission()
			}
		} else if body.Status != ProjDone && !c.manage() {
			return noPermission()
		}
		if pr.Status == body.Status {
			return conflict("项目已处于该状态")
		}
		switch body.Status {
		case ProjOnHold:
			if pr.Status != ProjActive {
				return badRequest("只有进行中的项目可以搁置")
			}
		case ProjActive:
			if pr.Status != ProjOnHold {
				return badRequest("只有已搁置的项目可以恢复")
			}
		case ProjCancelled:
			if pr.Status == ProjDone {
				return badRequest("已完成的项目不能取消")
			}
		case ProjDone:
			if pr.Status != ProjActive {
				return badRequest("只有进行中的项目可以标记完成")
			}
			// 台账模式:全部节点处理完后系统自动进入「待 PMO 确认」,PM 不再手工申请,PMO 在完成核准上定论
			if pr.ledger() {
				return badRequest("台账模式的项目在全部节点处理完后自动进入「待 PMO 确认」，无需申请；请等系统提交或由 PMO 处理")
			}
			// 验收阶段(模板里带 accept 标识的阶段,见 template.go)通过后才能申请/标记完成
			accept, hasAccept := pr.acceptStage()
			if hasAccept && !c.Admin {
				st, has := stageStatusOf(stages, accept.Seq)
				if !has || (st.Status != StageApproved && st.Status != StageSkipped) {
					return badRequest("「" + accept.Name + "」通过后才能标记项目完成")
				}
			}
			// 完成必须经 PMO 核准:PMO 与管理员直接标记;其他能推进的人(PM/CTO)发起申请,
			// 在 PMO 处形成待办,核准后才真正完成
			if !c.assign() {
				if pr.CompletionStatus == CompletionPending {
					return conflict("完成申请已在待 PMO 核准,请耐心等待")
				}
				now := time.Now()
				if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET completion_status = 'pending',
					completion_requested_at = $2, completion_requested_by = $3, completion_note = $4, updated_at = now(), version = version + 1
					WHERE id = $1`, pr.ID, now, a.ID, body.Note); err != nil {
					return err
				}
				if err := addEventTx(r.Context(), tx, pr.ID, "project", "", a, "completion_requested", map[string]any{
					"note": body.Note, "acceptStage": acceptNameOf(hasAccept, accept),
				}); err != nil {
					return err
				}
				// 核准待办只发 PMO 岗位(2026-12-23 用户定的:管理员不因为身份被当成核准的经办人)
				message := "「" + pr.Name + "」申请标记完成，待你核准"
				if pmos, err := usersWithJobTx(r.Context(), tx, RoleViewer); err == nil {
					_ = notifyManyTx(r.Context(), tx, userIDs(pmos), "completion_requested", pr.ID, "", "", message,
						"completion_requested:"+pr.ID+":"+now.Format("20060102150405"))
				}
				audit(r, "completion.request", "project", pr.ID, "note", body.Note)
				return nil
			}
			// PMO/管理员直接完成:顺手落核准信息
			now := time.Now()
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET status = $2,
				completed_at = CASE WHEN $2 = 'done' THEN COALESCE(completed_at, $3) ELSE NULL END,
				completion_status = CASE WHEN $2 = 'done' THEN 'approved' ELSE completion_status END,
				updated_at = now(), version = version + 1 WHERE id = $1`,
				pr.ID, body.Status, now); err != nil {
				return err
			}
		default:
			return badRequest("项目状态不合法")
		}
		if body.Status == ProjDone {
			// 完成动作(核准流的终点)单独记一条事件,带 PMO 核准语义
			if err := addEventTx(r.Context(), tx, pr.ID, "project", "", a, "completion_approved", map[string]any{
				"note": body.Note, "direct": pr.CompletionStatus != CompletionPending,
			}); err != nil {
				return err
			}
		}
		now := time.Now()
		if body.Status != ProjDone {
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET status = $2,
				completed_at = CASE WHEN $2 = 'done' THEN COALESCE(completed_at, $3) ELSE NULL END WHERE id = $1`,
				pr.ID, body.Status, now); err != nil {
				return err
			}
		}
		if body.Status == ProjCancelled {
			// 取消项目时,仍在等待的评审一并作废;等 PMO 终审与待核准的完成申请也一并清掉
			if _, err := tx.ExecContext(r.Context(), `UPDATE gate_reviews SET status = 'withdrawn', decided_at = now()
				WHERE project_id = $1 AND status = 'pending'`, pr.ID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET final_status = '', final_review_id = '',
				completion_status = '', completion_requested_at = NULL, completion_requested_by = '', completion_note = '' WHERE id = $1`, pr.ID); err != nil {
				return err
			}
		}
		if err := addEventTx(r.Context(), tx, pr.ID, "project", "", a, "project_status", map[string]any{
			"from": pr.Status, "to": body.Status, "note": body.Note,
		}); err != nil {
			return err
		}
		members, err := memberUserIDsTx(r.Context(), tx, pr.ID)
		if err != nil {
			return err
		}
		label := map[string]string{ProjOnHold: "已搁置", ProjActive: "已恢复", ProjCancelled: "已取消", ProjDone: "已完成"}[body.Status]
		return notifyManyTx(r.Context(), tx, members, "project_status", pr.ID, "", "",
			"「"+pr.Name+"」"+label, "project_status:"+pr.ID+":"+body.Status+":"+now.Format("20060102150405"))
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeProject(w, r, a, pathID(r))
}

// acceptNameOf 验收阶段名;没有验收阶段时给空串
func acceptNameOf(has bool, t StageTemplate) string {
	if !has {
		return ""
	}
	return t.Name
}

// handleCompletionDecision POST /api/projects/{id}/completion —— PMO 核准完成申请:
// approve = 标记项目完成;reject = 退回申请,项目继续推进。仅 PMO 与管理员。
// 台账模式的最终确认也走这里:全部节点处理完后系统自动置 completion_status = pending,
// 通过即项目完成(留已发布版本快照);退回时 PMO 可以点名若干节点退回上一个状态
// (已关闭 → 已解决待确认;已上线 → 测试中;其余不变),退回原因必填。
func (s *postgresStore) handleCompletionDecision(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		Decision string      `json:"decision"` // approve | reject
		Note     string      `json:"note"`
		Nodes    []nodeRefIn `json:"nodes"` // 台账模式退回时点名退回的节点(可空)
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	body.Note = trimRunes(body.Note, 500)
	if body.Decision != "approve" && body.Decision != "reject" {
		writeError(w, http.StatusBadRequest, "decision 应为 approve 或 reject")
		return
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		c, err := loadCaps(r.Context(), tx, pr.ID, a)
		if err != nil {
			return err
		}
		if !c.assign() {
			return noPermission()
		}
		if pr.CompletionStatus != CompletionPending {
			return conflict("这个项目没有待核准的完成申请")
		}
		requester := pr.CompletionRequestedBy
		switch body.Decision {
		case "approve":
			if pr.Status != ProjActive {
				return badRequest("只有进行中的项目可以标记完成")
			}
			// 台账模式:项目完成时留已发布版本的流程定义快照(存量模式由 G6 触发)
			if pr.ledger() {
				p, err := processStepsTx(r.Context(), tx, pr.ProcessID)
				if err != nil {
					return err
				}
				if err := snapshotVersionTx(r.Context(), tx, pr.ID, p, "published", "PMO 最终确认通过时发布的流程定义", a.ID); err != nil {
					return err
				}
			} else {
				// 闸门在申请时已把过;核准时再验一次,防申请后阶段被回退重做
				accept, hasAccept := pr.acceptStage()
				if hasAccept && !c.Admin {
					st, has := stageStatusOf(stages, accept.Seq)
					if !has || (st.Status != StageApproved && st.Status != StageSkipped) {
						return badRequest("「" + accept.Name + "」通过后才能标记项目完成;请先退回申请")
					}
				}
			}
			now := time.Now()
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET status = 'done',
				completed_at = COALESCE(completed_at, $2), completion_status = 'approved',
				updated_at = now(), version = version + 1 WHERE id = $1`, pr.ID, now); err != nil {
				return err
			}
			if err := addEventTx(r.Context(), tx, pr.ID, "project", "", a, "completion_approved", map[string]any{
				"note": body.Note, "ledger": pr.ledger(),
			}); err != nil {
				return err
			}
			audit(r, "completion.approve", "project", pr.ID)
		case "reject":
			// 流程优化线的退回:动议回到「优化中」,并记一条系统进度说明(没有节点可点名退回)
			_, branchVal, err := branchStateTx(r.Context(), tx, pr)
			if err != nil {
				return err
			}
			if branchVal == BranchMotion {
				if len(body.Nodes) > 0 {
					return badRequest("流程优化线的项目没有节点台账，退回不能点名节点")
				}
				if _, err := tx.ExecContext(r.Context(), `UPDATE project_motions SET status = $2, updated_at = now()
					WHERE project_id = $1`, pr.ID, MotionInProgress); err != nil {
					return err
				}
				if _, err := tx.ExecContext(r.Context(), `INSERT INTO motion_updates (id, project_id, status, note, at, by)
					VALUES ($1, $2, $3, $4, now(), $5)`, newID(), pr.ID, MotionInProgress,
					"项目管理办公室退回最终确认："+body.Note, a.ID); err != nil {
					return err
				}
				if err := addEventTx(r.Context(), tx, pr.ID, "intake", "", a, eventMotionProgress, map[string]any{
					"status": MotionInProgress, "statusLabel": motionStatusLabel(MotionInProgress),
					"note": body.Note, "system": true,
				}); err != nil {
					return err
				}
			}
			// 台账模式退回:PMO 可以点名若干节点退回上一个状态(已关闭 → 已解决待确认;已上线 → 测试中),
			// 其余不变;点名了节点时退回原因必填(本来就必填)
			if pr.ledger() && branchVal != BranchMotion && len(body.Nodes) > 0 {
				if err := rollbackLedgerNodesTx(r.Context(), tx, pr, body.Nodes, body.Note, a); err != nil {
					return err
				}
			}
			if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET completion_status = '',
				completion_requested_at = NULL, completion_requested_by = '', completion_note = '',
				updated_at = now(), version = version + 1 WHERE id = $1`, pr.ID); err != nil {
				return err
			}
			if err := addEventTx(r.Context(), tx, pr.ID, "project", "", a, "completion_rejected", map[string]any{
				"note": body.Note, "rolledBack": len(body.Nodes), "ledger": pr.ledger(), "motion": branchVal == BranchMotion,
			}); err != nil {
				return err
			}
			audit(r, "completion.reject", "project", pr.ID, "note", body.Note)
		}
		// 结果通知成员(含发起人);退回时单独再知会发起人
		members, err := memberUserIDsTx(r.Context(), tx, pr.ID)
		if err != nil {
			return err
		}
		now := time.Now()
		label, kind := "已核准完成", "completion_approved"
		if body.Decision == "reject" {
			label, kind = "的完成申请被项目管理办公室退回", "completion_rejected"
		}
		message := "「" + pr.Name + "」" + label
		if body.Note != "" {
			message += "：" + body.Note
		}
		if err := notifyManyTx(r.Context(), tx, members, kind, pr.ID, "", "", message,
			kind+":"+pr.ID+":"+now.Format("20060102150405")); err != nil {
			return err
		}
		if body.Decision == "reject" && requester != "" && requester != a.ID {
			return notifyManyTx(r.Context(), tx, []string{requester}, kind, pr.ID, "", "", message,
				kind+":req:"+pr.ID+":"+now.Format("20060102150405"))
		}
		return nil
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeProject(w, r, a, pathID(r))
}

// handleMembers 增删项目成员(流程的权限分配,规则见 caps.canAssign):
// PMO 指派 PM(需求承接里在初级分析之后),CTO 分配 TH(科技经办),PM 分配 BH(业务经办),管理员不受限。
// PM 可以有多名,其中一名是主负责(lead=true 指定;没指定时取最早到岗的)。
func (s *postgresStore) handleMembers(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		UserID string `json:"userId"`
		Role   string `json:"role"`
		Action string `json:"action"` // add | remove
		Lead   *bool  `json:"lead"`   // 仅指派 PM 时有意义:设为主负责
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if !validProjectRoles[body.Role] {
		writeError(w, http.StatusBadRequest, "项目角色不合法")
		return
	}
	if body.Action != "add" && body.Action != "remove" {
		writeError(w, http.StatusBadRequest, "action 应为 add 或 remove")
		return
	}
	u, err := s.GetUserByID(body.UserID)
	if err != nil || u == nil {
		writeError(w, http.StatusBadRequest, "用户不存在")
		return
	}
	err = s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		ctx := r.Context()
		c, err := loadCaps(ctx, tx, pr.ID, a)
		if err != nil {
			return err
		}
		if !c.canAssign(body.Role) {
			return noPermission()
		}
		if pr.Status == ProjDone || pr.Status == ProjCancelled {
			return badRequest("项目已结束，不能再调整成员")
		}
		intake, hasIntake := pr.intakeStage()
		atIntakeGate := hasIntake && pr.CurrentStage == intake.Seq && stages[intake.Seq-1].Status == StagePending
		roleLabel := map[string]string{RolePM: "PM", RoleHandler: "BH", RoleDev: "TH", RoleViewer: "PMO"}[body.Role]
		if body.Action == "remove" {
			if _, err := tx.ExecContext(ctx, `DELETE FROM project_members WHERE project_id = $1 AND user_id = $2 AND role = $3`,
				pr.ID, u.ID, body.Role); err != nil {
				return err
			}
			// 被整体交付的 BH 移出项目:交付随之作废,不能让项目外的人挂着管理权
			wasManager := false
			if body.Role == RoleHandler && pr.ManagerID == u.ID {
				wasManager = true
				if _, err := tx.ExecContext(ctx, `UPDATE projects SET manager_id = '' WHERE id = $1`, pr.ID); err != nil {
					return err
				}
			}
			last := false
			if body.Role == RolePM {
				lead, err := syncLeadTx(ctx, tx, pr.ID)
				if err != nil {
					return err
				}
				// 承接阶段:最后一名 PM 被移除后回到待指派,由 PMO 重新指派;新 PM 到岗时阶段重新启动
				if hasIntake && lead == "" && pr.CurrentStage == intake.Seq && stages[intake.Seq-1].Status == StageInProgress {
					if err := setStageStatusTx(ctx, tx, pr.ID, intake.Seq, StagePending); err != nil {
						return err
					}
					if _, err := tx.ExecContext(ctx, `UPDATE projects SET started_at = NULL WHERE id = $1`, pr.ID); err != nil {
						return err
					}
					last = true
				}
			}
			return addEventTx(ctx, tx, pr.ID, "member", u.ID, a, "member_removed", map[string]any{
				"user": displayName(u), "role": roleLabel, "last": last, "manager": wasManager,
			})
		}
		// 需求承接:PMO 要先完成初级分析,才能指派第一位 PM(管理员不受此限,可以兜底)
		if body.Role == RolePM && c.PMO && !c.Admin && pr.TriageDoneAt == nil && atIntakeGate {
			return badRequest("请先完成初级分析，再指派 PM")
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO project_members (project_id, user_id, role, added_by, created_at)
			VALUES ($1, $2, $3, $4, now()) ON CONFLICT DO NOTHING`, pr.ID, u.ID, body.Role, a.ID); err != nil {
			return err
		}
		isLead := false
		if body.Role == RolePM {
			// 主负责 PM:显式指定的优先;否则保持现任,现任不在了就取最早到岗的
			if body.Lead != nil && *body.Lead {
				if err := setLeadTx(ctx, tx, pr.ID, u.ID); err != nil {
					return err
				}
				isLead = true
			} else if lead, err := syncLeadTx(ctx, tx, pr.ID); err != nil {
				return err
			} else {
				isLead = lead == u.ID
			}
		}
		// 第一位项目经理到岗 = 正式立项(PMO 指派 PM 的那一刻):阶段 1 进入进行中,记下立项时间。
		// 事件里带上 started,时间线据此写成「正式立项」而不是普通的「加入项目」
		started := body.Role == RolePM && pr.CurrentStage == 1 && stages[0].Status == StagePending
		if started {
			if err := setStageStatusTx(ctx, tx, pr.ID, 1, StageInProgress); err != nil {
				return err
			}
			if err := setStageDueOnEnterTx(ctx, tx, pr, 1); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE projects SET started_at = COALESCE(started_at, now()) WHERE id = $1`, pr.ID); err != nil {
				return err
			}
		}
		if err := addEventTx(ctx, tx, pr.ID, "member", u.ID, a, "member_added", map[string]any{
			"user": displayName(u), "role": roleLabel, "lead": isLead, "started": started,
		}); err != nil {
			return err
		}
		text := "你被加入「" + pr.Name + "」，担任" + roleLabel
		if isLead {
			text += "（主负责）"
		}
		return notifyTx(ctx, tx, u.ID, "member_added", pr.ID, "", "",
			text, "member:"+pr.ID+":"+u.ID+":"+body.Role+":"+time.Now().Format("20060102150405"))
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeProject(w, r, a, pathID(r))
}

// handleProjectManager POST /api/projects/{id}/manager —— PM 把整个项目交给一位 BH 管理(收回传空 userId)。
// 交付后该 BH 在本项目里与 PM 同权(caps.Manager);指派 PM 仍归 PMO、分配 TH 仍归 CTO,PM 自己的权力不受影响。
// 重复交给同一个人是空操作,不记事件、不通知;收回与移出成员都会清掉交付。
func (s *postgresStore) handleProjectManager(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		UserID string `json:"userId"` // 交给谁;空串 = 收回
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	body.UserID = strings.TrimSpace(body.UserID)
	var target *User
	if body.UserID != "" {
		u, err := s.GetUserByID(body.UserID)
		if err != nil || u == nil {
			writeError(w, http.StatusBadRequest, "用户不存在")
			return
		}
		target = u
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		ctx := r.Context()
		c, err := loadCaps(ctx, tx, pr.ID, a)
		if err != nil {
			return err
		}
		// 权限在前:交给谁(transfer)与收回(takeBack)是同一批人(PM,CTO 与管理员兜底)
		if body.UserID != "" {
			if !c.transfer() {
				return noPermission()
			}
		} else if !c.takeBack() {
			return noPermission()
		}
		if pr.Status == ProjDone || pr.Status == ProjCancelled {
			return badRequest("项目已结束，不能再调整管理")
		}
		if body.UserID != "" {
			// 已经交给这个人了:空操作,直接成功
			if pr.ManagerID == target.ID {
				return nil
			}
			// 只能交给这个项目里现役的 BH(业务经办)
			var one int
			err := tx.QueryRowContext(ctx, `SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2 AND role = $3`,
				pr.ID, target.ID, RoleHandler).Scan(&one)
			if errors.Is(err, sql.ErrNoRows) {
				return badRequest("只能交给这个项目里的 BH（业务经办）")
			}
			if err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE projects SET manager_id = $2 WHERE id = $1`, pr.ID, target.ID); err != nil {
				return err
			}
			if err := addEventTx(ctx, tx, pr.ID, "project", target.ID, a, "project_transferred", map[string]any{
				"user": displayName(target), "userId": target.ID, "by": a.name(),
			}); err != nil {
				return err
			}
			if err := notifyTx(ctx, tx, target.ID, "project_transferred", pr.ID, "", "",
				"「"+pr.Name+"」交给你管理，由 "+a.name()+" 交给你的",
				// 去重键带上事件类型:同一秒内先交再收,两种通知不能互相顶掉
				"manager:transferred:"+pr.ID+":"+target.ID+":"+time.Now().Format("20060102150405")); err != nil {
				return err
			}
			audit(r, "project.transfer", "project", pr.ID, "userId", target.ID)
			return nil
		}
		// 收回:没有交付过就没什么可收回的
		if pr.ManagerID == "" {
			return badRequest("当前没有交给 BH 管理")
		}
		former := pr.ManagerID
		formerName, err := userNameOfTx(ctx, tx, former)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE projects SET manager_id = '' WHERE id = $1`, pr.ID); err != nil {
			return err
		}
		if err := addEventTx(ctx, tx, pr.ID, "project", former, a, "project_taken_back", map[string]any{
			"user": formerName, "userId": former,
		}); err != nil {
			return err
		}
		if err := notifyTx(ctx, tx, former, "project_taken_back", pr.ID, "", "",
			"「"+pr.Name+"」已由 "+a.name()+" 收回管理",
			"manager:taken_back:"+pr.ID+":"+former+":"+time.Now().Format("20060102150405")); err != nil {
			return err
		}
		audit(r, "project.take_back", "project", pr.ID, "userId", former)
		return nil
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeProject(w, r, a, pathID(r))
}

// handleStageEnter 回退到某个已通过的阶段重做(其后阶段重置),须填原因
func (s *postgresStore) handleStageEnter(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	seq, ok := seqParam(w, r)
	if !ok {
		return
	}
	var body struct {
		Reason string `json:"reason"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	body.Reason = trimRunes(body.Reason, 500)
	if body.Reason == "" {
		writeError(w, http.StatusBadRequest, "回退阶段必须填写原因")
		return
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		c, err := loadCaps(r.Context(), tx, pr.ID, a)
		if err != nil {
			return err
		}
		if !c.manage() {
			return noPermission()
		}
		if pr.ledger() {
			return badRequest("台账模式的项目没有阶段与关卡，不能回退阶段；节点各自的进度在节点台账里调整")
		}
		if pr.Status != ProjActive {
			return badRequest("项目不在进行中")
		}
		if seq >= pr.CurrentStage || seq > pr.stageCount() {
			return badRequest("只能回退到当前阶段之前的阶段")
		}
		cur, ok := currentStageOf(pr, stages)
		if !ok {
			return conflict("项目的阶段数据异常，请刷新后重试")
		}
		if cur.Status == StageInReview {
			return conflict("当前阶段正在评审，请先撤回评审再回退")
		}
		for k := seq; k <= pr.stageCount(); k++ {
			if err := setStageStatusTx(r.Context(), tx, pr.ID, k, StagePending); err != nil {
				return err
			}
		}
		if err := setStageStatusTx(r.Context(), tx, pr.ID, seq, StageInProgress); err != nil {
			return err
		}
		// 回退重做也要有截止日:之前没设过的按这次进入日补上
		if err := setStageDueOnEnterTx(r.Context(), tx, pr, seq); err != nil {
			return err
		}
		if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET current_stage = $2 WHERE id = $1`, pr.ID, seq); err != nil {
			return err
		}
		if err := addEventTx(r.Context(), tx, pr.ID, "stage", "", a, "stage_rewound", map[string]any{
			"from": pr.stageName(pr.CurrentStage), "to": pr.stageName(seq), "reason": body.Reason,
		}); err != nil {
			return err
		}
		members, err := memberUserIDsTx(r.Context(), tx, pr.ID)
		if err != nil {
			return err
		}
		return notifyManyTx(r.Context(), tx, members, "stage_rewound", pr.ID, "", "",
			"「"+pr.Name+"」退回到「"+pr.stageName(seq)+"」："+body.Reason, "stage_rewound:"+pr.ID+":"+time.Now().Format("20060102150405"))
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeProject(w, r, a, pathID(r))
}

// handleStageSkip 跳过当前阶段(CTO / 管理员),须填原因
func (s *postgresStore) handleStageSkip(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	seq, ok := seqParam(w, r)
	if !ok {
		return
	}
	var body struct {
		Reason string `json:"reason"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	body.Reason = trimRunes(body.Reason, 500)
	if body.Reason == "" {
		writeError(w, http.StatusBadRequest, "跳过阶段必须填写原因")
		return
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		c, err := loadCaps(r.Context(), tx, pr.ID, a)
		if err != nil {
			return err
		}
		if !c.skip() {
			return noPermission()
		}
		if pr.ledger() {
			return badRequest("台账模式的项目没有阶段与关卡，不能跳过阶段")
		}
		if pr.Status != ProjActive {
			return badRequest("项目不在进行中")
		}
		if seq != pr.CurrentStage {
			return badRequest("只能跳过当前阶段")
		}
		if _, err := tx.ExecContext(r.Context(), `UPDATE gate_reviews SET status = 'withdrawn', decided_at = now()
			WHERE project_id = $1 AND stage_seq = $2 AND status = 'pending'`, pr.ID, seq); err != nil {
			return err
		}
		if err := advanceAfterApprovalTx(r.Context(), tx, pr, stages, seq, true); err != nil {
			return err
		}
		// 跳过承接阶段时不再等 PMO 终审
		if _, err := tx.ExecContext(r.Context(), `UPDATE projects SET final_status = '', final_review_id = '' WHERE id = $1`, pr.ID); err != nil {
			return err
		}
		if err := addEventTx(r.Context(), tx, pr.ID, "stage", "", a, "stage_skipped", map[string]any{
			"stage": pr.stageName(seq), "reason": body.Reason,
		}); err != nil {
			return err
		}
		members, err := memberUserIDsTx(r.Context(), tx, pr.ID)
		if err != nil {
			return err
		}
		text := "「" + pr.Name + "」的「" + pr.stageName(seq) + "」被跳过：" + body.Reason
		if n := pr.nextStageName(seq); n != "" {
			text += "，进入「" + n + "」"
		}
		return notifyManyTx(r.Context(), tx, members, "stage_skipped", pr.ID, "", "", text,
			"stage_skipped:"+pr.ID+":"+itoa(seq)+":"+time.Now().Format("20060102150405"))
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.writeProject(w, r, a, pathID(r))
}

func (s *postgresStore) handleProjectEvents(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	// 无岗位的纯提交人只能看自己项目的时间线
	if a.isJobless() {
		pr, err := getProject(r.Context(), s.db, pathID(r), false)
		if err != nil {
			writeErr(w, r, err)
			return
		}
		if pr == nil || !joblessSees(a, pr) {
			writeError(w, http.StatusNotFound, "项目不存在")
			return
		}
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT id, project_id, scope, target_id, actor_id, actor_name, kind, detail, created_at
		FROM events WHERE project_id = $1 ORDER BY created_at DESC, id DESC LIMIT 300`, pathID(r))
	if err != nil {
		writeErr(w, r, err)
		return
	}
	defer rows.Close()
	out := []Event{}
	for rows.Next() {
		var e Event
		var detail []byte
		if err := rows.Scan(&e.ID, &e.ProjectID, &e.Scope, &e.TargetID, &e.ActorID, &e.ActorName, &e.Kind, &detail, &e.CreatedAt); err != nil {
			writeErr(w, r, err)
			return
		}
		e.Detail = rawOrNull(detail)
		out = append(out, e)
	}
	writeJSON(w, http.StatusOK, out)
}

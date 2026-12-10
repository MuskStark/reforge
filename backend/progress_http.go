package main

// 推进监控的接口:工作台的「该我做什么」与给某个单元的负责人补发提醒。
// 判定逻辑都在 progress.go,这里只管取数、权限与文案。

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"sort"
)

func registerProgressRoutes(mux *http.ServeMux, st *postgresStore) {
	mux.HandleFunc("GET /api/me/progress", st.handleMyProgress)
	mux.HandleFunc("POST /api/projects/{id}/progress/remind", st.handleProgressRemind)
}

// myProgressGroup 工作台「该我做什么」里一个项目的一组
type myProgressGroup struct {
	ProjectID   string         `json:"projectId"`
	ProjectName string         `json:"projectName"`
	LeadPmName  string         `json:"leadPmName"`
	StageNo     int            `json:"stageNo"`
	StageCount  int            `json:"stageCount"`
	StageName   string         `json:"stageName"`
	Units       []ProgressUnit `json:"units"`
}

// handleMyProgress GET /api/me/progress —— 只收「该我做的、还没完成」的单元,跨全部在途项目,
// 每个项目一组,组间按最严重的单元排。节点单元带 line 与 nodeKey,前端可以直达对应的输入框
func (s *postgresStore) handleMyProgress(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	where, args := `WHERE pr.status = 'active'`, []any{}
	if a.isJobless() {
		// 无岗位的纯提交人:只看自己提交的需求(本来也不会有单元,保持与其他接口同一道闸)
		where = `WHERE pr.status = 'active' AND pr.created_by = $1`
		args = append(args, a.ID)
	}
	projects, err := listProjects(r.Context(), s.db, where, args...)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	groups := []myProgressGroup{}
	for _, pr := range projects {
		p, err := progressOf(r.Context(), s.db, pr, *a)
		if err != nil {
			writeErr(w, r, err)
			return
		}
		// 只收「别人交给我、我还没写」的原因:交出去还没写(state 为 wait / late)且轮到我写(action=write)的节点单元。
		// PM 自己该写的单元、等 PM 确认的单元也是 Mine,但那不是「别人请你帮忙」,不进这张清单
		mine := []ProgressUnit{}
		for _, u := range p.Units {
			if u.Mine && !u.Done && u.Kind == "node" && u.Action == "write" && (u.State == ProgWait || u.State == ProgLate) {
				mine = append(mine, u)
			}
		}
		if len(mine) == 0 {
			continue
		}
		groups = append(groups, myProgressGroup{
			ProjectID:   pr.ID,
			ProjectName: pr.Name,
			LeadPmName:  leadPmNameOf(r.Context(), s.db, pr),
			StageNo:     pr.CurrentStage,
			StageCount:  pr.stageCount(),
			StageName:   pr.stageName(pr.CurrentStage),
			Units:       mine,
		})
	}
	// 组间按最严重的单元排(同为要紧的按项目名),前端直接按顺序渲染
	sort.SliceStable(groups, func(i, j int) bool {
		mi, mj := worstUnitRank(groups[i].Units), worstUnitRank(groups[j].Units)
		if mi != mj {
			return mi < mj
		}
		return groups[i].ProjectName < groups[j].ProjectName
	})
	writeJSON(w, http.StatusOK, groups)
}

// worstUnitRank 一组单元里最严重的一个的排序值
func worstUnitRank(units []ProgressUnit) int {
	r := 99
	for _, u := range units {
		if v := unitRank(u.State); v < r {
			r = v
		}
	}
	return r
}

// leadPmNameOf 主负责 PM 的显示名(没有则空串)
func leadPmNameOf(ctx context.Context, q runner, pr *Project) string {
	id, err := leadPMIDTx(ctx, q, pr.ID)
	if err != nil || id == "" {
		return ""
	}
	name, err := userNameOfTx(ctx, q, id)
	if err != nil {
		return ""
	}
	return name
}

// leadPMIDTx 主负责 PM 的用户 ID:显式指定的还在 PM 名单里就用它,否则取最早到岗的 PM
func leadPMIDTx(ctx context.Context, q runner, projectID string) (string, error) {
	var lead string
	if err := q.QueryRowContext(ctx, `SELECT lead_pm_id FROM projects WHERE id = $1`, projectID).Scan(&lead); err != nil {
		return "", err
	}
	if lead != "" {
		var one int
		err := q.QueryRowContext(ctx, `SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2 AND role = $3`,
			projectID, lead, RolePM).Scan(&one)
		if err == nil {
			return lead, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
	}
	var first string
	err := q.QueryRowContext(ctx, `SELECT user_id FROM project_members WHERE project_id = $1 AND role = $2
		ORDER BY created_at, user_id LIMIT 1`, projectID, RolePM).Scan(&first)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return first, err
}

// userNameOfTx 一个用户的显示名(找不到返回空串)
func userNameOfTx(ctx context.Context, q runner, userID string) (string, error) {
	var name string
	err := q.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1`, userID).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return name, err
}

// handleProgressRemind POST /api/projects/{id}/progress/remind —— 给某个单元的负责人补发一条提醒。
// 权限沿用 requireProject 的 manage 口径(PM / CTO / 管理员);同一单元每人每天只发一条(dedupe_key 带日期),
// 但每次点击都返回 200。owner 为空(等 CTO / PMO)的单元不能单独提醒,返回 400 说清原因。
func (s *postgresStore) handleProgressRemind(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		Key string `json:"key"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if body.Key == "" {
		writeError(w, http.StatusBadRequest, "缺少要提醒的单元")
		return
	}
	err := s.withProjectLock(r.Context(), pathID(r), func(tx *sql.Tx, pr *Project, _ []ProjectStage) error {
		c, err := loadCaps(r.Context(), tx, pr.ID, a)
		if err != nil {
			return err
		}
		if !c.manage() {
			return noPermission()
		}
		p, err := progressOf(r.Context(), tx, pr, *a)
		if err != nil {
			return err
		}
		var unit *ProgressUnit
		for i := range p.Units {
			if p.Units[i].Key == body.Key {
				unit = &p.Units[i]
				break
			}
		}
		if unit == nil {
			return notFound("没有这一项推进单元，可能已经变化，请刷新后重试")
		}
		if unit.Done {
			return badRequest("这一项已经完成，不用提醒")
		}
		if unit.OwnerID == "" {
			return badRequest("这一项在等的是 " + waitOwnerLabel(unit) + "，不能单独提醒")
		}
		// 文案照设计稿的口吻:谁 + 什么事 + 几天。标题自带「」(如「纸质归档」的原因),不再包一层引号
		title := a.name() + "提醒你：" + unit.Title + "还没完成"
		if len(unit.DueDate) == 10 {
			title += "，本来 " + unit.DueDate[5:] + " 要完成"
		} else if unit.Days > 0 {
			title += "，已经 " + itoa(unit.Days) + " 天了"
		}
		if err := notifyTx(r.Context(), tx, unit.OwnerID, "progress_reminded", pr.ID, "", "",
			title, "progress_reminded:"+pr.ID+":"+unit.Key+":"+unit.OwnerID+":"+todayKey()); err != nil {
			return err
		}
		return addEventTx(r.Context(), tx, pr.ID, "progress", "", a, "progress_reminded", map[string]any{
			"key": unit.Key, "title": unit.Title, "state": unit.State, "owner": unit.OwnerName, "userId": unit.OwnerID,
		})
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// waitOwnerLabel 没有具体负责人的单元在等谁(CTO / PMO)
func waitOwnerLabel(u *ProgressUnit) string {
	if u.OwnerName != "" {
		return u.OwnerName
	}
	return "别人"
}

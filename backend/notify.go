package main

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"net/http"
	"runtime/debug"
	"time"
)

// timeNowKey 需要每次触发都通知一次的场景用的幂等键后缀(精确到毫秒)
func timeNowKey() string { return time.Now().Format("20060102150405.000") }

type notificationView struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	ProjectID string     `json:"projectId"`
	ItemID    string     `json:"itemId"`
	ReviewID  string     `json:"reviewId"`
	Title     string     `json:"title"`
	ReadAt    *time.Time `json:"readAt"`
	CreatedAt time.Time  `json:"createdAt"`
}

// handleNotifications GET /api/notifications?unread=1 —— 我的通知;响应 {list, unread}
func (s *postgresStore) handleNotifications(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	if a.ID == "" {
		writeJSON(w, http.StatusOK, map[string]any{"list": []*notificationView{}, "unread": 0})
		return
	}
	where := ` WHERE n.user_id = $1`
	if r.URL.Query().Get("unread") == "1" {
		where += ` AND n.read_at IS NULL`
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT n.id, n.kind, COALESCE(n.project_id,''), COALESCE(n.item_id,''),
		COALESCE(n.review_id,''), n.title, n.read_at, n.created_at FROM notifications n`+where+
		` ORDER BY n.created_at DESC LIMIT 100`, a.ID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	defer rows.Close()
	list := []*notificationView{}
	for rows.Next() {
		var n notificationView
		if err := rows.Scan(&n.ID, &n.Kind, &n.ProjectID, &n.ItemID, &n.ReviewID, &n.Title, &n.ReadAt, &n.CreatedAt); err != nil {
			writeErr(w, r, err)
			return
		}
		list = append(list, &n)
	}
	if err := rows.Err(); err != nil {
		writeErr(w, r, err)
		return
	}
	var unread int
	_ = s.db.QueryRowContext(r.Context(), `SELECT count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL`, a.ID).Scan(&unread)
	writeJSON(w, http.StatusOK, map[string]any{"list": list, "unread": unread})
}

// handleReadNotifications POST /api/notifications/read —— {id} 标记单条已读;{all:true} 全部已读
func (s *postgresStore) handleReadNotifications(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		ID  string `json:"id"`
		All bool   `json:"all"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if a.ID != "" {
		var err error
		if body.All {
			_, err = s.db.ExecContext(r.Context(), `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, a.ID)
		} else if body.ID != "" {
			_, err = s.db.ExecContext(r.Context(), `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND id = $2`, a.ID, body.ID)
		}
		if err != nil {
			writeErr(w, r, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ---- 定时调度:逾期、评审积压、简报到期 ----

// startScheduler 每分钟扫描一次。单实例部署;多实例时同一通知有幂等键兜底,不会重复入库。
// 正常跑完只在 debug 级别留一行;出错和 panic 一定记,panic 带堆栈。
func startScheduler(st *postgresStore) {
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			func() {
				defer func() {
					if v := recover(); v != nil {
						slog.Error("定时任务 panic", "err", fmt.Sprint(v), "stack", string(debug.Stack()))
					}
				}()
				start := time.Now()
				if err := runScheduledJobs(context.Background(), st); err != nil {
					slog.Error("定时任务执行失败", "err", err, "dur", time.Since(start))
					return
				}
				slog.Debug("定时任务完成", "dur", time.Since(start))
			}()
		}
	}()
}

// runScheduledJobs 依次执行各项扫描;每项只发当日一次通知(dedupe_key 带日期)。
// 哪一项失败就在错误里带上它的名字。台账模式的分级提醒在 scanLedgerNodes。
func runScheduledJobs(ctx context.Context, st *postgresStore) error {
	for _, job := range []struct {
		name string
		run  func(context.Context, *postgresStore) error
	}{
		{"逾期工作项", scanOverdueItems},
		{"逾期阶段", scanOverdueStages},
		{"评审积压", scanReviewAging},
		{"终审积压", scanFinalAging},
		{"简报到期", scanUpdateDue},
		{"节点原因", scanNodeReasonAging},
		{"没动静", scanStalledProjects},
		{"协助请求", scanSupportAging},
		{"节点台账分级", scanLedgerNodes},
		{"动议进度", scanMotionStale},
	} {
		if err := job.run(ctx, st); err != nil {
			return fmt.Errorf("%s: %w", job.name, err)
		}
	}
	return nil
}

func todayKey() string { return time.Now().Format("20060102") }

// scanOverdueItems 逾期且未完成的工作项:通知负责人;同时知会该项目的项目经理
func scanOverdueItems(ctx context.Context, st *postgresStore) error {
	rows, err := st.db.QueryContext(ctx, `SELECT w.id, w.project_id, pr.name, w.title, COALESCE(w.assignee_id,''), w.due_date::text
		FROM work_items w JOIN projects pr ON pr.id = w.project_id
		WHERE pr.status = 'active' AND w.status IN ('todo','in_progress','blocked','in_review')
		  AND w.due_date IS NOT NULL AND w.due_date < CURRENT_DATE
		ORDER BY w.due_date`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type row struct{ id, pid, pname, title, assignee, due string }
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.id, &x.pid, &x.pname, &x.title, &x.assignee, &x.due); err != nil {
			return err
		}
		all = append(all, x)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, x := range all {
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			if x.assignee != "" {
				if err := notifyTx(ctx, tx, x.assignee, "overdue", x.pid, x.id, "",
					"「"+x.title+"」已逾期（截止 "+x.due+"）", "item_overdue:"+x.id+":"+todayKey()); err != nil {
					return err
				}
			}
			pms, err := memberUserIDsByRoleTx(ctx, tx, x.pid, RolePM)
			if err != nil {
				return err
			}
			return notifyManyTx(ctx, tx, pms, "overdue", x.pid, x.id, "",
				"「"+x.pname+"」的工作项「"+x.title+"」已逾期", "item_overdue_pm")
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func memberUserIDsByRoleTx(ctx context.Context, q runner, projectID, role string) ([]string, error) {
	rows, err := q.QueryContext(ctx, `SELECT user_id FROM project_members WHERE project_id = $1 AND role = $2`, projectID, role)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// scanOverdueStages 当前阶段已过截止日:通知项目经理,知会 CTO。
// 台账模式的项目没有阶段轨(唯一的阶段推进中即已通过),不产生阶段逾期提醒——逾期按节点结束日分级提醒。
func scanOverdueStages(ctx context.Context, st *postgresStore) error {
	rows, err := st.db.QueryContext(ctx, `SELECT pr.id, pr.name, pr.current_stage, ps.due_date::text, pr.template
		FROM projects pr JOIN project_stages ps ON ps.project_id = pr.id AND ps.seq = pr.current_stage
		WHERE pr.status = 'active' AND ps.status IN ('in_progress','in_review')
		  AND ps.due_date IS NOT NULL AND ps.due_date < CURRENT_DATE`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type row struct {
		pid, pname string
		seq        int
		due        string
		tpl        []byte
	}
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.pid, &x.pname, &x.seq, &x.due, &x.tpl); err != nil {
			return err
		}
		if ledgerMode(parseTemplate(x.tpl)) {
			continue
		}
		all = append(all, x)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, x := range all {
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			pms, err := memberUserIDsByRoleTx(ctx, tx, x.pid, RolePM)
			if err != nil {
				return err
			}
			text := "「" + x.pname + "」的阶段「" + stageNameIn(parseTemplate(x.tpl), x.seq) + "」已逾期（截止 " + x.due + "）"
			if err := notifyManyTx(ctx, tx, pms, "overdue", x.pid, "", "", text, "stage_overdue:"+todayKey()); err != nil {
				return err
			}
			ctos, err := usersWithJobTx(ctx, tx, RoleCTO)
			if err != nil {
				return err
			}
			return notifyManyTx(ctx, tx, userIDs(ctos), "overdue", x.pid, "", "", text, "stage_overdue_cto:"+todayKey())
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// scanReviewAging 待决超过 3 天的评审:提醒还没投票的评审人,知会管理员。
// 台账模式的 CTO 评估不是关卡,不产生评审积压提醒(分级提醒只看节点结束日)。
func scanReviewAging(ctx context.Context, st *postgresStore) error {
	rows, err := st.db.QueryContext(ctx, `SELECT r.id, pr.id, pr.name, r.stage_seq, pr.template
		FROM gate_reviews r JOIN projects pr ON pr.id = r.project_id
		WHERE r.status = 'pending' AND pr.status = 'active' AND r.submitted_at < now() - interval '3 days'`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type row struct {
		rid, pid, pname string
		seq             int
		tpl             []byte
	}
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.rid, &x.pid, &x.pname, &x.seq, &x.tpl); err != nil {
			return err
		}
		if ledgerMode(parseTemplate(x.tpl)) {
			continue
		}
		all = append(all, x)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, x := range all {
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			ids, err := reviewerUserIDsTx(ctx, tx, x.rid)
			if err != nil {
				return err
			}
			t, _ := templateAt(parseTemplate(x.tpl), x.seq)
			text := "「" + x.pname + "」的 " + t.Gate + " 已等待超过 3 天"
			if err := notifyManyTx(ctx, tx, ids, "review_aging", x.pid, "", x.rid, text, "review_aging:"+x.rid+":"+todayKey()); err != nil {
				return err
			}
			admins, err := usersWithRoleTx(ctx, tx, "admin")
			if err != nil {
				return err
			}
			return notifyManyTx(ctx, tx, userIDs(admins), "review_aging", x.pid, "", x.rid, text, "review_aging_admin:"+x.rid+":"+todayKey())
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// scanFinalAging 技术可行性评估通过后,等 PMO 终审超过 3 天:每天提醒一次 PMO,知会管理员
func scanFinalAging(ctx context.Context, st *postgresStore) error {
	rows, err := st.db.QueryContext(ctx, `SELECT pr.id, pr.name, pr.final_review_id FROM projects pr
		JOIN gate_reviews r ON r.id = pr.final_review_id
		WHERE pr.status = 'active' AND pr.final_status = $1 AND r.decided_at < now() - interval '3 days'`, FinalPending)
	if err != nil {
		return err
	}
	defer rows.Close()
	type row struct{ pid, pname, rid string }
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.pid, &x.pname, &x.rid); err != nil {
			return err
		}
		all = append(all, x)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, x := range all {
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			pmos, err := usersWithJobTx(ctx, tx, RoleViewer)
			if err != nil {
				return err
			}
			admins, err := usersWithRoleTx(ctx, tx, "admin")
			if err != nil {
				return err
			}
			return notifyManyTx(ctx, tx, uniq(append(userIDs(pmos), userIDs(admins)...)), "intake_final_aging", x.pid, "", x.rid,
				"「"+x.pname+"」的技术可行性评估已通过超过 3 天，等待项目管理办公室终审", "intake_final_aging:"+x.rid+":"+todayKey())
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// scanUpdateDue 在途项目超过 7 天没有简报:每周提醒一次项目经理。
// 从没写过简报的项目,从进入当前阶段算起(刚过立项、刚进阶段 2 的项目不会被当成已经逾期 7 天)。
func scanUpdateDue(ctx context.Context, st *postgresStore) error {
	year, week := time.Now().ISOWeek()
	key := func(pid string) string { return "update_due:" + pid + ":" + itoa(year) + itoa(week) }
	rows, err := st.db.QueryContext(ctx, `SELECT pr.id, pr.name,
		COALESCE((SELECT max(c.created_at) FROM comments c WHERE c.project_id = pr.id AND c.kind = 'update'), ps.entered_at)
		FROM projects pr JOIN project_stages ps ON ps.project_id = pr.id AND ps.seq = pr.current_stage
		WHERE pr.status = 'active' AND pr.current_stage > 1`) // 分析立项阶段较短,不要求简报
	if err != nil {
		return err
	}
	defer rows.Close()
	type row struct {
		pid, pname string
		last       sql.NullTime
	}
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.pid, &x.pname, &x.last); err != nil {
			return err
		}
		all = append(all, x)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, x := range all {
		// 没有简报也没有进入时间:无从判断是否逾期,不提醒
		if !x.last.Valid || time.Since(x.last.Time) < 7*24*time.Hour {
			continue
		}
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			pms, err := memberUserIDsByRoleTx(ctx, tx, x.pid, RolePM)
			if err != nil {
				return err
			}
			return notifyManyTx(ctx, tx, pms, "update_due", x.pid, "", "",
				"「"+x.pname+"」已超过 7 天没有简报，请更新进展", key(x.pid))
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// ---- 推进监控的每日提醒(文案全部大白话,判定与 progress.go 同一口径) ----

// scanNodeReasonAging 节点原因:交出去之后还没写——满 2 天每天提醒被交由的经办,
// 满 5 天每天同时提醒主负责 PM。交由人与节点的名字都按显示名说,不出现「节点」这类术语以外的字。
func scanNodeReasonAging(ctx context.Context, st *postgresStore) error {
	rows, err := st.db.QueryContext(ctx, `SELECT p.project_id, p.node_key, p.assignee_id, p.assigned_at, pr.name
		FROM intake_node_plans p JOIN projects pr ON pr.id = p.project_id
		WHERE pr.status = 'active' AND COALESCE(p.assignee_id, '') <> '' AND COALESCE(p.reason, '') = ''
		  AND p.assigned_at IS NOT NULL`)
	if err != nil {
		return err
	}
	type row struct {
		pid, key, assignee, pname string
		assignedAt                time.Time
	}
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.pid, &x.key, &x.assignee, &x.assignedAt, &x.pname); err != nil {
			rows.Close()
			return err
		}
		all = append(all, x)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	byProject := map[string][]row{}
	for _, x := range all {
		byProject[x.pid] = append(byProject[x.pid], x)
	}
	now := time.Now()
	for pid, list := range byProject {
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			pr, err := getProject(ctx, tx, pid, false)
			if err != nil || pr == nil {
				return err
			}
			// 节点名要按立项时的诊断翻一遍(库里的 node_key 是标识,人看不懂)
			asIs, _, err := asIsStepsTx(ctx, tx, pid)
			if err != nil {
				return err
			}
			keys := make([]string, 0, len(list))
			for _, x := range list {
				keys = append(keys, x.key)
			}
			names := nodeNames(Diagnose(asIs), keys)
			leadID, err := leadPMIDTx(ctx, tx, pid)
			if err != nil {
				return err
			}
			leadName := ""
			if leadID != "" {
				if leadName, err = userNameOfTx(ctx, tx, leadID); err != nil {
					return err
				}
			}
			for _, x := range list {
				name := names[x.key]
				if name == "" {
					continue // 节点已被消除:不再催
				}
				days := daysSinceFull(now, &x.assignedAt)
				assigneeName, err := userNameOfTx(ctx, tx, x.assignee)
				if err != nil {
					return err
				}
				if days >= 2 {
					who := leadName
					if who == "" {
						who = "项目经理"
					}
					if err := notifyTx(ctx, tx, x.assignee, "node_reason_aging", pid, "", "",
						who+"交给你写的「"+name+"」的原因，已经 "+itoa(days)+" 天了",
						"node_reason_aging:"+pid+":"+x.key+":"+x.assignee+":"+todayKey()); err != nil {
						return err
					}
				}
				if days >= 5 && leadID != "" {
					if err := notifyTx(ctx, tx, leadID, "node_reason_aging", pid, "", "",
						assigneeName+"还没写「"+name+"」的原因，已经 "+itoa(days)+" 天了",
						"node_reason_aging_pm:"+pid+":"+x.key+":"+leadID+":"+todayKey()); err != nil {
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

// scanStalledProjects 没动静的项目:state=stall 的每天提醒主负责 PM;
// 停的次数超过这一步的预期天数时,同时通知全部 CTO 与 PMO 请他们过问。
func scanStalledProjects(ctx context.Context, st *postgresStore) error {
	prs, err := listProjects(ctx, st.db, `WHERE pr.status = 'active'`)
	if err != nil {
		return err
	}
	for _, pr := range prs {
		p, err := progressOf(ctx, st.db, pr, actor{})
		if err != nil {
			return err
		}
		if p.State != ProgStall {
			continue
		}
		err = st.withTx(ctx, func(tx *sql.Tx) error {
			pms, err := memberUserIDsByRoleTx(ctx, tx, pr.ID, RolePM)
			if err != nil {
				return err
			}
			text := "「" + pr.Name + "」" + itoa(p.StalledDays) + " 天没动了，还差 " + itoa(p.Todo+p.Waiting) + " 件事"
			if err := notifyManyTx(ctx, tx, pms, "progress_stalled", pr.ID, "", "", text,
				"progress_stalled:"+pr.ID+":"+todayKey()); err != nil {
				return err
			}
			if p.StalledDays < p.ExpectedDays {
				return nil
			}
			ctos, err := usersWithJobTx(ctx, tx, RoleCTO)
			if err != nil {
				return err
			}
			pmos, err := usersWithJobTx(ctx, tx, RoleViewer)
			if err != nil {
				return err
			}
			return notifyManyTx(ctx, tx, uniq(append(userIDs(ctos), userIDs(pmos)...)), "progress_stalled_lead", pr.ID, "", "",
				"「"+pr.Name+"」已经 "+itoa(p.StalledDays)+" 天没动了，超过这一步的 "+itoa(p.ExpectedDays)+" 天",
				"progress_stalled_lead:"+pr.ID+":"+todayKey())
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// scanSupportAging 协助请求:申请了还没 CTO 加入、满 2 天,每天提醒全部 CTO(没有 CTO 时由管理员兜底)。
func scanSupportAging(ctx context.Context, st *postgresStore) error {
	rows, err := st.db.QueryContext(ctx, `SELECT pr.id, pr.name, (pr.cto_support->>'requestedAt')::timestamptz
		FROM projects pr
		WHERE pr.status = 'active' AND pr.cto_support->>'status' = 'requested' AND pr.cto_support->>'requestedAt' IS NOT NULL`)
	if err != nil {
		return err
	}
	type row struct {
		pid, pname string
		requested  time.Time
	}
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.pid, &x.pname, &x.requested); err != nil {
			rows.Close()
			return err
		}
		all = append(all, x)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	now := time.Now()
	for _, x := range all {
		if days := daysSinceFull(now, &x.requested); days < 2 {
			continue
		}
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			to, err := usersWithJobTx(ctx, tx, RoleCTO)
			if err != nil {
				return err
			}
			if len(to) == 0 {
				if to, err = usersWithRoleTx(ctx, tx, "admin"); err != nil {
					return err
				}
			}
			return notifyManyTx(ctx, tx, userIDs(to), "cto_support_aging", x.pid, "", "",
				"「"+x.pname+"」的首席技术官协助请求已经 "+itoa(daysSinceFull(now, &x.requested))+" 天没人响应",
				"cto_support_aging:"+x.pid+":"+todayKey())
		})
		if err != nil {
			return err
		}
	}
	return nil
}

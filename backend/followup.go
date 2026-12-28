package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"
)

// currentUser 取当前登录用户（未登录写 401 返回 nil）。
// 首次登录还没改密码的会话只放行个人信息相关接口，其余一律拒绝（见 mustChangeFirst）。
func currentUser(w http.ResponseWriter, r *http.Request) *sessionData {
	token := bearerToken(r)
	sd := sessions.get(token)
	if sd == nil {
		writeError(w, http.StatusUnauthorized, "未登录或会话已过期")
		return nil
	}
	if mustChangeFirst(w, sd) {
		return nil
	}
	return sd
}

// mustChangeFirst 会话对应的账号是否"必须先改密码"。为真时写 403 并返回 true：
// 改完密码之前，除身份、改资料、改密码、注销外的一切接口都不可用。
func mustChangeFirst(w http.ResponseWriter, sd *sessionData) bool {
	if sd == nil || !sd.MustChangePwd {
		return false
	}
	writeJSON(w, http.StatusForbidden, map[string]string{
		"error": "首次登录，请先修改密码", "code": passwordChangeRequired,
	})
	return true
}

// loadProcess 取流程,不存在时写 404
func loadProcess(w http.ResponseWriter, st *postgresStore, id string) (*Process, bool) {
	p, err := st.Get(id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取失败: "+err.Error())
		return nil, false
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "流程不存在")
		return nil, false
	}
	return p, true
}

// intakeFreshState 拉改单窗口要用的项目状态:提交人、是否在进行中、
// 承接是否还没开始(PMO 初析未完成且从未指派过 PM,即还在"等待初级分析")
func intakeFreshState(ctx context.Context, q runner, projectID string) (createdBy string, active, notStarted bool, err error) {
	var (
		status   string
		triageAt sql.NullTime
		hasPM    bool
	)
	err = q.QueryRowContext(ctx, `SELECT COALESCE(created_by, ''), status, triage_done_at,
		EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = projects.id AND m.role = 'pm')
		FROM projects WHERE id = $1`, projectID).Scan(&createdBy, &status, &triageAt, &hasPM)
	if err != nil {
		return
	}
	active = status == ProjActive
	notStarted = !triageAt.Valid && !hasPM
	return
}

// submitterMayEdit 提交人的改单窗口:项目是他提交的、仍在进行中,而且承接还没开始。
// 初析完成或指派 PM 之后即锁定,之后的调整走项目里的流程定义修改
func submitterMayEdit(ctx context.Context, q runner, projectID string, a *actor) bool {
	by, active, notStarted, err := intakeFreshState(ctx, q, projectID)
	return err == nil && active && notStarted && by != "" && by == a.ID
}

// registerDefinitionRoutes 编辑流程定义。
// 流程定义是项目的"To-Be 工作副本":节点上的经办人(PM / BH / TH)、CTO 与管理员都能改(见 caps.editFlow);
// 提交人另有一个改单窗口——自己提交的需求还没被处理(初析未完成、未指派 PM)时可自行修改;
// 版本快照由关卡引擎在 G3 / G6 通过时自动留存。
// 新流程项目(2026-12-28 用户定的规则)的流程图另有一道门:改图权限只给 PM 一方与管理员兜底,
// PMO 岗位不能改图;PM 一方在 核实 / 初步分析 / 科技经办评估中 / 流程优化 四个环节能改(见 chart_confirm.go)。
func registerDefinitionRoutes(mux *http.ServeMux, st *postgresStore) {
	mux.HandleFunc("PUT /api/admin/processes/{id}", func(w http.ResponseWriter, r *http.Request) {
		a, ok := currentActor(w, r, st)
		if !ok {
			return
		}
		p, ok := loadProcess(w, st, r.PathValue("id"))
		if !ok {
			return
		}
		// 还没有挂到项目上的流程,只有管理员与 CTO 能改
		allowed := a.isAdmin() || a.isCTO()
		var pc caps
		submitterWindow := false
		projectID, _ := projectIDForProcess(r.Context(), st.db, p.ID)
		if projectID != "" {
			if c, err := loadCaps(r.Context(), st.db, projectID, a); err == nil {
				pc = c
				allowed = c.editFlow()
			}
			if !allowed && submitterMayEdit(r.Context(), st.db, projectID, a) {
				allowed = true
				submitterWindow = true
			}
		}
		if !allowed {
			writeError(w, http.StatusForbidden, "只有项目成员、CTO、PMO 或管理员可以修改流程；提交人可在需求开始处理前自行修改")
			return
		}
		var body Process
		if err := decodeJSON(w, r, &body); err != nil {
			writeError(w, http.StatusBadRequest, "请求数据格式不正确: "+err.Error())
			return
		}
		body.ID = p.ID
		body.CreatedAt = p.CreatedAt
		body.UpdatedAt = time.Now()
		sanitize(&body)
		if msg := validateProcess(&body); msg != "" {
			writeError(w, http.StatusBadRequest, msg)
			return
		}
		// 流程图的步骤修改另有一道门(见 chart_confirm.go):只改名称 / 申报人不动步骤的,不算改流程图,照旧可以。
		//   - 新流程项目(2026-12-28):改图权限只给 PM 一方(核实 / 初步分析 / 科技经办评估中 / 流程优化)
		//     与管理员兜底;PMO 岗位 403「流程图由项目经理修改」;推进中 / 待确认沿用 409 锁定提示。
		//   - 老流程项目与非台账项目:行为不变——确认之后对所有人锁定(409),之前谁都能改。
		stepsChanged := !stepsEqual(body.Steps, p.Steps)
		if projectID != "" && stepsChanged {
			pr, err := getProject(r.Context(), st.db, projectID, false)
			if err != nil {
				writeErr(w, r, err)
				return
			}
			if pr != nil {
				exists, val, err := branchStateTx(r.Context(), st.db, pr)
				if err != nil {
					writeErr(w, r, err)
					return
				}
				if exists {
					// 新流程项目。提交人的改单窗口(承接还没开始)不受这道门影响
					if !submitterWindow {
						stages, err := stagesTx(r.Context(), st.db, projectID)
						if err != nil {
							writeErr(w, r, err)
							return
						}
						cur := ProjectStage{}
						if len(stages) > 0 {
							cur = stages[0]
						}
						if err := chartEditBlockTx(r.Context(), st.db, pr, cur, val, pc); err != nil {
							writeErr(w, r, err)
							return
						}
					}
				} else if locked, err := chartLockedTx(r.Context(), st.db, pr); err != nil {
					writeErr(w, r, err)
					return
				} else if locked {
					writeError(w, http.StatusConflict, "流程图已确认并锁定：分析是基于这张图做的，不能再改步骤（可以改名、改申报人）")
					return
				}
			}
		}
		if err := st.Update(&body); err != nil {
			writeError(w, http.StatusInternalServerError, "保存失败: "+err.Error())
			return
		}
		kind := "edited_form"
		if r.URL.Query().Get("via") == "chart" {
			kind = "edited_chart"
		}
		if projectID != "" {
			_ = addEventTx(r.Context(), st.db, projectID, "process", p.ID, a, kind, map[string]any{
				"steps": len(body.Steps), "name": body.Name,
			})
			// 流程改名后项目跟着改:项目名字是提交时从流程复制的,工作台、看板、大屏读的都是项目这份,
			// 没有单独的改名入口,所以这里必须同步,否则后台改了名、项目里还是旧的
			if _, err := st.db.ExecContext(r.Context(), `UPDATE projects SET name = $2, updated_at = now() WHERE process_id = $1`, p.ID, body.Name); err != nil {
				writeError(w, http.StatusInternalServerError, "保存失败: "+err.Error())
				return
			}
			// 承接还没开始时,把 As-Is 基线刷成最新定义:PMO 初析与自动诊断以改后的流程为准
			if _, _, notStarted, err := intakeFreshState(r.Context(), st.db, projectID); err == nil && notStarted {
				_ = snapshotVersionTx(r.Context(), st.db, projectID, &body, "as_is", "承接开始前修改后的流程定义（As-Is 基线随之刷新）", a.ID)
			}
			// 新流程项目的改图联动(2026-12-28):As-Is 基线刷新 / 动议作废 / 撤回评估 / 自定义标记清理
			if stepsChanged {
				if err := st.afterChartEditTx(r.Context(), projectID, &body, a); err != nil {
					writeError(w, http.StatusInternalServerError, "保存失败: "+err.Error())
					return
				}
			}
		}
		updated, _ := st.Get(p.ID)
		writeJSON(w, http.StatusOK, updated)
	})
}

// afterChartEditTx 流程定义的步骤保存成功之后,对「该流程对应的项目」执行的联动(2026-12-28 用户定的规则)。
// 老流程项目(没有 branch_decided 事件)与非台账项目不经过这里,行为不变:
//
//  1. 分析环节(阶段进行中 / 评审中)把 As-Is 基线刷成改后的图:节点清单、缺项按新图算,
//     新增的问题节点要补写原因与方案(intakeMissing 按刷新后的基线诊断,自然算成缺项),
//     图上已不存在的节点自动移出清单;
//  2. motion 线且还有未作废的动议、项目不在待 PMO 确认:动议作废(记录保留、可追溯,见 voidMotionTx),
//     流程回到「未提交动议」,重新登记之前不能上报进度;
//  3. custom 线评估中(第一阶段评审中且有待决评审单):改图即撤回评估——评审单记为撤回、
//     阶段回到进行中,改完补齐后重新提交;
//  4. 图上已不存在的分行自定义标记移出(branch_custom_nodes);
//  5. chartChecked 的失效不需要在这里做:chartCheckedTx 按流程图指纹比对,图一动即失效
//     (已定线的项目不再要求重新核对,见 chart_confirm.go)。
func (s *postgresStore) afterChartEditTx(ctx context.Context, projectID string, p *Process, a *actor) error {
	return s.withProjectLock(ctx, projectID, func(tx *sql.Tx, pr *Project, stages []ProjectStage) error {
		exists, val, err := branchStateTx(ctx, tx, pr)
		if err != nil || !exists {
			return err // 老流程项目与非台账项目:行为不变
		}
		// 1. As-Is 基线刷新(分析环节):诊断与缺项以改后的图为准
		inAnalysis := len(stages) > 0 &&
			(stages[0].Status == StageInReview || (stages[0].Status == StageInProgress && pr.CompletionStatus == ""))
		if inAnalysis {
			base, _, err := asIsStepsTx(ctx, tx, pr.ID)
			if err != nil {
				return err
			}
			if !stepsEqual(base, p.Steps) {
				if err := snapshotVersionTx(ctx, tx, pr.ID, p, "as_is", "PM 修改流程图后的流程定义（As-Is 基线随之刷新，节点清单与缺项按改后的图算）", a.ID); err != nil {
					return err
				}
			}
		}
		// 2. 流程优化线:改图即作废动议(待 PMO 确认之后不动;那时动议线本来也不能改图)
		if val == BranchMotion && pr.CompletionStatus == "" {
			if err := voidMotionTx(ctx, tx, pr, a); err != nil {
				return err
			}
		}
		// 3. 转 CTO 线评估中:改图即撤回评估(复用撤回评审:评审单记为撤回、阶段回进行中、通知评审人)
		if val == BranchCustom && len(stages) > 0 && stages[0].Status == StageInReview && pr.FinalStatus == "" {
			var rid string
			err := tx.QueryRowContext(ctx, `SELECT id FROM gate_reviews WHERE project_id = $1 AND stage_seq = $2 AND status = 'pending'
				ORDER BY round DESC LIMIT 1`, pr.ID, stages[0].Seq).Scan(&rid)
			if err == nil {
				c, err := loadCaps(ctx, tx, pr.ID, a)
				if err != nil {
					return err
				}
				if err := withdrawReviewTx(ctx, tx, pr, stages, rid, a, c); err != nil {
					return err
				}
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		// 4. 图上已不存在的分行自定义标记移出(仍在图上的标记连同原因原样保留)
		names := nodeKeyNames(p.Steps)
		rows, err := tx.QueryContext(ctx, `SELECT node_key FROM branch_custom_nodes WHERE project_id = $1`, pr.ID)
		if err != nil {
			return err
		}
		var gone []string
		for rows.Next() {
			var k string
			if err := rows.Scan(&k); err != nil {
				rows.Close()
				return err
			}
			if _, ok := names[k]; !ok {
				gone = append(gone, k)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, k := range gone {
			if _, err := tx.ExecContext(ctx, `DELETE FROM branch_custom_nodes WHERE project_id = $1 AND node_key = $2`, pr.ID, k); err != nil {
				return err
			}
		}
		return nil
	})
}

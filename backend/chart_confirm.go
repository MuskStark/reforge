package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"log/slog"
	"net/http"
)

// ---- 流程图确认(2026-12-18 用户定的方案一) ----
//
// PM 被指派后,承接的第一步是看流程图:有问题先改(这时还能改),没问题点「确认流程图」。
// 确认之前原因与方案写不了;确认之后流程图锁定——分析的节点清单取自确认那一刻的流程图,
// 之后还能改图的话,图与节点清单就会悄悄对不上。要改锁定的流程图得走「变更」流程(尚未实现)。
//
// 「已确认」记在项目时间线的事件里(kind = chart_confirmed),与台账迁移的标记同一套做法。
// 存量项目按数据补记:已经写过原因的视为已确认(补一条事件,注明是存量补记),没写过的要 PM 先确认。

const eventChartConfirmed = "chart_confirmed"

// chartConfirmedTx 这个项目是否已确认过流程图。非台账模式(存量七阶段)不走这一步,恒为已确认
func chartConfirmedTx(ctx context.Context, q runner, pr *Project) (bool, error) {
	if !pr.ledger() {
		return true, nil
	}
	var ok bool
	err := q.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM events WHERE project_id = $1 AND kind = '`+eventChartConfirmed+`')`, pr.ID).Scan(&ok)
	return ok, err
}

// chartLockedTx 流程图是否已锁定(对任何人的步骤修改都要拒)。新流程(2026-12-25)的锁点是「提交分支判断」:
// 判断之前流程图还能改——存量项目升级时补记的 chart_confirmed 不再作为锁;老流程项目确认之后锁,与原来一致。
func chartLockedTx(ctx context.Context, q runner, pr *Project) (bool, error) {
	if !pr.ledger() {
		return false, nil
	}
	exists, val, err := branchStateTx(ctx, q, pr)
	if err != nil {
		return false, err
	}
	if exists {
		return val != "", nil // 新流程:判断之后锁定
	}
	return chartConfirmedTx(ctx, q, pr) // 老流程:确认之后锁定
}

// chartConfirmedOf 一批项目里哪些已确认过流程图(列表与大屏用;批量读)
func chartConfirmedOf(ctx context.Context, q runner, projectIDs []string) (map[string]bool, error) {
	out := map[string]bool{}
	if len(projectIDs) == 0 {
		return out, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT DISTINCT project_id FROM events WHERE project_id = ANY($1) AND kind = '`+eventChartConfirmed+`'`, projectIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

// requireChartConfirmed 承接写入的前置检查:台账项目还没确认流程图就不让写原因 / 方案 / 提交评估。
// 新流程的同一道门换成「核实 + 提交判断」:判断之前写不了原因 / 方案(判断取代确认成为锁点)。
func requireChartConfirmed(ctx context.Context, q runner, pr *Project) error {
	if !pr.ledger() {
		return nil
	}
	exists, val, err := branchStateTx(ctx, q, pr)
	if err != nil {
		return err
	}
	if exists {
		if val == "" {
			return conflict("请先核实流程图：标出分行自定义节点并提交判断后，才能开始分析")
		}
		return nil
	}
	ok, err := chartConfirmedTx(ctx, q, pr)
	if err != nil {
		return err
	}
	if !ok {
		return conflict("请先确认流程图：看过没问题再开始分析；有问题先改流程图")
	}
	return nil
}

// mayConfirmChart 谁能确认流程图:PM 一方(主负责 PM 与被整体交付管理的 BH),管理员兜底
func mayConfirmChart(c caps) bool { return c.PM || c.Manager || c.Admin }

// handleConfirmChart POST /api/projects/{id}/chart/confirm —— PM 确认流程图没问题。
// 把当前生效的流程定义存成新的 As-Is 基线(确认前改过图的话,分析以改后的为准),并自此锁定流程图。
func (s *postgresStore) handleConfirmChart(w http.ResponseWriter, r *http.Request) {
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, stages []ProjectStage, a *actor, c caps) error {
		if !mayConfirmChart(c) {
			return noPermission()
		}
		if !pr.ledger() {
			return badRequest("这个项目不走节点台账，不需要确认流程图")
		}
		// 新流程没有单独的「确认流程图」:核实后在提交判断里一并确认并锁定(见 branch.go)
		if exists, _, err := branchStateTx(ctx, tx, pr); err != nil {
			return err
		} else if exists {
			return badRequest("新流程不再单独确认流程图：核实后在「提交判断」里一并确认并锁定")
		}
		if pr.Status != ProjActive {
			return conflict("项目不在进行中，流程图不能再确认")
		}
		done, err := chartConfirmedTx(ctx, tx, pr)
		if err != nil {
			return err
		}
		if done {
			return conflict("流程图已经确认过了")
		}
		if len(stages) == 0 || (stages[0].Status != StagePending && stages[0].Status != StageInProgress) {
			return conflict("分析已经提交，流程图不能再确认")
		}
		p, err := s.Get(pr.ProcessID)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("流程定义不存在")
		}
		// 当前流程定义成为分析的基准:节点清单、原因 / 方案都从这一版算。
		// 确认前改过图(与现有基线不一致)才另存一版;没改过就不重复存
		base, _, err := asIsStepsTx(ctx, tx, pr.ID)
		if err != nil {
			return err
		}
		if !stepsEqual(base, p.Steps) {
			if err := snapshotVersionTx(ctx, tx, pr.ID, p, "as_is", "PM 确认流程图时的流程定义（As-Is 基线）", a.ID); err != nil {
				return err
			}
		}
		return addEventTx(ctx, tx, pr.ID, "process", p.ID, a, eventChartConfirmed, map[string]any{
			"steps": len(p.Steps), "name": p.Name, "note": "确认流程图没问题，流程图自此锁定",
		})
	}) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// backfillChartConfirmed 启动时给存量台账项目补记流程图确认(幂等):
// 升级前已经写过原因的,说明分析早已开始,视为已确认并直接锁定,不打扰正在进行的人;
// 没写过原因的不补,由 PM 先确认流程图再开始填。
// 此后新立的项目在确认之前写不了原因(各写入点都有 requireChartConfirmed),所以每次启动都跑也不会误记。
func (s *postgresStore) backfillChartConfirmed(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `SELECT DISTINCT pr.id FROM projects pr
		WHERE jsonb_array_length(pr.template) = 1
		  AND (EXISTS (SELECT 1 FROM intake_node_plans p WHERE p.project_id = pr.id AND COALESCE(p.reason, '') <> '')
		    OR EXISTS (SELECT 1 FROM intake_lines l WHERE l.project_id = pr.id AND COALESCE(l.reason, '') <> ''))
		  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.project_id = pr.id AND e.kind = '`+eventChartConfirmed+`')
		ORDER BY pr.id`)
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	n := 0
	for _, id := range ids {
		err := s.withTx(ctx, func(tx *sql.Tx) error {
			pr, err := getProject(ctx, tx, id, true)
			if err != nil || pr == nil {
				return err
			}
			if done, err := chartConfirmedTx(ctx, tx, pr); err != nil || done {
				return err
			}
			return addEventTx(ctx, tx, pr.ID, "process", pr.ProcessID, nil, eventChartConfirmed, map[string]any{
				"note": "存量项目：已写过原因，视为已确认流程图", "backfill": true,
			})
		})
		if err != nil {
			slog.Warn("存量项目补记流程图确认失败,已跳过", "project", id, "err", err)
			continue
		}
		n++
	}
	if n > 0 {
		slog.Info("已给写过原因的存量项目补记流程图确认", "count", n)
	}
	return nil
}

// stepsEqual 两份流程定义的步骤是否一样(只改名 / 申报人不算改流程图)
func stepsEqual(a, b []Step) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return string(x) == string(y)
}

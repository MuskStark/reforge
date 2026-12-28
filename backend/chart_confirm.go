package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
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
//
// 2026-12-28 起新流程项目改为「核对 → 标记 → 定线」三小步(用户改的规则):核对(chart_checked)随时可做,
// PM 随时可改图,定线(提交分支判断)之前必须已核对且核对之后图没动过(见 chartCheckedTx 的指纹比对);
// 改图权限按阶段与身份放行(见 newFlowMayEditChart),老流程项目照旧走确认并锁定这一套。

const eventChartConfirmed = "chart_confirmed"

// eventChartChecked PM 核对流程图(2026-12-28 新流程核实的第①步):detail 里留下当前流程图的指纹,
// 之后流程图一动指纹就对不上,这次核对即失效——定线(提交分支判断)之前要重新核对。
const eventChartChecked = "chart_checked"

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
// 2026-12-28 起新流程的改图改按阶段与身份放行(见 chartEditBlockTx / newFlowMayEditChart),这里只剩
// 老流程项目与非台账项目的旧口径;followup.go 的改图拦截按新旧流程分别走这两条路。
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

// stepsFingerprint 流程图步骤的指纹(sha256)。核对流程图时留在 chart_checked 事件里,
// 之后流程图一动指纹就对不上,这次核对即失效。与 stepsEqual 同一种序列化(json.Marshal);
// 流程改名 / 改申报人不在这里(它们不是 steps),不会误伤核对
func stepsFingerprint(steps []Step) string {
	raw, _ := json.Marshal(steps)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// chartCheckedTx 当前这张流程图是否已核对(2026-12-28 新流程核实的第①步):
//   - 老流程项目与非台账项目:没有核对这一步,恒为 true;
//   - 新流程已定线:定线时流程图已随判断确认,改图也不再要求重新核对(联动见 followup.go afterChartEditTx),恒为 true;
//   - 新流程未定线:最近一次 chart_checked 留下的指纹与当前流程定义一致才算核对过——
//     PM 改过图(或还没核对过)即为 false,提交分支判断会被 409 拦下。
func chartCheckedTx(ctx context.Context, q runner, pr *Project, steps []Step) (bool, error) {
	if !pr.ledger() {
		return true, nil
	}
	exists, val, err := branchStateTx(ctx, q, pr)
	if err != nil || !exists {
		return true, err // 老流程项目:没有核对这一步
	}
	if val != "" {
		return true, nil // 已定线:不再要求重新核对
	}
	var hash string
	err = q.QueryRowContext(ctx, `SELECT COALESCE(detail->>'stepsHash','') FROM events
		WHERE project_id = $1 AND kind = '`+eventChartChecked+`' ORDER BY id DESC LIMIT 1`, pr.ID).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return hash != "" && hash == stepsFingerprint(steps), nil
}

// newFlowMayEditChart 新流程项目里这个人现在能不能改流程图的步骤(2026-12-28 用户定的第 2、5 条):
//   - 管理员兜底:改数据的权限不动,随时能改;
//   - PM 一方(主负责 PM / 被整体交付管理的 BH)在四个环节能改:核实(还没判断)、初步分析(custom,
//     阶段进行中)、科技经办评估中(阶段评审中)、流程优化(motion,未进待 PMO 确认);
//   - 推进中(第一阶段已通过)、待 PMO 确认、已完成、已搁置不能改;PMO 岗位与其他成员都不能改。
func newFlowMayEditChart(c caps, pr *Project, cur ProjectStage, branch string) bool {
	if c.Admin {
		return true
	}
	if !(c.PM || c.Manager) {
		return false
	}
	if pr.Status != ProjActive || pr.CompletionStatus != "" {
		return false // 待 PMO 确认 / 已完成 / 已搁置
	}
	switch {
	case cur.Status == StageInReview:
		return true // 科技经办评估中(动议线不产生评审,到不了这一态)
	case cur.Status == StageInProgress:
		return true // 核实 / PM 分析 / 流程优化(待 PMO 确认在上面拦)
	}
	return false // 推进中(第一阶段 approved)等
}

// chartEditBlockTx 新流程项目的改图拦截:能改返回 nil,不能改返回带着状态码的错误。
// 老流程项目与非台账项目不经过这里(chartLockedTx 的旧口径,行为不变)。
func chartEditBlockTx(ctx context.Context, q runner, pr *Project, cur ProjectStage, branch string, c caps) error {
	if c.Admin {
		return nil // 管理员兜底:改数据的权限保留
	}
	if c.PM || c.Manager {
		if newFlowMayEditChart(c, pr, cur, branch) {
			return nil
		}
		return conflict("流程图已确认并锁定：分析是基于这张图做的，不能再改步骤（可以改名、改申报人）")
	}
	if c.PMO {
		return &apiError{http.StatusForbidden, "流程图由项目经理修改"}
	}
	return noPermission()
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

// handleCheckChart POST /api/projects/{id}/chart/check —— PM 核对流程图(2026-12-28 新流程核实的第①步)。
// 核对 = 看过当前这张图没有问题:记 chart_checked 事件并留下流程图指纹,此后流程图一动指纹就对不上,
// 核对即失效——定线(提交分支判断)之前要重新核对;改线与已定线项目的改图不再要求重新核对。
// 重复核对没有限制(改一次核一次)。权限:PM 一方(主负责 PM / 被整体交付的 BH)与管理员;
// PMO 不能代核对——核实是 PM 的事。老流程项目与非台账项目没有这一步(400)。
func (s *postgresStore) handleCheckChart(w http.ResponseWriter, r *http.Request) {
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, stages []ProjectStage, a *actor, c caps) error {
		if !(c.PM || c.Manager || c.Admin) {
			return noPermission()
		}
		if !pr.ledger() {
			return badRequest("这个项目不走节点台账，不需要核对流程图")
		}
		if exists, _, err := branchStateTx(ctx, tx, pr); err != nil {
			return err
		} else if !exists {
			return badRequest("这个项目走的是原确认流程，不需要核对流程图")
		}
		if pr.Status != ProjActive {
			return conflict("项目不在进行中，流程图不能再核对")
		}
		if pr.CompletionStatus != "" {
			return conflict("已进入待项目管理办公室确认，流程图不需要再核对")
		}
		if len(stages) == 0 || (stages[0].Status != StagePending && stages[0].Status != StageInProgress && stages[0].Status != StageInReview) {
			return conflict("已进入推进中，流程图不需要再核对")
		}
		p, err := s.Get(pr.ProcessID)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("流程定义不存在")
		}
		return addEventTx(ctx, tx, pr.ID, "process", p.ID, a, eventChartChecked, map[string]any{
			"steps": len(p.Steps), "name": p.Name, "stepsHash": stepsFingerprint(p.Steps),
			"note": "PM 核对流程图没有问题",
		})
	}) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true, "chartChecked": true})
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

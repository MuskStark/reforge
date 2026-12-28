package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// intakeSchema 需求承接的表结构(幂等)。承接方案不放进 projects 的大字段,而是按粒度拆开:
// 整体把关与总述一行、三条推进线各一行、逐节点的处理状态、技术点及其评估结论、终审的历次结论。
// 关联到项目的表都带 ON DELETE CASCADE,删除流程时随项目一起清掉。
const intakeSchema = `
ALTER TABLE projects ADD COLUMN IF NOT EXISTS lead_pm_id      TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS triage_done_at  TIMESTAMPTZ;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS triage_by        TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS final_status    TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS final_review_id TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS cto_support     JSONB NOT NULL DEFAULT '{}';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS intake_passed_at TIMESTAMPTZ;   -- PMO 终审通过、承接完成的时间;为空说明没走完过承接
-- 完成核准:PM(或 CTO)申请标记完成 → 在 PMO 处形成待办 → PMO 核准通过才真正标记完成。
-- completion_status: '' | pending(待 PMO 核准) | approved(已核准并完成)
ALTER TABLE projects ADD COLUMN IF NOT EXISTS completion_status         TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS completion_requested_at   TIMESTAMPTZ;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS completion_requested_by   TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS completion_note           TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS intake_reviews (
  project_id        TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  completeness      TEXT NOT NULL DEFAULT '',   -- complete | gaps:流程是否完整
  completeness_note TEXT NOT NULL DEFAULT '',
  summary           TEXT NOT NULL DEFAULT '',   -- 补充说明(可选;2026-12-14 前是必填的综合方案总述)
  updated_by        TEXT NOT NULL DEFAULT '',
  updated_at        TIMESTAMPTZ NOT NULL
);
-- 整体线上化方案改为按条填写(2026-12-14):给已有表补条目列。summary 仍是整段文本(条目用换行拼接,
-- 与条目同笔写入)。同日起线上化方案改为逐节点写(intake_node_plans.plan),这里的条目降级为可选的补充说明
ALTER TABLE intake_reviews ADD COLUMN IF NOT EXISTS summary_items JSONB NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS intake_lines (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  line_key   TEXT NOT NULL,                     -- offline | interop | mobile
  reason     TEXT NOT NULL DEFAULT '',          -- 原因
  solution   TEXT NOT NULL DEFAULT '',          -- 解决方案
  owner_id   TEXT NOT NULL DEFAULT '',          -- 负责人(项目成员)
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, line_key)
);

CREATE TABLE IF NOT EXISTS intake_node_plans (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  line_key   TEXT NOT NULL,
  node_key   TEXT NOT NULL,                     -- 见 NodeRef.Key
  status     TEXT NOT NULL DEFAULT 'pending',   -- pending | planned | na(2026-11-29 精简后不再写新值,保留存量)
  note       TEXT NOT NULL DEFAULT '',
  reason     TEXT NOT NULL DEFAULT '',          -- 这个节点为什么是线下 / 不支持移动端(PM 或被交由的 BH 写)
  impl       TEXT NOT NULL DEFAULT '',          -- hq 总行实施 | branch 分行实施
  assignee_id TEXT NOT NULL DEFAULT '',         -- 原因交给了谁(项目里的 BH;空 = PM 自己写)
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, line_key, node_key)
);
-- 分析简化 v2(2026-11-29):给已有表补逐节点的三列。实施方式是节点属性,同一 node_key 跨线只算一份
-- (读时按节点去重);默认总行实施,选分行的必须移交 CTO
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS reason      TEXT NOT NULL DEFAULT '';
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS impl        TEXT NOT NULL DEFAULT '';
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS assignee_id TEXT NOT NULL DEFAULT '';
-- 线上化方案改为逐节点写(2026-12-14):这个节点怎么线上化,PM 写,每条一句话(每个问题节点必填)
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT '';
-- 推进监控(2026-11-30):节点的承接进度。交由时写 assigned_at、收回时清空;due_date 是这个节点
-- 原因的截止日(没设时按所在阶段的截止日);reason_at 记原因最近一次从空变成非空的时间,
-- 原因被改过就要重新确认(写原因时清 confirmed_at);PM 自己写的节点写完即算完成,不需要确认
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS due_date    DATE;
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS reason_at   TIMESTAMPTZ;
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS confirmed_by TEXT NOT NULL DEFAULT '';
-- 节点台账(2026-12-16 流程重设计):负责人、台账状态、状态说明、状态时间与人。
-- 台账模式的项目进入推进中后按这份状态串推进(见 ledger.go);结束日语义沿用 due_date
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS owner_id   TEXT NOT NULL DEFAULT '';
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS state      TEXT NOT NULL DEFAULT '';
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS state_note TEXT NOT NULL DEFAULT '';
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS state_at   TIMESTAMPTZ;
ALTER TABLE intake_node_plans ADD COLUMN IF NOT EXISTS state_by   TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS intake_points (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  line_key   TEXT NOT NULL DEFAULT '',          -- 归属的推进线
  title      TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  sort_key   BIGINT NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intake_points_project ON intake_points (project_id, sort_key);

-- 评审人对技术点的结论:每一轮评审、每位评审人各一份,退回重提后另起一轮,历史保留
CREATE TABLE IF NOT EXISTS intake_assessments (
  review_id  TEXT NOT NULL REFERENCES gate_reviews(id) ON DELETE CASCADE,
  point_id   TEXT NOT NULL REFERENCES intake_points(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  verdict    TEXT NOT NULL,                     -- feasible | conditional | infeasible
  note       TEXT NOT NULL DEFAULT '',          -- 条件,或不可行时的替代方案
  decided_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (review_id, point_id, user_id)
);

-- CTO 的逐节点结论:每一轮评审、每位评审人对每个节点各一份。系统不互通节点给衔接结论(interop),
-- 分行实施的节点给可行性结论(branch);退回重提另起一轮,历史保留。随轮次级联删除
CREATE TABLE IF NOT EXISTS intake_node_analyses (
  review_id  TEXT NOT NULL REFERENCES gate_reviews(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,                     -- interop | branch
  node_key   TEXT NOT NULL,                     -- 见 NodeRef.Key
  user_id    TEXT NOT NULL,
  conclusion TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (review_id, kind, node_key, user_id)
);

CREATE TABLE IF NOT EXISTS intake_finals (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  review_id  TEXT NOT NULL DEFAULT '',          -- 终审对象:哪一轮技术可行性评估
  round      SMALLINT NOT NULL DEFAULT 0,
  decision   TEXT NOT NULL,                     -- passed | passed_with_notes | returned
  note       TEXT NOT NULL DEFAULT '',
  decided_by TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intake_finals_project ON intake_finals (project_id, decided_at DESC);`

// ---- 立项时的流程定义(自动诊断的基准) ----

// asIsStepsTx 当前生效的 As-Is 基线的步骤;没有快照时 ok 为 false。
// 取最新的 as_is 版本(与 asIsStepsOf 同一口径):承接开始前改过流程的话,基线会被刷新成新的 as_is 版本,
// 诊断与承接操作都应以刷新后的基线为准;更早的版本只是历史留痕(版本列表里能看到)
func asIsStepsTx(ctx context.Context, q runner, projectID string) ([]Step, bool, error) {
	var raw []byte
	err := q.QueryRowContext(ctx, `SELECT steps FROM process_versions
		WHERE project_id = $1 AND kind = 'as_is' ORDER BY version DESC LIMIT 1`, projectID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	var steps []Step
	if err := json.Unmarshal(raw, &steps); err != nil {
		return nil, false, err
	}
	return steps, true, nil
}

// asIsStepsOf 一组项目各自的 As-Is 步骤(批量读取,按版本号取最新的一个:
// 承接开始前提交人/管理员改过流程的话,基线会被刷新成新的 as_is 版本)
func asIsStepsOf(ctx context.Context, q runner, projectIDs []string) (map[string][]Step, error) {
	out := map[string][]Step{}
	if len(projectIDs) == 0 {
		return out, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT DISTINCT ON (project_id) project_id, steps FROM process_versions
		WHERE project_id = ANY($1) AND kind = 'as_is' ORDER BY project_id, version DESC`, projectIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pid string
		var raw []byte
		if err := rows.Scan(&pid, &raw); err != nil {
			return nil, err
		}
		var steps []Step
		if err := json.Unmarshal(raw, &steps); err != nil {
			return nil, err
		}
		out[pid] = steps
	}
	return out, rows.Err()
}

// ---- 读取 ----

// intakeRow 承接的整体把关与补充说明(每个项目最多一行)
type intakeRow struct {
	Completeness     string
	CompletenessNote string
	Summary          string
	SummaryItems     []string // 补充说明按条写的条目(2026-12-14 起;旧数据只有整段的 Summary)
	UpdatedBy        string
	UpdatedAt        *time.Time
}

// items 补充说明的有效条目:按条写的条目去掉空条后优先;没有条目时退回旧版的整段
// summary(按一条算);两者都没有为空。IntakeView.summaryItems 以它为准(补充说明可选,不参与缺项判断)
func (row intakeRow) items() []string {
	out := []string{}
	for _, s := range row.SummaryItems {
		if strings.TrimSpace(s) != "" {
			out = append(out, s)
		}
	}
	if len(out) > 0 {
		return out
	}
	if strings.TrimSpace(row.Summary) != "" {
		return []string{row.Summary}
	}
	return out
}

func loadIntakeRowTx(ctx context.Context, q runner, projectID string) (intakeRow, error) {
	var row intakeRow
	var updated sql.NullTime
	var raw []byte
	err := q.QueryRowContext(ctx, `SELECT completeness, completeness_note, summary, summary_items, updated_by, updated_at
		FROM intake_reviews WHERE project_id = $1`, projectID).Scan(&row.Completeness, &row.CompletenessNote, &row.Summary, &raw, &row.UpdatedBy, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return intakeRow{}, nil
	}
	if err != nil {
		return intakeRow{}, err
	}
	// JSONB 落到 []byte 再解;列非空且有默认 '[]',解出来不会是 NULL
	if err := json.Unmarshal(raw, &row.SummaryItems); err != nil {
		return intakeRow{}, err
	}
	if row.SummaryItems == nil {
		row.SummaryItems = []string{}
	}
	row.UpdatedAt = nullTimePtr(updated)
	return row, nil
}

// lineRow 一条推进线的原因、方案与负责人
type lineRow struct {
	Reason    string
	Solution  string
	OwnerID   string
	UpdatedBy string
	UpdatedAt *time.Time
}

func loadLinesTx(ctx context.Context, q runner, projectID string) (map[string]lineRow, error) {
	rows, err := q.QueryContext(ctx, `SELECT line_key, reason, solution, owner_id, updated_by, updated_at
		FROM intake_lines WHERE project_id = $1`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]lineRow{}
	for rows.Next() {
		var key string
		var lr lineRow
		var updated sql.NullTime
		if err := rows.Scan(&key, &lr.Reason, &lr.Solution, &lr.OwnerID, &lr.UpdatedBy, &updated); err != nil {
			return nil, err
		}
		lr.UpdatedAt = nullTimePtr(updated)
		out[key] = lr
	}
	return out, rows.Err()
}

// planRow 一个节点在一条推进线里的处理状态
type planRow struct {
	Status    string
	Note      string
	Plan      string
	UpdatedBy string
	UpdatedAt *time.Time
}

func loadPlansTx(ctx context.Context, q runner, projectID string) (map[string]map[string]planRow, error) {
	rows, err := q.QueryContext(ctx, `SELECT line_key, node_key, status, note, plan, updated_by, updated_at
		FROM intake_node_plans WHERE project_id = $1`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]map[string]planRow{}
	for rows.Next() {
		var line, key string
		var pr planRow
		var updated sql.NullTime
		if err := rows.Scan(&line, &key, &pr.Status, &pr.Note, &pr.Plan, &pr.UpdatedBy, &updated); err != nil {
			return nil, err
		}
		pr.UpdatedAt = nullTimePtr(updated)
		if out[line] == nil {
			out[line] = map[string]planRow{}
		}
		out[line][key] = pr
	}
	return out, rows.Err()
}

// NodePlan 一个节点的逐项承接数据:原因、线上化方案、实施方式、被交由的经办与推进监控要用的几个时间点。
// 按 node_key 跨线合并后的一份(实施方式是节点属性;Status / Note 是精简前的标注,只读不写)。
// 台账五列(负责人 / 状态 / 状态说明 / 状态时间与人)是台账模式的推进数据(见 ledger.go),
// 结束日语义沿用 DueDate——台账模式下它就是「这个节点的结束日」。
type NodePlan struct {
	Status      string
	Note        string
	Reason      string
	Plan        string // 这个节点怎么线上化,PM 写,每条一句话(2026-12-14 起,必填)
	Impl        string
	AssigneeID  string
	AssignedAt  *time.Time // 交由给某人的时间;交给人时写、收回时清空
	DueDate     string     // 截止日 / 结束日(YYYY-MM-DD;台账模式下是节点的结束日,分析提交时必填)
	ReasonAt    *time.Time // 原因最近一次从空变成非空的时间
	ConfirmedAt *time.Time // PM 确认原因的时间;原因被改过就清空重认
	ConfirmedBy string
	OwnerID     string     // 台账负责人:总行节点是项目里的一位 BH(空 = PM 兼管);分行节点为空(负责人是 CTO 岗位)
	State       string     // 台账状态(见 ledger.go;空 = 还没进台账)
	StateNote   string     // 最近一次状态变更的说明
	StateAt     *time.Time // 最近一次状态变更的时间
	StateBy     string     // 最近一次状态变更的人
	UpdatedBy   string
	UpdatedAt   *time.Time
}

// loadNodePlansTx 项目里全部节点的承接数据,按 node_key 合并:同一节点计入两类时只算一份,
// 原因 / 线上化方案 / 实施方式 / 交由取第一个非空值,处理状态取第一个非「待定」的值,时间点取第一个非空的
func loadNodePlansTx(ctx context.Context, q runner, projectID string) (map[string]NodePlan, error) {
	rows, err := q.QueryContext(ctx, `SELECT node_key, status, note, reason, plan, impl, assignee_id,
		assigned_at, COALESCE(due_date::text,''), reason_at, confirmed_at, confirmed_by,
		COALESCE(owner_id,''), COALESCE(state,''), COALESCE(state_note,''), state_at, COALESCE(state_by,''),
		updated_by, updated_at
		FROM intake_node_plans WHERE project_id = $1 ORDER BY line_key, node_key`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]NodePlan{}
	for rows.Next() {
		key, p, err := scanNodePlanRow(rows)
		if err != nil {
			return nil, err
		}
		cur := out[key]
		out[key] = mergePlanInto(cur, p)
	}
	return out, rows.Err()
}

// nodePlansOf 一组项目的台账列(批量版 loadNodePlansTx,大屏聚合用):
// 行按 project_id, line_key, node_key 排序后逐行合并,双线计入的同一节点(node_key 同、line_key 不同)
// 按行序取第一个非空值——合并规则与 loadNodePlansTx 完全同一份(mergePlanInto)。
func (s *postgresStore) nodePlansOf(ctx context.Context, ids []string) (map[string]map[string]NodePlan, error) {
	out := map[string]map[string]NodePlan{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT project_id, node_key, status, note, reason, plan, impl, assignee_id,
		assigned_at, COALESCE(due_date::text,''), reason_at, confirmed_at, confirmed_by,
		COALESCE(owner_id,''), COALESCE(state,''), COALESCE(state_note,''), state_at, COALESCE(state_by,''),
		updated_by, updated_at
		FROM intake_node_plans WHERE project_id = ANY($1) ORDER BY project_id, line_key, node_key`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pid, key string
		var p NodePlan
		var assigned, reasonAt, confirmed, stateAt, updated sql.NullTime
		if err := rows.Scan(&pid, &key, &p.Status, &p.Note, &p.Reason, &p.Plan, &p.Impl, &p.AssigneeID,
			&assigned, &p.DueDate, &reasonAt, &confirmed, &p.ConfirmedBy,
			&p.OwnerID, &p.State, &p.StateNote, &stateAt, &p.StateBy,
			&p.UpdatedBy, &updated); err != nil {
			return nil, err
		}
		p.AssignedAt, p.ReasonAt, p.ConfirmedAt = nullTimePtr(assigned), nullTimePtr(reasonAt), nullTimePtr(confirmed)
		p.StateAt, p.UpdatedAt = nullTimePtr(stateAt), nullTimePtr(updated)
		m := out[pid]
		if m == nil {
			m = map[string]NodePlan{}
			out[pid] = m
		}
		m[key] = mergePlanInto(m[key], p)
	}
	return out, rows.Err()
}

// scanNodePlanRow 读一行台账列(intake_node_plans),不含 project_id 列
func scanNodePlanRow(rows *sql.Rows) (string, NodePlan, error) {
	var key string
	var p NodePlan
	var assigned, reasonAt, confirmed, stateAt, updated sql.NullTime
	if err := rows.Scan(&key, &p.Status, &p.Note, &p.Reason, &p.Plan, &p.Impl, &p.AssigneeID,
		&assigned, &p.DueDate, &reasonAt, &confirmed, &p.ConfirmedBy,
		&p.OwnerID, &p.State, &p.StateNote, &stateAt, &p.StateBy,
		&p.UpdatedBy, &updated); err != nil {
		return "", p, err
	}
	p.AssignedAt, p.ReasonAt, p.ConfirmedAt = nullTimePtr(assigned), nullTimePtr(reasonAt), nullTimePtr(confirmed)
	p.StateAt, p.UpdatedAt = nullTimePtr(stateAt), nullTimePtr(updated)
	return key, p, nil
}

// mergePlanInto 双线计入的节点(node_key 同、line_key 不同)按行序取第一个非空值合并。
// loadNodePlansTx 与大屏的批量版 nodePlansOf 共用这一份,改一处要同步另一处。
func mergePlanInto(cur, p NodePlan) NodePlan {
	if cur.Reason == "" {
		cur.Reason = p.Reason
	}
	if cur.Plan == "" {
		cur.Plan = p.Plan
	}
	if cur.Impl == "" {
		cur.Impl = p.Impl
	}
	if cur.AssigneeID == "" {
		cur.AssigneeID = p.AssigneeID
	}
	if cur.AssignedAt == nil {
		cur.AssignedAt = p.AssignedAt
	}
	if cur.DueDate == "" {
		cur.DueDate = p.DueDate
	}
	if cur.ReasonAt == nil {
		cur.ReasonAt = p.ReasonAt
	}
	if cur.ConfirmedAt == nil {
		cur.ConfirmedAt, cur.ConfirmedBy = p.ConfirmedAt, p.ConfirmedBy
	}
	if cur.Status == "" || cur.Status == PlanPending {
		cur.Status = p.Status
	}
	if cur.Note == "" {
		cur.Note = p.Note
	}
	if cur.OwnerID == "" {
		cur.OwnerID = p.OwnerID
	}
	if cur.State == "" {
		cur.State, cur.StateNote, cur.StateAt, cur.StateBy = p.State, p.StateNote, p.StateAt, p.StateBy
	}
	if cur.UpdatedAt == nil {
		cur.UpdatedAt, cur.UpdatedBy = p.UpdatedAt, p.UpdatedBy
	}
	return cur
}

// saveNodeTx 保存一个节点的逐项承接数据(原因 / 线上化方案 / 实施方式 / 交由 / 截止日 / 负责人;传 nil 的字段保持不变)。
// 行按 (推进线, node_key) 落;实施方式与负责人是节点属性,写完把别的线上的同一节点同步成一样的值
// (线上化方案不跨线同步,读取时按 node_key 取第一个非空值)。线上化方案是 PM 的活,
// 不参与原因的确认 / 收回流程,也不推进 reason_at / confirmed_at 这些进度标记(推进监控见 progress.go):
//   - assignee_id 从空变成非空时写 assigned_at = now();被清空时 assigned_at 清空,
//     due_date 存量模式一起清(收回),台账模式保留——那里的 due_date 是节点的结束日,
//     属于实施方案,不随交由的收回而消失(keepDue)
//   - 原因从空变成非空时写 reason_at = now();写下的原因与原值不同(被改过)就清掉 confirmed_at,要求重新确认
//   - owner_id 是台账的负责人(总行节点的一位 BH;分行节点恒为空,负责人是 CTO 岗位)
func saveNodeTx(ctx context.Context, q runner, projectID, line, nodeKey string, reason, plan, impl, assigneeID, dueDate, ownerID *string, by string, keepDue bool) error {
	if _, err := q.ExecContext(ctx, `INSERT INTO intake_node_plans (project_id, line_key, node_key, updated_by, updated_at)
		VALUES ($1, $2, $3, $4, now()) ON CONFLICT (project_id, line_key, node_key) DO NOTHING`, projectID, line, nodeKey, by); err != nil {
		return err
	}
	// 先读这一行的现状,据此推进度标记(项目行锁内串行执行,读到的是最新值)
	var cur struct{ Reason, Plan, Impl, AssigneeID, DueDate, OwnerID, ConfirmedBy string }
	var curAssigned, curReasonAt, curConfirmed, curUpdated sql.NullTime
	if err := q.QueryRowContext(ctx, `SELECT reason, plan, impl, assignee_id, COALESCE(due_date::text,''),
		COALESCE(owner_id,''), assigned_at, reason_at, confirmed_at, confirmed_by, updated_at
		FROM intake_node_plans WHERE project_id = $1 AND line_key = $2 AND node_key = $3`,
		projectID, line, nodeKey).Scan(&cur.Reason, &cur.Plan, &cur.Impl, &cur.AssigneeID, &cur.DueDate, &cur.OwnerID,
		&curAssigned, &curReasonAt, &curConfirmed, &cur.ConfirmedBy, &curUpdated); err != nil {
		return err
	}
	finalReason, finalPlan, finalImpl, finalAssignee, finalDue, finalOwner, finalConfirmedBy := cur.Reason, cur.Plan, cur.Impl, cur.AssigneeID, cur.DueDate, cur.OwnerID, cur.ConfirmedBy
	if reason != nil {
		finalReason = *reason
	}
	if plan != nil {
		finalPlan = *plan
	}
	if impl != nil {
		finalImpl = *impl
	}
	if assigneeID != nil {
		finalAssignee = *assigneeID
	}
	if dueDate != nil {
		finalDue = *dueDate
	}
	if ownerID != nil {
		finalOwner = *ownerID
	}
	var finalAssigned, finalReasonAt, finalConfirmed any
	if t := curAssigned.Time; curAssigned.Valid {
		finalAssigned = t
	}
	if t := curReasonAt.Time; curReasonAt.Valid {
		finalReasonAt = t
	}
	if t := curConfirmed.Time; curConfirmed.Valid {
		finalConfirmed = t
	}
	// 交由:空 → 非空记时间;非空 → 空连同截止日一起清(收回);台账模式的结束日属于实施方案,保留
	if assigneeID != nil {
		switch {
		case *assigneeID != "" && cur.AssigneeID == "":
			finalAssigned = time.Now()
		case *assigneeID == "" && cur.AssigneeID != "":
			finalAssigned = nil
			if !keepDue {
				finalDue = ""
			}
		}
	}
	// 原因:从空变成非空记 reason_at;写下的原因被改过(与原值不同)就要求重新确认
	if reason != nil && strings.TrimSpace(finalReason) != "" {
		if strings.TrimSpace(cur.Reason) == "" {
			finalReasonAt = time.Now()
		}
		if strings.TrimSpace(finalReason) != strings.TrimSpace(cur.Reason) {
			finalConfirmed, finalConfirmedBy = nil, ""
		}
	}
	if _, err := q.ExecContext(ctx, `UPDATE intake_node_plans SET
		reason = $4, plan = $5, impl = $6, assignee_id = $7, assigned_at = $8, due_date = NULLIF($9,'')::date,
		reason_at = $10, confirmed_at = $11, confirmed_by = $12, owner_id = $14, updated_by = $13, updated_at = now()
		WHERE project_id = $1 AND line_key = $2 AND node_key = $3`,
		projectID, line, nodeKey, finalReason, finalPlan, finalImpl, finalAssignee, finalAssigned, finalDue,
		finalReasonAt, finalConfirmed, finalConfirmedBy, by, finalOwner); err != nil {
		return err
	}
	if impl != nil && *impl != "" {
		if _, err := q.ExecContext(ctx, `UPDATE intake_node_plans SET impl = $3, updated_by = $4, updated_at = now()
			WHERE project_id = $1 AND node_key = $2 AND line_key <> $5`, projectID, nodeKey, *impl, by, line); err != nil {
			return err
		}
	}
	// 负责人是节点属性:改了就同步到别的线上的同一节点
	if ownerID != nil {
		if _, err := q.ExecContext(ctx, `UPDATE intake_node_plans SET owner_id = $3, updated_by = $4, updated_at = now()
			WHERE project_id = $1 AND node_key = $2 AND line_key <> $5`, projectID, nodeKey, *ownerID, by, line); err != nil {
			return err
		}
	}
	return nil
}

const pointCols = `id, line_key, title, note, created_by, created_at, updated_at`

func scanPoint(sc scanner) (*IntakePoint, error) {
	var pt IntakePoint
	if err := sc.Scan(&pt.ID, &pt.Line, &pt.Title, &pt.Note, &pt.CreatedBy, &pt.CreatedAt, &pt.UpdatedAt); err != nil {
		return nil, err
	}
	pt.Assessments = []IntakeAssessment{}
	return &pt, nil
}

// loadPointsTx 项目的全部技术点(按录入顺序)
func loadPointsTx(ctx context.Context, q runner, projectID string) ([]*IntakePoint, error) {
	rows, err := q.QueryContext(ctx, `SELECT `+pointCols+` FROM intake_points WHERE project_id = $1
		ORDER BY sort_key, created_at, id`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*IntakePoint{}
	for rows.Next() {
		pt, err := scanPoint(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, pt)
	}
	return out, rows.Err()
}

// loadAssessmentsTx 某一轮评审里各评审人对技术点的结论,按技术点归并
func loadAssessmentsTx(ctx context.Context, q runner, reviewID string) (map[string][]IntakeAssessment, error) {
	out := map[string][]IntakeAssessment{}
	if reviewID == "" {
		return out, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT a.point_id, a.user_id, COALESCE(NULLIF(u.display_name, ''), u.username, ''), a.verdict, a.note, a.decided_at
		FROM intake_assessments a LEFT JOIN users u ON u.id = a.user_id
		WHERE a.review_id = $1 ORDER BY a.point_id, a.decided_at`, reviewID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pointID string
		var as IntakeAssessment
		if err := rows.Scan(&pointID, &as.UserID, &as.UserName, &as.Verdict, &as.Note, &as.DecidedAt); err != nil {
			return nil, err
		}
		out[pointID] = append(out[pointID], as)
	}
	return out, rows.Err()
}

// loadNodeAnalysesTx 某一轮评审里各位评审人的逐节点结论(衔接 / 可行性)
func loadNodeAnalysesTx(ctx context.Context, q runner, reviewID string) ([]NodeAnalysis, error) {
	out := []NodeAnalysis{}
	if reviewID == "" {
		return out, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT a.kind, a.node_key, a.user_id, COALESCE(NULLIF(u.display_name, ''), u.username, ''), a.conclusion, a.decided_at
		FROM intake_node_analyses a LEFT JOIN users u ON u.id = a.user_id
		WHERE a.review_id = $1 ORDER BY a.kind, a.node_key, a.decided_at, a.user_id`, reviewID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var a NodeAnalysis
		if err := rows.Scan(&a.Kind, &a.NodeKey, &a.UserID, &a.UserName, &a.Conclusion, &a.DecidedAt); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// loadFinalsTx PMO 终审的历次结论(新到旧)
func loadFinalsTx(ctx context.Context, q runner, projectID string) ([]*IntakeFinal, error) {
	rows, err := q.QueryContext(ctx, `SELECT f.id, f.review_id, f.round, f.decision, f.note,
		COALESCE(NULLIF(u.display_name, ''), u.username, ''), f.decided_at
		FROM intake_finals f LEFT JOIN users u ON u.id = f.decided_by
		WHERE f.project_id = $1 ORDER BY f.decided_at DESC, f.id`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*IntakeFinal{}
	for rows.Next() {
		var f IntakeFinal
		if err := rows.Scan(&f.ID, &f.ReviewID, &f.Round, &f.Decision, &f.Note, &f.DecidedByName, &f.DecidedAt); err != nil {
			return nil, err
		}
		out = append(out, &f)
	}
	return out, rows.Err()
}

// ---- 写入(事务内调用;传 nil 的字段保持不变) ----

// saveIntakeReviewTx 保存整体把关与补充说明(可选)。summary 与 summaryItems 成对落库:给了条目就整体覆盖,
// 只给了旧版整段 summary 时把条目清空,两个口径不能不一致(读取时条目优先)
func saveIntakeReviewTx(ctx context.Context, q runner, projectID string, completeness, completenessNote, summary *string, summaryItems *[]string, by string) error {
	if _, err := q.ExecContext(ctx, `INSERT INTO intake_reviews (project_id, updated_by, updated_at)
		VALUES ($1, $2, now()) ON CONFLICT (project_id) DO NOTHING`, projectID, by); err != nil {
		return err
	}
	var items any
	if summaryItems != nil {
		one, err := json.Marshal(*summaryItems)
		if err != nil {
			return err
		}
		items = string(one)
	} else if summary != nil {
		items = "[]"
	}
	_, err := q.ExecContext(ctx, `UPDATE intake_reviews SET
		completeness      = COALESCE($2, completeness),
		completeness_note = COALESCE($3, completeness_note),
		summary           = COALESCE($4, summary),
		summary_items     = COALESCE($5::jsonb, summary_items),
		updated_by = $6, updated_at = now()
		WHERE project_id = $1`, projectID, completeness, completenessNote, summary, items, by)
	return err
}

func saveLineTx(ctx context.Context, q runner, projectID, line string, reason, solution, ownerID *string, by string) error {
	if _, err := q.ExecContext(ctx, `INSERT INTO intake_lines (project_id, line_key, updated_by, updated_at)
		VALUES ($1, $2, $3, now()) ON CONFLICT (project_id, line_key) DO NOTHING`, projectID, line, by); err != nil {
		return err
	}
	_, err := q.ExecContext(ctx, `UPDATE intake_lines SET
		reason     = COALESCE($3, reason),
		solution   = COALESCE($4, solution),
		owner_id   = COALESCE($5, owner_id),
		updated_by = $6, updated_at = now()
		WHERE project_id = $1 AND line_key = $2`, projectID, line, reason, solution, ownerID, by)
	return err
}

// isProjectMemberTx 这个人是不是项目的参与成员(PM / BH / TH;只读的 PMO 成员不算)
func isProjectMemberTx(ctx context.Context, q runner, projectID, userID string) (bool, error) {
	if userID == "" {
		return false, nil
	}
	var one int
	err := q.QueryRowContext(ctx, `SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2 AND role <> $3`,
		projectID, userID, RoleViewer).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// syncLeadTx 维护主负责 PM:显式指定的仍在 PM 名单里就保持;否则取最早到岗的 PM;没有 PM 则清空。
// 返回当前的主负责 PM。
func syncLeadTx(ctx context.Context, q runner, projectID string) (string, error) {
	var cur, first string
	if err := q.QueryRowContext(ctx, `SELECT lead_pm_id FROM projects WHERE id = $1`, projectID).Scan(&cur); err != nil {
		return "", err
	}
	err := q.QueryRowContext(ctx, `SELECT user_id FROM project_members WHERE project_id = $1 AND role = $2
		ORDER BY created_at, user_id LIMIT 1`, projectID, RolePM).Scan(&first)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if first == "" {
		if cur == "" {
			return "", nil
		}
		first = ""
	} else if cur != "" {
		var one int
		err := q.QueryRowContext(ctx, `SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2 AND role = $3`,
			projectID, cur, RolePM).Scan(&one)
		if err == nil {
			return cur, nil // 指定的主负责仍在,保持
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
	}
	if _, err := q.ExecContext(ctx, `UPDATE projects SET lead_pm_id = $2 WHERE id = $1`, projectID, first); err != nil {
		return "", err
	}
	return first, nil
}

// setLeadTx 把某位 PM 设为主负责
func setLeadTx(ctx context.Context, q runner, projectID, userID string) error {
	_, err := q.ExecContext(ctx, `UPDATE projects SET lead_pm_id = $2 WHERE id = $1`, projectID, userID)
	return err
}

// ---- 视图 ----

// intakeSummaryOf 项目列表里的承接摘要。asIs 是立项时的步骤(没有快照时退回当前流程);
// newFlow / branch 是这个项目的分支判断现状(批量读出,见 branchOfProjects)。
func intakeSummaryOf(pr *Project, st StageTemplate, cur ProjectStage, hasPM bool, asIs []Step, p *Process, newFlow bool, branch string) *IntakeSummary {
	if len(asIs) == 0 && p != nil {
		asIs = p.Steps
	}
	d := Diagnose(asIs)
	phase := intakePhase(pr, cur, hasPM, newFlow, branch)
	return &IntakeSummary{
		Phase: phase, Seq: st.Seq,
		TriageDone:   pr.TriageDoneAt != nil,
		FinalPending: pr.FinalStatus == FinalPending,
		Offline:      len(d.Offline), Interop: len(d.Interop), Mobile: len(d.Mobile),
		Legacy: intakeLegacy(pr, phase), NewFlow: newFlow,
	}
}

// IntakeOverview 数据大屏上的需求承接:全池诊断(已立项流程的三类节点合计),与承接环节上的积压
type IntakeOverview struct {
	Projects        int `json:"projects"` // 第一个阶段是承接阶段的已立项流程数
	Offline         int `json:"offline"`
	Interop         int `json:"interop"`
	Mobile          int `json:"mobile"`
	OfflineAffected int `json:"offlineAffected"` // 有这类节点的流程数
	InteropAffected int `json:"interopAffected"`
	MobileAffected  int `json:"mobileAffected"`
	Triage          int `json:"triage"` // 待 PMO 初级分析或指派 PM 的在途项目
	Final           int `json:"final"`  // 技术可行性评估已通过、等 PMO 终审的在途项目
}

// intakePoolItem 全池诊断里的一条流程
type intakePoolItem struct {
	Pr    *Project
	Stage ProjectStage // 承接阶段(序号 1)的现状
	HasPM bool
	Steps []Step // 立项时的流程
}

// intakePoolSum 全池诊断的合计:只数第一个阶段是承接阶段的流程,每条按立项时的流程诊断一遍再相加
func intakePoolSum(items []intakePoolItem) *IntakeOverview {
	out := &IntakeOverview{}
	for _, it := range items {
		if _, ok := it.Pr.intakeStage(); !ok {
			continue
		}
		out.Projects++
		d := Diagnose(it.Steps)
		if n := len(d.Offline); n > 0 {
			out.Offline, out.OfflineAffected = out.Offline+n, out.OfflineAffected+1
		}
		if n := len(d.Interop); n > 0 {
			out.Interop, out.InteropAffected = out.Interop+n, out.InteropAffected+1
		}
		if n := len(d.Mobile); n > 0 {
			out.Mobile, out.MobileAffected = out.Mobile+n, out.MobileAffected+1
		}
		// 积压只算在途项目(全池诊断只区分待初析 / 待指派与存量终审;新流程的核实 / 优化两段不进这两格)
		if it.Pr.Status != ProjActive {
			continue
		}
		switch intakePhase(it.Pr, it.Stage, it.HasPM, false, "") {
		case PhaseTriage, PhaseAssign:
			out.Triage++
		case PhaseFinal:
			out.Final++
		}
	}
	return out
}

// intakePool 大屏的全池诊断:读出全部未取消的项目及其立项时的流程,交给 intakePoolSum 合计。
// 没有快照的存量项目退回当前流程(与项目列表里的诊断同一口径)。
func (s *postgresStore) intakePool(ctx context.Context) (*IntakeOverview, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT pr.id, pr.process_id, pr.status, pr.current_stage, pr.template, pr.final_status, pr.triage_done_at,
		COALESCE(st.status, ''), COALESCE((SELECT bool_or(m.role = 'pm') FROM project_members m WHERE m.project_id = pr.id), false)
		FROM projects pr LEFT JOIN project_stages st ON st.project_id = pr.id AND st.seq = 1
		WHERE pr.status <> 'cancelled' ORDER BY pr.created_at, pr.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []intakePoolItem{}
	ids := []string{}
	for rows.Next() {
		var id, processID, status, final, stageStatus string
		var seq int
		var raw []byte
		var triaged *time.Time
		var hasPM bool
		if err := rows.Scan(&id, &processID, &status, &seq, &raw, &final, &triaged, &stageStatus, &hasPM); err != nil {
			return nil, err
		}
		items = append(items, intakePoolItem{
			Pr:    &Project{ID: id, ProcessID: processID, Status: status, CurrentStage: seq, tpl: parseTemplate(raw), FinalStatus: final, TriageDoneAt: triaged},
			Stage: ProjectStage{Seq: 1, Status: stageStatus},
			HasPM: hasPM,
		})
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	asIs, err := asIsStepsOf(ctx, s.db, ids)
	if err != nil {
		return nil, err
	}
	// 只有缺快照的存量项目才需要读当前流程(要读全部流程定义,不便宜),所以等到用得上再读
	var current map[string][]Step
	for i := range items {
		items[i].Steps = asIs[items[i].Pr.ID]
		if len(items[i].Steps) > 0 || items[i].Pr.ProcessID == "" {
			continue
		}
		if current == nil {
			procs, err := s.List()
			if err != nil {
				return nil, err
			}
			current = map[string][]Step{}
			for _, p := range procs {
				current[p.ID] = p.Steps
			}
		}
		items[i].Steps = current[items[i].Pr.ProcessID]
	}
	return intakePoolSum(items), nil
}

// intakeMissing 提交承接方案前还差什么。d 是立项时的诊断;plans 是按 node_key 合并的逐节点数据。
// 门槛(2026-12-14 线上化方案按节点写):流程完整性确认「结构完整」(有缺口要先补全)+ 每个线下节点与
// 每个移动端节点各写原因(逐节点,不合并;既不互通又不支持移动端的节点只在移动端写原因)+ 每个问题节点
// 写明怎么线上化(与实施方式同一份节点清单,按 node_key 去重)+ 改造价值与复杂度已评估。整体方案条目
// (intake_reviews.summary_items)降级为可选的补充说明,不再计入缺项。
// 存量模式(ledger=false):系统不互通的节点 PM 不写原因、由 CTO 给衔接结论,不计入缺项。
// 台账模式(ledger=true,2026-12-16 原因分析先行)两条收紧:系统不互通的节点**也要写原因**
// (与线下 / 移动端同一句式;CTO 的逐节点衔接结论照旧保留)+ 每个问题节点都要有结束日
// (它就是节点的截止时间,推进阶段的分级与提醒都按它算),缺一个不能提交。
// 新流程分支(2026-12-25):custom 与台账同一份缺项(实施方式已强制分行,不再另查);
// motion 不校验缺项——三类节点只读展示,原因 / 方案 / 结束日都不填。
func intakeMissing(d Diagnosis, row intakeRow, plans map[string]NodePlan, valueOK, complexityOK bool, ledger bool, branch string) []string {
	if branch == BranchMotion {
		return []string{}
	}
	out := []string{}
	switch row.Completeness {
	case Complete:
	case HasGaps:
		out = append(out, "流程还有缺口，补全并确认「结构完整」后才能提交")
	default:
		out = append(out, "还没确认流程是否完整")
	}
	for _, ref := range d.Offline {
		if strings.TrimSpace(plans[ref.Key].Reason) == "" {
			out = append(out, "「"+ref.Name+"」的原因")
		}
	}
	for _, ref := range d.Mobile {
		if strings.TrimSpace(plans[ref.Key].Reason) == "" {
			out = append(out, "「"+ref.Name+"」的原因")
		}
	}
	if ledger {
		for _, ref := range d.Interop {
			if strings.TrimSpace(plans[ref.Key].Reason) == "" {
				out = append(out, "「"+ref.Name+"」的原因")
			}
		}
	}
	// 线上化方案按节点判断:每个问题节点(线下 → 移动端 → 不互通,按 node_key 去重)都要写一句怎么线上化
	for _, ref := range problemNodeRefs(d) {
		if strings.TrimSpace(plans[ref.Key].Plan) == "" {
			out = append(out, "「"+ref.Name+"」怎么线上化")
		}
		if ledger && strings.TrimSpace(plans[ref.Key].DueDate) == "" {
			out = append(out, "「"+ref.Name+"」的结束日")
		}
	}
	if !valueOK {
		out = append(out, "还没评估改造价值")
	}
	if !complexityOK {
		out = append(out, "还没评估复杂度")
	}
	return out
}

// ledgerReasonsLeft 台账模式还差几个问题节点的原因。台账模式原因分析先行:全部类别(线下 / 移动端 /
// 系统不互通)按 node_key 去重后逐节点都要写原因,一个为空就还不能录实施方案。
func ledgerReasonsLeft(d Diagnosis, plans map[string]NodePlan) int {
	n := 0
	for _, ref := range problemNodeRefs(d) {
		if strings.TrimSpace(plans[ref.Key].Reason) == "" {
			n++
		}
	}
	return n
}

// nodesLeftCounts 「还差几项」按节点数的口径(2026-12-28,GET /intake 的 nodesLeft / reasonNodesLeft):
//   - nodesLeft:还没写齐实施方案的问题节点数——原因 / 怎么线上化 / 结束日(台账)任缺其一就算一个;
//   - reasonNodesLeft:还没写原因的问题节点数(台账含系统不互通;存量模式不互通的原因归 CTO 的
//     衔接结论,不计)。
//
// 节点口径与 intakeMissing 一致(问题节点按 node_key 去重),只是按节点数汇总;motion 线不写
// 原因与方案,调用方直接给 0。
func nodesLeftCounts(d Diagnosis, plans map[string]NodePlan, ledger bool) (nodesLeft, reasonLeft int) {
	needReason := map[string]bool{}
	for _, ref := range d.Offline {
		needReason[ref.Key] = true
	}
	for _, ref := range d.Mobile {
		needReason[ref.Key] = true
	}
	if ledger {
		for _, ref := range d.Interop {
			needReason[ref.Key] = true
		}
	}
	for _, ref := range problemNodeRefs(d) {
		pl := plans[ref.Key]
		reasonMissing := needReason[ref.Key] && strings.TrimSpace(pl.Reason) == ""
		planMissing := strings.TrimSpace(pl.Plan) == ""
		dueMissing := ledger && strings.TrimSpace(pl.DueDate) == ""
		if reasonMissing {
			reasonLeft++
		}
		if reasonMissing || planMissing || dueMissing {
			nodesLeft++
		}
	}
	return nodesLeft, reasonLeft
}

// intakeMissingTx 在事务里读出承接方案并判断还差什么;asIs 是立项时的步骤。
// 台账模式额外要求不互通节点的原因与每个问题节点的结束日;新流程的分支由调用方传入。
func intakeMissingTx(ctx context.Context, q runner, pr *Project, asIs []Step) ([]string, error) {
	row, err := loadIntakeRowTx(ctx, q, pr.ID)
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
	return intakeMissing(Diagnose(asIs), row, plans, validLevel(pr.Value), validLevel(pr.Complexity), pr.ledger(), branch), nil
}

// leadPmOf 主负责 PM 的 ID 与显示名:显式指定的仍在 PM 名单里就用它;否则取最早到岗的 PM
// (成员列表按加入时间排序)。没有 PM 时返回空。
func leadPmOf(pr *Project, members []MemberView) (string, string) {
	lead := pr.LeadPmID
	for _, m := range members {
		if m.Role == RolePM && (lead == "" || lead == m.UserID) {
			return m.UserID, m.DisplayName
		}
	}
	return "", ""
}

// managerOf 整体交付的 BH 的 ID 与显示名:只有此人仍在项目里、角色还是 BH 时才算数;
// 离开项目或被改了角色都当作没有交付(与 leadPmOf 同一口径,store_project.go 的视图据此报空)
func managerOf(pr *Project, members []MemberView) (string, string) {
	if pr.ManagerID == "" {
		return "", ""
	}
	for _, m := range members {
		if m.UserID == pr.ManagerID && m.Role == RoleHandler {
			return m.UserID, m.DisplayName
		}
	}
	return "", ""
}

// userNames 用户 ID → 显示名
func userNames(users []*User) map[string]string {
	out := make(map[string]string, len(users))
	for _, u := range users {
		out[u.ID] = displayName(u)
	}
	return out
}

// buildIntakeView 承接的完整视图。names 用来把各类经办人的 ID 翻成显示名。
func buildIntakeView(ctx context.Context, q runner, pr *Project, st StageTemplate, cur ProjectStage, hasPM bool,
	p *Process, asIs []Step, a *actor, c caps, names map[string]string) (*IntakeView, error) {
	base := Diagnose(asIs)
	// 分支判断现状:有 branch_decided 事件就是新流程;value 为空 = 还没判断(立项 / 存量切换标记)
	exists, branchVal, err := branchStateTx(ctx, q, pr)
	if err != nil {
		return nil, err
	}
	newFlow := pr.ledger() && exists
	phase := intakePhase(pr, cur, hasPM, newFlow, branchVal)
	mode, role := pr.reviewRulesAt(st.Seq)
	v := &IntakeView{
		Phase: phase, Seq: st.Seq, Legacy: intakeLegacy(pr, phase), StageName: st.Name, Gate: st.Gate,
		ReviewerRole: role, Mode: mode, ReviewStatus: "",
		TriageDoneAt: pr.TriageDoneAt, TriageByName: names[pr.TriageBy],
		FinalPending: pr.FinalStatus == FinalPending,
		AsIs:         base,
		Current:      Diagnosis{Offline: []NodeRef{}, Interop: []NodeRef{}, Mobile: []NodeRef{}},
		Lines:        []LineView{}, Points: []*IntakePoint{}, Analyses: []NodeAnalysis{}, Finals: []*IntakeFinal{}, Missing: []string{},
		CtoSupport: parseSupport(pr.CtoSupport),
		OwnLines:   []string{},
		NewFlow:    newFlow,
		Branch:     branchInfo{Decided: branchVal != "", CustomNodes: []branchCustomNode{}},
		Can:        map[string]bool{},
	}
	if branchVal != "" {
		v.Branch.Value = &branchVal
	}
	if p != nil {
		v.Current = Diagnose(p.Steps)
	}
	row, err := loadIntakeRowTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	v.Completeness, v.CompletenessNote = row.Completeness, row.CompletenessNote
	// 补充说明按条返回(可选);summary 保持整段文本(条目用换行拼接,旧数据即原文),报告沿用
	v.SummaryItems = row.items()
	v.Summary = strings.Join(v.SummaryItems, "\n")
	lines, err := loadLinesTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	plans, err := loadPlansTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	// 逐节点的原因 / 线上化方案 / 实施方式 / 交由按 node_key 合并(同一节点跨线只算一份)
	merged, err := loadNodePlansTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	for _, key := range intakeLineKeys {
		lr := lines[key]
		lv := LineView{
			Key: key, Reason: lr.Reason, Solution: lr.Solution,
			OwnerID: lr.OwnerID, OwnerName: names[lr.OwnerID], UpdatedByName: names[lr.UpdatedBy], UpdatedAt: lr.UpdatedAt,
			Nodes: []NodeView{}, Remaining: v.Current.count(key),
		}
		for _, ref := range base.refs(key) {
			pl := plans[key][ref.Key]
			if pl.Status == "" {
				pl.Status = PlanPending
			}
			lv.Nodes = append(lv.Nodes, NodeView{
				NodeRef: ref, Status: pl.Status, Note: pl.Note,
				Reason: merged[ref.Key].Reason, Plan: merged[ref.Key].Plan, Impl: merged[ref.Key].Impl,
				AssigneeID: merged[ref.Key].AssigneeID, AssigneeName: names[merged[ref.Key].AssigneeID],
				OwnerID: merged[ref.Key].OwnerID, OwnerName: names[merged[ref.Key].OwnerID],
				DueDate:       merged[ref.Key].DueDate,
				UpdatedByName: names[pl.UpdatedBy], UpdatedAt: pl.UpdatedAt,
			})
		}
		v.Lines = append(v.Lines, lv)
	}
	points, err := loadPointsTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	var rid, rstatus string
	var round int
	if err := q.QueryRowContext(ctx, `SELECT id, round, status FROM gate_reviews
		WHERE project_id = $1 AND stage_seq = $2 ORDER BY round DESC LIMIT 1`, pr.ID, st.Seq).Scan(&rid, &round, &rstatus); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	v.ReviewID, v.Round, v.ReviewStatus = rid, round, rstatus
	if rid != "" {
		assess, err := loadAssessmentsTx(ctx, q, rid)
		if err != nil {
			return nil, err
		}
		for _, pt := range points {
			pt.Assessments = assess[pt.ID]
			if pt.Assessments == nil {
				pt.Assessments = []IntakeAssessment{}
			}
		}
		if v.Analyses, err = loadNodeAnalysesTx(ctx, q, rid); err != nil {
			return nil, err
		}
	}
	// 复评时带上上一轮的结论,CTO 可以沿用,只重新评变过的技术点
	if rstatus == ReviewPending && round > 1 {
		var prev string
		if err := q.QueryRowContext(ctx, `SELECT id FROM gate_reviews WHERE project_id = $1 AND stage_seq = $2 AND round = $3`,
			pr.ID, st.Seq, round-1).Scan(&prev); err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		carried, err := loadAssessmentsTx(ctx, q, prev)
		if err != nil {
			return nil, err
		}
		for _, pt := range points {
			pt.PrevAssessments = carried[pt.ID]
		}
	}
	for _, pt := range points {
		pt.CreatedByName = names[pt.CreatedBy]
	}
	v.Points = points
	if v.Finals, err = loadFinalsTx(ctx, q, pr.ID); err != nil {
		return nil, err
	}
	v.Missing = intakeMissing(base, row, merged, validLevel(pr.Value), validLevel(pr.Complexity), pr.ledger(), branchVal)
	// 「还差几项」按节点数(2026-12-28):motion 线不写原因与方案,恒为 0;其余与 missing[] 同一份节点口径
	if branchVal == BranchMotion {
		v.NodesLeft, v.ReasonNodesLeft = 0, 0
	} else {
		v.NodesLeft, v.ReasonNodesLeft = nodesLeftCounts(base, merged, pr.ledger())
	}
	// 台账模式:原因分析先行——给出当前步与原因缺口(全部类别,含不互通;不互通的衔接结论照旧归 CTO)。
	// 原因从全齐变回不齐时,已写的实施方案保留,只是不能再改(写入口在 handleIntakeSolution 拦)。
	// 新流程的优化线(motion)三类节点只读展示、不写原因 / 方案,这里按「没有缺口」呈现,避免误导
	if pr.ledger() {
		if branchVal == BranchMotion {
			v.ReasonsLeft, v.ReasonsComplete, v.AnalysisStep = 0, true, "plan"
		} else {
			v.ReasonsLeft = ledgerReasonsLeft(base, merged)
			v.ReasonsComplete = v.ReasonsLeft == 0
			if v.ReasonsComplete {
				v.AnalysisStep = "plan"
			} else {
				v.AnalysisStep = "reason"
			}
		}
	}
	// 当前这张图是否已核对(2026-12-28):老流程 / 非台账恒为 true;新流程未定线时按最近一次核对
	// 留下的流程图指纹与当前定义比对——改过图即失效,要重新核对才能定线;已定线后恒为 true
	var curSteps []Step
	if p != nil {
		curSteps = p.Steps
	}
	if v.ChartChecked, err = chartCheckedTx(ctx, q, pr, curSteps); err != nil {
		return nil, err
	}
	// 分行自定义节点的标记(新流程 PM 核实时标;老流程恒为空)。canDecide 与提交判断接口同一道门:
	// PM 一方 / PMO 岗位 / 管理员,项目在进行中且还停在分析(阶段进行中),没判断过
	if newFlow {
		if v.Branch.CustomNodes, err = loadCustomNodesTx(ctx, q, pr.ID); err != nil {
			return nil, err
		}
		fillCustomNodeNames(v.Branch.CustomNodes, asIs)
		v.Branch.CanDecide = phase == PhaseVerify && mayDecideBranch(c) &&
			pr.Status == ProjActive && pr.CompletionStatus == "" && cur.Status == StageInProgress
		// 改图入口(2026-12-28 第 2、5 条):PM 一方在四个环节能改,管理员兜底,PMO 不能
		v.Branch.CanEditChart = newFlowMayEditChart(c, pr, cur, branchVal)
	} else {
		// 老流程与非台账:行为不变——沿用 editFlow 的人群,图没锁(确认之前)且分析还在进行时能改
		locked, err := chartLockedTx(ctx, q, pr)
		if err != nil {
			return nil, err
		}
		v.Branch.CanEditChart = !locked && c.editFlow() && cur.Status == StageInProgress
	}

	live := pr.Status == ProjActive
	pendingHere := live && cur.Status == StageInReview && rstatus == ReviewPending
	editable := live && cur.Status == StageInProgress
	listed := false
	if pendingHere && a != nil && a.ID != "" {
		if listed, err = reviewHasReviewerTx(ctx, q, rid, a.ID); err != nil {
			return nil, err
		}
	}
	// 推进线的负责人(项目里的 BH / TH)可以改自己那一条;PM、CTO、管理员能改全部
	if editable && a != nil {
		for _, key := range intakeLineKeys {
			if lines[key].OwnerID != "" && lines[key].OwnerID == a.ID {
				v.OwnLines = append(v.OwnLines, key)
			}
		}
	}
	v.Can = map[string]bool{
		"triage":     c.triage() && live && !hasPM && cur.Status == StagePending,
		"assign":     c.assign(),
		"edit":       c.manage() && editable,
		"editLines":  len(v.OwnLines) > 0,
		"requestCto": c.manage() && editable,
		"joinCto":    c.CTO && v.CtoSupport.Status == SupportRequested,
		"assess":     pendingHere && (listed || c.Admin || c.canReview(role)),
		"final":      c.finalReview() && live && pr.FinalStatus == FinalPending && !pr.ledger(),
		"manage":     c.manage(),
	}
	return v, nil
}

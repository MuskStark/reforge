package main

// 分支判断与流程优化动议(2026-12-25,PM 接手流程改造):
//
//	PMO 初析 → 指派 PM → PM 核实流程图(verify)→ 提交判断(branch_decided)
//	  ├─ custom 包含分行自定义节点 → PM 分析(原因 → 实施方案,整条按分行实施)→ CTO 评估(必走)→ 推进中 → 待 PMO 确认 → 已完成
//	  └─ motion 不包含 → 流程优化(motion):去另一个系统提交流程优化动议,在本系统登记并追加进度
//	       → 动议上报「已完成」→ 自动待 PMO 确认 → PMO 通过即完成 / 退回则动议回到「优化中」
//
// 新旧判定:新流程项目 = 台账模式且 events 里有 branch_decided 事件(立项时的「切换标记」branch 为空,
// 判断之后写真正的 custom / motion)。老流程项目没有这个事件,一切行为与改造前逐项一致。
// 判断之前流程图还能改;提交判断即视为流程图已确认(补 chart_confirmed 事件)并锁定。
// 判断之前写不了原因 / 方案;改线(再判一次)在分析提交之前随时可以,已写的内容不删。
//
// 2026-12-28 用户改的规则(核实三小步 + PM 随时可改图):
//   - 核实分 ①核对流程图(chart_checked)→ ②标分行自定义节点 → ③定线;①没有核对(或核对后图又改过)
//     之前不能定线(409「请先核对流程图」),②的标记由前端先存草稿;
//   - 改图权限只给 PM 一方(核实 / 初步分析 / 科技经办评估中 / 流程优化四个环节)与管理员兜底,
//     PMO 岗位不能改图(见 chart_confirm.go newFlowMayEditChart);
//   - PM 改图后的联动见 followup.go afterChartEditTx:motion 线作废旧动议(voidMotionTx)、
//     custom 线撤回评估、图上已不存在的自定义标记移出;已定线项目的改图不再要求重新核对。

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// ---- 事件与取值 ----

const (
	eventBranchDecided    = "branch_decided"    // 提交判断 / 改线(立项与存量补齐写 branch 为空的切换标记)
	eventMotionRegistered = "motion_registered" // 登记(或修改)流程优化动议
	eventMotionProgress   = "motion_progress"   // 动议进度上报(含 PMO 退回的系统进度说明)
	eventMotionVoided     = "motion_voided"     // 改流程图作废动议(2026-12-28,记录保留、可追溯)
)

// 分支判断的取值(空串 = 新流程但还没判断)
const (
	BranchCustom = "custom" // 包含分行自定义节点:转 CTO 线
	BranchMotion = "motion" // 不包含:流程优化线
)

// 动议状态
const (
	MotionSubmitted  = "submitted"   // 已提交
	MotionInProgress = "in_progress" // 优化中
	MotionDone       = "done"        // 已完成
)

var validMotions = map[string]bool{MotionSubmitted: true, MotionInProgress: true, MotionDone: true}

// motionStatusLabels 动议状态的中文名
func motionStatusLabel(s string) string {
	switch s {
	case MotionSubmitted:
		return "已提交"
	case MotionInProgress:
		return "优化中"
	case MotionDone:
		return "已完成"
	}
	return s
}

// branchLabel 分支的中文名(通知与导出共用)
func branchLabel(b string) string {
	switch b {
	case BranchCustom:
		return "包含分行自定义节点（转首席技术官线）"
	case BranchMotion:
		return "不包含（流程优化线）"
	}
	return b
}

// branchSchema 分支判断与流程优化动议的表(幂等),都随项目级联删除。
// branch_custom_nodes 只做标记,不进节点台账;node_key 沿用 m: / c: / b: 编码。
// project_motions 一条流程最多一行(一条流程只有一个动议),motion_updates 是只增的进度记录。
// motion_voided 是被改图作废的动议归档(2026-12-28):作废即从 project_motions 删除当前行并把整条
// 记录搬进来,重新登记(project_motions 新行)之后仍能在 GET /motion 的 voided[] 里看到,历史可追溯。
const branchSchema = `
CREATE TABLE IF NOT EXISTS branch_custom_nodes (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  node_key   TEXT NOT NULL,
  reason     TEXT NOT NULL DEFAULT '',
  by         TEXT NOT NULL DEFAULT '',
  at         TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, node_key)
);
CREATE TABLE IF NOT EXISTS project_motions (
  project_id   TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  name         TEXT NOT NULL DEFAULT '',
  submitter    TEXT NOT NULL DEFAULT '',
  submitted_at DATE,
  status       TEXT NOT NULL DEFAULT '',
  created_by   TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS motion_updates (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  at         TIMESTAMPTZ NOT NULL,
  by         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_motion_updates_project ON motion_updates (project_id, at DESC);
CREATE TABLE IF NOT EXISTS motion_voided (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name         TEXT NOT NULL DEFAULT '',
  submitter    TEXT NOT NULL DEFAULT '',
  submitted_at DATE,
  status       TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL,
  reason       TEXT NOT NULL DEFAULT '',
  voided_at    TIMESTAMPTZ NOT NULL,
  voided_by    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_motion_voided_project ON motion_voided (project_id, voided_at DESC);`

// ---- 读取 ----

// branchCustomNode 一个分行自定义节点的标记(Name 由读取方按流程图填,库里只存 key)
type branchCustomNode struct {
	Key    string    `json:"key"`
	Name   string    `json:"name,omitempty"`
	Reason string    `json:"reason"`
	By     string    `json:"-"`
	ByName string    `json:"byName,omitempty"`
	At     time.Time `json:"at"`
}

// nodeKeyNames 流程图上全部节点的标识 → 名称(主步骤 / 会签子步骤 / 判断分支内步骤,
// 键的计算与 Diagnose 同一套规则;分行自定义节点不限三类,所以单独建这份全量映射)
func nodeKeyNames(steps []Step) map[string]string {
	out := map[string]string{}
	put := func(key, name string) {
		if _, ok := out[key]; !ok {
			out[key] = name
		}
	}
	for i := range steps {
		s := &steps[i]
		if isDecision(*s) {
			dkey := stepKey(steps, i)
			put(dkey, s.Name)
			seen := map[string]bool{}
			for j := range s.Options {
				opt := &s.Options[j]
				for k := range opt.Steps {
					bs := &opt.Steps[k]
					put(branchKey(dkey, seen, bs, k), bs.Name)
				}
			}
			continue
		}
		if s.Countersign {
			for _, pt := range s.Parties {
				named := make([]SubStep, 0, len(pt.SubSteps))
				for _, sub := range pt.SubSteps {
					if strings.TrimSpace(sub.Name) != "" {
						named = append(named, sub)
					}
				}
				for k := range named {
					put(subKey(i+1, named, k), named[k].Name)
				}
			}
			continue
		}
		put(stepKey(steps, i), s.Name)
	}
	return out
}

// fillCustomNodeNames 给已标记的分行自定义节点补上名称(以流程图上的名字为准;图上找不到就留空)
func fillCustomNodeNames(nodes []branchCustomNode, steps []Step) {
	names := nodeKeyNames(steps)
	for i := range nodes {
		nodes[i].Name = names[nodes[i].Key]
	}
}

// loadCustomNodesTx 项目里已标记的分行自定义节点(按标记时间排)
func loadCustomNodesTx(ctx context.Context, q runner, projectID string) ([]branchCustomNode, error) {
	rows, err := q.QueryContext(ctx, `SELECT n.node_key, n.reason, n.by, COALESCE(NULLIF(u.display_name, ''), u.username, ''), n.at
		FROM branch_custom_nodes n LEFT JOIN users u ON u.id = n.by
		WHERE n.project_id = $1 ORDER BY n.at, n.node_key`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []branchCustomNode{}
	for rows.Next() {
		var n branchCustomNode
		if err := rows.Scan(&n.Key, &n.Reason, &n.By, &n.ByName, &n.At); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// branchStateTx 这个项目的分支判断现状:exists = 有没有 branch_decided 事件(立项切换标记也算,
// 有它就是新流程项目);value = 最近一次判断的分支(空串 = 还没判断)。
func branchStateTx(ctx context.Context, q runner, pr *Project) (exists bool, value string, err error) {
	err = q.QueryRowContext(ctx, `SELECT COALESCE(detail->>'branch','') FROM events
		WHERE project_id = $1 AND kind = '`+eventBranchDecided+`' ORDER BY id DESC LIMIT 1`, pr.ID).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return false, "", nil
	}
	if err != nil {
		return false, "", err
	}
	return true, value, nil
}

// projectBranchTx 已判断的分支取值(未判断 / 老流程为空串)
func projectBranchTx(ctx context.Context, q runner, pr *Project) (string, error) {
	_, val, err := branchStateTx(ctx, q, pr)
	return val, err
}

// branchOfProjects 一批项目各自的分支取值(键不存在 = 没判断过;列表与大屏用,批量读)
func branchOfProjects(ctx context.Context, q runner, projectIDs []string) (map[string]string, error) {
	out := map[string]string{}
	if len(projectIDs) == 0 {
		return out, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT DISTINCT ON (project_id) project_id, COALESCE(detail->>'branch','')
		FROM events WHERE project_id = ANY($1) AND kind = '`+eventBranchDecided+`' ORDER BY project_id, id DESC`, projectIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pid, val string
		if err := rows.Scan(&pid, &val); err != nil {
			return nil, err
		}
		out[pid] = val
	}
	return out, rows.Err()
}

// mayDecideBranch 谁能提交判断 / 改线:PM 一方(主负责 PM 与被整体交付的 BH)、PMO 岗位,管理员兜底
func mayDecideBranch(c caps) bool { return c.PM || c.Manager || c.PMO || c.Admin }

// motionRow project_motions 的一行(没有动议时各项为零值)
type motionRow struct {
	Name        string
	Submitter   string
	SubmittedAt string // YYYY-MM-DD
	Status      string
	CreatedBy   string
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

// loadMotionTx 项目的动议;没有登记过时 ok 为 false
func loadMotionTx(ctx context.Context, q runner, projectID string) (motionRow, bool, error) {
	var m motionRow
	var due sql.NullString
	var created, updated sql.NullTime
	err := q.QueryRowContext(ctx, `SELECT name, submitter, COALESCE(submitted_at::text,''), status, created_by, created_at, updated_at
		FROM project_motions WHERE project_id = $1`, projectID).Scan(&m.Name, &m.Submitter, &due, &m.Status, &m.CreatedBy, &created, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return motionRow{}, false, nil
	}
	if err != nil {
		return motionRow{}, false, err
	}
	m.SubmittedAt = due.String
	m.CreatedAt, m.UpdatedAt = created.Time, updated.Time
	return m, true, nil
}

// motionUpdate 一条进度记录
type motionUpdate struct {
	ID          string    `json:"id"`
	Status      string    `json:"status"`
	StatusLabel string    `json:"statusLabel"`
	Note        string    `json:"note"`
	At          time.Time `json:"at"`
	By          string    `json:"by"`
}

// statusLabel 进度记录的状态中文名(读取时按 Status 填)
func (u motionUpdate) statusLabel() string { return motionStatusLabel(u.Status) }

// loadMotionUpdatesTx 动议的全部进度记录(新到旧)
func loadMotionUpdatesTx(ctx context.Context, q runner, projectID string) ([]motionUpdate, error) {
	rows, err := q.QueryContext(ctx, `SELECT m.id, m.status, m.note, m.at, COALESCE(NULLIF(u.display_name, ''), u.username, m.by)
		FROM motion_updates m LEFT JOIN users u ON u.id = m.by
		WHERE m.project_id = $1 ORDER BY m.at DESC, m.id DESC`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []motionUpdate{}
	for rows.Next() {
		var u motionUpdate
		if err := rows.Scan(&u.ID, &u.Status, &u.Note, &u.At, &u.By); err != nil {
			return nil, err
		}
		u.StatusLabel = u.statusLabel()
		out = append(out, u)
	}
	return out, rows.Err()
}

// voidedMotion 一条被改图作废的动议(2026-12-28)。作废时整条记录归档到 motion_voided,
// 重新登记之后仍能在 GET /motion 的 voided[] 里看到,历史可追溯
type voidedMotion struct {
	Name        string    `json:"name"`
	Submitter   string    `json:"submitter"`
	SubmittedAt string    `json:"submittedAt"`
	Status      string    `json:"status"`
	StatusLabel string    `json:"statusLabel"`
	Reason      string    `json:"reason"`
	VoidedAt    time.Time `json:"voidedAt"`
	ByName      string    `json:"byName,omitempty"`
}

// loadVoidedMotionsTx 项目里已作废的动议(新到旧)
func loadVoidedMotionsTx(ctx context.Context, q runner, projectID string) ([]voidedMotion, error) {
	rows, err := q.QueryContext(ctx, `SELECT v.name, v.submitter, COALESCE(v.submitted_at::text,''), v.status, v.reason, v.voided_at,
		COALESCE(NULLIF(u.display_name, ''), u.username, '')
		FROM motion_voided v LEFT JOIN users u ON u.id = v.voided_by
		WHERE v.project_id = $1 ORDER BY v.voided_at DESC, v.id DESC`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []voidedMotion{}
	for rows.Next() {
		var v voidedMotion
		if err := rows.Scan(&v.Name, &v.Submitter, &v.SubmittedAt, &v.Status, &v.Reason, &v.VoidedAt, &v.ByName); err != nil {
			return nil, err
		}
		v.StatusLabel = motionStatusLabel(v.Status)
		out = append(out, v)
	}
	return out, rows.Err()
}

// ---- 视图 ----

// motionView GET /api/projects/{id}/motion 的动议对象(没登记时为 null,由外层给出)
type motionView struct {
	Name            string         `json:"name"`
	Submitter       string         `json:"submitter"`
	SubmittedAt     string         `json:"submittedAt"`
	Status          string         `json:"status"`
	StatusLabel     string         `json:"statusLabel"`
	UpdatedAt       *time.Time     `json:"updatedAt"`
	Updates         []motionUpdate `json:"updates"`
	DaysSinceUpdate int            `json:"daysSinceUpdate"`
	Stale           bool           `json:"stale"` // 超过 7 天没有新进度(提醒的同一口径)
}

// motionEnvelope GET/PUT/POST 动议接口统一回包:动议(可能为 null)+ 已作废的动议 + 当前登录人能做什么。
// voided[] 是被改图作废的动议(2026-12-28):motion 为 null 时它是「未提交动议」状态的凭据,
// 重新登记之后也保留,与当前动议同时返回
type motionEnvelope struct {
	Motion *motionView     `json:"motion"`
	Voided []voidedMotion  `json:"voided"`
	Can    map[string]bool `json:"can"`
}

// motionStaleDays 动议超过几天没有新进度要提醒
const motionStaleDays = 7

// motionDaysStale 距最近一次动静过了几天(动议行的 updated_at 随登记 / 修改 / 进度更新)
func motionDaysStale(now time.Time, m motionRow) int {
	t := m.UpdatedAt
	return daysSinceFull(now, &t)
}

// buildMotionView 动议视图(调用方已确认分支是 motion 且项目可见)
func buildMotionView(ctx context.Context, q runner, m motionRow, has bool, c caps, pr *Project) (*motionEnvelope, error) {
	out := &motionEnvelope{Motion: nil, Can: map[string]bool{}}
	voided, err := loadVoidedMotionsTx(ctx, q, pr.ID)
	if err != nil {
		return nil, err
	}
	out.Voided = voided
	// 写权限:PM 一方与管理员;PMO、CTO、其他成员只读
	mayWrite := c.PM || c.Manager || c.Admin
	inPhase := pr.Status == ProjActive && pr.CompletionStatus == ""
	out.Can["edit"] = mayWrite && inPhase
	out.Can["report"] = false
	if has {
		updates, err := loadMotionUpdatesTx(ctx, q, pr.ID)
		if err != nil {
			return nil, err
		}
		last := m.UpdatedAt
		days := motionDaysStale(time.Now(), m)
		out.Motion = &motionView{
			Name: m.Name, Submitter: m.Submitter, SubmittedAt: m.SubmittedAt,
			Status: m.Status, StatusLabel: motionStatusLabel(m.Status),
			UpdatedAt:       &last,
			Updates:         updates,
			DaysSinceUpdate: days,
			Stale:           m.Status != MotionDone && days >= motionStaleDays,
		}
		// done 之后到 PMO 退回之前不能再报(退回后回到优化中,恢复可报)
		out.Can["report"] = mayWrite && inPhase && m.Status != MotionDone
	}
	return out, nil
}

func (s *postgresStore) writeMotion(w http.ResponseWriter, r *http.Request, a *actor, id string) {
	pr, err := getProject(r.Context(), s.db, id, false)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if pr == nil || (a != nil && !joblessSees(a, pr)) {
		writeError(w, http.StatusNotFound, "项目不存在")
		return
	}
	_, val, err := branchStateTx(r.Context(), s.db, pr)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if val != BranchMotion {
		// 非流程优化线的项目没有动议(404,与不存在的接口同一个答案)
		writeError(w, http.StatusNotFound, "这个项目不在流程优化线，没有流程优化动议")
		return
	}
	c := caps{}
	if a != nil {
		if c, err = loadCaps(r.Context(), s.db, id, a); err != nil {
			writeErr(w, r, err)
			return
		}
	}
	m, has, err := loadMotionTx(r.Context(), s.db, id)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	v, err := buildMotionView(r.Context(), s.db, m, has, c, pr)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

// ---- 提交判断 / 改线 ----

// registerBranchRoutes 分支判断与流程优化动议的接口(路径挂在项目下)
func registerBranchRoutes(mux *http.ServeMux, st *postgresStore) {
	mux.HandleFunc("PUT /api/projects/{id}/branch", st.handleDecideBranch)
	mux.HandleFunc("GET /api/projects/{id}/motion", st.handleGetMotion)
	mux.HandleFunc("PUT /api/projects/{id}/motion", st.handlePutMotion)
	mux.HandleFunc("POST /api/projects/{id}/motion/progress", st.handleMotionProgress)
}

// handleDecideBranch PUT /api/projects/{id}/branch —— PM 核实流程图后提交判断(改线 = 再判一次,同一个接口)。
// 请求体 {branch:"custom"|"motion", nodes:[{key,reason}]}:
//   - custom 包含分行自定义节点:至少标了 1 个节点、每个都写了为什么会有它;
//   - motion 不包含:不能带任何已标记的节点(已标记的随判断清掉)。
//
// 提交判断即视为流程图已确认:判断前改过图就另存一版 As-Is 基线,补 chart_confirmed 事件并自此锁定。
// 权限:PM 一方 / PMO 岗位 / 管理员;分析提交之前(还没进 CTO 评估、推进中、待确认)随时可以改线,
// 优化线改转 CTO 要补标节点,转 CTO 线改走优化时已写的原因 / 方案保留在库里不删。
func (s *postgresStore) handleDecideBranch(w http.ResponseWriter, r *http.Request) {
	if _, ok := currentActor(w, r, s); !ok {
		return
	}
	var body struct {
		Branch string             `json:"branch"`
		Nodes  []branchCustomNode `json:"nodes"`
		Note   string             `json:"note"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	body.Note = trimRunes(body.Note, maxIntakeNote)
	if body.Branch != BranchCustom && body.Branch != BranchMotion {
		writeError(w, http.StatusBadRequest, "branch 只能是 custom（包含分行自定义节点）或 motion（不包含）")
		return
	}
	if len(body.Nodes) > maxIntakeNodes {
		writeError(w, http.StatusBadRequest, "一次最多标记 "+itoa(maxIntakeNodes)+" 个节点")
		return
	}
	seen := map[string]bool{}
	nodes := []branchCustomNode{}
	for _, n := range body.Nodes {
		k := strings.TrimSpace(n.Key)
		if k == "" || seen[k] {
			writeError(w, http.StatusBadRequest, "分行自定义节点重复或没有标识，请刷新后重试")
			return
		}
		if !strings.HasPrefix(k, "m:") && !strings.HasPrefix(k, "c:") && !strings.HasPrefix(k, "b:") {
			writeError(w, http.StatusBadRequest, "节点标识不合法（应以 m: / c: / b: 开头）")
			return
		}
		reason := trimRunes(n.Reason, maxIntakeText)
		if body.Branch == BranchCustom && reason == "" {
			writeError(w, http.StatusBadRequest, "每个分行自定义节点都要写一句「为什么会有这个自定义节点」")
			return
		}
		seen[k] = true
		nodes = append(nodes, branchCustomNode{Key: k, Reason: reason})
	}
	if body.Branch == BranchMotion && len(nodes) > 0 {
		writeError(w, http.StatusBadRequest, "判断为「不包含分行自定义节点」时不能带已标记的节点；请把节点清空后提交")
		return
	}
	// custom = 包含分行自定义节点:至少标了 1 个节点(全靠 PM 判断,系统不代劳)
	if body.Branch == BranchCustom && len(nodes) == 0 {
		writeError(w, http.StatusBadRequest, "判断为「包含分行自定义节点」时至少要标出 1 个节点")
		return
	}
	changed := false
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, stages []ProjectStage, a *actor, c caps) error {
		if !mayDecideBranch(c) {
			return noPermission()
		}
		if !pr.ledger() {
			return badRequest("这个项目不走节点台账，没有分支判断")
		}
		if pr.Status != ProjActive {
			return badRequest("项目不在进行中，不能再判断或改线")
		}
		exists, val, err := branchStateTx(ctx, tx, pr)
		if err != nil {
			return err
		}
		// 老流程项目(没有 branch_decided 事件):一切照旧,没有判断这一步
		if !exists {
			return badRequest("这个项目走的是原确认流程，没有分支判断这一步")
		}
		// 分析提交之前才能判断 / 改线:阶段还在进行中(PM 在分析);评估中 / 推进中 / 待确认都不行
		switch {
		case len(stages) == 0 || stages[0].Status == StageInProgress:
		case stages[0].Status == StagePending:
			return badRequest("请先指派项目经理：项目经理到岗后核实流程图并提交判断")
		case stages[0].Status == StageInReview:
			return conflict("分析已提交评估，不能再判断或改线")
		default:
			return conflict("已进入推进中，不能再判断或改线")
		}
		changed = val != ""
		// 当前流程定义成为分析的基准:判断前改过图(与现有基线不一致)就另存一版;没改过就不重复存
		p, err := s.Get(pr.ProcessID)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("流程定义不存在")
		}
		// 定线前要先核对流程图(2026-12-28 核实三小步的第①步):还没核对过、或核对之后图又改过
		// (指纹对不上)都不能定线;已定线项目的改线不再要求重新核对(chartCheckedTx 里恒为已核对)
		checked, err := chartCheckedTx(ctx, tx, pr, p.Steps)
		if err != nil {
			return err
		}
		if !checked {
			return conflict("请先核对流程图：确认这张图没有问题后才能提交判断；核对后改过流程图的要重新核对")
		}
		base, _, err := asIsStepsTx(ctx, tx, pr.ID)
		if err != nil {
			return err
		}
		if !stepsEqual(base, p.Steps) {
			if err := snapshotVersionTx(ctx, tx, pr.ID, p, "as_is", "PM 核实判断时的流程定义（As-Is 基线）", a.ID); err != nil {
				return err
			}
		}
		// 分行自定义节点只保留最新一次判断标记的(改走优化线时清掉;原因 / 方案在节点分析里,不在这里删)
		if _, err := tx.ExecContext(ctx, `DELETE FROM branch_custom_nodes WHERE project_id = $1`, pr.ID); err != nil {
			return err
		}
		for _, n := range nodes {
			if _, err := tx.ExecContext(ctx, `INSERT INTO branch_custom_nodes (project_id, node_key, reason, by, at)
				VALUES ($1, $2, $3, $4, now()) ON CONFLICT (project_id, node_key) DO NOTHING`, pr.ID, n.Key, n.Reason, a.ID); err != nil {
				return err
			}
		}
		// 提交判断即视为流程图已确认:还没确认过的补一条事件,与确认流程图同一套锁定机制
		if done, err := chartConfirmedTx(ctx, tx, pr); err != nil {
			return err
		} else if !done {
			if err := addEventTx(ctx, tx, pr.ID, "process", p.ID, a, eventChartConfirmed, map[string]any{
				"steps": len(p.Steps), "name": p.Name, "note": "提交分支判断，流程图自此锁定", "viaBranch": true,
			}); err != nil {
				return err
			}
		}
		detail := map[string]any{"branch": body.Branch, "note": body.Note, "changed": changed}
		list := []map[string]string{}
		for _, n := range nodes {
			list = append(list, map[string]string{"key": n.Key, "reason": n.Reason})
		}
		detail["nodes"] = list
		if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, eventBranchDecided, detail); err != nil {
			return err
		}
		// 判断走优化线:提醒 PM 去另一个系统提交流程优化动议(改线再判也提醒一次)
		if body.Branch == BranchMotion {
			pms, err := pmSideIDsTx(ctx, tx, pr)
			if err != nil {
				return err
			}
			text := "「" + pr.Name + "」已判断走流程优化线：请到流程优化系统提交流程优化动议，并回到这里登记"
			return notifyManyTx(ctx, tx, pms, "branch_decided", pr.ID, "", "", text, "branch_motion:"+pr.ID+":"+timeNowKey())
		}
		return nil
	}) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "branch": body.Branch})
}

// ---- 流程优化动议 ----

// handleGetMotion GET /api/projects/{id}/motion —— 动议与进度;非流程优化线的项目 404
func (s *postgresStore) handleGetMotion(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	s.writeMotion(w, r, a, pathID(r))
}

// handlePutMotion PUT /api/projects/{id}/motion —— 登记(或修改)动议基本信息:名称、提交人、提交日期。
// 一条流程只有一个动议;提交人是文本(外部系统的人手填,也可以填系统内用户名)。
// 写权限:PM 一方与管理员。body 与 GET 同构返回。
func (s *postgresStore) handlePutMotion(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, s)
	if !ok {
		return
	}
	var body struct {
		Name        string `json:"name"`
		Submitter   string `json:"submitter"`
		SubmittedAt string `json:"submittedAt"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	body.Submitter = strings.TrimSpace(body.Submitter)
	if body.Name == "" || body.Submitter == "" {
		writeError(w, http.StatusBadRequest, "动议名称与提交人都要填")
		return
	}
	if len(body.Name) > 200 {
		writeError(w, http.StatusBadRequest, "动议名称太长（最多 200 字）")
		return
	}
	if !validDate(body.SubmittedAt) {
		writeError(w, http.StatusBadRequest, "提交日期格式应为 YYYY-MM-DD")
		return
	}
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, _ []ProjectStage, a *actor, c caps) error {
		if !(c.PM || c.Manager || c.Admin) {
			return noPermission()
		}
		_, val, err := branchStateTx(ctx, tx, pr)
		if err != nil {
			return err
		}
		if val != BranchMotion {
			return badRequest("这个项目不在流程优化线，没有流程优化动议")
		}
		if pr.Status != ProjActive || pr.CompletionStatus != "" {
			return badRequest("项目不在流程优化阶段，动议基本信息不能再改")
		}
		_, has, err := loadMotionTx(ctx, tx, pr.ID)
		if err != nil {
			return err
		}
		if has {
			if _, err := tx.ExecContext(ctx, `UPDATE project_motions SET name = $2, submitter = $3,
				submitted_at = NULLIF($4,'')::date, updated_at = now() WHERE project_id = $1`,
				pr.ID, body.Name, body.Submitter, body.SubmittedAt); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, `INSERT INTO project_motions (project_id, name, submitter, submitted_at, status, created_by, created_at, updated_at)
				VALUES ($1, $2, $3, NULLIF($4,'')::date, $5, $6, now(), now())`,
				pr.ID, body.Name, body.Submitter, body.SubmittedAt, MotionSubmitted, a.ID); err != nil {
				return err
			}
		}
		return addEventTx(ctx, tx, pr.ID, "intake", "", a, eventMotionRegistered, map[string]any{
			"name": body.Name, "submitter": body.Submitter, "submittedAt": body.SubmittedAt,
			"updated": has, "status": MotionSubmitted,
		})
	}) {
		return
	}
	s.writeMotion(w, r, a, pathID(r))
}

// handleMotionProgress POST /api/projects/{id}/motion/progress —— 在动议上追加一条进度:
// {status, note}(note 可空)。三种状态:submitted 已提交 / in_progress 优化中 / done 已完成。
// done 之后到 PMO 退回之前不能再报;报「已完成」后流程自动进入「待 PMO 确认」并通知 PMO。
func (s *postgresStore) handleMotionProgress(w http.ResponseWriter, r *http.Request) {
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
	body.Note = trimRunes(body.Note, maxIntakeNote)
	if !validMotions[body.Status] {
		writeError(w, http.StatusBadRequest, "动议状态只能是已提交、优化中或已完成")
		return
	}
	if !s.inProjectLock(w, r, pathID(r), func(ctx context.Context, tx *sql.Tx, pr *Project, _ []ProjectStage, a *actor, c caps) error {
		if !(c.PM || c.Manager || c.Admin) {
			return noPermission()
		}
		_, val, err := branchStateTx(ctx, tx, pr)
		if err != nil {
			return err
		}
		if val != BranchMotion {
			return badRequest("这个项目不在流程优化线，没有流程优化动议")
		}
		if pr.Status != ProjActive {
			return badRequest("项目不在进行中，不能上报动议进度")
		}
		if pr.CompletionStatus != "" {
			return badRequest("已进入待项目管理办公室确认，动议不能再上报；请等确认结论或退回")
		}
		m, has, err := loadMotionTx(ctx, tx, pr.ID)
		if err != nil {
			return err
		}
		if !has {
			return badRequest("还没有登记流程优化动议，请先登记再上报进度")
		}
		// done 之后到 PMO 退回之前不能再报
		if m.Status == MotionDone {
			return conflict("动议已上报「已完成」，等项目管理办公室确认；如需继续上报请等退回")
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO motion_updates (id, project_id, status, note, at, by)
			VALUES ($1, $2, $3, $4, now(), $5)`, newID(), pr.ID, body.Status, body.Note, a.ID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE project_motions SET status = $2, updated_at = now() WHERE project_id = $1`,
			pr.ID, body.Status); err != nil {
			return err
		}
		if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, eventMotionProgress, map[string]any{
			"status": body.Status, "statusLabel": motionStatusLabel(body.Status), "note": body.Note,
		}); err != nil {
			return err
		}
		// 动议上报「已完成」:流程自动进入「待 PMO 确认」,通知并入现有「待 PMO 最终确认」
		if body.Status == MotionDone {
			if err := motionAutoConfirmTx(ctx, tx, pr, a); err != nil {
				return err
			}
		}
		return nil
	}) {
		return
	}
	s.writeMotion(w, r, a, pathID(r))
}

// motionAutoConfirmTx 动议完成后自动进入「待 PMO 确认」:与台账全部节点处理完的自动确认同一套机制
// (completion_status = pending + ledger_confirm_pending 事件),PMO 通过即完成、退回则动议回到优化中。
func motionAutoConfirmTx(ctx context.Context, tx *sql.Tx, pr *Project, a *actor) error {
	if pr.CompletionStatus != "" {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `UPDATE projects SET completion_status = $2, completion_requested_at = now(),
		completion_requested_by = '', completion_note = '流程优化动议已完成，系统自动提交最终确认', updated_at = now(), version = version + 1
		WHERE id = $1`, pr.ID, CompletionPending); err != nil {
		return err
	}
	if err := addEventTx(ctx, tx, pr.ID, "project", "", a, "ledger_confirm_pending", map[string]any{
		"auto": true, "motion": true, "note": "流程优化动议已完成",
	}); err != nil {
		return err
	}
	pmos, err := usersWithJobTx(ctx, tx, RoleViewer)
	if err != nil {
		return err
	}
	// 最终确认的待办只发 PMO 岗位(管理员不因为身份被当成经办人,与台账同一口径)
	return notifyManyTx(ctx, tx, userIDs(pmos), "ledger_confirm_pending", pr.ID, "", "",
		"「"+pr.Name+"」的流程优化动议已完成，请你最终确认", "ledger_confirm_pending:"+pr.ID)
}

// motionVoidReason 改图作废动议的固定原因(事件 detail 与归档记录、通知共用)
const motionVoidReason = "修改了流程图"

// voidMotionTx 作废项目当前未作废的动议(2026-12-28:PM 修改流程图,原动议作废、流程回到「未提交动议」)。
// 记录保留、可追溯:整条动议先归档到 motion_voided(重新登记后仍能在 GET /motion 的 voided[] 里看到),
// project_motions 的行随之删除——重新登记(PUT /motion)即新建一行;事件 motion_voided 带上作废原因。
// 没有登记过动议(或已作废)时是空操作;「7 天没登记动议」的提醒照常适用(动议不在即按未登记算)。
// 调用方保证项目不在待 PMO 确认(那时动议线连图都不能改)。
func voidMotionTx(ctx context.Context, tx *sql.Tx, pr *Project, a *actor) error {
	m, has, err := loadMotionTx(ctx, tx, pr.ID)
	if err != nil || !has {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO motion_voided (id, project_id, name, submitter, submitted_at, status, created_at, reason, voided_at, voided_by)
		VALUES ($1, $2, $3, $4, NULLIF($5,'')::date, $6, $7, $8, now(), $9)`,
		newID(), pr.ID, m.Name, m.Submitter, m.SubmittedAt, m.Status, m.CreatedAt, motionVoidReason, a.ID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM project_motions WHERE project_id = $1`, pr.ID); err != nil {
		return err
	}
	if err := addEventTx(ctx, tx, pr.ID, "intake", "", a, eventMotionVoided, map[string]any{
		"reason": motionVoidReason,
		"motion": map[string]any{"name": m.Name, "submitter": m.Submitter, "submittedAt": m.SubmittedAt, "status": m.Status},
	}); err != nil {
		return err
	}
	pms, err := pmSideIDsTx(ctx, tx, pr)
	if err != nil {
		return err
	}
	return notifyManyTx(ctx, tx, pms, eventMotionVoided, pr.ID, "", "",
		"「"+pr.Name+"」的流程图已修改，原流程优化动议已作废：请重新登记动议后才能继续上报进度",
		"motion_voided:"+pr.ID+":"+timeNowKey())
}

// ---- 启动补齐(幂等) ----

// branchMigrationReason 迁移评估中项目时给分行自定义节点自动填的原因(2026-12-28 用户定的:
// 必填一句,不留给经理补)
const branchMigrationReason = "原方案选择分行实施"

// backfillBranchFlow 启动时把还停在「核实与分析段」的存量台账项目切到新流程(幂等,放在 backfillChartConfirmed 旁):
// 第一阶段 pending / in_progress、项目进行中、没有完成申请的,写一条 branch 为空的 branch_decided 切换标记
// ——此后它们就是新流程项目:待 PM 核实并提交判断,判断之前流程图照样能改(存量补记的 chart_confirmed
// 不作为锁),已写过的原因 / 方案原样保留。
// 2026-12-28 用户改的口径:第一阶段 in_review(已提交首席技术官评估)的老流程项目不再一律跳过——
//   - 有节点选了「分行实施」的,整体迁到新流程的「转科技经办」线(见 migrateReviewingToCustomTx):
//     评估不重来,首席技术官接着原来那一轮评;
//   - 没有任何分行节点的,同样切到新流程但回到「核实」(见 migrateReviewingBackToVerifyTx):
//     撤回这一轮评估,等经理走三小步重新判断。
//
// 不打扰的照老流程走完:completion_status 非空、第一阶段已 approved、current_stage > 1、项目状态不是
// 进行中。非台账(七阶段)项目完全不动。已判断(或已迁移)过的项目不会重复处理——有 branch_decided
// 事件即跳过,这也是幂等的根据。
func (s *postgresStore) backfillBranchFlow(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `SELECT pr.id, pr.template FROM projects pr
		WHERE pr.status = 'active' AND pr.current_stage = 1 AND COALESCE(pr.completion_status, '') = ''
		  AND EXISTS (SELECT 1 FROM project_stages ps WHERE ps.project_id = pr.id AND ps.seq = 1 AND ps.status IN ('pending','in_progress','in_review'))
		  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.project_id = pr.id AND e.kind = '`+eventBranchDecided+`')
		ORDER BY pr.id`)
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		var raw []byte
		if err := rows.Scan(&id, &raw); err != nil {
			rows.Close()
			return err
		}
		// 只切台账模式;单阶段但标识不是 intake 的模板不算
		if ledgerMode(parseTemplate(raw)) {
			ids = append(ids, id)
		}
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
			if !pr.ledger() || pr.Status != ProjActive || pr.CompletionStatus != "" {
				return nil
			}
			if exists, _, err := branchStateTx(ctx, tx, pr); err != nil || exists {
				return err
			}
			// 第一阶段的状态决定走哪条口径(pending / in_progress 是普通切换;in_review 是评估中迁移)
			st, err := ledgerStageStatusTx(ctx, tx, pr)
			if err != nil {
				return err
			}
			switch st {
			case StageInReview:
				return migrateReviewingTx(ctx, tx, pr)
			case StagePending, StageInProgress:
				return addEventTx(ctx, tx, pr.ID, "project", "", nil, eventBranchDecided, map[string]any{
					"branch": "", "backfill": true,
					"note": "存量项目切换到新流程：待项目经理核实流程图并提交分支判断",
				})
			}
			return nil // 已通过 / 已跳过等:不碰(外层查询已滤掉,这里防御)
		})
		if err != nil {
			slog.Warn("存量项目切换新流程失败,已跳过", "project", id, "err", err)
			continue
		}
		n++
	}
	if n > 0 {
		slog.Info("已把停在核实与分析段的存量台账项目切到新流程", "count", n)
	}
	return nil
}

// migrateReviewingTx 已提交首席技术官评估(第一阶段 in_review)的存量台账项目切新流程(2026-12-28 用户定的口径)。
// 按分析里选过的实施方式分两条:有节点选了「分行实施」的迁「转科技经办」线(custom),评估不重来;
// 没有任何分行节点的回到「核实」,撤回评估、经理重新判断。调用方已持有项目行锁并确认:台账模式、
// 进行中、无完成申请、还没有 branch_decided 事件。
func migrateReviewingTx(ctx context.Context, tx *sql.Tx, pr *Project) error {
	asIs, _, err := asIsStepsTx(ctx, tx, pr.ID)
	if err != nil {
		return err
	}
	diag := Diagnose(asIs)
	merged, err := loadNodePlansTx(ctx, tx, pr.ID)
	if err != nil {
		return err
	}
	// 选了分行实施的节点(诊断顺序去重):有 → custom;没有 → 回核实
	if keys := branchNodeKeys(diag, merged); len(keys) > 0 {
		return migrateReviewingToCustomTx(ctx, tx, pr, diag, keys)
	}
	return migrateReviewingBackToVerifyTx(ctx, tx, pr)
}

// migrateReviewingToCustomTx 口径 1:整体迁「转科技经办」线。评估不重来——评审单、评审人已写的
// 逐节点结论都留在原轮次上(新旧评审规则一致:台账模式的 CTO 评估都是「CTO 或签」,评审人仍是 CTO 岗位,
// 见 reviewRulesAt;custom 的可行性结论范围是全部问题节点,比老流程按分行实施选的范围大,
// 缺的结论首席技术官在原轮次上补,写过的结论不作废)。具体做三件事:
//   - 选过分行实施的节点登记为分行自定义标记,原因固定「原方案选择分行实施」;
//   - 全部问题节点的实施方式统一改成按分行(新流程不允许总行;读取侧 custom 本来就强制分行,
//     这里把库里的值一并改掉,导出与视图口径一致),原因 / 方案 / 结束日原样保留;
//   - 写 branch_decided(custom)+ 迁移标记,流程图补记已确认(老项目分析前确认过,这里防御补记)。
func migrateReviewingToCustomTx(ctx context.Context, tx *sql.Tx, pr *Project, d Diagnosis, branchKeys []string) error {
	for _, key := range branchKeys {
		if _, err := tx.ExecContext(ctx, `INSERT INTO branch_custom_nodes (project_id, node_key, reason, by, at)
			VALUES ($1, $2, $3, '', now()) ON CONFLICT (project_id, node_key) DO NOTHING`, pr.ID, key, branchMigrationReason); err != nil {
			return err
		}
	}
	all := problemNodeRefs(d)
	implKeys := make([]string, 0, len(all))
	list := make([]map[string]string, 0, len(branchKeys))
	for _, key := range branchKeys {
		list = append(list, map[string]string{"key": key, "reason": branchMigrationReason})
	}
	for _, ref := range all {
		implKeys = append(implKeys, ref.Key)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE intake_node_plans SET impl = 'branch', updated_by = '', updated_at = now()
		WHERE project_id = $1 AND node_key = ANY($2) AND COALESCE(impl,'') <> 'branch'`, pr.ID, implKeys); err != nil {
		return err
	}
	// 提交判断即视为流程图已确认:迁移同此口径,确认事件缺了就补一条(与判断补记的同一套锁定机制)
	if done, err := chartConfirmedTx(ctx, tx, pr); err != nil {
		return err
	} else if !done {
		if err := addEventTx(ctx, tx, pr.ID, "process", pr.ProcessID, nil, eventChartConfirmed, map[string]any{
			"note": "存量评估中项目迁移：分析已提交，流程图视为已核对", "backfill": true,
		}); err != nil {
			return err
		}
	}
	if err := addEventTx(ctx, tx, pr.ID, "project", "", nil, eventBranchDecided, map[string]any{
		"branch": BranchCustom, "backfill": true, "migrated": true, "from": "review",
		"note":  "存量评估中项目迁移：原分析选了分行实施，整条按分行转科技经办线，首席技术官接着原评估继续",
		"nodes": list,
	}); err != nil {
		return err
	}
	pms, err := pmSideIDsTx(ctx, tx, pr)
	if err != nil {
		return err
	}
	return notifyManyTx(ctx, tx, pms, eventBranchDecided, pr.ID, "", "",
		"「"+pr.Name+"」已迁到新流程转科技经办线：分析原样保留，首席技术官接着原评估继续", "branch_migrated:"+pr.ID)
}

// migrateReviewingBackToVerifyTx 口径 3:已提交评估但没有任何分行节点——切到新流程,回到「核实」:
// 撤回在途的评估(评审人名单里的人收到撤回通知),阶段回到进行中,等经理走 核对 → 标节点 → 定线
// 三小步重新判断;之后再提交评估是新的一轮。已写的原因 / 方案 / 结束日原样保留。
func migrateReviewingBackToVerifyTx(ctx context.Context, tx *sql.Tx, pr *Project) error {
	rows, err := tx.QueryContext(ctx, `SELECT id, round FROM gate_reviews
		WHERE project_id = $1 AND stage_seq = $2 AND status = 'pending'`, pr.ID, pr.CurrentStage)
	if err != nil {
		return err
	}
	var pendings []struct {
		id    string
		round int
	}
	for rows.Next() {
		var x struct {
			id    string
			round int
		}
		if err := rows.Scan(&x.id, &x.round); err != nil {
			rows.Close()
			return err
		}
		pendings = append(pendings, x)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, rv := range pendings {
		if _, err := tx.ExecContext(ctx, `UPDATE gate_reviews SET status = 'withdrawn', decided_at = now() WHERE id = $1`, rv.id); err != nil {
			return err
		}
		if err := addEventTx(ctx, tx, pr.ID, "review", rv.id, nil, "review_withdrawn", map[string]any{
			"stage": pr.CurrentStage, "stageName": pr.stageName(pr.CurrentStage), "round": rv.round,
			"intake": pr.intakeReview(pr.CurrentStage), "migrated": true,
			"note": "存量项目迁移到新流程：回到核实重新判断，这一轮评估撤回",
		}); err != nil {
			return err
		}
		reviewers, err := reviewerUserIDsTx(ctx, tx, rv.id)
		if err != nil {
			return err
		}
		if err := notifyManyTx(ctx, tx, reviewers, "review_withdrawn", pr.ID, "", rv.id,
			"「"+pr.Name+"」已迁到新流程，第 "+itoa(rv.round)+" 轮评估撤回：待项目经理重新判断后再提请评估", "review_migrated:"+rv.id); err != nil {
			return err
		}
	}
	if err := setStageStatusTx(ctx, tx, pr.ID, pr.CurrentStage, StageInProgress); err != nil {
		return err
	}
	if err := addEventTx(ctx, tx, pr.ID, "project", "", nil, eventBranchDecided, map[string]any{
		"branch": "", "backfill": true, "migrated": true, "from": "review",
		"note": "存量评估中项目迁移：切到新流程，回到核实，待项目经理核对流程图并重新提交判断",
	}); err != nil {
		return err
	}
	pms, err := pmSideIDsTx(ctx, tx, pr)
	if err != nil {
		return err
	}
	return notifyManyTx(ctx, tx, pms, eventBranchDecided, pr.ID, "", "",
		"「"+pr.Name+"」已切到新流程：原评估已撤回，请项目经理重新核实流程图并提交判断", "branch_migrated:"+pr.ID)
}

// ---- 每日提醒:动议 7 天没有新进度 ----

// scanMotionStale 流程优化线的两条提醒(之后每天一次;动议完成后停止):
//   - 已判断走优化线但 7 天还没登记动议:提醒 PM 一方(起点 = 判断那天);
//   - 动议登记了但 7 天没有新进度:同样提醒 PM 一方。
func scanMotionStale(ctx context.Context, st *postgresStore) error {
	rows, err := st.db.QueryContext(ctx, `SELECT pr.id, pr.name, pr.manager_id,
		m.status, m.updated_at,
		(SELECT max(created_at) FROM events e WHERE e.project_id = pr.id AND e.kind = '`+eventBranchDecided+`' AND e.detail->>'branch' = '`+BranchMotion+`')
		FROM projects pr LEFT JOIN project_motions m ON m.project_id = pr.id
		WHERE pr.status = 'active' AND COALESCE(pr.completion_status, '') = ''
		  AND EXISTS (SELECT 1 FROM events e WHERE e.project_id = pr.id AND e.kind = '`+eventBranchDecided+`' AND e.detail->>'branch' = '`+BranchMotion+`')`)
	if err != nil {
		return err
	}
	type row struct {
		pid, pname, manager string
		status              sql.NullString
		updatedAt           sql.NullTime
		decidedAt           sql.NullTime
	}
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.pid, &x.pname, &x.manager, &x.status, &x.updatedAt, &x.decidedAt); err != nil {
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
		// 动议已完成:不再提醒(动议完成即自动进待 PMO 确认,项目离开优化段后也进不了这份清单)
		if x.status.Valid && x.status.String == MotionDone {
			continue
		}
		var text string
		if !x.status.Valid {
			// 还没登记动议:从判断那天算起
			if !x.decidedAt.Valid {
				continue
			}
			t := x.decidedAt.Time
			days := daysSinceFull(now, &t)
			if days < motionStaleDays {
				continue
			}
			text = "「" + x.pname + "」已判断走流程优化线 " + itoa(days) + " 天，还没有登记流程优化动议，请到流程优化系统提交"
		} else {
			t := x.updatedAt.Time
			days := daysSinceFull(now, &t)
			if days < motionStaleDays {
				continue
			}
			text = "「" + x.pname + "」的流程优化动议已经 " + itoa(days) + " 天没有新进度，请上报"
		}
		err := st.withTx(ctx, func(tx *sql.Tx) error {
			pr, err := getProject(ctx, tx, x.pid, false)
			if err != nil || pr == nil {
				return err
			}
			pms, err := pmSideIDsTx(ctx, tx, pr)
			if err != nil {
				return err
			}
			// 幂等键带上场景:没登记动议与没有新进度是两回事,同一天先后出现都各提醒一次
			scene := "progress"
			if !x.status.Valid {
				scene = "noreg"
			}
			return notifyManyTx(ctx, tx, pms, "motion_stale", x.pid, "", "",
				text, "motion_stale:"+x.pid+":"+scene+":"+todayKey())
		})
		if err != nil {
			return err
		}
	}
	return nil
}

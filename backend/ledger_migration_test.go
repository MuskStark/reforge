package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

// 存量项目迁到节点台账(2026-12-17):升级前按旧七阶段默认立项、还停在「已指派 PM、没往下做」的项目,
// 启动时自动换成单阶段台账模板继续走。逐状态覆盖:待指派 / 已初析待指派 / 已指派 PM 分析中
// (含原因、交由、评论、自定义工作项、后面阶段的必交付物)/ 在评审中 / 已过 G1 停在阶段 2 / 已完成 /
// 已搁置 / 定制模板,加上一个被人为制造外键冲突的项目;断言该迁的迁、不该迁的一字不动、重复执行幂等、
// 迁过去的项目按台账流程走得通。只迁移的判定与内容见 store_project.go 的 MigrateProjectsToLedger。

func TestMigrateLegacyProjectsToLedger(t *testing.T) {
	e := newTestEnv(t)
	ctx := context.Background()
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	_, bhID := e.createUser(admin, "王经办", RoleHandler)

	// 全部旧项目都在旧七阶段默认模板下立出
	e.useLegacyTemplates(admin)

	triage := func(pid string) {
		e.t.Helper()
		e.must(pmo, "PUT", "/api/projects/"+pid+"/intake/triage", map[string]any{
			"value": "高", "complexity": "中", "priority": "high", "conclusion": "存量分析",
			"completeness": Complete, "done": true,
		})
	}
	// 用管理员指派:己 / 庚两条没有做初级分析,管理员可以越过这道门槛直接指派(PMO 要先初析)
	addPM := func(pid string) {
		e.t.Helper()
		e.must(admin, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	}
	submit := func(name string) string {
		e.t.Helper()
		e.must(admin, "POST", "/api/processes", processPayload(name))
		return e.projectByName(admin, name)
	}
	hasKindIn := func(pid, kind string) bool {
		e.t.Helper()
		_, events := e.list(admin, "/api/projects/"+pid+"/events")
		return hasKind(events, kind)
	}

	// 甲:待指派(阶段 1 pending,没初析没 PM)
	pidPending := submit("迁移甲·待指派")

	// 乙:已初析、待指派
	pidTriaged := submit("迁移乙·已初析")
	triage(pidTriaged)

	// 丙:已指派 PM、PM 分析中——已写一条原因、一个节点交由 BH、一条项目评论、一个自定义工作项,
	// 后面阶段模板生成的必交付物还在
	pidAdvanced := submit("迁移丙·分析中")
	triage(pidAdvanced)
	addPM(pidAdvanced)
	e.must(pm, "PUT", "/api/projects/"+pidAdvanced+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})
	base3 := "/api/projects/" + pidAdvanced
	v := e.intake(pm, pidAdvanced)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string) // 纸质归档(线下)
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string) // 合同会签(线上,不支持移动端)
	e.must(pm, "PUT", base3+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "存量项目里已写好的原因"},
	}})
	e.must(pm, "PUT", base3+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": mobKey, "line": LineMobile, "assigneeId": bhID},
	}})
	e.must(pm, "POST", base3+"/comments", map[string]any{"body": "迁移前的项目评论"})
	e.must(pm, "POST", base3+"/items", map[string]any{"title": "自定义工作项", "stageSeq": 1})
	_, items3 := e.list(pm, base3+"/items")
	sawStage2Required := false
	for _, raw := range items3 {
		it := raw.(map[string]any)
		if it["required"] == true && dig(it, "stageSeq") == float64(2) {
			sawStage2Required = true
		}
	}
	if !sawStage2Required {
		t.Fatalf("迁移前后面阶段的必交付物应存在: %+v", items3)
	}

	// 冲突项目:同样停在分析中,但给后面阶段的必交付物挂一条评论——外键冲突,迁移应跳过它
	pidConflict := submit("迁移冲突·分析中")
	triage(pidConflict)
	addPM(pidConflict)
	var deliverableID string
	if err := e.st.db.QueryRow(`SELECT id FROM work_items WHERE project_id = $1 AND stage_seq = 2 AND required LIMIT 1`, pidConflict).Scan(&deliverableID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.db.Exec(`INSERT INTO comments (id, project_id, item_id, kind, body, author_id, created_at)
		VALUES ($1, $2, $3, 'comment', '挂在模板交付物上的评论', $4, now())`,
		newID(), pidConflict, deliverableID, pmID); err != nil {
		t.Fatal(err)
	}

	// 丁:在评审中(阶段 in_review)
	pidReviewing := submit("迁移丁·评审中")
	triage(pidReviewing)
	addPM(pidReviewing)
	e.fillIntake(pm, pidReviewing)
	e.submit(pm, pidReviewing, "请评审")
	got(t, e.project(pm, pidReviewing), "stages", "0", "status", StageInReview)

	// 戊:已过 G1、停在阶段 2
	pidPassed := submit("迁移戊·已过G1")
	triage(pidPassed)
	addPM(pidPassed)
	e.fillIntake(pm, pidPassed)
	rid, _ := e.submit(pm, pidPassed, "请评审")
	e.approveIntake(cto, pidPassed, rid)
	e.finalIntake(admin, pidPassed, FinalPassed, "")
	got(t, e.project(pm, pidPassed), "currentStage", float64(2))

	// 己:已完成
	pidDone := submit("迁移己·已完成")
	addPM(pidDone)
	e.must(admin, "POST", "/api/projects/"+pidDone+"/status", map[string]any{"status": ProjDone})
	got(t, e.project(admin, pidDone), "status", ProjDone)

	// 庚:已搁置
	pidHeld := submit("迁移庚·已搁置")
	addPM(pidHeld)
	e.must(admin, "POST", "/api/projects/"+pidHeld+"/status", map[string]any{"status": ProjOnHold, "note": "等预算"})
	got(t, e.project(admin, pidHeld), "status", ProjOnHold)

	// 辛:管理员定制过的模板立的项目(第一阶段改了名)——快照与旧内置默认不一致,不迁
	rawTpl, _ := json.Marshal(legacyDefaultStageTemplates())
	var customized []any
	if err := json.Unmarshal(rawTpl, &customized); err != nil {
		t.Fatal(err)
	}
	customized[0].(map[string]any)["name"] = "立项分析(定制)"
	e.mustArray(admin, "PUT", "/api/admin/stage-templates", map[string]any{"templates": customized})
	pidCustom := submit("迁移辛·定制模板")
	// 恢复旧默认模板(后续不再立新项目,恢复只为干净)
	e.useLegacyTemplates(admin)

	// ---- 执行迁移:只有 甲 / 乙 / 丙 迁;冲突项目外键失败跳过 ----
	n, err := e.st.MigrateProjectsToLedger(ctx)
	if err != nil {
		t.Fatalf("迁移失败: %v", err)
	}
	if n != 3 {
		t.Fatalf("应迁移 3 个项目(甲乙丙),得到 %d", n)
	}

	// ---- 该迁的:模板单阶段、阶段表只剩一行且无关卡、事件写入、/ledger 可用 ----
	for _, tc := range []struct {
		pid       string
		stageStat string
	}{{pidPending, StagePending}, {pidTriaged, StagePending}, {pidAdvanced, StageInProgress}} {
		proj := e.project(admin, tc.pid)
		if n := len(dig(proj, "stages").([]any)); n != 1 {
			t.Fatalf("%s 迁移后应只剩 1 个阶段,得到 %d", tc.pid, n)
		}
		got(t, proj, "stages", "0", "key", keyIntake)
		got(t, proj, "stages", "0", "name", "分析定责")
		got(t, proj, "stages", "0", "gate", "")
		got(t, proj, "stages", "0", "status", tc.stageStat)
		if !hasKindIn(tc.pid, "project_migrated_to_ledger") {
			t.Fatalf("%s 应有迁移事件", tc.pid)
		}
		lv := e.ledgerOf(admin, tc.pid)
		got(t, lv, "phase", "intake")
	}

	// ---- 丙:triage、成员、原因、交由、评论、自定义工作项都在;后面阶段的必交付物没了 ----
	proj := e.project(pm, pidAdvanced)
	got(t, proj, "intake", "triageDone", true)
	members := proj["members"].([]any)
	roles := map[string]bool{}
	for _, raw := range members {
		roles[dig(raw, "role").(string)] = true
	}
	if !roles[RolePM] || !roles[RoleHandler] {
		t.Fatalf("迁移后成员应保留: %+v", members)
	}
	_, comments3 := e.list(pm, base3+"/comments")
	foundComment := false
	for _, raw := range comments3 {
		if c := raw.(map[string]any); c["body"] == "迁移前的项目评论" {
			foundComment = true
		}
	}
	if !foundComment {
		t.Fatalf("迁移后评论应保留: %+v", comments3)
	}
	_, items3 = e.list(pm, base3+"/items")
	sawCustom, sawStage1Required := false, false
	for _, raw := range items3 {
		it := raw.(map[string]any)
		if it["title"] == "自定义工作项" {
			sawCustom = true
		}
		if it["required"] == true && dig(it, "stageSeq") == float64(1) {
			sawStage1Required = true // 第一阶段(现「分析定责」)的必交付物保留
		}
		if it["required"] == true && dig(it, "stageSeq").(float64) > 1 {
			t.Fatalf("后面阶段未动过的必交付物应删掉: %+v", it)
		}
	}
	if !sawCustom || !sawStage1Required {
		t.Fatalf("自定义工作项与第一阶段必交付物应保留: %+v", items3)
	}
	v = e.intake(pm, pidAdvanced)
	got(t, v, "lines", "0", "nodes", "0", "reason", "存量项目里已写好的原因")
	got(t, v, "lines", "2", "nodes", "0", "assigneeId", bhID)
	// 不互通节点的原因按台账新规则成为缺项(预期,不补数据);原因从全齐变回不齐只差这两条
	got(t, v, "analysisStep", "reason")
	got(t, v, "reasonsLeft", float64(2))

	// ---- 不该迁的:/ledger 仍 404,字段一字不变 ----
	unchanged := func(pid string) {
		e.t.Helper()
		e.fail(admin, "GET", "/api/projects/"+pid+"/ledger", nil, 404, "台账")
	}
	e.fail(admin, "GET", "/api/projects/"+pidConflict+"/ledger", nil, 404, "台账")
	if n := len(dig(e.project(admin, pidConflict), "stages").([]any)); n != 7 {
		t.Fatalf("冲突项目应保持 7 阶段: %d", n)
	}
	got(t, e.project(admin, pidConflict), "stages", "0", "status", StageInProgress)
	_, conflictComments := e.list(admin, "/api/projects/"+pidConflict+"/comments")
	foundConflictComment := false
	for _, raw := range conflictComments {
		if c := raw.(map[string]any); c["body"] == "挂在模板交付物上的评论" {
			foundConflictComment = true
		}
	}
	if !foundConflictComment {
		t.Fatalf("冲突项目的评论应原样保留: %+v", conflictComments)
	}
	unchanged(pidReviewing)
	got(t, e.project(admin, pidReviewing), "stages", "0", "status", StageInReview)
	unchanged(pidPassed)
	got(t, e.project(admin, pidPassed), "currentStage", float64(2))
	if n := len(dig(e.project(admin, pidPassed), "stages").([]any)); n != 7 {
		t.Fatalf("已过 G1 的项目应保持 7 阶段: %d", n)
	}
	unchanged(pidDone)
	got(t, e.project(admin, pidDone), "status", ProjDone)
	if n := len(dig(e.project(admin, pidDone), "stages").([]any)); n != 7 {
		t.Fatalf("已完成的项目应保持 7 阶段: %d", n)
	}
	unchanged(pidHeld)
	got(t, e.project(admin, pidHeld), "status", ProjOnHold)
	unchanged(pidCustom)
	customProj := e.project(admin, pidCustom)
	if n := len(dig(customProj, "stages").([]any)); n != 7 {
		t.Fatalf("定制模板的项目应保持 7 阶段: %d", n)
	}
	got(t, customProj, "stages", "0", "name", "立项分析(定制)")

	// ---- 幂等:再跑一次没有任何变化 ----
	n2, err := e.st.MigrateProjectsToLedger(ctx)
	if err != nil || n2 != 0 {
		t.Fatalf("重复迁移应不再迁移任何项目: n=%d err=%v", n2, err)
	}
	var eventCount int
	if err := e.st.db.QueryRow(`SELECT count(*) FROM events WHERE project_id = $1 AND kind = 'project_migrated_to_ledger'`, pidAdvanced).Scan(&eventCount); err != nil {
		t.Fatal(err)
	}
	if eventCount != 1 {
		t.Fatalf("迁移事件应只有一条,得到 %d", eventCount)
	}

	// 迁过去的项目继续走台账流程:原因(不互通也要)→ 实施方案 → 提交起 CTO 评估(它不是关卡)→ 通过 → 推进中
	e.fillLedgerTravel(pm, pidAdvanced, time.Now().AddDate(0, 0, 30).Format("2006-01-02"))
	v = e.intake(pm, pidAdvanced)
	got(t, v, "analysisStep", "plan")
	got(t, v, "reasonsLeft", float64(0))
	rv := e.must(pm, "POST", base3+"/reviews", map[string]any{"summary": "迁移后按台账提交", "wantCto": false})
	if rv["skipped"] == true || rv["id"] == "" {
		t.Fatalf("有不互通节点的流程应起 CTO 评估: %+v", rv)
	}
	got(t, e.must(cto, "POST", "/api/reviews/"+rv["id"].(string)+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": "可行", "nodeAnalyses": e.nodeConclusions(cto, pidAdvanced),
	}), "status", ReviewApproved)
	got(t, e.project(pm, pidAdvanced), "intake", "phase", PhaseRunning)
	got(t, e.ledgerOf(pm, pidAdvanced), "phase", "running")
}

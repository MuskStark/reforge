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
	bhToken, bhID := e.createUser(admin, "王经办", RoleHandler)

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

	// 挂了评论的项目:同样停在分析中,但给后面阶段的一条必交付物挂了评论——迁移不能因此失败,
	// 那条交付物留着(评论不删),其余没动过的必交付物照删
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

	// ---- 执行迁移(全量):还停在第一阶段的旧模板项目全迁——在途的 甲乙丙丁、挂了评论的、已完成 / 已搁置的;
	// 只有已进到后面阶段的(戊)和定制过模板的(辛)不动 ----
	n, err := e.st.MigrateProjectsToLedger(ctx)
	if err != nil {
		t.Fatalf("迁移失败: %v", err)
	}
	if n != 7 {
		t.Fatalf("应迁移 7 个项目(甲乙丙丁 + 挂评论的 + 己庚),得到 %d", n)
	}

	// ---- 该迁的:模板单阶段、阶段表只剩一行且无关卡、事件写入、/ledger 可用 ----
	for _, tc := range []struct {
		pid       string
		stageStat string
		phase     string
	}{
		{pidPending, StagePending, "intake"}, {pidTriaged, StagePending, "intake"}, {pidAdvanced, StageInProgress, "intake"},
		{pidConflict, StageInProgress, "intake"},
		{pidReviewing, StageInReview, "intake"}, // 评审单保留:迁过来就是「CTO 评估中」
		{pidDone, StageInProgress, "done"},
		{pidHeld, StageInProgress, "intake"},
	} {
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
		got(t, lv, "phase", tc.phase)
	}

	// ---- 丁:第一阶段的评审单还在、仍待表决;CTO 补上逐节点结论就能通过,项目进入推进中、台账建立 ----
	_, pend := e.list(cto, "/api/reviews/pending")
	if len(pend) != 1 {
		t.Fatalf("在评审中的项目迁完后 CTO 应仍看到 1 张待评估: %+v", pend)
	}
	got(t, e.intake(pm, pidReviewing), "phase", PhaseAssess)
	e.approveIntakeWith(cto, pidReviewing, dig(pend[0], "id").(string), "可行")
	projR := e.project(pm, pidReviewing)
	got(t, projR, "stages", "0", "status", StageApproved)
	got(t, projR, "intake", "phase", PhaseRunning)
	if nn := len(dig(e.ledgerOf(pm, pidReviewing), "nodes").([]any)); nn == 0 {
		t.Fatalf("通过评估后台账应已建立")
	}
	// ---- 己:已完成的项目迁完仍是已完成 ----
	got(t, e.project(admin, pidDone), "status", ProjDone)
	got(t, e.project(admin, pidHeld), "status", ProjOnHold)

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

	// ---- 挂了评论的项目也迁了:只剩 1 个阶段,评论与它挂的那条交付物都还在,其余必交付物已删 ----
	if n := len(dig(e.project(admin, pidConflict), "stages").([]any)); n != 1 {
		t.Fatalf("挂了评论的项目迁移后应只剩 1 个阶段: %d", n)
	}
	_, conflictItems := e.list(admin, "/api/projects/"+pidConflict+"/items")
	sawKept, sawLaterOther := false, false
	for _, raw := range conflictItems {
		it := raw.(map[string]any)
		if it["id"] == deliverableID {
			sawKept = true
		} else if it["required"] == true && dig(it, "stageSeq").(float64) > 1 {
			sawLaterOther = true
		}
	}
	if !sawKept || sawLaterOther {
		t.Fatalf("挂评论的必交付物应保留、其余后面阶段的必交付物应删掉: %+v", conflictItems)
	}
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
	// ---- 不该迁的:/ledger 仍 404,字段一字不变 ----
	unchanged := func(pid string) {
		e.t.Helper()
		e.fail(admin, "GET", "/api/projects/"+pid+"/ledger", nil, 404, "台账")
	}
	unchanged(pidPassed)
	got(t, e.project(admin, pidPassed), "currentStage", float64(2))
	if n := len(dig(e.project(admin, pidPassed), "stages").([]any)); n != 7 {
		t.Fatalf("已过 G1 的项目应保持 7 阶段: %d", n)
	}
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

	// 迁过去的项目迁移前已写过原因:按「写过原因的视为已确认」补记流程图确认(老流程的口径);
	// 随后切换新流程(2026-12-25):还停在核实与分析段的(甲乙丙 + 挂评论的)写 branch_decided 切换标记,
	// 已完成 / 已搁置 / 评审中的(己庚丁)不切。切换后判断之前流程图照样能改,判断才是锁点
	if err := e.st.backfillChartConfirmed(ctx); err != nil {
		t.Fatal(err)
	}
	if err := e.st.backfillBranchFlow(ctx); err != nil {
		t.Fatal(err)
	}
	for _, pid := range []string{pidPending, pidTriaged, pidAdvanced, pidConflict} {
		if !hasKindIn(pid, "branch_decided") {
			t.Fatalf("%s 应有新流程切换标记", pid)
		}
		got(t, e.intake(admin, pid), "newFlow", true) // 甲乙没有 PM,用管理员看
	}
	for _, pid := range []string{pidReviewing, pidDone, pidHeld} {
		if hasKindIn(pid, "branch_decided") {
			t.Fatalf("%s 不应被切到新流程(不在核实与分析段)", pid)
		}
	}
	// 幂等:再跑一遍不重复写标记
	if err := e.st.backfillBranchFlow(ctx); err != nil {
		t.Fatal(err)
	}
	var markCount int
	if err := e.st.db.QueryRow(`SELECT count(*) FROM events WHERE project_id = $1 AND kind = 'branch_decided'`, pidAdvanced).Scan(&markCount); err != nil {
		t.Fatal(err)
	}
	if markCount != 1 {
		t.Fatalf("切换标记应只有一条,得到 %d", markCount)
	}

	// 丙(新流程待核实):补记的 chart_confirmed 不再作为锁——对前端表现为未确认,流程图还能改;
	// 但已写过的原因与交由原样保留,判断之前写不了新的原因
	proj = e.project(pm, pidAdvanced)
	got(t, proj, "chartConfirmed", false)
	got(t, proj, "newFlow", true)
	got(t, e.intake(pm, pidAdvanced), "branch", "decided", false)
	pathAdv := "/api/admin/processes/" + dig(proj, "processId").(string)
	cur := e.must(admin, "GET", pathAdv, nil)
	cur["steps"].([]any)[0].(map[string]any)["name"] = "判断前还能改的步骤"
	e.must(pm, "PUT", pathAdv+"?via=chart", cur)
	v = e.intake(pm, pidAdvanced)
	offKey = dig(v, "lines", "0", "nodes", "0", "key").(string)
	mobKey = dig(v, "lines", "2", "nodes", "0", "key").(string)
	got(t, v, "lines", "0", "nodes", "0", "reason", "存量项目里已写好的原因")
	e.fail(pm, "PUT", base3+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": mobKey, "line": LineMobile, "reason": "判断之前写不了"},
	}}, 409, "请先核实流程图")

	// 提交判断(改过图要先核对,再补标分行自定义节点)→ 流程图视为已确认;原因 / 交由还在
	e.must(pm, "POST", base3+"/chart/check", nil)
	e.must(pm, "PUT", base3+"/branch", map[string]any{"branch": BranchCustom, "nodes": []map[string]any{
		{"key": offKey, "reason": "各分行有自己的归档要求"},
		{"key": mobKey, "reason": "分行加的复印登记环节"},
	}})
	proj = e.project(pm, pidAdvanced)
	got(t, proj, "chartConfirmed", true)
	got(t, proj, "newFlow", true)
	got(t, e.intake(pm, pidAdvanced), "branch", "decided", true)
	got(t, e.intake(pm, pidAdvanced), "branch", "value", string(BranchCustom))
	if n := len(dig(e.intake(pm, pidAdvanced), "branch", "customNodes").([]any)); n != 2 {
		t.Fatalf("应有 2 个分行自定义节点标记,得到 %d", n)
	}
	// 已定线(custom,分析中):PM 改图不再要求重新核对,也不再有「锁定」一说(2026-12-28)
	cur = e.must(admin, "GET", pathAdv, nil)
	cur["steps"].([]any)[0].(map[string]any)["name"] = "定线后改步骤"
	e.must(pm, "PUT", pathAdv+"?via=chart", cur)
	got(t, e.intake(pm, pidAdvanced), "chartChecked", true)

	// 迁过去的项目继续走新流程:原因(不互通也要)→ 实施方案(实施方式强制分行)→ CTO 评估(必走)→ 通过 → 推进中
	e.fillLedgerTravel(pm, pidAdvanced, time.Now().AddDate(0, 0, 30).Format("2006-01-02"), map[string]string{bhID: bhToken})
	v = e.intake(pm, pidAdvanced)
	got(t, v, "analysisStep", "plan")
	got(t, v, "reasonsLeft", float64(0))
	rv := e.must(pm, "POST", base3+"/reviews", map[string]any{"summary": "迁移后按台账提交", "wantCto": false})
	if rv["skipped"] == true || rv["id"] == "" {
		t.Fatalf("custom 分支必走 CTO 评估: %+v", rv)
	}
	got(t, e.must(cto, "POST", "/api/reviews/"+rv["id"].(string)+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": "可行", "nodeAnalyses": e.nodeConclusions(cto, pidAdvanced),
	}), "status", ReviewApproved)
	got(t, e.project(pm, pidAdvanced), "intake", "phase", PhaseRunning)
	got(t, e.ledgerOf(pm, pidAdvanced), "phase", "running")
	// custom 分支整条按分行实施:台账节点全部在分行组(待开发),不再是总行 / 分行两组
	lv := e.ledgerOf(pm, pidAdvanced)
	for _, raw := range dig(lv, "nodes").([]any) {
		if impl := dig(raw, "impl").(string); impl != ImplBranch {
			t.Fatalf("custom 分支的台账节点应全部按分行实施,得到 %s: %+v", impl, raw)
		}
		if st := dig(raw, "state").(string); st != NodeStatePendingDev {
			t.Fatalf("custom 分支建档应全是待开发,得到 %s", st)
		}
	}
}

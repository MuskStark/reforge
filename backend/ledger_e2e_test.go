package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// 端到端:台账模式(2026-12-16 流程重设计)。新默认模板立项的项目只有一串状态、推进以节点为单位:
// 分析提交(每个问题节点都要有结束日)→ 需要时 CTO 评估(它不是关卡,通过即进入推进中)/ 不需要时直接进入
// → 节点台账的状态串(合法迁移与权限、每次必填说明)→ 结束日的分级与提醒 → 全部节点处理完自动
// 「待 PMO 确认」→ PMO 最终确认(通过完成 / 退回并点名节点回退)。存量七阶段项目完全不受影响
// (见 intake_loop_e2e_test.go、projects_e2e_test.go——它们先把模板切回旧七阶段再立项)。

// makeOldFlow 把一个台账项目变回「老流程」:删掉立项时写入的 branch_decided 切换标记(见 branch.go),
// 模拟升级前立项、还没走到判断点的存量台账项目——老流程可选 CTO 评估、逐节点选总行 / 分行、
// 台账分两组、确认流程图那一步照旧。新流程的用例不调它,走「PM 核实 → 提交判断」。
func (e *env) makeOldFlow(pid string) {
	e.t.Helper()
	if _, err := e.st.db.Exec(`DELETE FROM events WHERE project_id = $1 AND kind = 'branch_decided'`, pid); err != nil {
		e.t.Fatal(err)
	}
}

// readyLedger 提交流程 → PMO 初析 → 指派 PM,返回项目 ID。
// 本文件与 chart_confirm 系列用例覆盖的是老流程台账项目(2026-12-25 改造前的行为),
// 所以顺手删掉新流程的切换标记;新流程(核实判断 / 动议)的用例见 branch_e2e_test.go。
func (e *env) readyLedger(admin, pmo, pm, pmID, name string) string {
	e.t.Helper()
	if code, _ := e.req(admin, "POST", "/api/processes", simplePayload(name)); code != 201 {
		e.t.Fatalf("提交流程期望 201,得到 %d", code)
	}
	pid := e.projectByName(admin, name)
	base := "/api/projects/" + pid
	e.must(pmo, "PUT", base+"/intake/triage", map[string]any{
		"value": "中", "complexity": "低", "priority": "medium", "conclusion": "纸质签字与复印登记两处",
		"completeness": Complete, "done": true,
	})
	e.must(pmo, "PUT", base+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	e.makeOldFlow(pid)
	return pid
}

// fillLedger 台账模式的分析两步走(原因分析先行):先写齐全部问题节点的原因,原因齐了才能写
// 实施方案(怎么线上化 + 结束日 + 总行节点的负责人)。offlineOwner 非空时把线下节点(纸质签字)
// 的台账负责人交给这位 BH。
// confirmChart PM 确认流程图没问题(2026-12-18 起分析前必须先确认;已确认过的直接跳过)
func (e *env) confirmChart(token, pid string) {
	e.t.Helper()
	if dig(e.must(token, "GET", "/api/projects/"+pid, nil), "can", "confirmChart") == true {
		e.must(token, "POST", "/api/projects/"+pid+"/chart/confirm", nil)
	}
}

func (e *env) fillLedger(pm, pid string, due string, offlineOwner string) {
	e.t.Helper()
	e.confirmChart(pm, pid)
	v := e.intake(pm, pid)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string) // 纸质签字(线下)
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string) // 复印登记(线上,不支持移动端)
	// 第一步:原因分析(只写原因;交由相关字段也可以写)
	e.must(pm, "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底"},
		{"key": mobKey, "line": LineMobile, "reason": "登记台只有网页"},
	}})
	// 第二步:实施方案
	off := map[string]any{"key": offKey, "line": LineOffline, "plan": "影像化归档", "dueDate": due}
	if offlineOwner != "" {
		off["ownerId"] = offlineOwner
	}
	e.must(pm, "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{"nodes": []map[string]any{
		off,
		{"key": mobKey, "line": LineMobile, "plan": "接入移动端待办", "dueDate": due},
	}})
}

// fillLedgerTravel 台账模式的差旅流程分析(有不互通节点):先把还缺原因的问题节点的原因写齐
// (可能已有节点被交由的经办写好),原因齐了再给每个问题节点写实施方案(怎么线上化 + 结束日)。
// takers:交给 BH 接管的节点的接管人(用户 ID → 令牌);这些节点的原因与实施方案由接管人自己提交
func (e *env) fillLedgerTravel(pm, pid, due string, takers map[string]string) {
	e.t.Helper()
	e.confirmChart(pm, pid)
	v := e.intake(pm, pid)
	reasons, plans := []map[string]any{}, []map[string]any{}
	taken := map[string]*struct{ reasons, plans []map[string]any }{} // 接管人 ID → 自己节点的原因与方案
	seen := map[string]bool{}
	for _, raw := range dig(v, "lines").([]any) {
		line := dig(raw, "key").(string)
		for _, nd := range dig(raw, "nodes").([]any) {
			key := dig(nd, "key").(string)
			if seen[key] {
				continue
			}
			seen[key] = true
			name := dig(nd, "name").(string)
			who, _ := dig(nd, "assigneeId").(string)
			rs, ps := &reasons, &plans
			if who != "" {
				if taken[who] == nil {
					taken[who] = &struct{ reasons, plans []map[string]any }{}
				}
				rs, ps = &taken[who].reasons, &taken[who].plans
			}
			if strings.TrimSpace(dig(nd, "reason").(string)) == "" {
				*rs = append(*rs, map[string]any{"key": key, "line": line, "reason": "「" + name + "」的老办法原因"})
			}
			*ps = append(*ps, map[string]any{"key": key, "line": line, "plan": "「" + name + "」改为线上办理并接入移动端", "dueDate": due})
		}
	}
	// 先写齐原因,再录方案(原因没写齐时服务端拒收实施方案字段)
	e.must(pm, "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{"nodes": reasons})
	for who, mine := range taken {
		e.must(takers[who], "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{"nodes": mine.reasons})
	}
	e.must(pm, "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{"nodes": plans})
	for who, mine := range taken {
		e.must(takers[who], "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{"nodes": mine.plans})
	}
}

// ledgerOf 取台账视图
func (e *env) ledgerOf(token, pid string) map[string]any {
	e.t.Helper()
	return e.must(token, "GET", "/api/projects/"+pid+"/ledger", nil)
}

// ledgerNodeByName 台账视图里按节点名找(返回 JSON 对象)
func ledgerNodeByName(t *testing.T, v map[string]any, name string) map[string]any {
	t.Helper()
	for _, raw := range dig(v, "nodes").([]any) {
		if n := raw.(map[string]any); n["name"] == name {
			return n
		}
	}
	t.Fatalf("台账里没有节点 %s: %v", name, v["nodes"])
	return nil
}

// 新默认模板与启动替换:内置默认已是单阶段「分析定责」;表里还是旧七阶段默认(从未被管理员改过)的,启动时替换。
func TestLedgerDefaultTemplate(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)

	// 新流程按新默认立项:恰好一个阶段、标识 intake、名称「分析定责」、没有关卡与评审人
	e.must(admin, "POST", "/api/processes", simplePayload("台账模式的流程"))
	pid := e.projectByName(admin, "台账模式的流程")
	proj := e.project(admin, pid)
	if n := len(dig(proj, "stages").([]any)); n != 1 {
		t.Fatalf("台账项目应只有 1 个阶段,得到 %d", n)
	}
	got(t, proj, "stages", "0", "key", keyIntake)
	got(t, proj, "stages", "0", "name", "分析定责")
	got(t, proj, "stages", "0", "gate", "")
	got(t, proj, "stages", "0", "reviewerRole", "")

	// 管理员把模板换成旧七阶段原样(等价于「从未被管理员改过的旧内置默认」),启动初始化应把它换回新默认
	e.useLegacyTemplates(admin)
	if err := e.st.ensureStageTemplates(context.Background()); err != nil {
		t.Fatal(err)
	}
	tpl := e.mustArray(admin, "GET", "/api/admin/stage-templates", nil)
	if len(tpl) != 1 || dig(tpl, "0", "key") != keyIntake || dig(tpl, "0", "name") != "分析定责" {
		t.Fatalf("旧七阶段默认应被替换为新默认: %+v", tpl)
	}

	// 被管理员改过的模板保持不动:换一个名字,初始化不再替换
	raw, _ := json.Marshal(legacyDefaultStageTemplates())
	var arr []any
	if err := json.Unmarshal(raw, &arr); err != nil {
		t.Fatal(err)
	}
	if m := arr[0].(map[string]any); m["name"] == "分析立项" {
		m["name"] = "立项分析(改)"
	}
	e.mustArray(admin, "PUT", "/api/admin/stage-templates", map[string]any{"templates": arr})
	if err := e.st.ensureStageTemplates(context.Background()); err != nil {
		t.Fatal(err)
	}
	tpl = e.mustArray(admin, "GET", "/api/admin/stage-templates", nil)
	if len(tpl) != 7 || dig(tpl, "0", "name") != "立项分析(改)" {
		t.Fatalf("管理员改过的模板应保持不动: %+v", tpl)
	}
}

// 台账项目的主链:分析提交(结束日必填)→ 不需要 CTO 直接进入推进中 → 节点状态串与权限
// → 结束日的改动规则 → 全部处理完自动待 PMO 确认 → PMO 退回(点名节点回退)与通过(项目完成)。
func TestLedgerMainFlow(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	bh, bhID := e.createUser(admin, "赵倩", RoleHandler)
	out, _ := e.createUser(admin, "路人甲", RoleHandler)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")
	pid := e.readyLedger(admin, pmo, pm, pmID, "台账主链流程")
	base := "/api/projects/" + pid
	// 还在分析阶段:台账的 phase 是 intake,不是 running
	got(t, e.ledgerOf(pm, pid), "phase", "intake")
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})
	e.must(pm, "PATCH", base, map[string]any{"dueDate": time.Now().AddDate(0, 0, 60).Format("2006-01-02")}) // 项目目标完成日

	v := e.intake(pm, pid)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string)

	// ---- 没确认流程图之前写不了原因;PM 确认之后才能写 ----
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "还没确认流程图就想写"},
	}}, 409, "请先确认流程图")
	e.confirmChart(pm, pid)
	got(t, e.project(pm, pid), "chartConfirmed", true)

	// ---- 原因分析先行:先把原因写齐(只写原因的请求不受限),实施方案交给 fillLedger 的第二步 ----
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底"},
	}})
	// 提交门槛:原因没写齐 + 实施方案(怎么线上化 / 结束日)还没写,提交被拦
	e.fail(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false}, 400, "结束日")
	e.fillLedger(pm, pid, due, bhID)

	// 台账负责人:必须是项目里的 BH
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "ownerId": out},
	}}, 400, "BH")
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "ownerId": bhID},
	}})

	// ---- 提交:没有不互通、全总行、选「不需要」→ 不起评估,直接进入推进中 ----
	sk := e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false})
	if sk["skipped"] != true {
		t.Fatalf("台账模式不需要 CTO 时应跳过评估: %+v", sk)
	}
	proj := e.project(pm, pid)
	got(t, proj, "currentStage", float64(1))
	got(t, proj, "stages", "0", "status", StageApproved)
	got(t, proj, "pendingOn", "pm")
	got(t, proj, "intake", "phase", PhaseRunning)
	got(t, proj, "intake", "legacy", false)
	var passed int
	if err := e.st.db.QueryRow(`SELECT count(*) FROM projects WHERE id = $1 AND intake_passed_at IS NOT NULL`, pid).Scan(&passed); err != nil || passed != 1 {
		t.Fatalf("进入推进中应写 intake_passed_at: %d %v", passed, err)
	}
	// To-Be 基线快照在进入推进中时留(版本按版本号升序,第二份就是它)
	_, versions := e.list(admin, base+"/versions")
	if len(versions) != 2 || dig(versions, "1", "kind") != "to_be" {
		t.Fatalf("应留 To-Be 基线: %+v", versions)
	}
	// 台账视图:两个节点都是待启动,负责人一个是指定的 BH、一个是 PM 兼管
	lv := e.ledgerOf(pm, pid)
	got(t, lv, "phase", "running")
	off := ledgerNodeByName(t, lv, "纸质签字")
	got(t, off, "state", NodeStatePendingStart)
	got(t, off, "stateLabel", "待启动")
	got(t, off, "ownerId", bhID)
	got(t, off, "ownerName", "赵倩")
	got(t, off, "dueDate", due)
	got(t, off, "grade", NodeGradeNotStarted)
	mob := ledgerNodeByName(t, lv, "复印登记")
	got(t, mob, "state", NodeStatePendingStart)
	got(t, mob, "ownerId", "")
	got(t, mob, "ownerIsPm", true)
	got(t, dig(lv, "summary"), "total", float64(2))
	got(t, dig(lv, "summary"), "notStart", float64(2))

	// ---- 状态串:权限与迁移 ----
	stURL := base + "/ledger/state"
	// 无关的人不能动;每次改状态必填说明;非法迁移被拒
	e.fail(out, "POST", stURL, map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateRunning, "note": "x"}, 404, "项目不存在") // 项目外的人看不到这个项目
	e.fail(bh, "POST", stURL, map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateRunning, "note": ""}, 400, "写一句说明")
	e.fail(bh, "POST", stURL, map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateClosed, "note": "跳步"}, 400, "不能从")
	e.fail(pm, "POST", stURL, map[string]any{"line": LineOffline, "key": "m:99:nope", "to": NodeStateRunning, "note": "x"}, 404, "没有这个节点")
	v = e.must(bh, "POST", stURL, map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateRunning, "note": "开始按新流程试运行"})
	got(t, v, "ledger", "summary", "running", float64(1))
	got(t, v, "ledger", "summary", "notStart", float64(1))
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "node_state_changed") {
		t.Fatalf("状态变更应记入时间线")
	}
	if !hasKind(e.must(bh, "GET", "/api/notifications", nil)["list"], "ledger_running") {
		t.Fatalf("成员应收到进入推进中的通知")
	}

	// ---- 分行节点的权限:移交测试之前 CTO 改,之后 PM 一方改 ----
	// 把复印登记改成分行实施并挪到分行的待开发(直接改库:分析已提交,方案字段锁定)
	if _, err := e.st.db.Exec(`UPDATE intake_node_plans SET impl = 'branch', state = 'pending_dev', state_note = '分行开发', state_at = now(), state_by = ''
		WHERE project_id = $1 AND node_key = $2`, pid, mobKey); err != nil {
		t.Fatal(err)
	}
	e.fail(pm, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateDeveloping, "note": "x"}, 403, "权限")
	e.fail(bh, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateDeveloping, "note": "x"}, 403, "权限")
	e.must(cto, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateDeveloping, "note": "排期开工"})
	v = e.must(cto, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateHandedTest, "note": "第一版联调通过"})
	got(t, v, "ledger", "summary", "awaitingPm", float64(1)) // 已移交测试等 PM 确认
	e.fail(cto, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateTesting, "note": "x"}, 403, "权限")
	e.must(pm, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateTesting, "note": "测试同学已开始验证"})
	got(t, e.ledgerOf(pm, pid), "summary", "awaitingPm", float64(0))

	// ---- 结束日:往后改必须写原因;负责人只能改到不超过项目目标完成日 ----
	dueURL := base + "/ledger/due"
	beyond := time.Now().AddDate(0, 0, 90).Format("2006-01-02")
	near := time.Now().AddDate(0, 0, 40).Format("2006-01-02")
	e.fail(bh, "PUT", dueURL, map[string]any{"line": LineOffline, "key": offKey, "dueDate": beyond, "reason": "想往后"}, 403, "权限")
	e.fail(pm, "PUT", dueURL, map[string]any{"line": LineOffline, "key": offKey, "dueDate": near, "reason": ""}, 400, "必须写明原因")
	e.fail(pm, "PUT", dueURL, map[string]any{"line": LineOffline, "key": offKey, "dueDate": due, "reason": "没变"}, 409, "没有变化")
	e.fail(pm, "PUT", dueURL, map[string]any{"line": LineOffline, "key": offKey, "dueDate": "2027-13-99", "reason": "x"}, 400, "格式")
	e.must(pm, "PUT", dueURL, map[string]any{"line": LineOffline, "key": offKey, "dueDate": near, "reason": "影像服务供应商延期交付"})
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "node_due_changed") {
		t.Fatalf("结束日改动应记入时间线")
	}
	// 负责人把结束日改到目标完成日之内:可以
	inner := time.Now().AddDate(0, 0, 50).Format("2006-01-02")
	e.must(bh, "PUT", dueURL, map[string]any{"line": LineOffline, "key": offKey, "dueDate": inner, "reason": "联调提前完成"})
	// 改负责人:总行节点由 PM 一方指定项目里的 BH;收回 = PM 兼管
	e.fail(bh, "PUT", base+"/ledger/owner", map[string]any{"line": LineOffline, "key": offKey, "ownerId": ""}, 403, "权限")
	e.must(pm, "PUT", base+"/ledger/owner", map[string]any{"line": LineOffline, "key": offKey, "ownerId": ""})
	got(t, ledgerNodeByName(t, e.ledgerOf(pm, pid), "纸质签字"), "ownerIsPm", true)

	// ---- 全部节点处理完:自动进入「待 PMO 确认」,PMO 收到通知 ----
	e.must(pm, "POST", stURL, map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateResolved, "note": "已解决,请确认关闭"})
	e.must(pm, "POST", stURL, map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateClosed, "note": "确认关闭"})
	// 已关闭的节点不计时:结束日冻结,PM 也改不了(400 带中文提示)
	e.fail(pm, "PUT", dueURL, map[string]any{"line": LineOffline, "key": offKey, "dueDate": near, "reason": "想改回来"}, 400, "不能修改结束日")
	e.must(pm, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateReadyOnline, "note": "测试通过"})
	e.must(pm, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateOnline, "note": "已发布上线"})
	proj = e.project(pm, pid)
	got(t, proj, "completionStatus", CompletionPending)
	got(t, proj, "pendingOn", PendingPMO)
	got(t, proj, "intake", "phase", PhaseConfirm)
	if !hasKind(e.must(pmo, "GET", "/api/notifications", nil)["list"], "ledger_confirm_pending") {
		t.Fatalf("PMO 应收到最终确认待办")
	}
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "ledger_confirm_pending") {
		t.Fatalf("自动进入待确认应记入时间线")
	}
	// 确认期间节点锁定(已上线的节点本来可以退回测试中,此刻也被拦住)
	e.fail(pm, "POST", stURL, map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateTesting, "note": "x"}, 400, "最终确认")
	// PM 不能手工申请完成(系统已自动提交)
	e.fail(pm, "POST", base+"/status", map[string]any{"status": ProjDone}, 400, "自动进入")

	// ---- PMO 最终确认:退回并点名「纸质签字」回到已解决待确认 ----
	e.fail(pm, "POST", base+"/completion", map[string]any{"decision": "reject", "note": "x"}, 403, "权限")
	e.fail(pmo, "POST", base+"/completion", map[string]any{"decision": "reject", "note": "", "nodes": []map[string]any{{"line": LineOffline, "key": offKey}}}, 400, "原因")
	v = e.must(pmo, "POST", base+"/completion", map[string]any{"decision": "reject", "note": "归档的抽查还没做完",
		"nodes": []map[string]any{{"line": LineOffline, "key": offKey}}})
	got(t, v, "completionStatus", "")
	got(t, v, "pendingOn", "pm")
	off = ledgerNodeByName(t, e.ledgerOf(pm, pid), "纸质签字")
	got(t, off, "state", NodeStateResolved) // 已关闭 → 已解决待确认
	mob = ledgerNodeByName(t, e.ledgerOf(pm, pid), "复印登记")
	got(t, mob, "state", NodeStateOnline) // 其余不变
	// 退回后可以继续动节点:重新关闭 → 自动再次进入待确认
	e.must(pm, "POST", stURL, map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateClosed, "note": "抽查已补做,确认关闭"})
	got(t, e.project(pm, pid), "completionStatus", CompletionPending)

	// ---- PMO 通过:项目完成,留已发布版本 ----
	v = e.must(pmo, "POST", base+"/completion", map[string]any{"decision": "approve", "note": "全部节点处理完"})
	got(t, v, "status", ProjDone)
	got(t, v, "completionStatus", CompletionApproved)
	got(t, v, "pendingOn", "")
	got(t, e.ledgerOf(pm, pid), "phase", "done")
	_, versions = e.list(admin, base+"/versions")
	if len(versions) != 3 || dig(versions, "2", "kind") != "published" {
		t.Fatalf("最终确认通过应留已发布版本: %+v", versions)
	}
	// 项目页的旧接口对台账模式一律给中文提示
	e.fail(pm, "POST", base+"/stages/1/enter", map[string]any{"reason": "x"}, 400, "不能回退阶段")
	e.fail(admin, "POST", base+"/stages/1/skip", map[string]any{"reason": "x"}, 400, "不能跳过阶段")
	e.fail(pmo, "POST", base+"/intake/final", map[string]any{"decision": FinalPassed}, 400, "没有 PMO 终审")

	// ---- 导出:节点台账取代阶段与关卡;CSV 有完成数与逾期数两列 ----
	if _, _, md := e.raw(admin, base+"/export"); !strings.Contains(md, "## 节点台账") || strings.Contains(md, "## 阶段与关卡") {
		t.Fatalf("台账项目的报告应有「节点台账」一节:\n%s", md)
	}
	_, _, csv := e.raw(admin, "/api/projects/export.csv")
	if !strings.Contains(csv, "节点完成") || !strings.Contains(csv, "节点逾期") {
		t.Fatalf("CSV 应带节点完成与节点逾期两列: %s", csv)
	}
	if !strings.Contains(csv, "2/2") {
		t.Fatalf("CSV 应给完成数 2/2: %s", csv)
	}
}

// 需要移交 CTO 的台账项目:提交起「技术可行性评估」(它不是关卡,CTO 或签),通过即进入推进中;
// 退回回 PM 修改重提;台账模式下不再产生终审待办。
func TestLedgerCTOPath(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 20).Format("2006-01-02")
	// 差旅流程有不互通节点 → 提交必然移交 CTO(老流程:可选的评估口径在这里核)
	if code, _ := e.req(admin, "POST", "/api/processes", travelPayload("台账移交评估流程")); code != 201 {
		t.Fatalf("提交流程期望 201")
	}
	pid := e.projectByName(admin, "台账移交评估流程")
	e.makeOldFlow(pid)
	base := "/api/projects/" + pid
	e.must(pmo, "PUT", base+"/intake/triage", map[string]any{
		"value": "高", "complexity": "中", "priority": "high", "conclusion": "三处不互通",
		"completeness": Complete, "done": true,
	})
	e.must(pmo, "PUT", base+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	bh, bhID := e.createUser(admin, "何经办", RoleHandler)
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})

	// 台账模式:不互通节点也要写原因——提交前缺项里有它们的原因,当前步是原因分析
	v := e.intake(pm, pid)
	got(t, v, "analysisStep", "reason")
	got(t, v, "reasonsComplete", false)
	got(t, v, "reasonsLeft", float64(8)) // 10 处诊断、行程预订与借款申请双计入 → 8 个节点
	missingHas := func(want string) {
		e.t.Helper()
		for _, raw := range dig(v, "missing").([]any) {
			if raw == want {
				return
			}
		}
		e.t.Fatalf("缺项里应有 %q: %v", want, dig(v, "missing"))
	}
	missingHas("「付款结果回写」的原因") // 只不互通的节点
	missingHas("「行程预订」的原因")   // 双计入的节点(记在移动端)

	// 不互通节点同样可以交给 BH 接管:原因与实施方案(怎么线上化 / 总行或分行 / 结束日)都归接管人写,
	// 写完不用 PM 确认;PM 对这个节点只读,要改先收回
	e.confirmChart(pm, pid)
	t11 := dig(v, "lines", "1", "nodes", "2", "key").(string) // 付款结果回写(只不互通)
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "assigneeId": pmID},
	}}, 400, "BH")
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "assigneeId": bhID},
	}})
	if !hasText(e.must(bh, "GET", "/api/notifications", nil)["list"], "intake_node_assigned", "「付款结果回写」交给你接管") {
		t.Fatalf("被交由的 BH 应收到不互通节点的接管通知")
	}
	e.must(bh, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "reason": "财务系统与费控分属两家厂商,付款状态靠邮件人工回写"},
	}})
	// 接管人写不了别人的节点,也换不了人
	e.fail(bh, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "assigneeId": ""},
	}}, 403, "权限")
	// 其余节点的原因还没写齐:实施方案字段先不收(对接管人一样)
	e.fail(bh, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "plan": "原因没写齐就想录方案"},
	}}, 400, "先完成原因分析")
	// PM 对交给 BH 的节点只读:改原因被拒,确认这一步不存在
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "reason": "PM 想直接改"},
	}}, 403, "要改请先收回")
	e.fail(pm, "POST", base+"/intake/nodes/confirm", map[string]any{"line": LineInterop, "key": t11}, 400, "不用确认")

	// 原因写齐后再写实施方案(怎么线上化 + 结束日);写入过程本身按「先原因后方案」分两笔
	e.fillLedgerTravel(pm, pid, due, map[string]string{bhID: bh})
	got(t, e.intake(pm, pid), "analysisStep", "plan")
	// 接管人选分行实施并写结束日:可以;负责人归不了接管人自己指定(负责人就是 TA,由 PM 一方在交由时定)
	e.must(bh, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "impl": ImplBranch, "dueDate": due},
	}})
	e.fail(bh, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "ownerId": bhID},
	}}, 403, "权限")
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "ownerId": bhID},
	}}, 403, "要改请先收回")
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": t11, "line": LineInterop, "plan": "PM 越过接管人改方案"},
	}}, 403, "要改请先收回")

	// 提交 → 起评估(不是关卡):阶段在数据上是「评审中」,pendingOn=cto
	rv := e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "请逐节点评估", "wantCto": false})
	got(t, rv, "mode", ModeAny)
	got(t, rv, "reviewerRole", RoleCTO)
	rid := rv["id"].(string)
	proj := e.project(pm, pid)
	got(t, proj, "stages", "0", "status", StageInReview)
	got(t, proj, "pendingOn", RoleCTO)
	got(t, proj, "intake", "phase", PhaseAssess)
	if _, p := e.list(cto, "/api/reviews/pending"); len(p) != 1 {
		t.Fatalf("CTO 应看到待评估: %+v", p)
	}
	// 缺逐节点结论不能通过;补齐后通过 → 直接进入推进中(没有终审待办)
	e.fail(cto, "POST", "/api/reviews/"+rid+"/decide", map[string]any{"decision": DecisionApprove}, 400, "衔接结论")
	got(t, e.must(cto, "POST", "/api/reviews/"+rid+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": "可行", "nodeAnalyses": e.nodeConclusions(cto, pid),
	}), "status", ReviewApproved)
	proj = e.project(pm, pid)
	got(t, proj, "stages", "0", "status", StageApproved)
	got(t, proj, "intake", "phase", PhaseRunning)
	got(t, proj, "pendingOn", "pm")
	lv := e.ledgerOf(pm, pid)
	got(t, lv, "phase", "running")
	if n := len(dig(lv, "nodes").([]any)); n != 8 {
		t.Fatalf("差旅流程应有 8 个台账节点(10 处诊断、行程预订与借款申请双计入),得到 %d", n)
	}
	got(t, dig(lv, "summary"), "total", float64(8))
	// 交给 BH 接管的分行节点:负责人是接管人(不再是 CTO 岗位),但待开发 / 开发中只能 CTO 推进
	n11 := ledgerNodeByName(t, lv, "付款结果回写")
	got(t, n11, "ownerId", bhID)
	got(t, n11, "ownerIsCto", false)
	got(t, n11, "state", NodeStatePendingDev)
	got(t, n11, "waitingOn", "CTO")
	stURL := base + "/ledger/state"
	got(t, ledgerNodeByName(t, e.ledgerOf(bh, pid), "付款结果回写"), "can", "state", false)
	e.fail(bh, "POST", stURL, map[string]any{"line": LineInterop, "key": t11, "to": NodeStateDeveloping, "note": "接管人想自己排期"}, 403, "权限")
	e.must(cto, "POST", stURL, map[string]any{"line": LineInterop, "key": t11, "to": NodeStateDeveloping, "note": "CTO 排期"})
	got(t, ledgerNodeByName(t, e.ledgerOf(pm, pid), "付款结果回写"), "state", NodeStateDeveloping)
	// 总行节点的推进不归 CTO
	ctoView := e.ledgerOf(cto, pid)
	for _, raw := range dig(ctoView, "nodes").([]any) {
		nd := raw.(map[string]any)
		if nd["impl"] == ImplHQ {
			got(t, nd, "can", "state", false)
		}
	}
	// 台账模式下没有终审:终审待办与 intake/final 都不存在
	if hasKind(e.must(pmo, "GET", "/api/notifications", nil)["list"], "intake_final_pending") {
		t.Fatalf("台账模式不应有终审待办")
	}
	e.fail(pmo, "POST", base+"/intake/final", map[string]any{"decision": FinalPassed}, 400, "没有 PMO 终审")

	// 评估退回的路径:另一条流程,PM 主动要求评估(两类对象都没有,CTO 只给总体意见)后被退回
	if code, _ := e.req(admin, "POST", "/api/processes", simplePayload("台账退回重提流程")); code != 201 {
		t.Fatalf("提交流程期望 201")
	}
	pid2 := e.projectByName(admin, "台账退回重提流程")
	e.makeOldFlow(pid2)
	base2 := "/api/projects/" + pid2
	e.must(pmo, "PUT", base2+"/intake/triage", map[string]any{
		"value": "中", "complexity": "低", "priority": "medium", "conclusion": "x",
		"completeness": Complete, "done": true,
	})
	e.must(pmo, "PUT", base2+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	e.fillLedger(pm, pid2, due, "")
	rv2 := e.must(pm, "POST", base2+"/reviews", map[string]any{"summary": "请整体把关", "wantCto": true})
	rid2 := rv2["id"].(string)
	if rid2 == "" || rv2["skipped"] == true {
		t.Fatalf("主动要求时应起评审: %+v", rv2)
	}
	got(t, e.must(cto, "POST", "/api/reviews/"+rid2+"/decide", map[string]any{
		"decision": DecisionReject, "comment": "复印登记的方案再想想",
	}), "status", ReviewRejected)
	proj = e.project(pm, pid2)
	got(t, proj, "stages", "0", "status", StageInProgress)
	got(t, proj, "intake", "phase", PhaseAdvance)
	// 退回后还没有台账:状态接口提示先进台账
	offKey := dig(e.intake(pm, pid2), "lines", "0", "nodes", "0", "key").(string)
	e.fail(pm, "POST", base2+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateRunning, "note": "x"}, 400, "还没有进入台账")
	// 重提(这次不需要)→ 直接进入推进中
	sk := e.must(pm, "POST", base2+"/reviews", map[string]any{"summary": "", "wantCto": false})
	if sk["skipped"] != true {
		t.Fatalf("重提选「不需要」应跳过评估: %+v", sk)
	}
	got(t, e.project(pm, pid2), "intake", "phase", PhaseRunning)
}

// 按结束日自动分级与通知:临期 → 负责人一次;逾期一级 → 负责人 + PM 一次;
// 逾期二级 → +全体 CTO 每天;逾期三级 → +PMO 每天;关闭后停止。阈值可在后台改。
func TestLedgerGradesAndNotifications(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, pmoID := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	bh, bhID := e.createUser(admin, "赵倩", RoleHandler)
	cto, ctoID := e.createUser(admin, "张技术", RoleCTO)

	// 设置接口:仅管理员;默认值即规则定的数字
	e.fail(pm, "GET", "/api/admin/settings", nil, 403, "管理员")
	s := e.must(admin, "GET", "/api/admin/settings", nil)
	got(t, s, "ledgerDueSoonDays", float64(7))
	got(t, s, "ledgerOverdue1Days", float64(3))
	got(t, s, "ledgerOverdue2Days", float64(6))
	got(t, s, "ledgerOverdue3Days", float64(7))
	e.must(admin, "PUT", "/api/admin/settings", map[string]any{"ledgerDueSoonDays": 7})
	got(t, e.must(admin, "GET", "/api/admin/settings", nil), "ledgerDueSoonDays", float64(7))

	pid := e.readyLedger(admin, pmo, pm, pmID, "分级提醒流程")
	base := "/api/projects/" + pid
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})
	e.fillLedger(pm, pid, time.Now().AddDate(0, 0, 30).Format("2006-01-02"), bhID)
	e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false})
	lv := e.ledgerOf(pm, pid)
	offKey := dig(ledgerNodeByName(t, lv, "纸质签字"), "nodeKey").(string)
	mobKey := dig(ledgerNodeByName(t, lv, "复印登记"), "nodeKey").(string)
	// 两个节点都推进中:纸质签字逾期 2 天(一级,负责人赵倩),复印登记剩 2 天(临期,负责人空 → PM 兼管)
	e.must(bh, "POST", base+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateRunning, "note": "开工"})
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateRunning, "note": "开工"})
	past2 := time.Now().AddDate(0, 0, -2).Format("2006-01-02")
	soon2 := time.Now().AddDate(0, 0, 2).Format("2006-01-02")
	e.must(pm, "PUT", base+"/ledger/due", map[string]any{"line": LineOffline, "key": offKey, "dueDate": past2, "reason": "口径修正"})
	e.must(pm, "PUT", base+"/ledger/due", map[string]any{"line": LineMobile, "key": mobKey, "dueDate": soon2, "reason": "提前上线窗口"})

	lv = e.ledgerOf(pm, pid)
	got(t, ledgerNodeByName(t, lv, "纸质签字"), "grade", NodeGradeOverdue1)
	got(t, ledgerNodeByName(t, lv, "复印登记"), "grade", NodeGradeSoon)
	got(t, dig(lv, "summary"), "overdue1", float64(1))
	got(t, dig(lv, "summary"), "dueSoon", float64(1))

	count := func(userID, kind string) int {
		e.t.Helper()
		var n int
		if err := e.st.db.QueryRow(`SELECT count(*) FROM notifications WHERE user_id = $1 AND kind = $2`, userID, kind).Scan(&n); err != nil {
			e.t.Fatal(err)
		}
		return n
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	// 临期 → 负责人(空 = PM 兼管)一次;逾期一级 → 负责人 + PM 一次
	if count(pmID, "node_due_soon") != 1 {
		t.Fatalf("PM 兼管应收到 1 条临期提醒,得到 %d", count(pmID, "node_due_soon"))
	}
	if count(bhID, "node_due_soon") != 0 {
		t.Fatalf("非临期节点的负责人不应收到临期提醒: %d", count(bhID, "node_due_soon"))
	}
	if count(bhID, "node_overdue") != 1 || count(pmID, "node_overdue") != 1 {
		t.Fatalf("逾期一级应通知负责人与 PM: bh=%d pm=%d", count(bhID, "node_overdue"), count(pmID, "node_overdue"))
	}
	if count(ctoID, "node_overdue") != 0 || count(pmoID, "node_overdue") != 0 {
		t.Fatalf("一级不应通知 CTO / PMO")
	}
	// 再跑一遍:临期与一级都是进入时一次,不重复
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count(bhID, "node_overdue") != 1 || count(pmID, "node_due_soon") != 1 {
		t.Fatalf("临期与一级都是进入时一次: bh=%d pm_soon=%d", count(bhID, "node_overdue"), count(pmID, "node_due_soon"))
	}
	// 改到逾期 5 天(二级)与逾期 9 天(三级):每天提醒,CTO 与 PMO 进入名单
	over5 := time.Now().AddDate(0, 0, -5).Format("2006-01-02")
	over9 := time.Now().AddDate(0, 0, -9).Format("2006-01-02")
	e.must(pm, "PUT", base+"/ledger/due", map[string]any{"line": LineOffline, "key": offKey, "dueDate": over5, "reason": "供应商二次延期"})
	e.must(pm, "PUT", base+"/ledger/due", map[string]any{"line": LineMobile, "key": mobKey, "dueDate": over9, "reason": "移动端联调顺延"})
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	// bh:一级 1 条 + 二级 1 条(纸质签字的负责人);pm:一级 1 + 二级 1 + 三级 1(复印登记 PM 兼管)
	// cto:二级 + 三级 各 1;pmo:三级 1
	if count(bhID, "node_overdue") != 2 || count(pmID, "node_overdue") != 3 || count(ctoID, "node_overdue") != 2 || count(pmoID, "node_overdue") != 1 {
		t.Fatalf("二级三级的收件人: bh=%d pm=%d cto=%d pmo=%d", count(bhID, "node_overdue"), count(pmID, "node_overdue"), count(ctoID, "node_overdue"), count(pmoID, "node_overdue"))
	}
	// 当天再跑:二三级每天一次,不重复
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count(ctoID, "node_overdue") != 2 || count(pmoID, "node_overdue") != 1 {
		t.Fatalf("当天不应重复: cto=%d pmo=%d", count(ctoID, "node_overdue"), count(pmoID, "node_overdue"))
	}
	// 关闭后停止计时
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateResolved, "note": "先解决"})
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateClosed, "note": "关闭"})
	lv = e.ledgerOf(pm, pid)
	got(t, ledgerNodeByName(t, lv, "复印登记"), "grade", NodeGradeOffClock)
	got(t, dig(lv, "summary"), "maxOverdueDays", float64(5)) // 只剩纸质签字的二级
	// 列表筛选「有逾期节点」;摘要带台账汇总
	if _, list := e.list(admin, "/api/projects?progress=ledger_overdue"); len(list) != 1 || dig(list, "0", "id") != pid {
		t.Fatalf("ledger_overdue 筛选应只剩这条: %+v", list)
	}
	_, list := e.list(admin, "/api/projects")
	got(t, list, "0", "progress", "ledger", "total", float64(2))
	got(t, list, "0", "progress", "ledger", "done", float64(1))
	got(t, list, "0", "progress", "ledger", "overdue2", float64(1))
	// 大屏:按等级分组的节点清单与每条流程的进度
	ov := e.must(admin, "GET", "/api/overview?full=1", nil)
	if nodes := dig(ov, "ledger", "nodes").([]any); len(nodes) != 1 || dig(nodes, "0", "grade") != NodeGradeOverdue2 || dig(nodes, "0", "name") != "纸质签字" {
		t.Fatalf("大屏台账节点清单不符: %+v", dig(ov, "ledger"))
	}
	got(t, dig(ov, "ledger", "nodes", "0"), "projectName", "分级提醒流程")
	got(t, dig(ov, "ledger", "rows", "0"), "total", float64(2))
	got(t, dig(ov, "ledger", "rows", "0"), "done", float64(1))
	got(t, dig(ov, "ledger", "rows", "0"), "overdue", float64(1))
	got(t, dig(ov, "ledger", "rows", "0"), "maxOverdueDays", float64(5))
	got(t, dig(ov, "ledger", "rows", "0"), "phase", "running")

	// 调低阈值:逾期 5 天在 over2=1、over3=2 时变成三级
	e.must(admin, "PUT", "/api/admin/settings", map[string]any{"ledgerDueSoonDays": 1, "ledgerOverdue1Days": 1, "ledgerOverdue2Days": 1, "ledgerOverdue3Days": 2})
	got(t, ledgerNodeByName(t, e.ledgerOf(pm, pid), "纸质签字"), "grade", NodeGradeOverdue3)
	// 恢复默认,避免影响其他用例
	e.must(admin, "PUT", "/api/admin/settings", map[string]any{"ledgerDueSoonDays": 7, "ledgerOverdue1Days": 3, "ledgerOverdue2Days": 6, "ledgerOverdue3Days": 7})
	_ = cto
}

// 台账模式下不再产生阶段逾期、评审积压这类存量提醒(简报到期只看 current_stage>1,台账项目永远停在阶段 1;
// 终审积压只看 final_status,台账模式没有)——逾期提醒只按节点结束日的分级来。
func TestLedgerNoLegacyReminders(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, ctoID := e.createUser(admin, "张技术", RoleCTO)
	pmo, pmoID := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")
	pid := e.readyLedger(admin, pmo, pm, pmID, "无存量提醒流程")
	base := "/api/projects/" + pid
	e.fillLedger(pm, pid, due, "")
	// 起一轮评估(PM 主动要求),把提交时间拨到 4 天前(评审积压的门槛是 3 天);
	// 阶段截止日也拨到过去(存量模式会触发「阶段逾期」)
	rv := e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "请整体把关", "wantCto": true})
	if _, err := e.st.db.Exec(`UPDATE gate_reviews SET submitted_at = now() - interval '4 days' WHERE id = $1`, rv["id"].(string)); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.db.Exec(`UPDATE project_stages SET due_date = CURRENT_DATE - 2 WHERE project_id = $1`, pid); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	for _, who := range []struct {
		id   string
		kind string
	}{
		{ctoID, "review_aging"}, {pmID, "overdue"}, {ctoID, "overdue"}, {pmoID, "intake_final_aging"}, {pmID, "update_due"},
	} {
		var n int
		if err := e.st.db.QueryRow(`SELECT count(*) FROM notifications WHERE user_id = $1 AND kind = $2`, who.id, who.kind).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 0 {
			t.Fatalf("台账模式不应产生 %s 提醒,得到 %d", who.kind, n)
		}
	}
	// CTO 表决通过 → 进入推进中(顺带确认这一路径的收尾)
	got(t, e.must(cto, "POST", "/api/reviews/"+rv["id"].(string)+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": "整体可行",
	}), "status", ReviewApproved)
	got(t, e.project(pm, pid), "intake", "phase", PhaseRunning)
}

// 大屏 ledger.rows 只收已进入推进中 / 待确认的台账项目:还在分析的(唯一阶段未通过)不按 running
// 报出来,每行带 stalledDays(口径与列表接口 progress.stalledDays 一致);已进入推进中的台账项目
// 不再计入「已立项 · 分析中」的泳道(单列「推进中」)与阶段停留天数。
func TestLedgerOverviewRows(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")
	// 甲:分析提交,进入推进中;乙:还停在 PM 分析
	pidA := e.readyLedger(admin, pmo, pm, pmID, "台账大屏甲")
	baseA := "/api/projects/" + pidA
	e.fillLedger(pm, pidA, due, "")
	e.must(pm, "POST", baseA+"/reviews", map[string]any{"summary": "", "wantCto": false})

	// 把甲的进展事件拨到 6 天前:stalledDays 应为 6
	if _, err := e.st.db.Exec(`UPDATE events SET created_at = now() - interval '6 days' WHERE project_id = $1`, pidA); err != nil {
		t.Fatal(err)
	}

	ov := e.must(admin, "GET", "/api/overview?full=1", nil)
	if rows := dig(ov, "ledger", "rows").([]any); len(rows) != 1 || dig(rows, "0", "projectId") != pidA {
		t.Fatalf("ledger.rows 应只含已进入推进中的甲: %+v", dig(ov, "ledger"))
	}
	got(t, dig(ov, "ledger", "rows", "0"), "phase", "running")
	got(t, dig(ov, "ledger", "rows", "0"), "stalledDays", float64(6))
	got(t, dig(ov, "ledger"), "projects", float64(1))

	// 泳道:甲单列「推进中」;「已立项 · 分析中」为 0(还没有分析中的项目)
	keys := ov["stageKeys"].([]any)
	byStage := ov["byStage"].([]any)
	iIntake, iLedger := -1, -1
	for i, k := range keys {
		if k == "intake" {
			iIntake = i
		}
		if k == keyLedgerRunning {
			iLedger = i
		}
	}
	if iIntake < 0 || iLedger < 0 {
		t.Fatalf("泳道应同时有 intake 与 ledger_running: %v", keys)
	}
	if byStage[iLedger] != float64(1) || byStage[iIntake] != float64(0) {
		t.Fatalf("泳道计数: 推进中=%v 分析中=%v", byStage[iLedger], byStage[iIntake])
	}
	// 阶段停留:甲的那个已通过的阶段不再计入「分析定责」的平均停留;此刻没有任何分析中的阶段
	for _, raw := range dig(ov, "progress", "stageDays").([]any) {
		if sd := raw.(map[string]any); sd["key"] == "intake" {
			t.Fatalf("已进入推进中的台账项目不应计入阶段停留: %v", sd)
		}
	}

	// 乙进入 PM 分析(阶段进行中):落在「已立项 · 分析中」,阶段停留出现,台账 rows 仍只有甲
	pidB := e.readyLedger(admin, pmo, pm, pmID, "台账大屏乙")
	got(t, e.ledgerOf(pm, pidB), "phase", "intake")
	ov = e.must(admin, "GET", "/api/overview?full=1", nil)
	if rows := dig(ov, "ledger", "rows").([]any); len(rows) != 1 || dig(rows, "0", "projectId") != pidA {
		t.Fatalf("乙(还在分析)不应出现在 ledger.rows: %+v", dig(ov, "ledger"))
	}
	keys = ov["stageKeys"].([]any)
	byStage = ov["byStage"].([]any)
	iIntake, iLedger = -1, -1
	for i, k := range keys {
		if k == "intake" {
			iIntake = i
		}
		if k == keyLedgerRunning {
			iLedger = i
		}
	}
	if byStage[iLedger] != float64(1) || byStage[iIntake] != float64(1) {
		t.Fatalf("泳道计数: 推进中=%v 分析中=%v", byStage[iLedger], byStage[iIntake])
	}
	sawIntakeStageDays := false
	for _, raw := range dig(ov, "progress", "stageDays").([]any) {
		if sd := raw.(map[string]any); sd["key"] == "intake" {
			sawIntakeStageDays = true
		}
	}
	if !sawIntakeStageDays {
		t.Fatalf("分析中的台账项目应计入阶段停留: %+v", dig(ov, "progress", "stageDays"))
	}
}

// 大屏重做(2026-12-17,二次扩充)的状态轨:ledger.steps 把全部台账项目按七步报「N 条流程 · M 个任务」——
// 在分析的按细分环节报(待初析 / 待指派 / PM 分析中 / CTO 评估中),任务数按诊断出的问题节点计;
// 推进中的按全部节点计,ledger.nodeStates 是它按台账状态的拆分(合计 = 推进中的任务数);
// 待确认与已完成的按已处理完计。rows 里每条推进中的流程带「最紧的在办节点还剩几天」(没有计时中的节点时为 -1)。
// ledger.pmLoad 是 PM 负载(主负责 PM 按人头):流程数、在办节点、逾期、等确认、最紧剩余。
func TestLedgerOverviewSteps(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")

	// 待初析:只提交流程,PMO 还没做初级分析
	e.must(admin, "POST", "/api/processes", simplePayload("大屏待初析"))
	// 待指派:初析完成,还没指派 PM
	e.must(admin, "POST", "/api/processes", simplePayload("大屏待指派"))
	pidAssign := e.projectByName(admin, "大屏待指派")
	e.must(pmo, "PUT", "/api/projects/"+pidAssign+"/intake/triage", map[string]any{
		"value": "中", "complexity": "低", "priority": "medium", "conclusion": "纸质签字一处",
		"completeness": Complete, "done": true,
	})
	// PM 分析中:指派了 PM,分析还没提交
	pidAdvance := e.readyLedger(admin, pmo, pm, pmID, "大屏分析中")
	_ = pidAdvance
	// CTO 评估中:提交并起了评估(阶段在数据上是「评审中」)
	pidAssess := e.readyLedger(admin, pmo, pm, pmID, "大屏评估中")
	e.fillLedger(pm, pidAssess, due, "")
	e.must(pm, "POST", "/api/projects/"+pidAssess+"/reviews", map[string]any{"summary": "", "wantCto": true})
	// 推进中:不需要 CTO,提交即推进
	pidRun := e.readyLedger(admin, pmo, pm, pmID, "大屏推进中")
	e.fillLedger(pm, pidRun, due, "")
	e.must(pm, "POST", "/api/projects/"+pidRun+"/reviews", map[string]any{"summary": "", "wantCto": false})

	// stepOf 取状态轨某一步的 flows / tasks;stateOf 取推进中节点拆分某一格的数
	stepOf := func(ov map[string]any, step, field string) float64 {
		t.Helper()
		for _, raw := range dig(ov, "ledger", "steps").([]any) {
			if s := raw.(map[string]any); s["step"] == step {
				return s[field].(float64)
			}
		}
		t.Fatalf("ledger.steps 缺 %s: %v", step, dig(ov, "ledger", "steps"))
		return -1
	}
	stateOf := func(ov map[string]any, state string) float64 {
		t.Helper()
		for _, raw := range dig(ov, "ledger", "nodeStates").([]any) {
			if s := raw.(map[string]any); s["state"] == state {
				return s["count"].(float64)
			}
		}
		t.Fatalf("ledger.nodeStates 缺 %s: %v", state, dig(ov, "ledger", "nodeStates"))
		return -1
	}
	stateSum := func(ov map[string]any) float64 {
		t.Helper()
		sum := float64(0)
		for _, raw := range dig(ov, "ledger", "nodeStates").([]any) {
			sum += raw.(map[string]any)["count"].(float64)
		}
		return sum
	}
	// pmOf 取 PM 负载里某个人的某一格(找不到这个人时全部按 0 处理,方便断言「没有别人的行」)
	pmOf := func(ov map[string]any, field string) float64 {
		t.Helper()
		for _, raw := range dig(ov, "ledger", "pmLoad").([]any) {
			if s := raw.(map[string]any); s["userId"] == pmID {
				return s[field].(float64)
			}
		}
		return 0
	}
	pmRows := func(ov map[string]any) float64 {
		t.Helper()
		return float64(len(dig(ov, "ledger", "pmLoad").([]any)))
	}

	ov := e.must(admin, "GET", "/api/overview?full=1", nil)
	// 七步:五条流程各一步,每步 2 个任务(simplePayload 的流程诊断出 2 个问题节点)
	for _, want := range []struct {
		step         string
		flows, tasks float64
	}{
		{"triage", 1, 2}, {"assign", 1, 2}, {"advance", 1, 2}, {"assess", 1, 2}, {"running", 1, 2}, {"confirm", 0, 0}, {"done", 0, 0},
	} {
		if n := stepOf(ov, want.step, "flows"); n != want.flows {
			t.Fatalf("状态轨 %s 流程数应为 %v,得到 %v", want.step, want.flows, n)
		}
		if n := stepOf(ov, want.step, "tasks"); n != want.tasks {
			t.Fatalf("状态轨 %s 任务数应为 %v,得到 %v", want.step, want.tasks, n)
		}
	}
	// 推进中的两个节点都是待启动;拆分合计 = 推进中的任务数
	if n := stateOf(ov, NodeStatePendingStart); n != 2 {
		t.Fatalf("nodeStates 待启动应为 2,得到 %v", n)
	}
	if n := stateOf(ov, NodeStateRunning); n != 0 {
		t.Fatalf("nodeStates 推进中应为 0,得到 %v", n)
	}
	if stateSum(ov) != stepOf(ov, "running", "tasks") {
		t.Fatalf("nodeStates 合计 %v 应等于推进中任务数 %v", stateSum(ov), stepOf(ov, "running", "tasks"))
	}
	// 还在分析的项目不进 rows;rows 里只有推进中的那条
	if rows := dig(ov, "ledger", "rows").([]any); len(rows) != 1 || dig(rows, "0", "projectId") != pidRun {
		t.Fatalf("rows 应只含推进中的项目: %v", dig(ov, "ledger", "rows"))
	}
	// 还没有人开工:没有计时中的节点,最紧剩余天数是 -1
	got(t, dig(ov, "ledger", "rows", "0"), "minRemainDays", float64(-1))
	// PM 负载:陈昊名下 3 条流程(待初析 / 待指派的两条还没有 PM,不记在人名下)、
	// 2 个在办节点(推进中那条的待启动×2)、无逾期无等确认
	if n := pmRows(ov); n != 1 {
		t.Fatalf("PM 负载应只有陈昊一行,得到 %v 行", n)
	}
	if n := pmOf(ov, "flows"); n != 3 {
		t.Fatalf("PM 负载 flows 应为 3,得到 %v", n)
	}
	if n := pmOf(ov, "activeNodes"); n != 2 {
		t.Fatalf("PM 负载 activeNodes 应为 2,得到 %v", n)
	}
	if n := pmOf(ov, "overdueNodes") + pmOf(ov, "confirmNodes"); n != 0 {
		t.Fatalf("PM 负载逾期/等确认应为 0,得到 %v", n)
	}

	// PM 把总行节点开工:计时开始,行上的最紧剩余天数 = 距结束日的倒计时
	base := "/api/projects/" + pidRun
	v := e.intake(pm, pidRun)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string) // 纸质签字(线下)
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string) // 复印登记(线上,不支持移动端)
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateRunning, "note": "开工"})
	ov = e.must(admin, "GET", "/api/overview?full=1", nil)
	if remain := dig(ov, "ledger", "rows", "0", "minRemainDays").(float64); remain < 25 || remain > 30 {
		t.Fatalf("最紧剩余天数应在 25–30,得到 %v", remain)
	}
	if n := stateOf(ov, NodeStateRunning); n != 1 {
		t.Fatalf("nodeStates 推进中应为 1,得到 %v", n)
	}

	// 全部节点处理完 → 自动「待 PMO 确认」:状态轨从「推进中」挪一格,拆分随之清零
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateResolved, "note": "已解决"})
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateClosed, "note": "确认关闭"})
	// 把复印登记改成分行实施并拨到待开发(直接改库:分析已提交,方案字段锁定)
	if _, err := e.st.db.Exec(`UPDATE intake_node_plans SET impl = 'branch', state = 'pending_dev', state_note = '分行开发', state_at = now(), state_by = ''
		WHERE project_id = $1 AND node_key = $2`, pidRun, mobKey); err != nil {
		t.Fatal(err)
	}
	e.must(cto, "POST", base+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateDeveloping, "note": "排期开工"})
	e.must(cto, "POST", base+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateHandedTest, "note": "第一版联调通过"})
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateTesting, "note": "测试开始"})
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateReadyOnline, "note": "测试通过"})
	e.must(pm, "POST", base+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateOnline, "note": "已发布上线"})
	ov = e.must(admin, "GET", "/api/overview?full=1", nil)
	if n := stepOf(ov, "confirm", "flows"); n != 1 || stepOf(ov, "confirm", "tasks") != 2 {
		t.Fatalf("状态轨 confirm 应为 1 条流程 2 个任务,得到 %v/%v", stepOf(ov, "confirm", "flows"), stepOf(ov, "confirm", "tasks"))
	}
	if n := stepOf(ov, "running", "flows"); n != 0 || stepOf(ov, "running", "tasks") != 0 {
		t.Fatalf("状态轨 running 应清零,得到 %v/%v", stepOf(ov, "running", "flows"), stepOf(ov, "running", "tasks"))
	}
	if stateSum(ov) != 0 {
		t.Fatalf("流程进入待确认后拆分应清零,得到 %v", stateSum(ov))
	}
	got(t, dig(ov, "ledger", "rows", "0"), "phase", "confirm")

	// PMO 通过 → 已完成:挪到最后一格,rows 不再收它;PM 名下的流程数少一
	e.must(pmo, "POST", base+"/completion", map[string]any{"decision": "approve", "note": "全部节点处理完"})
	ov = e.must(admin, "GET", "/api/overview?full=1", nil)
	if n := stepOf(ov, "done", "flows"); n != 1 || stepOf(ov, "done", "tasks") != 2 {
		t.Fatalf("状态轨 done 应为 1 条流程 2 个任务,得到 %v/%v", stepOf(ov, "done", "flows"), stepOf(ov, "done", "tasks"))
	}
	if n := stepOf(ov, "confirm", "flows"); n != 0 {
		t.Fatalf("状态轨 confirm 应为 0,得到 %v", n)
	}
	for _, raw := range dig(ov, "ledger", "rows").([]any) {
		if dig(raw, "projectId") == pidRun {
			t.Fatalf("已完成的项目不应再进 rows: %v", dig(ov, "ledger", "rows"))
		}
	}
	if n := pmOf(ov, "flows"); n != 2 {
		t.Fatalf("PM 负载 flows 应为 2(一条已完成),得到 %v", n)
	}
	if n := pmOf(ov, "activeNodes"); n != 0 {
		t.Fatalf("PM 负载 activeNodes 应为 0,得到 %v", n)
	}

	// ---- 矩阵墙(2026-12-17 大屏二次重做):rows[].cells 按节点在流程里的先后(步骤序号)排,
	// 每格带状态与分级;rows[].overdue1/2/3 逐级分列。造一条昨天结束日的流程:线下节点开工即逾期一级。
	dueYesterday := time.Now().AddDate(0, 0, -1).Format("2006-01-02")
	pidLate := e.readyLedger(admin, pmo, pm, pmID, "大屏逾期甲")
	e.fillLedger(pm, pidLate, dueYesterday, "")
	e.must(pm, "POST", "/api/projects/"+pidLate+"/reviews", map[string]any{"summary": "", "wantCto": false})
	vLate := e.intake(pm, pidLate)
	offLate := dig(vLate, "lines", "0", "nodes", "0", "key").(string) // 纸质签字(线下,步骤 3)
	e.must(pm, "POST", "/api/projects/"+pidLate+"/ledger/state", map[string]any{"line": LineOffline, "key": offLate, "to": NodeStateRunning, "note": "开工"})
	ov = e.must(admin, "GET", "/api/overview?full=1", nil)
	var late map[string]any
	for _, raw := range dig(ov, "ledger", "rows").([]any) {
		if r := raw.(map[string]any); r["projectId"] == pidLate {
			late = r
			break
		}
	}
	if late == nil {
		t.Fatalf("逾期流程应进 rows: %v", dig(ov, "ledger", "rows"))
	}
	got(t, late, "overdue", float64(1))
	got(t, late, "overdue1", float64(1))
	got(t, late, "overdue2", float64(0))
	got(t, late, "overdue3", float64(0))
	got(t, late, "maxOverdueDays", float64(1))
	cells := dig(late, "cells").([]any)
	if len(cells) != 2 {
		t.Fatalf("矩阵格应有 2 个,得到 %d: %v", len(cells), cells)
	}
	// 步骤序号在前的复印登记(步骤 2)排第一:没开工 → 未开始,不计时
	got(t, cells, "0", "state", NodeStatePendingStart)
	got(t, cells, "0", "grade", NodeGradeNotStarted)
	// 纸质签字(步骤 3)开工且过了结束日一天 → 推进中 / 逾期一级
	got(t, cells, "1", "state", NodeStateRunning)
	got(t, cells, "1", "grade", NodeGradeOverdue1)
}

// 原因分析先行(2026-12-16 新规则):原因没写齐时写实施方案字段(plan / impl / dueDate / ownerId)
// 一律 400「先完成原因分析，才能录入实施方案」且整笔不落库;只写原因与交由不受影响;
// 原因从全齐变回不齐时已写的实施方案保留但不可再改,补回原因后恢复;存量项目不受影响
// (intake_loop_e2e_test.go 的存量用例里不互通节点仍只写方案不写原因)。
func TestLedgerReasonAnalysisFirst(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")
	pid := e.readyLedger(admin, pmo, pm, pmID, "原因先行流程")
	base := "/api/projects/" + pid
	sol := base + "/intake/solution"
	v := e.intake(pm, pid)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string)

	// 第一步是原因分析:两个字段组都还缺
	got(t, v, "analysisStep", "reason")
	got(t, v, "reasonsComplete", false)
	got(t, v, "reasonsLeft", float64(2))

	e.confirmChart(pm, pid)
	// 原因没写齐:同一笔里带实施方案字段 → 400,整笔不落库(连原因也不写进去)
	e.fail(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底", "plan": "影像化归档", "dueDate": due},
	}}, 400, "先完成原因分析，才能录入实施方案")
	v = e.intake(pm, pid)
	got(t, v, "lines", "0", "nodes", "0", "reason", "")
	got(t, v, "lines", "0", "nodes", "0", "plan", "")
	got(t, v, "lines", "0", "nodes", "0", "dueDate", "")

	// 负责人与结束日同样被拦(负责人校验在原因这道门之后)
	e.fail(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "ownerId": pmID},
	}}, 400, "先完成原因分析，才能录入实施方案")

	// 只写原因:可以(值没变的方案字段不算写)
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底"},
	}})
	v = e.intake(pm, pid)
	got(t, v, "analysisStep", "reason")
	got(t, v, "reasonsLeft", float64(1))
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": mobKey, "line": LineMobile, "reason": "登记台只有网页"},
	}})
	v = e.intake(pm, pid)
	got(t, v, "analysisStep", "plan")
	got(t, v, "reasonsComplete", true)
	got(t, v, "reasonsLeft", float64(0))

	// 原因写齐后:实施方案可写(结束日、负责人、怎么线上化)
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "plan": "影像化归档", "dueDate": due},
		{"key": mobKey, "line": LineMobile, "plan": "接入移动端待办", "dueDate": due},
	}})
	got(t, e.intake(pm, pid), "lines", "0", "nodes", "0", "plan", "影像化归档")

	// 有人把原因清空:原因缺口回来,已写的实施方案保留,但不能再改
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": mobKey, "line": LineMobile, "reason": ""},
	}})
	v = e.intake(pm, pid)
	got(t, v, "analysisStep", "reason")
	got(t, v, "reasonsComplete", false)
	got(t, v, "reasonsLeft", float64(1))
	got(t, v, "lines", "2", "nodes", "0", "plan", "接入移动端待办") // 方案保留
	got(t, v, "lines", "2", "nodes", "0", "dueDate", due)
	e.fail(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "plan": "换个写法"},
	}}, 400, "先完成原因分析，才能录入实施方案")
	// 补回原因后恢复
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": mobKey, "line": LineMobile, "reason": "登记台只有网页(补)"},
	}})
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "plan": "影像化归档(改版)"},
	}})
	got(t, e.intake(pm, pid), "lines", "0", "nodes", "0", "plan", "影像化归档(改版)")

	// 提交门槛叠在其上:原因全齐 + 实施方案全齐 + 流程完整性 → 不需要 CTO 时提交直接进入推进中
	sk := e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false})
	if sk["skipped"] != true {
		t.Fatalf("提交应跳过评估直接进入推进中: %+v", sk)
	}
	got(t, e.project(pm, pid), "intake", "phase", PhaseRunning)
}

// 大屏矩阵墙的行(2026-12-23,ledger.flows):每条在途的台账项目一条,六步都在内,
// 每行带所在步、在这步停了几天(stepDays)与「推进中」这一步总共几天(runDays);
// 推进中 / 待确认的行每格节点带停留天数(在办 = 在当前状态停了几天;办结 = 从上台账到办结共几天),
// 分析中的行还没有台账,Cells 为空。rows(仍只收推进中 / 待确认,PMO 进度总览用)不受影响。
func TestLedgerOverviewFlows(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")

	// 甲:3 天前进入推进中。「纸质签字」已办结——它的台账事件拨到 9 天前、办结的 state_at 拨到
	//     2 天前,办结天数应算 7;「复印登记」还挂在待启动,state_at 拨到 5 天前,应算停了 5 天
	pidA := e.readyLedger(admin, pmo, pm, pmID, "大屏墙甲")
	baseA := "/api/projects/" + pidA
	e.fillLedger(pm, pidA, due, "")
	e.must(pm, "POST", baseA+"/reviews", map[string]any{"summary": "", "wantCto": false})
	lv := e.ledgerOf(pm, pidA)
	offKey := dig(ledgerNodeByName(t, lv, "纸质签字"), "nodeKey").(string)
	mobKey := dig(ledgerNodeByName(t, lv, "复印登记"), "nodeKey").(string)
	e.must(pm, "POST", baseA+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateRunning, "note": "开工"})
	e.must(pm, "POST", baseA+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateResolved, "note": "做完了"})
	e.must(pm, "POST", baseA+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateClosed, "note": "PM 确认关闭"})
	if _, err := e.st.db.Exec(`UPDATE projects SET intake_passed_at = now() - interval '3 days' WHERE id = $1`, pidA); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.db.Exec(`UPDATE intake_node_plans SET state_at = now() - interval '5 days' WHERE project_id = $1 AND node_key = $2`, pidA, mobKey); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.db.Exec(`UPDATE events SET created_at = now() - interval '9 days' WHERE project_id = $1 AND detail->>'nodeKey' = $2`, pidA, offKey); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.db.Exec(`UPDATE intake_node_plans SET state_at = now() - interval '2 days' WHERE project_id = $1 AND node_key = $2`, pidA, offKey); err != nil {
		t.Fatal(err)
	}

	// 乙:刚指派 PM,停在「PM 分析中」;丙:提交评估,停在「CTO 评估中」(提交时间拨到 4 天前)
	pidB := e.readyLedger(admin, pmo, pm, pmID, "大屏墙乙")
	pidC := e.readyLedger(admin, pmo, pm, pmID, "大屏墙丙")
	e.fillLedger(pm, pidC, due, "")
	e.must(pm, "POST", "/api/projects/"+pidC+"/reviews", map[string]any{"summary": "", "wantCto": true})
	if _, err := e.st.db.Exec(`UPDATE gate_reviews SET submitted_at = now() - interval '4 days' WHERE project_id = $1`, pidC); err != nil {
		t.Fatal(err)
	}

	ov := e.must(admin, "GET", "/api/overview?full=1", nil)
	flows := dig(ov, "ledger", "flows").([]any)
	if len(flows) != 3 {
		t.Fatalf("在途的甲乙丙都应上墙,得到 %d 条: %+v", len(flows), dig(ov, "ledger", "flows"))
	}
	byID := map[string]map[string]any{}
	for _, raw := range flows {
		f := raw.(map[string]any)
		byID[f["projectId"].(string)] = f
	}
	// 甲:推进中,这一步停了 3 天;办结格 7 天完成,待启动格停 5 天
	fa := byID[pidA]
	got(t, fa, "step", "running")
	got(t, fa, "stepDays", float64(3))
	got(t, fa, "runDays", float64(3))
	got(t, fa, "total", float64(2))
	got(t, fa, "done", float64(1))
	cells := fa["cells"].([]any)
	if len(cells) != 2 {
		t.Fatalf("甲应有两格: %+v", cells)
	}
	seenDone, seenState := false, false
	for _, raw := range cells {
		c := raw.(map[string]any)
		switch c["state"] {
		case NodeStateClosed:
			seenDone = true
			got(t, c, "daysKind", "done")
			got(t, c, "days", float64(7))
		case NodeStatePendingStart:
			seenState = true
			got(t, c, "daysKind", "state")
			got(t, c, "days", float64(5))
		}
	}
	if !seenDone || !seenState {
		t.Fatalf("甲的两格应有已关闭与待启动: %+v", cells)
	}
	// rows 不受影响:仍只有推进中的甲
	if rows := dig(ov, "ledger", "rows").([]any); len(rows) != 1 || dig(rows, "0", "projectId") != pidA {
		t.Fatalf("ledger.rows 应仍只含甲: %+v", dig(ov, "ledger", "rows"))
	}
	// 乙:PM 分析中,今天进的分析(0 天),没有格子、runDays 不适用
	fb := byID[pidB]
	got(t, fb, "step", "advance")
	got(t, fb, "stepDays", float64(0))
	got(t, fb, "runDays", float64(-1))
	if c := dig(fb, "cells").([]any); len(c) != 0 {
		t.Fatalf("分析中的乙不应有格子: %+v", c)
	}
	// 丙:CTO 评估中,提交后停了 4 天
	got(t, byID[pidC], "step", "assess")
	got(t, byID[pidC], "stepDays", float64(4))

	// 甲剩下的节点也办结 → 自动转「待 PMO 确认」:runDays 定格为「进入推进中到转待确认」的 3 天,
	// stepDays 从转待确认起算(今天,0 天);rows 里也应换成待确认的甲
	e.must(pm, "POST", baseA+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateRunning, "note": "开工"})
	e.must(pm, "POST", baseA+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateResolved, "note": "做完了"})
	e.must(pm, "POST", baseA+"/ledger/state", map[string]any{"line": LineMobile, "key": mobKey, "to": NodeStateClosed, "note": "PM 确认关闭"})
	ov = e.must(admin, "GET", "/api/overview?full=1", nil)
	sawConfirm := false
	for _, raw := range dig(ov, "ledger", "flows").([]any) {
		f := raw.(map[string]any)
		if f["projectId"] == pidA {
			sawConfirm = true
			got(t, f, "step", "confirm")
			got(t, f, "runDays", float64(3))
			got(t, f, "stepDays", float64(0))
		}
	}
	if !sawConfirm {
		t.Fatalf("待确认的甲应还在墙上: %+v", dig(ov, "ledger", "flows"))
	}
	if rows := dig(ov, "ledger", "rows").([]any); len(rows) != 1 || dig(rows, "0", "phase") != "confirm" {
		t.Fatalf("待确认的甲应进 rows: %+v", dig(ov, "ledger", "rows"))
	}
	_ = cto
}

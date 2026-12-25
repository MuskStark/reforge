package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// 端到端:推进监控(2026-11-30)。连真实 PostgreSQL、走真实路由表,覆盖:
// 交由 → 写原因 → 等确认 → 确认完成的整条链、收回(我自己来写)、催一催的权限与当日去重、
// 列表与详情的 progress 字段与筛选排序、阶段截止日在进入阶段时写入与存量迁移补齐、三条每日提醒。

// findProgressUnit 在 progress.units 里按 key 找单元(默认取顶层的 progress;path 指定别的位置)
func findProgressUnit(t *testing.T, v map[string]any, key string, path ...string) map[string]any {
	t.Helper()
	if len(path) == 0 {
		path = []string{"progress"}
	}
	units, ok := dig(v, append(path, "units")...).([]any)
	if !ok {
		t.Fatalf("响应里没有 units: %v", v)
	}
	for _, raw := range units {
		if u := raw.(map[string]any); u["key"] == key {
			return u
		}
	}
	t.Fatalf("找不到推进单元 %s: %v", key, v)
	return nil
}

func nodeUnitKey(line, nodeKey string) string { return "node:" + line + ":" + nodeKey }

// ---- 主链:交由(带截止日)→ 写原因 → 等确认 → 确认 → 完成;收回;催一催 ----

func TestProgressNodeLoop(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	// 交由时带原因截止日、收回连截止日一起清,是存量推进监控的语义;台账模式的结束日属于实施方案,
	// 在原因写齐之前不可写(见 ledger_e2e_test.go 的 TestLedgerReasonAnalysisFirst)
	e.useLegacyTemplates(admin)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "李经理", RolePM)
	bh, bhID := e.createUser(admin, "王经办", RoleHandler)
	bh2, bh2ID := e.createUser(admin, "赵经办", RoleHandler)
	outsider, _ := e.createUser(admin, "路人甲", RoleHandler)

	pid := e.readyForIntake(admin, pmo, pm, pmID, "推进监控主链流程")
	base := "/api/projects/" + pid
	sol := base + "/intake/solution"
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bh2ID, "role": RoleHandler, "action": "add"})

	v := e.intake(pm, pid)
	nodeKey := dig(v, "lines", "0", "nodes", "0", "key").(string) // 线下第 1 个:发票粘贴与签字
	otherKey := dig(v, "lines", "0", "nodes", "1", "key").(string)
	key := nodeUnitKey(LineOffline, nodeKey)

	// ---- 交由(带截止日):详情里出现 wait 单元,owner 是王经办,截止日带出去 ----
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": nodeKey, "line": LineOffline, "assigneeId": bhID, "dueDate": "2026-12-31"},
	}})
	proj := e.project(pm, pid)
	u := findProgressUnit(t, proj, key)
	got(t, u, "state", ProgWait)
	got(t, u, "ownerId", bhID)
	got(t, u, "ownerName", "王经办")
	got(t, u, "dueDate", "2026-12-31")
	got(t, u, "mine", false)
	got(t, proj, "progress", "state", ProgWait)
	if _, ok := dig(proj, "progress", "waitDays").(float64); !ok {
		t.Fatalf("progress 应带 waitDays 字段: %v", dig(proj, "progress"))
	}

	// 工作台:王经办的一组里带 line 与 nodeKey,方便直达;李经理没有这一条
	mine := e.mustArray(bh, "GET", "/api/me/progress", nil)
	if len(mine) != 1 || dig(mine, "0", "projectId") != pid {
		t.Fatalf("王经办的工作台应有且只有一组: %+v", mine)
	}
	got(t, mine, "0", "projectName", "推进监控主链流程")
	got(t, mine, "0", "leadPmName", "李经理")
	got(t, mine, "0", "stageNo", float64(1))
	got(t, mine, "0", "units", "0", "key", key)
	got(t, mine, "0", "units", "0", "line", LineOffline)
	got(t, mine, "0", "units", "0", "nodeKey", nodeKey)
	got(t, mine, "0", "units", "0", "mine", true)
	// 李经理自己该写的原因也是 Mine,但那是他自己的事,不是「别人请他帮忙」:这张清单对他必须是空的
	if pmMine := e.mustArray(pm, "GET", "/api/me/progress", nil); len(pmMine) != 0 {
		t.Fatalf("PM 的工作台不应出现「请你帮忙的」(自己该写的不算): %+v", pmMine)
	}

	// ---- 王经办写原因 → 等李经理确认 ----
	e.must(bh, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": nodeKey, "line": LineOffline, "reason": "财务要求核对发票原件并手写签字"},
	}})
	proj = e.project(pm, pid)
	u = findProgressUnit(t, proj, key)
	got(t, u, "state", ProgWait)
	got(t, u, "ownerId", pmID)
	got(t, u, "title", "确认「发票粘贴与签字」的原因")
	got(t, u, "action", "confirm")
	// 确认的门槛:权限之外的状态要一一说清
	e.fail(outsider, "POST", base+"/intake/nodes/confirm", map[string]any{"line": LineOffline, "key": nodeKey}, 404, "项目不存在") // 项目外的人看不到这个项目
	e.fail(bh, "POST", base+"/intake/nodes/confirm", map[string]any{"line": LineOffline, "key": nodeKey}, 403, "权限")
	e.fail(pm, "POST", base+"/intake/nodes/confirm", map[string]any{"line": LineOffline, "key": "m:99:nope"}, 400, "诊断结果")
	e.fail(pm, "POST", base+"/intake/nodes/confirm", map[string]any{"line": LineOffline, "key": otherKey}, 400, "还没写")

	// ---- 确认:单元完成,BH 收到通知,动态与事件都记一笔 ----
	e.must(pm, "POST", base+"/intake/nodes/confirm", map[string]any{"line": LineOffline, "key": nodeKey})
	if !hasText(e.must(bh, "GET", "/api/notifications", nil)["list"], "intake_node_confirmed", "已确认你写的「发票粘贴与签字」的原因") {
		t.Fatalf("王经办应收到确认通知")
	}
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "intake_node_confirmed") {
		t.Fatalf("确认应记入动态")
	}
	e.fail(pm, "POST", base+"/intake/nodes/confirm", map[string]any{"line": LineOffline, "key": nodeKey}, 409, "已经确认")
	proj = e.project(pm, pid)
	u = findProgressUnit(t, proj, key)
	got(t, u, "state", ProgDone)
	got(t, u, "done", true)

	// ---- 收回:交出去、原因还没写的可以收回来自己写 ----
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": otherKey, "line": LineOffline, "assigneeId": bh2ID},
	}})
	e.fail(outsider, "POST", base+"/intake/nodes/takeover", map[string]any{"line": LineOffline, "key": otherKey}, 404, "项目不存在") // 项目外的人看不到这个项目
	e.fail(pm, "POST", base+"/intake/nodes/takeover", map[string]any{"line": LineOffline, "key": nodeKey}, 400, "不能收回")
	e.must(pm, "POST", base+"/intake/nodes/takeover", map[string]any{"line": LineOffline, "key": otherKey})
	if !hasText(e.must(bh2, "GET", "/api/notifications", nil)["list"], "intake_node_taken_back", "收回去自己写了，你不用再写") {
		t.Fatalf("赵经办应收到收回通知")
	}
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "intake_node_taken_back") {
		t.Fatalf("收回应记入动态")
	}
	proj = e.project(pm, pid)
	u = findProgressUnit(t, proj, nodeUnitKey(LineOffline, otherKey))
	got(t, u, "state", ProgTodo)
	got(t, u, "ownerId", pmID)
	e.fail(pm, "POST", base+"/intake/nodes/takeover", map[string]any{"line": LineOffline, "key": otherKey}, 400, "不用收回")

	// ---- 节点截止日:空串清除,清掉后回落到所在阶段的截止日 ----
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": otherKey, "line": LineOffline, "assigneeId": bh2ID, "dueDate": "2026-12-25"},
	}})
	got(t, findProgressUnit(t, e.project(pm, pid), nodeUnitKey(LineOffline, otherKey)), "dueDate", "2026-12-25")
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": otherKey, "line": LineOffline, "dueDate": ""},
	}})
	stageDue := dig(e.project(pm, pid), "stages", "0", "dueDate").(string)
	got(t, findProgressUnit(t, e.project(pm, pid), nodeUnitKey(LineOffline, otherKey)), "dueDate", stageDue)

	// ---- 催一催:权限、去重、等 CTO 的不能单独催 ----
	e.fail(pm, "POST", base+"/progress/remind", map[string]any{"key": ""}, 400, "缺少")
	e.fail(pm, "POST", base+"/progress/remind", map[string]any{"key": "node:offline:zzz"}, 404, "没有这一项")
	e.fail(outsider, "POST", base+"/progress/remind", map[string]any{"key": key}, 404, "项目不存在") // 项目外的人看不到这个项目
	e.fail(bh, "POST", base+"/progress/remind", map[string]any{"key": nodeUnitKey(LineOffline, otherKey)}, 403, "权限")

	// 交出去还没写的(收回后的 otherKey 重新交给王经办):催一次来一条,再催不重复
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": otherKey, "line": LineOffline, "assigneeId": bhID, "dueDate": "2026-12-20"},
	}})
	key2 := nodeUnitKey(LineOffline, otherKey)
	e.must(pm, "POST", base+"/progress/remind", map[string]any{"key": key2})
	if !hasText(e.must(bh, "GET", "/api/notifications", nil)["list"], "progress_reminded", "本来 12-20 要完成") {
		t.Fatalf("王经办应收到提醒,文案带截止日")
	}
	var n int
	if err := e.st.db.QueryRow(`SELECT count(*) FROM notifications WHERE kind = 'progress_reminded'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("应只有一条提醒通知,得到 %d", n)
	}
	e.must(pm, "POST", base+"/progress/remind", map[string]any{"key": key2}) // 再催:200 但当天不重复
	if err := e.st.db.QueryRow(`SELECT count(*) FROM notifications WHERE kind = 'progress_reminded'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("同一单元每人每天只发一条,得到 %d", n)
	}
	// 已完成的单元不用催
	e.fail(pm, "POST", base+"/progress/remind", map[string]any{"key": key}, 400, "已经完成")
	// 等 CTO 的单元不能单独催
	e.must(pm, "POST", base+"/intake/cto-support", map[string]any{"action": "request", "note": "电子档案合规性需要预判"})
	e.fail(pm, "POST", base+"/progress/remind", map[string]any{"key": "support"}, 400, "不能单独提醒")

	// ---- 大屏的 progress 聚合 ----
	ov := e.must(admin, "GET", "/api/overview?full=1", nil)
	po, ok := dig(ov, "progress").(map[string]any)
	if !ok {
		t.Fatalf("overview?full=1 应带 progress 对象: %v", ov)
	}
	if _, ok := dig(po, "stageDays").([]any); !ok {
		t.Fatalf("progress 应带 stageDays 数组: %v", po)
	}
	waiting, ok := dig(po, "waitingOn").([]any)
	if !ok || len(waiting) == 0 {
		t.Fatalf("大屏应有「在等谁」: %v", po)
	}
	got(t, waiting, "0", "userId", bhID)
	got(t, waiting, "0", "name", "王经办")
	if dig(po, "stageDays").([]any) != nil {
		for _, raw := range dig(po, "stageDays").([]any) {
			sd := raw.(map[string]any)
			if _, ok := dig(sd, "avgDays").(float64); !ok {
				t.Fatalf("stageDays 应带 avgDays: %v", sd)
			}
			break
		}
	}
}

// ---- 列表:progress 摘要、筛选与默认排序 ----

func TestProgressListAndFilter(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "李经理", RolePM)

	pid := e.readyForIntake(admin, pmo, pm, pmID, "推进监控筛选甲")
	e.makeOldFlow(pid) // 老流程台账项目:单元是逐节点的原因 / 方案(新流程的核实 / 动议单元见 branch_e2e_test.go)
	// 没提交流程的第二个项目:还没指派 PM,一律顺利
	if code, _ := e.req(admin, "POST", "/api/processes", travelPayload("推进监控筛选乙")); code != 201 {
		t.Fatalf("提交流程期望 201")
	}
	pid2 := e.projectByName(admin, "推进监控筛选乙")

	// 甲:回拨分派事件 6 天(预期 10 天的门槛是 5 天)→ 没动静
	if _, err := e.st.db.Exec(`UPDATE events SET created_at = now() - interval '6 days' WHERE project_id = $1`, pid); err != nil {
		t.Fatal(err)
	}

	// 默认排序:要紧的在前;每个项目都带 progress 对象(不能是 null)
	_, list := e.list(admin, "/api/projects")
	if len(list) != 2 {
		t.Fatalf("应有 2 个项目: %d", len(list))
	}
	got(t, list, "0", "id", pid)
	got(t, list, "0", "progress", "state", ProgStall)
	if s, _ := dig(list, "0", "progress", "reason").(string); !strings.Contains(s, "没动") {
		t.Fatalf("stall 的一句话应是「没动静」口径: %s", s)
	}
	got(t, list, "1", "id", pid2)
	got(t, list, "1", "progress", "state", ProgOK)

	// 筛选:attention = stall + late + block
	_, list = e.list(admin, "/api/projects?progress=attention")
	if len(list) != 1 || dig(list, "0", "id") != pid {
		t.Fatalf("attention 应只含没动静的甲: %+v", list)
	}
	if _, list = e.list(admin, "/api/projects?progress=ok"); len(list) != 1 || dig(list, "0", "id") != pid2 {
		t.Fatalf("ok 应只含乙: %+v", list)
	}
	if _, list = e.list(admin, "/api/projects?progress=wait"); len(list) != 0 {
		t.Fatalf("wait 不应有: %+v", list)
	}

	// 搁置的项目 progress 一律 ok,且照样带对象
	e.must(admin, "POST", "/api/projects/"+pid+"/status", map[string]any{"status": ProjOnHold, "note": "等预算"})
	_, list = e.list(admin, "/api/projects?status=on_hold")
	if len(list) != 1 || dig(list, "0", "progress", "state") != ProgOK {
		t.Fatalf("搁置的项目 progress 应为 ok: %+v", list)
	}
	// 详情同样带对象(不能是 null),没指派 PM 的项目也是
	got(t, e.project(admin, pid), "progress", "state", ProgOK)
	got(t, e.project(admin, pid2), "progress", "state", ProgOK)
}

// ---- 阶段截止日:进入时写入、PATCH 修改、存量迁移补齐 ----

func TestProgressStageDueDates(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	e.useLegacyTemplates(admin) // 阶段截止日(进入补齐、PATCH、回退)是存量七阶段的多阶段口径
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pm, pmID := e.createUser(admin, "李经理", RolePM)

	if code, _ := e.req(admin, "POST", "/api/processes", processPayload("推进监控截止日流程")); code != 201 {
		t.Fatalf("提交流程期望 201")
	}
	pid := e.projectByName(admin, "推进监控截止日流程")
	base := "/api/projects/" + pid
	// 结束日按数据库会话时区的日历算(entered_at::date + 预期天数);期望值也从库里取同一份日历,
	// 数据库容器不是东八区时,本地午夜前后 Go 的「今天」和库里的「今天」会差一天
	days := func(n int) string {
		e.t.Helper()
		var s string
		if err := e.st.db.QueryRow(`SELECT (CURRENT_DATE + $1::int)::text`, n).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}

	// 待指派时没有截止日;首位 PM 到岗 → 阶段 1 = 今天 + 10(分析立项的预期天数)
	got(t, e.project(admin, pid), "stages", "0", "dueDate", "")
	e.must(admin, "PUT", base+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	got(t, e.project(admin, pid), "stages", "0", "dueDate", days(10))

	// PATCH stageDueDate:管理员改当前阶段的截止日;格式要合法;空串清除
	e.fail(admin, "PATCH", base, map[string]any{"stageDueDate": "2027-13-99"}, 400, "格式")
	e.must(admin, "PATCH", base, map[string]any{"stageDueDate": "2027-01-15"})
	got(t, e.project(admin, pid), "stages", "0", "dueDate", "2027-01-15")

	// 关卡通过自动进入阶段 2 → 截止日 = 今天 + 10(需求确认的预期天数)
	e.must(admin, "PATCH", base, map[string]any{"value": "高", "complexity": "中"})
	e.fillIntake(pm, pid)
	rid, _ := e.submit(pm, pid, "请评审")
	e.approveIntake(cto, pid, rid)
	e.finalIntake(admin, pid, FinalPassed, "")
	proj := e.project(pm, pid)
	got(t, proj, "currentStage", float64(2))
	got(t, proj, "stages", "1", "dueDate", days(10))

	// 存量迁移:清掉截止日并把进入时间回拨 3 天,补出来的是「进入日 + 预期天数」= 今天 + 7
	if _, err := e.st.db.Exec(`UPDATE project_stages SET due_date = NULL, entered_at = now() - interval '3 days'
		WHERE project_id = $1 AND seq = 2`, pid); err != nil {
		t.Fatal(err)
	}
	if err := e.st.EnsureStageDueDates(context.Background()); err != nil {
		t.Fatalf("存量迁移失败: %v", err)
	}
	got(t, e.project(pm, pid), "stages", "1", "dueDate", days(7))

	// 回退到阶段 1:阶段 1 的截止日还在;清掉后再回退不会发生,但回退目标阶段没截止日时按进入日补
	if _, err := e.st.db.Exec(`UPDATE project_stages SET due_date = NULL WHERE project_id = $1 AND seq = 1`, pid); err != nil {
		t.Fatal(err)
	}
	e.must(pm, "POST", base+"/stages/1/enter", map[string]any{"reason": "承接方案要重做"})
	proj = e.project(pm, pid)
	got(t, proj, "currentStage", float64(1))
	got(t, proj, "stages", "0", "dueDate", days(10)) // 回退当天进入 + 10
}

// ---- 三条每日提醒:触发与不重复 ----

func TestProgressReminders(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, ctoID := e.createUser(admin, "张技术", RoleCTO)
	pmo, pmoID := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "李经理", RolePM)
	bh, bhID := e.createUser(admin, "王经办", RoleHandler)

	pid := e.readyForIntake(admin, pmo, pm, pmID, "推进监控提醒流程")
	e.makeOldFlow(pid) // 老流程:确认流程图之后写节点原因(新流程要先提交分支判断)
	base := "/api/projects/" + pid
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})

	count := func(userID, kind string) int {
		e.t.Helper()
		var n int
		if err := e.st.db.QueryRow(`SELECT count(*) FROM notifications WHERE user_id = $1 AND kind = $2`, userID, kind).Scan(&n); err != nil {
			e.t.Fatal(err)
		}
		return n
	}

	// ---- 节点原因:交由后原因为空,满 2 天提醒被交由的经办 ----
	e.confirmChart(pm, pid)
	v := e.intake(pm, pid)
	nodeKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": nodeKey, "line": LineOffline, "assigneeId": bhID},
	}})
	if _, err := e.st.db.Exec(`UPDATE intake_node_plans SET assigned_at = now() - interval '2 days'
		WHERE project_id = $1 AND node_key = $2`, pid, nodeKey); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatalf("定时任务执行失败: %v", err)
	}
	if count(bhID, "node_reason_aging") != 1 {
		t.Fatalf("王经办应收到 1 条节点原因提醒,得到 %d", count(bhID, "node_reason_aging"))
	}
	if !hasText(e.must(bh, "GET", "/api/notifications", nil)["list"], "node_reason_aging", "交给你写的「发票粘贴与签字」的原因，已经 2 天了") {
		t.Fatalf("提醒文案不符")
	}
	// 满 5 天:同时提醒主负责 PM
	if _, err := e.st.db.Exec(`UPDATE intake_node_plans SET assigned_at = now() - interval '5 days'
		WHERE project_id = $1 AND node_key = $2`, pid, nodeKey); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count(pmID, "node_reason_aging") != 1 {
		t.Fatalf("李经理应收到 1 条,得到 %d", count(pmID, "node_reason_aging"))
	}
	if !hasText(e.must(pm, "GET", "/api/notifications", nil)["list"], "node_reason_aging", "王经办还没写「发票粘贴与签字」的原因，已经 5 天了") {
		t.Fatalf("PM 的提醒文案不符")
	}
	// 同一天重复跑不重复发
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count(bhID, "node_reason_aging") != 1 || count(pmID, "node_reason_aging") != 1 {
		t.Fatalf("当天不应重复提醒: bh=%d pm=%d", count(bhID, "node_reason_aging"), count(pmID, "node_reason_aging"))
	}

	// ---- 没动静:项目 stall 提醒主负责 PM;超过预期天数再通知 CTO 与 PMO ----
	if _, err := e.st.db.Exec(`UPDATE events SET created_at = now() - interval '6 days' WHERE project_id = $1`, pid); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count(pmID, "progress_stalled") != 1 {
		t.Fatalf("李经理应收到 1 条没动静提醒,得到 %d", count(pmID, "progress_stalled"))
	}
	if !hasText(e.must(pm, "GET", "/api/notifications", nil)["list"], "progress_stalled", "6 天没动了，还差") {
		t.Fatalf("没动静的文案不符")
	}
	// 6 天没超过预期(10 天),CTO 与 PMO 不收
	if count(ctoID, "progress_stalled_lead") != 0 || count(pmoID, "progress_stalled_lead") != 0 {
		t.Fatalf("未超预期天数不应通知 CTO / PMO")
	}
	// 回拨 12 天(≥ 预期 10):PM 那条当天已发过(dedupe),CTO 与 PMO 收到
	if _, err := e.st.db.Exec(`UPDATE events SET created_at = now() - interval '12 days' WHERE project_id = $1`, pid); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count(pmID, "progress_stalled") != 1 || count(ctoID, "progress_stalled_lead") != 1 || count(pmoID, "progress_stalled_lead") != 1 {
		t.Fatalf("超过预期天数应通知 CTO 与 PMO: pm=%d cto=%d pmo=%d",
			count(pmID, "progress_stalled"), count(ctoID, "progress_stalled_lead"), count(pmoID, "progress_stalled_lead"))
	}
	if !hasText(e.must(cto, "GET", "/api/notifications", nil)["list"], "progress_stalled_lead", "已经 12 天没动了，超过这一步的 10 天") {
		t.Fatalf("CTO 的没动静文案不符")
	}

	// ---- 协助请求:满 2 天没人响应,每天提醒全部 CTO ----
	e.must(pm, "POST", base+"/intake/cto-support", map[string]any{"action": "request", "note": "电子档案合规性需要预判"})
	// 把申请时间回拨 3 天
	var raw []byte
	if err := e.st.db.QueryRow(`SELECT cto_support FROM projects WHERE id = $1`, pid).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var sup map[string]any
	if err := json.Unmarshal(raw, &sup); err != nil {
		t.Fatal(err)
	}
	sup["requestedAt"] = time.Now().AddDate(0, 0, -3).Format(time.RFC3339)
	buf, _ := json.Marshal(sup)
	if _, err := e.st.db.Exec(`UPDATE projects SET cto_support = $2::jsonb WHERE id = $1`, pid, string(buf)); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count(ctoID, "cto_support_aging") != 1 {
		t.Fatalf("CTO 应收到 1 条协助请求提醒,得到 %d", count(ctoID, "cto_support_aging"))
	}
	if !hasText(e.must(cto, "GET", "/api/notifications", nil)["list"], "cto_support_aging", "已经 3 天没人响应") {
		t.Fatalf("协助请求的文案不符")
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count(ctoID, "cto_support_aging") != 1 {
		t.Fatalf("当天不应重复提醒: %d", count(ctoID, "cto_support_aging"))
	}
}

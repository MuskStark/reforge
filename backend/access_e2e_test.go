package main

import (
	"fmt"
	"strings"
	"testing"
)

// 端到端:流程的权限分配(管理员全部 / PMO 指派 PM / CTO 查看全部并分配 TH / PM 分配 BH)、流程定义的修改权限,
// 与用户自助(修改个人信息、修改密码、首次登录强制改密码)。走真实路由表与真实 PostgreSQL。

// submitProject 提交一条流程(收集表仅登录可填),返回自动立项的项目 ID
func (e *env) submitProject(adminToken, name string) string {
	e.t.Helper()
	if code, _ := e.req(adminToken, "POST", "/api/processes", processPayload(name)); code != 201 {
		e.t.Fatalf("提交流程期望 201,得到 %d", code)
	}
	_, projects := e.list(adminToken, "/api/projects")
	for _, raw := range projects {
		if p := raw.(map[string]any); p["name"] == name {
			return p["id"].(string)
		}
	}
	e.t.Fatalf("提交后没有找到项目「%s」", name)
	return ""
}

// member 增删项目成员,返回状态码
func (e *env) member(token, pid, userID, role, action string) int {
	e.t.Helper()
	code, _ := e.req(token, "PUT", "/api/projects/"+pid+"/members",
		map[string]any{"userId": userID, "role": role, "action": action})
	return code
}

// hasMember 项目当前是否有这个人的这个角色
func (e *env) hasMember(token, pid, userID, role string) bool {
	e.t.Helper()
	for _, raw := range dig(e.must(token, "GET", "/api/projects/"+pid, nil), "members").([]any) {
		m := raw.(map[string]any)
		if m["userId"] == userID && m["role"] == role {
			return true
		}
	}
	return false
}

// 期望状态码;不符时用 what 说明是哪条规则
func (e *env) expectCode(code, want int, what string) {
	e.t.Helper()
	if code != want {
		e.t.Fatalf("%s: 期望 %d,得到 %d", what, want, code)
	}
}

func TestAssignmentRules(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pm, pmID := e.createUser(admin, "李经理", RolePM)
	h1, h1ID := e.createUser(admin, "王经办", RoleHandler)
	_, h2ID := e.createUser(admin, "赵经办", RoleHandler)
	d1, d1ID := e.createUser(admin, "钱开发", RoleDev)
	_, d2ID := e.createUser(admin, "吴开发", RoleDev)
	v2, _ := e.createUser(admin, "李观察二", RoleViewer)
	_, v1ID := e.createUser(admin, "孙观察", RoleViewer)
	_, pm2ID := e.createUser(admin, "周经理", RolePM)

	pid := e.submitProject(admin, "采购申请审批流程")

	// ---- CTO:能查看全部流程信息(不是成员也行),但只分配科技侧经办 ----
	e.must(cto, "GET", "/api/projects/"+pid, nil)
	e.must(cto, "GET", "/api/processes", nil)
	if code, list := e.list(cto, "/api/projects"); code != 200 || len(list) != 1 {
		t.Fatalf("CTO 应能看到全部项目,得到 %d 个 (HTTP %d)", len(list), code)
	}
	view := e.must(cto, "GET", "/api/projects/"+pid, nil)
	got(t, view, "can", "view", true)
	got(t, view, "can", "assignDev", true)
	got(t, view, "can", "assignHandler", false)
	got(t, view, "can", "assign", false)
	got(t, view, "can", "assignViewer", false)
	for _, tc := range []struct {
		user, role, what string
	}{
		{pmID, RolePM, "CTO 不能指派项目经理"}, {h1ID, RoleHandler, "CTO 不能分配业务侧经办"}, {v1ID, RoleViewer, "CTO 不能添加观察者"},
	} {
		e.expectCode(e.member(cto, pid, tc.user, tc.role, "add"), 403, tc.what)
	}
	e.expectCode(e.member(cto, pid, d1ID, RoleDev, "add"), 200, "CTO 应能分配科技侧经办")
	if !e.hasMember(cto, pid, d1ID, RoleDev) {
		t.Fatalf("CTO 分配的科技侧经办应出现在成员里")
	}
	e.expectCode(e.member(cto, pid, d1ID, RoleDev, "remove"), 200, "CTO 应能移除科技侧经办")
	// 时间线里的角色名写的是英文缩写"TH"
	sawLabel := false
	_, events := e.list(admin, "/api/projects/"+pid+"/events")
	for _, raw := range events {
		if dig(raw, "kind") == "member_added" && dig(raw, "detail", "role") == "TH" {
			sawLabel = true
		}
	}
	if !sawLabel {
		t.Fatalf("加入 TH 的事件应写明角色: %+v", events)
	}

	// ---- 还不是这个项目项目经理的人,分配不了 ----
	// pm 还不是成员 → 项目对他不可见(2026-12-17 起按岗位分可见范围),与不存在同一个答案
	e.fail(pm, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": h1ID, "role": RoleHandler, "action": "add"}, 404, "项目不存在")

	// ---- 管理员:全部权限分配 ----
	proj := e.must(admin, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	got(t, proj, "hasPm", true) // 第一位项目经理到岗,项目启动
	for _, tc := range []struct{ user, role string }{{h1ID, RoleHandler}, {d1ID, RoleDev}, {v1ID, RoleViewer}} {
		e.expectCode(e.member(admin, pid, tc.user, tc.role, "add"), 200, "管理员应能分配 "+tc.role)
	}
	view = e.must(admin, "GET", "/api/projects/"+pid, nil)
	for _, f := range []string{"assign", "assignHandler", "assignDev", "assignViewer"} {
		got(t, view, "can", f, true)
	}
	if n := len(dig(view, "members").([]any)); n != 4 {
		t.Fatalf("应有 4 名成员,得到 %d", n)
	}

	// ---- 项目经理:只分配业务侧经办 ----
	view = e.must(pm, "GET", "/api/projects/"+pid, nil)
	got(t, view, "can", "assignHandler", true)
	got(t, view, "can", "assignDev", false)
	got(t, view, "can", "assign", false)
	got(t, view, "can", "assignViewer", false)
	e.expectCode(e.member(pm, pid, h2ID, RoleHandler, "add"), 200, "项目经理应能分配业务侧经办")
	e.expectCode(e.member(pm, pid, h1ID, RoleHandler, "remove"), 200, "项目经理应能移除业务侧经办")
	for _, tc := range []struct {
		user, role, action, what string
	}{
		{d2ID, RoleDev, "add", "项目经理不能分配科技侧经办"}, {d1ID, RoleDev, "remove", "项目经理不能移除科技侧经办"},
		{v1ID, RoleViewer, "add", "项目经理不能添加观察者"}, {v1ID, RoleViewer, "remove", "项目经理不能移除观察者"},
		{pm2ID, RolePM, "add", "项目经理不能再指派项目经理"}, {pmID, RolePM, "remove", "项目经理不能卸任自己"},
	} {
		e.expectCode(e.member(pm, pid, tc.user, tc.role, tc.action), 403, tc.what)
	}
	if !e.hasMember(pm, pid, d1ID, RoleDev) || !e.hasMember(pm, pid, v1ID, RoleViewer) || !e.hasMember(pm, pid, pmID, RolePM) {
		t.Fatalf("项目经理的越权操作不应改动成员")
	}

	// ---- 业务侧经办、科技侧经办,以及被加进项目当只读成员的普通经办:都不能分配任何人 ----
	// 能指派 PM 的是「岗位为 PMO」的人;被加进项目当 PMO 成员(role = viewer)本身不带来任何分配权
	plain, plainID := e.createUser(admin, "只读成员", RoleHandler)
	e.must(admin, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": h1ID, "role": RoleHandler, "action": "add"})
	e.must(admin, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": plainID, "role": RoleViewer, "action": "add"})
	for _, who := range []struct {
		token, name string
	}{{h1, "业务侧经办"}, {d1, "科技侧经办"}, {plain, "只读的 PMO 成员"}} {
		for _, tc := range []struct{ user, role string }{{h2ID, RoleHandler}, {d2ID, RoleDev}, {pm2ID, RolePM}, {v1ID, RoleViewer}} {
			e.expectCode(e.member(who.token, pid, tc.user, tc.role, "add"), 403, who.name+"不能分配 "+tc.role)
		}
		view = e.must(who.token, "GET", "/api/projects/"+pid, nil)
		for _, f := range []string{"assign", "assignHandler", "assignDev", "assignViewer", "triage", "final"} {
			got(t, view, "can", f, false)
		}
	}

	// ---- PMO(岗位):只指派项目经理,不分配 BH / TH / PMO 成员 ----
	// 这个项目已经有 PM、不在等初级分析,所以 PMO 可以直接再指派一名
	view = e.must(v2, "GET", "/api/projects/"+pid, nil)
	for _, f := range []string{"assign", "triage", "final", "isPMO"} {
		got(t, view, "can", f, true)
	}
	for _, f := range []string{"assignHandler", "assignDev", "assignViewer", "manage", "comment"} {
		got(t, view, "can", f, false)
	}
	e.expectCode(e.member(v2, pid, pm2ID, RolePM, "add"), 200, "PMO 应能指派项目经理")
	if !e.hasMember(v2, pid, pm2ID, RolePM) {
		t.Fatalf("PMO 指派的项目经理应出现在成员里")
	}
	for _, tc := range []struct {
		user, role, what string
	}{
		{h2ID, RoleHandler, "PMO 不能分配业务侧经办"}, {d2ID, RoleDev, "PMO 不能分配科技侧经办"}, {v1ID, RoleViewer, "PMO 不能添加 PMO 成员"},
	} {
		e.expectCode(e.member(v2, pid, tc.user, tc.role, "add"), 403, tc.what)
	}
	e.expectCode(e.member(v2, pid, pm2ID, RolePM, "remove"), 200, "PMO 应能更换项目经理")

	// ---- 未登录一律 401 ----
	e.fail("", "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": d2ID, "role": RoleDev, "action": "add"}, 401, "未登录")
}

// 流程定义的修改权限:节点上的经办人(PM / BH / TH)、CTO 与管理员都能改;GM 成员与项目外的人不能。
// 整体交付:PM 把整个项目交给一位 BH 管理(POST /api/projects/{id}/manager,收回传空 userId)。
// 交付后 BH 与 PM 同权:能改项目、能分配 BH;指派 PM 与分配 TH 依旧不行,交付与收回仍是 PM 的动作;
// 重复交付是空操作;移出成员即作废交付。
func TestManagerHandover(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pm, pmID := e.createUser(admin, "李经理", RolePM)
	bh, bhID := e.createUser(admin, "王经办", RoleHandler)
	_, bh2ID := e.createUser(admin, "赵经办", RoleHandler)
	_, pm2ID := e.createUser(admin, "周经理", RolePM)
	_, thID := e.createUser(admin, "钱开发", RoleDev)
	outsider, outsiderID := e.createUser(admin, "路人甲", RoleHandler)

	pid := e.submitProject(admin, "采购申请审批流程")
	e.must(admin, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	e.must(admin, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})

	// ---- 交付前:普通 BH 改不了项目信息、分配不了成员 ----
	e.fail(bh, "PATCH", "/api/projects/"+pid, map[string]any{"priority": "high"}, 403, "没有执行此操作的权限")
	e.expectCode(e.member(bh, pid, bh2ID, RoleHandler, "add"), 403, "普通 BH 不能分配成员")

	// ---- 项目外的人动不了 manager 接口;只能交给项目里现役的 BH ----
	e.fail(outsider, "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": bhID}, 404, "项目不存在") // 项目外的人看不到这个项目
	e.fail(pm, "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": thID}, 400, "BH（业务经办）")
	e.fail(pm, "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": outsiderID}, 400, "BH（业务经办）")

	// ---- PM 交付:立即生效,BH 与 PM 同权 ----
	proj := e.must(pm, "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": bhID})
	got(t, proj, "managerId", bhID)
	got(t, proj, "managerName", "王经办")
	view := e.must(bh, "GET", "/api/projects/"+pid, nil)
	got(t, view, "managerId", bhID)
	got(t, view, "managerName", "王经办")
	got(t, view, "can", "manage", true)
	got(t, view, "can", "isManager", true)
	got(t, view, "can", "assignHandler", true)
	got(t, view, "can", "transfer", false) // 交付与收回是 PM 的动作,BH 不能转交
	got(t, view, "can", "takeBack", false)
	// PM 的权力不受影响
	view = e.must(pm, "GET", "/api/projects/"+pid, nil)
	got(t, view, "can", "manage", true)
	got(t, view, "can", "transfer", true)
	got(t, view, "can", "takeBack", true)
	got(t, view, "can", "isManager", false)

	// ---- BH 能改项目信息、能分配 BH;指派 PM 与分配 TH 依旧不行 ----
	e.must(bh, "PATCH", "/api/projects/"+pid, map[string]any{"priority": "high"})
	e.expectCode(e.member(bh, pid, bh2ID, RoleHandler, "add"), 200, "交付的 BH 应能分配 BH")
	e.expectCode(e.member(bh, pid, pm2ID, RolePM, "add"), 403, "交付的 BH 不能指派 PM")
	e.expectCode(e.member(bh, pid, thID, RoleDev, "add"), 403, "交付的 BH 不能分配 TH")
	if !hasKind(e.must(bh, "GET", "/api/notifications", nil)["list"], "project_transferred") {
		t.Fatalf("被交付的 BH 应收到通知")
	}

	// ---- 再交一次给同一个人:空操作,不产生第二条事件 ----
	e.must(pm, "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": bhID})
	if n := countEvents(e, admin, pid, "project_transferred"); n != 1 {
		t.Fatalf("重复交付不应产生新事件,project_transferred 共 %d 条", n)
	}

	// ---- PM 收回:BH 的管理权立即消失 ----
	e.must(pm, "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": ""})
	view = e.must(bh, "GET", "/api/projects/"+pid, nil)
	got(t, view, "managerId", "")
	got(t, view, "managerName", "")
	got(t, view, "can", "manage", false)
	got(t, view, "can", "isManager", false)
	e.fail(pm, "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": ""}, 400, "当前没有交给 BH 管理")
	if !hasKind(e.must(bh, "GET", "/api/notifications", nil)["list"], "project_taken_back") {
		t.Fatalf("被收回的 BH 应收到通知")
	}

	// ---- 再交付;移出成员即作废交付 ----
	e.must(pm, "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": bhID})
	e.expectCode(e.member(admin, pid, bhID, RoleHandler, "remove"), 200, "管理员应能移出 BH")
	view = e.must(admin, "GET", "/api/projects/"+pid, nil)
	got(t, view, "managerId", "")
	got(t, view, "managerName", "")
	sawManagerCleared := false
	_, events := e.list(admin, "/api/projects/"+pid+"/events")
	for _, raw := range events {
		if dig(raw, "kind") == "member_removed" && dig(raw, "targetId") == bhID && dig(raw, "detail", "manager") == true {
			sawManagerCleared = true
		}
	}
	if !sawManagerCleared {
		t.Fatalf("移出被交付的 BH 应在事件里标记 manager: %+v", events)
	}

	// ---- 未登录一律 401 ----
	e.fail("", "POST", "/api/projects/"+pid+"/manager", map[string]any{"userId": bhID}, 401, "未登录")
}

// countEvents 项目时间线里某种事件的条数
func countEvents(e *env, token, pid, kind string) int {
	e.t.Helper()
	_, events := e.list(token, "/api/projects/"+pid+"/events")
	n := 0
	for _, raw := range events {
		if dig(raw, "kind") == kind {
			n++
		}
	}
	return n
}

// 流程定义的修改权限:节点上的经办人(PM / BH / TH)、CTO 与管理员都能改;GM 成员与项目外的人不能。
// 能力表里的 editFlow 只放开「修改流程」,不带动计划与推进(那是 manage)。
func TestEditFlowPermission(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pm, pmID := e.createUser(admin, "李经理", RolePM)
	bh, bhID := e.createUser(admin, "王经办", RoleHandler)
	th, thID := e.createUser(admin, "钱开发", RoleDev)
	gm, gmID := e.createUser(admin, "孙总", RoleViewer)
	outsider, _ := e.createUser(admin, "路人甲", RoleHandler)

	pid := e.submitProject(admin, "采购申请审批流程")
	processID := e.must(admin, "GET", "/api/projects/"+pid, nil)["processId"].(string)
	path := "/api/admin/processes/" + processID

	// 取当前定义,改名(顺带改申报人)后保存;返回状态码与保存后的流程
	rename := func(token, name string) (int, map[string]any) {
		cur := e.must(admin, "GET", path, nil)
		cur["name"] = name
		cur["applicant"] = "王改单"
		return e.req(token, "PUT", path+"?via=form", cur)
	}
	savedName := func() string { return e.must(admin, "GET", path, nil)["name"].(string) }

	// ---- 还没有成员时:只有管理员与 CTO ----
	e.fail(outsider, "PUT", path+"?via=form", processPayload("偷改"), 404, "项目不存在") // 项目外的人看不到这条流程
	for _, tok := range []string{admin, cto} {
		if code, out := rename(tok, "采购申请审批流程"); code != 200 || out["name"] != "采购申请审批流程" {
			t.Fatalf("管理员与 CTO 应能修改流程,得到 %d: %v", code, out)
		}
	}

	for _, m := range []struct{ user, role string }{{pmID, RolePM}, {bhID, RoleHandler}, {thID, RoleDev}, {gmID, RoleViewer}} {
		e.must(admin, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": m.user, "role": m.role, "action": "add"})
	}

	// ---- 节点上的经办人与 PMO 都能改,保存生效并写进时间线 ----
	for i, tok := range []string{pm, bh, th, gm} {
		name := fmt.Sprintf("采购申请审批流程·改%d", i+1)
		if code, out := rename(tok, name); code != 200 || out["name"] != name {
			t.Fatalf("项目成员应能修改流程,得到 %d: %v", code, out)
		}
		if savedName() != name {
			t.Fatalf("保存后应读到新名称 %q,得到 %q", name, savedName())
		}
	}
	// 流程改名后项目(工作台、看板、大屏读的那份)必须跟着改,否则后台改了名、项目里还是旧的;
	// 申报人同样是提交时从流程复制的副本,也要一起同步
	lastName := "采购申请审批流程·改4"
	proj := e.must(admin, "GET", "/api/projects/"+pid, nil)
	if got := dig(proj, "name"); got != lastName {
		t.Fatalf("流程改名后项目名应同步为 %q,得到 %v", lastName, got)
	}
	if got := dig(proj, "applicant"); got != "王改单" {
		t.Fatalf("流程改申报人后项目申报人应同步,得到 %v", got)
	}
	sawBH := false
	_, events := e.list(admin, "/api/projects/"+pid+"/events")
	for _, raw := range events {
		if dig(raw, "kind") == "edited_form" && dig(raw, "actorName") == "王经办" {
			sawBH = true
		}
	}
	if !sawBH {
		t.Fatalf("BH 修改流程应记入时间线: %+v", events)
	}

	// ---- 项目外的人、未登录:都不能改(PMO 岗位 2026-12-17 起能改) ----
	for _, tok := range []string{outsider} {
		e.fail(tok, "PUT", path+"?via=form", processPayload("越权"), 404, "项目不存在") // 项目外的人看不到这条流程
	}
	e.fail("", "PUT", path+"?via=form", processPayload("未登录"), 401, "未登录")
	if savedName() != "采购申请审批流程·改4" {
		t.Fatalf("被拒绝的保存不应改动流程,得到 %q", savedName())
	}

	// ---- 能力表:editFlow 与 manage 各自独立 ----
	for _, who := range []struct {
		token         string
		editFlow, man bool
	}{
		{admin, true, true}, {cto, true, true}, {pm, true, true}, {bh, true, false}, {th, true, false}, {gm, true, false},
	} {
		view := e.must(who.token, "GET", "/api/projects/"+pid, nil)
		got(t, view, "can", "editFlow", who.editFlow)
		got(t, view, "can", "manage", who.man)
	}
	// 项目外的人看不到这个项目(2026-12-17 起按岗位分可见范围)
	e.fail(outsider, "GET", "/api/projects/"+pid, nil, 404, "项目不存在")

	// ---- 移出项目后,修改权随之收回 ----
	e.expectCode(e.member(admin, pid, bhID, RoleHandler, "remove"), 200, "管理员应能移出 BH")
	// 移出后 BH 看不到这个项目(2026-12-17 起按岗位分可见范围),修改权与可见性一起收回
	e.fail(bh, "GET", "/api/projects/"+pid, nil, 404, "项目不存在")
	e.fail(bh, "PUT", path+"?via=form", processPayload("离队后"), 404, "项目不存在")
}

// 台账模式(2026-12-16 流程重设计后的新默认:单阶段「分析定责」)下,流程定义的修改权限分两层:
// 改名 / 改申报人沿用原来的口径——项目里的 PM / BH / TH 成员、CTO、PMO 岗位(2026-12-17 放开,
// 在不在项目里都能改)与管理员能改;纯提交人在需求还没被处理(初析未完成、未指派 PM)时也能改单。
// 改流程图的步骤(2026-12-28 第 2、5 条)是另一道门:只给 PM 一方与管理员兜底,PMO 岗位与
// BH / TH 都不能(403「流程图由项目经理修改」);老流程项目与非台账项目不经过这道门。
// TestEditFlowPermission 立项的项目在重设计后也落在台账模式,这里把它显式钉住。
func TestEditFlowLedgerPermission(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pm, pmID := e.createUser(admin, "李经理", RolePM)
	bh, bhID := e.createUser(admin, "王经办", RoleHandler)
	th, thID := e.createUser(admin, "钱开发", RoleDev)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	outsider, _ := e.createUser(admin, "路人甲", RoleHandler)
	plain, _ := e.createUser(admin, "路人丁", RoleNone)

	// 纯提交人提交流程:先确认立项确实按新默认模板落在台账模式(单阶段、无关卡)
	if code, _ := e.req(plain, "POST", "/api/processes", processPayload("台账改流程")); code != 201 {
		t.Fatalf("提交流程期望 201")
	}
	pid := e.projectByName(plain, "台账改流程")
	stages := dig(e.project(admin, pid), "stages").([]any)
	if len(stages) != 1 || dig(stages[0], "key") != "intake" || dig(stages[0], "gate") != "" {
		t.Fatalf("新提交流程应按单阶段台账模板立项: %+v", stages)
	}
	processID := dig(e.project(admin, pid), "processId").(string)
	path := "/api/admin/processes/" + processID
	// 取当前定义改名后保存;返回状态码与保存结果
	rename := func(token, name string) (int, map[string]any) {
		cur := e.must(admin, "GET", path, nil)
		cur["name"] = name
		return e.req(token, "PUT", path+"?via=chart", cur)
	}
	// 改流程图的步骤(末尾加一步):返回状态码
	rechart := func(token, name string) int {
		body := processPayload(name)
		body["steps"] = append(body["steps"].([]map[string]any), map[string]any{
			"id": "s9", "name": "补充环节", "mode": "online", "countersign": false,
			"online":  map[string]any{"systemName": "OA", "mobileSupported": true},
			"offline": map[string]any{"documents": []any{}, "handlers": []any{}},
			"parties": []any{}, "waitFor": nil, "remark": "",
		})
		code, _ := e.req(token, "PUT", path+"?via=chart", body)
		return code
	}

	// ---- 改单窗口:初析未完成、未指派 PM,纯提交人能改自己的流程 ----
	if code, out := rename(plain, "台账改流程·提交人改"); code != 200 || out["name"] != "台账改流程·提交人改" {
		t.Fatalf("未被处理的提交人应能改单,得到 %d: %v", code, out)
	}

	// ---- 项目外的人不能改;PMO 岗位连指派 PM 之前也不能改流程图的步骤(2026-12-28 第 2 条) ----
	e.fail(outsider, "PUT", path+"?via=chart", processPayload("外人偷改"), 404, "项目不存在") // 项目外的人看不到这条流程
	if code := rechart(pmo, "台账改流程·PMO 偷改"); code != 403 {
		t.Fatalf("PMO 不应能改流程图的步骤(2026-12-28 第 2 条),得到 %d", code)
	}

	// ---- 项目成员:PM / BH / TH 都能改名;改流程图的步骤只给 PM 一方 ----
	for _, m := range []struct{ user, role string }{{pmID, RolePM}, {bhID, RoleHandler}, {thID, RoleDev}} {
		e.expectCode(e.member(admin, pid, m.user, m.role, "add"), 200, "管理员应能加成员")
	}
	for i, tok := range []string{pm, bh, th} {
		name := fmt.Sprintf("台账改流程·成员改%d", i+1)
		if code, out := rename(tok, name); code != 200 || out["name"] != name {
			t.Fatalf("台账项目成员应能修改流程,得到 %d: %v", code, out)
		}
	}
	if code := rechart(bh, "台账改流程·BH 偷改"); code != 403 {
		t.Fatalf("BH 不应能改流程图的步骤(2026-12-28 第 2 条),得到 %d", code)
	}
	if code := rechart(th, "台账改流程·TH 偷改"); code != 403 {
		t.Fatalf("TH 不应能改流程图的步骤(2026-12-28 第 2 条),得到 %d", code)
	}
	if code := rechart(pmo, "台账改流程·PMO 改"); code != 403 {
		t.Fatalf("PMO 不应能改流程图的步骤(2026-12-28 第 2 条),得到 %d", code)
	}
	// PM 一方在核实环节随时能改图,不需要任何人解锁;只改名的请求不受这道门影响
	if code := rechart(pm, "台账改流程·PM 改"); code != 200 {
		t.Fatalf("PM 应能改流程图的步骤,得到 %d", code)
	}

	// ---- 能力字段:前端「修改流程」入口的显隐依据,要和服务端校验同口径 ----
	got(t, e.must(pm, "GET", "/api/projects/"+pid, nil), "can", "editFlow", true)
	got(t, e.must(bh, "GET", "/api/projects/"+pid, nil), "can", "editFlow", true)
	got(t, e.must(th, "GET", "/api/projects/"+pid, nil), "can", "editFlow", true)
	got(t, e.must(pmo, "GET", "/api/projects/"+pid, nil), "can", "editFlow", true)
	// 纯提交人不是成员,can.editFlow 恒为 false;TA 的入口走的是 canEditSubmission 改单窗口
	got(t, e.must(plain, "GET", "/api/projects/"+pid, nil), "can", "editFlow", false)

	// ---- 成员改流程(改图)写进项目时间线 ----
	sawBH := false
	_, events := e.list(admin, "/api/projects/"+pid+"/events")
	for _, raw := range events {
		if dig(raw, "kind") == "edited_chart" && dig(raw, "actorName") == "王经办" {
			sawBH = true
		}
	}
	if !sawBH {
		t.Fatalf("BH 在台账项目里改流程应记入时间线: %+v", events)
	}
}

func TestFirstLoginMustChangePassword(t *testing.T) {
	e := newTestEnv(t)
	reg := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})
	admin := reg["token"].(string)

	// 公开注册的首个用户,密码是自己设的:不强制改
	got(t, reg, "user", "mustChangePassword", false)
	e.must(admin, "GET", "/api/projects", nil)

	// 管理员建号:密码由管理员设定,标记为必须改
	created := e.must(admin, "POST", "/api/admin/users", map[string]any{
		"username": "newhire", "password": "init1234", "role": "member", "displayName": "新同事", "department": "运营部", "jobRole": RoleHandler,
	})
	got(t, created, "mustChangePassword", true)
	// 管理员清单里能看到谁还没完成首次登录
	sawPending := false
	for _, raw := range e.mustArray(admin, "GET", "/api/admin/users", nil) {
		if u := raw.(map[string]any); u["username"] == "newhire" {
			sawPending = u["mustChangePassword"] == true
		}
	}
	if !sawPending {
		t.Fatalf("管理员清单里 newhire 应显示为待首次登录改密")
	}

	// 首次登录
	login := e.must("", "POST", "/api/auth/login", map[string]any{"username": "newhire", "password": "init1234"})
	tok := login["token"].(string)
	got(t, login, "user", "mustChangePassword", true)

	// 改密之前:三个鉴权入口都放行不了业务请求
	e.fail(tok, "GET", "/api/projects", nil, 403, "修改密码")  // 项目类接口
	e.fail(tok, "GET", "/api/processes", nil, 403, "修改密码") // 流程查看类接口
	code, out := e.req(tok, "GET", "/api/projects", nil)
	if code != 403 || out["code"] != passwordChangeRequired {
		t.Fatalf("拒绝响应应带错误码 %s,得到 %d %v", passwordChangeRequired, code, out)
	}
	// 身份、改资料、改密、注销这几个接口本身可用
	codeMe, me := e.req(tok, "GET", "/api/auth/me", nil)
	if codeMe != 200 {
		t.Fatalf("改密前应能读取自己的身份,得到 %d", codeMe)
	}
	got(t, me, "mustChangePassword", true)
	e.must(tok, "PATCH", "/api/auth/profile", map[string]any{"displayName": "新同事甲"})

	// 原密码错误 / 新密码太短 / 与原密码相同
	e.fail(tok, "POST", "/api/auth/password", map[string]any{"oldPassword": "wrong-pass", "newPassword": "myown123"}, 400, "原密码不正确")
	e.fail(tok, "POST", "/api/auth/password", map[string]any{"oldPassword": "init1234", "newPassword": "123"}, 400, "6-64")
	e.fail(tok, "POST", "/api/auth/password", map[string]any{"oldPassword": "init1234", "newPassword": "init1234"}, 400, "不能与原密码相同")
	e.fail(tok, "GET", "/api/projects", nil, 403, "修改密码")

	// 改密之前,同一账号另开的一个会话:改完后应被吊销
	other := e.must("", "POST", "/api/auth/login", map[string]any{"username": "newhire", "password": "init1234"})["token"].(string)

	// 改密成功
	changed := e.must(tok, "POST", "/api/auth/password", map[string]any{"oldPassword": "init1234", "newPassword": "myown123"})
	got(t, changed, "mustChangePassword", false)
	e.must(tok, "GET", "/api/projects", nil)
	e.must(tok, "GET", "/api/processes", nil)
	codeMe, me = e.req(tok, "GET", "/api/auth/me", nil)
	if codeMe != 200 {
		t.Fatalf("改密后应能读取自己的身份,得到 %d", codeMe)
	}
	got(t, me, "mustChangePassword", false)
	e.fail(other, "GET", "/api/auth/me", nil, 401, "未登录")

	// 旧密码不能再登录;新密码可以,且不再强制
	if code, _ := e.req("", "POST", "/api/auth/login", map[string]any{"username": "newhire", "password": "init1234"}); code != 401 {
		t.Fatalf("旧密码应已失效,得到 %d", code)
	}
	again := e.must("", "POST", "/api/auth/login", map[string]any{"username": "newhire", "password": "myown123"})
	got(t, again, "user", "mustChangePassword", false)
	e.must(again["token"].(string), "GET", "/api/projects", nil)

	// 管理员建的"系统管理员"账号同样要先改密才能进后台
	e.must(admin, "POST", "/api/admin/users", map[string]any{
		"username": "newadmin", "password": "init1234", "role": "admin", "displayName": "新管理员", "department": "信息中心", "jobRole": RoleCTO,
	})
	adm2 := e.must("", "POST", "/api/auth/login", map[string]any{"username": "newadmin", "password": "init1234"})["token"].(string)
	e.fail(adm2, "GET", "/api/admin/users", nil, 403, "修改密码")
	e.must(adm2, "POST", "/api/auth/password", map[string]any{"oldPassword": "init1234", "newPassword": "admown123"})
	e.must(adm2, "GET", "/api/admin/users", nil)

	// 受限会话可以注销
	e.must(admin, "POST", "/api/admin/users", map[string]any{
		"username": "another", "password": "init1234", "role": "member", "displayName": "再一位", "department": "运营部", "jobRole": RoleViewer,
	})
	third := e.must("", "POST", "/api/auth/login", map[string]any{"username": "another", "password": "init1234"})["token"].(string)
	e.must(third, "DELETE", "/api/auth/session", nil)
	e.fail(third, "GET", "/api/auth/me", nil, 401, "未登录")
}

func TestSelfProfile(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)

	// 未登录
	e.fail("", "PATCH", "/api/auth/profile", map[string]any{"displayName": "x"}, 401, "未登录")
	e.fail("", "POST", "/api/auth/password", map[string]any{"oldPassword": "a", "newPassword": "b"}, 401, "未登录")

	// 用户改自己的显示名与部门
	u, _ := e.createUser(admin, "王经办", RoleHandler)
	me := e.must(u, "PATCH", "/api/auth/profile", map[string]any{"displayName": "王小经办", "department": "运营部"})
	got(t, me, "displayName", "王小经办")
	got(t, me, "department", "运营部")
	got(t, me, "jobRole", RoleHandler) // 岗位、系统角色不受影响
	got(t, me, "role", "member")
	me = e.must(u, "GET", "/api/auth/me", nil)
	got(t, me, "displayName", "王小经办")
	got(t, me, "department", "运营部")
	// 只改部门
	me = e.must(u, "PATCH", "/api/auth/profile", map[string]any{"department": "科技部"})
	got(t, me, "displayName", "王小经办")
	got(t, me, "department", "科技部")
	// 超长会被截断
	me = e.must(u, "PATCH", "/api/auth/profile", map[string]any{"displayName": strings.Repeat("长", 40)})
	if n := len([]rune(me["displayName"].(string))); n != 32 {
		t.Fatalf("显示名应截断到 32 个字符,得到 %d", n)
	}
	// 显示名为空不行
	e.fail(u, "PATCH", "/api/auth/profile", map[string]any{"displayName": "  "}, 400, "显示名不能为空")
	// 不能借这个接口改岗位或系统角色
	e.fail(u, "PATCH", "/api/auth/profile", map[string]any{"jobRole": RoleCTO}, 400, "格式")
	e.fail(u, "PATCH", "/api/auth/profile", map[string]any{"role": "admin"}, 400, "格式")
	me = e.must(u, "GET", "/api/auth/me", nil)
	got(t, me, "jobRole", RoleHandler)
	got(t, me, "role", "member")

	// 平时改密码:要原密码,改完旧密码失效
	e.fail(u, "POST", "/api/auth/password", map[string]any{"oldPassword": "wrong-pass", "newPassword": "another123"}, 400, "原密码不正确")
	e.must(u, "POST", "/api/auth/password", map[string]any{"oldPassword": userPassword, "newPassword": "another123"})
	if code, _ := e.req("", "POST", "/api/auth/login", map[string]any{"username": "u_王经办", "password": userPassword}); code != 401 {
		t.Fatalf("旧密码应已失效,得到 %d", code)
	}
	e.must("", "POST", "/api/auth/login", map[string]any{"username": "u_王经办", "password": "another123"})

	// 环境变量引导的管理员:没有用户行,改不了资料和密码,但也不被强制改密拦住
	t.Setenv("FLOW_ADMIN_USER", "envadmin")
	t.Setenv("FLOW_ADMIN_PASS", "envpass123")
	env := e.must("", "POST", "/api/auth/login", map[string]any{"username": "envadmin", "password": "envpass123"})
	envTok := env["token"].(string)
	got(t, env, "user", "id", "")
	got(t, env, "user", "mustChangePassword", false)
	e.fail(envTok, "PATCH", "/api/auth/profile", map[string]any{"displayName": "x"}, 403, "环境变量")
	e.fail(envTok, "POST", "/api/auth/password", map[string]any{"oldPassword": "envpass123", "newPassword": "another123"}, 403, "环境变量")
	e.must(envTok, "GET", "/api/admin/users", nil)
}

// 管理员维护账号:改用户名 / 系统角色 / 重置密码。用户名与系统角色快照在会话里,
// 改动一律吊销存量会话强制重登;重置的是临时密码,下次登录强制改成自己的。
func TestAdminManageUserAccount(t *testing.T) {
	e := newTestEnv(t)
	reg := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})
	admin := reg["token"].(string)
	adminID := dig(reg, "user", "id").(string)

	bh, bhID := e.createUser(admin, "王经办", RoleHandler)
	other, otherID := e.createUser(admin, "路人甲", RoleHandler)

	// ---- 改用户名:新名可登录、旧名失效,存量会话吊销 ----
	updated := e.must(admin, "PATCH", "/api/admin/users/"+bhID, map[string]any{"username": "u_新账号"})
	got(t, updated, "username", "u_新账号")
	e.fail(bh, "GET", "/api/auth/me", nil, 401, "未登录")
	if code, _ := e.req("", "POST", "/api/auth/login", map[string]any{"username": "u_王经办", "password": userPassword}); code != 401 {
		t.Fatalf("旧用户名应无法登录,得到 %d", code)
	}
	e.must("", "POST", "/api/auth/login", map[string]any{"username": "u_新账号", "password": userPassword})

	// 用户名撞上别人:409;自己重提交现名不算冲突
	e.fail(admin, "PATCH", "/api/admin/users/"+otherID, map[string]any{"username": "u_新账号"}, 409, "用户名已被占用")
	e.must(admin, "PATCH", "/api/admin/users/"+bhID, map[string]any{"username": "u_新账号"})
	// 长度不合规矩
	e.fail(admin, "PATCH", "/api/admin/users/"+bhID, map[string]any{"username": "短"}, 400, "2-32")

	// ---- 系统角色:不能改自己、角色值要合法;变更须重登生效 ----
	e.fail(admin, "PATCH", "/api/admin/users/"+adminID, map[string]any{"role": "member"}, 403, "不能修改当前登录账号的系统角色")
	e.fail(admin, "PATCH", "/api/admin/users/"+bhID, map[string]any{"role": "superuser"}, 400, "角色无效")
	promoted := e.must(admin, "PATCH", "/api/admin/users/"+otherID, map[string]any{"role": "admin"})
	got(t, promoted, "role", "admin")
	e.fail(other, "GET", "/api/auth/me", nil, 401, "未登录")
	other = e.login("路人甲", userPassword)
	e.must(other, "GET", "/api/admin/users", nil) // 重登后管理员权限生效
	// 改回普通账号:rootadmin 还在,放行
	e.must(admin, "PATCH", "/api/admin/users/"+otherID, map[string]any{"role": "member"})
	// 只剩 rootadmin 一名管理员时,环境变量引导的管理员也不能降级他
	t.Setenv("FLOW_ADMIN_USER", "envadmin")
	t.Setenv("FLOW_ADMIN_PASS", "envpass123")
	envTok := e.must("", "POST", "/api/auth/login", map[string]any{"username": "envadmin", "password": "envpass123"})["token"].(string)
	e.fail(envTok, "PATCH", "/api/admin/users/"+adminID, map[string]any{"role": "member"}, 403, "系统至少需要保留一名管理员")

	// ---- 重置密码:临时密码 + 下次登录强制改密 ----
	reset := e.must(admin, "POST", "/api/admin/users/"+bhID+"/password", map[string]any{"password": "temp12345"})
	got(t, reset, "mustChangePassword", true)
	e.fail(bh, "GET", "/api/auth/me", nil, 401, "未登录") // 改密即吊销全部存量会话
	if code, _ := e.req("", "POST", "/api/auth/login", map[string]any{"username": "u_新账号", "password": userPassword}); code != 401 {
		t.Fatalf("重置后旧密码应失效,得到 %d", code)
	}
	relogin := e.must("", "POST", "/api/auth/login", map[string]any{"username": "u_新账号", "password": "temp12345"})
	got(t, relogin, "user", "mustChangePassword", true)
	reloginTok := relogin["token"].(string)
	if code, out := e.req(reloginTok, "GET", "/api/projects", nil); code != 403 || out["code"] != passwordChangeRequired {
		t.Fatalf("重置后未改密应被强制改密闸拦下,得到 %d %v", code, out)
	}
	e.must(reloginTok, "POST", "/api/auth/password", map[string]any{"oldPassword": "temp12345", "newPassword": "myown123"})

	// 密码长度 / 不能借管理员通道重置自己的密码(走自助改密)
	e.fail(admin, "POST", "/api/admin/users/"+bhID+"/password", map[string]any{"password": "123"}, 400, "6-64")
	e.fail(admin, "POST", "/api/admin/users/"+adminID+"/password", map[string]any{"password": "temp12345"}, 403, "自己的密码")

	// ---- 管理员改自己的用户名:同样吊销会话,重登后仍是管理员 ----
	renamed := e.must(admin, "PATCH", "/api/admin/users/"+adminID, map[string]any{"username": "root_admin"})
	got(t, renamed, "username", "root_admin")
	e.fail(admin, "GET", "/api/auth/me", nil, 401, "未登录")
	admin = e.must("", "POST", "/api/auth/login", map[string]any{"username": "root_admin", "password": "pass1234"})["token"].(string)
	e.must(admin, "GET", "/api/admin/users", nil)

	// 普通成员与未登录都动不了管理端接口
	e.fail(reloginTok, "PATCH", "/api/admin/users/"+otherID, map[string]any{"username": "再改一个"}, 403, "管理员")
	e.fail("", "PATCH", "/api/admin/users/"+bhID, map[string]any{"username": "再改一个"}, 401, "未登录")
	e.fail("", "POST", "/api/admin/users/"+bhID+"/password", map[string]any{"password": "temp12345"}, 401, "未登录")
}

// TestAdminNotAHandler 2026-12-23 用户定的:管理员只保留「能改数据」的权限,不因为身份被当成任何
// 流程节点的经办人——不收「请你评审 / 请你终审」这类以动作对象身份发给他的通知与待办,评审人缺位时
// 也不再拿管理员兜底(要裁决仍可去项目页,表决权限在 caps 里原样保留);兼了项目成员身份的,按成员身份照常算。
func TestAdminNotAHandler(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	e.useLegacyTemplates(admin) // 三段都走存量七阶段口径(承接 → 评审 → G2 经办会签);台账模式另见 ledger_e2e_test.go
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "李经理", RolePM)
	// 故意不建任何 CTO 岗位的用户:评审人缺位,旧版在这里会把管理员列进评审名单

	// ---- 评审人缺位:要 CTO 的提交被拦下并说清去哪配人;管理员不在名单里,也不收「请你评审」 ----
	pid := e.readyForIntake(admin, pmo, pm, pmID, "没人评审的流程")
	base := "/api/projects/" + pid
	e.fillIntake(pm, pid)
	e.fail(pm, "POST", base+"/reviews", map[string]any{"summary": "三处不互通，请逐节点分析"}, 400, "找不到可以评审的人")
	var listed int
	if err := e.st.db.QueryRow(`SELECT count(*) FROM gate_reviewers gr JOIN gate_reviews r ON r.id = gr.review_id WHERE r.project_id = $1`, pid).Scan(&listed); err != nil {
		t.Fatal(err)
	}
	if listed != 0 {
		t.Fatalf("评审人缺位时不应把管理员列进评审名单: %d", listed)
	}
	if hasKind(e.must(admin, "GET", "/api/notifications", nil)["list"], "review_submitted") {
		t.Fatal("管理员不应收到「请你评审」")
	}

	// ---- 终审待办只发 PMO 岗位:管理员不再兜底 ----
	pid2, _ := e.readyFor(admin, pmo, pm, pmID, "轻改的流程")
	base2 := "/api/projects/" + pid2
	e.fillIntake(pm, pid2)
	if sk := e.must(pm, "POST", base2+"/reviews", map[string]any{"summary": "", "wantCto": false}); sk["skipped"] != true {
		t.Fatalf("无不互通且全总行、选「不需要」时应跳过 CTO: %+v", sk)
	}
	if !hasText(e.must(pmo, "GET", "/api/notifications", nil)["list"], "intake_final_pending", "请你终审") {
		t.Fatal("PMO 应收到终审待办")
	}
	if hasKind(e.must(admin, "GET", "/api/notifications", nil)["list"], "intake_final_pending") {
		t.Fatal("管理员不应收到终审待办(代行终审的权限保留,但不再被当成经办人)")
	}

	// ---- 管理员兼项目成员:按成员身份照常被列进评审名单、收到评审待办 ----
	cto, _ := e.createUser(admin, "张技术", RoleCTO) // G1 需要 CTO,到这里才补上
	pid3 := e.readyForIntake(admin, pmo, pm, pmID, "管理员兼经办的流程")
	base3 := "/api/projects/" + pid3
	var adminID string
	for _, raw := range e.mustArray(admin, "GET", "/api/users", nil) {
		if u := raw.(map[string]any); u["username"] == "rootadmin" {
			adminID = u["id"].(string)
		}
	}
	if adminID == "" {
		t.Fatal("用户目录里应能找到管理员账号")
	}
	e.must(admin, "PUT", base3+"/members", map[string]any{"userId": adminID, "role": RoleHandler, "action": "add"})
	e.fillIntake(pm, pid3)
	r1, _ := e.submit(pm, pid3, "请评估")
	got(t, e.approveIntake(cto, pid3, r1), "status", "approved")
	e.must(pmo, "POST", base3+"/intake/final", map[string]any{"decision": FinalPassed})
	e.completeRequired(pm, pid3, 2)
	r2, rv := e.submit(pm, pid3, "需求已核对")
	sawAdmin := false
	for _, raw := range rv["reviewers"].([]any) {
		if dig(raw, "userId") == adminID {
			sawAdmin = true
		}
	}
	if !sawAdmin {
		t.Fatalf("管理员兼经办成员应按成员身份被列进 G2 评审名单: %+v", rv["reviewers"])
	}
	if !hasText(e.must(admin, "GET", "/api/notifications", nil)["list"], "review_submitted", "请你评审") {
		t.Fatal("管理员兼经办成员应按成员身份收到评审待办")
	}
	// 待我评审只列与我有关系的:管理员只看到自己兼任经办的那一轮,别人项目的评审不再因为身份全量出现
	if _, p := e.list(admin, "/api/reviews/pending"); len(p) != 1 || dig(p[0], "projectId") != pid3 {
		t.Fatalf("管理员的待评审列表应只含自己兼任经办的一轮: %+v", p)
	}
	e.must(admin, "POST", "/api/reviews/"+r2+"/decide", map[string]any{"decision": "approve"})
}

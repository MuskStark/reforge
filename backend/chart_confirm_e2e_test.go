package main

import (
	"testing"
)

// 流程图确认(2026-12-18 用户定的方案一):PM 被指派后先看流程图——确认之前写不了原因 / 方案、提交不了评估;
// 确认之前还能改图;确认之后流程图锁定(只改名 / 申报人不受影响)。谁能确认:PM 一方与管理员。
func TestChartConfirm(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	bh, bhID := e.createUser(admin, "王经办", RoleHandler)

	pid := e.readyLedger(admin, pmo, pm, pmID, "流程图确认流程")
	base := "/api/projects/" + pid
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})
	v := e.intake(pm, pid)
	key := dig(v, "lines", "0", "nodes", "0", "key").(string)
	procID := dig(e.project(admin, pid), "processId").(string)
	path := "/api/admin/processes/" + procID

	// ---- 刚指派:还没确认;只有 PM 一方与管理员能点确认 ----
	proj := e.project(pm, pid)
	got(t, proj, "chartConfirmed", false)
	got(t, proj, "can", "confirmChart", true)
	got(t, e.project(admin, pid), "can", "confirmChart", true)
	for _, tok := range []string{pmo, cto, bh} {
		p := e.project(tok, pid)
		got(t, p, "chartConfirmed", false)
		got(t, p, "can", "confirmChart", false)
	}
	for _, tok := range []string{pmo, cto, bh} {
		e.fail(tok, "POST", base+"/chart/confirm", nil, 403, "权限")
	}

	// ---- 确认之前:原因 / 方案 / 评估 / 协助申请都写不了(PM 与成员 BH 都一样) ----
	for _, tok := range []string{pm, bh} {
		e.fail(tok, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{{"key": key, "line": LineOffline, "reason": "还没确认流程图"}}}, 409, "请先确认流程图")
	}
	e.fail(pm, "POST", base+"/reviews", map[string]any{"summary": "x"}, 409, "请先确认流程图")
	e.fail(pm, "POST", base+"/intake/cto-support", map[string]any{"action": "request", "note": "x"}, 409, "请先确认流程图")
	e.fail(pm, "POST", base+"/intake/nodes/takeover", map[string]any{"line": LineOffline, "key": key}, 409, "请先确认流程图")

	// ---- 确认之前 PM 还能改图;改完后确认,分析以改后的图为准 ----
	cur := e.must(pm, "GET", path, nil)
	steps := cur["steps"].([]any)
	steps[0].(map[string]any)["name"] = "线上提交申请（PM 修订）"
	e.must(pm, "PUT", path+"?via=chart", cur)
	e.must(pm, "POST", base+"/chart/confirm", nil)
	proj = e.project(pm, pid)
	got(t, proj, "chartConfirmed", true)
	got(t, proj, "can", "confirmChart", false)
	// 基线版本按版本号升序;最新那版的步骤名应是改后的
	// 最新一版 As-Is 基线的第一步名称(版本列表接口不带步骤明细,直接查库)
	firstStepName := func() string {
		var name string
		if err := e.st.db.QueryRow(`SELECT steps::jsonb->0->>'name' FROM process_versions
			WHERE project_id = $1 AND kind = 'as_is' ORDER BY version DESC LIMIT 1`, pid).Scan(&name); err != nil {
			t.Fatal(err)
		}
		return name
	}
	if got := firstStepName(); got != "线上提交申请（PM 修订）" {
		t.Fatalf("确认后 As-Is 基线应是改后的流程图,第一步是 %q", got)
	}
	if _, versions := e.list(admin, base+"/versions"); len(versions) != 2 {
		t.Fatalf("确认前改过图,应另存一版基线(共 2 版),得到 %d 版", len(versions))
	}
	e.fail(pm, "POST", base+"/chart/confirm", nil, 409, "已经确认过")
	// 时间线里能看到这次确认
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "chart_confirmed") {
		t.Fatalf("应有「确认流程图」事件: %+v", events)
	}

	// ---- 确认之后:流程图对所有人锁定(成员、PMO、CTO、管理员都一样);只改名不算改图 ----
	for _, tok := range []string{pm, bh, pmo, cto, admin} {
		c := e.must(admin, "GET", path, nil)
		st := c["steps"].([]any)
		st[0].(map[string]any)["name"] = "锁定后想改的步骤名"
		e.fail(tok, "PUT", path+"?via=chart", c, 409, "流程图已确认并锁定")
	}
	cur = e.must(admin, "GET", path, nil)
	cur["name"] = "流程图确认流程（改名）"
	e.must(pm, "PUT", path+"?via=form", cur)
	got(t, e.project(admin, pid), "name", "流程图确认流程（改名）")
	// 图没被动过:基线里的步骤名仍是确认时的
	if got := firstStepName(); got != "线上提交申请（PM 修订）" {
		t.Fatalf("锁定后尝试改图不应改动基线,第一步是 %q", got)
	}

	// ---- 确认之后:可以正常开始写 ----
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": key, "line": LineOffline, "reason": "行政部要求纸质留底"},
	}})
}

// 没改过图的 PM 确认:不另存基线版本(避免冗余);存量项目按「写过原因的视为已确认」补记见迁移用例
func TestChartConfirmNoEditNoSnapshot(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	pid := e.readyLedger(admin, pmo, pm, pmID, "确认但不改图")
	base := "/api/projects/" + pid
	e.must(pm, "POST", base+"/chart/confirm", nil)
	if _, versions := e.list(admin, base+"/versions"); len(versions) != 1 {
		t.Fatalf("没改过图的确认不应另存基线,得到 %d 版", len(versions))
	}
}

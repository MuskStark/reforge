package main

import (
	"sort"
	"strings"
	"testing"
)

// 数据可见性(2026-12-17 用户要求,此前有岗位的人登录后能看到全部项目):管理员、PMO、CTO 看全部;
// PM / BH / TH 只看自己是成员的项目与自己提交的需求;纯提交人只看自己提交的。
// 列表里不出现,按项目 / 流程定义的任何读写一律 404「项目不存在」,全局视图(大屏 / 进度总览)403。
func TestProjectVisibility(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmA, _ := e.createUser(admin, "甲经理", RolePM)
	pmB, pmBID := e.createUser(admin, "乙经理", RolePM)
	bh, bhID := e.createUser(admin, "王经办", RoleHandler)
	plain, _ := e.createUser(admin, "路人丁", RoleNone)

	// 甲:甲经理自己提交的需求(他不是任何项目的成员);乙:管理员提交,乙经理是 PM、王经办是 BH
	pidA := e.submitProject(pmA, "可见性·甲的需求")
	pidB := e.submitProject(admin, "可见性·乙的需求")
	e.expectCode(e.member(admin, pidB, pmBID, RolePM, "add"), 200, "加 PM")
	e.expectCode(e.member(admin, pidB, bhID, RoleHandler, "add"), 200, "加 BH")
	procA := processIDByName(e, admin, "可见性·甲的需求")

	// names 这个人看到的项目名(按字母排序,列表本身是按时间倒序的)
	names := func(token string) []string {
		e.t.Helper()
		_, list := e.list(token, "/api/projects")
		out := []string{}
		for _, raw := range list {
			out = append(out, dig(raw, "name").(string))
		}
		sort.Strings(out)
		return out
	}
	join := func(ss []string) string { return strings.Join(ss, "|") }

	// ---- 列表:各自只看到该看的 ----
	if got := join(names(pmA)); got != "可见性·甲的需求" {
		t.Fatalf("甲经理应只看到自己提交的那一条,得到 %q", got)
	}
	if got := join(names(pmB)); got != "可见性·乙的需求" {
		t.Fatalf("乙经理应只看到自己是成员的那一条,得到 %q", got)
	}
	if got := join(names(bh)); got != "可见性·乙的需求" {
		t.Fatalf("BH 应只看到自己是成员的那一条,得到 %q", got)
	}
	if got := names(plain); len(got) != 0 {
		t.Fatalf("纯提交人没有提交过,不应看到任何项目: %q", got)
	}
	for _, tok := range []string{admin, pmo, cto} {
		if got := join(names(tok)); got != "可见性·乙的需求|可见性·甲的需求" {
			t.Fatalf("管理员 / PMO / CTO 应看到全部(名称按字母序),得到 %q", got)
		}
	}
	// 看全局的人点「我参与的」:按成员过滤
	if got := names(cto); len(got) != 2 {
		t.Fatalf("CTO 全部应为 2 条: %q", got)
	}
	if _, mine := e.list(cto, "/api/projects?view=mine"); len(mine) != 0 {
		t.Fatalf("CTO 不是任何项目的成员,「我参与的」应为空: %+v", mine)
	}
	// 流程清单(前台与后台地址)同一口径
	for _, path := range []string{"/api/processes", "/api/admin/processes"} {
		if _, list := e.list(pmB, path); len(list) != 1 || dig(list[0], "name") != "可见性·乙的需求" {
			t.Fatalf("乙经理的流程清单 %s 应只有乙: %+v", path, list)
		}
	}

	// ---- 乙经理看甲的需求:按项目的所有读写一律 404,与不存在同一个答案 ----
	for _, m := range [][2]string{
		{"GET", "/api/projects/" + pidA}, {"GET", "/api/projects/" + pidA + "/intake"}, {"GET", "/api/projects/" + pidA + "/ledger"},
		{"GET", "/api/projects/" + pidA + "/events"}, {"GET", "/api/projects/" + pidA + "/comments"}, {"GET", "/api/projects/" + pidA + "/items"},
		{"GET", "/api/projects/" + pidA + "/export"}, {"PUT", "/api/projects/" + pidA + "/intake/solution"},
		{"PUT", "/api/projects/" + pidA + "/members"}, {"POST", "/api/projects/" + pidA + "/ledger/state"},
	} {
		e.fail(pmB, m[0], m[1], map[string]any{"nodes": []any{}}, 404, "项目不存在")
	}
	// 流程定义同理(前台地址、后台地址)
	e.fail(pmB, "GET", "/api/processes/"+procA, nil, 404, "项目不存在")
	e.fail(pmB, "GET", "/api/admin/processes/"+procA, nil, 404, "项目不存在")
	e.fail(pmB, "PUT", "/api/admin/processes/"+procA+"?via=form", processPayload("可见性·甲的需求"), 404, "项目不存在")
	// 全局视图:大屏 / 进度总览只给看全局的人
	e.fail(pmB, "GET", "/api/overview?full=1", nil, 403, "仅对")
	e.fail(bh, "GET", "/api/overview", nil, 403, "仅对")
	e.fail(plain, "GET", "/api/overview", nil, 403, "仅对")
	for _, tok := range []string{admin, pmo, cto} {
		e.must(tok, "GET", "/api/overview", nil)
	}
	// 导出清单按可见范围出数:乙经理的清单里没有甲的需求
	code, _, body := e.raw(pmB, "/api/projects/export.csv")
	if code != 200 || strings.Contains(body, "甲的需求") || !strings.Contains(body, "乙的需求") {
		t.Fatalf("乙经理的导出清单应只有乙: %d %q", code, body)
	}

	// ---- 成员身份变了,可见性跟着变 ----
	e.expectCode(e.member(admin, pidA, bhID, RoleHandler, "add"), 200, "加 BH")
	e.must(bh, "GET", "/api/projects/"+pidA, nil)
	if got := join(names(bh)); got != "可见性·乙的需求|可见性·甲的需求" {
		t.Fatalf("加进甲之后 BH 应看到两条,得到 %q", got)
	}
	e.expectCode(e.member(admin, pidA, bhID, RoleHandler, "remove"), 200, "移出 BH")
	e.fail(bh, "GET", "/api/projects/"+pidA, nil, 404, "项目不存在")

	// ---- 提交人始终看得到自己提交的:即使项目推进、成员变化 ----
	e.must(pmo, "PUT", "/api/projects/"+pidA+"/intake/triage", map[string]any{"value": "高", "complexity": "中", "conclusion": "初析", "completeness": Complete, "done": true})
	e.must(pmA, "GET", "/api/projects/"+pidA, nil)

	// ---- 未登录:仍是 401(门不改变未登录的行为) ----
	e.fail("", "GET", "/api/projects/"+pidB, nil, 401, "未登录")
}

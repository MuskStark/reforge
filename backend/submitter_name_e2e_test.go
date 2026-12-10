package main

import (
	"strings"
	"testing"
)

// 端到端:提交人显示名的口径(用户与岗位里改了显示名后,各处跟着变)。
// 提交人(created_by)能解析出账号时,项目列表 / 详情 / 搜索 / CSV 与 Markdown 导出
// 都显示其当前的显示名;解析不出账号(匿名时代的存量数据)时退回表单里填的申报人文字。
func TestSubmitterNameFollowsRename(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "nameadmin", "password": "pass1234"})["token"].(string)
	// 纯提交人 A 提交一条流程;processPayload 的申报人固定填「孙申报」
	a, aID := e.createUser(admin, "阿招", RoleNone)
	e.must(a, "POST", "/api/processes", processPayload("改名跟随的流程"))
	pid := e.projectByName(a, "改名跟随的流程")

	// 提交后:列表与详情都按 created_by 实时解析出当前显示名
	got(t, e.project(a, pid), "createdByName", "阿招")
	_, ls := e.list(admin, "/api/projects")
	if len(ls) != 1 {
		t.Fatalf("应只有 1 条项目: %+v", ls)
	}
	got(t, ls[0], "createdByName", "阿招")

	// 管理员在「用户与岗位」里把 A 的显示名改掉(不改登录名,会话不受影响)
	e.must(admin, "PATCH", "/api/admin/users/"+aID, map[string]any{"displayName": "招已改名"})

	// 改名后:详情与列表立刻显示新名字
	got(t, e.project(a, pid), "createdByName", "招已改名")
	_, ls = e.list(admin, "/api/projects")
	got(t, ls[0], "createdByName", "招已改名")

	// 按新名字能搜到,按旧名字搜不到
	_, hit := e.list(admin, "/api/projects?q=招已改名")
	if len(hit) != 1 {
		t.Fatalf("按新显示名应能搜到 1 条: %+v", hit)
	}
	_, miss := e.list(admin, "/api/projects?q=阿招")
	if len(miss) != 0 {
		t.Fatalf("按旧显示名不应搜到: %+v", miss)
	}

	// CSV 清单与 Markdown 报告同样跟随
	_, _, csvBody := e.raw(admin, "/api/projects/export.csv")
	if !strings.Contains(csvBody, "招已改名") || strings.Contains(csvBody, "阿招") {
		t.Fatalf("CSV 应显示新显示名: %q", csvBody)
	}
	_, _, md := e.raw(admin, "/api/projects/"+pid+"/export")
	if !strings.Contains(md, "提交人 / 申报人") || !strings.Contains(md, "招已改名") {
		t.Fatalf("Markdown 报告应显示新显示名: %q", md)
	}
}

// 端到端:解析不出账号时退回申报人。created_by 指向已不存在的账号(匿名时代存量数据的形态),
// createdByName 为空、applicant 保留原文字,导出退回申报人文字而不是冒充提交人。
func TestSubmitterNameFallsBackToApplicant(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "nameadmin2", "password": "pass1234"})["token"].(string)
	b, _ := e.createUser(admin, "李四", RoleNone)
	e.must(b, "POST", "/api/processes", processPayload("存量无名氏的流程"))
	pid := e.projectByName(b, "存量无名氏的流程")

	// 模拟存量:提交人账号已不存在
	if _, err := e.st.db.Exec(`UPDATE projects SET created_by = 'ghost' WHERE id = $1`, pid); err != nil {
		t.Fatalf("改存量数据失败: %v", err)
	}

	pr := e.project(admin, pid)
	got(t, pr, "createdByName", "")
	got(t, pr, "applicant", "孙申报")

	// CSV 里该行退回申报人文字
	_, _, csvBody := e.raw(admin, "/api/projects/export.csv")
	if !strings.Contains(csvBody, "孙申报") {
		t.Fatalf("CSV 解析不出账号时应退回申报人: %q", csvBody)
	}
	// Markdown 报告同样退回,且表头如实叫「提交人 / 申报人」
	_, _, md := e.raw(admin, "/api/projects/"+pid+"/export")
	if !strings.Contains(md, "提交人 / 申报人") || !strings.Contains(md, "孙申报") {
		t.Fatalf("Markdown 报告解析不出账号时应退回申报人: %q", md)
	}
}

package main

import "testing"

// 收集表的服务端草稿:存、取、删各账号互不串;形状不对的拒收;新流程提交成功后自动删掉
func TestProcessDraft(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	zhao, _ := e.createUser(admin, "赵申报", RoleHandler)
	qian, _ := e.createUser(admin, "钱申报", RoleHandler)

	// 还没有草稿:永远是对象,value 为空
	out := e.must(zhao, "GET", "/api/me/process-draft", nil)
	if out["value"] != nil || out["updatedAt"] != "" {
		t.Fatalf("没有草稿时应返回空值: %v", out)
	}

	draft := map[string]any{"name": "采购申请", "description": "", "applicant": "赵申报",
		"steps": []any{map[string]any{"id": "s1", "name": "提交申请", "mode": "online"}}}
	saved := e.must(zhao, "PUT", "/api/me/process-draft", map[string]any{"value": draft})
	if saved["updatedAt"] == "" || saved["updatedAt"] == nil {
		t.Fatalf("保存后应返回保存时间: %v", saved)
	}

	// 另一个账号看不到;本人取回的内容一致
	if got := e.must(qian, "GET", "/api/me/process-draft", nil); got["value"] != nil {
		t.Fatalf("草稿不应串到别的账号: %v", got)
	}
	back := e.must(zhao, "GET", "/api/me/process-draft", nil)
	if dig(back, "value", "name") != "采购申请" || len(dig(back, "value", "steps").([]any)) != 1 {
		t.Fatalf("取回的草稿与存入的不一致: %v", back)
	}

	// 形状不对的拒收,并说清原因
	e.fail(zhao, "PUT", "/api/me/process-draft", map[string]any{"value": map[string]any{"steps": "不是数组"}}, 400, "没有步骤")
	e.fail(zhao, "PUT", "/api/me/process-draft", map[string]any{"value": map[string]any{"name": 1, "steps": []any{}}}, 400, "不是文字")
	e.fail("", "PUT", "/api/me/process-draft", map[string]any{"value": draft}, 401, "未登录")
	// 被拒收后原来的草稿还在
	if dig(e.must(zhao, "GET", "/api/me/process-draft", nil), "value", "name") != "采购申请" {
		t.Fatalf("拒收不该影响已存的草稿")
	}

	// 清空重填
	e.must(zhao, "DELETE", "/api/me/process-draft", nil)
	if e.must(zhao, "GET", "/api/me/process-draft", nil)["value"] != nil {
		t.Fatalf("删除后不应再有草稿")
	}

	// 存着草稿时提交了一条正式流程:草稿随之删除
	e.must(zhao, "PUT", "/api/me/process-draft", map[string]any{"value": draft})
	e.must(zhao, "POST", "/api/processes", simplePayload("草稿对应的正式流程"))
	if e.must(zhao, "GET", "/api/me/process-draft", nil)["value"] != nil {
		t.Fatalf("提交成功后服务端草稿应被删除")
	}
}

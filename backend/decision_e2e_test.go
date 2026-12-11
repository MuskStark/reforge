package main

import (
	"encoding/json"
	"reflect"
	"testing"
)

// 含判断节点的流程端到端:提交 → 读回一致 → 指标正确;校验失败与服务端草稿照常生效
func TestDecisionProcessE2E(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	zhao, _ := e.createUser(admin, "赵判断", RoleHandler)

	// onlineStep 线上步骤;offlineStep 线下步骤(按收集表的必填项要有一个经办部门)
	onlineStep := func(id, name, sys string, mobile any) map[string]any {
		return map[string]any{"id": id, "name": name, "mode": "online", "countersign": false,
			"online":  map[string]any{"systemName": sys, "mobileSupported": mobile},
			"offline": map[string]any{"documents": []any{}, "handlers": []any{}},
			"parties": []any{}, "waitFor": nil, "remark": ""}
	}
	offlineStep := func(id, name string) map[string]any {
		return map[string]any{"id": id, "name": name, "mode": "offline", "countersign": false,
			"online":  map[string]any{"systemName": "", "mobileSupported": nil},
			"offline": map[string]any{"documents": []any{}, "handlers": []map[string]any{{"department": "行政部", "staff": []any{}}}},
			"parties": []any{}, "waitFor": nil, "remark": ""}
	}
	options := func(two bool) []any {
		opts := []any{map[string]any{"id": "o1", "label": "是", "steps": []any{
			onlineStep("b1", "线上缴费", "支付平台", true),
			offlineStep("b2", "开具发票"),
		}}}
		if two {
			opts = append(opts, map[string]any{"id": "o2", "label": "否", "steps": []any{}})
		}
		return opts
	}
	payload := func(two bool) map[string]any {
		return map[string]any{"name": "收费流程", "description": "", "applicant": "赵判断",
			"steps": []any{
				onlineStep("s1", "提交申请", "OA", true),
				map[string]any{"id": "d1", "name": "是否收费", "kind": "decision", "options": options(two)},
				offlineStep("s2", "归档"),
			}}
	}

	// 只有一个情况:拒收并说清原因
	e.fail(zhao, "POST", "/api/processes", payload(false), 400, "判断节点「是否收费」至少要有 2 个情况")

	created := e.must(zhao, "POST", "/api/processes", payload(true))
	pid := created["id"].(string)

	// 读回一致:判断节点、情况与分支步骤原样保留
	back := e.must(zhao, "GET", "/api/processes/"+pid)
	var gotSteps, sentSteps []Step
	if err := json.Unmarshal(mustJSON(t, back["steps"]), &gotSteps); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(mustJSON(t, payload(true)["steps"]), &sentSteps); err != nil {
		t.Fatal(err)
	}
	sp := &Process{Steps: sentSteps}
	sanitize(sp) // 存库前会做同样的清洗,读回的内容应与之逐字段一致
	if !reflect.DeepEqual(gotSteps, sp.Steps) {
		t.Fatalf("读回的步骤与提交的不一致:\n got %+v\nwant %+v", gotSteps, sp.Steps)
	}
	d := gotSteps[1]
	if !isDecision(d) || d.Name != "是否收费" || len(d.Options) != 2 ||
		d.Options[0].Label != "是" || len(d.Options[0].Steps) != 2 || d.Options[1].Label != "否" {
		t.Fatalf("判断节点读回不完整: %+v", d)
	}

	// 指标正确:提交 + 判断节点 + 分支 2 步 + 归档 = 5;线上 2,线下 2,系统 2,移动端 2,断点 1
	// (分支内 线上缴费→开具发票);主干被判断节点隔开,提交→判断→归档不计断点
	view := e.must(zhao, "GET", "/api/projects/"+e.projectByName(zhao, "收费流程"))
	met, _ := view["metrics"].(map[string]any)
	if met["steps"] != float64(5) || met["onlineSteps"] != float64(2) || met["offlineSteps"] != float64(2) ||
		met["systems"] != float64(2) || met["mobileSteps"] != float64(2) || met["countersigns"] != float64(0) ||
		met["breakpoints"] != float64(1) {
		t.Fatalf("指标不符: %v", met)
	}

	// 服务端草稿:含判断节点的草稿原样存取
	draft := map[string]any{"name": "收费草稿", "steps": payload(true)["steps"]}
	e.must(zhao, "PUT", "/api/me/process-draft", map[string]any{"value": draft})
	saved := e.must(zhao, "GET", "/api/me/process-draft")
	var draftSteps []Step
	if err := json.Unmarshal(mustJSON(t, dig(saved, "value", "steps")), &draftSteps); err != nil {
		t.Fatal(err)
	}
	if len(draftSteps) != 3 || !isDecision(draftSteps[1]) || len(draftSteps[1].Options) != 2 {
		t.Fatalf("草稿里的判断节点应原样保存: %+v", draftSteps)
	}
}

// mustJSON 把响应里的片段转成 JSON 文本(数字、对象、数组均可)
func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

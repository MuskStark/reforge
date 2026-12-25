package main

import (
	"strings"
	"testing"
)

// 端到端:需求承接。连真实 PostgreSQL、走真实路由表,把
// 「提交 → PMO 初级分析 → 指派多名 PM → 三条推进线 → 申请 CTO 协助 → 提交技术可行性评估
//   → CTO 逐项评估 → PMO 终审(退回 / 通过)→ 进入下一阶段」整条闭环跑一遍,
// 并逐个核对每一步的越权与边界。测试工具函数 fillIntake / approveIntake / finalIntake 也供其他用例使用。

// intake 取承接的完整视图
func (e *env) intake(token, pid string) map[string]any {
	e.t.Helper()
	return e.must(token, "GET", "/api/projects/"+pid+"/intake", nil)
}

// fillIntake 把承接方案填到可以提交:流程完整性确认「结构完整」、写一条补充说明,给每个线下与
// 移动端节点各写一条原因与线上化方案(逐节点),只不互通的节点再补一条线上化方案(它不用写原因)。
// 测试流程(processPayload / travelPayload)三类节点都有。全总行实施;要测分行实施的用例自己再改 impl。
func (e *env) fillIntake(pm, pid string) {
	e.t.Helper()
	e.confirmChart(pm, pid)
	v := e.intake(pm, pid)
	nodesOf := func(line string) []map[string]any {
		out := []map[string]any{}
		for _, raw := range dig(v, "lines").([]any) {
			if dig(raw, "key").(string) != line {
				continue
			}
			for _, nd := range dig(raw, "nodes").([]any) {
				out = append(out, nd.(map[string]any))
			}
		}
		return out
	}
	seen := map[string]bool{}
	nodes := []map[string]any{}
	for _, line := range []string{LineOffline, LineMobile} {
		for _, nd := range nodesOf(line) {
			key := dig(nd, "key").(string)
			seen[key] = true
			name := dig(nd, "name").(string)
			nodes = append(nodes, map[string]any{
				"key": key, "line": line,
				"reason": "「" + name + "」仍是老办法的原因",
				"plan":   "「" + name + "」改为线上办理并接入移动端",
			})
		}
	}
	for _, nd := range nodesOf(LineInterop) { // 只不互通的节点(双计入的上面已写过):补线上化方案
		key := dig(nd, "key").(string)
		if seen[key] {
			continue
		}
		seen[key] = true
		nodes = append(nodes, map[string]any{
			"key": key, "line": LineInterop,
			"plan": "「" + dig(nd, "name").(string) + "」改为线上办理并接入移动端",
		})
	}
	e.must(pm, "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{
		"completeness": Complete, "completenessNote": "退回路径已补全",
		"summary": "全部节点线上办理、系统互通并支持移动端",
		"nodes":   nodes,
	})
}

// approveIntake 评审人给全部不互通节点与分行实施节点写好结论,并表决通过
func (e *env) approveIntake(cto, pid, reviewID string) map[string]any {
	e.t.Helper()
	return e.approveIntakeWith(cto, pid, reviewID, "")
}

// approveIntakeWith 同 approveIntake,表决时带上评审意见
func (e *env) approveIntakeWith(cto, pid, reviewID, comment string) map[string]any {
	e.t.Helper()
	return e.must(cto, "POST", "/api/reviews/"+reviewID+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": comment, "nodeAnalyses": e.nodeConclusions(cto, pid),
	})
}

// nodeConclusions 项目的每个不互通节点与每个分行实施节点各一条结论(按情形 b/c 的口径)
func (e *env) nodeConclusions(token, pid string) []map[string]any {
	e.t.Helper()
	v := e.intake(token, pid)
	out := []map[string]any{}
	for _, raw := range dig(v, "asIs", "interop").([]any) {
		out = append(out, map[string]any{"kind": AnalysisInterop, "nodeKey": dig(raw, "key"), "conclusion": "可以衔接：接口自动同步"})
	}
	// 新流程判断 custom:整条按分行实施,全部问题节点都要可行性结论(不只选了分行实施的)
	allBranch := false
	if val, ok := dig(v, "branch", "value").(string); ok && dig(v, "branch", "decided") == true && val == BranchCustom {
		allBranch = true
	}
	seen := map[string]bool{}
	for _, raw := range dig(v, "lines").([]any) {
		for _, nd := range dig(raw, "nodes").([]any) {
			if dig(nd, "impl").(string) != ImplBranch && !allBranch {
				continue
			}
			key := dig(nd, "key").(string)
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, map[string]any{"kind": AnalysisBranch, "nodeKey": key, "conclusion": "可行：各分行本地配置"})
		}
	}
	return out
}

// finalIntake 终审人(测试里用管理员兜底)给出终审结论
func (e *env) finalIntake(final, pid, decision, note string) map[string]any {
	e.t.Helper()
	return e.must(final, "POST", "/api/projects/"+pid+"/intake/final", map[string]any{"decision": decision, "note": note})
}

// 报告流程:与设计稿同款(员工差旅报销,12 个节点)——线下 3、系统不互通 3、无法实现移动端 4,
// 另含一个会签,用来核对会签内部子步骤的诊断。
func travelPayload(name string) map[string]any {
	blank := map[string]any{"documents": []any{}, "handlers": []any{}}
	on := func(sys string, mobile bool, interop any) map[string]any {
		return map[string]any{"systemName": sys, "mobileSupported": mobile, "dataInteroperable": interop}
	}
	step := func(id, name, mode string, online map[string]any, parties []any) map[string]any {
		return map[string]any{"id": id, "name": name, "mode": mode, "countersign": len(parties) > 0,
			"online": online, "offline": blank, "parties": parties, "waitFor": nil, "remark": ""}
	}
	off := func(id, name string) map[string]any {
		return map[string]any{"id": id, "name": name, "mode": "offline", "countersign": false,
			"online":  map[string]any{"systemName": "", "mobileSupported": nil},
			"offline": map[string]any{"documents": []any{}, "handlers": []map[string]any{{"department": "财务部", "staff": []string{}}}},
			"parties": []any{}, "waitFor": nil, "remark": ""}
	}
	// no = 与上一步系统不互通
	no := false
	return map[string]any{
		"name": name, "description": "", "applicant": "周琳",
		"steps": []map[string]any{
			step("t1", "提交出差申请", "online", on("OA", true, nil), []any{}),
			step("t2", "部门主管审批", "online", on("OA", true, nil), []any{}),
			step("t3", "分管领导审批", "online", on("OA", true, nil), []any{}),
			step("t4", "行程预订", "online", on("商旅平台", false, no), []any{}), // 与 OA 不互通
			step("t5", "借款申请", "online", on("费控", false, no), []any{}),   // 与商旅平台不互通
			step("t6", "报销单填写", "online", on("费控", false, nil), []any{}),
			off("t7", "发票粘贴与签字"),
			off("t8", "部门预算审核"),
			step("t9", "财务复核", "online", on("财务系统", false, nil), []any{}), // 上一步线下,不涉及互通
			step("t10", "出纳付款", "online", on("财务系统", true, nil), []any{}),
			step("t11", "付款结果回写", "online", on("费控", true, no), []any{}), // 与财务系统不互通
			off("t12", "纸质凭证归档"),
		},
	}
}

// 差旅流程的自动诊断:三类节点各是哪几个
func TestIntakeDiagnosisThroughAPI(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	e.useLegacyTemplates(admin) // 存量七阶段口径的承接诊断与缺项清单(台账模式的缺项另见 ledger_e2e_test.go)
	if code, _ := e.req(admin, "POST", "/api/processes", travelPayload("员工差旅报销流程")); code != 201 {
		t.Fatalf("提交流程期望 201,得到 %d", code)
	}
	pid := e.projectByName(admin, "员工差旅报销流程")

	// 未登录不能看;项目没有承接阶段以外的路径都挂在项目下
	e.fail("", "GET", "/api/projects/"+pid+"/intake", nil, 401, "未登录")
	e.fail(admin, "GET", "/api/projects/nope/intake", nil, 404, "不存在")

	// 列表里的摘要
	_, list := e.list(admin, "/api/projects")
	got(t, list[0], "intake", "phase", PhaseTriage)
	got(t, list[0], "intake", "offline", float64(3))
	got(t, list[0], "intake", "interop", float64(3))
	got(t, list[0], "intake", "mobile", float64(4))
	got(t, list[0], "pendingOn", PendingPMO)
	got(t, e.project(admin, pid), "pendingOn", PendingPMO)

	// 完整视图:三类节点按步骤顺序,带序号、名称、系统与上一衔接处的系统
	v := e.intake(admin, pid)
	got(t, v, "phase", PhaseTriage)
	got(t, v, "asIs", "steps", float64(12))
	names := func(line string) []string {
		out := []string{}
		for _, raw := range dig(v, "asIs", line).([]any) {
			out = append(out, dig(raw, "name").(string))
		}
		return out
	}
	if got := names("offline"); strings.Join(got, ",") != "发票粘贴与签字,部门预算审核,纸质凭证归档" {
		t.Fatalf("线下节点: %v", got)
	}
	if got := names("interop"); strings.Join(got, ",") != "行程预订,借款申请,付款结果回写" {
		t.Fatalf("系统不互通: %v", got)
	}
	if got := names("mobile"); strings.Join(got, ",") != "行程预订,借款申请,报销单填写,财务复核" {
		t.Fatalf("无法移动端: %v", got)
	}
	// 同一个节点(行程预订)既不互通也不支持移动端,标识相同
	if dig(v, "asIs", "interop", "0", "key") != dig(v, "asIs", "mobile", "0", "key") ||
		dig(v, "asIs", "interop", "0", "from") != "OA" || dig(v, "asIs", "interop", "1", "from") != "商旅平台" ||
		dig(v, "asIs", "interop", "2", "from") != "财务系统" || dig(v, "asIs", "mobile", "0", "system") != "商旅平台" ||
		dig(v, "asIs", "offline", "2", "step") != float64(12) {
		t.Fatalf("节点上的系统与序号不符: %+v", dig(v, "asIs"))
	}
	// 立项时与当前工作副本相同(还没改过流程定义);三条线按解决顺序,节点挂在各自名下
	got(t, v, "current", "offline", "2", "name", "纸质凭证归档")
	if len(dig(v, "lines").([]any)) != 3 ||
		dig(v, "lines", "0", "key") != LineOffline || dig(v, "lines", "1", "key") != LineInterop || dig(v, "lines", "2", "key") != LineMobile ||
		len(dig(v, "lines", "0", "nodes").([]any)) != 3 || len(dig(v, "lines", "1", "nodes").([]any)) != 3 || len(dig(v, "lines", "2", "nodes").([]any)) != 4 ||
		dig(v, "lines", "0", "nodes", "0", "status") != PlanPending || dig(v, "lines", "0", "remaining") != float64(3) {
		t.Fatalf("三条推进线: %+v", v["lines"])
	}
	// JSON 列表字段恒为数组
	for _, key := range []string{"points", "finals", "missing", "ownLines", "analyses"} {
		if _, ok := v[key].([]any); !ok {
			t.Fatalf("%s 应为数组: %#v", key, v[key])
		}
	}
	// 提交评估前的缺项(2026-12-14 线上化方案按节点写):完整性、每个线下与移动端节点的原因(逐节点,
	// 精确到节点;不互通的行程预订按移动端计)、每个问题节点怎么线上化(线下 → 移动端 → 不互通去重)、
	// 价值与复杂度;补充说明可选,不再出现
	want := []string{"还没确认流程是否完整",
		"「发票粘贴与签字」的原因", "「部门预算审核」的原因", "「纸质凭证归档」的原因",
		"「行程预订」的原因", "「借款申请」的原因", "「报销单填写」的原因", "「财务复核」的原因",
		"「发票粘贴与签字」怎么线上化", "「部门预算审核」怎么线上化", "「纸质凭证归档」怎么线上化",
		"「行程预订」怎么线上化", "「借款申请」怎么线上化", "「报销单填写」怎么线上化", "「财务复核」怎么线上化",
		"「付款结果回写」怎么线上化",
		"还没评估改造价值", "还没评估复杂度"}
	if missing := v["missing"].([]any); len(missing) != len(want) {
		t.Fatalf("缺项: %v", missing)
	} else {
		for i := range want {
			if missing[i] != want[i] {
				t.Fatalf("缺项[%d]: got %v want %v", i, missing[i], want[i])
			}
		}
	}
	// 管理员能初析、能指派;能力表由服务端下发
	got(t, v, "can", "triage", true)
	got(t, v, "can", "assign", true)
	got(t, v, "can", "final", false)
	got(t, v, "can", "edit", false)
	got(t, v, "ctoSupport", "status", SupportNone)
}

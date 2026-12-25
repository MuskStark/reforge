package main

import (
	"context"
	"strings"
	"testing"
)

// 端到端:需求承接的完整闭环与分支。与 TestProjectLifecycle 的区别:那里只走一条直线(提交 → 通过),
// 这里覆盖权限矩阵、分支与边界——方案由谁可以改、申请 CTO 协助的状态流转、评估草稿与替代方案的校验、
// PMO 退回后重提另起一轮、主负责的更替、模板里没有承接阶段、终审积压、跳过与取消。

// readyForIntake 提交一条差旅流程,由 PMO 完成初级分析并指派 PM,返回项目 ID。此后项目处于「PM 推进」。
func (e *env) readyForIntake(admin, pmo, pm, pmID, name string) string {
	e.t.Helper()
	if code, _ := e.req(admin, "POST", "/api/processes", travelPayload(name)); code != 201 {
		e.t.Fatalf("提交流程期望 201,得到 %d", code)
	}
	pid := e.projectByName(admin, name)
	e.must(pmo, "PUT", "/api/projects/"+pid+"/intake/triage", map[string]any{
		"value": "高", "complexity": "中", "priority": "high", "conclusion": "问题集中在发票处理与三套系统的交接处",
		"completeness": HasGaps, "completenessNote": "缺退回路径", "done": true,
	})
	e.must(pmo, "PUT", "/api/projects/"+pid+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	return pid
}

// toFinalPending 把方案填齐、提交评估并由 CTO 通过,项目停在「等 PMO 终审」
func (e *env) toFinalPending(pm, cto, pid string) string {
	e.t.Helper()
	e.fillIntake(pm, pid)
	rv, _ := e.submit(pm, pid, "方案已齐备")
	e.approveIntake(cto, pid, rv)
	return rv
}

// TestIntakeLoop 走 travelPayload(线下 3、不互通 3、移动端 4):存在不互通节点,提交必然移交 CTO——
// 覆盖方案由谁可以改、按节点交由 BH 的权限边界、实施方式的跨线一致、申请 CTO 协助、缺项提示精确到节点、
// CTO 逐节点结论缺一不能通过、PMO 退回与终审、终审积压的大屏口径。
func TestIntakeLoop(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	e.useLegacyTemplates(admin) // 存量七阶段口径:承接 → 终审 → 阶段 2(台账模式见 ledger_e2e_test.go)
	cto1, _ := e.createUser(admin, "张技术", RoleCTO)
	cto2, _ := e.createUser(admin, "钱技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm1, pm1ID := e.createUser(admin, "陈昊", RolePM)
	_, pm2ID := e.createUser(admin, "林悦", RolePM)
	h1, h1ID := e.createUser(admin, "赵倩", RoleHandler)
	h2, h2ID := e.createUser(admin, "王磊", RoleHandler)
	outsider, outsiderID := e.createUser(admin, "路人甲", RoleHandler)

	pid := e.readyForIntake(admin, pmo, pm1, pm1ID, "员工差旅报销流程")
	base := "/api/projects/" + pid
	sol, sup, pts, fin := base+"/intake/solution", base+"/intake/cto-support", base+"/intake/points", base+"/intake/final"

	// ---- PM 承接:可以有多名 PM;PM 自己分配多名 BH ----
	e.must(pmo, "PUT", base+"/members", map[string]any{"userId": pm2ID, "role": RolePM, "action": "add"})
	e.must(pm1, "PUT", base+"/members", map[string]any{"userId": h1ID, "role": RoleHandler, "action": "add"})
	e.must(pm1, "PUT", base+"/members", map[string]any{"userId": h2ID, "role": RoleHandler, "action": "add"})
	v := e.intake(pm1, pid)
	got(t, v, "phase", PhaseAdvance)
	got(t, v, "leadPmName", "陈昊")
	got(t, v, "can", "edit", true)
	got(t, v, "can", "triage", false) // 已指派 PM,初级分析完成
	nodeKey := func(line, i string) string { return dig(v, "lines", line, "nodes", i, "key").(string) }
	t4 := nodeKey("2", "0") // 行程预订:既不互通也不支持移动端,双计入
	if t4 != nodeKey("1", "0") {
		t.Fatalf("行程预订应在系统不互通与无法移动端两条线里是同一个节点")
	}

	// ---- 方案由谁可以改:PM / CTO / 管理员能改全部;被交由的经办只能改自己节点的原因 ----
	e.fail(outsider, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "reason": "x"}}}, 404, "项目不存在") // 项目外的人看不到这个项目
	e.fail(h1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "reason": "x"}}}, 403, "权限")
	e.fail(h1, "PUT", sol, map[string]any{"summary": "x"}, 403, "权限")
	// 「交由」的对象必须是项目的参与成员
	e.fail(pm1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "assigneeId": outsiderID}}}, 400, "参与成员")
	// 校验:节点必须在诊断结果里、实施方式要合法、同一节点一笔请求里只能出现一次
	e.fail(pm1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": "m:4:nope", "line": LineOffline, "reason": "x"}}}, 400, "诊断结果")
	e.fail(pm1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "impl": "both"}}}, 400, "实施方式")
	e.fail(pm1, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": nodeKey("0", "0"), "line": LineOffline, "reason": "x"}, {"key": nodeKey("0", "0"), "line": LineOffline, "reason": "y"},
	}}, 400, "只能出现一次")
	e.fail(pm1, "PUT", sol, map[string]any{"completeness": "fine"}, 400, "不合法")

	// 把「发票粘贴与签字」交由赵倩分析:她收到通知,动态里也记一笔
	v = e.must(pm1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "assigneeId": h1ID}}})
	got(t, v, "lines", "0", "nodes", "0", "assigneeId", h1ID)
	got(t, v, "lines", "0", "nodes", "0", "assigneeName", "赵倩")
	if !hasText(e.must(h1, "GET", "/api/notifications", nil)["list"], "intake_node_assigned", "「发票粘贴与签字」的原因交给你分析") {
		t.Fatalf("被交由的 BH 应收到通知")
	}
	if _, events := e.list(pm1, base+"/events"); !hasKind(events, "intake_node_assigned") {
		t.Fatalf("交由节点应记入动态: %+v", events)
	}
	// 赵倩改自己节点的原因:可以;别人的节点、实施方式、换人、整体字段都不行
	v = e.must(h1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "reason": "财务要求核对发票原件并手写签字"}}})
	got(t, v, "lines", "0", "nodes", "0", "reason", "财务要求核对发票原件并手写签字")
	got(t, v, "lines", "0", "nodes", "0", "updatedByName", "赵倩")
	e.fail(h1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "1"), "line": LineOffline, "reason": "x"}}}, 403, "权限")
	e.fail(h2, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "reason": "x"}}}, 403, "权限")
	e.fail(h1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "impl": ImplBranch}}}, 403, "权限")
	e.fail(h1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": nodeKey("0", "0"), "line": LineOffline, "assigneeId": h2ID}}}, 403, "权限")
	e.fail(h1, "PUT", sol, map[string]any{"completeness": Complete}, 403, "权限")

	// ---- 实施方式:节点属性,双计入节点跨线一致;分行实施意味着强制移交 CTO ----
	v = e.must(pm1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": t4, "line": LineMobile, "impl": ImplBranch}}})
	got(t, v, "lines", "2", "nodes", "0", "impl", ImplBranch)
	got(t, v, "lines", "1", "nodes", "0", "impl", ImplBranch) // interop 行里的行程预订同步成一致
	v = e.must(pm1, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": t4, "line": LineMobile, "impl": ImplHQ}}})
	got(t, v, "lines", "1", "nodes", "0", "impl", ImplHQ)

	// ---- 申请 CTO 协助:PM 发起并写明事项 → 通知全部 CTO → CTO 响应 → 结束 ----
	do := func(action, note string) map[string]any {
		return map[string]any{"action": action, "note": note}
	}
	e.fail(h1, "POST", sup, do("request", "需要技术预判"), 403, "权限")
	e.fail(pm1, "POST", sup, do("request", ""), 400, "写明")
	e.fail(pm1, "POST", sup, do("bogus", ""), 400, "不合法")
	e.fail(cto1, "POST", sup, do("join", ""), 409, "没有等待响应")
	v = e.must(pm1, "POST", sup, do("request", "电子档案合规性与商旅平台接口能力需要预判"))
	got(t, v, "ctoSupport", "status", SupportRequested)
	got(t, v, "ctoSupport", "reason", "电子档案合规性与商旅平台接口能力需要预判")
	got(t, v, "ctoSupport", "requestedByName", "陈昊")
	got(t, e.intake(cto1, pid), "can", "joinCto", true)
	got(t, e.intake(pm1, pid), "can", "joinCto", false)
	e.fail(pm1, "POST", sup, do("request", "再申请一次"), 409, "已经申请过")
	for _, who := range []string{cto1, cto2} {
		if !hasKind(e.must(who, "GET", "/api/notifications", nil)["list"], "cto_support_requested") {
			t.Fatalf("%s 应收到 CTO 协助申请", who)
		}
	}
	e.fail(pm1, "POST", sup, do("join", ""), 403, "权限")
	e.fail(h1, "POST", sup, do("release", ""), 403, "权限")
	v = e.must(cto1, "POST", sup, do("join", ""))
	got(t, v, "ctoSupport", "status", SupportJoined)
	got(t, v, "ctoSupport", "joinedByName", "张技术")
	if !hasKind(e.must(pm1, "GET", "/api/notifications", nil)["list"], "cto_support_joined") {
		t.Fatalf("PM 应收到 CTO 已加入协助的通知")
	}
	e.fail(cto1, "POST", sup, do("join", ""), 409, "没有等待响应")
	e.fail(pm1, "POST", sup, do("withdraw", ""), 409, "没有等待响应")
	got(t, e.must(pm1, "POST", sup, do("release", "")), "ctoSupport", "status", SupportNone)
	// 撤回:还没人响应的申请可以撤回,撤回后 CTO 不能再加入
	e.must(pm1, "POST", sup, do("request", "接口可行性需要预判"))
	got(t, e.must(pm1, "POST", sup, do("withdraw", "")), "ctoSupport", "status", SupportNone)
	e.fail(cto2, "POST", sup, do("join", ""), 409, "没有等待响应")

	// ---- 技术点机制已退场:接口只对存量保留,只有项目管理者能在 PM 推进时增删 ----
	e.fail(h1, "POST", pts, map[string]any{"title": "发票影像采集与查验"}, 403, "权限")
	p1 := e.must(pm1, "POST", pts, map[string]any{"title": "发票影像采集与查验", "line": LineOffline})
	e.must(pm1, "DELETE", "/api/intake/points/"+p1["id"].(string))
	e.fail(pm1, "DELETE", "/api/intake/points/"+p1["id"].(string), nil, 404, "不存在")

	// ---- 缺项提示精确到节点:t7 的原因赵倩已写,原因按线下 → 移动端、线上化方案按线下 → 移动端 → 不互通列出 ----
	e.fail(pm1, "POST", base+"/reviews", map[string]any{"summary": ""}, 400, "承接方案还不完整")
	v = e.intake(pm1, pid)
	wantMissing := []string{"流程还有缺口，补全并确认「结构完整」后才能提交", // 初析时标了「有缺口」
		"「部门预算审核」的原因", "「纸质凭证归档」的原因",
		"「行程预订」的原因", "「借款申请」的原因", "「报销单填写」的原因", "「财务复核」的原因",
		"「发票粘贴与签字」怎么线上化", "「部门预算审核」怎么线上化", "「纸质凭证归档」怎么线上化",
		"「行程预订」怎么线上化", "「借款申请」怎么线上化", "「报销单填写」怎么线上化", "「财务复核」怎么线上化",
		"「付款结果回写」怎么线上化"}
	if missing := v["missing"].([]any); len(missing) != len(wantMissing) {
		t.Fatalf("缺项: %v", missing)
	} else {
		for i := range wantMissing {
			if missing[i] != wantMissing[i] {
				t.Fatalf("缺项[%d]: got %v want %v", i, missing[i], wantMissing[i])
			}
		}
	}

	// ---- 填齐并提交:原因之外,每个问题节点(含只不互通的付款结果回写)都要写线上化方案 ----
	e.must(pm1, "PUT", sol, map[string]any{
		"completeness": Complete, "completenessNote": "退回路径已补全",
		"summary": "线下节点全部影像化并线上归档,商旅与费控由接口打通,报销与复核接入移动待办",
		"nodes": []map[string]any{
			{"key": nodeKey("0", "0"), "line": LineOffline, "plan": "拍照上传,OCR 识别后线上签字"}, // 原因赵倩已写,这里补线上化方案
			{"key": nodeKey("0", "1"), "line": LineOffline, "reason": "预算员要求纸质单据逐笔核签", "plan": "预算表线上核签"},
			{"key": nodeKey("0", "2"), "line": LineOffline, "reason": "档案管理制度只收纸质凭证", "plan": "影像化归档"},
			{"key": nodeKey("2", "0"), "line": LineMobile, "reason": "商旅平台只有网页版", "plan": "接口对接商旅平台"},
			{"key": nodeKey("2", "1"), "line": LineMobile, "reason": "费控系统没有移动端", "plan": "接入费控移动端"},
			{"key": nodeKey("2", "2"), "line": LineMobile, "reason": "报销表单复杂,未做响应式布局", "plan": "移动端表单分步填写"},
			{"key": nodeKey("2", "3"), "line": LineMobile, "reason": "复核要对照大屏影像", "plan": "影像同步到移动端"},
			{"key": nodeKey("1", "2"), "line": LineInterop, "plan": "银企直连自动回写"}, // 只不互通:不用写原因
		},
	})
	v = e.intake(pm1, pid)
	got(t, v, "completeness", Complete)
	got(t, v, "summary", "线下节点全部影像化并线上归档,商旅与费控由接口打通,报销与复核接入移动待办")
	if missing := v["missing"].([]any); len(missing) != 0 {
		t.Fatalf("方案齐备后不应还有缺项: %v", missing)
	}
	rv := e.must(pm1, "POST", base+"/reviews", map[string]any{"summary": "请评估商旅与费控的衔接", "wantCto": false})
	rid := rv["id"].(string)
	got(t, rv, "mode", ModeAny)
	if n := len(rv["reviewers"].([]any)); n != 2 {
		t.Fatalf("评审人应为全部 CTO(两位),得到 %d", n)
	}
	v = e.intake(pm1, pid)
	got(t, v, "phase", PhaseAssess)
	got(t, v, "round", float64(1))
	got(t, v, "reviewId", rid)
	got(t, v, "reviewStatus", ReviewPending)
	got(t, v, "can", "edit", false)
	got(t, v, "can", "assess", false)
	got(t, e.intake(cto1, pid), "can", "assess", true)
	// 评估进行中:方案锁定
	e.fail(pm1, "PUT", sol, map[string]any{"summary": "改"}, 409, "只能在 PM 推进时修改")

	// ---- CTO 逐节点评估:资格、草稿、缺一不能通过 ----
	assess, decide := "/api/reviews/"+rid+"/assessment", "/api/reviews/"+rid+"/decide"
	na := func(kind, key string) map[string]any {
		return map[string]any{"kind": kind, "nodeKey": key, "conclusion": "可以衔接：接口自动同步"}
	}
	for _, who := range []string{pm1, h1, outsider} {
		e.fail(who, "PUT", assess, map[string]any{"nodeAnalyses": []map[string]any{na(AnalysisInterop, t4)}}, 403, "权限")
	}
	// 无权的人拿不到评估的内容:先报权限,而不是「还没有结论」
	e.fail(pm1, "POST", decide, map[string]any{"decision": DecisionApprove}, 403, "权限")
	e.fail(cto1, "PUT", assess, map[string]any{"nodeAnalyses": []map[string]any{{"kind": "bogus", "nodeKey": t4, "conclusion": "x"}}}, 400, "衔接结论")
	e.fail(cto1, "PUT", assess, map[string]any{"nodeAnalyses": []map[string]any{{"kind": AnalysisBranch, "nodeKey": t4, "conclusion": "x"}}}, 400, "评估范围")
	// 先存两个衔接结论的草稿
	e.must(cto1, "PUT", assess, map[string]any{"nodeAnalyses": []map[string]any{na(AnalysisInterop, t4), na(AnalysisInterop, nodeKey("1", "1"))}})
	v = e.intake(cto1, pid)
	got(t, v, "analyses", "0", "kind", AnalysisInterop)
	got(t, v, "analyses", "0", "userName", "张技术")
	// 还缺「付款结果回写」的衔接结论,不能通过
	e.fail(cto1, "POST", decide, map[string]any{"decision": DecisionApprove}, 400, "衔接结论")
	// 在表决的同一笔请求里补齐
	got(t, e.must(cto1, "POST", decide, map[string]any{
		"decision": DecisionApprove, "comment": "总体可行",
		"nodeAnalyses": []map[string]any{{"kind": AnalysisInterop, "nodeKey": nodeKey("1", "2"), "conclusion": "银企直连当日回写"}},
	}), "status", ReviewApproved)

	// ---- 评估通过:不进入下一阶段,等 PMO 终审 ----
	proj := e.project(pm1, pid)
	got(t, proj, "currentStage", float64(1))
	got(t, proj, "stages", "0", "status", StageInReview)
	got(t, proj, "pendingOn", PendingPMO)
	got(t, proj, "intake", "phase", PhaseFinal)
	got(t, proj, "intake", "finalPending", true)
	if _, p := e.list(cto2, "/api/reviews/pending"); len(p) != 0 {
		t.Fatalf("或签:首位 CTO 定论后另一位不再需要表决: %+v", p)
	}
	v = e.intake(pmo, pid)
	got(t, v, "phase", PhaseFinal)
	got(t, v, "finalPending", true)
	got(t, v, "can", "final", true)
	got(t, v, "can", "triage", false)
	got(t, v, "analyses", "2", "conclusion", "银企直连当日回写") // 三处衔接结论都留在这轮评审里
	got(t, e.intake(admin, pid), "can", "final", true)   // 管理员仍保有代行终审的权限(改数据),但不再是终审的经办人
	for _, who := range []string{pm1, cto1, h1} {
		got(t, e.intake(who, pid), "can", "final", false)
	}
	e.fail(outsider, "GET", "/api/projects/"+pid+"/intake", nil, 404, "项目不存在") // 项目外的人看不到这个项目
	// 终审待办只发 PMO 岗位(2026-12-23 用户定的:管理员不因为身份被当成流程节点的经办人)
	if !hasKind(e.must(pmo, "GET", "/api/notifications", nil)["list"], "intake_final_pending") {
		t.Fatalf("PMO 应收到终审待办")
	}
	if hasKind(e.must(admin, "GET", "/api/notifications", nil)["list"], "intake_final_pending") {
		t.Fatalf("管理员不应收到终审待办")
	}
	if _, p := e.list(admin, "/api/projects?pending=pmo"); len(p) != 1 || dig(p[0], "id") != pid {
		t.Fatalf("按「待 PMO 处理」筛选应只剩这一个项目: %+v", p)
	}
	// 大屏的全池诊断:差旅流程立项时诊断出 3 / 3 / 4;此刻有一个项目在等终审,没有等初析的
	if ov := e.must(pmo, "GET", "/api/overview?full=1", nil); dig(ov, "intake", "projects") != float64(1) ||
		dig(ov, "intake", "offline") != float64(3) || dig(ov, "intake", "interop") != float64(3) || dig(ov, "intake", "mobile") != float64(4) ||
		dig(ov, "intake", "offlineAffected") != float64(1) || dig(ov, "intake", "triage") != float64(0) || dig(ov, "intake", "final") != float64(1) {
		t.Fatalf("大屏的全池诊断不符: %+v", dig(ov, "intake"))
	}
	// 等终审时阶段在数据上仍是「评审中」,但导出里说成「待终审」;承接的评审通知按逐节点分析来说
	if _, _, md := e.raw(admin, base+"/export"); !strings.Contains(md, "| 待终审 |") || strings.Contains(md, "| 评审中 |") {
		t.Fatalf("等终审的阶段在报告里应写「待终审」:\n%s", md)
	}
	if !hasText(e.must(cto1, "GET", "/api/notifications", nil)["list"], "review_submitted", "提交了承接方案，请你逐节点分析") {
		t.Fatalf("有不互通节点时,承接的评审通知应请 CTO 逐节点分析")
	}
	// 时间线:评估通过并标注「等待终审」;没有技术点,总体结论按全部可行算
	_, events := e.list(admin, base+"/events")
	sawAwaiting := false
	for _, raw := range events {
		if ev := raw.(map[string]any); ev["kind"] == "review_approved" && dig(ev, "detail", "awaitingFinal") == true {
			sawAwaiting = true
			if dig(ev, "detail", "conclusion") != "pass" {
				t.Fatalf("没有技术点时总体结论应为通过: %+v", ev["detail"])
			}
		}
	}
	if !sawAwaiting {
		t.Fatalf("时间线应有「评估通过、等待终审」: %+v", events)
	}

	// ---- PMO 终审:退回整改 ----
	for _, who := range []string{pm1, cto1, h1} {
		e.fail(who, "POST", fin, map[string]any{"decision": FinalPassed}, 403, "权限")
	}
	e.fail(outsider, "POST", fin, map[string]any{"decision": FinalPassed}, 404, "项目不存在") // 项目外的人看不到这个项目
	e.fail(pmo, "POST", fin, map[string]any{"decision": "ok"}, 400, "不合法")
	e.fail(pmo, "POST", fin, map[string]any{"decision": FinalReturned}, 400, "退回整改必须写明")
	e.fail(pmo, "POST", fin, map[string]any{"decision": FinalPassedNotes}, 400, "有保留通过必须写明")
	v = e.finalIntake(pmo, pid, FinalReturned, "衔接时效满足不了报销时效，请与业务确认后再提")
	got(t, v, "phase", PhaseAdvance)
	got(t, v, "finalPending", false)
	// 能力表是按请求人算的:PMO 自己不能改方案;退回后 PM 可以继续修改
	got(t, v, "can", "edit", false)
	got(t, e.intake(pm1, pid), "can", "edit", true)
	got(t, v, "finals", "0", "decision", FinalReturned)
	got(t, v, "finals", "0", "decidedByName", "周琳")
	got(t, v, "finals", "0", "round", float64(1))
	proj = e.project(pm1, pid)
	got(t, proj, "stages", "0", "status", StageInProgress)
	got(t, proj, "pendingOn", "pm")
	got(t, proj, "intake", "phase", PhaseAdvance)
	// 退回后方案、上一轮的逐节点结论都还在;没有待终审的评估
	got(t, v, "lines", "0", "nodes", "0", "reason", "财务要求核对发票原件并手写签字")
	got(t, v, "analyses", "0", "conclusion", "可以衔接：接口自动同步")
	e.fail(pmo, "POST", fin, map[string]any{"decision": FinalPassed}, 409, "没有等你终审")
	for _, who := range []string{pm1, cto1} {
		if !hasKind(e.must(who, "GET", "/api/notifications", nil)["list"], "intake_final_returned") {
			t.Fatalf("%s 应收到终审退回的通知", who)
		}
	}

	// ---- 按意见调整后重新提交:另起一轮评估,这一轮由另一位 CTO 表决 ----
	e.must(pm1, "PUT", sol, map[string]any{"summary": "商旅与费控改为次日定时同步（业务已确认时效）"})
	rv2 := e.must(pm1, "POST", base+"/reviews", map[string]any{"summary": "已按终审意见调整"})
	rid2 := rv2["id"].(string)
	got(t, rv2, "round", float64(2))
	v = e.intake(cto2, pid)
	got(t, v, "round", float64(2))
	// 新一轮从空白开始:视图里是这一轮的结论,上一轮的不再显示(仍留在历史里)
	if n := len(v["analyses"].([]any)); n != 0 {
		t.Fatalf("新一轮评估开始时不应带上一轮的结论,得到 %d 条", n)
	}
	e.fail(cto2, "PUT", "/api/reviews/"+rid+"/assessment", map[string]any{"nodeAnalyses": []map[string]any{na(AnalysisInterop, t4)}}, 409, "已经结束")
	e.fail(cto2, "POST", "/api/reviews/"+rid2+"/decide", map[string]any{"decision": DecisionApprove}, 400, "衔接结论")
	got(t, e.must(cto2, "POST", "/api/reviews/"+rid2+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": "衔接方案可落地",
		"nodeAnalyses": e.nodeConclusions(cto2, pid),
	}), "status", ReviewApproved)
	v = e.finalIntake(pmo, pid, FinalPassedNotes, "影像识别准确率实测达标后复核")
	got(t, v, "phase", PhaseDone)
	got(t, v, "ctoSupport", "status", SupportNone)         // 承接完成,协助自动结束
	got(t, e.project(pm1, pid), "intake", "legacy", false) // 走完承接的不算「无承接记录」
	// 刚进入阶段 2、还没写过简报的项目不算「超过 7 天没有简报」;进入满 8 天后才提醒
	if err := scanUpdateDue(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if hasKind(e.must(pm1, "GET", "/api/notifications", nil)["list"], "update_due") {
		t.Fatalf("刚进入阶段 2 的项目不应收到「超过 7 天没有简报」")
	}
	if _, err := e.st.db.Exec(`UPDATE project_stages SET entered_at = now() - interval '8 days' WHERE project_id = $1 AND seq = 2`, pid); err != nil {
		t.Fatal(err)
	}
	if err := scanUpdateDue(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if !hasKind(e.must(pm1, "GET", "/api/notifications", nil)["list"], "update_due") {
		t.Fatalf("进入阶段 2 已满 8 天且没有简报,应提醒项目经理")
	}
	got(t, v, "finals", "0", "decision", FinalPassedNotes)
	got(t, v, "finals", "0", "round", float64(2))
	got(t, v, "finals", "1", "decision", FinalReturned) // 历次结论都留着,新到旧
	proj = e.project(pm1, pid)
	got(t, proj, "currentStage", float64(2))
	got(t, proj, "stages", "0", "status", StageApproved)
	got(t, proj, "stages", "0", "rounds", float64(2))
	got(t, proj, "stages", "1", "status", StageInProgress)
	got(t, proj, "pendingOn", "pm")
	got(t, proj, "intake", "phase", PhaseDone)
	got(t, proj, "intake", "finalPending", false)
	// 承接完成:方案只读,不能再终审
	got(t, e.intake(pm1, pid), "can", "edit", false)
	e.fail(pm1, "PUT", sol, map[string]any{"summary": "x"}, 409, "只能在 PM 推进时修改")
	e.fail(pmo, "POST", fin, map[string]any{"decision": FinalPassed}, 409, "没有等你终审")
	for _, who := range []string{pm1, h1, cto1} {
		if !hasKind(e.must(who, "GET", "/api/notifications", nil)["list"], "intake_final_passed") {
			t.Fatalf("%s 应收到终审通过的通知", who)
		}
	}

	// ---- 时间线把整个过程记全了 ----
	_, events = e.list(admin, base+"/events")
	kinds := map[string]bool{}
	for _, raw := range events {
		kinds[raw.(map[string]any)["kind"].(string)] = true
	}
	for _, kind := range []string{
		"intake_triaged", "intake_solution_updated", "intake_node_assigned",
		"cto_support_requested", "cto_support_joined", "cto_support_released", "cto_support_withdrawn",
		"intake_node_analyzed", "intake_final_returned", "intake_final_passed",
	} {
		if !kinds[kind] {
			t.Errorf("时间线应包含 %s: %v", kind, kinds)
		}
	}
}

// simplePayload 三步的简单流程:线下 1(纸质签字)、移动端 1(复印登记,线上但不支持移动端),
// 没有系统不互通——用来测跳过 CTO 与主动要求评估的两条提交路径。
func simplePayload(name string) map[string]any {
	blank := map[string]any{"documents": []any{}, "handlers": []any{}}
	// 线下步骤按收集表的必填项要有一个经办部门
	paper := map[string]any{"documents": []any{}, "handlers": []map[string]any{{"department": "行政部", "staff": []string{}}}}
	step := func(id, name, mode string, online, offline map[string]any) map[string]any {
		return map[string]any{"id": id, "name": name, "mode": mode, "countersign": false,
			"online": online, "offline": offline, "parties": []any{}, "waitFor": nil, "remark": ""}
	}
	return map[string]any{"name": name, "description": "", "applicant": "周琳",
		"steps": []map[string]any{
			step("p1", "提交申请", "online", map[string]any{"systemName": "OA", "mobileSupported": true}, blank),
			step("p2", "复印登记", "online", map[string]any{"systemName": "OA", "mobileSupported": false}, blank),
			step("p3", "纸质签字", "offline", map[string]any{"systemName": "", "mobileSupported": nil}, paper),
		},
	}
}

// readyFor 把 simplePayload 的流程做完初级分析并指派 PM,返回项目 ID 与承接视图
func (e *env) readyFor(admin, pmo, pm, pmID, name string) (string, map[string]any) {
	e.t.Helper()
	e.must(admin, "POST", "/api/processes", simplePayload(name))
	pid := e.projectByName(admin, name)
	base := "/api/projects/" + pid
	e.must(pmo, "PUT", base+"/intake/triage", map[string]any{
		"value": "中", "complexity": "低", "priority": "medium", "conclusion": "问题集中在纸质签字一处",
		"completeness": Complete, "done": true,
	})
	e.must(pmo, "PUT", base+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	return pid, e.intake(pm, pid)
}

// 分析简化 v2 的提交路径(2026-11-29):没有任何强制移交的情形(无不互通、全总行)时,PM 可以跳过 CTO
// 直接等 PMO 终审(情形 a);选了分行实施则强制移交、可行性结论必填(情形 c);终审退回后 PM 改选
// 「不需要」重新提交,同样跳过 CTO(情形 e);PM 也可以主动要求评估——起评审但没有逐节点对象,CTO 只给总体意见。
func TestIntakeSkipAndVoluntaryCTO(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	e.useLegacyTemplates(admin) // 存量七阶段口径:跳过 CTO 直接等 PMO 终审(台账模式没有终审)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	// ---- 情形 a:提交即等终审,不起评审;终审记录的轮次是 0,通过后进入阶段 2 ----
	pid, v := e.readyFor(admin, pmo, pm, pmID, "轻改的流程")
	base := "/api/projects/" + pid
	if got := dig(v, "asIs", "interop").([]any); len(got) != 0 {
		t.Fatalf("这条流程不应有不互通节点: %v", got)
	}
	e.fillIntake(pm, pid)
	sk := e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false})
	if sk["skipped"] != true {
		t.Fatalf("无不互通且全总行、选「不需要」时应跳过 CTO: %+v", sk)
	}
	proj := e.project(pm, pid)
	got(t, proj, "intake", "phase", PhaseFinal)
	got(t, proj, "intake", "finalPending", true)
	got(t, proj, "stages", "0", "status", StageInReview) // 方案锁定到终审结束
	if _, reviews := e.list(admin, base+"/reviews"); len(reviews) != 0 {
		t.Fatalf("跳过 CTO 时不应起评审: %+v", reviews)
	}
	if _, events := e.list(admin, base+"/events"); !hasKind(events, "intake_submitted") {
		t.Fatalf("跳过 CTO 的提交应记入动态")
	}
	if !hasText(e.must(pmo, "GET", "/api/notifications", nil)["list"], "intake_final_pending", "承接方案已提交（未申请首席技术官评估）") {
		t.Fatalf("PMO 应收到终审待办")
	}
	got(t, e.intake(cto, pid), "can", "assess", false)
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"summary": "改"}, 409, "只能在 PM 推进时修改")
	// 撤回只对起了评审的路径有效:没有评审,无处可撤
	if _, p := e.list(cto, "/api/reviews/pending"); len(p) != 0 {
		t.Fatalf("跳过 CTO 时 CTO 不应有待评审: %+v", p)
	}
	v = e.finalIntake(pmo, pid, FinalPassed, "方案齐备")
	got(t, v, "finals", "0", "round", float64(0))
	got(t, v, "finals", "0", "reviewId", "")
	got(t, v, "phase", PhaseDone)
	proj = e.project(pm, pid)
	got(t, proj, "currentStage", float64(2))
	got(t, proj, "stages", "0", "status", StageApproved)
	// 报告里的终审对象如实写:这一单没有经过 CTO 评估
	if _, _, md := e.raw(admin, base+"/export"); !strings.Contains(md, "直接提交") || strings.Contains(md, "第 0 轮") {
		t.Fatalf("跳过 CTO 的终审在报告里应写「直接提交」:\n%s", md)
	}

	// ---- 情形 c:任一节点选了分行实施 → 强制移交 CTO,可行性结论必填 ----
	pidB, v := e.readyFor(admin, pmo, pm, pmID, "分行落地的流程")
	baseB := "/api/projects/" + pidB
	e.fillIntake(pm, pidB)
	branchKey := dig(v, "lines", "0", "nodes", "0", "key").(string) // 纸质签字
	e.must(pm, "PUT", baseB+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": branchKey, "line": LineOffline, "impl": ImplBranch},
	}})
	rvB := e.must(pm, "POST", baseB+"/reviews", map[string]any{"summary": "", "wantCto": false})
	ridB := rvB["id"].(string)
	if ridB == "" || rvB["skipped"] == true {
		t.Fatalf("有分行实施节点时必须起评审: %+v", rvB)
	}
	// 缺「纸质签字」的可行性结论不能通过;补齐(衔接结论一个没有——这条流程无不互通)后通过
	e.fail(cto, "POST", "/api/reviews/"+ridB+"/decide", map[string]any{"decision": DecisionApprove}, 400, "可行性结论")
	got(t, e.must(cto, "POST", "/api/reviews/"+ridB+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": "各分行本地配置即可",
		"nodeAnalyses": e.nodeConclusions(cto, pidB),
	}), "status", ReviewApproved)

	// ---- 情形 e:PMO 终审退回 → PM 改回总行、改选「不需要」→ 重提直接等终审 ----
	e.finalIntake(pmo, pidB, FinalReturned, "分行落地方式再确认")
	got(t, e.project(pm, pidB), "intake", "phase", PhaseAdvance)
	e.must(pm, "PUT", baseB+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": branchKey, "line": LineOffline, "impl": ImplHQ},
	}})
	sk2 := e.must(pm, "POST", baseB+"/reviews", map[string]any{"summary": "", "wantCto": false})
	if sk2["skipped"] != true {
		t.Fatalf("重提改选「不需要」时应跳过 CTO: %+v", sk2)
	}
	got(t, e.project(pm, pidB), "intake", "phase", PhaseFinal)
	v = e.finalIntake(pmo, pidB, FinalPassed, "")
	got(t, v, "finals", "0", "round", float64(0)) // 跳过 CTO 的终审在前(新到旧)
	got(t, v, "finals", "1", "round", float64(1)) // 退回的那次终审对应第 1 轮评审
	proj = e.project(pm, pidB)
	got(t, proj, "currentStage", float64(2))

	// ---- PM 主动要求评估:起评审,但没有逐节点对象——CTO 只给总体意见即可通过 ----
	pidC, _ := e.readyFor(admin, pmo, pm, pmID, "主动请 CTO 把关的流程")
	baseC := "/api/projects/" + pidC
	e.fillIntake(pm, pidC)
	rvC := e.must(pm, "POST", baseC+"/reviews", map[string]any{"summary": "请整体把关", "wantCto": true})
	ridC := rvC["id"].(string)
	if ridC == "" || rvC["skipped"] == true {
		t.Fatalf("PM 主动要求时应起评审: %+v", rvC)
	}
	got(t, e.must(cto, "POST", "/api/reviews/"+ridC+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": "整体可行",
	}), "status", ReviewApproved)
	e.finalIntake(pmo, pidC, FinalPassed, "")
}

// 存量项目升级(情形 f):旧版写下的线级原因 / 方案与逐节点标注原样保留(收进只读历史),
// 新的逐节点字段为空——把旧线级原因预填进每个节点的原因框是前端的行为,服务端不做数据搬迁。
func TestIntakeLegacyPlanData(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	pid := e.readyForIntake(admin, pmo, pm, pmID, "升级前就推进的项目")
	e.makeOldFlow(pid) // 升级前的台账项目:没有核实判断这一步,旧数据口径照旧
	base := "/api/projects/" + pid
	sol := base + "/intake/solution"

	e.confirmChart(pm, pid)
	// 旧版接口的形状:整线一条原因与方案;节点标注(三态 + 说明)
	e.must(pm, "PUT", sol, map[string]any{
		"summary": "旧版写的综合方案总述",
		"lines":   []map[string]any{{"key": LineOffline, "reason": "旧版整线的原因", "solution": "旧版整线的方案"}},
	})
	v := e.intake(pm, pid)
	offlineKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	if _, err := e.st.db.Exec(`INSERT INTO intake_node_plans (project_id, line_key, node_key, status, note, updated_by, updated_at)
		VALUES ($1, $2, $3, 'planned', '旧版标注', '', now())`, pid, LineOffline, offlineKey); err != nil {
		t.Fatal(err)
	}
	// 升级后:旧数据照常读出,新字段为空
	v = e.intake(pm, pid)
	got(t, v, "lines", "0", "reason", "旧版整线的原因")
	got(t, v, "lines", "0", "solution", "旧版整线的方案")
	got(t, v, "lines", "0", "nodes", "0", "status", PlanPlanned)
	got(t, v, "lines", "0", "nodes", "0", "note", "旧版标注")
	got(t, v, "lines", "0", "nodes", "0", "reason", "")
	got(t, v, "lines", "0", "nodes", "0", "impl", "")
	got(t, v, "summary", "旧版写的综合方案总述")
	// 旧线级接口仍然可用(存量兼容),新接口也可以继续写
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": offlineKey, "line": LineOffline, "reason": "新版逐节点的原因"}}})
	got(t, e.intake(pm, pid), "lines", "0", "nodes", "0", "reason", "新版逐节点的原因")
}

// 主负责 PM 的更替,以及最后一名 PM 被移除后项目回到待指派。
func TestIntakeLeadAndReassignment(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm1, pm1ID := e.createUser(admin, "陈昊", RolePM)
	_, pm2ID := e.createUser(admin, "林悦", RolePM)
	_, pm3ID := e.createUser(admin, "吴经理", RolePM)
	pid := e.readyForIntake(admin, pmo, pm1, pm1ID, "费用报销流程")
	e.makeOldFlow(pid) // 老流程:PM 更替与方案写入不经过核实判断
	members := func(body map[string]any) map[string]any {
		return e.must(pmo, "PUT", "/api/projects/"+pid+"/members", body)
	}

	// 再指派两名:主负责不变;可以把主负责换成后来者
	got(t, members(map[string]any{"userId": pm2ID, "role": RolePM, "action": "add"}), "leadPmId", pm1ID)
	got(t, members(map[string]any{"userId": pm3ID, "role": RolePM, "action": "add"}), "leadPmId", pm1ID)
	got(t, members(map[string]any{"userId": pm3ID, "role": RolePM, "action": "add", "lead": true}), "leadPmId", pm3ID)
	// 移除主负责:最早到岗的 PM 接任
	got(t, members(map[string]any{"userId": pm3ID, "role": RolePM, "action": "remove"}), "leadPmId", pm1ID)

	// 写了一些方案,然后移除全部 PM:项目回到待指派,由 PMO 重新指派
	e.confirmChart(pm1, pid)
	e.must(pm1, "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{"summary": "先写下一部分"})
	got(t, members(map[string]any{"userId": pm1ID, "role": RolePM, "action": "remove"}), "leadPmId", pm2ID)
	proj := members(map[string]any{"userId": pm2ID, "role": RolePM, "action": "remove"})
	got(t, proj, "hasPm", false)
	got(t, proj, "leadPmId", "")
	got(t, proj, "leadPmName", "")
	got(t, proj, "stages", "0", "status", StagePending) // 阶段回到待开始
	got(t, proj, "pendingOn", PendingPMO)
	got(t, proj, "intake", "phase", PhaseAssign)
	if proj["startedAt"] != nil {
		t.Fatalf("回到待指派后不应保留启动时间: %+v", proj["startedAt"])
	}
	_, events := e.list(admin, "/api/projects/"+pid+"/events")
	sawLast := false
	for _, raw := range events {
		if ev := raw.(map[string]any); ev["kind"] == "member_removed" && dig(ev, "detail", "last") == true {
			sawLast = true
		}
	}
	if !sawLast {
		t.Fatalf("移除最后一名 PM 应在时间线里注明项目回到待指派: %+v", events)
	}
	// 没有 PM 时没人能改方案:已经不是 PM 的人既看不到这个项目,更没有修改权
	e.fail(pm1, "GET", "/api/projects/"+pid+"/intake", nil, 404, "项目不存在")
	e.fail(pm1, "PUT", "/api/projects/"+pid+"/intake/solution", map[string]any{"summary": "x"}, 404, "项目不存在")

	// 重新指派:阶段重新启动;之前写下的方案还在
	proj = members(map[string]any{"userId": pm1ID, "role": RolePM, "action": "add"})
	got(t, proj, "stages", "0", "status", StageInProgress)
	got(t, proj, "leadPmId", pm1ID)
	got(t, proj, "pendingOn", "pm")
	if proj["startedAt"] == nil {
		t.Fatalf("重新指派后应重新记录启动时间")
	}
	got(t, e.intake(pm1, pid), "summary", "先写下一部分")
}

// 后台把第一阶段换成别的阶段(模板里不再以承接阶段开头)时,承接不生效,
// 项目按原来的方式走:管理员指派 PM、必交付物完成后提交、CTO 通过即进入下一阶段。
func TestIntakeDisabledWithoutIntakeStage(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	e.useLegacyTemplates(admin) // 在七阶段模板的基础上去掉承接阶段(存量模板的另一种配置)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "李经理", RolePM)
	h1, h1ID := e.createUser(admin, "王经办", RoleHandler)

	// 模板去掉开头的承接阶段:此后新立项的项目,第一个阶段是「需求确认」
	tpl := e.mustArray(admin, "GET", "/api/admin/stage-templates", nil)
	e.mustArray(admin, "PUT", "/api/admin/stage-templates", map[string]any{"templates": tpl[1:]})

	e.must(admin, "POST", "/api/processes", processPayload("直奔需求确认"))
	pid := e.projectByName(admin, "直奔需求确认")
	base := "/api/projects/" + pid
	proj := e.project(admin, pid)
	if proj["intake"] != nil {
		t.Fatalf("第一个阶段不是承接阶段的项目不应有承接摘要: %+v", proj["intake"])
	}
	// 新流程的通知也按模板说话:没有承接阶段时不提「初级分析」
	if !hasText(e.must(pmo, "GET", "/api/notifications", nil)["list"], "project_created", "等待指派项目经理") {
		t.Fatalf("没有承接阶段的新流程,通知里应只说等待指派项目经理")
	}
	// 仍是管理员指派,没有「等 PMO 初级分析」这一步;能指派 PM 是岗位带来的能力,与项目有没有承接阶段无关
	got(t, proj, "pendingOn", "admin")
	got(t, e.must(pmo, "GET", base, nil), "can", "assign", true)

	// 承接的接口一律拒绝,不会把数据写到别处
	e.fail(admin, "GET", base+"/intake", nil, 404, "承接阶段")
	e.fail(admin, "PUT", base+"/intake/triage", map[string]any{"value": "高"}, 400, "承接阶段")
	e.fail(pmo, "POST", base+"/intake/final", map[string]any{"decision": FinalPassed}, 400, "承接阶段")
	e.must(pmo, "PUT", base+"/members", map[string]any{"userId": pmID, "role": RolePM, "action": "add"})
	e.must(admin, "PUT", base+"/members", map[string]any{"userId": h1ID, "role": RoleHandler, "action": "add"})
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"summary": "x"}, 400, "承接阶段")
	e.fail(pm, "POST", base+"/intake/points", map[string]any{"title": "x"}, 400, "承接阶段")
	e.fail(pm, "POST", base+"/intake/cto-support", map[string]any{"action": "request", "note": "x"}, 400, "承接阶段")

	// 原来的方式:PMO 不必先做初级分析就能指派(上一行已直接指派成功);准入条件是模板里的必交付物
	e.fail(pm, "POST", base+"/reviews", map[string]any{"summary": ""}, 400, "必交付物未完成")
	if n := e.completeRequired(pm, pid, 1); n != 3 {
		t.Fatalf("第一阶段应有 3 个必交付物待完成,得到 %d", n)
	}
	e.fail(pm, "POST", base+"/reviews", map[string]any{"summary": ""}, 400, "改造价值")
	e.must(pm, "PATCH", base, map[string]any{"value": "高", "complexity": "中"})
	ridN, rvN := e.submit(pm, pid, "需求已核对")
	got(t, rvN, "reviewerRole", RoleHandler)
	// 普通关卡不受理技术点的结论
	e.fail(h1, "POST", "/api/reviews/"+ridN+"/decide", map[string]any{
		"decision": DecisionApprove, "points": []map[string]any{{"pointId": "x", "verdict": VerdictFeasible}},
	}, 400, "只有技术可行性评估")
	// 经办会签通过后直接进入下一阶段,没有「等终审」这一步
	got(t, e.must(h1, "POST", "/api/reviews/"+ridN+"/decide", map[string]any{"decision": DecisionApprove}), "status", ReviewApproved)
	proj = e.project(pm, pid)
	got(t, proj, "currentStage", float64(2))
	got(t, proj, "stages", "0", "status", StageApproved)
	got(t, proj, "pendingOn", "pm")
	if proj["intake"] != nil {
		t.Fatalf("不应出现承接摘要: %+v", proj["intake"])
	}
	// 承接相关的表里没有留下任何数据
	for _, tb := range []string{"intake_reviews", "intake_lines", "intake_node_plans", "intake_points", "intake_assessments", "intake_finals"} {
		var n int
		if err := e.st.db.QueryRow(`SELECT count(*) FROM ` + tb).Scan(&n); err != nil || n != 0 {
			t.Fatalf("%s 里不应有数据: %d %v", tb, n, err)
		}
	}
}

// 等终审超过 3 天的提醒;跳过承接阶段、取消项目、搁置与恢复时「等终审」标记的去向。
func TestIntakeFinalAgingSkipAndCancel(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	e.useLegacyTemplates(admin) // 终审积压与跳过承接阶段都是存量七阶段的行为
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	// ---- 终审积压:等超过 3 天,每天提醒一次 PMO,并知会管理员 ----
	pidA := e.readyForIntake(admin, pmo, pm, pmID, "流程甲")
	ridA := e.toFinalPending(pm, cto, pidA)
	if _, err := e.st.db.Exec(`UPDATE gate_reviews SET decided_at = now() - interval '4 days' WHERE id = $1`, ridA); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatalf("定时任务执行失败: %v", err)
	}
	for _, who := range []string{pmo, admin} {
		if !hasKind(e.must(who, "GET", "/api/notifications", nil)["list"], "intake_final_aging") {
			t.Fatalf("%s 应收到终审积压提醒", who)
		}
	}
	pmoN := e.must(pmo, "GET", "/api/notifications", nil)
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	got(t, e.must(pmo, "GET", "/api/notifications", nil), "unread", dig(pmoN, "unread")) // 当天只提醒一次

	// ---- 跳过承接阶段(CTO / 管理员,须填原因):不再等终审,直接进入下一阶段 ----
	e.fail(pmo, "POST", "/api/projects/"+pidA+"/stages/1/skip", map[string]any{"reason": "x"}, 403, "权限")
	e.fail(admin, "POST", "/api/projects/"+pidA+"/stages/1/skip", map[string]any{"reason": ""}, 400, "必须填写原因")
	e.must(cto, "POST", "/api/projects/"+pidA+"/stages/1/skip", map[string]any{"reason": "改造很轻，直接进入需求确认"})
	proj := e.project(pm, pidA)
	got(t, proj, "currentStage", float64(2))
	got(t, proj, "stages", "0", "status", StageSkipped)
	got(t, proj, "pendingOn", "pm")
	got(t, proj, "intake", "phase", PhaseDone)
	got(t, proj, "intake", "finalPending", false)
	e.fail(pmo, "POST", "/api/projects/"+pidA+"/intake/final", map[string]any{"decision": FinalPassed}, 409, "没有等你终审")

	// ---- 搁置与恢复:等终审的状态保留 ----
	pidB := e.readyForIntake(admin, pmo, pm, pmID, "流程乙")
	e.toFinalPending(pm, cto, pidB)
	got(t, e.must(pm, "POST", "/api/projects/"+pidB+"/status", map[string]any{"status": ProjOnHold, "note": "等预算"}), "pendingOn", "")
	// 搁置期间承接的写操作都暂停
	e.fail(pmo, "PUT", "/api/projects/"+pidB+"/intake/triage", map[string]any{"value": "高"}, 400, "不在进行中")
	e.fail(pmo, "POST", "/api/projects/"+pidB+"/intake/final", map[string]any{"decision": FinalPassed}, 400, "不在进行中")
	proj = e.must(cto, "POST", "/api/projects/"+pidB+"/status", map[string]any{"status": ProjActive})
	got(t, proj, "pendingOn", PendingPMO)
	got(t, proj, "intake", "phase", PhaseFinal)

	// ---- 等终审时取消项目:标记一并清掉,终审不再受理 ----
	pidC := e.readyForIntake(admin, pmo, pm, pmID, "流程丙")
	e.toFinalPending(pm, cto, pidC)
	proj = e.must(cto, "POST", "/api/projects/"+pidC+"/status", map[string]any{"status": ProjCancelled, "note": "业务调整"})
	got(t, proj, "pendingOn", "")
	got(t, proj, "intake", "finalPending", false)
	e.fail(pmo, "POST", "/api/projects/"+pidC+"/intake/final", map[string]any{"decision": FinalPassed}, 400, "不在进行中")
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	for _, raw := range e.must(admin, "GET", "/api/notifications", nil)["list"].([]any) {
		if n := raw.(map[string]any); n["kind"] == "intake_final_aging" && n["projectId"] == pidC {
			t.Fatalf("已取消的项目不应再提醒终审: %+v", n)
		}
	}
}

// 需求承接启用前就立项并通过第一阶段的项目,或这个阶段被直接跳过:没有任何承接记录,
// 不能冒充「承接完成」——界面不给出「承接」标签,导出里如实写明。
func TestIntakeLegacyProject(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	e.useLegacyTemplates(admin) // 跳过承接阶段的「无承接记录」口径属于存量七阶段项目
	e.must(admin, "POST", "/api/processes", travelPayload("早就立项的流程"))
	pid := e.projectByName(admin, "早就立项的流程")
	base := "/api/projects/" + pid
	got(t, e.project(admin, pid), "intake", "legacy", false) // 还停在承接阶段:等 PMO 初级分析
	e.must(admin, "POST", base+"/stages/1/skip", map[string]any{"reason": "改造很轻,不走承接"})

	proj := e.project(admin, pid)
	got(t, proj, "currentStage", float64(2))
	got(t, proj, "intake", "phase", PhaseDone)
	got(t, proj, "intake", "legacy", true)
	got(t, proj, "pendingOn", "admin") // 已经离开承接阶段、还没有 PM:是待指派,不算到 PMO 的初级分析头上
	got(t, e.intake(admin, pid), "legacy", true)
	// 诊断数字照旧给(它说的是流程本身),导出里不写「承接完成」
	got(t, proj, "intake", "offline", float64(3))
	if _, _, md := e.raw(admin, base+"/export"); !strings.Contains(md, "这个阶段没有承接记录") || strings.Contains(md, "| 承接完成 |") {
		t.Fatalf("没有承接记录的项目,报告里应如实说明:\n%s", md)
	}
	if _, _, csv := e.raw(admin, "/api/projects/export.csv"); !strings.Contains(csv, "无承接记录") || strings.Contains(csv, "承接完成") {
		t.Fatalf("清单里应写「无承接记录」:\n%s", csv)
	}
}

// 线上化方案按节点写(2026-12-14):每个问题节点都要写一句「这个节点怎么线上化」,PM(或推进线负责人)
// 写,被交由的经办只能写原因;整体方案条目降级为可选的补充说明——按条填写、空条丢弃、上限 30 条、
// 旧版整段 summary 仍然接受,写没写都不再计入缺项。
func TestIntakePlanAndNotes(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	// 用例覆盖的是按节点写方案、补充说明与交由的编辑器语义——在旧七阶段模板上没有「原因先行」这道门
	// (台账模式的原因先行与逐节点方案见 ledger_e2e_test.go 的 TestLedgerReasonAnalysisFirst)
	e.useLegacyTemplates(admin)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	bh, bhID := e.createUser(admin, "赵经办", RoleHandler) // 加进项目、被交由写原因的经办
	out, _ := e.createUser(admin, "孙外人", RoleHandler)   // 有岗位但不在项目里:改不了方案
	owner, ownerID := e.createUser(admin, "钱主任", RoleHandler)
	pid, v := e.readyFor(admin, pmo, pm, pmID, "按条填写的流程")
	base := "/api/projects/" + pid
	sol := base + "/intake/solution"
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string) // 纸质签字:线下节点
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string) // 复印登记:线上但不支持移动端
	hasMissing := func(v map[string]any, want string) bool {
		for _, raw := range dig(v, "missing").([]any) {
			if raw == want {
				return true
			}
		}
		return false
	}
	// noSummaryMissing 补充说明可选:缺项里没有「线上化方案 / 整体」这类整体方案的提示
	noSummaryMissing := func(v map[string]any) {
		for _, raw := range dig(v, "missing").([]any) {
			s := raw.(string)
			if strings.Contains(s, "线上化方案") || strings.Contains(s, "整体") {
				t.Fatalf("补充说明不应再计入缺项: %v", dig(v, "missing"))
			}
		}
	}
	// noPlanMissing 线上化方案按节点写齐:连「怎么线上化」的逐节点提示也没有
	noPlanMissing := func(v map[string]any) {
		noSummaryMissing(v)
		for _, raw := range dig(v, "missing").([]any) {
			if strings.Contains(raw.(string), "怎么线上化") {
				t.Fatalf("线上化方案写齐后缺项里不该再有提示: %v", dig(v, "missing"))
			}
		}
	}

	// 问题节点没写线上化方案:缺项精确到节点;补充说明没写不算缺
	v = e.intake(pm, pid)
	if !hasMissing(v, "「纸质签字」怎么线上化") || !hasMissing(v, "「复印登记」怎么线上化") {
		t.Fatalf("问题节点没写线上化方案应精确提示: %v", dig(v, "missing"))
	}
	noSummaryMissing(v)

	// ---- 补充说明(原整体线上化方案条目):按条填的口径不变,写没写都不影响缺项 ----
	// 三条里有一条空白:空条丢弃,summaryItems 只剩两条,summary 同步成换行拼接
	e.must(pm, "PUT", sol, map[string]any{"summaryItems": []string{"发票影像采集与查验线上化", "  ", "商旅与费控接口自动回写"}})
	v = e.intake(pm, pid)
	if items := dig(v, "summaryItems").([]any); len(items) != 2 {
		t.Fatalf("空条应被丢弃: %v", items)
	}
	got(t, v, "summaryItems", "0", "发票影像采集与查验线上化")
	got(t, v, "summaryItems", "1", "商旅与费控接口自动回写")
	got(t, v, "summary", "发票影像采集与查验线上化\n商旅与费控接口自动回写")
	_, events := e.list(admin, base+"/events")
	sawSections := false
	for _, raw := range events {
		if ev := raw.(map[string]any); ev["kind"] == "intake_solution_updated" && dig(ev, "detail", "sections", "0") == "整体线上化方案 ×2 条" {
			sawSections = true
		}
	}
	if !sawSections {
		t.Fatalf("动态里应记「整体线上化方案 ×2 条」: %+v", events)
	}

	// 只写旧版的整段 summary:条目被清空,读取退回按一条算;缺项里仍然没有整体方案的提示
	e.must(pm, "PUT", sol, map[string]any{"summary": "整段写的方案"})
	v = e.intake(pm, pid)
	got(t, v, "summary", "整段写的方案")
	got(t, v, "summaryItems", "0", "整段写的方案")
	if items := dig(v, "summaryItems").([]any); len(items) != 1 {
		t.Fatalf("旧版整段应按一条算: %v", items)
	}
	noSummaryMissing(v)

	// 上限与权限:一次最多 30 条;不在项目里的 BH 改不动
	many := []string{}
	for i := 0; i < 31; i++ {
		many = append(many, "第"+itoa(i+1)+"条")
	}
	e.fail(pm, "PUT", sol, map[string]any{"summaryItems": many}, 400, "线上化方案一次最多 30 条")
	e.fail(out, "PUT", sol, map[string]any{"summaryItems": []string{"越权的一条"}}, 404, "项目不存在") // 项目外的人看不到这个项目

	// 全空白条目等于没写:summary 清空,缺项里也不再提示(补充说明可选)
	e.must(pm, "PUT", sol, map[string]any{"summaryItems": []string{"", " "}})
	v = e.intake(pm, pid)
	if items := dig(v, "summaryItems").([]any); len(items) != 0 {
		t.Fatalf("全空白条目应清空: %v", items)
	}
	got(t, v, "summary", "")
	noSummaryMissing(v)

	// ---- 线上化方案按节点写:PM 保存,GET 在节点上能看到;写齐后缺项里不再有提示 ----
	v = e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "plan": "拍照上传,OCR 识别后线上签字"},
		{"key": mobKey, "line": LineMobile, "plan": "接入移动端待办,手机上登记"},
	}})
	got(t, v, "lines", "0", "nodes", "0", "plan", "拍照上传,OCR 识别后线上签字")
	got(t, v, "lines", "2", "nodes", "0", "plan", "接入移动端待办,手机上登记")
	_, events = e.list(admin, base+"/events")
	sawSections = false
	for _, raw := range events {
		if ev := raw.(map[string]any); ev["kind"] == "intake_solution_updated" && dig(ev, "detail", "sections", "0") == "线上化方案 ×2" {
			sawSections = true
		}
	}
	if !sawSections {
		t.Fatalf("动态里应记「线上化方案 ×2」: %+v", events)
	}
	v = e.intake(pm, pid)
	noPlanMissing(v)

	// 被交由的经办只能写原因,写不了线上化方案;推进线的负责人可以写
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": ownerID, "role": RoleHandler, "action": "add"})
	e.must(pm, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": offKey, "line": LineOffline, "assigneeId": bhID}}})
	e.fail(bh, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": offKey, "line": LineOffline, "plan": "越权的方案"}}}, 403, "权限")
	e.fail(out, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": offKey, "line": LineOffline, "plan": "越权的方案"}}}, 404, "项目不存在") // 项目外的人看不到这个项目
	v = e.must(bh, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底"}}})
	got(t, v, "lines", "0", "nodes", "0", "reason", "行政部要求纸质留底")
	e.must(pm, "PUT", sol, map[string]any{"lines": []map[string]any{{"key": LineOffline, "ownerId": ownerID}}})
	v = e.must(owner, "PUT", sol, map[string]any{"nodes": []map[string]any{{"key": offKey, "line": LineOffline, "plan": "影像归档,签字线上化"}}})
	got(t, v, "lines", "0", "nodes", "0", "plan", "影像归档,签字线上化")

	// 方案齐备、补充说明为空:缺项里既没有「线上化方案」也没有「整体」
	v = e.intake(pm, pid)
	noPlanMissing(v)
}

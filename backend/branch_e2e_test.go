package main

import (
	"context"
	"strings"
	"testing"
	"time"
)

// 端到端:台账新流程的「PM 核实 → 提交分支判断 → 转首席技术官线(custom)/ 流程优化线(motion)」
// (2026-12-25 PM 接手改造)。覆盖:无标记不能判 custom、有标记不能判 motion、判断前写不了原因、
// custom 不选总行 / 分行且必走 CTO 评估、台账全在分行组、自定义节点不进台账;motion 不校验缺项、
// 不产生 CTO 评审;动议登记 / 追加进度 / 完成自动进待确认 / PMO 退回回到优化中;动议 7 天无进度提醒;
// 改线两个方向与内容保留;启动补齐的幂等与范围;老流程项目行为不变(老流程用例另见 ledger_e2e_test.go)。

// readyNewFlow 提交流程 → PMO 初析 → 指派 PM(新流程:立项即带 branch_decided 切换标记,
// 停在「PM 核实中」,判断之前写不了原因)
func (e *env) readyNewFlow(admin, pmo, pm, pmID, name string) string {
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
	return pid
}

// customNodesIn 判断请求体里的分行自定义节点(测试流程的两个问题节点:纸质签字 / 复印登记)
func customNodesIn(v map[string]any, reasons ...string) []map[string]any {
	keys := []string{
		dig(v, "lines", "0", "nodes", "0", "key").(string), // 纸质签字(线下)
		dig(v, "lines", "2", "nodes", "0", "key").(string), // 复印登记(线上,不支持移动端)
	}
	nodes := []map[string]any{}
	for i, k := range keys {
		r := "分行自己加的环节"
		if i < len(reasons) {
			r = reasons[i]
		}
		nodes = append(nodes, map[string]any{"key": k, "reason": r})
	}
	return nodes
}

// PM 核实与提交判断:判断之前流程图能改、原因写不了;无标记不能判 custom、有标记不能判 motion;
// 判断即确认并锁图;谁能判断;motion 的通知与环节
func TestBranchDecide(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	bh, bhID := e.createUser(admin, "王经办", RoleHandler)

	pid := e.readyNewFlow(admin, pmo, pm, pmID, "核实判断流程")
	base := "/api/projects/" + pid
	e.must(pm, "PUT", base+"/members", map[string]any{"userId": bhID, "role": RoleHandler, "action": "add"})
	procID := dig(e.project(admin, pid), "processId").(string)
	path := "/api/admin/processes/" + procID

	// ---- 判断之前:新流程没有「确认流程图」,原因写不了,但流程图还能改 ----
	v := e.intake(pm, pid)
	got(t, v, "newFlow", true)
	got(t, v, "branch", "decided", false)
	if dig(v, "branch", "value") != nil {
		t.Fatalf("未判断时 branch.value 应为 null: %v", dig(v, "branch", "value"))
	}
	got(t, v, "branch", "canDecide", true)
	if n := len(dig(v, "branch", "customNodes").([]any)); n != 0 {
		t.Fatalf("未判断时不应有自定义节点标记,得到 %d", n)
	}
	proj := e.project(pm, pid)
	got(t, proj, "chartConfirmed", false)
	got(t, proj, "newFlow", true)
	got(t, proj, "can", "confirmChart", false)
	got(t, proj, "intake", "phase", PhaseVerify)
	got(t, e.project(bh, pid), "intake", "phase", PhaseVerify)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "判断之前写不了"},
	}}, 409, "请先核实流程图")
	e.fail(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false}, 409, "请先核实流程图")
	cur := e.must(pm, "GET", path, nil)
	cur["steps"].([]any)[0].(map[string]any)["name"] = "判断前改过的步骤"
	e.must(pm, "PUT", path+"?via=chart", cur)

	// ---- 谁能判断:PM 一方 / PMO / 管理员;BH 与 CTO 不能 ----
	e.fail(bh, "PUT", base+"/branch", map[string]any{"branch": BranchMotion}, 403, "权限")
	e.fail(cto, "PUT", base+"/branch", map[string]any{"branch": BranchMotion}, 403, "权限")

	// ---- 取值校验:无标记不能判 custom;有标记没写原因不能判 custom;有标记不能判 motion ----
	e.fail(pm, "PUT", base+"/branch", map[string]any{"branch": BranchCustom}, 400, "至少要标出 1 个节点")
	e.fail(pm, "PUT", base+"/branch", map[string]any{"branch": BranchCustom, "nodes": []map[string]any{
		{"key": offKey, "reason": ""},
	}}, 400, "为什么会有这个自定义节点")
	e.fail(pm, "PUT", base+"/branch", map[string]any{"branch": "other"}, 400, "custom")
	e.fail(pm, "PUT", base+"/branch", map[string]any{"branch": BranchMotion, "nodes": customNodesIn(v)}, 400, "不能带已标记的节点")
	e.fail(pm, "PUT", base+"/branch", map[string]any{"branch": BranchCustom, "nodes": []map[string]any{
		{"key": "m:abc", "reason": "x"}, {"key": "m:abc", "reason": "重复"},
	}}, 400, "重复")

	// ---- 提交判断(motion):判断即视为流程图已确认并锁定 ----
	e.must(pm, "PUT", base+"/branch", map[string]any{"branch": BranchMotion})
	proj = e.project(pm, pid)
	got(t, proj, "chartConfirmed", true)
	got(t, proj, "intake", "phase", PhaseMotion)
	got(t, e.intake(pm, pid), "branch", "decided", true)
	got(t, e.intake(pm, pid), "branch", "value", string(BranchMotion))
	got(t, e.intake(pm, pid), "branch", "canDecide", false)
	// 时间线:判断 + 补记的流程图确认
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "branch_decided") || !hasKind(events, "chart_confirmed") {
		t.Fatalf("判断应写 branch_decided 与 chart_confirmed 事件")
	}
	// 判断走优化线:PM 收到「去提交流程优化动议」的通知
	if !hasText(e.must(pm, "GET", "/api/notifications", nil)["list"], "branch_decided", "请到流程优化系统提交流程优化动议") {
		t.Fatalf("PM 应收到去提动议的通知")
	}
	// 流程图自此锁定(改名不算改图)
	cur = e.must(admin, "GET", path, nil)
	cur["steps"].([]any)[0].(map[string]any)["name"] = "锁定后想改的步骤名"
	e.fail(pm, "PUT", path+"?via=chart", cur, 409, "流程图已确认并锁定")
	cur = e.must(admin, "GET", path, nil)
	cur["name"] = "核实判断流程（改名）"
	e.must(pm, "PUT", path+"?via=form", cur)

	// ---- 老流程项目的动议入口与判断接口都不给用 ----
	pidOld := e.readyLedger(admin, pmo, pm, pmID, "老流程不给判断")
	e.fail(pm, "GET", "/api/projects/"+pidOld+"/motion", nil, 404, "流程优化线")
	e.fail(pm, "PUT", "/api/projects/"+pidOld+"/branch", map[string]any{"branch": BranchMotion}, 400, "没有分支判断")
}

// custom 分支:实施方式强制分行(总行 / 分行不用选)、缺项与台账两步走照旧、CTO 评估必走
// (两类结论都要,全部问题节点给可行性结论)、通过后台账全在分行组(待开发),分行自定义节点不进台账
func TestBranchCustomPath(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")
	pid := e.readyNewFlow(admin, pmo, pm, pmID, "custom 分支流程")
	base := "/api/projects/" + pid
	v := e.intake(pm, pid)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string)

	// 提交判断 custom:两个节点、各写一句原因
	e.must(pm, "PUT", base+"/branch", map[string]any{"branch": BranchCustom, "nodes": []map[string]any{
		{"key": offKey, "reason": "各分行有自己的归档要求"},
		{"key": mobKey, "reason": "分行加的复印登记环节"},
	}})
	v = e.intake(pm, pid)
	got(t, v, "branch", "decided", true)
	got(t, v, "branch", "value", string(BranchCustom))
	if n := len(dig(v, "branch", "customNodes").([]any)); n != 2 {
		t.Fatalf("应有两个自定义节点标记,得到 %d", n)
	} else {
		reasons := map[string]bool{}
		for _, raw := range dig(v, "branch", "customNodes").([]any) {
			reasons[dig(raw, "reason").(string)] = true
		}
		if !reasons["各分行有自己的归档要求"] || !reasons["分行加的复印登记环节"] {
			t.Fatalf("自定义节点标记应带上各自的原因: %v", dig(v, "branch", "customNodes"))
		}
	}
	got(t, v, "phase", PhaseAdvance) // custom 判断后回到「PM 分析中」

	// 原因分析先行照旧;缺项清单与老台账同一份(原因 / 怎么线上化 / 结束日),没有「实施方式」这一项
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底"},
		{"key": mobKey, "line": LineMobile, "reason": "登记台只有网页"},
	}})
	missing := dig(e.intake(pm, pid), "missing").([]any)
	for _, raw := range missing {
		if s, _ := raw.(string); strings.Contains(s, "实施方式") {
			t.Fatalf("custom 分支缺项不应再有实施方式: %v", missing)
		}
	}
	// 实施方式强制分行:显式送总行也会按分行落库
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "plan": "影像化归档", "impl": ImplHQ, "dueDate": due},
		{"key": mobKey, "line": LineMobile, "plan": "接入移动端待办", "impl": ImplHQ, "dueDate": due},
	}})
	got(t, e.intake(pm, pid), "lines", "0", "nodes", "0", "impl", string(ImplBranch))
	got(t, e.intake(pm, pid), "lines", "2", "nodes", "0", "impl", string(ImplBranch))

	// 提交:没有任何不互通 / 分行选择,custom 仍必走 CTO 评估(它不是关卡,CTO 或签)
	rv := e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false})
	if rv["skipped"] == true || rv["id"] == "" {
		t.Fatalf("custom 分支必走 CTO 评估: %+v", rv)
	}
	got(t, rv, "reviewerRole", RoleCTO)
	got(t, rv, "mode", ModeAny)
	rid := rv["id"].(string)
	got(t, e.project(pm, pid), "intake", "phase", PhaseAssess)
	// 缺可行性结论不能通过:custom 的范围是全部问题节点
	e.fail(cto, "POST", "/api/reviews/"+rid+"/decide", map[string]any{"decision": DecisionApprove}, 400, "可行性结论")
	got(t, e.must(cto, "POST", "/api/reviews/"+rid+"/decide", map[string]any{
		"decision": DecisionApprove, "comment": "可行", "nodeAnalyses": e.nodeConclusions(cto, pid),
	}), "status", ReviewApproved)

	// 推进中:台账全在分行组——全部待开发,负责人没接管的是 CTO 岗位;总行组为空
	got(t, e.project(pm, pid), "intake", "phase", PhaseRunning)
	lv := e.ledgerOf(pm, pid)
	got(t, dig(lv, "summary"), "branchLeft", float64(2))
	got(t, dig(lv, "summary"), "hqLeft", float64(0))
	got(t, dig(lv, "summary"), "total", float64(2))
	off := ledgerNodeByName(t, lv, "纸质签字")
	got(t, off, "impl", string(ImplBranch))
	got(t, off, "state", NodeStatePendingDev)
	got(t, off, "ownerIsCto", true)
	// 分行节点待开发只能 CTO 推进;PM 一方不能
	e.fail(pm, "POST", base+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateDeveloping, "note": "x"}, 403, "权限")
	e.must(cto, "POST", base+"/ledger/state", map[string]any{"line": LineOffline, "key": offKey, "to": NodeStateDeveloping, "note": "排期开工"})

	// 分行自定义节点只做标记,不进台账:台账里只有两个问题节点
	if n := len(dig(lv, "nodes").([]any)); n != 2 {
		t.Fatalf("台账应只有 2 个问题节点,得到 %d", n)
	}
	// 动议入口对非优化线是 404
	e.fail(pm, "GET", base+"/motion", nil, 404, "流程优化线")
	// 导出:JSON 带出 branch;报告有「分行自定义节点」小节
	_, _, md := e.raw(admin, base+"/export")
	if !strings.Contains(md, "### 分行自定义节点") || !strings.Contains(md, "各分行有自己的归档要求") {
		t.Fatalf("报告应有分行自定义节点小节:\n%s", md)
	}
}

// motion 分支:不校验缺项、不产生 CTO 评审;动议登记 / 追加进度 / 完成自动进待确认 /
// PMO 退回回到优化中(记系统进度说明);done 之后不能报,退回后恢复
func TestBranchMotionFlow(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	pid := e.readyNewFlow(admin, pmo, pm, pmID, "motion 优化线流程")
	base := "/api/projects/" + pid
	e.must(pm, "PUT", base+"/branch", map[string]any{"branch": BranchMotion})
	got(t, e.project(pm, pid), "intake", "phase", PhaseMotion)

	// 三类节点只读展示:不校验缺项、原因 / 方案 / 结束日不收、不提交分析、不申请 CTO 协助
	v := e.intake(pm, pid)
	if got := dig(v, "missing").([]any); len(got) != 0 {
		t.Fatalf("motion 分支不应有缺项: %v", got)
	}
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	e.fail(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "优化线不写"},
	}}, 400, "流程优化线不填原因")
	e.fail(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false}, 400, "流程优化线不需要提交分析")
	e.fail(pm, "POST", base+"/intake/cto-support", map[string]any{"action": "request", "note": "x"}, 400, "不经过首席技术官")

	// ---- 动议:登记、只读口径、追加进度 ----
	m := e.must(pm, "GET", base+"/motion", nil)
	got(t, m, "motion", nil)
	got(t, m, "can", "edit", true)
	got(t, m, "can", "report", false)
	e.fail(pm, "PUT", base+"/motion", map[string]any{"name": "", "submitter": "x", "submittedAt": "2026-12-25"}, 400, "动议名称")
	e.fail(pm, "PUT", base+"/motion", map[string]any{"name": "复印登记线上化", "submitter": "王经办", "submittedAt": "2026-13-99"}, 400, "格式")
	e.fail(pmo, "PUT", base+"/motion", map[string]any{"name": "x", "submitter": "y", "submittedAt": "2026-12-25"}, 403, "权限") // PMO 只读
	e.must(pm, "PUT", base+"/motion", map[string]any{"name": "复印登记线上化动议", "submitter": "外部系统·王经办", "submittedAt": "2026-12-25"})
	m = e.must(pm, "GET", base+"/motion", nil)
	got(t, m, "motion", "name", "复印登记线上化动议")
	got(t, m, "motion", "status", MotionSubmitted)
	got(t, m, "motion", "statusLabel", "已提交")
	got(t, m, "can", "report", true)
	got(t, m, "motion", "stale", false)
	e.fail(pm, "POST", base+"/motion/progress", map[string]any{"status": "nope", "note": ""}, 400, "状态")

	// 追加进度:优化中 → 已完成(自动进待 PMO 确认)
	e.must(pm, "POST", base+"/motion/progress", map[string]any{"status": MotionInProgress, "note": "分行方案已排期"})
	m = e.must(pm, "GET", base+"/motion", nil)
	got(t, m, "motion", "status", MotionInProgress)
	got(t, m, "motion", "updates", "0", "status", MotionInProgress)
	got(t, m, "motion", "updates", "0", "note", "分行方案已排期")
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "motion_progress") || !hasKind(events, "motion_registered") {
		t.Fatalf("动议登记与进度应记入时间线")
	}
	e.must(pm, "POST", base+"/motion/progress", map[string]any{"status": MotionDone})
	proj := e.project(pm, pid)
	got(t, proj, "completionStatus", CompletionPending)
	got(t, proj, "pendingOn", PendingPMO)
	got(t, proj, "intake", "phase", PhaseConfirm)
	if !hasKind(e.must(pmo, "GET", "/api/notifications", nil)["list"], "ledger_confirm_pending") {
		t.Fatalf("PMO 应收到最终确认待办")
	}
	if !hasText(e.must(pmo, "GET", "/api/notifications", nil)["list"], "ledger_confirm_pending", "流程优化动议已完成") {
		t.Fatalf("PMO 的待办文案应点明是动议完成")
	}
	// done 之后到 PMO 退回之前不能再报(确认期间动议整体锁定)
	e.fail(pm, "POST", base+"/motion/progress", map[string]any{"status": MotionInProgress, "note": "想再报"}, 400, "待项目管理办公室确认")
	got(t, e.must(pm, "GET", base+"/motion", nil), "can", "report", false)

	// ---- PMO 退回:动议回到「优化中」,记一条系统进度说明;项目回到流程优化中 ----
	e.fail(pmo, "POST", base+"/completion", map[string]any{"decision": "reject", "note": "分行还没确认",
		"nodes": []map[string]any{{"line": LineOffline, "key": offKey}}}, 400, "不能点名节点")
	e.must(pmo, "POST", base+"/completion", map[string]any{"decision": "reject", "note": "分行还没确认"})
	proj = e.project(pm, pid)
	got(t, proj, "completionStatus", "")
	got(t, proj, "pendingOn", "pm")
	got(t, proj, "intake", "phase", PhaseMotion)
	m = e.must(pm, "GET", base+"/motion", nil)
	got(t, m, "motion", "status", MotionInProgress)
	got(t, m, "motion", "updates", "0", "status", MotionInProgress)
	got(t, m, "motion", "updates", "0", "note", "项目管理办公室退回最终确认：分行还没确认")
	got(t, m, "can", "report", true)
	// 退回后可以继续报:再次完成又自动进待确认
	e.must(pm, "POST", base+"/motion/progress", map[string]any{"status": MotionDone, "note": "分行已确认上线"})
	got(t, e.project(pm, pid), "completionStatus", CompletionPending)
	// PMO 通过:项目完成
	e.must(pmo, "POST", base+"/completion", map[string]any{"decision": "approve", "note": "动议办结"})
	got(t, e.project(pm, pid), "status", ProjDone)
	got(t, e.ledgerOf(pm, pid), "phase", "done")
}

// 改线两个方向:内容保留;PMO 岗位与管理员也能改线;评估提交之后不能改
func TestBranchChangeLine(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")
	pid := e.readyNewFlow(admin, pmo, pm, pmID, "改线流程")
	base := "/api/projects/" + pid
	v := e.intake(pm, pid)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string)

	// 先判 custom、再写原因、原因齐了写实施方案
	e.must(pm, "PUT", base+"/branch", map[string]any{"branch": BranchCustom, "nodes": customNodesIn(v)})
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底"},
		{"key": mobKey, "line": LineMobile, "reason": "登记台只有网页"},
	}})
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "plan": "影像化归档", "dueDate": due},
		{"key": mobKey, "line": LineMobile, "plan": "接入移动端待办", "dueDate": due},
	}})

	// PMO 岗位改线到 motion:标记清掉、缺项不再校验、原因 / 方案保留在库里不删、不显示为待办
	e.must(pmo, "PUT", base+"/branch", map[string]any{"branch": BranchMotion})
	v = e.intake(pm, pid)
	got(t, v, "branch", "value", string(BranchMotion))
	got(t, v, "phase", PhaseMotion)
	if n := len(dig(v, "branch", "customNodes").([]any)); n != 0 {
		t.Fatalf("改走优化线后自定义节点标记应清掉,得到 %d", n)
	}
	if got := dig(v, "missing").([]any); len(got) != 0 {
		t.Fatalf("优化线不校验缺项: %v", got)
	}
	got(t, v, "lines", "0", "nodes", "0", "reason", "行政部要求纸质留底")
	got(t, v, "lines", "0", "nodes", "0", "plan", "影像化归档")
	got(t, v, "lines", "0", "nodes", "0", "dueDate", due)

	// PM 改线回 custom:必须补标节点;改线记 changed 事件;原因 / 方案还在,不用重写
	e.must(pm, "PUT", base+"/branch", map[string]any{"branch": BranchCustom, "nodes": customNodesIn(v)})
	v = e.intake(pm, pid)
	got(t, v, "branch", "value", string(BranchCustom))
	got(t, v, "phase", PhaseAdvance)
	got(t, v, "analysisStep", "plan") // 原因已齐,直接在实施方案这一步
	got(t, v, "reasonsLeft", float64(0))
	got(t, v, "lines", "0", "nodes", "0", "plan", "影像化归档")
	if _, events := e.list(pm, base+"/events"); !hasKind(events, "branch_decided") {
		t.Fatalf("改线应有 branch_decided 事件")
	}
	var changed int
	for _, raw := range func() []any { _, ev := e.list(pm, base+"/events"); return ev }() {
		if ev := raw.(map[string]any); ev["kind"] == "branch_decided" {
			if ch, _ := dig(ev, "detail", "changed").(bool); ch {
				changed++
			}
		}
	}
	if changed < 2 {
		t.Fatalf("两次改线都应带 changed 标记,得到 %d", changed)
	}

	// 提交评估之后不能再改线(custom 必走 CTO 评估)
	rv := e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false})
	got(t, rv, "reviewerRole", RoleCTO)
	_ = cto
	got(t, e.project(pm, pid), "stages", "0", "status", StageInReview)
	e.fail(pm, "PUT", base+"/branch", map[string]any{"branch": BranchMotion}, 409, "分析已提交评估")
	e.fail(pmo, "PUT", base+"/branch", map[string]any{"branch": BranchMotion}, 409, "分析已提交评估")
}

// 动议 7 天没有新进度提醒 PM(判断了没登记动议也一样),之后每天一次;动议完成后停止
func TestMotionStaleReminder(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	pid := e.readyNewFlow(admin, pmo, pm, pmID, "动议提醒流程")
	base := "/api/projects/" + pid
	e.must(pm, "PUT", base+"/branch", map[string]any{"branch": BranchMotion})
	count := func() int {
		e.t.Helper()
		var n int
		if err := e.st.db.QueryRow(`SELECT count(*) FROM notifications WHERE user_id = $1 AND kind = 'motion_stale'`, pmID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	// 判断当天:不提醒
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count() != 0 {
		t.Fatalf("7 天内不应提醒,得到 %d", count())
	}
	// 判断后 8 天还没登记动议:提醒 PM
	if _, err := e.st.db.Exec(`UPDATE events SET created_at = now() - interval '8 days'
		WHERE project_id = $1 AND kind = 'branch_decided' AND detail->>'branch' = 'motion'`, pid); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count() != 1 {
		t.Fatalf("判断 8 天没登记动议应提醒 1 条,得到 %d", count())
	}
	if !hasText(e.must(pm, "GET", "/api/notifications", nil)["list"], "motion_stale", "还没有登记流程优化动议") {
		t.Fatalf("提醒文案不符")
	}
	// 登记动议(动静是新的):不重复提醒
	e.must(pm, "PUT", base+"/motion", map[string]any{"name": "登记动议", "submitter": "王经办", "submittedAt": time.Now().Format("2006-01-02")})
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count() != 1 {
		t.Fatalf("登记后当天不应再提醒,得到 %d", count())
	}
	// 动议 8 天没有新进度:再提醒
	if _, err := e.st.db.Exec(`UPDATE project_motions SET updated_at = now() - interval '8 days' WHERE project_id = $1`, pid); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count() != 2 {
		t.Fatalf("动议 8 天无新进度应再提醒,得到 %d", count())
	}
	// 上报一次进度:重新计时,当天不重复
	e.must(pm, "POST", base+"/motion/progress", map[string]any{"status": MotionInProgress, "note": "有进展"})
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count() != 2 {
		t.Fatalf("有新进度后不应提醒,得到 %d", count())
	}
	// 上报已完成:停止提醒(动议完成 → 自动进待确认)
	e.must(pm, "POST", base+"/motion/progress", map[string]any{"status": MotionDone})
	if _, err := e.st.db.Exec(`UPDATE project_motions SET updated_at = now() - interval '9 days' WHERE project_id = $1`, pid); err != nil {
		t.Fatal(err)
	}
	if err := runScheduledJobs(context.Background(), e.st); err != nil {
		t.Fatal(err)
	}
	if count() != 2 {
		t.Fatalf("动议完成后不应再提醒,得到 %d", count())
	}
}

// 启动补齐:只切还停在核实与分析段(第一阶段 pending / in_progress、进行中、无完成申请)的台账项目;
// 已完成 / 已搁置 / 评审中 / 非台账项目不动;重复执行幂等;切换后判断之前流程图还能改(存量补记的
// chart_confirmed 不作为锁)
func TestBranchBackfill(t *testing.T) {
	e := newTestEnv(t)
	ctx := context.Background()
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	cto, _ := e.createUser(admin, "张技术", RoleCTO)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)
	_ = cto // 丁(评审中)起评估要有 CTO 岗位

	// 甲:待指派(还没初析指派);乙:PM 分析中且写过原因;丙:已搁置;丁:评审中(老流程)
	e.must(admin, "POST", "/api/processes", simplePayload("补齐甲·待指派"))
	pidA := e.projectByName(admin, "补齐甲·待指派")
	pidB := e.readyLedger(admin, pmo, pm, pmID, "补齐乙·分析中")
	baseB := "/api/projects/" + pidB
	v := e.intake(pm, pidB)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	e.must(pm, "POST", baseB+"/chart/confirm", nil) // 老流程:确认流程图后写过原因
	e.must(pm, "PUT", baseB+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底"},
	}})
	pidC := e.readyLedger(admin, pmo, pm, pmID, "补齐丙·已搁置")
	e.must(admin, "POST", "/api/projects/"+pidC+"/status", map[string]any{"status": ProjOnHold, "note": "等预算"})
	pidD := e.readyLedger(admin, pmo, pm, pmID, "补齐丁·评审中")
	e.fillLedger(pm, pidD, time.Now().AddDate(0, 0, 30).Format("2006-01-02"), "")
	e.must(pm, "POST", "/api/projects/"+pidD+"/reviews", map[string]any{"summary": "", "wantCto": true})
	got(t, e.project(pm, pidD), "stages", "0", "status", StageInReview)
	// 七阶段项目完全不动的对照
	e.useLegacyTemplates(admin)
	e.must(admin, "POST", "/api/processes", processPayload("补齐戊·七阶段"))
	pidE := e.projectByName(admin, "补齐戊·七阶段")

	// 模拟升级前:清掉全部切换标记,再跑补齐
	if _, err := e.st.db.Exec(`DELETE FROM events WHERE kind = 'branch_decided'`); err != nil {
		t.Fatal(err)
	}
	if err := e.st.backfillBranchFlow(ctx); err != nil {
		t.Fatal(err)
	}
	marked := func(pid string) int {
		var n int
		if err := e.st.db.QueryRow(`SELECT count(*) FROM events WHERE project_id = $1 AND kind = 'branch_decided'`, pid).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if marked(pidA) != 1 || marked(pidB) != 1 {
		t.Fatalf("待指派 / 分析中的台账项目应被切到新流程: 甲=%d 乙=%d", marked(pidA), marked(pidB))
	}
	if marked(pidC) != 0 || marked(pidD) != 0 || marked(pidE) != 0 {
		t.Fatalf("已搁置 / 评审中 / 七阶段项目不应被切: 丙=%d 丁=%d 戊=%d", marked(pidC), marked(pidD), marked(pidE))
	}
	// 幂等:再跑一遍不重复
	if err := e.st.backfillBranchFlow(ctx); err != nil {
		t.Fatal(err)
	}
	if marked(pidA) != 1 || marked(pidB) != 1 {
		t.Fatalf("补齐应幂等: 甲=%d 乙=%d", marked(pidA), marked(pidB))
	}

	// 乙:切换后是新流程待核实——已写的原因原样保留,补记的 chart_confirmed 不再作为锁,
	// 判断之前流程图还能改;判断时重新存 As-Is 基线
	got(t, e.intake(pm, pidB), "newFlow", true)
	got(t, e.intake(pm, pidB), "branch", "decided", false)
	got(t, e.project(pm, pidB), "chartConfirmed", false)
	got(t, e.intake(pm, pidB), "lines", "0", "nodes", "0", "reason", "行政部要求纸质留底")
	procB := dig(e.project(admin, pidB), "processId").(string)
	cur := e.must(pm, "GET", "/api/admin/processes/"+procB, nil)
	cur["steps"].([]any)[0].(map[string]any)["name"] = "切换后改的步骤"
	e.must(pm, "PUT", "/api/admin/processes/"+procB+"?via=chart", cur)
	e.must(pm, "PUT", baseB+"/branch", map[string]any{"branch": BranchCustom, "nodes": customNodesIn(v, "分行自己加的环节")})
	got(t, e.project(pm, pidB), "chartConfirmed", true)
	// 判断时流程定义已改过(与立项基线不一致)→ 另存一版新的 As-Is 基线(立项 1 版 + 判断 1 版)
	if _, versions := e.list(admin, baseB+"/versions"); len(versions) != 2 {
		t.Fatalf("判断时应另存 As-Is 基线,得到 %d 版", len(versions))
	}
	cur = e.must(pm, "GET", "/api/admin/processes/"+procB, nil)
	cur["steps"].([]any)[0].(map[string]any)["name"] = "锁定后再改"
	e.fail(pm, "PUT", "/api/admin/processes/"+procB+"?via=chart", cur, 409, "流程图已确认并锁定")

	// 甲(还没指派 PM):新流程待核实,但 PMO / 管理员也不能在指派前替 PM 判断
	got(t, e.intake(admin, pidA), "newFlow", true)
	got(t, e.intake(admin, pidA), "branch", "canDecide", false)
	got(t, e.project(admin, pidA), "intake", "phase", PhaseTriage)
	e.fail(admin, "PUT", "/api/projects/"+pidA+"/branch", map[string]any{"branch": BranchMotion}, 400, "请先指派项目经理")
}

// 老流程项目行为不变:确认流程图那步照旧、可选 CTO、逐节点选总行 / 分行、台账分两组、
// 没有核实与动议环节、判断接口不可用
func TestBranchOldFlowUnchanged(t *testing.T) {
	e := newTestEnv(t)
	admin := e.must("", "POST", "/api/auth/register", map[string]any{"username": "rootadmin", "password": "pass1234"})["token"].(string)
	pmo, _ := e.createUser(admin, "周琳", RoleViewer)
	pm, pmID := e.createUser(admin, "陈昊", RolePM)

	due := time.Now().AddDate(0, 0, 30).Format("2006-01-02")
	pid := e.readyLedger(admin, pmo, pm, pmID, "老流程照旧流程")
	base := "/api/projects/" + pid
	v := e.intake(pm, pid)
	got(t, v, "newFlow", false)
	got(t, v, "branch", "decided", false)
	got(t, v, "branch", "canDecide", false)
	got(t, e.project(pm, pid), "can", "confirmChart", true) // 确认流程图那步还在
	e.fail(pm, "PUT", base+"/branch", map[string]any{"branch": BranchMotion}, 400, "没有分支判断")
	got(t, e.project(pm, pid), "intake", "phase", PhaseAdvance) // 不出现「PM 核实中」

	// 一个总行、一个分行:起评估(有不互通才强制;这里没有 → 想跳就跳)
	e.must(pm, "POST", base+"/chart/confirm", nil)
	offKey := dig(v, "lines", "0", "nodes", "0", "key").(string)
	mobKey := dig(v, "lines", "2", "nodes", "0", "key").(string)
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "reason": "行政部要求纸质留底"},
		{"key": mobKey, "line": LineMobile, "reason": "登记台只有网页"},
	}})
	e.must(pm, "PUT", base+"/intake/solution", map[string]any{"nodes": []map[string]any{
		{"key": offKey, "line": LineOffline, "plan": "影像化归档", "impl": ImplHQ, "dueDate": due},
		{"key": mobKey, "line": LineMobile, "plan": "接入移动端待办", "impl": ImplHQ, "dueDate": due},
	}})
	sk := e.must(pm, "POST", base+"/reviews", map[string]any{"summary": "", "wantCto": false})
	if sk["skipped"] != true {
		t.Fatalf("老流程没有不互通时可以跳过 CTO: %+v", sk)
	}
	// 老流程的台账分两组:总行待启动;把一个节点的实施方式改成按分行实施(直接改库:提交后方案锁定)后进分行组
	if _, err := e.st.db.Exec(`UPDATE intake_node_plans SET impl = 'branch' WHERE project_id = $1 AND node_key = $2`, pid, mobKey); err != nil {
		t.Fatal(err)
	}
	lv := e.ledgerOf(pm, pid)
	off := ledgerNodeByName(t, lv, "纸质签字")
	got(t, off, "impl", string(ImplHQ))
	got(t, off, "state", NodeStatePendingStart) // 总行组
	mob := ledgerNodeByName(t, lv, "复印登记")
	got(t, mob, "impl", string(ImplBranch)) // 分行组
	got(t, dig(lv, "summary"), "hqLeft", float64(1))
	got(t, dig(lv, "summary"), "branchLeft", float64(1))
	// 导出的 CSV 带新两列,老流程项目这两列为空
	_, _, csv := e.raw(admin, "/api/projects/export.csv")
	if !strings.Contains(csv, "分行自定义节点数") || !strings.Contains(csv, "动议状态") {
		t.Fatalf("CSV 应带分行自定义节点数与动议状态两列: %s", csv)
	}
	line := strings.Split(csv, "\n")[1]
	if !strings.HasSuffix(strings.TrimRight(line, "\r"), ",,") {
		t.Fatalf("老流程项目的新两列应为空: %s", line)
	}
}

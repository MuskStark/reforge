package main

import (
	"testing"
	"time"
)

// 节点台账的规则单元测试(不连库):状态串的合法与非法迁移、谁能改状态、哪些状态计时、
// 结束日分级的边界(还剩 7 / 6 / 0 天、逾期 1 / 3 / 4 / 7 / 8 天)、往后改结束日的权限边界、
// 台账摘要的口径(完成数、逾期数、最长逾期、等 PM 确认)。

var ledgerNow = time.Date(2026, 12, 16, 9, 0, 0, 0, time.Local)

var defTh = defaultLedgerThresholds()

func TestLedgerModeDetection(t *testing.T) {
	// 新默认:恰好一个阶段、标识 intake、没有关卡 → 台账模式
	if !ledgerMode(defaultStageTemplates()) {
		t.Fatalf("新默认模板应为台账模式")
	}
	// 管理员配出的旧式多阶段模板照旧允许,不是台账模式
	if ledgerMode(legacyDefaultStageTemplates()) {
		t.Fatalf("七阶段模板不是台账模式")
	}
	// 项目侧:没有快照的老项目按旧七阶段兜底,不受新默认影响
	if (&Project{}).ledger() {
		t.Fatalf("没有模板快照的存量项目应按旧模板走,不是台账模式")
	}
	// 一个阶段但带关卡(管理员配的)不是台账模式
	withGate := []StageTemplate{{Seq: 1, Key: keyIntake, Name: "分析定责", Gate: "G1", ReviewerRole: RoleCTO, Mode: ModeAny}}
	if ledgerMode(withGate) {
		t.Fatalf("带关卡的单阶段模板不是台账模式")
	}
	// 项目模板快照是单阶段 intake 无关卡 → 台账模式
	pr := &Project{tpl: defaultStageTemplates()}
	if !pr.ledger() {
		t.Fatalf("快照为单阶段的项目应为台账模式")
	}
	// 台账模式的评审规则:那个阶段没有评审人,表决按「CTO 或签」走
	mode, role := pr.reviewRulesAt(1)
	if mode != ModeAny || role != RoleCTO {
		t.Fatalf("台账模式的评审规则应为 CTO 或签: %s %s", mode, role)
	}
}

func TestLedgerDefaultTemplateReplaced(t *testing.T) {
	// 内置默认已换成单阶段「分析定责」:标识 intake、没有关卡、没有评审人
	tpl := defaultStageTemplates()
	if len(tpl) != 1 || tpl[0].Key != keyIntake || tpl[0].Name != "分析定责" || tpl[0].Gate != "" || tpl[0].ReviewerRole != "" {
		t.Fatalf("新内置默认应为单阶段「分析定责」: %+v", tpl)
	}
	// 旧七阶段默认还在,存量迁移用它(已完成流程迁到第 7 阶段)
	legacy := legacyDefaultStageTemplates()
	if len(legacy) != 7 || legacy[0].Gate == "" || legacy[6].Key != "operate" {
		t.Fatalf("旧七阶段内置模板应保留: %d 阶段", len(legacy))
	}
	// 后台仍允许配出旧式多阶段模板(存量逻辑要能跑)
	multi, err := normalizeStageTemplates(legacy)
	if err != nil || len(multi) != 7 {
		t.Fatalf("normalizeStageTemplates 应允许多阶段模板: %v", err)
	}
	single, err := normalizeStageTemplates(defaultStageTemplates())
	if err != nil || len(single) != 1 || single[0].Gate != "" {
		t.Fatalf("normalizeStageTemplates 应允许无关卡的单阶段: %v", err)
	}
}

// ---- 状态串:每条合法迁移与非法迁移 ----

func TestLedgerTransitions(t *testing.T) {
	legal := map[string][]string{
		NodeStatePendingStart: {NodeStateRunning},
		NodeStateRunning:      {NodeStateResolved},
		NodeStateResolved:     {NodeStateClosed, NodeStateRunning}, // PM 不认可退回推进中
		NodeStatePendingDev:   {NodeStateDeveloping},
		NodeStateDeveloping:   {NodeStateHandedTest},
		NodeStateHandedTest:   {NodeStateTesting},
		NodeStateTesting:      {NodeStateReadyOnline, NodeStateDeveloping, NodeStatePaused},
		NodeStateReadyOnline:  {NodeStateOnline, NodeStatePaused},
		NodeStatePaused:       {NodeStateTesting},
		NodeStateOnline:       {NodeStateTesting}, // 已上线可退回测试中
		NodeStateClosed:       {},                 // 已关闭没有出口(PMO 终确认点名退回另走)
	}
	for from, tos := range legal {
		got := nodeStateAllowedTo(from)
		if len(got) != len(tos) {
			t.Fatalf("%s 的可选状态: got %v want %v", from, got, tos)
		}
		for _, to := range tos {
			if !validNodeTransition(from, to) {
				t.Fatalf("%s → %s 应为合法迁移", from, to)
			}
		}
	}
	// 非法迁移逐条点名
	illegal := [][2]string{
		{NodeStatePendingStart, NodeStateClosed}, {NodeStatePendingStart, NodeStateResolved},
		{NodeStateRunning, NodeStateClosed}, {NodeStateRunning, NodeStateTesting},
		{NodeStateResolved, NodeStateOnline},
		{NodeStatePendingDev, NodeStateTesting}, {NodeStateDeveloping, NodeStateReadyOnline},
		{NodeStateHandedTest, NodeStateDeveloping}, {NodeStateHandedTest, NodeStateOnline},
		{NodeStateTesting, NodeStateClosed}, {NodeStateTesting, NodeStateOnline},
		{NodeStateReadyOnline, NodeStateDeveloping}, {NodeStatePaused, NodeStateOnline},
		{NodeStateOnline, NodeStateClosed}, {NodeStateClosed, NodeStateRunning},
		{"", NodeStateRunning}, {NodeStateRunning, ""},
	}
	for _, x := range illegal {
		if validNodeTransition(x[0], x[1]) {
			t.Fatalf("%s → %s 应为非法迁移", x[0], x[1])
		}
	}
}

// ---- 谁能改状态 ----

func TestLedgerStatePermission(t *testing.T) {
	pm := caps{PM: true}
	mgr := caps{Manager: true} // 被整体交付的 BH 与 PM 同权
	cto := caps{CTO: true}
	admin := caps{Admin: true}
	bh := caps{Handler: true}
	// 分行节点:待开发 / 开发中由 CTO 或管理员改;移交测试后由 PM 一方改
	for _, from := range []string{NodeStatePendingDev, NodeStateDeveloping} {
		if !canChangeNodeState(ImplBranch, from, cto, false) || !canChangeNodeState(ImplBranch, from, admin, false) {
			t.Fatalf("分行 %s 应可由 CTO / 管理员改", from)
		}
		if canChangeNodeState(ImplBranch, from, pm, false) || canChangeNodeState(ImplBranch, from, bh, false) {
			t.Fatalf("分行 %s 不应可由 PM 一方或经办改", from)
		}
		// 交给 BH 接管的分行节点:待开发 / 开发中照样只有 CTO 能改
		if canChangeNodeState(ImplBranch, from, bh, true) || canChangeNodeState(ImplBranch, from, pm, true) {
			t.Fatalf("分行 %s 即使交给 BH 接管也不应由接管人或 PM 改", from)
		}
	}
	for _, from := range []string{NodeStateHandedTest, NodeStateTesting, NodeStateReadyOnline, NodeStateOnline, NodeStatePaused} {
		if !canChangeNodeState(ImplBranch, from, pm, false) || !canChangeNodeState(ImplBranch, from, mgr, false) || !canChangeNodeState(ImplBranch, from, admin, false) {
			t.Fatalf("分行 %s 应可由 PM 一方或管理员改", from)
		}
		if canChangeNodeState(ImplBranch, from, cto, false) {
			t.Fatalf("分行 %s 移交之后不应再由 CTO 改", from)
		}
		// 交给 BH 接管的分行节点:移交之后由接管人改
		if !canChangeNodeState(ImplBranch, from, bh, true) {
			t.Fatalf("分行 %s 交给 BH 接管后移交应由接管人改", from)
		}
	}
	// 总行节点:负责人、PM 一方(含被交付的 BH)、管理员;CTO 不能改
	for _, from := range []string{NodeStatePendingStart, NodeStateRunning, NodeStateResolved} {
		if !canChangeNodeState(ImplHQ, from, pm, false) || !canChangeNodeState(ImplHQ, from, mgr, false) ||
			!canChangeNodeState(ImplHQ, from, admin, false) {
			t.Fatalf("总行 %s 应可由 PM 一方 / 管理员改", from)
		}
		if canChangeNodeState(ImplHQ, from, cto, false) {
			t.Fatalf("总行 %s 不应由 CTO 改", from)
		}
		if canChangeNodeState(ImplHQ, from, bh, false) {
			t.Fatalf("总行 %s 非负责人不应可改", from)
		}
		if !canChangeNodeState(ImplHQ, from, bh, true) {
			t.Fatalf("总行 %s 负责人应可改", from)
		}
	}
}

// ---- 哪些状态计时 ----

func TestLedgerTimedStates(t *testing.T) {
	timed := []string{NodeStateRunning, NodeStateResolved, NodeStateDeveloping, NodeStateHandedTest, NodeStateTesting, NodeStateReadyOnline}
	idle := []string{NodeStatePendingStart, NodeStatePendingDev, NodeStateClosed, NodeStateOnline, NodeStatePaused, ""}
	for _, s := range timed {
		if !nodeTimed(s) {
			t.Fatalf("%s 应计时", s)
		}
	}
	for _, s := range idle {
		if nodeTimed(s) {
			t.Fatalf("%s 不应计时", s)
		}
	}
	// 分级:在办按结束日;待启动 / 待开发 = 未开始;已关闭 / 已上线 / 暂不上线 = 不计时
	for _, s := range idle {
		g, _, _ := ledgerGrade(ledgerNow, "2026-12-10", s, defTh)
		want := NodeGradeOffClock
		if s == NodeStatePendingStart || s == NodeStatePendingDev {
			want = NodeGradeNotStarted
		}
		if g != want {
			t.Fatalf("状态 %s 的分级应为 %s,得到 %s", s, want, g)
		}
	}
}

// ---- 分级边界:还剩 7 / 6 / 0 天,逾期 1 / 3 / 4 / 7 / 8 天 ----

func TestLedgerGradeBoundaries(t *testing.T) {
	cases := []struct {
		due  string
		want string
	}{
		{"2026-12-23", NodeGradeNormal},   // 还剩 7 天 → 正常
		{"2026-12-22", NodeGradeSoon},     // 还剩 6 天 → 临期
		{"2026-12-16", NodeGradeSoon},     // 当天(还剩 0 天)→ 临期
		{"2026-12-17", NodeGradeSoon},     // 还剩 1 天 → 临期(0–6 天都是临期)
		{"2026-12-15", NodeGradeOverdue1}, // 逾期 1 天
		{"2026-12-13", NodeGradeOverdue1}, // 逾期 3 天
		{"2026-12-12", NodeGradeOverdue2}, // 逾期 4 天
		{"2026-12-10", NodeGradeOverdue2}, // 逾期 6 天(二级到 6 为止)
		{"2026-12-09", NodeGradeOverdue3}, // 逾期 7 天 → 三级(设计稿:逾期 7 天即三级)
		{"2026-12-08", NodeGradeOverdue3}, // 逾期 8 天
		{"", NodeGradeSoon},               // 没有结束日:当天(剩 0)→ 临期
	}
	for _, x := range cases {
		g, overdue, remain := ledgerGrade(ledgerNow, x.due, NodeStateRunning, defTh)
		if g != x.want {
			t.Fatalf("结束日 %s(推进中): got %s want %s", x.due, g, x.want)
		}
		switch g {
		case NodeGradeNormal:
			if overdue != 0 || remain < 7 {
				t.Fatalf("正常: overdue=%d remain=%d", overdue, remain)
			}
		case NodeGradeSoon:
			if overdue != 0 || remain < 0 || remain > 6 {
				t.Fatalf("临期: overdue=%d remain=%d", overdue, remain)
			}
		case NodeGradeOverdue1:
			if overdue < 1 || overdue > 3 {
				t.Fatalf("逾期一级: overdue=%d", overdue)
			}
		case NodeGradeOverdue2:
			if overdue < 4 || overdue > 6 {
				t.Fatalf("逾期二级: overdue=%d", overdue)
			}
		case NodeGradeOverdue3:
			if overdue < 7 {
				t.Fatalf("逾期三级: overdue=%d", overdue)
			}
		}
	}
	// 分级在分行的在办状态上同样成立
	for _, s := range []string{NodeStateDeveloping, NodeStateHandedTest, NodeStateTesting, NodeStateReadyOnline} {
		if g, _, _ := ledgerGrade(ledgerNow, "2026-12-09", s, defTh); g != NodeGradeOverdue3 {
			t.Fatalf("状态 %s 逾期 7 天应为三级: %s", s, g)
		}
	}
	// 阈值可配:全给 1 → 剩 1 天即逾期二级起
	th := ledgerThresholds{Soon: 2, Over1: 1, Over2: 2, Over3: 3}.normalize()
	if g, _, _ := ledgerGrade(ledgerNow, "2026-12-15", NodeStateRunning, th); g != NodeGradeOverdue1 {
		t.Fatalf("自定义阈值下逾期 1 天应一级: %s", g)
	}
	// 非法阈值(0 / 负数 / 超界)逐项回退默认值;合法的保持;递增关系由 normalize 兜住
	if th2 := (ledgerThresholds{Soon: 1, Over1: 0, Over2: 0, Over3: 0}).normalize(); th2 != (ledgerThresholds{Soon: 1, Over1: 3, Over2: 6, Over3: 7}) {
		t.Fatalf("非法阈值应逐项回退默认: %+v", th2)
	}
	if th3 := (ledgerThresholds{Soon: 5, Over1: 9, Over2: 2, Over3: 1}).normalize(); !(th3.Over1 < th3.Over2 && th3.Over2 < th3.Over3) {
		t.Fatalf("阈值应保持递增: %+v", th3)
	}
}

// ---- 结束日:必填与往后改的权限边界 ----

func TestLedgerDueRules(t *testing.T) {
	// 台账模式提交门槛:每个问题节点都要有结束日
	d := Diagnose([]Step{{ID: "n1", Name: "纸质归档", Mode: "offline"}})
	row := intakeRow{Completeness: Complete}
	plans := map[string]NodePlan{mkey("n1"): {Reason: "制度要求", Plan: "影像化归档"}}
	wantStrings(t, intakeMissing(d, row, plans, true, true, true, ""), []string{"「纸质归档」的结束日"}, "缺结束日")
	plans[mkey("n1")] = NodePlan{Reason: "制度要求", Plan: "影像化归档", DueDate: "2026-12-31"}
	if got := intakeMissing(d, row, plans, true, true, true, ""); len(got) != 0 {
		t.Fatalf("结束日齐备后不应有缺项: %v", got)
	}
	// 存量模式不要求结束日
	if got := intakeMissing(d, row, map[string]NodePlan{}, true, true, false, ""); len(got) != 2 {
		t.Fatalf("存量模式不查结束日: %v", got)
	}

	// 往后改的权限:PM 一方 / CTO / 管理员随时可以;负责人只能改到不超过项目目标完成日
	pm, mgr, cto, admin := caps{PM: true}, caps{Manager: true}, caps{CTO: true}, caps{Admin: true}
	nd := LedgerNode{Impl: ImplHQ, OwnerID: "bh"}
	projectDue := "2026-12-20"
	for _, c := range []caps{pm, mgr, cto, admin} {
		if !canChangeNodeDue(nd, c, false, projectDue, "2026-12-31") {
			t.Fatalf("PM 一方 / CTO / 管理员应可改到目标完成日之后")
		}
	}
	if !canChangeNodeDue(nd, caps{Handler: true}, true, projectDue, "2026-12-20") {
		t.Fatalf("负责人应可改到不超过目标完成日")
	}
	if canChangeNodeDue(nd, caps{Handler: true}, true, projectDue, "2026-12-31") {
		t.Fatalf("负责人不应可改到目标完成日之后")
	}
	if canChangeNodeDue(nd, caps{Handler: true}, false, projectDue, "2026-12-20") {
		t.Fatalf("非负责人不应可改")
	}
	// 没有项目目标完成日时负责人不受边界限制
	if !canChangeNodeDue(nd, caps{Handler: true}, true, "", "2026-12-31") {
		t.Fatalf("没有目标完成日时负责人应可改")
	}
	// 已关闭 / 已上线的节点不计时,没有分级可言
	if g, _, _ := ledgerGrade(ledgerNow, "2026-12-01", NodeStateClosed, defTh); g != NodeGradeOffClock {
		t.Fatalf("已关闭不应计时: %s", g)
	}
}

// ---- 台账摘要:完成数 / 总数、逾期各等级、最长逾期、等 PM 确认 ----

func TestLedgerSummary(t *testing.T) {
	nodes := []LedgerNode{
		{NodeKey: "a", Line: LineOffline, Impl: ImplHQ, State: NodeStateClosed, Grade: NodeGradeOffClock},
		{NodeKey: "b", Line: LineOffline, Impl: ImplHQ, State: NodeStateResolved, Grade: NodeGradeOverdue2, OverdueDays: 4},
		{NodeKey: "c", Line: LineMobile, Impl: ImplHQ, State: NodeStateRunning, Grade: NodeGradeSoon, RemainDays: 3},
		{NodeKey: "d", Line: LineInterop, Impl: ImplBranch, State: NodeStateDeveloping, Grade: NodeGradeOverdue3, OverdueDays: 7},
		{NodeKey: "e", Line: LineMobile, Impl: ImplBranch, State: NodeStateHandedTest, Grade: NodeGradeOverdue2, OverdueDays: 4},
		{NodeKey: "f", Line: LineOffline, Impl: ImplBranch, State: NodeStateOnline, Grade: NodeGradeOffClock},
		{NodeKey: "g", Line: LineInterop, Impl: ImplBranch, State: NodeStatePendingDev, Grade: NodeGradeNotStarted},
		{NodeKey: "h", Line: LineMobile, Impl: ImplBranch, State: NodeStatePaused, Grade: NodeGradeOffClock},
	}
	s := ledgerSummaryOf(nodes)
	if s.Total != 8 || s.Done != 2 {
		t.Fatalf("完成数(已关闭或上线): %+v", s)
	}
	if s.Running != 4 || s.NotStart != 1 {
		t.Fatalf("在办与未开始: %+v", s)
	}
	// 还剩:总行 = 2(b、c 未关闭);分行 = 3(d、e、g 未上线;暂不上线的 h 算处理完)
	if s.HqLeft != 2 || s.BranchLeft != 3 {
		t.Fatalf("总行 / 分行还剩: %d / %d", s.HqLeft, s.BranchLeft)
	}
	if s.OfflineLeft != 1 || s.InteropLeft != 2 || s.MobileLeft != 2 {
		t.Fatalf("三类还剩: %d/%d/%d", s.OfflineLeft, s.InteropLeft, s.MobileLeft)
	}
	if s.DueSoon != 1 || s.Overdue1 != 0 || s.Overdue2 != 2 || s.Overdue3 != 1 || s.MaxOverdueDays != 7 {
		t.Fatalf("逾期分级计数: %+v", s)
	}
	// 等 PM 确认 = 已解决待确认 + 已移交测试
	if s.AwaitingPM != 2 {
		t.Fatalf("等 PM 确认: %d", s.AwaitingPM)
	}
	if !s.hasOverdue() {
		t.Fatalf("有逾期节点")
	}
	if (LedgerSummary{Total: 1, Done: 1}).hasOverdue() {
		t.Fatalf("没有逾期节点时不应命中筛选")
	}
}

// ---- 项目大状态的派生 ----

func TestLedgerPhaseAndWaiting(t *testing.T) {
	tpl := defaultStageTemplates()
	running := &Project{Status: ProjActive, tpl: tpl, CurrentStage: 1}
	if ph := intakePhase(running, ProjectStage{Status: StageApproved}, true, false, ""); ph != PhaseRunning {
		t.Fatalf("阶段已通过应为推进中: %s", ph)
	}
	confirm := &Project{Status: ProjActive, tpl: tpl, CurrentStage: 1, CompletionStatus: CompletionPending}
	if ph := intakePhase(confirm, ProjectStage{Status: StageApproved}, true, false, ""); ph != PhaseConfirm {
		t.Fatalf("待核准应为待 PMO 确认: %s", ph)
	}
	done := &Project{Status: ProjDone, tpl: tpl, CurrentStage: 1, CompletionStatus: CompletionApproved}
	if ph := intakePhase(done, ProjectStage{Status: StageApproved}, true, false, ""); ph != PhaseDone {
		t.Fatalf("已完成: %s", ph)
	}
	// 分析阶段与存量一致:评估中 → assess
	adv := &Project{Status: ProjActive, tpl: tpl, CurrentStage: 1}
	if ph := intakePhase(adv, ProjectStage{Status: StageInProgress}, true, false, ""); ph != PhaseAdvance {
		t.Fatalf("PM 分析中: %s", ph)
	}
	if ph := intakePhase(adv, ProjectStage{Status: StageInReview}, true, false, ""); ph != PhaseAssess {
		t.Fatalf("CTO 评估中: %s", ph)
	}
	// 「待谁处理」:推进中 → PM;待确认 → PMO;评估中 → CTO
	if got := pendingOnOf(tpl, running, ProjectStage{Status: StageApproved}, true); got != RolePM {
		t.Fatalf("推进中应待 PM: %s", got)
	}
	if got := pendingOnOf(tpl, confirm, ProjectStage{Status: StageApproved}, true); got != PendingPMO {
		t.Fatalf("待确认应待 PMO: %s", got)
	}
	if got := pendingOnOf(tpl, adv, ProjectStage{Status: StageInReview}, true); got != RoleCTO {
		t.Fatalf("评估中应待 CTO: %s", got)
	}
	if phaseLabel(PhaseRunning) != "推进中" || phaseLabel(PhaseConfirm) != "待 PMO 确认" {
		t.Fatalf("台账环节的中文名")
	}
	// 「现在等谁」:已解决待确认 / 已移交测试 → PM;分行在办 → CTO;总行在办 → 负责人
	lead := "李经理"
	who, _ := waitingOnOf(ledgerNodeView{Impl: ImplHQ, State: NodeStateResolved, OwnerName: lead})
	if who != "PM" {
		t.Fatalf("已解决待确认应等 PM: %q", who)
	}
	who, _ = waitingOnOf(ledgerNodeView{Impl: ImplBranch, State: NodeStateDeveloping})
	if who != "CTO" {
		t.Fatalf("分行在办应等 CTO: %q", who)
	}
	who, id := waitingOnOf(ledgerNodeView{Impl: ImplHQ, State: NodeStateRunning, OwnerName: "赵倩", OwnerID: "bh"})
	if who != "赵倩" || id != "bh" {
		t.Fatalf("总行在办应等负责人: %q %q", who, id)
	}
	if who, _ = waitingOnOf(ledgerNodeView{Impl: ImplHQ, State: NodeStateClosed}); who != "" {
		t.Fatalf("已关闭不用等谁: %q", who)
	}
}

// 推进监控的台账单元与项目级状态(走查修正):
//   - 已解决待确认 / 已移交测试是「在等别人」(等 PM 确认),owner 是主负责 PM,不落 todo;
//   - 台账项目没有阶段:阶段截止日不参与计时,项目级理由句由节点分级给出
//     (「逾期 N 个节点，最长 Y 天」/「等 PM 确认 N 个节点」),lateDays = 最长逾期天数。
func TestProgressLedgerUnitsAndReasons(t *testing.T) {
	tpl := defaultStageTemplates()
	pr := &Project{ID: "p1", Status: ProjActive, CurrentStage: 1, tpl: tpl, LeadPmID: "pm",
		CreatedAt: *progTime("2026-12-01 09:00")}
	// 阶段截止日(12-11)故意设在今天之前:台账模式不得再按它说「这一步晚了」
	newIn := func() progressInput {
		return progressInput{
			Now: progNow, MeID: "pm",
			Stage:        ProjectStage{Seq: 1, Status: StageApproved, EnteredAt: progTime("2026-12-10 09:00"), DueDate: "2026-12-11"},
			StageOK:      true,
			ExpectedDays: 10,
			HasPM:        true,
			LeadID:       "pm", LeadName: "李经理",
			Names:        map[string]string{"pm": "李经理", "bh": "王经办"},
			Items:        []*WorkItem{},
			Caps:         caps{PM: true},
			LastProgress: progTime("2026-12-16 08:00"),
		}
	}

	// 已解决待确认 / 已移交测试 → wait,等 PM 确认
	in := newIn()
	in.LedgerNodes = []LedgerNode{
		{NodeKey: "a", Line: LineOffline, Impl: ImplHQ, State: NodeStateResolved, OwnerID: "bh",
			StateAt: progTime("2026-12-08 09:00")},
		{NodeKey: "b", Line: LineMobile, Impl: ImplBranch, State: NodeStateHandedTest,
			StateAt: progTime("2026-12-09 09:00")},
	}
	p := computeProgress(pr, actor{ID: "pm"}, in)
	ua := findUnit(t, p, "ledger:a")
	if ua.State != ProgWait || ua.OwnerID != "pm" || ua.OwnerName != "李经理" || ua.Action != "confirm" || !ua.Mine {
		t.Fatalf("已解决待确认应为等 PM 确认: %+v", ua)
	}
	ub := findUnit(t, p, "ledger:b")
	if ub.State != ProgWait || ub.OwnerName != "李经理" {
		t.Fatalf("已移交测试应为等 PM 确认: %+v", ub)
	}
	if p.State != ProgWait || p.Reason != "等 PM 确认 2 个节点" {
		t.Fatalf("项目级应为等 PM 确认: %s %s", p.State, p.Reason)
	}
	if p.LateDays != 0 {
		t.Fatalf("没有逾期节点时 lateDays 应为 0: %d", p.LateDays)
	}

	// 逾期节点:项目级 late,理由句「逾期 N 个节点，最长 Y 天」,lateDays = 最长逾期天数
	// (阶段截止日已过;若仍按阶段计时,项目级会被说成「这一步晚了 N 天」)
	in = newIn()
	in.LedgerNodes = []LedgerNode{
		{NodeKey: "a", Line: LineOffline, Impl: ImplHQ, State: NodeStateRunning, OwnerID: "bh", DueDate: "2026-12-03"}, // 逾期 7 天
		{NodeKey: "b", Line: LineMobile, Impl: ImplBranch, State: NodeStateDeveloping, DueDate: "2026-12-06"},          // 逾期 4 天
		{NodeKey: "c", Line: LineInterop, Impl: ImplHQ, State: NodeStateClosed},
	}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if p.State != ProgLate || p.Reason != "逾期 2 个节点，最长 7 天" {
		t.Fatalf("逾期理由句: %s %s", p.State, p.Reason)
	}
	if p.LateDays != 7 {
		t.Fatalf("lateDays 应为最长逾期天数 7: %d", p.LateDays)
	}
	ul := findUnit(t, p, "ledger:a")
	if ul.State != ProgLate || ul.OwnerID != "bh" {
		t.Fatalf("逾期的在办节点应为 late: %+v", ul)
	}
	if p.Ledger == nil || p.Ledger.Done != 1 || p.Ledger.Overdue2 != 1 || p.Ledger.Overdue3 != 1 {
		t.Fatalf("台账摘要: %+v", p.Ledger)
	}
}

// 台账大状态的四段取值:分析(intake)/ 推进中(running)/ 待 PMO 确认(confirm)/ 已完成(done)
func TestLedgerPhaseOf(t *testing.T) {
	tpl := defaultStageTemplates()
	active := &Project{Status: ProjActive, tpl: tpl}
	if got := ledgerPhaseOf(active, StagePending); got != PhaseLedgerIntake {
		t.Fatalf("待初析应为 intake: %s", got)
	}
	if got := ledgerPhaseOf(active, StageInProgress); got != PhaseLedgerIntake {
		t.Fatalf("PM 分析中应为 intake: %s", got)
	}
	if got := ledgerPhaseOf(active, StageInReview); got != PhaseLedgerIntake {
		t.Fatalf("CTO 评估中应为 intake: %s", got)
	}
	if got := ledgerPhaseOf(active, StageApproved); got != PhaseLedgerRunning {
		t.Fatalf("阶段已通过应为 running: %s", got)
	}
	confirm := &Project{Status: ProjActive, tpl: tpl, CompletionStatus: CompletionPending}
	if got := ledgerPhaseOf(confirm, StageApproved); got != PhaseLedgerConfirm {
		t.Fatalf("待核准应为 confirm: %s", got)
	}
	if got := ledgerPhaseOf(&Project{Status: ProjDone, tpl: tpl, CompletionStatus: CompletionApproved}, StageApproved); got != PhaseLedgerDone {
		t.Fatalf("核准完成应为 done: %s", got)
	}
}

// 已关闭 / 已上线 / 暂不上线的节点不再计时:结束日冻结,谁都不能再改
func TestLedgerDueFrozenWhenSettled(t *testing.T) {
	pmCaps := caps{PM: true}
	for _, s := range []string{NodeStateClosed, NodeStateOnline, NodeStatePaused} {
		nd := LedgerNode{Impl: ImplHQ, State: s, OwnerID: "bh"}
		if canChangeNodeDue(nd, pmCaps, false, "", "2026-12-31") {
			t.Fatalf("状态 %s 的节点不应可改结束日(PM 也不行)", s)
		}
		if canChangeNodeDue(nd, caps{Handler: true}, true, "", "2026-12-20") {
			t.Fatalf("状态 %s 的节点负责人也不应可改结束日", s)
		}
	}
	// 对照:在办节点仍按原规则
	if !canChangeNodeDue(LedgerNode{Impl: ImplHQ, State: NodeStateRunning, OwnerID: "bh"}, pmCaps, false, "", "2026-12-31") {
		t.Fatalf("在办节点 PM 应可改结束日")
	}
}

// 台账模式原因分析先行(2026-12-16 新规则):不互通节点也要写原因,与线下 / 移动端同一句式;
// 存量模式的不互通节点仍不需要原因(原规则保留)。提交门槛 = 原因全齐 + 实施方案全齐 + 流程完整性。
func TestLedgerIntakeMissingInteropReason(t *testing.T) {
	no := boolp(false)
	d := Diagnose([]Step{
		offline("a", "纸质签字"),
		mstep("c", "出纳付款", "财务系统", true, nil),
		mstep("b", "付款回写", "费控", true, no), // 与上一步系统不同且标了不互通:存量模式 PM 不写原因,台账模式要写
	})
	complete := intakeRow{Completeness: Complete}
	// 台账模式:缺项里有不互通节点的原因(与线下同一句式),原因 → 方案 → 结束日按节点顺序列出
	wantStrings(t, intakeMissing(d, complete, nil, true, true, true, ""), []string{
		"「纸质签字」的原因", "「付款回写」的原因",
		"「纸质签字」怎么线上化", "「纸质签字」的结束日",
		"「付款回写」怎么线上化", "「付款回写」的结束日",
	}, "台账模式缺项(原因在前,方案的方案与结束日逐节点并列)")
	// 存量模式:不互通节点仍不写原因,也不查结束日(原断言保持)
	wantStrings(t, intakeMissing(d, complete, map[string]NodePlan{
		mkey("a"): {Reason: "x", Plan: "y"},
		mkey("b"): {Plan: "接口回写"},
	}, true, true, false, ""), []string{}, "存量模式不互通不写原因")
	// 台账模式原因写齐后不再有原因缺项
	if got := intakeMissing(d, complete, map[string]NodePlan{
		mkey("a"): {Reason: "x", Plan: "y", DueDate: "2026-12-31"},
		mkey("b"): {Reason: "接口数据靠人工回写", Plan: "接口回写", DueDate: "2026-12-31"},
	}, true, true, true, ""); len(got) != 0 {
		t.Fatalf("原因与实施方案齐备后不应有缺项: %v", got)
	}
	// 原因缺口计数(analysisStep / reasonsLeft 的依据):全类别、按 node_key 去重
	if n := ledgerReasonsLeft(d, nil); n != 2 {
		t.Fatalf("两个节点都没写原因: %d", n)
	}
	if n := ledgerReasonsLeft(d, map[string]NodePlan{mkey("a"): {Reason: "x"}}); n != 1 {
		t.Fatalf("还差一个: %d", n)
	}
	if n := ledgerReasonsLeft(d, map[string]NodePlan{mkey("a"): {Reason: "x"}, mkey("b"): {Reason: "y"}}); n != 0 {
		t.Fatalf("原因写齐: %d", n)
	}
}

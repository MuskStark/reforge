package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// ----- 构造工具 -----

func boolp(v bool) *bool { return &v }

// online 线上主步骤
func online(id, name, sys string, interop *bool) Step {
	return Step{
		ID: id, Name: name, Mode: "online",
		Online: OnlineInfo{SystemName: sys, MobileSupported: boolp(true), DataInteroperable: interop},
	}
}

// offline 线下主步骤
func offline(id, name string) Step {
	return Step{
		ID: id, Name: name, Mode: "offline",
		Offline: OfflineInfo{Handlers: []Handler{{Department: "行政部"}}},
	}
}

// sub 会签内部子步骤(mode: online | offline)
func sub(name, mode, sys string, interop *bool) SubStep {
	s := SubStep{Name: name, Mode: mode}
	if mode == "online" {
		s.Online = OnlineInfo{SystemName: sys, MobileSupported: boolp(true), DataInteroperable: interop}
	} else {
		s.Offline = OfflineInfo{Handlers: []Handler{{Department: "财务部"}}}
	}
	return s
}

// countersign 会签步骤,parties 为会签方
func countersign(id, name string, parties ...Party) Step {
	return Step{ID: id, Name: name, Mode: "online", Countersign: true, Parties: parties}
}

func party(dept string, subs ...SubStep) Party {
	return Party{Department: dept, SubSteps: subs}
}

// validate 走与接口一致的路径:sanitize 后再 validateProcess
func validate(steps ...Step) string {
	p := &Process{Name: "测试流程", Steps: steps}
	sanitize(p)
	return validateProcess(p)
}

func wantErr(t *testing.T, got, contains string) {
	t.Helper()
	if got == "" {
		t.Fatalf("期望校验失败(含 %q),实际通过", contains)
	}
	if !strings.Contains(got, contains) {
		t.Fatalf("错误信息不含 %q:%s", contains, got)
	}
}

func wantOK(t *testing.T, got string) {
	t.Helper()
	if got != "" {
		t.Fatalf("期望校验通过,实际:%s", got)
	}
}

// ----- 主步骤 → 主步骤(既有规则不回归) -----

func TestInteropMainToMain(t *testing.T) {
	wantErr(t, validate(online("a", "申请", "OA", nil), online("b", "审批", "ERP", nil)),
		"第 2 步与上一步均为线上且系统不同（OA → ERP），请选择两系统是否数据互通")
	wantOK(t, validate(online("a", "申请", "OA", nil), online("b", "审批", "ERP", boolp(true))))
	wantOK(t, validate(online("a", "申请", "OA", nil), online("b", "审批", "ERP", boolp(false))))
	// 同系统不需要填写
	wantOK(t, validate(online("a", "申请", "OA", nil), online("b", "审批", "OA", nil)))
	// 上一步线下:不比较系统
	wantOK(t, validate(offline("a", "递交"), online("b", "审批", "ERP", nil)))
	// 首步无上一步
	wantOK(t, validate(online("a", "审批", "ERP", nil)))
}

// ----- 会签 → 主步骤:上一步为会签时同样校验数据互通 -----

func TestInteropCountersignToMain(t *testing.T) {
	cs := countersign("a", "会签", party("财务部", sub("复核", "online", "财务系统", nil)))

	// 会签交接出的系统与本步骤不同:必须填写
	wantErr(t, validate(cs, online("b", "归档", "OA", nil)),
		"第 2 步与上一步（会签）均为线上且系统不同（财务系统 → OA），请选择两系统是否数据互通")
	// 填写后通过(是/否均可)
	wantOK(t, validate(cs, online("b", "归档", "OA", boolp(true))))
	wantOK(t, validate(cs, online("b", "归档", "OA", boolp(false))))
	// 与会签系统相同:不需要填写
	wantOK(t, validate(cs, online("b", "归档", "财务系统", nil)))
	// 本步骤线下:不涉及系统互通
	wantOK(t, validate(cs, offline("b", "归档")))
}

func TestInteropCountersignMultipleParties(t *testing.T) {
	// 两方交接出的系统均不同:错误信息按会签方顺序列出
	cs := countersign("a", "会签",
		party("财务部", sub("复核", "online", "财务系统", nil)),
		party("法务部", sub("会签", "online", "合同系统", nil)),
	)
	wantErr(t, validate(cs, online("b", "归档", "OA", nil)),
		"第 2 步与上一步（会签）均为线上且系统不同（财务系统、合同系统 → OA）")

	// 仅列出与本步骤不同的系统
	wantErr(t, validate(cs, online("b", "归档", "合同系统", nil)), "（财务系统 → 合同系统）")

	// 相同系统去重
	dup := countersign("a", "会签",
		party("财务部", sub("复核", "online", "财务系统", nil)),
		party("审计部", sub("复核", "online", "财务系统", nil)),
	)
	wantErr(t, validate(dup, online("b", "归档", "OA", nil)), "（财务系统 → OA）")
}

func TestInteropCountersignUsesLastSubStep(t *testing.T) {
	// 取每一方「最后一个」子步骤的系统:中间环节的系统不参与比较
	cs := countersign("a", "会签", party("财务部",
		sub("初审", "online", "OA", nil),
		sub("复核", "online", "合同系统", boolp(true)),
	))
	wantErr(t, validate(cs, online("b", "归档", "财务系统", nil)), "（合同系统 → 财务系统）")
	wantOK(t, validate(cs, online("b", "归档", "合同系统", nil)))

	// 末位子步骤为线下:视为线下交接,不对下一步做系统比较
	csMixed := countersign("a", "会签", party("财务部",
		sub("初审", "online", "合同系统", nil),
		sub("签字", "offline", "", nil),
	))
	wantOK(t, validate(csMixed, online("b", "归档", "OA", nil)))

	// 一方线上交接、一方线下交接:只比较线上交接的那一方
	half := countersign("a", "会签",
		party("财务部", sub("复核", "online", "财务系统", nil)),
		party("法务部", sub("签字", "offline", "", nil)),
	)
	wantErr(t, validate(half, online("b", "归档", "OA", nil)), "（财务系统 → OA）")
}

func TestInteropCountersignWithoutSubSteps(t *testing.T) {
	// 单步签署(无内部子步骤):没有系统信息,不要求下一步填写互通
	cs := countersign("a", "会签", party("财务部"))
	wantOK(t, validate(cs, online("b", "归档", "OA", nil)))
}

// ----- 会签分支内部:以「上一个已命名子步骤」为基准(空行经 sanitize 清理) -----

func TestInteropSubStepsSkipBlankRows(t *testing.T) {
	// 已命名子步骤之间夹一个空名行:清理后 OA 与 ERP 相邻,须填写互通
	cs := countersign("a", "会签", party("财务部",
		sub("初审", "online", "OA", nil),
		sub("", "online", "", nil),
		sub("复核", "online", "ERP", nil),
	))
	wantErr(t, validate(cs, online("b", "归档", "OA", nil)),
		"第 1 步「财务部」的子步骤「初审 → 复核」系统不同，请选择两系统是否数据互通")
}

// ----- 判断节点 -----

// dopt 判断节点的一个情况
func dopt(id, label string, steps ...Step) DecisionOption {
	return DecisionOption{ID: id, Label: label, Steps: steps}
}

// decision 判断节点
func decision(id, name string, opts ...DecisionOption) Step {
	return Step{ID: id, Name: name, Kind: StepKindDecision, Options: opts}
}

// vd 带一个前置线上步骤校验判断节点(判断节点不能是第一步)
func vd(s Step) string {
	return validate(online("a", "提交", "OA", nil), s)
}

func TestValidateDecisionOK(t *testing.T) {
	// 两个情况:一个走分支(线上/线下属性照旧完整校验),一个直接走主线
	wantOK(t, validate(
		online("a", "提交", "OA", nil),
		decision("d", "是否收费",
			dopt("o1", "是", online("b1", "线上缴费", "支付平台", nil), offline("b2", "开具发票")),
			dopt("o2", "否"),
		),
		offline("c", "归档"),
	))
	// 分支内相邻线上步骤系统不同:与主线同一规则,须选择是否数据互通
	where := "判断节点「是否收费」的情况「是」里的步骤「复核」与上一步均为线上且系统不同（支付平台 → OA）"
	wantErr(t, validate(
		online("a", "提交", "OA", nil),
		decision("d", "是否收费", dopt("o1", "是",
			online("b1", "登记", "支付平台", nil), online("b2", "复核", "OA", nil)), dopt("o2", "否")),
	), where+"，请选择两系统是否数据互通")
	wantOK(t, validate(
		online("a", "提交", "OA", nil),
		decision("d", "是否收费", dopt("o1", "是",
			online("b1", "登记", "支付平台", nil), online("b2", "复核", "OA", boolp(false))), dopt("o2", "否")),
	))
}

func TestValidateDecisionRules(t *testing.T) {
	// 名称必填;情况至少 2 个、至多 8 个
	wantErr(t, vd(decision("d", "", dopt("o1", "是"), dopt("o2", "否"))), "判断节点的名称不能为空")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是"))), "判断节点「是否收费」至少要有 2 个情况")
	var nine []DecisionOption
	for i := 0; i < 9; i++ {
		nine = append(nine, dopt("o"+itoa(i+1), "情况"+itoa(i+1)))
	}
	wantErr(t, vd(decision("d", "是否收费", nine...)), "判断节点「是否收费」的情况最多 8 个")

	// 情况名称必填且在同一节点内不重复
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", ""), dopt("o2", "否"))), "的第 1 个情况没有填写名称")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是"), dopt("o2", "是"))), "判断节点「是否收费」存在重名的情况「是」")

	// 分支里不允许嵌套判断节点、会签与前置会签依赖
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是",
		decision("n", "内部判断", dopt("x", "一"), dopt("y", "二"))), dopt("o2", "否"))),
		"的情况「是」里不允许再嵌套判断节点「内部判断」")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是",
		Step{ID: "b1", Name: "会签", Mode: "online", Countersign: true,
			Parties: []Party{{Department: "财务部"}}, Online: onInfo("OA", true, nil)}), dopt("o2", "否"))),
		"里的步骤「会签」不允许会签")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是",
		Step{ID: "b1", Name: "挂会签方", Mode: "online", Parties: []Party{{Department: "财务部"}},
			Online: onInfo("OA", true, nil)}), dopt("o2", "否"))),
		"里的步骤「挂会签方」不允许会签")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是",
		Step{ID: "b1", Name: "等待", Mode: "online", WaitFor: &WaitFor{StepID: "a"},
			Online: onInfo("OA", true, nil)}), dopt("o2", "否"))),
		"里的步骤「等待」不允许设置前置会签依赖")

	// 分支内步骤的线上/线下属性照旧完整校验,报错带判断节点与情况
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是", online("b1", "缴费", "", nil)), dopt("o2", "否"))),
		"的情况「是」里的步骤「缴费」为线上处理，请填写承载该步骤的系统名称")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是",
		Step{ID: "b1", Name: "缴费", Mode: "online", Online: OnlineInfo{SystemName: "支付平台"}}), dopt("o2", "否"))),
		"的情况「是」里的步骤「缴费」为线上处理，请选择是否支持移动端")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是", Step{ID: "b1", Name: "记账", Mode: "offline"}), dopt("o2", "否"))),
		"的情况「是」里的步骤「记账」为线下处理，请至少填写一个经办部门及人员")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是", Step{ID: "b1", Mode: "online"}), dopt("o2", "否"))),
		"的情况「是」里有步骤没有填写名称")
	// 情况里的步骤为空 = 直接走主线,合法
	wantOK(t, vd(decision("d", "是否收费", dopt("o1", "是"), dopt("o2", "否"))))

	// 判断节点不能是第一步
	wantErr(t, validate(decision("d", "是否收费", dopt("o1", "是"), dopt("o2", "否")), online("a", "提交", "OA", nil)),
		"第一步不能是判断节点")
}

func TestValidateDecisionIDs(t *testing.T) {
	// 分支内步骤 ID 与主步骤重复;情况 ID 重复;判断节点 ID 与主步骤重复
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是", online("a", "缴费", "支付平台", nil)), dopt("o2", "否"))),
		"里的步骤「缴费」的 ID「a」重复")
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是"), dopt("o1", "否"))),
		"的情况「否」的 ID「o1」重复")
	wantErr(t, vd(decision("a", "是否收费", dopt("o1", "是"), dopt("o2", "否"))),
		"判断节点 ID「a」重复")
	// 主步骤之间 ID 重复:只在流程含判断节点时才报(旧数据没有此要求)
	dup := []Step{online("x", "一", "OA", nil), online("x", "二", "OA", boolp(true))}
	wantOK(t, validate(dup...))
	wantErr(t, validate(append(dup, decision("d", "是否收费", dopt("o1", "是"), dopt("o2", "否")))...),
		"第 2 步的步骤 ID「x」重复")
}

func TestValidateDecisionLimits(t *testing.T) {
	// 每个情况至多 50 步
	var many []Step
	for i := 0; i < maxDecisionBranchSteps+1; i++ {
		many = append(many, offline("b"+itoa(i+1), "步骤"+itoa(i+1)))
	}
	wantErr(t, vd(decision("d", "是否收费", dopt("o1", "是", many...), dopt("o2", "否"))),
		"的情况「是」里的步骤过多(上限 50)")
	// 步骤总数上限把分支内步骤算进去:198 主步骤 + 判断节点 + 1 分支步骤 = 200 恰好,再加一步就超
	var mains []Step
	for i := 0; i < 198; i++ {
		mains = append(mains, offline("m"+itoa(i+1), "步骤"+itoa(i+1)))
	}
	wantOK(t, validate(append(mains, decision("d", "是否收费",
		dopt("o1", "是", offline("b1", "线下")), dopt("o2", "否")))...))
	wantErr(t, validate(append(mains, decision("d", "是否收费",
		dopt("o1", "是", offline("b1", "线下"), offline("b2", "开票")), dopt("o2", "否")))...),
		"流程步骤过多(上限 200)")
}

func TestValidateDecisionListsAllProblems(t *testing.T) {
	// 名称、情况名称、重名与重复 ID 的问题一次列全,以「；」相连
	msg := vd(Step{ID: "d", Kind: StepKindDecision,
		Options: []DecisionOption{dopt("o1", "是"), dopt("o1", "是"), dopt("o2", "")}})
	for _, want := range []string{"判断节点的名称不能为空", "存在重名的情况「是」", "的 ID「o1」重复", "没有填写名称"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("报错应包含 %q:%s", want, msg)
		}
	}
	if strings.Count(msg, "；") != 3 {
		t.Fatalf("四个问题应一次列全:%s", msg)
	}
}

func TestSanitizeDecision(t *testing.T) {
	// 判断节点上混进来的普通步骤字段一律清掉,自身字段只做清洗
	d := decision(" d ", " 是否收费 ", dopt(" o1 ", " 是 ", online(" b1 ", " 缴费 ", " 支付平台 ", nil)))
	d.Mode = "offline"
	d.Countersign = true
	d.Parties = []Party{{Department: "财务部"}}
	d.WaitFor = &WaitFor{StepID: "x"}
	p := &Process{Name: "t", Steps: []Step{d}}
	sanitize(p)
	s := p.Steps[0]
	if s.Kind != StepKindDecision || s.Mode != "" || s.Countersign || len(s.Parties) != 0 || s.WaitFor != nil ||
		s.Online != (OnlineInfo{}) || len(s.Offline.Handlers) != 0 {
		t.Fatalf("判断节点的无关字段应被清掉: %+v", s)
	}
	if s.Name != "是否收费" || s.Options[0].ID != "o1" || s.Options[0].Label != "是" || s.Options[0].Steps[0].Name != "缴费" {
		t.Fatalf("判断节点自身字段应只做清洗: %+v", s)
	}
	// 普通步骤:kind 规整为缺省,判断专用字段(悬空的 options)不落库
	plain := online("a", "申请", "OA", nil)
	plain.Kind = StepKindStep
	plain.Options = []DecisionOption{{Label: "残留"}}
	p2 := &Process{Name: "t", Steps: []Step{plain}}
	sanitize(p2)
	if p2.Steps[0].Kind != "" || p2.Steps[0].Options != nil {
		t.Fatalf("普通步骤的 kind 与 options 应被清掉: %+v", p2.Steps[0])
	}
	// 分支里混进的判断节点:清洗后保留 kind 与名称,由校验负责报错(数据不会无声丢掉)
	mixed := decision("d", "是否收费", dopt("o1", "是", decision("n", " 内部 ", dopt("x", "一"), dopt("y", "二"))), dopt("o2", "否"))
	p3 := &Process{Name: "t", Steps: []Step{mixed}}
	sanitize(p3)
	nested := p3.Steps[0].Options[0].Steps[0]
	if !isDecision(nested) || nested.Name != "内部" {
		t.Fatalf("分支内的判断节点应保留 kind 供校验报错: %+v", nested)
	}
	if msg := validateProcess(p3); !strings.Contains(msg, "不允许再嵌套判断节点") {
		t.Fatalf("嵌套判断节点应报错:%s", msg)
	}
}

// 旧格式数据(没有 kind)原样通过且语义不变
func TestLegacyStepsUnchanged(t *testing.T) {
	steps := []Step{
		online("a", "提交", "OA", nil),
		countersign("b", "会签", party("财务部", sub("复核", "online", "财务系统", nil))),
		offline("c", "归档"),
	}
	wantOK(t, validate(steps...))
	p := &Process{Name: "旧流程", Steps: steps}
	sanitize(p)
	for _, s := range p.Steps {
		if s.Kind != "" || s.Options != nil {
			t.Fatalf("旧数据不应被加上 kind / options: %+v", s)
		}
	}
}

// 判断节点的 JSON 形状(与前端共享)序列化往返
func TestDecisionJSONRoundTrip(t *testing.T) {
	raw := `{"id":"d","name":"是否收费","kind":"decision","options":[` +
		`{"id":"o1","label":"是","steps":[{"id":"b1","name":"缴费","mode":"online","online":{"systemName":"支付平台","mobileSupported":true}}]},` +
		`{"id":"o2","label":"否","steps":[]}]}`
	var s Step
	if err := json.Unmarshal([]byte(raw), &s); err != nil {
		t.Fatal(err)
	}
	if !isDecision(s) || s.Options[0].Label != "是" || s.Options[0].Steps[0].Online.SystemName != "支付平台" {
		t.Fatalf("解析不符: %+v", s)
	}
	out, err := json.Marshal(&s)
	if err != nil {
		t.Fatal(err)
	}
	var back Step
	if err := json.Unmarshal(out, &back); err != nil {
		t.Fatal(err)
	}
	if !isDecision(back) || len(back.Options) != 2 || len(back.Options[1].Steps) != 0 {
		t.Fatalf("往返后判断节点语义不变: %+v", back)
	}
	// 普通步骤序列化不带新字段,旧数据的 JSON 形状不变
	out, _ = json.Marshal(online("a", "提交", "OA", nil))
	if strings.Contains(string(out), "kind") || strings.Contains(string(out), "options") {
		t.Fatalf("普通步骤不应序列化出新字段: %s", out)
	}
}

// 服务端草稿的形状检查:含判断节点的草稿能存,分支内步骤一并计入上限
func TestCheckDraftShapeWithDecision(t *testing.T) {
	ok := `{"name":"草稿","steps":[{"id":"d","kind":"decision","options":[` +
		`{"id":"o1","label":"是","steps":[{"id":"b","name":"x","mode":"online"}]},{"id":"o2","label":"否","steps":[]}]}]}`
	if msg := checkDraftShape([]byte(ok)); msg != "" {
		t.Fatalf("含判断节点的草稿应能保存: %s", msg)
	}
	steps := []any{}
	for i := 0; i < draftMaxSteps-1; i++ {
		steps = append(steps, map[string]any{"id": "s", "name": "x"})
	}
	steps = append(steps, map[string]any{"id": "d", "kind": "decision", "options": []any{
		map[string]any{"id": "o", "label": "是", "steps": []any{map[string]any{"name": "y"}}}}})
	raw, _ := json.Marshal(map[string]any{"name": "草稿", "steps": steps})
	if msg := checkDraftShape(raw); msg == "" {
		t.Fatalf("分支内步骤应计入草稿步骤上限")
	}
}

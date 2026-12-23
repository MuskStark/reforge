package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// 推进监控的规则单元测试:全部不连库,喂给 computeProgress 的夹具手工构造,
// 把节点状态、「没动静」门槛、项目级优先级、一句话文案、排序与筛选逐条测到。

var progNow = time.Date(2026, 12, 10, 15, 0, 0, 0, time.Local)

func progTime(s string) *time.Time {
	t, err := time.ParseInLocation("2006-01-02 15:04", s, progNow.Location())
	if err != nil {
		panic(err)
	}
	return &t
}

// progFixture 一份「PM 推进中」的承接项目夹具:阶段 2026-12-01 进入、预期 10 天、截止 2026-12-11;
// 一个线下节点「纸质归档」(m:2:n1);主负责 PM = pm(李经理),经办 bh(王经办)、bh2(赵经办)。
func progFixture() (*Project, progressInput) {
	pr := &Project{ID: "p1", Name: "采购申请审批流程", Status: ProjActive, CurrentStage: 1,
		LeadPmID: "pm", CreatedAt: *progTime("2026-11-20 09:00")}
	in := progressInput{
		Now: progNow, MeID: "pm",
		Stage:        ProjectStage{Seq: 1, Status: StageInProgress, EnteredAt: progTime("2026-12-01 09:00"), DueDate: "2026-12-11"},
		StageOK:      true,
		ExpectedDays: 10,
		HasPM:        true,
		LeadID:       "pm", LeadName: "李经理",
		AsIs:  []Step{{ID: "n1", Name: "纸质归档", Mode: "offline"}},
		Plans: map[string]NodePlan{},
		Names: map[string]string{"pm": "李经理", "bh": "王经办", "bh2": "赵经办"},
		Items: []*WorkItem{},
		Caps:  caps{PM: true},
		// 默认今天早上刚有进展:单测各用例按需改 LastProgress
		LastProgress: progTime("2026-12-10 08:00"),
	}
	return pr, in
}

// progItemFixture 非承接阶段的夹具:当前阶段是第 2 步(需求确认),有一条未完成的必交付物
func progItemFixture() (*Project, progressInput) {
	pr, in := progFixture()
	pr.CurrentStage = 2
	in.Stage = ProjectStage{Seq: 2, Status: StageInProgress, EnteredAt: progTime("2026-12-03 09:00")}
	in.Items = []*WorkItem{
		{ID: "i1", Title: "现状核对记录", StageSeq: 2, Required: true, Status: ItemTodo, UpdatedAt: *progTime("2026-12-03 09:00")},
	}
	return pr, in
}

func findUnit(t *testing.T, p Progress, key string) ProgressUnit {
	t.Helper()
	for _, u := range p.Units {
		if u.Key == key {
			return u
		}
	}
	t.Fatalf("找不到单元 %s: %+v", key, p.Units)
	return ProgressUnit{}
}

// ---- 节点的四种状态 ----

func TestProgressNodeStates(t *testing.T) {
	pr, in := progFixture()
	key := "node:offline:m:2:n1"

	// 还没交由:该主负责 PM 自己写 → todo;PM 自己看 mine + 去写
	p := computeProgress(pr, actor{ID: "pm"}, in)
	u := findUnit(t, p, key)
	if u.State != ProgTodo || u.OwnerID != "pm" || u.OwnerName != "李经理" || !u.Mine || u.Action != "write" {
		t.Fatalf("todo 单元不符: %+v", u)
	}
	if u.DueDate != "2026-12-11" {
		t.Fatalf("没设节点截止日应按阶段截止日: %+v", u)
	}
	// 同样该 PM 写的还有实施方式与线上化方案
	if p.Todo != 3 || p.Mine != 3 {
		t.Fatalf("计数不符: todo=%d mine=%d", p.Todo, p.Mine)
	}
	// 经办看:不是自己的事,也没有可点的动作
	in.Caps = caps{}
	in.MeID = "bh"
	p = computeProgress(pr, actor{ID: "bh", JobRole: RoleHandler}, in)
	u = findUnit(t, p, key)
	if u.Mine || u.Action != "" {
		t.Fatalf("经办不该被标成 todo 单元的负责人: %+v", u)
	}

	// 交由王经办四天、截止日未到:wait;PM 看是「提醒」,本人看是「去写」
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-06 09:00")}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	u = findUnit(t, p, key)
	if u.State != ProgWait || u.OwnerID != "bh" || u.OwnerName != "王经办" || u.Days != 4 || u.Action != "remind" || u.Mine {
		t.Fatalf("wait 单元不符: %+v", u)
	}
	in.Caps = caps{}
	in.MeID = "bh"
	p = computeProgress(pr, actor{ID: "bh", JobRole: RoleHandler}, in)
	u = findUnit(t, p, key)
	if !u.Mine || u.Action != "write" {
		t.Fatalf("被交由的经办自己看应是去写: %+v", u)
	}
	if p.Waiting != 1 || p.Mine != 1 {
		t.Fatalf("wait 计数不符: waiting=%d mine=%d", p.Waiting, p.Mine)
	}

	// 过了节点截止日:late;LateDays = 今天 - 截止日
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-01 09:00"), DueDate: "2026-12-08"}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	u = findUnit(t, p, key)
	if u.State != ProgLate || p.LateDays != 2 {
		t.Fatalf("过截止日应为 late 且晚了 2 天: %+v lateDays=%d", u, p.LateDays)
	}
	if p.State != ProgLate || !strings.Contains(p.Reason, "有 1 件事已经晚了") {
		t.Fatalf("项目级应为已超期,且只说其中一件事晚了(这一步本身没晚): %s %s", p.State, p.Reason)
	}
	// 这一步自己的截止日也过了:才说「这一步晚了 N 天」
	in.Stage.DueDate = "2026-12-04"
	if p = computeProgress(pr, actor{ID: "pm"}, in); p.State != ProgLate || !strings.Contains(p.Reason, "这一步晚了 ") {
		t.Fatalf("阶段过截止日应说「这一步晚了 N 天」: %s %s", p.State, p.Reason)
	}
	in.Stage.DueDate = ""

	// 王经办写完了,等 PM 确认:wait,owner 是 PM,动作是确认
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-02 09:00"),
		Reason: "纸质材料要领导手写签字", ReasonAt: progTime("2026-12-08 10:00")}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	u = findUnit(t, p, key)
	if u.State != ProgWait || u.OwnerID != "pm" || u.Title != "确认「纸质归档」的原因" || u.Action != "confirm" || !u.Mine {
		t.Fatalf("待确认单元不符: %+v", u)
	}

	// PM 自己写的(没交由):完成,用了几天 = 阶段进入 → 写完
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{Reason: "纸质材料要领导手写签字", ReasonAt: progTime("2026-12-08 10:00")}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	u = findUnit(t, p, key)
	if !u.Done || u.State != ProgDone || u.Days != 7 {
		t.Fatalf("PM 自写应完成且用了 7 天: %+v", u)
	}
	if p.Done != 1 || p.Todo != 2 || p.Waiting != 0 {
		t.Fatalf("完成计数不符: done=%d todo=%d waiting=%d", p.Done, p.Todo, p.Waiting)
	}

	// 已确认的:完成,用了几天 = 交由 → 写完
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-02 09:00"),
		Reason: "纸质材料要领导手写签字", ReasonAt: progTime("2026-12-08 10:00"), ConfirmedAt: progTime("2026-12-09 09:00"), ConfirmedBy: "pm"}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	u = findUnit(t, p, key)
	if !u.Done || u.Days != 6 {
		t.Fatalf("已确认应完成且用了 6 天: %+v", u)
	}
}

// 整体交付:项目交给某位 BH 管理后,主负责 PM 手上的单元(还没交由的节点、实施方式与线上化方案)也归这位 BH
func TestProgressManagerMine(t *testing.T) {
	pr, in := progFixture()
	in.ManagerID = "bh"
	in.Caps = caps{Manager: true}
	in.MeID = "bh"
	p := computeProgress(pr, actor{ID: "bh", JobRole: RoleHandler}, in)
	u := findUnit(t, p, "node:offline:m:2:n1")
	if !u.Mine || u.Action != "write" {
		t.Fatalf("交付的 BH 看 PM 手上的单元应是去写: %+v", u)
	}
	// 同样归他的还有实施方式与线上化方案
	if p.Mine != 3 {
		t.Fatalf("交付的 BH 应看到 3 个自己的单元,得到 %d", p.Mine)
	}
	// 交付记录指向的人不在了(loadProgressInput 校验成员时会清掉):不视作自己的事
	in.ManagerID = ""
	p = computeProgress(pr, actor{ID: "bh", JobRole: RoleHandler}, in)
	u = findUnit(t, p, "node:offline:m:2:n1")
	if u.Mine || u.Action != "" {
		t.Fatalf("没有交付时 BH 不该被标成负责人: %+v", u)
	}
}

// ---- 「没动静」的门槛(ceil(预期天数 / 2)) ----

func TestProgressStallThreshold(t *testing.T) {
	if stallThreshold(10) != 5 || stallThreshold(11) != 6 || stallThreshold(1) != 1 {
		t.Fatalf("门槛计算不符")
	}
	pr, in := progFixture()
	// 最近一次进展在 4 天前:还不到 5 天的门槛,该写的仍是 todo
	in.LastProgress = progTime("2026-12-06 09:00")
	p := computeProgress(pr, actor{ID: "pm"}, in)
	if u := findUnit(t, p, "node:offline:m:2:n1"); u.State != ProgTodo {
		t.Fatalf("4 天不应算没动静: %+v", u)
	}
	if p.StalledDays != 4 || p.State != ProgOK {
		t.Fatalf("项目级: stalled=%d state=%s", p.StalledDays, p.State)
	}
	// 5 天前:到了门槛,该写的单元变 stall,项目级也是 stall
	in.LastProgress = progTime("2026-12-05 09:00")
	p = computeProgress(pr, actor{ID: "pm"}, in)
	u := findUnit(t, p, "node:offline:m:2:n1")
	if u.State != ProgStall || p.State != ProgStall {
		t.Fatalf("5 天应算没动静: unit=%+v state=%s", u, p.State)
	}
	// 已经交出去在等的单元不参与「没动静」:只剩这一条在等时,项目级按 wait 说
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-02 09:00"), Impl: ImplHQ, Plan: "影像化归档"}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if u := findUnit(t, p, "node:offline:m:2:n1"); u.State != ProgWait {
		t.Fatalf("在等的单元不应变 stall: %+v", u)
	}
	if p.State != ProgWait || p.Reason != "在等 王经办" {
		t.Fatalf("只在等别人时项目级应为 wait: %s %s", p.State, p.Reason)
	}
	// 没有任何进展事件时,从阶段进入算起
	pr, in = progFixture()
	in.LastProgress = nil
	if p := computeProgress(pr, actor{ID: "pm"}, in); p.StalledDays != 9 { // 12-10 - 12-01
		t.Fatalf("无进展事件应从阶段进入算: %d", p.StalledDays)
	}
}

// ---- 项目级优先级:late > block > stall > wait > ok ----

func TestProgressProjectPriority(t *testing.T) {
	// 只有一个未写的单元、最近进展刚发生:一切顺利
	pr, in := progFixture()
	in.LastProgress = progTime("2026-12-10 08:00")
	p := computeProgress(pr, actor{ID: "pm"}, in)
	if p.State != ProgOK || p.Reason != "一切顺利" {
		t.Fatalf("刚有进展应为顺利: %s %s", p.State, p.Reason)
	}

	// 卡住的工作项 → block
	pr, in = progItemFixture()
	in.Items = append(in.Items, &WorkItem{ID: "i2", Title: "接口联调", StageSeq: 2, Status: ItemBlocked,
		AssigneeID: "bh", DueDate: "2026-12-20", UpdatedAt: *progTime("2026-12-05 09:00")})
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if p.State != ProgBlock || p.Reason != "有 1 件事卡住了" {
		t.Fatalf("阻塞应为 block: %s %s", p.State, p.Reason)
	}

	// 过截止日的材料 → late,压过 block
	pr, in = progItemFixture()
	in.Items[0].DueDate = "2026-12-08"
	in.Items = append(in.Items, &WorkItem{ID: "i2", Title: "接口联调", StageSeq: 2, Status: ItemBlocked,
		AssigneeID: "bh", UpdatedAt: *progTime("2026-12-05 09:00")})
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if p.State != ProgLate || !strings.Contains(p.Reason, "已经晚了") {
		t.Fatalf("超期应压过阻塞: %s %s", p.State, p.Reason)
	}

	// 没动静且还有没做完的 → stall
	pr, in = progFixture()
	in.LastProgress = progTime("2026-12-02 09:00")
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if p.State != ProgStall || p.Reason != "8 天没动了，还差 3 件事" {
		t.Fatalf("没动静应为 stall: %s %s", p.State, p.Reason)
	}

	// 只在等别人 → wait
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-08 09:00")}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if p.State != ProgWait || p.Reason != "在等 王经办" {
		t.Fatalf("在等别人应为 wait: %s %s", p.State, p.Reason)
	}

	// 全部完成 → ok
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{Reason: "纸质材料要领导手写签字", ReasonAt: progTime("2026-12-08 10:00")}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if p.State != ProgOK || p.Reason != "一切顺利" || p.Done != 1 {
		t.Fatalf("写完应顺利: %s %s done=%d", p.State, p.Reason, p.Done)
	}

	// 搁置、取消、完成、等指派 PM:一律 ok
	pr, in = progFixture()
	in.LastProgress = progTime("2026-12-02 09:00")
	for _, status := range []string{ProjOnHold, ProjCancelled, ProjDone} {
		pr.Status = status
		if p := computeProgress(pr, actor{ID: "pm"}, in); p.State != ProgOK {
			t.Fatalf("status=%s 应一律 ok: %s", status, p.State)
		}
	}
	pr.Status = ProjActive
	in.HasPM = false
	if p := computeProgress(pr, actor{ID: "pm"}, in); p.State != ProgOK {
		t.Fatalf("等指派 PM 应 ok: %s", p.State)
	}
}

// ---- 一句话文案 ----

func TestProgressReasonPhrases(t *testing.T) {
	// 在等两个人:报两个名字
	pr, in := progFixture()
	in.AsIs = []Step{{ID: "n1", Name: "纸质归档", Mode: "offline"}, {ID: "n2", Name: "用印登记", Mode: "offline"}}
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-08 09:00")}
	in.Plans["m:2:n2"] = NodePlan{AssigneeID: "bh2", AssignedAt: progTime("2026-12-08 09:00")}
	p := computeProgress(pr, actor{ID: "pm"}, in)
	if p.Reason != "在等 王经办、赵经办" {
		t.Fatalf("两个名字: %s", p.Reason)
	}
	// 在等三个人:只说人数
	in.AsIs = append(in.AsIs, Step{ID: "n3", Name: "归档三", Mode: "offline"})
	in.Plans["m:2:n3"] = NodePlan{AssigneeID: "pm", AssignedAt: progTime("2026-12-08 09:00")}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if p.Reason != "在等 3 个人" {
		t.Fatalf("三个名字: %s", p.Reason)
	}
}

// ---- 排序与摘要 ----

func TestProgressUnitOrdering(t *testing.T) {
	pr, in := progFixture()
	// 承接阶段:一个 late(交由过截止日)、一个 wait、一个 done,加上没写的实施方式与线上化方案
	in.AsIs = []Step{{ID: "n1", Name: "节点一", Mode: "offline"}, {ID: "n2", Name: "节点二", Mode: "offline"}, {ID: "n3", Name: "节点三", Mode: "offline"}}
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-01 09:00"), DueDate: "2026-12-05"}
	in.Plans["m:2:n2"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-08 09:00")}
	in.Plans["m:2:n3"] = NodePlan{Reason: "写完了", ReasonAt: progTime("2026-12-05 09:00")}
	p := computeProgress(pr, actor{ID: "pm"}, in)
	states := []string{}
	for _, u := range p.Units {
		states = append(states, u.State)
	}
	want := []string{ProgLate, ProgWait, ProgTodo, ProgTodo, ProgDone}
	if len(states) != len(want) {
		t.Fatalf("单元数不符: %v (%+v)", states, p.Units)
	}
	for i := range want {
		if states[i] != want[i] {
			t.Fatalf("排序不符: got %v want %v", states, want)
		}
	}
	if p.Units[0].Kind != "node" || p.Units[0].State != ProgLate {
		t.Fatalf("最前面的应是超期的节点: %+v", p.Units[0])
	}
	// 工作项:阻塞的排在未写的必交付物前面
	pr, in = progItemFixture()
	in.Items[0].DueDate = "2026-12-20"
	in.Items = append(in.Items, &WorkItem{ID: "i2", Title: "接口联调", StageSeq: 2, Status: ItemBlocked, AssigneeID: "bh", UpdatedAt: *progTime("2026-12-05 09:00")})
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if len(p.Units) != 2 || p.Units[0].State != ProgBlock || p.Units[1].State != ProgTodo {
		t.Fatalf("工作项排序不符: %+v", p.Units)
	}
	// Units 永远非 nil
	pr, in = progFixture()
	pr.Status = ProjDone
	if p := computeProgress(pr, actor{ID: "pm"}, in); p.Units == nil {
		t.Fatalf("Units 永远不应是 nil")
	}
}

func TestProgressBriefAndFilter(t *testing.T) {
	pr, in := progFixture()
	in.Plans["m:2:n1"] = NodePlan{AssigneeID: "bh", AssignedAt: progTime("2026-12-05 09:00")}
	p := computeProgress(pr, actor{ID: "pm"}, in)
	b := p.brief()
	if b.State != p.State || b.Reason != p.Reason || b.StalledDays != p.StalledDays || b.Waiting != p.Waiting ||
		b.WaitDays != p.WaitDays || b.LateDays != p.LateDays || b.Todo != p.Todo || b.Mine != p.Mine || b.Done != p.Done {
		t.Fatalf("摘要与完整版不一致: %+v vs %+v", b, p)
	}
	if b.WaitDays != 5 {
		t.Fatalf("waitDays 应取在等单元里的最大天数: %d", b.WaitDays)
	}

	// 筛选:attention = stall + late + block;ledger_overdue 看台账摘要
	over := &LedgerSummary{Overdue2: 1}
	clean := &LedgerSummary{Total: 3, Done: 3}
	for _, x := range []struct {
		state string
		want  string
		lg    *LedgerSummary
		ok    bool
	}{
		{"late", "late", nil, true}, {"late", "attention", nil, true}, {"block", "attention", nil, true}, {"stall", "attention", nil, true},
		{"wait", "attention", nil, false}, {"ok", "attention", nil, false},
		{"wait", "wait", nil, true}, {"ok", "ok", nil, true}, {"late", "ok", nil, false}, {"stall", "stall", nil, true},
		{"ok", "ledger_overdue", over, true}, {"ok", "ledger_overdue", clean, false}, {"ok", "ledger_overdue", nil, false},
	} {
		if progressFilterMatch(x.state, x.want, x.lg) != x.ok {
			t.Fatalf("筛选 %s=%s 应为 %v", x.want, x.state, x.ok)
		}
	}
}

// ---- 日期小工具 ----

func TestProgressDateHelpers(t *testing.T) {
	if d := daysPastDate(progNow, "2026-12-08"); d != 2 {
		t.Fatalf("12-10 距 12-08 应为 2 天: %d", d)
	}
	if d := daysPastDate(progNow, "2026-12-10"); d != 0 {
		t.Fatalf("当天为 0: %d", d)
	}
	if d := daysPastDate(progNow, "2026-12-11"); d != 0 {
		t.Fatalf("未到截止日不为正: %d", d)
	}
	if d := daysPastDate(progNow, ""); d != -1 {
		t.Fatalf("空截止日应返回 -1: %d", d)
	}
	if d := daysPastDate(progNow, "2026-13-40"); d != -1 {
		t.Fatalf("非法日期应返回 -1: %d", d)
	}
	if d := daysBetween(progTime("2026-12-02 09:00"), progTime("2026-12-08 10:00")); d != 6 {
		t.Fatalf("用了几天应为 6: %d", d)
	}
	if d := daysBetween(nil, progTime("2026-12-08 10:00")); d != 0 {
		t.Fatalf("缺起点应为 0: %d", d)
	}
}

// ---- 协助 / 终审 / 评审 / 实施方式与线上化方案单元 ----

func TestProgressOtherUnits(t *testing.T) {
	// CTO 协助:已申请、没人加入 → wait,owner 置空但显示首席技术官,标题带事项(截断 20 字)
	pr, in := progFixture()
	pr.CtoSupport = json.RawMessage(`{"status":"requested","reason":"电子档案合规性与商旅平台接口能力需要预判","requestedAt":"2026-12-08T09:00:00Z"}`)
	in.Now = time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC)
	p := computeProgress(pr, actor{ID: "pm"}, in)
	u := findUnit(t, p, "support")
	if u.State != ProgWait || u.OwnerID != "" || u.OwnerName != "首席技术官" || u.Days != 2 {
		t.Fatalf("协助单元不符: %+v", u)
	}
	if !strings.HasPrefix(u.Title, "协助请求：电子档案合规性与商旅平台接口能") {
		t.Fatalf("协助标题应带事项: %q", u.Title)
	}
	if p.State != ProgWait {
		t.Fatalf("等 CTO 时项目级应为 wait: %s", p.State)
	}

	// 等 PMO 终审(数据上阶段仍在评审中):PMO 本人看 mine
	pr, in = progFixture()
	pr.FinalStatus = FinalPending
	in.Stage.Status = StageInReview
	in.Caps = caps{PMO: true}
	in.MeID = "pmo"
	p = computeProgress(pr, actor{ID: "pmo", JobRole: RoleViewer}, in)
	u = findUnit(t, p, "final")
	if u.State != ProgWait || u.OwnerName != "项目管理办公室" || u.Title != "等项目管理办公室终审" || !u.Mine || u.Action != "view" {
		t.Fatalf("终审单元不符: %+v", u)
	}

	// 非承接阶段:经办关卡的评审单元
	pr, in = progItemFixture()
	in.Review = &GateReview{StageSeq: 2, Status: ReviewPending, ReviewerRole: RoleHandler, SubmittedAt: *progTime("2026-12-08 09:00")}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if u := findUnit(t, p, "review"); u.OwnerName != "业务经办" || u.Title != "等业务经办评审" || u.Days != 2 {
		t.Fatalf("经办关卡的评审单元不符: %+v", u)
	}

	// 实施方式与线上化方案:没有问题节点时两条都完成
	pr, in = progFixture()
	in.AsIs = nil
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if u := findUnit(t, p, "impl"); !u.Done {
		t.Fatalf("没有问题节点时实施方式应完成: %+v", u)
	}
	if u := findUnit(t, p, "summary"); !u.Done {
		t.Fatalf("没有问题节点时线上化方案应完成: %+v", u)
	}
	// 有问题节点但没写线上化方案:todo,该主负责 PM 写
	pr, in = progFixture()
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if u := findUnit(t, p, "summary"); u.State != ProgTodo || u.OwnerID != "pm" || u.Title != "线上化方案" || !u.Mine {
		t.Fatalf("线上化方案没写应为 todo: %+v", u)
	}
	// 每个问题节点都写了线上化方案:完成(与实施方式一样按节点判断,补充说明不在单元里)
	pr, in = progFixture()
	in.Plans["m:2:n1"] = NodePlan{Plan: "影像化归档"}
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if u := findUnit(t, p, "summary"); !u.Done {
		t.Fatalf("线上化方案写了应完成: %+v", u)
	}
	// 有问题节点但没选实施方式:todo
	pr, in = progFixture()
	p = computeProgress(pr, actor{ID: "pm"}, in)
	if u := findUnit(t, p, "impl"); u.State != ProgTodo || u.OwnerID != "pm" {
		t.Fatalf("实施方式应为 todo: %+v", u)
	}
}

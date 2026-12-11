package main

import (
	"fmt"
	"slices"
	"strings"
	"time"
)

// Handler 表示线下经办方：部门 + 涉及人员
type Handler struct {
	Department string   `json:"department"`
	Staff      []string `json:"staff"`
}

// SubStep 会签方内部的子步骤（会签内部可能存在多步），
// 与主步骤同样采集线上/线下属性
type SubStep struct {
	ID      string      `json:"id"`
	Name    string      `json:"name"`
	Mode    string      `json:"mode"` // online | offline（旧数据缺省按 online）
	Online  OnlineInfo  `json:"online"`
	Offline OfflineInfo `json:"offline"`
}

// Party 会签方：部门 + 涉及人员 + 分支内部子步骤（各方并行、内部顺序执行）
type Party struct {
	ID         string    `json:"id"`
	Department string    `json:"department"`
	Staff      []string  `json:"staff"`
	SubSteps   []SubStep `json:"subSteps"`
}

// OnlineInfo 线上处理属性：系统名称、是否支持移动端（必选，nil=未选择）；
// DataInteroperable 与前一线上节点的系统是否数据互通——
// 仅当相邻两线上节点系统名称不同时必填（nil=未填写）；
// 上一步为会签时，比较对象是各方最后一个子步骤的系统（见 countersignExitSystems）
type OnlineInfo struct {
	SystemName        string `json:"systemName"`
	MobileSupported   *bool  `json:"mobileSupported"`
	DataInteroperable *bool  `json:"dataInteroperable"`
}

// OfflineInfo 线下处理属性：涉及文件名称、经办部门及人员
type OfflineInfo struct {
	Documents []string  `json:"documents"`
	Handlers  []Handler `json:"handlers"`
}

// WaitFor 前置会签依赖：当前步骤需等待指定会签步骤（可选：仅某个会签方）通过后方可执行
type WaitFor struct {
	StepID  string `json:"stepId"`  // 依赖的会签步骤 ID（须为更早的会签步骤）
	PartyID string `json:"partyId"` // 可选：仅等待该会签方分支；空 = 整个会签全部通过
}

// Step 的 kind 取值。缺省或 "step" 是普通步骤（存量数据都没有 kind，读出与写回语义不变），
// "decision" 是判断节点；其余取值按普通步骤处理
const (
	StepKindStep     = "step"     // 普通步骤
	StepKindDecision = "decision" // 判断节点
)

// 判断节点的规模上限
const (
	minDecisionOptions     = 2  // 情况数下限：少于两个分支谈不上「判断」
	maxDecisionOptions     = 8  // 情况数上限
	maxDecisionBranchSteps = 50 // 单个情况里的步骤数上限
)

// DecisionOption 判断节点的一个「情况」：该情况成立时流程改走 Steps 里的分支步骤，
// Steps 为空表示该情况下直接走判断节点后面的主线
type DecisionOption struct {
	ID    string `json:"id"`
	Label string `json:"label"` // 情况名，同一判断节点内不重复
	Steps []Step `json:"steps"` // 只能是普通步骤（线上/线下属性照旧），不允许嵌套判断、会签与前置依赖
}

// Step 流程中的单个步骤，支持会签（多方并行签署、内部可含多步）；
// Kind 为 "decision" 时是判断节点：只保留问题（Name）与情况（Options）
type Step struct {
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	Mode        string           `json:"mode"` // online | offline
	Countersign bool             `json:"countersign"`
	Online      OnlineInfo       `json:"online"`
	Offline     OfflineInfo      `json:"offline"`
	Parties     []Party          `json:"parties"` // 会签方列表
	WaitFor     *WaitFor         `json:"waitFor"` // 前置会签依赖（可选）
	Remark      string           `json:"remark"`
	Kind        string           `json:"kind,omitempty"`    // 缺省 / step = 普通步骤；decision = 判断节点
	Options     []DecisionOption `json:"options,omitempty"` // 判断节点的「情况」列表
}

// isDecision 步骤是否为判断节点
func isDecision(s Step) bool { return s.Kind == StepKindDecision }

// Process 一次收集到的完整流程
type Process struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
	Applicant   string    `json:"applicant"`
	Steps       []Step    `json:"steps"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`

	// ---- 跟进体系(docs/followup-plan.md)----
	FollowStatus string `json:"followStatus"`           // analyzing|unassigned|following|review|done|shelved
	AssigneeID   string `json:"assigneeId,omitempty"`   // users.id
	AssigneeName string `json:"assigneeName,omitempty"` // join users.username
	DueDate      string `json:"dueDate,omitempty"`      // YYYY-MM-DD
	Stage        int    `json:"stage"`                  // 0..5 改造阶段
	Analysis     []byte `json:"analysis,omitempty"`     // 需求分析结论 JSON
}

// FollowEvent 跟进动态(不可变追加,驱动时间线)
type FollowEvent struct {
	ID        string    `json:"id"`
	ProcessID string    `json:"processId"`
	ActorID   string    `json:"actorId"` // 用户名(会话侧标识)
	ActorName string    `json:"actorName"`
	Kind      string    `json:"kind"` // analyzed|assigned|status|stage|edited_form|edited_chart
	Detail    []byte    `json:"detail,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// SystemOption 管理员维护的线上系统库条目（前台表单下拉选择）
type SystemOption struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	CreatedAt time.Time `json:"createdAt"`
}

// User 注册用户：首个注册用户自动成为管理员，其后为普通成员。
// Role 是系统角色(只管系统管理);JobRole 是全局岗位,显示名一律用英文缩写:CTO、PM 项目经理、
// BH 业务经办、TH 科技经办、PMO 项目管理办公室(显示名见 jobRoleLabel)。
type User struct {
	ID           string `json:"id"`
	Username     string `json:"username"`
	PasswordHash string `json:"-"`
	Role         string `json:"role"` // admin | member
	DisplayName  string `json:"displayName"`
	Department   string `json:"department"`
	JobRole      string `json:"jobRole"` // cto | pm | handler(BH) | dev(TH) | viewer(PMO)
	// 管理员建号（密码由管理员设定）后为 true：首次登录必须先改密码，改完自动清除
	MustChangePassword bool      `json:"mustChangePassword"`
	CreatedAt          time.Time `json:"createdAt"`
}

// countBranchSteps 判断节点各情况里的步骤总数(指标、诊断与步骤上限都要把它算进去)
func countBranchSteps(steps []Step) int {
	n := 0
	for _, s := range steps {
		if isDecision(s) {
			for _, opt := range s.Options {
				n += len(opt.Steps)
			}
		}
	}
	return n
}

// hasDecision 流程里是否含判断节点。只有含判断节点的流程才做全局 ID 查重:
// 旧格式数据(没有 kind)历史上允许 ID 为空或重复(诊断按位置兜底),不做此要求,存量原样可存
func hasDecision(steps []Step) bool {
	for _, s := range steps {
		if isDecision(s) {
			return true
		}
	}
	return false
}

// validateProcess 校验流程数据，返回中文错误信息供前端展示。
// 普通步骤沿用逐条报错;判断节点(含其分支内步骤)的问题收集起来一次列全,多条以「；」相连
func validateProcess(p *Process) string {
	if p.Name == "" {
		return "流程名称不能为空"
	}
	if len(p.Steps) == 0 {
		return "请至少添加一个流程步骤"
	}
	// 数量上限(防 1MB 内的结构滥用);判断节点分支内的步骤一并计入
	if n := len(p.Steps) + countBranchSteps(p.Steps); n > 200 {
		return "流程步骤过多(上限 200)"
	}
	if l := len([]rune(p.Name)); l > 200 {
		return "流程名称过长"
	}
	if l := len([]rune(p.Description)); l > 2000 {
		return "流程说明过长"
	}
	var problems []string
	seen := map[string]bool{} // 含判断节点时登记全部主步骤 ID,情况与分支内步骤的 ID 也要跟它查重
	if hasDecision(p.Steps) {
		for i, s := range p.Steps {
			if isDecision(s) {
				continue
			}
			id := strings.TrimSpace(s.ID)
			if id == "" {
				continue
			}
			if seen[id] {
				problems = append(problems, "第 "+itoa(i+1)+" 步的步骤 ID「"+id+"」重复")
				continue
			}
			seen[id] = true
		}
	}
	for i, s := range p.Steps {
		n := i + 1
		if isDecision(s) {
			problems = append(problems, validateDecisionStep(i, s, seen)...)
			continue
		}
		if l := len([]rune(s.Name)); l > 200 {
			return fmt.Sprintf("第 %d 步名称过长", n)
		}
		if len(s.Offline.Documents) > 100 {
			return fmt.Sprintf("第 %d 步涉及文件过多(上限 100)", n)
		}
		if len(s.Parties) > 50 {
			return fmt.Sprintf("第 %d 步会签方过多(上限 50)", n)
		}
		for _, pt := range s.Parties {
			if len(pt.SubSteps) > 100 {
				return fmt.Sprintf("第 %d 步会签方「%s」子步骤过多", n, pt.Department)
			}
		}
		if s.Name == "" {
			return "第 " + itoa(n) + " 步的步骤名称不能为空"
		}
		if s.Countersign {
			// 会签步骤：线上/线下属性下沉到每个内部子步骤，主级不再校验
			if !hasParty(s.Parties) {
				return "第 " + itoa(n) + " 步开启了会签，请至少添加一个会签部门及人员"
			}
			if msg := validateSubSteps(n, s.Parties); msg != "" {
				return msg
			}
		} else {
			switch s.Mode {
			case "online":
				if s.Online.SystemName == "" {
					return "第 " + itoa(n) + " 步为线上处理，请填写承载该步骤的系统名称"
				}
				if s.Online.MobileSupported == nil {
					return "第 " + itoa(n) + " 步为线上处理，请选择是否支持移动端"
				}
				if i > 0 {
					prev := p.Steps[i-1]
					if s.Online.DataInteroperable == nil {
						if !prev.Countersign && prev.Mode == "online" && prev.Online.SystemName != s.Online.SystemName {
							return "第 " + itoa(n) + " 步与上一步均为线上且系统不同（" + prev.Online.SystemName + " → " + s.Online.SystemName + "），请选择两系统是否数据互通"
						}
						// 上一步为会签:各方交接出来的系统(见 countersignExitSystems)任一与本步骤不同,同样必填
						if prev.Countersign {
							if sys := countersignExitSystems(prev.Parties, s.Online.SystemName); len(sys) > 0 {
								return "第 " + itoa(n) + " 步与上一步（会签）均为线上且系统不同（" + strings.Join(sys, "、") + " → " + s.Online.SystemName + "），请选择两系统是否数据互通"
							}
						}
					}
				}
			case "offline":
				if !hasHandler(s.Offline.Handlers) {
					return "第 " + itoa(n) + " 步为线下处理，请至少填写一个经办部门及人员"
				}
			default:
				return "第 " + itoa(n) + " 步的处理方式无效（应为 online 或 offline）"
			}
		}
		if w := s.WaitFor; w != nil {
			if w.StepID == "" {
				return "第 " + itoa(n) + " 步的前置会签依赖不完整"
			}
			if w.StepID == s.ID || !isBefore(p.Steps, s.ID, w.StepID) {
				return "第 " + itoa(n) + " 步的前置会签依赖只能指向其之前的会签步骤"
			}
			dep, ok := lookupStep(p.Steps, w.StepID)
			if !ok {
				return "第 " + itoa(n) + " 步的前置会签依赖指向的步骤不存在"
			}
			if !dep.Countersign {
				return "第 " + itoa(n) + " 步的前置依赖「" + dep.Name + "」不是会签步骤"
			}
			if w.PartyID != "" && !hasPartyID(dep.Parties, w.PartyID) {
				return "第 " + itoa(n) + " 步的前置会签依赖指向的会签方不存在"
			}
		}
	}
	// 判断节点的问题一次列全
	if len(problems) > 0 {
		return strings.Join(problems, "；")
	}
	return ""
}

// validateDecisionStep 校验一个判断节点与其所有情况(含分支内步骤),返回全部问题(不提前返回)。
// 节点名称为空或超长时用「第 N 步的判断节点」称呼,免得把异常名称拼进报错;
// seen 登记并查重整个流程的 ID(主步骤、判断节点、情况、分支内步骤共用一张表)
func validateDecisionStep(i int, s Step, seen map[string]bool) []string {
	var out []string
	who := "判断节点「" + s.Name + "」"
	if l := len([]rune(s.Name)); l > 200 {
		who = "第 " + itoa(i+1) + " 步的判断节点"
		out = append(out, who+"名称过长")
	} else if strings.TrimSpace(s.Name) == "" {
		who = "第 " + itoa(i+1) + " 步的判断节点"
		out = append(out, who+"的名称不能为空")
	}
	if id := strings.TrimSpace(s.ID); id != "" {
		if seen[id] {
			out = append(out, "第 "+itoa(i+1)+" 步的判断节点 ID「"+id+"」重复")
		} else {
			seen[id] = true
		}
	}
	if i == 0 {
		out = append(out, "流程要以一个具体步骤开始，第一步不能是判断节点")
	}
	if len(s.Options) < minDecisionOptions {
		out = append(out, who+"至少要有 "+itoa(minDecisionOptions)+" 个情况")
	}
	if len(s.Options) > maxDecisionOptions {
		out = append(out, who+"的情况最多 "+itoa(maxDecisionOptions)+" 个")
	}
	labels := map[string]bool{}
	for j := range s.Options {
		opt := &s.Options[j]
		label := strings.TrimSpace(opt.Label)
		at := who + "的情况「" + label + "」" // 情况的称呼;没填名称时退回按序号
		if label == "" {
			at = who + "的第 " + itoa(j+1) + " 个情况"
			out = append(out, at+"没有填写名称")
		} else if labels[label] {
			out = append(out, who+"存在重名的情况「"+label+"」")
		} else if l := len([]rune(label)); l > 200 {
			out = append(out, at+"的名称过长")
		}
		labels[label] = true
		if id := strings.TrimSpace(opt.ID); id != "" {
			if seen[id] {
				out = append(out, at+"的 ID「"+id+"」重复")
			} else {
				seen[id] = true
			}
		}
		if len(opt.Steps) > maxDecisionBranchSteps {
			out = append(out, at+"里的步骤过多(上限 "+itoa(maxDecisionBranchSteps)+")")
		}
		for k := range opt.Steps {
			bs := opt.Steps[k]
			where := at + "里的步骤"
			if nm := strings.TrimSpace(bs.Name); nm != "" {
				where += "「" + nm + "」"
			}
			out = append(out, validateBranchStep(at, where, opt.Steps, k, seen)...)
		}
	}
	return out
}

// validateBranchStep 校验判断节点情况里的一个分支步骤:只能是普通步骤(线上/线下属性照旧完整校验,
// 分支内相邻线上步骤的系统互通规则与主线一致),不允许嵌套判断节点、会签与前置会签依赖
func validateBranchStep(at, where string, branch []Step, k int, seen map[string]bool) []string {
	s := branch[k]
	var out []string
	if isDecision(s) {
		return []string{at + "里不允许再嵌套判断节点「" + strings.TrimSpace(s.Name) + "」"}
	}
	if l := len([]rune(s.Name)); l > 200 {
		out = append(out, where+"名称过长")
	}
	if strings.TrimSpace(s.Name) == "" {
		out = append(out, at+"里有步骤没有填写名称")
	}
	if id := strings.TrimSpace(s.ID); id != "" {
		if seen[id] {
			out = append(out, where+"的 ID「"+id+"」重复")
		} else {
			seen[id] = true
		}
	}
	if s.Countersign || len(s.Parties) > 0 {
		out = append(out, where+"不允许会签")
	}
	if s.WaitFor != nil {
		out = append(out, where+"不允许设置前置会签依赖")
	}
	if len(s.Offline.Documents) > 100 {
		out = append(out, where+"涉及文件过多(上限 100)")
	}
	switch s.Mode {
	case "online":
		if s.Online.SystemName == "" {
			out = append(out, where+"为线上处理，请填写承载该步骤的系统名称")
		}
		if s.Online.MobileSupported == nil {
			out = append(out, where+"为线上处理，请选择是否支持移动端")
		}
		if k > 0 {
			prev := branch[k-1]
			if s.Online.DataInteroperable == nil && !prev.Countersign && prev.Mode == "online" &&
				prev.Online.SystemName != s.Online.SystemName {
				out = append(out, where+"与上一步均为线上且系统不同（"+prev.Online.SystemName+" → "+s.Online.SystemName+"），请选择两系统是否数据互通")
			}
		}
	case "offline":
		if !hasHandler(s.Offline.Handlers) {
			out = append(out, where+"为线下处理，请至少填写一个经办部门及人员")
		}
	default:
		out = append(out, where+"的处理方式无效（应为 online 或 offline）")
	}
	return out
}

func lookupStep(steps []Step, id string) (Step, bool) {
	for _, s := range steps {
		if s.ID == id {
			return s, true
		}
	}
	return Step{}, false
}

// countersignExitSystems 会签交接给下一步的线上系统:每一方取其最后一个子步骤
// (sanitize 已清理空名子步骤),为线上且系统与 next 不同才计入;按会签方顺序去重。
// 返回非空 = 下一步(线上)须填写与这些系统的数据互通情况。
func countersignExitSystems(parties []Party, next string) []string {
	out := make([]string, 0, len(parties))
	for _, pt := range parties {
		if len(pt.SubSteps) == 0 {
			continue
		}
		last := pt.SubSteps[len(pt.SubSteps)-1]
		if last.Mode != "online" || last.Online.SystemName == "" || last.Online.SystemName == next {
			continue
		}
		if !slices.Contains(out, last.Online.SystemName) {
			out = append(out, last.Online.SystemName)
		}
	}
	return out
}

// validateSubSteps 校验会签方内部子步骤的线上/线下属性（与主步骤规则一致）。
// 系统互通以清理后的相邻子步骤为基准（即上一个已命名子步骤）
func validateSubSteps(n int, parties []Party) string {
	for j, party := range parties {
		who := party.Department
		if who == "" {
			who = "会签方" + itoa(j+1)
		}
		for k, sub := range party.SubSteps {
			if sub.Name == "" {
				continue
			}
			switch sub.Mode {
			case "online":
				if sub.Online.SystemName == "" {
					return "第 " + itoa(n) + " 步「" + who + "」的子步骤「" + sub.Name + "」为线上处理，请填写系统名称"
				}
				if sub.Online.MobileSupported == nil {
					return "第 " + itoa(n) + " 步「" + who + "」的子步骤「" + sub.Name + "」为线上处理，请选择是否支持移动端"
				}
				if k > 0 {
					prev := party.SubSteps[k-1]
					if prev.Mode == "online" && prev.Online.SystemName != sub.Online.SystemName && sub.Online.DataInteroperable == nil {
						return "第 " + itoa(n) + " 步「" + who + "」的子步骤「" + prev.Name + " → " + sub.Name + "」系统不同，请选择两系统是否数据互通"
					}
				}
			case "offline":
				if !hasHandler(sub.Offline.Handlers) {
					return "第 " + itoa(n) + " 步「" + who + "」的子步骤「" + sub.Name + "」为线下处理，请至少填写一个经办部门及人员"
				}
			default:
				return "第 " + itoa(n) + " 步「" + who + "」的子步骤「" + sub.Name + "」的处理方式无效"
			}
		}
	}
	return ""
}

func hasPartyID(ps []Party, id string) bool {
	for _, p := range ps {
		if p.ID == id {
			return true
		}
	}
	return false
}

// isBefore 校验依赖步骤是否位于当前步骤之前（禁止向前依赖/自依赖）
func isBefore(steps []Step, curID, depID string) bool {
	for _, s := range steps {
		if s.ID == depID {
			return true
		}
		if s.ID == curID {
			return false
		}
	}
	return false
}

// hasHandler 判断线下经办列表中是否存在至少一条有效记录（部门或人员非空）
func hasHandler(hs []Handler) bool {
	for _, h := range hs {
		if h.Department != "" || len(nonEmpty(h.Staff)) > 0 {
			return true
		}
	}
	return false
}

// hasParty 判断会签方列表中是否存在至少一方（部门或人员非空）
func hasParty(ps []Party) bool {
	for _, p := range ps {
		if p.Department != "" || len(nonEmpty(p.Staff)) > 0 {
			return true
		}
	}
	return false
}

func nonEmpty(ss []string) []string {
	out := make([]string, 0, len(ss))
	for _, s := range ss {
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}

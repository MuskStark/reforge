package main

import (
	"context"
	"database/sql"
	"encoding/csv"
	"fmt"
	"os"
	"regexp"
	"sort"

	"golang.org/x/crypto/bcrypt"
)

// map-test-users 子命令:把本机副本库里的每个真实用户原地换成一个专属的假账号(2026-12-28 用户要求,
// 用生产数据的只读导出在本机做准生产测试时,不让真实账号可登录,同时保留项目成员、负责人、谁提交等关系)。
//
// 与 seed-test-users 同一套保险(密码是公开的,仓库公开,所以只能用于本机与测试环境):
//   - 不会在服务启动时自动执行,只在这个子命令下跑;
//   - 必须显式带环境变量 FLOW_MAP_TEST_USERS=1;
//   - 数据库主机必须是本机回环地址(127.0.0.1 / localhost / ::1),生产库在容器网络里,直接拒绝;
//   - 映射表里含真实姓名,必须显式用 FLOW_USER_MAP_OUT 指定 CSV 落盘路径,不给就拒绝。
//
// 做法:对每个还没映射过的用户原地 UPDATE、不改 id(members / created_by / 评审人 / 通知收件人等
// 全部按 users.id 引用,原地改账号后这些关系一个都不用动,也不会断):username 换成按岗位加序号的
// 假账号(如 test-pm-01),display_name 换成「测试+岗位中文名+序号」,department 统一「测试」,
// 密码统一 Test_123456 且不强制改密;role / job_role / created_at / id 一律不动。
// 流程名、申报人、项目动态与通知文案里的姓名是文本字段,按约定保持真实,不在这里处理。
// 整个映射在一个事务里,任何一步失败全部回滚;映射表在提交之后才写。
// 会话与登录限流都在内存里(auth.go 的 sessionStore、security.go 的 rateLimiter),库里没有
// 会话表,所以没有旧登录态可清;副本库的后端服务要重启(或映射后再启动)让内存里的旧会话全部消失。

// mappedUsernameRe 已映射账号的用户名模式:test- 前缀 + 组名 + 两位序号(超过 99 人时序号自然变三位)
var mappedUsernameRe = regexp.MustCompile(`^test-(admin|cto|pm|bh|th|pmo|none)-[0-9]{2,}$`)

// mapTestGroups 假账号的分组:系统角色是 admin 的归 admin 组,其余按岗位归组,无岗位(且非 admin)归 none 组。
// 中文名与项目里通知文案的叫法一致(项目经理 / 业务经办 / 科技经办 / 首席技术官 / 项目管理办公室)。
var mapTestGroups = []struct {
	key    string // 分组键(也是输出里的组名)
	prefix string // 用户名前缀,序号另加
	cn     string // 岗位中文名,拼进显示名
}{
	{"admin", "test-admin", "管理员"},
	{"cto", "test-cto", "首席技术官"},
	{"pm", "test-pm", "项目经理"},
	{"handler", "test-bh", "业务经办"},
	{"dev", "test-th", "科技经办"},
	{"viewer", "test-pmo", "项目管理办公室"},
	{"none", "test-none", "提交人"},
}

// mapTestGroupOf 一个用户归哪个组:admin 角色优先于岗位(admin 可以兼任何岗位,但假账号按管理员算)
func mapTestGroupOf(role, jobRole string) string {
	if role == "admin" {
		return "admin"
	}
	switch jobRole {
	case RoleCTO:
		return "cto"
	case RolePM:
		return "pm"
	case RoleHandler:
		return "handler"
	case RoleDev:
		return "dev"
	case RoleViewer:
		return "viewer"
	}
	// 已知六种岗位之外(含空)一律按无岗位的纯提交人处理;岗位本身不动,不影响权限
	return "none"
}

// isMappedTestUser 判断一个账号是否已经是映射出来的测试账号(或 seed 的固定测试账号):
// 部门是「测试」且用户名符合映射模式,或用户名就是那 7 个固定 seed 账号(它们部门也是「测试」,
// 用户名不带序号)。这两个条件都只有本命令与 seed 命令才会一起造成,真实用户不会同时命中
// (用户自助改资料能改部门,但改不出 test-pm-01 这样的用户名),所以作为幂等判据是稳的。
func isMappedTestUser(username, department string) bool {
	if department != "测试" {
		return false
	}
	if mappedUsernameRe.MatchString(username) {
		return true
	}
	for _, u := range seedTestUserList() {
		if u.username == username {
			return true
		}
	}
	return false
}

// mapUserRow users 表里的一行(映射要用的字段)
type mapUserRow struct {
	id          string
	username    string
	role        string
	displayName string
	department  string
	jobRole     string
	createdAt   sql.NullTime
	// 映射结果(运行中填)
	group          string
	newUsername    string
	newDisplayName string
}

// runMapTestUsers 执行映射,返回进程退出码。
// 序号规则:每组内按 created_at, id 排序从 01 起编号;目标用户名已被别人占用时跳到下一个号,
// 保证不撞 username 的 UNIQUE 约束——同一个库上重复执行,结果完全一致(已映射的整组跳过)。
func runMapTestUsers(dsn string) int {
	if os.Getenv("FLOW_MAP_TEST_USERS") != "1" {
		fmt.Fprintln(os.Stderr, "已拒绝:映射只用于本机副本库,请显式设置 FLOW_MAP_TEST_USERS=1")
		return 2
	}
	outPath := os.Getenv("FLOW_USER_MAP_OUT")
	if outPath == "" {
		fmt.Fprintln(os.Stderr, "已拒绝:映射表含真实姓名,请用 FLOW_USER_MAP_OUT 显式指定 CSV 落盘路径(不要放进仓库)")
		return 2
	}
	if dsn == "" {
		dsn = "postgres://flow:flow@127.0.0.1:5432/flow?sslmode=disable"
	}
	if !loopbackHost(dsn) {
		fmt.Fprintln(os.Stderr, "已拒绝:数据库不在本机(需回环地址)。映射会改掉真实账号的密码,不能对生产库执行")
		return 2
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		fmt.Fprintln(os.Stderr, "打开数据库失败:", err)
		return 1
	}
	defer db.Close()
	ctx := context.Background()

	rows, err := db.QueryContext(ctx, `SELECT id, username, role, display_name, department, job_role, created_at FROM users ORDER BY created_at, id`)
	if err != nil {
		fmt.Fprintln(os.Stderr, "读取用户失败:", err)
		return 1
	}
	var users []*mapUserRow
	for rows.Next() {
		u := &mapUserRow{}
		if err := rows.Scan(&u.id, &u.username, &u.role, &u.displayName, &u.department, &u.jobRole, &u.createdAt); err != nil {
			rows.Close()
			fmt.Fprintln(os.Stderr, "读取用户失败:", err)
			return 1
		}
		users = append(users, u)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		fmt.Fprintln(os.Stderr, "读取用户失败:", err)
		return 1
	}

	// 占用表:当前库里的全部用户名。待映射用户自己的旧用户名在它被改掉之后虽然空出来,
	// 也不复用——否则两条 UPDATE 之间可能短暂撞 UNIQUE(先改的拿到了后改的人的旧名字)。
	occupied := make(map[string]bool, len(users))
	for _, u := range users {
		occupied[u.username] = true
	}

	// 分组并定序号。已在映射判据里的(seed 账号 + 已映射账号)整组跳过,重跑结果不变。
	byGroup := make(map[string][]*mapUserRow, len(mapTestGroups))
	for _, u := range users {
		if isMappedTestUser(u.username, u.department) {
			continue
		}
		u.group = mapTestGroupOf(u.role, u.jobRole)
		byGroup[u.group] = append(byGroup[u.group], u)
	}
	counts := map[string]int{}
	total := 0
	for _, g := range mapTestGroups {
		members := byGroup[g.key]
		// 每组内按 created_at, id 排序:同库重复执行编号一致(建号先后即测试账号的序号)
		sort.Slice(members, func(i, j int) bool {
			if members[i].createdAt.Valid && members[j].createdAt.Valid && !members[i].createdAt.Time.Equal(members[j].createdAt.Time) {
				return members[i].createdAt.Time.Before(members[j].createdAt.Time)
			}
			return members[i].id < members[j].id
		})
		next := 1
		for _, m := range members {
			var cand string
			for {
				cand = fmt.Sprintf("%s-%02d", g.prefix, next)
				// 自己已叫这个名字(没带「测试」部门的存量撞名)就不再挪号,原用户名保留
				if cand != m.username && occupied[cand] {
					next++
					continue
				}
				break
			}
			m.newUsername = cand
			m.newDisplayName = "测试" + g.cn + fmt.Sprintf("%02d", next)
			occupied[cand] = true
			next++
			counts[g.key]++
			total++
		}
	}

	hash, err := bcrypt.GenerateFromPassword([]byte(seedTestUsersPassword), bcrypt.DefaultCost)
	if err != nil {
		fmt.Fprintln(os.Stderr, "生成密码失败:", err)
		return 1
	}

	// 全部映射在一个事务里:任何一条失败就整体回滚,库里一个账号都不会被改到一半
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		fmt.Fprintln(os.Stderr, "开启事务失败:", err)
		return 1
	}
	for _, u := range users {
		if u.newUsername == "" {
			continue // 跳过的(seed 与已映射)
		}
		if _, err := tx.ExecContext(ctx, `UPDATE users SET username = $2, display_name = $3,
			department = '测试', password_hash = $4, must_change_password = FALSE WHERE id = $1`,
			u.id, u.newUsername, u.newDisplayName, string(hash)); err != nil {
			_ = tx.Rollback()
			fmt.Fprintf(os.Stderr, "改写用户 %s 失败(已全部回滚): %v\n", u.id, err)
			return 1
		}
	}
	if err := tx.Commit(); err != nil {
		fmt.Fprintln(os.Stderr, "提交失败:", err)
		return 1
	}

	// 提交之后再写映射表:含真实姓名,只落操作者显式指定的路径,绝不进 stdout / 日志。
	// 一个都没映射(重跑)时不写文件——否则会把上一次的映射表覆盖成只剩表头,原姓名就找不回来了
	if total == 0 {
		fmt.Printf("没有需要映射的账号;映射表未改动:%s\n", outPath)
		return 0
	}
	if err := writeUserMapCSV(outPath, users); err != nil {
		fmt.Fprintln(os.Stderr, "映射表写入失败(账号已改完,请补一份映射表或回滚重导副本):", err)
		return 1
	}

	for _, g := range mapTestGroups {
		if counts[g.key] > 0 {
			fmt.Printf("%s(%s): %d 人\n", g.key, g.cn, counts[g.key])
		}
	}
	fmt.Printf("完成:%d 个账号已映射,密码统一 %s(仅限本机与测试环境);映射表:%s\n", total, seedTestUsersPassword, outPath)
	return 0
}

// writeUserMapCSV 写映射表(UTF-8 带 BOM,Excel 直接打开不乱码):原用户名/原姓名/部门/岗位 → 测试账号/测试姓名
func writeUserMapCSV(path string, users []*mapUserRow) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write([]byte{0xEF, 0xBB, 0xBF}); err != nil {
		return err
	}
	w := csv.NewWriter(f)
	if err := w.Write([]string{"原用户名", "原姓名", "原部门", "原岗位", "测试账号", "测试姓名"}); err != nil {
		return err
	}
	for _, u := range users {
		if u.newUsername == "" {
			continue
		}
		if err := w.Write([]string{u.username, u.displayName, u.department, u.jobRole, u.newUsername, u.newDisplayName}); err != nil {
			return err
		}
	}
	w.Flush()
	return w.Error()
}

package main

import (
	"bytes"
	"encoding/csv"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// ---- 两道保险(不连库,与 seed 的守卫用例同一写法)----

func TestMapTestUsersGuards(t *testing.T) {
	t.Setenv("FLOW_MAP_TEST_USERS", "")
	t.Setenv("FLOW_USER_MAP_OUT", "")
	if code := runMapTestUsers("postgres://flow:flow@127.0.0.1:1/flow?sslmode=disable"); code != 2 {
		t.Fatalf("没带 FLOW_MAP_TEST_USERS 应退出码 2,得到 %d", code)
	}
	t.Setenv("FLOW_MAP_TEST_USERS", "1")
	// 映射表落盘路径是硬性要求:路径含真实姓名,必须由操作者显式指定
	if code := runMapTestUsers("postgres://flow:flow@127.0.0.1:1/flow?sslmode=disable"); code != 2 {
		t.Fatalf("缺 FLOW_USER_MAP_OUT 应退出码 2,得到 %d", code)
	}
	if code := runMapTestUsers("postgres://flow:flow@flow-prod-postgres:5432/flow"); code != 2 {
		t.Fatalf("数据库不在本机应退出码 2,得到 %d", code)
	}
}

// ---- 分组与幂等判据的纯单元 ----

func TestMapTestGroupOf(t *testing.T) {
	if got := mapTestGroupOf("admin", RolePM); got != "admin" {
		t.Fatalf("admin 角色应优先归管理员组,得到 %q", got)
	}
	for job, want := range map[string]string{
		RoleCTO: "cto", RolePM: "pm", RoleHandler: "handler", RoleDev: "dev", RoleViewer: "viewer", RoleNone: "none", "weird": "none",
	} {
		if got := mapTestGroupOf("member", job); got != want {
			t.Fatalf("jobRole %q 应归 %s 组,得到 %q", job, want, got)
		}
	}
}

func TestIsMappedTestUser(t *testing.T) {
	yes := [][2]string{
		{"test-pm-01", "测试"}, {"test-none-12", "测试"}, {"test-admin-01", "测试"},
		{"test-admin", "测试"}, {"test-pmo", "测试"}, // seed 的 7 个固定账号也算「已处理」
	}
	no := [][2]string{
		{"lisi", "业务一部"}, {"test-pm-01", "业务一部"}, // 用户名撞了模式但部门不是「测试」:是真实用户,要映射
		{"test-pm", "业务一部"}, {"lisi", "测试"}, // 部门是「测试」但用户名不是模式也不是 seed:仍要映射
	}
	for _, u := range yes {
		if !isMappedTestUser(u[0], u[1]) {
			t.Errorf("%s/%s 应判为已映射", u[0], u[1])
		}
	}
	for _, u := range no {
		if isMappedTestUser(u[0], u[1]) {
			t.Errorf("%s/%s 不应判为已映射", u[0], u[1])
		}
	}
}

// ---- 连库用例 ----

// insertMapUser 直接按 SQL 建一个"真实用户",created_at 可控(序号按它排)
func insertMapUser(t *testing.T, st *postgresStore, id, username, displayName, role, jobRole, department string, createdAt time.Time) {
	t.Helper()
	hash, err := bcrypt.GenerateFromPassword([]byte("Orig_pass123"), bcrypt.DefaultCost)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Exec(`INSERT INTO users (id, username, password_hash, role, display_name, department, job_role, must_change_password, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)`,
		id, username, string(hash), role, displayName, department, jobRole, createdAt); err != nil {
		t.Fatalf("建用户 %s 失败: %v", username, err)
	}
}

// usersSnapshot 全表快照:id → 各字段拼串,用于重跑前后逐字节比对
func usersSnapshot(t *testing.T, st *postgresStore) map[string]string {
	t.Helper()
	rows, err := st.db.Query(`SELECT id, username, password_hash, role, display_name, department, job_role, must_change_password, created_at FROM users ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, un, ph, role, dn, dept, job string
		var must bool
		var at time.Time
		if err := rows.Scan(&id, &un, &ph, &role, &dn, &dept, &job, &must, &at); err != nil {
			t.Fatal(err)
		}
		out[id] = strings.Join([]string{un, ph, role, dn, dept, job}, "|") + "|" + at.Format(time.RFC3339Nano)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// runMapWithStdout 设好环境变量跑一次映射,返回退出码与 stdout(stdout 里不允许出现真实姓名)
func runMapWithStdout(t *testing.T, dsn, outPath string) (int, string) {
	t.Helper()
	t.Setenv("FLOW_MAP_TEST_USERS", "1")
	t.Setenv("FLOW_USER_MAP_OUT", outPath)
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = w
	var buf bytes.Buffer
	done := make(chan struct{})
	go func() { io.Copy(&buf, r); close(done) }()
	code := runMapTestUsers(dsn)
	w.Close()
	os.Stdout = old
	<-done
	r.Close()
	return code, buf.String()
}

func requireTestDB(t *testing.T) (*env, string) {
	t.Helper()
	e := newTestEnv(t)
	return e, os.Getenv("TEST_DATABASE_URL")
}

func TestMapTestUsersMapsRealUsers(t *testing.T) {
	e, dsn := requireTestDB(t)
	base := time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC)

	// seed 的 7 个固定账号(部门也是「测试」),映射前后都不许动
	for _, u := range seedTestUserList() {
		insertMapUser(t, e.st, "test-user-"+strings.TrimPrefix(u.username, "test-"), u.username, u.name, u.role, u.jobRole, "测试", base.Add(-time.Hour))
	}
	// 真实用户:两位 PM(李四建号早,拿 01)、一位 BH、一位无岗位提交人、一位兼任 BH 岗位的管理员
	insertMapUser(t, e.st, "u-lisi", "lisi", "李四", "member", RolePM, "业务一部", base)
	insertMapUser(t, e.st, "u-zhangsan", "zhangsan", "张三", "member", RolePM, "业务一部", base.Add(24*time.Hour))
	insertMapUser(t, e.st, "u-wangwu", "wangwu", "王五", "member", RoleHandler, "业务二部", base.Add(48*time.Hour))
	insertMapUser(t, e.st, "u-zhaoliu", "zhaoliu", "赵六", "member", RoleNone, "市场部", base.Add(72*time.Hour))
	insertMapUser(t, e.st, "u-adminq", "adminq", "管理甲", "admin", RoleHandler, "信息科技部", base.Add(96*time.Hour))

	// 一条指向张三的站内通知:映射不改 id,这条引用必须仍指向同一个人
	if _, err := e.st.db.Exec(`INSERT INTO notifications (id, user_id, kind, project_id, item_id, review_id, title, dedupe_key, created_at)
		VALUES ('n-1', 'u-zhangsan', 'project_created', '', '', '', '标题', 'k-1', now())`); err != nil {
		t.Fatalf("建通知失败: %v", err)
	}

	outPath := filepath.Join(t.TempDir(), "user-map.csv")
	code, out := runMapWithStdout(t, dsn, outPath)
	if code != 0 {
		t.Fatalf("映射应成功,得到退出码 %d", code)
	}

	// stdout:只有组人数、合计与路径,不出现任何真实姓名 / 原用户名
	for _, want := range []string{"pm(项目经理): 2 人", "handler(业务经办): 1 人", "none(提交人): 1 人", "admin(管理员): 1 人", outPath} {
		if !strings.Contains(out, want) {
			t.Errorf("stdout 缺少 %q:\n%s", want, out)
		}
	}
	for _, secret := range []string{"李四", "张三", "王五", "赵六", "管理甲", "lisi", "zhangsan", "wangwu", "zhaoliu", "adminq", "业务一部"} {
		if strings.Contains(out, secret) {
			t.Errorf("stdout 泄露了真实信息 %q:\n%s", secret, out)
		}
	}

	// 逐个核对:用户名 / 显示名 / 部门 / 密码符合规格;id、岗位、系统角色、建号时间不变;不再强制改密
	type expect struct {
		id, oldUsername, newUsername, newDisplayName, role, jobRole string
		createdAt                                                   time.Time
	}
	expects := []expect{
		{"u-lisi", "lisi", "test-pm-01", "测试项目经理01", "member", RolePM, base},
		{"u-zhangsan", "zhangsan", "test-pm-02", "测试项目经理02", "member", RolePM, base.Add(24 * time.Hour)},
		{"u-wangwu", "wangwu", "test-bh-01", "测试业务经办01", "member", RoleHandler, base.Add(48 * time.Hour)},
		{"u-zhaoliu", "zhaoliu", "test-none-01", "测试提交人01", "member", RoleNone, base.Add(72 * time.Hour)},
		{"u-adminq", "adminq", "test-admin-01", "测试管理员01", "admin", RoleHandler, base.Add(96 * time.Hour)},
	}
	for _, x := range expects {
		var un, ph, role, dn, dept, job string
		var must bool
		var at time.Time
		if err := e.st.db.QueryRow(`SELECT username, password_hash, role, display_name, department, job_role, must_change_password, created_at
			FROM users WHERE id = $1`, x.id).Scan(&un, &ph, &role, &dn, &dept, &job, &must, &at); err != nil {
			t.Fatalf("读 %s 失败: %v", x.id, err)
		}
		if un != x.newUsername {
			t.Errorf("%s(%s) 用户名应为 %s,得到 %s", x.id, x.oldUsername, x.newUsername, un)
		}
		if dn != x.newDisplayName {
			t.Errorf("%s 显示名应为 %s,得到 %s", x.id, x.newDisplayName, dn)
		}
		if dept != "测试" {
			t.Errorf("%s 部门应为「测试」,得到 %q", x.id, dept)
		}
		if role != x.role || job != x.jobRole {
			t.Errorf("%s 系统角色/岗位应保持 %s/%s,得到 %s/%s", x.id, x.role, x.jobRole, role, job)
		}
		if must {
			t.Errorf("%s 不应再强制改密", x.id)
		}
		if !at.Equal(x.createdAt) {
			t.Errorf("%s 建号时间不应被改:期望 %v,得到 %v", x.id, x.createdAt, at)
		}
		if err := bcrypt.CompareHashAndPassword([]byte(ph), []byte(seedTestUsersPassword)); err != nil {
			t.Errorf("%s 新密码应能以 %s 登录: %v", x.id, seedTestUsersPassword, err)
		}
	}

	// seed 的 7 个固定账号原封不动:用户名、显示名还是原值
	for _, u := range seedTestUserList() {
		id := "test-user-" + strings.TrimPrefix(u.username, "test-")
		var un, dn, dept string
		if err := e.st.db.QueryRow(`SELECT username, display_name, department FROM users WHERE id = $1`, id).Scan(&un, &dn, &dept); err != nil {
			t.Fatalf("seed 账号 %s 丢失: %v", u.username, err)
		}
		if un != u.username || dn != u.name || dept != "测试" {
			t.Errorf("seed 账号 %s 不应被映射改动:现在是 %s/%s/%s", u.username, un, dn, dept)
		}
	}

	// 引用不断:通知外键仍指向同一个人(现在是 test-pm-02)
	var who string
	if err := e.st.db.QueryRow(`SELECT u.username FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.id = 'n-1'`).Scan(&who); err != nil {
		t.Fatalf("按外键找通知收件人失败: %v", err)
	}
	if who != "test-pm-02" {
		t.Errorf("张三的通知引用应仍指向本人(映射后是 test-pm-02),得到 %s", who)
	}

	// 映射表:UTF-8 BOM + 表头 + 5 行,内容与库里的改动一致
	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("读映射表失败: %v", err)
	}
	if !strings.HasPrefix(string(raw), "\xEF\xBB\xBF") {
		t.Error("映射表应带 UTF-8 BOM(Excel 直开不乱码)")
	}
	recs, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(string(raw), "\xEF\xBB\xBF"))).ReadAll()
	if err != nil {
		t.Fatalf("映射表不是合法 CSV: %v", err)
	}
	if len(recs) != 6 {
		t.Fatalf("映射表应为表头+5 行,得到 %d 行", len(recs))
	}
	want := [][]string{
		{"原用户名", "原姓名", "原部门", "原岗位", "测试账号", "测试姓名"},
		{"lisi", "李四", "业务一部", RolePM, "test-pm-01", "测试项目经理01"},
		{"zhangsan", "张三", "业务一部", RolePM, "test-pm-02", "测试项目经理02"},
		{"wangwu", "王五", "业务二部", RoleHandler, "test-bh-01", "测试业务经办01"},
		{"zhaoliu", "赵六", "市场部", RoleNone, "test-none-01", "测试提交人01"},
		{"adminq", "管理甲", "信息科技部", RoleHandler, "test-admin-01", "测试管理员01"},
	}
	for i, row := range want {
		if strings.Join(recs[i], "|") != strings.Join(row, "|") {
			t.Errorf("映射表第 %d 行应为 %v,得到 %v", i+1, row, recs[i])
		}
	}

	// ---- 幂等:重跑一个都不映射,库与第一次的结果完全一致 ----
	afterFirst := usersSnapshot(t, e.st)
	// 重跑用同一个映射表路径:一个都没映射时不得动文件,否则上一次的映射表会被覆盖成只剩表头
	before, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("读第一份映射表失败: %v", err)
	}
	code2, out2 := runMapWithStdout(t, dsn, outPath)
	if code2 != 0 {
		t.Fatalf("重跑应成功,得到退出码 %d", code2)
	}
	if !strings.Contains(out2, "没有需要映射的账号") || strings.Contains(out2, "完成:0 个账号已映射") {
		t.Errorf("重跑不应再映射任何人,也不应重写映射表:\n%s", out2)
	}
	afterSecond := usersSnapshot(t, e.st)
	for id, snap := range afterFirst {
		if afterSecond[id] != snap {
			t.Errorf("重跑改动了用户 %s:\n第一次 %s\n第二次 %s", id, snap, afterSecond[id])
		}
	}
	if after, err := os.ReadFile(outPath); err != nil || !bytes.Equal(before, after) {
		t.Errorf("重跑不应改动映射表(原姓名找不回来),err=%v", err)
	}
	// 指向一个新路径、没有可映射的人:不创建文件
	fresh := filepath.Join(t.TempDir(), "user-map-fresh.csv")
	if code, _ := runMapWithStdout(t, dsn, fresh); code != 0 {
		t.Fatalf("重跑指向新路径应成功,得到退出码 %d", code)
	}
	if _, err := os.Stat(fresh); !os.IsNotExist(err) {
		t.Errorf("没有可映射的人时不应创建映射表文件,err=%v", err)
	}
}

// 重名边界:某位真实用户的用户名恰好就是要生成的假账号(test-pm-01),不能撞 UNIQUE 约束
func TestMapTestUsersNameCollision(t *testing.T) {
	e, dsn := requireTestDB(t)
	base := time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC)
	insertMapUser(t, e.st, "u-alice", "alice", "张阿丽", "member", RolePM, "业务一部", base)
	// 一位真实用户恰好叫 test-pm-01(部门还没被改成「测试」,所以不算已映射)
	insertMapUser(t, e.st, "u-clash", "test-pm-01", "钱重名", "member", RolePM, "业务一部", base.Add(24*time.Hour))

	outPath := filepath.Join(t.TempDir(), "user-map.csv")
	code, _ := runMapWithStdout(t, dsn, outPath)
	if code != 0 {
		t.Fatalf("重名时也应成功挪号完成映射,得到退出码 %d", code)
	}
	// 排在前面的 alice 拿不到被占用的 01,顺延到 02;clash 排在后面,顺着计数器拿到 03
	// (序号只向前不回头,谁的建号时间早谁拿前面的号,与旧用户名是否像测试账号无关)
	for _, x := range [][3]string{{"u-alice", "test-pm-02", "测试项目经理02"}, {"u-clash", "test-pm-03", "测试项目经理03"}} {
		var un, dn, dept string
		if err := e.st.db.QueryRow(`SELECT username, display_name, department FROM users WHERE id = $1`, x[0]).Scan(&un, &dn, &dept); err != nil {
			t.Fatal(err)
		}
		if un != x[1] || dn != x[2] || dept != "测试" {
			t.Errorf("%s 应为 %s/%s/测试,得到 %s/%s/%s", x[0], x[1], x[2], un, dn, dept)
		}
	}
	// 重跑:两人的用户名都符合已映射判据,不再改动
	code2, out2 := runMapWithStdout(t, dsn, filepath.Join(t.TempDir(), "user-map-2.csv"))
	if code2 != 0 || !strings.Contains(out2, "没有需要映射的账号") {
		t.Fatalf("重名场景重跑应不再映射,退出码 %d:\n%s", code2, out2)
	}
}

package main

import (
	"context"
	"database/sql"
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"

	"golang.org/x/crypto/bcrypt"
)

// seed-test-users 子命令:在本机 / 测试库里建一组固定的测试账号(2026-12-28 用户要求,为了每次测试稳定)。
//
// 这组账号的用户名与密码写在仓库里,仓库是公开的,所以只能用于本机与测试环境:
//   - 不会在服务启动时自动执行,只在这个子命令下跑;
//   - 必须显式带环境变量 FLOW_SEED_TEST_USERS=1;
//   - 数据库主机必须是本机回环地址(127.0.0.1 / localhost / ::1),生产库在容器网络里,直接拒绝。
//
// 账号按岗位各一个,幂等:重复执行只把密码、岗位、显示名改回固定值,不改 id;已有的同名账号照样被改写
// (所以别在存了真实用户的库上对同名的真实账号跑——用户名都带 test- 前缀就是为了避开这种重名)。

const seedTestUsersPassword = "Test_123456"

type seedTestUser struct {
	username string
	role     string // 系统角色:admin | member
	jobRole  string // 岗位
	name     string // 显示名,虚构
	note     string
}

func seedTestUserList() []seedTestUser {
	return []seedTestUser{
		{"test-admin", "admin", RoleNone, "测试管理员", "系统角色是管理员,没有岗位(不当流程节点的经办人)"},
		{"test-pmo", "member", RoleViewer, "测试PMO甲", "项目管理办公室岗位:做初析、指派、最终确认"},
		{"test-cto", "member", RoleCTO, "测试CTO甲", "首席技术官岗位:评估技术可行性、评估通过进推进"},
		{"test-pm", "member", RolePM, "测试PM甲", "项目经理岗位:被指派后核实流程、写初步分析"},
		{"test-bh", "member", RoleHandler, "测试BH甲", "业务经办岗位:项目成员,可被整体交付代管"},
		{"test-th", "member", RoleDev, "测试TH甲", "科技经办岗位:项目成员,承接实施方案"},
		{"test-none", "member", RoleNone, "测试提交人", "无岗位:只能填收集表、只看自己提交的需求"},
	}
}

func seedTestUsersTable() string {
	return `CREATE TABLE IF NOT EXISTS users (
	id            TEXT PRIMARY KEY,
	username      TEXT NOT NULL UNIQUE,
	password_hash TEXT NOT NULL,
	role          TEXT NOT NULL DEFAULT 'member',
	display_name  TEXT NOT NULL DEFAULT '',
	department    TEXT NOT NULL DEFAULT '',
	job_role      TEXT NOT NULL DEFAULT 'handler',
	must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
	created_at    TIMESTAMPTZ NOT NULL
);`
}

// loopbackHost 连接串里的主机是不是本机回环地址(主机名 localhost 也算)。
func loopbackHost(dsn string) bool {
	u, err := url.Parse(dsn)
	if err != nil || u.Host == "" {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// runSeedTestUsers 建测试账号,返回进程退出码。
func runSeedTestUsers(dsn string) int {
	if os.Getenv("FLOW_SEED_TEST_USERS") != "1" {
		fmt.Fprintln(os.Stderr, "已拒绝:测试账号只用于本机与测试环境,请显式设置 FLOW_SEED_TEST_USERS=1")
		return 2
	}
	if dsn == "" {
		dsn = "postgres://flow:flow@127.0.0.1:5432/flow?sslmode=disable"
	}
	if !loopbackHost(dsn) {
		fmt.Fprintln(os.Stderr, "已拒绝:数据库不在本机(需回环地址)。测试账号的密码是公开的,不能建到生产库上")
		return 2
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		fmt.Fprintln(os.Stderr, "打开数据库失败:", err)
		return 1
	}
	defer db.Close()
	ctx := context.Background()
	if _, err := db.ExecContext(ctx, seedTestUsersTable()); err != nil {
		fmt.Fprintln(os.Stderr, "建表失败:", err)
		return 1
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(seedTestUsersPassword), bcrypt.DefaultCost)
	if err != nil {
		fmt.Fprintln(os.Stderr, "生成密码失败:", err)
		return 1
	}
	for _, u := range seedTestUserList() {
		if _, err := db.ExecContext(ctx, `INSERT INTO users (id, username, password_hash, role, display_name, department, job_role, must_change_password, created_at)
			VALUES ($1, $2, $3, $4, $5, '测试', $6, FALSE, now())
			ON CONFLICT (username) DO UPDATE SET
				password_hash = EXCLUDED.password_hash, role = EXCLUDED.role, display_name = EXCLUDED.display_name,
				department = EXCLUDED.department, job_role = EXCLUDED.job_role, must_change_password = FALSE`,
			"test-user-"+strings.TrimPrefix(u.username, "test-"), u.username, string(hash), u.role, u.name, u.jobRole); err != nil {
			fmt.Fprintf(os.Stderr, "写入 %s 失败: %v\n", u.username, err)
			return 1
		}
		fmt.Printf("%-11s %s  %s\n", u.username, u.name, u.note)
	}
	fmt.Printf("完成:%d 个测试账号,密码统一 %s(仅限本机与测试环境)\n", len(seedTestUserList()), seedTestUsersPassword)
	return 0
}

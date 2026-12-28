package main

import "testing"

// 测试账号子命令的两道保险:没带环境变量、数据库不在本机,都必须在连库之前拒绝(密码是公开的,仓库公开)
func TestSeedTestUsersGuards(t *testing.T) {
	t.Setenv("FLOW_SEED_TEST_USERS", "")
	if code := runSeedTestUsers("postgres://flow:flow@127.0.0.1:1/flow?sslmode=disable"); code != 2 {
		t.Fatalf("没带 FLOW_SEED_TEST_USERS 应退出码 2,得到 %d", code)
	}
	t.Setenv("FLOW_SEED_TEST_USERS", "1")
	if code := runSeedTestUsers("postgres://flow:flow@flow-prod-postgres:5432/flow"); code != 2 {
		t.Fatalf("数据库不在本机应退出码 2,得到 %d", code)
	}
}

func TestLoopbackHost(t *testing.T) {
	ok := []string{
		"postgres://flow:flow@127.0.0.1:5432/flow?sslmode=disable",
		"postgres://flow:flow@localhost:5432/flow",
		"postgres://flow:flow@[::1]:5432/flow",
	}
	no := []string{
		"", "postgres://flow:flow@flow-prod-postgres:5432/flow", "postgres://u@10.0.0.5:5432/flow",
		"postgres://flow:flow@192.168.1.2/flow", "://bad",
	}
	for _, d := range ok {
		if !loopbackHost(d) {
			t.Errorf("%q 应判为本机", d)
		}
	}
	for _, d := range no {
		if loopbackHost(d) {
			t.Errorf("%q 不应判为本机", d)
		}
	}
}

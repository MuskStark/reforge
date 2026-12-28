package main

import (
	"encoding/json"
	"log"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"
)

const defaultAddr = "127.0.0.1:8080"

// newMux 注册全部路由,并在最外面包一层数据可见性的门(guardVisibility)。
// main 与端到端测试共用,保证测试走的是真实路由表与同一道门。
func newMux(st *postgresStore) http.Handler {
	mux := http.NewServeMux()
	registerAdminRoutes(mux, st)
	registerDefinitionRoutes(mux, st)
	registerProjectRoutes(mux, st)
	registerStageTemplateRoutes(mux, st)
	registerChannelRoutes(mux, st)
	registerIntakeRoutes(mux, st)
	registerLedgerRoutes(mux, st)
	registerBranchRoutes(mux, st)
	registerProgressRoutes(mux, st)
	registerDraftRoutes(mux, st)
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	// 用户认证：注册（首个用户自动成为管理员）/ 登录 / 身份 / 注销 / 注册状态
	mux.HandleFunc("POST /api/auth/register", handleRegister(st))
	mux.HandleFunc("POST /api/auth/login", handleLogin(st))
	mux.HandleFunc("GET /api/auth/status", handleAuthStatus(st))
	mux.HandleFunc("GET /api/auth/me", handleMe(st))
	// 个人信息自助:改显示名与部门、改密码(管理员建号的首次登录必须先走后者)
	mux.HandleFunc("PATCH /api/auth/profile", handleUpdateOwnProfile(st))
	mux.HandleFunc("POST /api/auth/password", handleChangePassword(st))
	mux.HandleFunc("GET /api/users", handleUserDirectory(st))
	mux.HandleFunc("PATCH /api/admin/users/{id}", handleAdminUpdateUser(st))
	// 管理员重置任意用户密码(临时密码,用户下次登录强制改)
	mux.HandleFunc("POST /api/admin/users/{id}/password", handleAdminResetPassword(st))
	mux.HandleFunc("DELETE /api/auth/session", handleLogout)
	// 浏览器与 Next 服务端的日志上报(不要求登录,见 logging.go)
	mux.HandleFunc("POST "+clientLogsPath, handleClientLogs(clientLogLimiter))
	mux.HandleFunc("GET /api/admin/users", handleListUsers(st))
	mux.HandleFunc("POST /api/admin/users", handleAdminCreateUser(st))
	mux.HandleFunc("DELETE /api/admin/users/{id}", handleAdminDeleteUser(st))
	// 公开读收紧为登录可读(数据查看权限);匿名仅保留健康检查与日志上报。
	// 无岗位的纯提交人只看到自己提交的流程
	mux.HandleFunc("GET /api/processes", func(w http.ResponseWriter, r *http.Request) {
		a, ok := currentActor(w, r, st)
		if !ok {
			return
		}
		var (
			list []*Process
			err  error
		)
		if !a.seesAllProjects() {
			list, err = st.ListVisibleTo(a.ID)
		} else {
			list, err = st.List()
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "读取失败: "+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, list)
	})
	mux.HandleFunc("POST /api/processes", func(w http.ResponseWriter, r *http.Request) {
		// 收集表仅登录可填:提交人写进项目的 created_by,登录后可在工作台查看自己需求的推进
		a, ok := currentActor(w, r, st)
		if !ok {
			return
		}
		// F02:提交固定窗口限流(每次尝试计数,20 次/分钟)
		if !submitWindow.allowHit("submit:" + clientIP(r)) {
			writeError(w, http.StatusTooManyRequests, "提交过于频繁,请稍后再试")
			return
		}
		var p Process
		if err := decodeJSON(w, r, &p); err != nil {
			writeError(w, http.StatusBadRequest, "请求数据格式不正确: "+err.Error())
			return
		}
		p.ID = ""
		p.CreatedAt = time.Now()
		p.UpdatedAt = p.CreatedAt
		sanitize(&p)
		if p.Applicant == "" {
			// 申报人留空时记提交账号的显示名;字段仍可改,支持替别人代填
			p.Applicant = a.name()
		}
		if msg := validateProcess(&p); msg != "" {
			writeError(w, http.StatusBadRequest, msg)
			return
		}
		created, err := st.Create(&p)
		if err != nil {
			requestLogger(r).Error("流程保存失败", "err", err)
			writeError(w, http.StatusInternalServerError, "保存失败,请检查输入后重试")
			return
		}
		// 流程一提交即自动立项,进入阶段 1。新流程进来后等谁,看模板:第一个阶段是承接阶段时等 PMO 初级分析与指派;
		// 旧模板(没有承接阶段)仍由管理员指派 PM
		waiting := "新流程「" + created.Name + "」已提交，等待指派项目经理"
		if tpl, terr := loadStageTemplates(r.Context(), st.db); terr == nil && len(tpl) > 0 && tpl[0].Key == keyIntake {
			waiting = "新流程「" + created.Name + "」已提交，等待初级分析与指派项目经理"
		}
		// 新流程提交成功:这个账号填到一半的草稿已经是正式流程了,服务端草稿一并删掉
		// (浏览器本机的那份由页面自己清)
		if derr := clearDraftTx(r.Context(), st.db, a); derr != nil {
			requestLogger(r).Warn("删除服务端草稿失败", "err", derr)
		}
		if pid, perr := st.CreateProjectForProcess(r.Context(), created, a); perr != nil {
			requestLogger(r).Error("自动立项失败(可由启动时的补建兜底)", "process", created.ID, "err", perr)
		} else {
			// 需求承接:新流程知会 PMO。管理员始终知会(系统里还没有 PMO 岗位时由管理员兜底)
			if pmos, aerr := usersWithJobTx(r.Context(), st.db, RoleViewer); aerr == nil {
				_ = notifyManyTx(r.Context(), st.db, userIDs(pmos), "project_created", pid, "", "", waiting, "project_created:"+pid)
			}
			if admins, aerr := usersWithRoleTx(r.Context(), st.db, "admin"); aerr == nil {
				_ = notifyManyTx(r.Context(), st.db, userIDs(admins), "project_created", pid, "", "", waiting, "project_created:"+pid)
			}
		}
		requestLogger(r).Info("新流程提交", "process", created.ID, "steps", len(created.Steps), "user", a.name())
		writeJSON(w, http.StatusCreated, created)
	})
	mux.HandleFunc("GET /api/processes/{id}", func(w http.ResponseWriter, r *http.Request) {
		a, ok := currentActor(w, r, st)
		if !ok {
			return
		}
		// 无岗位的纯提交人只能读自己的提交
		if a.isJobless() {
			by, err := submitterOfProcess(r.Context(), st.db, r.PathValue("id"))
			if err != nil {
				writeError(w, http.StatusInternalServerError, "读取失败: "+err.Error())
				return
			}
			if by != a.ID {
				writeError(w, http.StatusNotFound, "流程不存在")
				return
			}
		}
		p, err := st.Get(r.PathValue("id"))
		if err != nil {
			writeError(w, http.StatusInternalServerError, "读取失败: "+err.Error())
			return
		}
		if p == nil {
			writeError(w, http.StatusNotFound, "流程不存在")
			return
		}
		writeJSON(w, http.StatusOK, p)
	})
	// S0 修复:公开删除 → 管理员(此前无鉴权,任何人都可删任意流程)。旧地址,与后台那条共用同一个处理函数
	mux.HandleFunc("DELETE /api/processes/{id}", handleAdminDeleteProcess(st))

	// 数据可见性:按项目 / 流程定义的任何请求,先在这里判一次(见 visibility.go)
	return guardVisibility(http.Handler(mux), st)
}

func main() {
	// 先建日志器并设为默认:之后所有日志(包括包里原有的 log.Printf)都是同一种格式、同一条流
	logger := newLogger()
	slog.SetDefault(logger)

	// 子命令 seed-test-users:只建一组固定的测试账号,不启动服务(见 seed_test_users.go)
	if len(os.Args) > 1 && os.Args[1] == "seed-test-users" {
		os.Exit(runSeedTestUsers(os.Getenv("DATABASE_URL")))
	}
	// 子命令 map-test-users:把本机副本库的真实用户一对一换成专属测试账号,不启动服务(见 map_test_users.go)
	if len(os.Args) > 1 && os.Args[1] == "map-test-users" {
		os.Exit(runMapTestUsers(os.Getenv("DATABASE_URL")))
	}
	if len(os.Args) > 1 {
		log.Fatalf("未知参数 %q:只支持 seed-test-users 与 map-test-users", os.Args[1])
	}

	addr := defaultAddr
	if v := os.Getenv("FLOW_ADDR"); v != "" {
		addr = v
	}
	// 连接串里有口令,只记主机和库名
	dsn := os.Getenv("DATABASE_URL")
	slog.Info("正在启动", "addr", addr, "log_level", logLevel().String(), "log_format", logFormat(), "db", dbTarget(dsn))
	st, err := newStore(dsn)
	if err != nil {
		log.Fatalf("初始化存储失败: %v", err)
	}
	defer st.Close()

	mux := newMux(st)

	// 定时扫描:逾期、评审积压、简报到期;站内通知转发到外部渠道(企业微信 / 钉钉 / 飞书 / 邮件)
	startScheduler(st)
	startChannelDelivery(st)

	slog.Info("ReForge 后端已启动", "addr", addr, "api_prefix", "/api", "store", "PostgreSQL")
	// S5 服务器超时(防 slowloris);中间件链见 logging.go 的 newHandler(访问日志在最外层,记最终状态码)
	srv := &http.Server{
		Addr:    addr,
		Handler: newHandler(mux),
		// net/http 自己报的错(连接异常等)也进同一条日志流
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 14,
	}
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

// stripUnsafe(F05):剥离 NUL 与 C0 控制字符(PostgreSQL JSONB 拒绝 \u0000)
func stripUnsafe(s string) string {
	if !strings.ContainsFunc(s, func(r rune) bool { return r < 0x20 }) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r >= 0x20 {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// sanitize 去除首尾空白、剥离控制字符、过滤空标签/空人员/空依赖，保证落库数据干净
func sanitize(p *Process) {
	p.Name = stripUnsafe(strings.TrimSpace(p.Name))
	p.Description = stripUnsafe(strings.TrimSpace(p.Description))
	p.Applicant = stripUnsafe(strings.TrimSpace(p.Applicant))
	for i := range p.Steps {
		sanitizeStep(&p.Steps[i])
	}
}

// sanitizeStep 清洗单个步骤。普通步骤清洗线上/线下与会签属性;
// 判断节点只保留问题与情况——它自己没有办理方式、会签与前置依赖,这些字段一律清掉,
// 情况与分支内步骤逐个递归清洗(分支里混进的判断节点也照此清洗,由校验负责报错)
func sanitizeStep(s *Step) {
	s.Name = stripUnsafe(strings.TrimSpace(s.Name))
	s.Remark = stripUnsafe(strings.TrimSpace(s.Remark))
	if isDecision(*s) {
		s.Kind = StepKindDecision
		s.Mode, s.Countersign = "", false
		s.Online, s.Offline = OnlineInfo{}, OfflineInfo{}
		s.Parties, s.WaitFor = nil, nil
		for j := range s.Options {
			opt := &s.Options[j]
			opt.ID = strings.TrimSpace(opt.ID)
			opt.Label = stripUnsafe(strings.TrimSpace(opt.Label))
			for k := range opt.Steps {
				sanitizeStep(&opt.Steps[k])
			}
		}
		return
	}
	// 普通步骤:kind 规整为缺省(旧格式语义不变),判断专用字段不保留
	s.Kind = ""
	s.Options = nil
	s.Online.SystemName = stripUnsafe(strings.TrimSpace(s.Online.SystemName))
	s.Offline.Documents = trimAll(s.Offline.Documents)
	s.Offline.Handlers = cleanHandlers(s.Offline.Handlers)
	s.Parties = cleanParties(s.Parties)
	if s.WaitFor != nil {
		s.WaitFor.StepID = strings.TrimSpace(s.WaitFor.StepID)
		s.WaitFor.PartyID = strings.TrimSpace(s.WaitFor.PartyID)
		if s.WaitFor.StepID == "" {
			s.WaitFor = nil
		}
	}
}

func trimAll(ss []string) []string {
	out := make([]string, 0, len(ss))
	for _, s := range ss {
		t := strings.TrimSpace(s)
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

func cleanHandlers(hs []Handler) []Handler {
	out := make([]Handler, 0, len(hs))
	for _, h := range hs {
		h.Department = strings.TrimSpace(h.Department)
		h.Staff = trimAll(h.Staff)
		if h.Department != "" || len(h.Staff) > 0 {
			out = append(out, h)
		}
	}
	return out
}

// cleanParties 清理会签方：去空白、补子步骤缺省值、过滤空子步骤，
// 保留有效方（部门/人员/子步骤任一非空）
func cleanParties(ps []Party) []Party {
	out := make([]Party, 0, len(ps))
	for _, p := range ps {
		p.Department = strings.TrimSpace(p.Department)
		p.Staff = trimAll(p.Staff)
		ss := make([]SubStep, 0, len(p.SubSteps))
		for _, sub := range p.SubSteps {
			sub.Name = strings.TrimSpace(sub.Name)
			if sub.Name == "" {
				continue
			}
			// 旧数据兼容：mode 缺省按线上处理
			if sub.Mode == "" {
				sub.Mode = "online"
			}
			sub.Online.SystemName = strings.TrimSpace(sub.Online.SystemName)
			sub.Offline.Documents = trimAll(sub.Offline.Documents)
			sub.Offline.Handlers = cleanHandlers(sub.Offline.Handlers)
			ss = append(ss, sub)
		}
		p.SubSteps = ss
		if p.Department != "" || len(p.Staff) > 0 || len(ss) > 0 {
			out = append(out, p)
		}
	}
	return out
}

// decodeJSON 解析请求体(S1:限制 1MB,防超大载荷耗尽内存)
func decodeJSON(w http.ResponseWriter, r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

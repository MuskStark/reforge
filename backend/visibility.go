package main

import (
	"context"
	"net/http"
	"regexp"
	"strings"
)

// ---- 数据可见性:谁能看到哪些项目 ----
//
// 2026-12-17 用户定下的规则(此前有岗位的人登录后能看到全部项目,被当成数据泄露):
//   - 管理员、PMO、CTO 看全部;
//   - PM / BH / TH 只看自己是成员的项目,外加自己提交的需求;
//   - 无岗位的纯提交人只看自己提交的需求。
// 监控大屏、进度总览这类全局视图只给看全局的人。
//
// 实现分三层,缺一不可:
//   1. 列表接口按 visibleProjectCond 过滤(列表里不出现);
//   2. guardVisibility 在路由入口统一拦:按项目 / 流程定义的任何读写,不在可见范围内一律 404「项目不存在」
//      (不暴露存在性;各处理器里原有的 caps 校验照旧管「能做什么」);
//   3. 全局视图接口自己判 seesAllProjects。

// seesAllProjects 是否看全部项目:管理员、PMO 岗位、CTO 岗位(岗位是全局的,不需要逐项目添加)
func (a *actor) seesAllProjects() bool { return a.isAdmin() || a.isPMO() || a.isCTO() }

// visibleProjectCond 受限账号能看到的项目(projects 表别名 pr):自己提交的,或自己是成员的。
// ph 是用户 ID 的参数占位符(如 "$1"),调用方按自己查询里的参数顺序给。与 ListVisibleTo 里的流程清单同一口径
func visibleProjectCond(ph string) string {
	return `(pr.created_by = ` + ph + ` OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = pr.id AND m.user_id = ` + ph + `))`
}

// restrictToVisible 给一段 WHERE 条件(不带 WHERE 关键字、参数从 $1 起记)加上可见范围:
// 看全局的人原样返回;受限账号得到「(可见范围) AND (原条件)」,用户 ID 排在原条件之后
func restrictToVisible(a *actor, cond string, args []any) (string, []any) {
	if a.seesAllProjects() {
		return cond, args
	}
	vis := visibleProjectCond("$" + itoa(len(args)+1))
	if strings.TrimSpace(cond) == "" {
		return vis, append(args, a.ID)
	}
	return vis + " AND (" + cond + ")", append(args, a.ID)
}

// seesProjectID 这个人能不能看到这个项目。看不到与不存在对外是同一个答案
func seesProjectID(ctx context.Context, q runner, a *actor, projectID string) (bool, error) {
	if a == nil {
		return false, nil
	}
	if a.seesAllProjects() {
		return true, nil
	}
	// visibleProjectCond 里的参数是 $1(用户 ID),项目 ID 排在它后面
	var ok bool
	err := q.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM projects pr WHERE pr.id = $2 AND (`+visibleProjectCond("$1")+`))`,
		a.ID, projectID).Scan(&ok)
	return ok, err
}

// seesProcessID 这个人能不能看到这条流程定义(流程与项目一一对应,按项目的可见范围算)
func seesProcessID(ctx context.Context, q runner, a *actor, processID string) (bool, error) {
	if a == nil {
		return false, nil
	}
	if a.seesAllProjects() {
		return true, nil
	}
	var ok bool
	err := q.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM projects pr WHERE pr.process_id = $2 AND (`+visibleProjectCond("$1")+`))`,
		a.ID, processID).Scan(&ok)
	return ok, err
}

// guardedPath 按项目 / 流程定义的路径:前缀 + 对应的 id
var guardedPath = regexp.MustCompile(`^/api/(?:projects/([^/]+)|(?:admin/)?processes/([^/]+))(?:/|$)`)

// guardVisibility 路由入口的统一可见性门。没有登录态的请求原样放行,由各处理器回 401;
// 只认会话、不看「首次登录必须改密」,那一步仍由 currentActor 负责
func guardVisibility(next http.Handler, st *postgresStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodOptions || r.URL.Path == "/api/health" {
			next.ServeHTTP(w, r)
			return
		}
		m := guardedPath.FindStringSubmatch(r.URL.Path)
		if m == nil {
			next.ServeHTTP(w, r)
			return
		}
		sd := sessions.get(bearerToken(r))
		if sd == nil {
			next.ServeHTTP(w, r)
			return
		}
		a := &actor{ID: sd.UserID, Username: sd.Username, SysRole: sd.Role}
		if a.ID != "" {
			if u, err := st.GetUserByID(a.ID); err == nil && u != nil {
				a.JobRole = u.JobRole
			}
		}
		var (
			ok  bool
			err error
		)
		if m[1] == "export.csv" { // 固定路径(导出清单),不是项目 ID;导出本身按可见范围出数
			next.ServeHTTP(w, r)
			return
		}
		if m[1] != "" {
			ok, err = seesProjectID(r.Context(), st.db, a, m[1])
		} else {
			ok, err = seesProcessID(r.Context(), st.db, a, m[2])
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "读取失败")
			return
		}
		if !ok {
			writeError(w, http.StatusNotFound, "项目不存在")
			return
		}
		next.ServeHTTP(w, r)
	})
}

package main

// 收集表(录入流程)的服务端草稿(2026-12-10):每个账号在服务器上存一份,换设备、换浏览器也能接着填。
// 浏览器本地另有一份(lib/flow-draft.ts)做断网兜底,两边谁新用谁。
// 草稿是「填到一半」的内容,字段可能还不齐,所以原样存 JSON,只做最基本的形状检查,不走正式流程的校验。

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"time"
)

const draftSchema = `
CREATE TABLE IF NOT EXISTS process_drafts (
  user_key   TEXT PRIMARY KEY,   -- users.id;环境变量引导的管理员没有用户行,记 env-admin
  value      JSONB NOT NULL,     -- 表单内容原样
  updated_at TIMESTAMPTZ NOT NULL
);`

// 一份草稿最多多少步:正常填写远用不到,只防把别的东西往这里塞
const draftMaxSteps = 300

// draftKey 草稿属于谁:有用户行用 ID,没有的(环境变量引导的管理员)固定一个键
func draftKey(a *actor) string {
	if a.ID != "" {
		return a.ID
	}
	return "env-admin"
}

// registerDraftRoutes 收集表草稿的三个接口
func registerDraftRoutes(mux *http.ServeMux, st *postgresStore) {
	mux.HandleFunc("GET /api/me/process-draft", st.handleGetDraft)
	mux.HandleFunc("PUT /api/me/process-draft", st.handlePutDraft)
	mux.HandleFunc("DELETE /api/me/process-draft", st.handleDeleteDraft)
}

// handleGetDraft GET /api/me/process-draft —— 我的草稿;没有时 value 为 null、updatedAt 为空串(永远是对象,前端不用判空)
func (st *postgresStore) handleGetDraft(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, st)
	if !ok {
		return
	}
	var raw []byte
	var at time.Time
	err := st.db.QueryRowContext(r.Context(), `SELECT value, updated_at FROM process_drafts WHERE user_key = $1`, draftKey(a)).Scan(&raw, &at)
	if err == sql.ErrNoRows {
		writeJSON(w, http.StatusOK, map[string]any{"updatedAt": "", "value": nil})
		return
	}
	if err != nil {
		writeErr(w, r, err)
		return
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"updatedAt": at, "value": value})
}

// handlePutDraft PUT /api/me/process-draft {value} —— 整份覆盖
func (st *postgresStore) handlePutDraft(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, st)
	if !ok {
		return
	}
	var body struct {
		Value json.RawMessage `json:"value"`
	}
	if err := decodeJSON(w, r, &body); err != nil || len(body.Value) == 0 {
		writeError(w, http.StatusBadRequest, "请求数据格式不正确")
		return
	}
	if msg := checkDraftShape(body.Value); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	var at time.Time
	if err := st.db.QueryRowContext(r.Context(), `INSERT INTO process_drafts (user_key, value, updated_at)
		VALUES ($1, $2, now()) ON CONFLICT (user_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
		RETURNING updated_at`, draftKey(a), body.Value).Scan(&at); err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"updatedAt": at})
}

// handleDeleteDraft DELETE /api/me/process-draft —— 清空重填、或表单又变回空白时调用
func (st *postgresStore) handleDeleteDraft(w http.ResponseWriter, r *http.Request) {
	a, ok := currentActor(w, r, st)
	if !ok {
		return
	}
	if _, err := st.db.ExecContext(r.Context(), `DELETE FROM process_drafts WHERE user_key = $1`, draftKey(a)); err != nil {
		writeErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// clearDraftTx 提交成功后删掉这个人的草稿:内容已经是正式流程了。失败只记日志,不影响提交
func clearDraftTx(ctx context.Context, q runner, a *actor) error {
	_, err := q.ExecContext(ctx, `DELETE FROM process_drafts WHERE user_key = $1`, draftKey(a))
	return err
}

// checkDraftShape 只看最外层:必须是个对象,步骤是数组且数量合理,文字字段得是文字。
// 判断节点情况里的分支步骤一并计数,免得草稿存得下、提交时却超限
func checkDraftShape(raw []byte) string {
	var v map[string]any
	if err := json.Unmarshal(raw, &v); err != nil || v == nil {
		return "草稿内容不是合法的 JSON 对象"
	}
	for _, k := range []string{"name", "description", "applicant"} {
		if x, ok := v[k]; ok && x != nil {
			if _, isStr := x.(string); !isStr {
				return "草稿里的「" + map[string]string{"name": "流程名称", "description": "流程说明", "applicant": "申报人"}[k] + "」不是文字"
			}
		}
	}
	steps, ok := v["steps"].([]any)
	if !ok {
		return "草稿里没有步骤"
	}
	total := len(steps)
	for _, raw := range steps {
		st, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		opts, ok := st["options"].([]any)
		if !ok {
			continue
		}
		for _, o := range opts {
			if om, ok := o.(map[string]any); ok {
				if bs, ok := om["steps"].([]any); ok {
					total += len(bs)
				}
			}
		}
	}
	if total > draftMaxSteps {
		return "草稿的步骤太多了"
	}
	return ""
}

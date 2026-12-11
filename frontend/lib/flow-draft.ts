import { emptyStep, normalizeDecision, normalizeSubStep, type FlowStep } from "@/lib/types";
import { genId } from "@/lib/utils";

import { authFetch } from "@/lib/auth";

/**
 * 收集表(录入流程)的自动保存草稿:填写途中的内容每隔一会儿存进本机浏览器(localStorage):关页面、刷新、会话过期被送去登录,回来都还在;
 * 提交成功或点「重置」后清掉。每个账号各存一份(键里带用户 ID),30 天没动过就作废。
 * 服务器上另存一份(文件末尾的三个函数),换设备也能接着填;本机这份是断网时的兜底,两边谁新用谁。
 */

const PREFIX = "flow.entry-draft.";
/** 草稿保留多久 */
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 停止输入多久后写盘:边打字边写太频繁 */
export const FLOW_DRAFT_DEBOUNCE_MS = 800;

type ProcessDraft = { name: string; description: string; applicant: string; steps: FlowStep[] };
export type FlowDraftValue = ProcessDraft;
type Stored = { savedAt: number; value: unknown };

const keyOf = (userId: string) => PREFIX + userId;

const str = (x: unknown) => (typeof x === "string" ? x : "");
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const rec = (x: unknown) => (x && typeof x === "object" ? (x as Record<string, unknown>) : {});
const mobile = (x: unknown) => (typeof x === "boolean" ? x : null);

/** 「线上 / 线下」这一组属性 */
function attrs(online: unknown, offline: unknown) {
  const o = rec(online);
  const f = rec(offline);
  return {
    online: { systemName: str(o.systemName), mobileSupported: mobile(o.mobileSupported) },
    offline: {
      documents: list(f.documents).map(String),
      handlers: list(f.handlers).map((h) => ({ department: str(rec(h).department), staff: list(rec(h).staff).map(String) })),
    },
  };
}

/**
 * 把存过的草稿整理成表单能用的样子:应用升级后字段可能变了,缺的补默认值,整步坏的丢掉。
 * 整理不出任何一步就返回 null(当作没有草稿)。
 * 判断节点(kind === "decision")走 normalizeDecision 归一化;没有 kind 的旧草稿按普通步骤处理,语义不变。
 */
export function sanitizeFlowDraft(raw: unknown): ProcessDraft | null {
  const r = rec(raw);
  const steps: FlowStep[] = [];
  for (const s of list(r.steps)) {
    const o = rec(s);
    if (!str(o.id)) continue;
    if (o.kind === "decision") {
      steps.push(
        normalizeDecision({
          id: str(o.id),
          name: str(o.name),
          remark: str(o.remark),
          options: list(o.options).map((rawOpt) => {
            const ro = rec(rawOpt);
            return {
              id: str(ro.id),
              label: str(ro.label),
              // 分支内只留有 id 的步骤;normalizeDecision 会把它们降级为普通步骤(去判断/会签/前置依赖)
              steps: list(ro.steps)
                .filter((x) => str(rec(x).id))
                .map((x) => {
                  const b = rec(x);
                  const branch = emptyStep(str(b.name), str(b.id));
                  branch.mode = b.mode === "offline" ? "offline" : "online";
                  Object.assign(branch, attrs(b.online, b.offline));
                  branch.remark = str(b.remark);
                  return branch;
                }),
            };
          }),
        }),
      );
      continue;
    }
    const base = emptyStep(str(o.name), str(o.id));
    base.mode = o.mode === "offline" ? "offline" : "online";
    base.countersign = o.countersign === true;
    Object.assign(base, attrs(o.online, o.offline));
    base.parties = list(o.parties).map((p) => {
      const pp = rec(p);
      const party = { id: str(pp.id), department: str(pp.department), staff: list(pp.staff).map(String) };
      // 会签方没有 id(老草稿)就现生成一个;子步骤只留有 id 的
      if (!party.id) party.id = genId();
      return { ...party, subSteps: list(pp.subSteps).filter((x) => str(rec(x).id)).map((x) => normalizeSubStep(rec(x))) };
    });
    const w = rec(o.waitFor);
    base.waitFor = str(w.stepId) ? { stepId: str(w.stepId), partyId: str(w.partyId) } : null;
    base.remark = str(o.remark);
    steps.push(base);
  }
  if (!steps.length) return null;
  return { name: str(r.name), description: str(r.description), applicant: str(r.applicant), steps };
}

/** 这张表算不算「填过内容」:申报人会自动带入账号的显示名,不算;只看流程名、说明和步骤 */
export function flowDraftIsEmpty(v: ProcessDraft): boolean {
  if (v.name.trim() || v.description.trim()) return false;
  return v.steps.every((s) => {
    // 判断节点:填过问题名、情况名或加过分支步骤就算有内容
    if (s.kind === "decision") {
      return (
        !s.name.trim() &&
        !s.remark.trim() &&
        (s.options ?? []).every((o) => !o.label.trim() && o.steps.length === 0)
      );
    }
    return (
      !s.name.trim() &&
      !s.remark.trim() &&
      !s.parties.length &&
      !s.online.systemName.trim() &&
      s.online.mobileSupported === null &&
      !s.offline.documents.length &&
      !s.offline.handlers.some((h) => h.department || h.staff.length)
    );
  });
}

/** 取这个账号的草稿;没有、坏了或超过 30 天没动都返回 null */
export function loadFlowDraft(userId: string): { savedAt: number; value: ProcessDraft } | null {
  try {
    const raw = localStorage.getItem(keyOf(userId));
    if (!raw) return null;
    const st = rec(JSON.parse(raw));
    if (typeof st.savedAt !== "number" || Date.now() - st.savedAt > TTL_MS) {
      localStorage.removeItem(keyOf(userId));
      return null;
    }
    const value = sanitizeFlowDraft(st.value);
    if (!value) {
      localStorage.removeItem(keyOf(userId));
      return null;
    }
    return { savedAt: st.savedAt, value };
  } catch {
    return null; // 隐私模式等存不了的情况:没有草稿就是了,不影响填表
  }
}

/** 写盘,返回保存时间 */
export function saveFlowDraft(userId: string, value: ProcessDraft): number {
  const savedAt = Date.now();
  try {
    const st: Stored = { savedAt, value };
    localStorage.setItem(keyOf(userId), JSON.stringify(st));
  } catch {
    /* 存不下(空间满了、隐私模式):表单照常能填,只是没有草稿 */
  }
  return savedAt;
}

export function clearFlowDraft(userId: string): void {
  try {
    localStorage.removeItem(keyOf(userId));
  } catch {
    /* 忽略 */
  }
}

/** 「刚刚 / N 分钟前 / 今天 HH:MM / M月D日 HH:MM」 */
export function draftTimeLabel(at: number, now = Date.now()): string {
  const d = now - at;
  if (d < 60_000) return "刚刚";
  if (d < 60 * 60_000) return `${Math.floor(d / 60_000)} 分钟前`;
  const t = new Date(at);
  const hm = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
  return t.toDateString() === new Date(now).toDateString() ? `今天 ${hm}` : `${t.getMonth() + 1}月${t.getDate()}日 ${hm}`;
}

// ---- 服务端草稿:每个账号在服务器上存一份(backend/draft.go),换设备、换浏览器也能接着填 ----

const REMOTE = "/api/me/process-draft";

/** 取服务器上的草稿;没有返回 null */
export async function fetchRemoteFlowDraft(): Promise<{ updatedAt: string; value: unknown } | null> {
  const out = await authFetch<{ updatedAt: string; value: unknown }>(REMOTE, { cache: "no-store" });
  return out && out.value != null && out.updatedAt ? out : null;
}

/**
 * 整份覆盖服务器上的草稿。
 * keepalive:页面被隐藏(手机切后台)时用,浏览器会在页面卸载后把请求发完;请求体上限 64KB,超了会被浏览器拒绝,
 * 所以只给小草稿用,大的走普通请求。
 */
export async function putRemoteFlowDraft(value: ProcessDraft, keepalive = false): Promise<void> {
  const body = JSON.stringify({ value });
  if (keepalive && new Blob([body]).size > 60_000) keepalive = false;
  await authFetch<{ updatedAt: string }>(REMOTE, { method: "PUT", body, keepalive });
}

export async function clearRemoteFlowDraft(): Promise<void> {
  await authFetch(REMOTE, { method: "DELETE" });
}

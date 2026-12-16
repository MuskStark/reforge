"use client";

/**
 * 后台 · 逾期分级设置(台账模式,挂在「阶段模板」分区底部):
 * 四个天数阈值(临期 / 逾期一 / 二 / 三级),GET/PUT /api/admin/settings(仅管理员)。
 * 保存后立即生效:卡片、总览、提醒与大屏的分级都按当天重新算;非法值后端会自动规整,
 * 所以保存后用响应回填一遍,让管理员看到真正生效的数字。
 */

import { useCallback, useEffect, useState } from "react";
import { Save } from "lucide-react";
import { toast } from "sonner";
import { Field } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { authFetch } from "@/lib/auth";
import type { LedgerThresholdSettings } from "@/lib/ledger-view";

const DEFAULTS: LedgerThresholdSettings = { ledgerDueSoonDays: 7, ledgerOverdue1Days: 3, ledgerOverdue2Days: 6, ledgerOverdue3Days: 7 };

const FIELDS: { key: keyof LedgerThresholdSettings; label: string; hint: string }[] = [
  { key: "ledgerDueSoonDays", label: "临期", hint: "距结束日还剩少于这个天数算「临期」" },
  { key: "ledgerOverdue1Days", label: "逾期一级", hint: "逾期 1 到这个天数算一级" },
  { key: "ledgerOverdue2Days", label: "逾期二级", hint: "再往上到这个天数算二级" },
  { key: "ledgerOverdue3Days", label: "逾期三级", hint: "超过这个天数算三级,要 PMO 出面" },
];

export function LedgerSettings() {
  const [saved, setSaved] = useState<LedgerThresholdSettings | null>(null);
  const [draft, setDraft] = useState<LedgerThresholdSettings>(DEFAULTS);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const v = await authFetch<LedgerThresholdSettings>("/api/admin/settings", { cache: "no-store" });
      setSaved(v);
      setDraft(v);
    } catch (e) {
      if (e instanceof Error && e.message === "UNAUTHORIZED") return;
      toast.error("读取失败", { description: "无法获取逾期分级设置" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = saved !== null && JSON.stringify(draft) !== JSON.stringify(saved);
  const patch = (key: keyof LedgerThresholdSettings, v: number) => setDraft((prev) => ({ ...prev, [key]: Math.max(1, Math.min(365, Math.round(v) || 1)) }));

  const save = async () => {
    setBusy(true);
    try {
      const v = await authFetch<LedgerThresholdSettings>("/api/admin/settings", { method: "PUT", body: JSON.stringify(draft) });
      setSaved(v);
      setDraft(v);
      toast.success("已保存，逾期分级立即生效", {
        description: `临期 ≤ ${v.ledgerDueSoonDays} 天前 · 一级 ≤ ${v.ledgerOverdue1Days} 天 · 二级 ≤ ${v.ledgerOverdue2Days} 天 · 三级 ≥ ${v.ledgerOverdue3Days} 天`,
      });
    } catch (e) {
      if (e instanceof Error && e.message === "UNAUTHORIZED") return;
      toast.error("保存失败", { description: e instanceof Error ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="glass-card mt-4 p-5" aria-label="逾期分级设置">
      <div className="flex flex-wrap items-center gap-2.5">
        <h2 className="text-[16px] font-semibold text-neutral-900">逾期分级设置</h2>
        <span className="badge badge-plain !h-[24px] text-[11.5px]">台账流程 · 保存后立即生效</span>
        {dirty && <span className="badge badge-amber">有未保存的修改</span>}
        <button type="button" onClick={() => void save()} disabled={!dirty || busy} className="btn btn-primary ml-auto disabled:opacity-50">
          <Save className="h-4 w-4" aria-hidden="true" /> 保存设置
        </button>
      </div>
      <p className="mt-1.5 text-[13px] leading-relaxed text-[color:var(--ink-2)]">
        台账流程的每个问题节点都有一个结束日，系统按它自动分级并提醒相关人——没有人工汇报。下面的天数对所有台账流程生效。
      </p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {FIELDS.map(({ key, label, hint }) => (
          <Field key={key} label={label} hint={hint}>
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={1}
                max={365}
                value={draft[key]}
                aria-label={`${label}的天数`}
                className="!h-10 !w-24 !text-[15px] font-semibold"
                onChange={(e) => patch(key, Number(e.target.value))}
              />
              <span className="text-[13px] text-[color:var(--ink-2)]">天</span>
            </div>
          </Field>
        ))}
      </div>
      <p className="mt-3 text-xs leading-relaxed text-[color:var(--ink-3)]">
        默认：临期 = 还剩 {DEFAULTS.ledgerDueSoonDays} 天以内；逾期一级 = {DEFAULTS.ledgerOverdue1Days} 天、二级 = {DEFAULTS.ledgerOverdue2Days} 天、三级 = {DEFAULTS.ledgerOverdue3Days} 天及以上。
        天数必须为正且逐级递增，填错的会被自动规整（保存后上面显示的就是实际生效的值）。已关闭、已上线或暂不上线的节点不再计时。
      </p>
    </section>
  );
}

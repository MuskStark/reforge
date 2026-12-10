"use client";

import { useState } from "react";
import { toast } from "sonner";
import type { Health, ProjectView } from "@/lib/types";
import { authFetch } from "@/lib/auth";
import { HEALTH_PLAIN } from "@/lib/labels";
import { suggestHealth } from "@/lib/progress";
import { Dialog, DialogActions, DialogHeader, Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { DetailCtx } from "@/components/projects/project-detail";

type Form = { progress: string; note: string; health: Health };

/**
 * 每周写简报(2026-12 推进监控版):标题「这周进展怎么样」,两个字段 + 健康度三选一。
 * 三选一全是大白话:一切顺利 / 有点风险 / 问题很大(接口的 health 取值不变)。
 * 系统按项目的推进状态预选并给一句理由;PM 觉得不对直接点另一个——与建议不同时提交带 healthOverride。
 */
export function UpdateDialog({ ctx, onClose }: { ctx: DetailCtx; onClose: () => void }) {
  const project: ProjectView = ctx.project;
  // 系统建议:已超期且拖得不比平时久 → 有点风险;已超期且拖过了平时 → 问题很大;没动静 → 有点风险;其余 → 一切顺利
  const suggested: Health | null = project.progress ? suggestHealth(project.progress) : null;
  const [form, setForm] = useState<Form>(() => ({ progress: "", note: "", health: suggested ?? project.health }));
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!form.progress.trim()) {
      toast.error("请填写这周做了什么");
      return;
    }
    setBusy(true);
    try {
      // 所选与系统的建议不同:告诉服务端这是 PM 自己的判断
      const override = suggested != null && form.health !== suggested;
      await authFetch(`/api/projects/${project.id}/updates`, {
        method: "POST",
        body: JSON.stringify({ ...form, ...(override ? { healthOverride: true } : {}) }),
      });
      toast.success("简报已发布", {
        description: form.health === "on_track" ? undefined : `项目标为「${HEALTH_PLAIN[form.health]}」，已通知 CTO`,
      });
      await ctx.refresh();
      onClose();
    } catch (e) {
      toast.error("发布失败", { description: e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请重试" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog onClose={onClose} labelledBy="update-title" className="max-w-[520px]">
      <DialogHeader id="update-title" title="这周进展怎么样" subtitle={project.name} onClose={onClose} />

      <div className="mt-4 grid gap-4">
        <Field label="这周做了什么" required>
          <Textarea
            aria-label="这周做了什么"
            value={form.progress}
            onChange={(e) => setForm((x) => ({ ...x, progress: e.target.value }))}
            className="min-h-[72px] !text-[13px]"
            placeholder="几句话就行"
          />
        </Field>

        <Field label="项目顺不顺利">
          <div className="grid gap-2">
            <div className="seg" role="group" aria-label="项目顺不顺利">
              {(["on_track", "at_risk", "off_track"] as const).map((h) => (
                <button key={h} type="button" onClick={() => setForm((x) => ({ ...x, health: h }))} aria-pressed={form.health === h} className={cn(form.health === h && "on")}>
                  {HEALTH_PLAIN[h]}
                </button>
              ))}
            </div>
            {suggested && form.health === suggested && (
              <p className="flex items-start gap-2.5 rounded-[14px] bg-[color:var(--amber-soft)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[color:var(--amber-deep)] shadow-[inset_0_0_0_0.5px_rgba(255,149,0,0.3)]">
                <span aria-hidden="true" className="mt-0.5 shrink-0">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 8v4m0 4h.01" />
                  </svg>
                </span>
                <span>
                  系统帮你选了<b className="font-semibold text-neutral-900">「{HEALTH_PLAIN[suggested]}」</b>
                  {project.progress?.reason ? `：${project.progress.reason}` : "。"}
                  觉得不对可以改。
                </span>
              </p>
            )}
          </div>
        </Field>

        <Field label="还想说什么" hint="选填">
          <Textarea
            aria-label="还想说什么"
            value={form.note}
            onChange={(e) => setForm((x) => ({ ...x, note: e.target.value }))}
            className="min-h-[56px] !text-[13px]"
            placeholder="下周打算、遇到的困难、需要谁帮忙"
          />
        </Field>
      </div>

      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          取消
        </button>
        <button type="button" onClick={() => void submit()} disabled={busy} className="btn btn-primary disabled:opacity-60">
          写好了
        </button>
      </DialogActions>
    </Dialog>
  );
}

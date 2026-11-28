"use client";

import { useState } from "react";
import { toast } from "sonner";
import type { Health, ProjectView } from "@/lib/types";
import { authFetch } from "@/lib/auth";
import { HEALTH_LABEL } from "@/lib/labels";
import { Dialog, DialogActions, DialogHeader, Field } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { DetailCtx } from "@/components/projects/project-detail";

type Form = { progress: string; note: string; health: Health };

/**
 * 项目简报:本期进展(必填)+ 备注(选填)+ 健康度。2026-11-29 精简:原来的固定四栏并进备注——
 * 下期计划、风险与阻塞、需要的支持写在备注里即可。健康度随每次简报更新(不是独立字段),
 * 标为「有风险 / 已偏离」时通知全部 CTO。
 */
export function UpdateDialog({ ctx, onClose }: { ctx: DetailCtx; onClose: () => void }) {
  const project: ProjectView = ctx.project;
  const [form, setForm] = useState<Form>({ progress: "", note: "", health: project.health });
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!form.progress.trim()) {
      toast.error("请填写本期进展");
      return;
    }
    setBusy(true);
    try {
      await authFetch(`/api/projects/${project.id}/updates`, { method: "POST", body: JSON.stringify(form) });
      toast.success("简报已发布", {
        description: form.health === "on_track" ? undefined : `健康度标为「${HEALTH_LABEL[form.health]}」，已通知 CTO`,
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
    <Dialog onClose={onClose} labelledBy="update-title" className="max-w-[640px]">
      <DialogHeader
        id="update-title"
        title="写简报"
        subtitle={`「${project.name}」· 阶段 ${project.currentStage} ${project.stages[project.currentStage - 1]?.name ?? ""}。说清这期做了什么，让 CTO 不用开会也知道项目怎么样。`}
        onClose={onClose}
      />

      <div className="mt-5 grid gap-4">
        <Field label="本期进展" hint="完成了什么" required>
          <Textarea
            aria-label="本期进展"
            value={form.progress}
            onChange={(e) => setForm((x) => ({ ...x, progress: e.target.value }))}
            className="min-h-[64px] !text-[13px]"
            placeholder="如：接口清单已梳理完，To-Be 流程初稿完成"
          />
        </Field>

        <Field label="备注" hint="选填">
          <Textarea
            aria-label="备注"
            value={form.note}
            onChange={(e) => setForm((x) => ({ ...x, note: e.target.value }))}
            className="min-h-[84px] !text-[13px]"
            placeholder="可写下期计划、风险与阻塞、需要的支持等"
          />
        </Field>

        <Field label="健康度" hint="随简报更新；非「正常」时通知 CTO">
          <div className="grid grid-cols-3 gap-2">
            {(["on_track", "at_risk", "off_track"] as const).map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => setForm((x) => ({ ...x, health: h }))}
                aria-pressed={form.health === h}
                className={cn(
                  "flex h-11 flex-col items-center justify-center rounded-2xl text-[14px] font-semibold transition",
                  form.health === h
                    ? cn(
                        "text-white shadow-[0_6px_16px_-6px_rgba(23,42,80,0.4)]",
                        h === "on_track" && "bg-[color:var(--green)]",
                        h === "at_risk" && "bg-[color:var(--amber)]",
                        h === "off_track" && "bg-[color:var(--red)]",
                      )
                    : "bg-white/55 text-[color:var(--ink-2)] shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.05)] hover:bg-white/80",
                )}
              >
                {HEALTH_LABEL[h]}
                <span className="text-[10px] font-normal opacity-80">{h === "on_track" ? "按计划推进" : h === "at_risk" ? "可能延期，需关注" : "明显偏离，需要介入"}</span>
              </button>
            ))}
          </div>
        </Field>
      </div>

      <DialogActions>
        <button type="button" onClick={onClose} className="btn btn-glass">
          取消
        </button>
        <button type="button" onClick={() => void submit()} disabled={busy} className="btn btn-primary disabled:opacity-60">
          发布简报
        </button>
      </DialogActions>
    </Dialog>
  );
}

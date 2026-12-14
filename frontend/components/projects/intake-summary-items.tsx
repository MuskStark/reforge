"use client";

/**
 * 「补充说明」的按条小件(2026-12-14 起):选填的整体想法,一行写一件事,失焦 / 删行即整组保存,空行不发给服务端。
 * SummaryItemsEditor 给 PM 的承接方案卡片(逐节点方案写不下的整体想法写在这里);
 * SummaryItems 是只读的条目清单,评估、终审与只读回看共用。
 * 条数上限在服务端(backend/intake_http.go),上限数在 lib/intake.ts 同步了一份。
 */

import { useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { putSolution, useAction } from "@/components/projects/intake-action";
import type { IntakeView } from "@/lib/types";
import { MAX_SUMMARY_ITEMS } from "@/lib/intake";
import { genId } from "@/lib/utils";

/** 本地的一行:id 只用于 key 与聚焦,不发给服务端 */
interface SummaryRow {
  id: string;
  text: string;
}

/** 服务端条目 → 本地行 */
const rowsFrom = (items: string[]): SummaryRow[] => items.map((text) => ({ id: genId(), text }));

/** 有效条目:丢掉空行后整组发给服务端(服务端还会再 trim / 丢空 / 限条数) */
const effectiveItems = (rows: SummaryRow[]): string[] => rows.map((r) => r.text.trim()).filter(Boolean);

/** 只读的条目清单:一行一条带序号;调用方在没有条目时整块隐藏 */
export function SummaryItems({ items }: { items: string[] }) {
  const list = items.map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return <>—</>;
  return (
    <ol className="grid gap-1">
      {list.map((s, i) => (
        <li key={i} className="flex items-start gap-1.5 whitespace-pre-wrap">
          <span className="shrink-0 tabular-nums text-[color:var(--ink-3)]">{i + 1}.</span>
          <span className="min-w-0 flex-1">{s}</span>
        </li>
      ))}
    </ol>
  );
}

/** 按条填写的编辑器(选填):没有条目时只有一个安静的「添加一条」;失焦整组保存 */
export function SummaryItemsEditor({
  v,
  projectId,
  onSaved,
}: {
  v: IntakeView;
  projectId: string;
  onSaved: () => Promise<void>;
}) {
  const [rows, setRows] = useState<SummaryRow[]>(() => rowsFrom(v.summaryItems));
  const { busy, run } = useAction(onSaved);
  // 最近一次发给服务端的条目:刷新回来若是同一份,说明是我们自己存的结果,本地行(含刚加还没写的空行)保持不动
  const sentRef = useRef(v.summaryItems.join("\n"));
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const inputRefs = useRef(new Map<string, HTMLInputElement>());
  const savedKey = v.summaryItems.join("\n");

  // 服务端的条目变了、又不是我们刚存的那份:以服务端为准重开(别人改过);自己的保存不重开,免得清掉没写完的行
  useEffect(() => {
    if (savedKey !== sentRef.current) {
      setRows(rowsFrom(v.summaryItems));
      sentRef.current = savedKey;
    }
  }, [savedKey, v.summaryItems]);

  // 新加的一行渲染出来后把焦点交给它
  useEffect(() => {
    if (!pendingFocus) return;
    inputRefs.current.get(pendingFocus)?.focus();
    setPendingFocus(null);
  }, [pendingFocus]);

  /** 与最近保存的条目比对,变了就整组覆盖保存;失败时本地不动,下一次失焦再试 */
  const syncSave = (next: SummaryRow[]) => {
    const items = effectiveItems(next);
    const key = items.join("\n");
    if (key === savedKey) return;
    void run(
      "保存失败",
      async () => {
        await putSolution(projectId, { summaryItems: items });
        sentRef.current = key;
      },
      "已保存补充说明",
    );
  };

  const add = () => {
    if (rows.length >= MAX_SUMMARY_ITEMS) return;
    const row: SummaryRow = { id: genId(), text: "" };
    setRows((rs) => [...rs, row]);
    setPendingFocus(row.id);
  };

  /** 删行即存:删成空列表也会把服务端清空,回到「添加一条」的空状态 */
  const remove = (id: string) => {
    const next = rows.filter((r) => r.id !== id);
    setRows(next);
    syncSave(next);
  };

  const full = rows.length >= MAX_SUMMARY_ITEMS;

  return (
    <div className="space-y-1.5">
      {rows.length > 0 && (
        <div className="grid gap-1.5">
          {rows.map((r, i) => (
            <div key={r.id} className="flex items-center gap-2 rounded-xl bg-white/45 px-2 py-1.5">
              <span className="w-5 shrink-0 text-right text-[12px] font-medium tabular-nums text-[color:var(--ink-3)]">{i + 1}.</span>
              <input
                ref={(el) => {
                  if (el) inputRefs.current.set(r.id, el);
                  else inputRefs.current.delete(r.id);
                }}
                value={r.text}
                onChange={(e) => setRows((rs) => rs.map((x) => (x.id === r.id ? { ...x, text: e.target.value } : x)))}
                onBlur={() => syncSave(rows)}
                placeholder="如：三个节点统一走商旅平台，手机上就能完成审批"
                aria-label={`补充说明第 ${i + 1} 条`}
                className="field !h-8 min-w-[140px] flex-1 !px-2.5 !text-[12.5px]"
              />
              <button type="button" disabled={busy} onClick={() => remove(r.id)} aria-label={`删除第 ${i + 1} 条`} className="icon-btn icon-danger !h-8 !w-8 shrink-0">
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy || full}
          onClick={add}
          aria-label={rows.length === 0 ? "添加一条补充说明" : "再添加一条补充说明"}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium text-[color:var(--tint)] transition hover:bg-[color:var(--tint-soft)] disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {rows.length === 0 ? "添加一条" : "再添加一条"}
        </button>
        {full && <span className="text-[11px] text-[color:var(--ink-3)]">最多 30 条，先删掉一条再加</span>}
      </div>
    </div>
  );
}

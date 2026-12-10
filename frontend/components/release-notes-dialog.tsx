"use client";

/**
 * 更新说明弹窗:自动弹(components/release-notes-popover.tsx)和「更新记录」回看共用。
 * 标题固定是「更新了啥」;自动弹(不传 history)在标题行右侧带日期,底部「知道了」;
 * 回看(history)是列表的样子:每条以自己的日期当抬头(如「12 月 10 日」),条目直接列在下面,
 * 哪怕只有一条也这样显示,底部「关闭」。
 * Esc、点遮罩、底部按钮都会走 onClose;
 * 要不要把这条更新记成「看过」由调用方决定(自动弹的要记,回看也顺手记,免得看完了还再弹一次)。
 */

import { Dialog, DialogActions } from "@/components/ui/dialog";
import { formatNoteDate, type ReleaseNote } from "@/lib/release-notes";

/** 一条更新的条目列表:圆点列表,行高放宽,一条一句读起来不挤 */
function NoteItems({ note }: { note: ReleaseNote }) {
  return (
    <ul className="space-y-2.5">
      {note.items.map((item, i) => (
        <li key={i} className="flex gap-2.5 text-[14px] leading-[1.75] text-neutral-800">
          <span className="mt-[10px] h-1.5 w-1.5 shrink-0 rounded-full bg-[color:var(--tint)]" aria-hidden="true" />
          <span className="min-w-0">{item}</span>
        </li>
      ))}
    </ul>
  );
}

export function ReleaseNotesDialog({ notes, history = false, onClose }: { notes: ReleaseNote[]; history?: boolean; onClose: () => void }) {
  const headingId = "release-notes-title";

  return (
    <Dialog onClose={onClose} labelledBy={headingId} className="max-w-[460px]">
      {/* 标题行:固定文案;自动弹时右侧带日期(不显示年份),回看时日期在每条自己的抬头里 */}
      <div className="flex items-baseline justify-between gap-3">
        <h2 id={headingId} className="text-[19px] font-bold tracking-[-0.02em] text-neutral-900">
          更新了啥
        </h2>
        {!history && <span className="shrink-0 text-[13px] text-[color:var(--ink-2)]">{formatNoteDate(notes[0].date)}</span>}
      </div>

      <div className="mt-3 border-t border-[color:var(--sep)]" aria-hidden="true" />

      {/* 内容超长时正文内部滚动,底部按钮始终在画面里;几条以内(≤7)不会碰到这个上限 */}
      <div className="mt-4 max-h-[min(64dvh,560px)] overflow-y-auto">
        {history ? (
          <div className="space-y-6">
            {notes.map((note) => (
              <section key={note.id}>
                <p className="text-[12px] font-medium uppercase tracking-[0.02em] text-[color:var(--ink-3)]">
                  {formatNoteDate(note.date)}
                </p>
                <div className="mt-2">
                  <NoteItems note={note} />
                </div>
              </section>
            ))}
          </div>
        ) : (
          <NoteItems note={notes[0]} />
        )}
      </div>

      <DialogActions>
        <button type="button" className="btn btn-primary" onClick={onClose}>
          {history ? "关闭" : "知道了"}
        </button>
      </DialogActions>
    </Dialog>
  );
}

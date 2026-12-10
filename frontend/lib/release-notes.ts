/**
 * 更新说明(Release Notes):每次发版写给同事看的内容集中在 frontend/release-notes.json 一个文件里,
 * 新的排最前,随前端一起打包,不需要后端接口。登录后发现有没看过的新更新就自动弹一次
 * (见 components/release-notes-popover.tsx),账号菜单与「我的」页的「更新记录」随时能回看。
 */

import rawNotes from "@/release-notes.json";

export interface ReleaseNote {
  /** 唯一标识:用发版日期(如 "2026-12-10");同一天多次发版加后缀("2026-12-10-2") */
  id: string;
  /** 发版日期,"YYYY-MM-DD"。弹窗与「更新记录」里都拿它当抬头显示 */
  date: string;
  /** 更新条目,每条一句话,写给非技术的 PM / BH 看:说「对你有什么用」,不用技术词 */
  items: string[];
}

/** 「最近看过的更新 id」存这里(每个浏览器各记各的,所以每台设备、每次更新都会弹一次) */
const SEEN_KEY = "flow.release-notes.seen";

/** 单条数据是否完整:id/date 是非空字符串,items 是非空的字符串数组 */
function isUsable(r: Record<string, unknown>): boolean {
  const items = r.items;
  return (
    typeof r.id === "string" && r.id !== "" &&
    typeof r.date === "string" && r.date !== "" &&
    Array.isArray(items) && items.length > 0 && items.every((i) => typeof i === "string" && i !== "")
  );
}

const list: unknown[] = Array.isArray(rawNotes) ? (rawNotes as unknown[]) : [];
const usable = list.filter((x): x is ReleaseNote => Boolean(x) && isUsable(x as Record<string, unknown>));

/** 文件写错了(字段缺失、id 重复)只在开发环境喊出来:别等上了线才发现弹窗弹不出来 */
if (process.env.NODE_ENV !== "production") {
  for (let i = 0; i < list.length; i++) {
    if (!usable.includes(list[i] as ReleaseNote)) {
      console.error(`[release-notes] 第 ${i + 1} 条数据不完整:id / date 必须是非空字符串,items 必须是非空的字符串数组`);
    }
  }
  const seen = new Set<string>();
  for (const n of usable) {
    if (seen.has(n.id)) console.error(`[release-notes] id 重复:${n.id}。同一天多次发版请加后缀,如 "${n.id}-2"`);
    seen.add(n.id);
  }
}

/**
 * 排好序的全部更新说明,新的在前:按日期降序;同一天保持文件里的先后
 * (文件要求新的写在前,同一天多次发版时后发的在更前)。
 * 条目损坏的上面已经过滤掉,不会让整个前端崩掉。
 */
export const RELEASE_NOTES: ReleaseNote[] = [...usable].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

/** 最新一条:自动弹窗弹的就是它;文件为空时没有(也就什么都不弹) */
export function latestReleaseNote(): ReleaseNote | undefined {
  return RELEASE_NOTES[0];
}

/** 最近 n 条:「更新记录」回看用 */
export function recentReleaseNotes(n: number): ReleaseNote[] {
  return RELEASE_NOTES.slice(0, n);
}

/** "2026-12-10" → "12 月 10 日"。按字符串拆,不走 Date:避免时区把日子挪一天;不显示年份 */
export function formatNoteDate(date: string): string {
  const [, m, d] = date.split("-");
  return m && d ? `${Number(m)} 月 ${Number(d)} 日` : date;
}

/** 这个浏览器最近看过的更新 id;读不到(隐私模式等)就当没看过,顶多再弹一次 */
export function seenReleaseId(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
}

/** 关掉弹窗(或看完「更新记录」)时记下 id:同一条在这个浏览器里不再自动弹 */
export function markReleaseSeen(id: string) {
  try {
    localStorage.setItem(SEEN_KEY, id);
  } catch {
    /* 存不进去(隐私模式等)就算了:后果只是下次还会弹 */
  }
}

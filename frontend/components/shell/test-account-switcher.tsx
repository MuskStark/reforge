"use client";

/**
 * 测试账号快速切换——仅测试环境存在。
 * 靠两个构建期注入的环境变量开关:NEXT_PUBLIC_TEST_ACCOUNTS(逗号分隔的 用户名:显示名:岗位说明,
 * 后两段可省略)与 NEXT_PUBLIC_TEST_PASSWORD(六个标准测试账号共用的密码)。
 * 任一变量缺失就不渲染任何东西(外壳里也只在变量齐全时才动态加载本组件,生产构建不会带上这段代码)。
 * 登录后的页面右下角悬浮一枚小按钮,点开列出测试账号,一键换号:走正常登录接口、
 * 按正常登录的方式覆盖本地会话,然后整页跳回工作台,让上一个账号的内存状态全部作废。
 */

import { useEffect, useRef, useState } from "react";
import { FlaskConical } from "lucide-react";
import { toast } from "sonner";
import { authFetch, getUser, setSession, type SessionUser } from "@/lib/auth";
import { cn } from "@/lib/utils";

interface TestAccount {
  username: string;
  label: string;
  desc: string;
}

function parseAccounts(raw: string | undefined): TestAccount[] {
  if (!raw) return [];
  const out: TestAccount[] = [];
  for (const part of raw.split(",")) {
    const [username, label, desc] = part.trim().split(":").map((s) => s.trim());
    if (!username) continue;
    out.push({ username, label: label || username, desc: desc || "" });
  }
  return out;
}

const TEST_ACCOUNTS = parseAccounts(process.env.NEXT_PUBLIC_TEST_ACCOUNTS);
const TEST_PASSWORD = process.env.NEXT_PUBLIC_TEST_PASSWORD ?? "";

export default function TestAccountSwitcher() {
  const [open, setOpen] = useState(false);
  const [busyUser, setBusyUser] = useState<string | null>(null);
  const [current, setCurrent] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCurrent(getUser()?.username ?? "");
  }, []);

  // 点外面或按 Esc 关闭(与外壳的账号菜单同一套做法)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  if (!TEST_ACCOUNTS.length || !TEST_PASSWORD) return null;

  const switchTo = async (account: TestAccount) => {
    if (busyUser) return;
    setBusyUser(account.username);
    try {
      const data = await authFetch<{ token: string; user: SessionUser }>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username: account.username, password: TEST_PASSWORD }),
      });
      setSession(data.token, data.user);
      toast.success(`已切换为 ${data.user.displayName || data.user.username}`);
      // 整页跳转:所有内存里的状态(外壳的 me、角标、页面缓存)跟着重置
      window.location.assign("/work");
    } catch (e) {
      setBusyUser(null);
      const msg = e instanceof Error && e.message !== "UNAUTHORIZED" ? e.message : "请检查测试账号的密码是否与服务器一致";
      toast.error(`切换到 ${account.label} 失败`, { description: msg });
    }
  };

  return (
    // 手机上让开底部的 Tab 栏(66px 高 + 上下各 16px),md 起右下角没有别的东西
    <div
      ref={boxRef}
      className="fixed z-40 flex flex-col items-end gap-2 right-[max(1rem,env(safe-area-inset-right))] bottom-[calc(6rem+env(safe-area-inset-bottom))] md:bottom-[max(1.25rem,env(safe-area-inset-bottom))]"
    >
      {open && (
        <div className="glass-card w-60 p-1.5" role="menu" aria-label="测试账号快速切换">
          <p className="px-2.5 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-wide text-[color:var(--ink-3)]">测试账号</p>
          {TEST_ACCOUNTS.map((a) => {
            const isCurrent = a.username === current;
            const busy = busyUser === a.username;
            return (
              <button
                key={a.username}
                type="button"
                role="menuitem"
                disabled={Boolean(busyUser)}
                onClick={() => void switchTo(a)}
                className={cn(
                  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 text-left transition disabled:opacity-60",
                  isCurrent
                    ? "bg-[color:var(--tint-soft)] text-[color:var(--tint-deep)]"
                    : "text-[color:var(--ink)] hover:bg-[color:var(--fill)]",
                )}
              >
                <span className="min-w-0">
                  <span className="block truncate text-[13px] font-semibold leading-tight">{a.label}</span>
                  {a.desc && <span className="block truncate text-[11.5px] leading-tight opacity-80">{a.desc}</span>}
                </span>
                <span className="shrink-0 text-[11px] font-medium">{busy ? "切换中…" : isCurrent ? "当前" : null}</span>
              </button>
            );
          })}
        </div>
      )}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="测试账号快速切换"
        aria-expanded={open}
        aria-haspopup="menu"
        title="测试账号快速切换"
        className="lg-clear grid h-11 w-11 cursor-pointer place-items-center text-[color:var(--ink-2)] transition hover:text-[color:var(--ink)]"
      >
        <FlaskConical className="h-5 w-5" aria-hidden="true" />
      </button>
    </div>
  );
}

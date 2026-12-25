import type { SessionUser } from "@/lib/auth";
import type { ProjectView, WorkItem } from "@/lib/types";
import { canEditSubmission, iAmPM } from "@/lib/workbench";
import { MODE_LABEL } from "@/lib/labels";
import { isAttention } from "@/lib/progress";
import { awaitingFinal, inIntakeStage, myIntakeAction } from "@/lib/intake";
import { fmtDateTime } from "@/lib/labels";

/**
 * 行动引导:轮到当前登录人操作时,给出一句话说明与直达按钮。
 * 判据只用现成字段(与各处入口同口径),按流程先后取第一个命中的分支;
 * 轮不到时返回 null——行动卡不渲染,页面与现状一致。
 *
 * 分支次序 = 流程先后:完成核准 → 承接(初析/指派/推进/评估/终审) → 普通关卡表决 → PM 推进 → 提交人改单。
 */
export type GuideTone = "blue" | "amber" | "green" | "plain";
export type GuideTab = "overview" | "plan" | "review" | "intake";

export interface ActionGuideItem {
  tone: GuideTone;
  icon: "check" | "list" | "send" | "shield" | "pen";
  title: string;
  detail: string;
  cta: string;
  /** 按钮去哪个标签页;与 editSubmission 二选一 */
  tab?: GuideTab;
  /** 打开提交人改单弹层(自己提交的需求还没被处理时) */
  editSubmission?: boolean;
}

export function guideFor(
  me: SessionUser,
  project: ProjectView,
  missingRequired: WorkItem[],
  /** 新流程(2026-12-25 起):调用方从承接详情接口拿到 newFlow 后传入,文案随线调整 */
  opts?: { newFlow?: boolean },
): ActionGuideItem | null {
  if (project.status !== "active") return null;
  const cur = project.stages[project.currentStage - 1];

  // ---- 完成核准:PM 发起后到 PMO 处形成待办,核准人才有卡(申请人已由概览的琥珀卡覆盖) ----
  if (project.completionStatus === "pending" && project.can.assign) {
    return {
      tone: "green",
      icon: "shield",
      title: `${project.completionRequestedByName || "项目成员"}申请把项目标记为完成，等你核准`,
      detail: [
        project.completionRequestedAt ? `申请于 ${fmtDateTime(project.completionRequestedAt)}` : "",
        project.completionNote ? `说明：${project.completionNote}` : "核准后项目即完成；退回则继续推进",
      ]
        .filter(Boolean)
        .join(" · "),
      tab: "overview",
      cta: "去核准",
    };
  }

  // ---- 需求承接:初析 / 指派 / PM 核实(新流程) / PM 推进提交 / 流程优化(新流程) / CTO 评估 / PMO 终审 ----
  const newFlow = !!opts?.newFlow;
  const intakeAction = myIntakeAction(project);
  if (intakeAction) {
    // 台账模式:模板快照只有一个无关卡的承接阶段;提交后没有 PMO 终审,CTO 通过即进入推进中
    const ledger = project.stages.length === 1 && !!project.stages[0] && project.stages[0].key === "intake" && !project.stages[0].gate;
    const detail =
      intakeAction === "核实流程"
        ? "看流程图,把分行自定义的节点标出来并各写一句「为什么会有这个自定义节点」;然后定线——转给科技经办,或走流程优化(去另一个系统提动议)。"
        : intakeAction === "流程优化"
          ? "动议在另一个系统提交后,回来登记一条并持续上报进度(已提交 / 优化中 / 已完成);超过 7 天没上报会提醒。"
          : intakeAction === "提交承接方案"
            ? newFlow
              ? "逐个节点写原因、怎么线上化与结束日(整条流程由分行实施,不用选);提交后必走 CTO 评估。还缺什么,承接页会一次列明"
              : ledger
                ? "逐个节点写原因、定实施方式 / 负责人与结束日；还缺什么，承接页的提交卡会一次列明"
                : "逐个节点写原因、选总行 / 分行实施并给出整体方案；还缺什么，承接页的提交卡会一次列明"
            : intakeAction === "评估承接方案"
              ? newFlow
                ? "不互通的节点逐处给衔接结论,分行实施的节点逐个给可行性结论;通过即进入推进中(节点台账,全在「分行」一组)"
                : ledger
                  ? "不互通的节点逐处给衔接结论，选了分行实施的节点给可行性结论；你通过后项目即进入推进中"
                  : "不互通的节点逐处给衔接结论，选了分行实施的节点给可行性结论；业务取舍由 PM 负责，最终由 PMO 终审"
              : intakeAction === "终审"
                ? "承接方案已就绪，整体流程与方案交你终审；通过后进入下一阶段"
                : "先完成初级分析（价值 / 复杂度 / 流程完整性），再指派一名或多名 PM；PM 到岗后项目正式启动";
    return {
      tone: intakeAction === "终审" ? "green" : "blue",
      icon: intakeAction === "提交承接方案" ? "send" : "check",
      title: `轮到你${intakeAction}`,
      detail,
      tab: "intake",
      cta: intakeAction === "提交承接方案" ? "去提交" : intakeAction === "评估承接方案" ? "去评估" : "去处理",
    };
  }

  // ---- CTO 评估阶段,轮不到我表决:PM 一方提交后给一条状态卡,不再出现「去评估」----
  // (台账/新流程的承接关卡没有配模板评审人,服务端固定 CTO 或签;PM 在这里只等结论)
  {
    const ledgerMode = project.stages.length === 1 && !!project.stages[0] && project.stages[0].key === "intake" && !project.stages[0].gate;
    const curInReview = cur?.status === "in_review" && !awaitingFinal(project);
    const iAmSubmitter = project.can.manage || iAmPM(me.id, project);
    if (curInReview && project.intake?.phase === "assess" && iAmSubmitter) {
      const reviewer = cur.reviewerRole === "handler" ? project.can.reviewHandler : project.can.reviewCTO;
      if (!reviewer) {
        return {
          tone: "plain",
          icon: "check",
          title: newFlow ? "已提交初步分析，等 CTO 评估" : ledgerMode ? "已提交分析定责，等 CTO 评估" : "已提交承接方案，等 CTO 评估",
          detail: newFlow
            ? "CTO 正逐节点给衔接 / 可行性结论;评估通过即进入推进中(节点台账,全在「分行」一组)。"
            : ledgerMode
              ? "CTO 正逐节点给衔接 / 可行性结论;评估通过即进入推进中。"
              : "整体流程与方案已提交:CTO 正逐节点给结论,评估通过后交 PMO 终审。",
          tab: "intake",
          cta: "去看看",
        };
      }
    }
  }

  // ---- 普通关卡表决(承接期上面的"评估技术可行性"已覆盖) ----
  const atIntake = inIntakeStage(project);
  const reviewerOk =
    cur?.reviewerRole === "cto" ? project.can.reviewCTO : cur?.reviewerRole === "handler" ? project.can.reviewHandler : project.can.manage;
  if (!atIntake && cur?.status === "in_review" && cur.gate && !awaitingFinal(project) && reviewerOk) {
    const r = project.review;
    return {
      tone: "blue",
      icon: "check",
      title: `轮到你表决「${cur.gate}」`,
      detail: [
        r?.submittedByName ? `${r.submittedByName} ${fmtDateTime(r.submittedAt)}提交` : "",
        cur.reviewerRole ? `${cur.reviewerRole === "cto" ? "CTO" : "BH"}${MODE_LABEL[cur.mode] ?? ""}` : "",
        "核对提交说明与必交付物完成情况后给出结论，驳回时写明原因",
      ]
        .filter(Boolean)
        .join(" · "),
      tab: "review",
      cta: "去评审",
    };
  }

  // ---- PM 推进:必交付物与评审提交(提交入口在「评审」,清单在「计划」) ----
  if (!atIntake && cur?.status === "in_progress" && cur.gate && project.hasPm && iAmPM(me.id, project)) {
    if (missingRequired.length > 0) {
      // 还差必交付物这件事,概览的推进结论条已经在说(没动静 / 已超期 / 卡住了):同一件事只在一处出现,行动卡退出
      if (isAttention(project.progress?.state ?? "ok")) return null;
      return {
        tone: "amber",
        icon: "list",
        title: `还差 ${missingRequired.length} 项必交付物，完成后提交「${cur.gate}」`,
        detail: `缺：${missingRequired.map((i) => i.title).join("、")} · 必交付物未完成时评审提交会被拦住`,
        tab: "plan",
        cta: "去计划",
      };
    }
    if (project.can.manage) {
      return {
        tone: "blue",
        icon: "send",
        title: `必交付物已齐，提交「${cur.gate}」评审`,
        detail: `由${cur.reviewerRole === "cto" ? "CTO" : "BH"}${MODE_LABEL[cur.mode] ?? ""}`,
        tab: "review",
        cta: "提交评审",
      };
    }
  }

  // ---- 提交人(无岗位):自己提交的需求还没被处理时可以修改 ----
  if (canEditSubmission(me.id, project)) {
    return {
      tone: "plain",
      icon: "pen",
      title: "你的需求还在等待初级分析",
      detail: "PMO 完成初级分析并指派 PM 之前，你可以随时修改流程内容 · 开始处理后将锁定，只能查看进度",
      editSubmission: true,
      cta: "修改需求",
    };
  }

  return null;
}

import { code, digest, enumeration, inDistrict, list, need, object, permission, present, sha, string, unique } from "../core/values.js";
import type { Actor, Mark } from "../core/values.js";
import type { Campaign } from "../frame/directory.js";
import { assignmentAt } from "../field/roster.js";
import type { Roster } from "../field/roster.js";
import { returnAt, targetReturns } from "../field/returns.js";
import type { FieldReturn, Returns } from "../field/returns.js";

export interface Finding {
  reason: string;
  evidence: string[];
}
export interface Decision {
  id: string;
  campaign: string;
  district: string;
  target: string;
  submission: string;
  submissionHash: string;
  result: "accept" | "send-back";
  finding: Finding;
  /** 补访接受时审核员明确采纳的指标；基础回执接受时为空。 */
  adopt: string[];
  /** 显式覆盖时，本次采纳取代的历史补访决定；不静默覆盖。 */
  supersedes?: string[];
  stamp: Mark;
  hash: string;
}
export interface Review {
  decisions: Record<string, Decision>;
}
export function decide(
  reviews: Review, records: Returns, roster: Roster, campaign: Campaign,
  raw: unknown, actor: Actor, stamp: Mark,
): Decision {
  permission(actor,"reviewer");
  const data = object(raw,"审核决定");
  const entry = returnAt(records,campaign,data.submission);
  inDistrict(actor,entry.district);
  const id = code(data.id,"决定号");
  need(!reviews.decisions[id],"DECISION_EXISTS","审核决定号已被使用");
  need(entry.agent !== actor.id,"SELF_REVIEW","同一人员不得审核本人提交",403);
  need(entry.status === "pending","RETURN_STATE","只可审核待审回执");
  need(sha(data.hash,"回执摘要") === entry.hash,"RETURN_HASH","收到的回执摘要已过时");
  const assignment = assignmentAt(roster,campaign,entry.assignment);
  need(!assignment.withdrawn && !assignment.completed,"ASSIGN_CLOSED","回执对应派工已撤回或结束");
  const result = enumeration(data.result,["accept","send-back"] as const,"决定");
  const reason = string(data.reason,"审核说明");
  const chosen = data.evidence === undefined ? [] : [sha(data.evidence,"审核凭证")];
  if (entry.outcome === "outside-scope" && result === "accept") {
    need(chosen.length > 0,"OUTSIDE_EVIDENCE","认定为调查范围外时须附独立审核凭证");
  }
  if (chosen.length) {
    need(!entry.evidence.includes(chosen[0]!),"REVIEW_EVIDENCE","审核凭证不能与现场凭证相同");
  }
  let adopt: string[] = [];
  let supersedes: string[] | undefined;
  if (entry.supplementOf) {
    // 补访：审核员逐项决定采纳哪些指标，已被先前补访采纳的指标不得被自动覆盖。
    const provided = Object.keys(entry.answers);
    adopt = data.adopt === undefined ? []
      : list(data.adopt, "采纳指标", x => string(x, "指标"), 0, 12);
    unique(adopt, "采纳指标");
    for (const metric of adopt) {
      need(provided.includes(metric), "ADOPT_SCOPE", "采纳的指标不在本补访回执中：" + metric, 400);
    }
    if (result === "accept") {
      const prior = targetReturns(records, campaign.id, entry.target)
        .filter(item => item.supplementOf === entry.supplementOf && item.id !== entry.id);
      // 指标 -> 最早采纳它的历史决定，用于冲突检测与显式覆盖登记。
      const adoptedBy = new Map<string, string>();
      for (const item of prior) {
        const vote = decisionFor(reviews, item);
        if (vote?.result === "accept") {
          for (const metric of vote.adopt) {
            if (!adoptedBy.has(metric)) {
              adoptedBy.set(metric, vote.id);
            }
          }
        }
      }
      const clash = adopt.find(metric => adoptedBy.has(metric));
      if (clash) {
        // 必须显式声明取代哪些历史决定，且这些决定确实持有冲突指标，才允许改值。
        supersedes = data.supersedes === undefined ? []
          : list(data.supersedes, "取代决定", x => string(x, "决定编号"), 1, 12);
        unique(supersedes, "取代决定");
        const referenced = new Set(supersedes);
        // 被取代的决定必须属于同一基础回执的补访链，先校验引用合法性。
        const validHolders = new Set(adoptedBy.values());
        for (const decisionId of supersedes) {
          need(validHolders.has(decisionId), "SUPERSEDE_SCOPE",
            "取代决定不属于该对象的补访链：" + decisionId, 400);
        }
        for (const metric of adopt) {
          const holder = adoptedBy.get(metric);
          if (holder) {
            need(referenced.has(holder), "METRIC_ALREADY_ADOPTED",
              "指标 " + metric + " 已被补访决定 " + holder +
              " 采纳；改用新值须在 supersedes 中显式列出该决定，不得自动覆盖", 409);
          }
        }
      } else {
        need(data.supersedes === undefined, "SUPERSEDE_SCOPE",
          "无冲突指标时不应提供取代决定", 400);
      }
    }
  } else {
    need(data.adopt === undefined, "ADOPT_SCOPE", "基础回执不接受采纳清单", 400);
    need(data.supersedes === undefined, "SUPERSEDE_SCOPE", "基础回执不接受取代清单", 400);
  }
  const terms = {id, campaign:campaign.id,district:entry.district,target:entry.target,
    submission:entry.id,submissionHash:entry.hash,result,
    finding:{reason,evidence:chosen},adopt,
    ...(supersedes && supersedes.length ? {supersedes} : {}),stamp};
  const decision = {...terms,hash:digest(terms)};
  reviews.decisions[id]=decision;
  entry.status = result === "accept" ? "accepted" : "returned";
  if (result === "accept") {
    assignment.completed = stamp;
  }
  return decision;
}
export function decisionFor(reviews: Review, entry: FieldReturn): Decision | undefined {
  return Object.values(reviews.decisions).find(item => item.submission === entry.id);
}
export function approved(reviews: Review, entry: FieldReturn): Decision {
  const decision=present(decisionFor(reviews,entry),"接受决定");
  need(entry.status === "accepted" && decision.result === "accept" &&
    decision.submissionHash === entry.hash,"REVIEW_LINK","现场回执与接受决定不匹配",500);
  return decision;
}
export function discardPending(records: Returns, campaign: Campaign, id: unknown): FieldReturn {
  const item=returnAt(records,campaign,id);
  need(item.status==="pending","RETURN_STATE","只可撤回待审数据");
  item.status="withdrawn";
  return item;
}

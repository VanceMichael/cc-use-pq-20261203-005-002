import { boundedSum, code, digest, inDistrict, need, object, permission, present, string } from "../core/values.js";
import type { Actor, Mark } from "../core/values.js";
import { districtTargets, frameReady, kinds, sectors } from "../frame/directory.js";
import type { Campaign, Kind, Sector, Target } from "../frame/directory.js";
import { targetReturns } from "../field/returns.js";
import type { Outcome, Returns } from "../field/returns.js";
import type { Roster } from "../field/roster.js";
import { approved } from "../review/decisions.js";
import type { Review } from "../review/decisions.js";
import type { Answers, Forms, Metric } from "../forms/schema.js";
import { latestForm, transitionChain } from "../forms/transition.js";
import type { Transitions } from "../forms/transition.js";

/** 封存时每条覆盖记录所处的换表过渡档位。 */
export type TransitionClass = "new" | "pending" | "legacy";
export interface MetricStat {
  sum: number;
  /** 实际有观测值（含真实零值）的对象数；没问的不计入。 */
  observed: number;
  /** 该口径下应观测的对象数，含尚未补访的对象。 */
  denominator: number;
  /** 应观测但当前没有值的对象数，用于解释"没问"为何不等于"没有"。 */
  missing: number;
}
export interface Coverage {
  target: string;
  kind: Kind;
  sector: Sector;
  outcome: Outcome;
  submission: string;
  decision: string;
  returnHash: string;
  reviewHash: string;
  schema: string;
  /** 合并基础回执与已采纳补访后的当前口径值。 */
  answers: Answers;
  /** 仅可按旧口径使用的值（旧表指标、未被新版本沿用）。 */
  legacyAnswers: Answers;
  transition: TransitionClass;
  /** 新口径下仍缺、等待补访的指标（缺项，绝不按零处理）。 */
  outstanding: string[];
  /** 该对象按旧口径统计的指标集合（旧表、未被新版本沿用）。 */
  legacyScope: string[];
  supplements: { submission: string; decision: string; adopt: string[] }[];
}
export interface GroupTotal {
  count: number;
  collected: number;
  absent: number;
  refused: number;
  outsideScope: number;
  /** 换表过渡三档计数。 */
  transition: Record<TransitionClass, number>;
  /** 新口径：当前版本指标，含同义沿用与已补访值。 */
  sums: Answers;
  observed: Answers;
  /** 旧口径：只存在于旧表、未被新版本沿用的指标。 */
  legacySums: Answers;
  legacyObserved: Answers;
  /** 每个指标可复查的覆盖范围与分母（新/旧口径分别给出）。 */
  denominators: Record<string, { scope: "new" | "legacy"; stat: MetricStat }>;
}
export interface Closure {
  id: string;
  campaign: string;
  district: string;
  frame: string;
  stamp: Mark;
  coverage: Coverage[];
  incidents: {id:string;target:string;sig:string;stamp?:Mark}[];
  totals: GroupTotal;
  hash: string;
}
export interface Release {
  id: string;
  campaign: string;
  label: string;
  frame: string;
  stamp: Mark;
  districts: { district: string; closure: string; digest: string; totals: GroupTotal }[];
  totals: GroupTotal;
  byKind: Record<Kind, GroupTotal>;
  bySector: Record<Sector, GroupTotal>;
  hash: string;
}
export interface Publications {
  closures: Record<string, Closure>;
  releases: Record<string, Release>;
}

function acceptedReturns(records: Returns, campaign: string, target: string) {
  const results = targetReturns(records, campaign, target).filter(item => item.status === "accepted");
  need(results.length >= 1, "COVERAGE_OPEN", "对象缺少已接受登记：" + target);
  // 基础回执是唯一不带 supplementOf 的接受回执；补访回执可能有多条。
  const bases = results.filter(item => !item.supplementOf);
  need(bases.length === 1, "COVERAGE_CONFLICT", "对象存在多条基础有效登记：" + target);
  const base = bases[0]!;
  const supplements = results.filter(item => item.supplementOf === base.id)
    .sort((a, b) => a.received.when - b.received.when || a.id.localeCompare(b.id));
  return {base, supplements};
}

function buildCoverage(
  target: Target, campaign: Campaign, records: Returns, reviews: Review,
  forms: Forms, transitions: Transitions, roster: Roster,
): Coverage {
  const {base, supplements} = acceptedReturns(records, campaign.id, target.id);
  const decision = approved(reviews, base);
  const latest = latestForm(forms, campaign);
  const newRequired = new Set(latest.byKind[target.kind].filter(x => x.required).map(x => x.metric));
  const newAll = new Set(latest.byKind[target.kind].map(x => x.metric));

  // 合并值：基础回执值 + 审核员显式采纳的补访指标，采纳顺序固定且冲突已在审核层拦截。
  const answers: Answers = {...base.answers};
  const legacyAnswers: Answers = {};
  const supplementRefs: Coverage["supplements"] = [];
  for (const item of supplements) {
    const vote = approved(reviews, item);
    supplementRefs.push({submission: item.id, decision: vote.id, adopt: [...vote.adopt]});
    for (const metric of vote.adopt) {
      const value = item.answers[metric as Metric];
      if (value !== undefined) {
        answers[metric as Metric] = value;
      }
    }
  }

  let transition: TransitionClass;
  const outstanding: string[] = [];
  const legacyScope: string[] = [];
  if (base.outcome !== "collected") {
    transition = "legacy";
  } else if (base.schema === latest.id) {
    transition = "new";
    for (const metric of newRequired) {
      if (answers[metric] === undefined) {
        outstanding.push(metric);
      }
    }
    need(outstanding.length === 0, "COVERAGE_OPEN", "新表必填项缺失：" + target.id);
  } else {
    const declaration = transitionChain(transitions, forms, campaign, base.schema);
    need(declaration, "TRANSITION_MISSING",
      "旧表记录 " + target.id + " 缺少到当前版本的过渡说明，无法封存", 409);
    const rules = new Map(declaration.byKind[target.kind].map(x => [x.metric, x.disposition]));
    // 旧表指标中，凡未被新版本沿用的，值只进入旧口径。
    for (const [metric, value] of Object.entries(base.answers)) {
      if (rules.get(metric as Metric) === "legacy" || !newAll.has(metric as Metric)) {
        legacyAnswers[metric as Metric] = value;
        delete answers[metric as Metric];
        legacyScope.push(metric);
      }
    }
    for (const metric of newRequired) {
      if (answers[metric] === undefined) {
        outstanding.push(metric);
      }
    }
    if (outstanding.length === 0) {
      transition = "new";
    } else {
      // 待补访必须有在途或已放弃的补访派工，否则封存会漏责任。
      const supplementTasks = Object.values(roster.assignments).filter(item =>
        item.campaign === campaign.id && item.target === target.id && item.supplementOf === base.assignment);
      need(supplementTasks.length > 0, "SUPPLEMENT_OPEN",
        "对象仍待补访且未安排补访派工：" + target.id + "（" + outstanding.join("、") + "）", 409);
      transition = supplementTasks.some(item => !item.withdrawn && !item.completed) ? "pending" : "legacy";
    }
  }

  return {
    target: target.id, kind: target.kind, sector: target.sector, outcome: base.outcome,
    submission: base.id, decision: decision.id, returnHash: base.hash, reviewHash: decision.hash,
    schema: base.schema, answers, legacyAnswers, transition, outstanding, legacyScope,
    supplements: supplementRefs,
  };
}

export function coverageFor(
  campaign: Campaign, district: string, records: Returns, reviews: Review,
  forms: Forms, transitions: Transitions, roster: Roster,
) {
  const rows: Coverage[] = [];
  const missing: string[] = [];
  for (const target of districtTargets(campaign, district)) {
    const accepted = targetReturns(records, campaign.id, target.id).some(item => item.status === "accepted");
    if (!accepted) {
      missing.push(target.id);
      continue;
    }
    rows.push(buildCoverage(target, campaign, records, reviews, forms, transitions, roster));
  }
  return {rows, missing};
}

/** 封存前检查：待审核回执必须先审结，避免封存后数据再变化。 */
export function pendingReturns(records: Returns, campaign: string, district: string): string[] {
  return Object.values(records.entries)
    .filter(item => item.campaign === campaign && item.district === district && item.status === "pending")
    .map(item => item.id);
}

function collectMetrics(rows: Coverage[]): { metric: string; scope: "new" | "legacy" }[] {
  const found = new Map<string, "new" | "legacy">();
  for (const row of rows) {
    for (const metric of Object.keys(row.answers)) {
      found.set(metric, "new");
    }
    for (const metric of Object.keys(row.legacyAnswers)) {
      if (!found.has(metric)) {
        found.set(metric, "legacy");
      }
    }
  }
  return [...found.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([metric, scope]) => ({metric, scope}));
}

/** 全发布范围的指标口径宇宙，保证每个分组对同一指标都给出口径项（不适用时分母为 0）。 */
export function metricUniverse(forms: Forms, campaign: Campaign, allRows: Coverage[]) {
  const found = new Map<string, "new" | "legacy">();
  for (const kind of kinds) {
    for (const rule of latestForm(forms, campaign).byKind[kind]) {
      found.set(rule.metric, "new");
    }
  }
  for (const row of allRows) {
    for (const metric of row.legacyScope) {
      if (!found.has(metric)) {
        found.set(metric, "legacy");
      }
    }
  }
  return [...found.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([metric, scope]) => ({metric, scope}));
}

export function totals(
  rows: Coverage[], forms: Forms, campaign: Campaign,
  universe: { metric: string; scope: "new" | "legacy" }[] = collectMetrics(rows),
): GroupTotal {
  const sums: Answers = {};
  const observed: Answers = {};
  const legacySums: Answers = {};
  const legacyObserved: Answers = {};
  const denominators: GroupTotal["denominators"] = {};
  const latest = latestForm(forms, campaign);
  const newMetricByKind = new Map<Kind, Set<string>>(
    kinds.map(kind => [kind, new Set(latest.byKind[kind].map(x => x.metric))]),
  );
  for (const {metric, scope} of universe) {
    let sum = 0;
    let count = 0;
    let denominator = 0;
    for (const row of rows) {
      // 分母按口径与对象类型确定：新口径只在当前版本含该指标的类型上计数；
      // 旧口径只在基础记录（旧表）声明为旧口径的类型范围内计数。
      const inScope = scope === "new"
        ? newMetricByKind.get(row.kind)!.has(metric)
        : row.legacyScope.includes(metric);
      if (!inScope) {
        continue;
      }
      denominator += 1;
      const bag = scope === "new" ? row.answers : row.legacyAnswers;
      const value = bag[metric as Metric];
      if (value !== undefined) {
        sum = boundedSum([sum, value]);
        count += 1;
      }
    }
    denominators[metric] = {
      scope,
      stat: {sum, observed: count, denominator, missing: denominator - count},
    };
    if (scope === "new") {
      sums[metric as Metric] = sum;
      observed[metric as Metric] = count;
    } else {
      legacySums[metric as Metric] = sum;
      legacyObserved[metric as Metric] = count;
    }
  }
  const transition: Record<TransitionClass, number> = {new: 0, pending: 0, legacy: 0};
  for (const row of rows) {
    transition[row.transition] += 1;
  }
  return {
    count: rows.length,
    collected: rows.filter(row => row.outcome === "collected").length,
    absent: rows.filter(row => row.outcome === "absent").length,
    refused: rows.filter(row => row.outcome === "refused").length,
    outsideScope: rows.filter(row => row.outcome === "outside-scope").length,
    transition, sums, observed, legacySums, legacyObserved, denominators,
  };
}

export function closureFor(publications: Publications,campaign: string,district: string): Closure | undefined {
  return Object.values(publications.closures).find(x=>x.campaign===campaign && x.district===district);
}
export function ensureWritable(publications: Publications,campaign: Campaign,district: string): void {
  need(!closureFor(publications,campaign.id,district),"DISTRICT_CLOSED","该区域已封存");
}
export function closeDistrict(
  publications: Publications,campaign: Campaign,records: Returns,reviews: Review,
  forms: Forms, transitions: Transitions, roster: Roster,
  raw:unknown,actor:Actor,stamp:Mark,incidents:Closure["incidents"],
): Closure {
  permission(actor,"coordinator");
  const input=object(raw,"分区封存");
  const id=code(input.id,"封存凭据编号");
  const district=code(input.district,"区域");
  inDistrict(actor,district);
  ensureWritable(publications,campaign,district);
  need(!publications.closures[id],"CLOSURE_EXISTS","封存编号已使用");
  need(stamp.when>=campaign.closes,"CLOSE_EARLY","须等现场登记期结束后封存");
  const frame=frameReady(campaign);
  const open = pendingReturns(records, campaign.id, district);
  need(!open.length,"COVERAGE_PENDING","区域仍有待审核回执，请先审结："+open.slice(0,12).join("、"));
  const current=coverageFor(campaign,district,records,reviews,forms,transitions,roster);
  need(!current.missing.length,"COVERAGE_OPEN","仍有未核准对象："+current.missing.slice(0,12).join("、"));
  // 用全批次指标宇宙生成分母，保证跨区域汇总时同指标口径项齐全、可相加复核。
  const universe=metricUniverse(forms,campaign,current.rows);
  const terms={id,campaign:campaign.id,district,frame,stamp,
    coverage:current.rows,incidents,totals:totals(current.rows,forms,campaign,universe)};
  const closure={...terms,hash:digest(terms)};
  publications.closures[id]=closure;
  return closure;
}

function closures(publications: Publications,campaign: Campaign,actor:Actor): Closure[] {
  const frame=frameReady(campaign);
  return Object.keys(campaign.districts).sort().map(district=>{
    inDistrict(actor,district);
    const item=present(closureFor(publications,campaign.id,district),"区域封存："+district);
    const {hash,...terms}=item;
    need(frame===item.frame && digest(terms)===hash,"CLOSURE_HASH","封存凭据与当前名录不匹配");
    const targetIds=districtTargets(campaign,district).map(item=>item.id);
    need(targetIds.join(",")===item.coverage.map(row=>row.target).join(","),
      "CLOSURE_SCOPE","区域封存对象与名录不匹配");
    return item;
  });
}
export function publish(
  publications:Publications,campaign:Campaign,forms:Forms,
  raw:unknown,actor:Actor,stamp:Mark,
): Release {
  permission(actor,"publisher");
  const input=object(raw,"发布");
  const id=code(input.id,"发布编号");
  need(!publications.releases[id],"RELEASE_EXISTS","发布编号已使用");
  need(!Object.values(publications.releases).some(x=>x.campaign===campaign.id),"CAMPAIGN_PUBLISHED","批次已发布");
  const accepted=closures(publications,campaign,actor);
  const all=accepted.flatMap(item=>item.coverage);
  const universe=metricUniverse(forms,campaign,all);
  const terms={
    id,campaign:campaign.id,frame:frameReady(campaign),label:string(input.label,"发布名称"),stamp,
    districts:accepted.map(item=>({district:item.district,closure:item.id,digest:item.hash,totals:item.totals})),
    totals:totals(all,forms,campaign,universe),
    byKind:Object.fromEntries(kinds.map(kind=>[kind,
      totals(all.filter(row=>row.kind===kind),forms,campaign,universe)])) as Release["byKind"],
    bySector:Object.fromEntries(sectors.map(sector=>[sector,
      totals(all.filter(row=>row.sector===sector),forms,campaign,universe)])) as Release["bySector"],
  };
  const release={...terms,hash:digest(terms)};
  publications.releases[id]=release;
  return release;
}
export function releaseAt(publications:Publications,campaign:Campaign,raw:unknown,actor:Actor):Release {
  permission(actor,"publisher","coordinator","reviewer");
  const release=present(publications.releases[code(raw)],"发布件");
  need(release.campaign===campaign.id,"RELEASE_SCOPE","发布件不属于此批次");
  for (const item of release.districts) {
    inDistrict(actor,item.district);
  }
  return release;
}
export function compareRelease(publications:Publications,release:Release) {
  const {hash,...terms}=release;
  const corrupt=release.districts.filter(row=>{
    const closure=publications.closures[row.closure];
    if (!closure) {
      return true;
    }
    const {hash:seal,...material}=closure;
    return seal!==row.digest || digest(material)!==seal;
  }).map(x=>x.district);
  const verified=digest(terms)===hash && !corrupt.length;
  return {id:release.id,verified,corrupt,hash};
}

import { code, digest, enumeration, list, need, object, unique } from "../core/values.js";
import type { Actor, Mark } from "../core/values.js";
import { kinds } from "../frame/directory.js";
import type { Campaign, Kind } from "../frame/directory.js";
import type { Form, Forms, Metric } from "./schema.js";
import { formAt } from "./schema.js";

export type Disposition = "reuse" | "supplement" | "legacy";
export const dispositions = ["reuse", "supplement", "legacy"] as const;
export interface MetricTransition {
  metric: Metric;
  disposition: Disposition;
}
export interface FormTransition {
  id: string;
  campaign: string;
  from: string;
  to: string;
  byKind: Record<Kind, MetricTransition[]>;
  stamp: Mark;
  hash: string;
}
export interface Transitions {
  declarations: Record<string, FormTransition>;
}
export const emptyTransitions = (): Transitions => ({declarations: {}});

function parseRows(raw: unknown, label: string): MetricTransition[] {
  const rows = list(raw, label, value => {
    const row = object(value, "指标过渡说明");
    return {
      metric: enumeration(row.metric, ["areaSqm", "headCount", "workers",
        "areaSelf", "areaManaged", "facilityUse"], "指标"),
      disposition: enumeration(row.disposition, dispositions, "过渡口径"),
    };
  }, 1, 12);
  unique(rows.map(row => row.metric), "指标");
  return rows;
}

export function publishTransition(
  transitions: Transitions, forms: Forms, campaign: Campaign,
  raw: unknown, actor: Actor, stamp: Mark,
): FormTransition {
  need(actor.role === "coordinator", "ROLE", "当前角色不能执行此操作", 403);
  const data = object(raw, "换表过渡说明");
  const id = code(data.id, "过渡说明编号");
  need(!transitions.declarations[id], "TRANSITION_EXISTS", "过渡说明编号已使用");
  const fromForm = formAt(forms, campaign, data.from);
  const toForm = formAt(forms, campaign, data.to);
  need(toForm.effectiveAt > fromForm.effectiveAt, "TRANSITION_ORDER",
    "新版本生效时刻须晚于旧版本", 400);
  need(!Object.values(transitions.declarations).some(x =>
    x.campaign === campaign.id && x.from === fromForm.id && x.to === toForm.id),
    "TRANSITION_EXISTS", "这两个表版本的过渡说明已存在");
  const input = object(data.byKind, "分类过渡说明");
  need(Object.keys(input).length === kinds.length, "TRANSITION_COVERAGE", "每种对象都应有过渡说明", 400);
  const byKind = {} as Record<Kind, MetricTransition[]>;
  for (const kind of kinds) {
    const rows = parseRows(input[kind], kind + " 指标过渡说明");
    const oldMetrics = new Set(fromForm.byKind[kind].map(x => x.metric));
    const newMetrics = new Set(toForm.byKind[kind].map(x => x.metric));
    for (const row of rows) {
      need(oldMetrics.has(row.metric), "TRANSITION_SCOPE",
        "旧表 " + kind + " 没有该指标，无需声明过渡：" + row.metric, 400);
      if (row.disposition === "reuse") {
        need(newMetrics.has(row.metric), "TRANSITION_SCOPE",
          "标记为同义沿用的指标必须仍存在于新版本：" + row.metric, 400);
      }
      if (row.disposition === "supplement") {
        need(!newMetrics.has(row.metric), "TRANSITION_SCOPE",
          "同义指标应走补访项而非沿用说明：" + row.metric, 400);
      }
    }
    const declared = new Set(rows.map(x => x.metric));
    for (const metric of oldMetrics) {
      need(declared.has(metric), "TRANSITION_COVERAGE",
        kind + " 旧指标缺少过渡说明：" + metric, 400);
    }
    for (const metric of newMetrics) {
      const carried = rows.find(x => x.metric === metric);
      if (!carried) {
        // 新版本新增指标默认需要补访，旧表本身问不到。
        rows.push({metric, disposition: "supplement"});
      }
    }
    unique(rows.map(x => x.metric), "指标");
    byKind[kind] = rows;
  }
  const terms = {id, campaign: campaign.id, from: fromForm.id, to: toForm.id, byKind};
  const declaration = {...terms, stamp, hash: digest(terms)};
  transitions.declarations[id] = declaration;
  return declaration;
}

export function transitionBetween(
  transitions: Transitions, campaign: string, fromId: string, toId: string,
): FormTransition | undefined {
  return Object.values(transitions.declarations).find(x =>
    x.campaign === campaign && x.from === fromId && x.to === toId);
}

/** 沿表版本链找到从 baseSchema 出发、目标为最新版本的过渡说明。 */
export function transitionChain(
  transitions: Transitions, forms: Forms, campaign: Campaign, baseSchema: string,
): FormTransition | undefined {
  const versions = Object.values(forms.versions)
    .filter(x => x.campaign === campaign.id)
    .sort((a, b) => a.effectiveAt - b.effectiveAt);
  const start = versions.findIndex(x => x.id === baseSchema);
  if (start < 0 || start === versions.length - 1) {
    return undefined;
  }
  let current = baseSchema;
  for (let i = start + 1; i < versions.length; i += 1) {
    const next = versions[i]!;
    const step = transitionBetween(transitions, campaign.id, current, next.id);
    if (!step) {
      return undefined;
    }
    if (i === versions.length - 1) {
      return step;
    }
    current = next.id;
  }
  return undefined;
}

export function dispositionOf(
  declaration: FormTransition, kind: Kind, metric: string,
): Disposition | undefined {
  return declaration.byKind[kind].find(x => x.metric === metric)?.disposition;
}

export function latestForm(forms: Forms, campaign: Campaign): Form {
  return [...Object.values(forms.versions).filter(x => x.campaign === campaign.id)]
    .sort((a, b) => b.effectiveAt - a.effectiveAt)[0]!;
}

export function transitionSummary(declaration: FormTransition, kind: Kind, form: Form) {
  const rows = declaration.byKind[kind];
  return {
    id: declaration.id, from: declaration.from, to: declaration.to,
    reuse: rows.filter(x => x.disposition === "reuse").map(x => x.metric),
    supplement: rows.filter(x => x.disposition === "supplement").map(x => x.metric),
    legacy: rows.filter(x => x.disposition === "legacy").map(x => x.metric),
    required: form.byKind[kind].filter(x => x.required).map(x => x.metric),
  };
}

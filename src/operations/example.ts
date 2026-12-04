import { digest } from "../core/values.js";
import type { Actor } from "../core/values.js";
import type { Form, Requirement } from "../forms/schema.js";
import type { MetricTransition } from "../forms/transition.js";

export const origin=Date.UTC(2027,0,1,1);
export const hour=3_600_000;
export const end=origin+2*hour;
export const pivot=origin+hour;
export const north="north";
export const south="south";
export const campaign="pilot";
export const actors={
  desk:{id:"desk1",role:"coordinator",districts:[north,south]},
  northField:{id:"runner1",role:"enumerator",districts:[north]},
  southField:{id:"runner2",role:"enumerator",districts:[south]},
  reviewer:{id:"checker",role:"reviewer",districts:[north,south]},
  publisher:{id:"archive",role:"publisher",districts:[north,south]},
} satisfies Record<string,Actor>;

const area:Requirement={metric:"areaSqm",label:"经营面积平方米",min:1,max:120_000,required:true};
const workers:Requirement={metric:"workers",label:"经营从业人数",min:0,max:1_000_000,required:true};
const heads:Requirement={metric:"headCount",label:"常年畜禽存栏",min:0,max:10_000,required:false};
// 新版把经营面积拆成自营、代管，并新增设施使用情况。
const areaSelf:Requirement={metric:"areaSelf",label:"自营面积平方米",min:0,max:120_000,required:true};
const areaManaged:Requirement={metric:"areaManaged",label:"代管面积平方米",min:0,max:120_000,required:true};
const facility:Requirement={metric:"facilityUse",label:"在用设施数",min:0,max:1_000_000,required:false};
export const byKind:Form["byKind"]={
  household:[area,heads],
  enterprise:[area,workers,heads],
  committee:[area,workers],
  township:[area,workers],
};
export const byKindV2:Form["byKind"]={
  household:[areaSelf,areaManaged,heads,facility],
  enterprise:[areaSelf,areaManaged,workers,heads,facility],
  committee:[areaSelf,areaManaged,workers,facility],
  township:[areaSelf,areaManaged,workers,facility],
};
/**
 * 主管声明的换表过渡口径：
 * - headCount 两版同义，沿用；
 * - areaSqm 与拆分后的自营/代管含义不同，只按旧口径发布；
 * - workers 仅企业等类型同义沿用；
 * - areaSelf、areaManaged、facilityUse 为新版新增，默认需补访（声明里可省略）。
 */
export function transitionRowsV1V2(kind:keyof Form["byKind"]):MetricTransition[] {
  const legacy=byKind[kind].filter(x=>x.metric==="areaSqm").map(x=>({metric:x.metric,disposition:"legacy" as const}));
  const reuse=byKind[kind].filter(x=>x.metric!=="areaSqm")
    .map(x=>({metric:x.metric,disposition:"reuse" as const}));
  return [...legacy,...reuse];
}
export const transitionV1V2={
  id:"t1-v2",from:"v1",to:"v2",
  byKind:{
    household:transitionRowsV1V2("household"),
    enterprise:transitionRowsV1V2("enterprise"),
    committee:transitionRowsV1V2("committee"),
    township:transitionRowsV1V2("township"),
  },
};
export const demoCampaign={
  id:campaign,label:"合成农业经营登记",opens:origin,closes:end,
  districts:[{id:north,label:"北区示例"},{id:south,label:"南区示例"}],
};
export const northTargets=[
  {id:"house",district:north,kind:"household",sector:"crop",locator:"北区虚拟路点一"},
  {id:"unit",district:north,kind:"enterprise",sector:"livestock",locator:"北区虚拟路点二"},
];
export const southTargets=[
  {id:"village",district:south,kind:"committee",sector:"support",locator:"南区虚拟路点一"},
];
export const firstForm={id:"v1",effectiveAt:origin,byKind};
export const secondForm={id:"v2",effectiveAt:pivot,byKind:byKindV2};
export const northShift={id:"shift-n",district:north,worker:actors.northField.id,start:origin,end,capacity:8};
export const southShift={id:"shift-s",district:south,worker:actors.southField.id,start:origin,end,capacity:4};

export function collected(id:string,target:string,observed:number,answers:Record<string,number>,replaces?:string) {
  return {id,target,observed,outcome:"collected",answers,
    evidence:[digest("合成现场凭证 "+id)],replaces};
}
export function exceptional(id:string,target:string,observed:number,outcome:"absent"|"refused"|"outside-scope",reason:string) {
  return {id,target,observed,outcome,reason,evidence:[digest("合成访问结果 "+id)]};
}

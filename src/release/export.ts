import { boundedSum, canonical, digest, inDistrict, need, permission, present } from "../core/values.js";
import type { Actor } from "../core/values.js";
import type { Campaign } from "../frame/directory.js";
import { kinds, sectors } from "../frame/directory.js";
import type { GroupTotal, Publications, Release } from "./publication.js";
import { compareRelease, releaseAt } from "./publication.js";

export const exportSchema="field-census-csv-2";
type GroupName="district"|"kind"|"sector"|"total";
export interface ExportRow {
  type:GroupName;
  id:string;
  summary:GroupTotal;
}
const baseHeaders=["分组","分组标识","名录对象","已填报","未遇见","拒访","范围外","新口径数","待补访数","仅旧口径数"];
function metricKeys(release:Release):string[] {
  return Object.keys(release.totals.denominators).sort((a,b)=>a.localeCompare(b));
}
function headers(keys:string[]):string[] {
  return [
    ...baseHeaders,
    ...keys.flatMap(metric=>[
      metric+"口径",metric+"合计",metric+"有效数",metric+"分母",metric+"缺测数",
    ]),
  ];
}
function rowValues(row:ExportRow,keys:string[]):(string|number)[] {
  const s=row.summary;
  return [
    row.type,row.id,s.count,s.collected,s.absent,s.refused,s.outsideScope,
    s.transition.new,s.transition.pending,s.transition.legacy,
    ...keys.flatMap(metric=>{
      const info=s.denominators[metric];
      if(!info) {
        return ["","","","",""];
      }
      return [
        info.scope,
        info.scope==="new"
          ? ((s.sums as Record<string,number|undefined>)[metric]??"")
          : ((s.legacySums as Record<string,number|undefined>)[metric]??""),
        info.stat.observed,info.stat.denominator,info.stat.missing,
      ];
    }),
  ];
}
function csvCell(x:string|number):string {
  const text=String(x);
  const safe=/^[=+@\-\t\n\r]/.test(text) && typeof x==="string" ? "'"+text : text;
  return /[\n\r,",]/.test(safe) ? '"' + safe.replaceAll('"','""') + '"' : safe;
}
export function exportRows(release:Release):ExportRow[] {
  return [
    ...release.districts.map(item=>({type:"district" as const,id:item.district,summary:item.totals})),
    ...kinds.map(id=>({type:"kind" as const,id,summary:release.byKind[id]})),
    ...sectors.map(id=>({type:"sector" as const,id,summary:release.bySector[id]})),
    {type:"total",id:release.campaign,summary:release.totals},
  ];
}
function assertSums(rows:GroupTotal[],base:GroupTotal) {
  for (const field of ["count","collected","absent","refused","outsideScope"] as const) {
    need(boundedSum(rows.map(row=>row[field]))===base[field],
      "EXPORT_TOTAL","分组与发布总量不相等："+field,500);
  }
  for (const bucket of ["transition","sums","observed","legacySums","legacyObserved"] as const) {
    const keys=new Set(rows.flatMap(row=>Object.keys(row[bucket])));
    for (const metric of keys) {
      const expected=(base[bucket] as Record<string,unknown>)[metric];
      if(bucket==="transition") {
        const total=boundedSum(rows.map(row=>(row.transition as Record<string,number>)[metric]??0));
        need(total===(base.transition as Record<string,number>)[metric],
          "EXPORT_TOTAL","过渡档位计数有误："+metric,500);
        continue;
      }
      need(boundedSum(rows.map(row=>((row[bucket] as Record<string,number>)[metric])??0))===(expected??0),
        "EXPORT_TOTAL","分组指标支持数量或合计有误："+metric,500);
    }
  }
  for (const metric of Object.keys(base.denominators)) {
    const expected=base.denominators[metric]!.stat;
    const merged={sum:0,observed:0,denominator:0,missing:0};
    for (const row of rows) {
      const info=row.denominators[metric];
      // 该分组类型不适用此指标时口径项存在但分母为 0。
      if(!info) {
        need(false,"EXPORT_TOTAL","分组缺少指标口径项："+metric,500);
      }
      merged.sum=boundedSum([merged.sum,info!.stat.sum]);
      merged.observed+=info!.stat.observed;
      merged.denominator+=info!.stat.denominator;
      merged.missing+=info!.stat.missing;
    }
    need(merged.sum===expected.sum && merged.observed===expected.observed &&
      merged.denominator===expected.denominator && merged.missing===expected.missing,
      "EXPORT_TOTAL","指标分母或缺测数对不平："+metric,500);
  }
}
export function exportRelease(publications:Publications,campaign:Campaign,id:string,actor:Actor) {
  const release=releaseAt(publications,campaign,id,actor);
  const result=compareRelease(publications,release);
  need(result.verified,"RELEASE_HASH","发布件无法通过出处核验");
  assertSums(release.districts.map(x=>x.totals),release.totals);
  assertSums(Object.values(release.byKind),release.totals);
  assertSums(Object.values(release.bySector),release.totals);
  const keys=metricKeys(release);
  const rows=exportRows(release);
  const csv=[headers(keys),...rows.map(row=>rowValues(row,keys))]
    .map(row=>row.map(csvCell).join(",")).join("\r\n")+"\r\n";
  const metadata={schema:exportSchema,release:release.id,campaign:release.campaign,releaseHash:release.hash,
    metrics:keys,rowCount:rows.length,format:"UTF-8, CRLF",deliveredAt:release.stamp.when};
  const checksum=digest({metadata,csv});
  return {metadata,csv,checksum};
}
export function provenance(publications:Publications,campaign:Campaign,releaseId:string,district:string,actor:Actor) {
  permission(actor,"coordinator","reviewer","publisher");
  inDistrict(actor,district);
  const release=present(publications.releases[releaseId],"发布件");
  need(release.campaign===campaign.id,"RELEASE_SCOPE","发布件不属于此批次");
  const link=present(release.districts.find(x=>x.district===district),"发布区域");
  const closure=present(publications.closures[link.closure],"区域封存");
  const {hash,...body}=closure;
  need(digest(body)===hash && hash===link.digest && closure.frame===release.frame,
    "CLOSURE_HASH","区域封存与发布件指纹不符");
  return {release:release.id,closure:closure.id,verified:true,frame:closure.frame,stamp:closure.stamp,
    totals:closure.totals,coverage:closure.coverage.map(
      ({target,outcome,submission,decision,returnHash,reviewHash,schema,transition,outstanding,
        legacyAnswers,answers,supplements})=>
      ({target,outcome,submission,decision,returnHash,reviewHash,schema,transition,outstanding,
        answers,legacyAnswers,supplements}))};
}
export function compareExports(first:ReturnType<typeof exportRelease>,second:ReturnType<typeof exportRelease>) {
  return {sameRelease:first.metadata.releaseHash===second.metadata.releaseHash,
    identical:canonical(first)===canonical(second)};
}

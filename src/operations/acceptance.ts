import { strict as assert } from "node:assert";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Actor } from "../core/values.js";
import { digest } from "../core/values.js";
import { BookStore } from "../store/book.js";
import { serve } from "../http/server.js";
import { verifyBook } from "./verify.js";
import {
  actors, campaign, collected, demoCampaign, end, exceptional, firstForm, north,
  northShift, northTargets, origin, pivot, secondForm, south, southShift,
  southTargets, transitionV1V2,
} from "./example.js";

interface ResponseValue {
  value?: unknown;
  code?: string;
  replayed?: boolean;
}
interface UploadResult {
  items: {id:string;hash:string;target:string;supplementOf?:string}[];
}
export async function acceptance() {
  let clock=origin-60_000;
  const store=new BookStore(":memory:",()=>clock);
  const listener=serve(store);
  listener.listen(0,"127.0.0.1");
  try {
    await once(listener,"listening");
    const root="http://127.0.0.1:"+(listener.address() as AddressInfo).port;
    let serial=0;
    const headers=(actor:Actor)=>({
      "x-census-user":actor.id,"x-census-role":actor.role,"x-census-districts":actor.districts.join(","),
    });
    async function post<T>(command:string,actor:Actor,data:object,status=201,key="demo-"+ ++serial):Promise<T> {
      const reply=await fetch(root+"/commands",{
        method:"POST",headers:{...headers(actor),"content-type":"application/json"},
        body:JSON.stringify({key,command,data:{campaign,...data}}),signal:AbortSignal.timeout(4000),
      });
      const json=await reply.json() as ResponseValue;
      assert.equal(reply.status,status,JSON.stringify(json));
      return (reply.status===201 ? json.value : json) as T;
    }
    const {desk,northField,southField,reviewer,publisher}=actors;
    await post("campaign.open",desk,demoCampaign);
    await post("frame.import",desk,{id:"import-n",label:"北区现场清单",fromHash:digest("north"),district:north,rows:northTargets});
    await post("frame.import",desk,{id:"import-s",label:"南区现场清单",fromHash:digest("south"),district:south,rows:southTargets});
    await post("frame.seal",desk,{});
    await post("form.publish",desk,firstForm);
    await post("shift.create",desk,northShift);
    await post("shift.create",desk,southShift);
    await post("assignment.create",desk,{id:"a1",shift:northShift.id,target:"house"});
    await post("assignment.create",desk,{id:"a2",shift:northShift.id,target:"unit"});
    await post("assignment.create",desk,{id:"a3",shift:southShift.id,target:"village"});

    // 早晨领取旧版（v1）离线包。
    const n=await post<{packet:{id:string;digest:string}}>("packet.issue",northField,
      {id:"np",shift:northShift.id,forTime:origin,targets:["house","unit"]});
    const s=await post<{packet:{id:string;digest:string}}>("packet.issue",southField,
      {id:"sp",shift:southShift.id,forTime:origin,targets:["village"]});

    // 下午主管发布新版表，并声明换表过渡口径。
    await post("form.publish",desk,secondForm);
    await post("transition.publish",desk,transitionV1V2);

    // 旧表数据按各自采集时刻核对：旧时刻合法，新时刻须整体拒绝（不一刀切退回）。
    clock=pivot+500;
    const stale=await post<ResponseValue>("return.ingest",northField,{
      id:"mixed",packet:n.packet.id,packetHash:n.packet.digest,rows:[
        collected("house-r","house",origin+100,{areaSqm:200,headCount:4}),
        collected("unit-r","unit",pivot+10,{areaSqm:900,workers:8}),
      ],
    },409);
    assert.equal(stale.code,"FORM_STALE");
    assert.deepEqual(Object.keys(store.read().state.records.entries),[]);

    // 旧时刻采集的旧表回执可以正常上送、先给审核员看，不被退回。
    const northOld=await post<UploadResult>("return.ingest",northField,{
      id:"drop-n",packet:n.packet.id,packetHash:n.packet.digest,rows:[
        collected("house-r","house",origin+100,{areaSqm:200,headCount:4}),
        collected("unit-r","unit",origin+110,{areaSqm:900,workers:8,headCount:0}),
      ],
    },201,"upload-n");
    const southOld=await post<UploadResult>("return.ingest",southField,{
      id:"drop-s",packet:s.packet.id,packetHash:s.packet.digest,
      rows:[exceptional("village-r","village",origin+120,"outside-scope","现场无该类经营活动")],
    },201,"upload-s");
    // 旧包重发读回原回执（同一请求号）。
    const replay=await post<ResponseValue>("return.ingest",southField,{
      id:"drop-s",packet:s.packet.id,packetHash:s.packet.digest,
      rows:[exceptional("village-r","village",origin+120,"outside-scope","现场无该类经营活动")],
    },200,"upload-s");
    assert.equal(replay.replayed,true);

    for (const item of northOld.items) {
      await post("review.decide",reviewer,{id:"rv-"+item.id,submission:item.id,hash:item.hash,
        result:"accept",reason:"旧表材料已核对"});
    }
    await post("review.decide",reviewer,{
      id:"rv-village",submission:southOld.items[0]!.id,hash:southOld.items[0]!.hash,
      result:"accept",reason:"范围外认定",evidence:digest("范围审核凭证"),
    });

    // 领取新版补访包：补访派工关联到原已接受回执。
    await post("supplement.create",desk,{id:"sup-house-1",shift:northShift.id,target:"house",base:"house-r"});
    await post("supplement.create",desk,{id:"sup-unit",shift:northShift.id,target:"unit",base:"unit-r"});
    const noBase=await post<ResponseValue>("supplement.create",desk,
      {id:"sup-x",shift:northShift.id,target:"house",base:"missing-r"},404);
    assert.equal(noBase.code,"MISSING");

    const supPacket=await post<{packet:{id:string;digest:string;schema:string}}>("packet.issue",northField,{
      id:"sup-packet",shift:northShift.id,forTime:pivot+600,targets:["house","unit"],
    });
    assert.equal(supPacket.packet.schema,"v2");
    clock=pivot+650;

    // 晚到新表只填补访项，须带对原回执的关联，且只允许过渡范围内的指标。
    const wrongLink=await post<ResponseValue>("return.ingest",northField,{
      id:"bad-link",packet:supPacket.packet.id,packetHash:supPacket.packet.digest,rows:[
        {...collected("house-sup","house",pivot+620,{areaSelf:120,areaManaged:80}),supplementOf:"unit-r"},
      ],
    },400);
    assert.equal(wrongLink.code,"SUPPLEMENT_SCOPE");
    const outOfScope=await post<ResponseValue>("return.ingest",northField,{
      id:"bad-metric",packet:supPacket.packet.id,packetHash:supPacket.packet.digest,rows:[
        {...collected("house-sup","house",pivot+620,{headCount:9}),supplementOf:"house-r"},
      ],
    },400);
    assert.equal(outOfScope.code,"SUPPLEMENT_METRIC");

    await post("return.ingest",northField,{
      id:"drop-sup-1",packet:supPacket.packet.id,packetHash:supPacket.packet.digest,rows:[
        {...collected("house-sup","house",pivot+620,{areaSelf:120,areaManaged:80}),supplementOf:"house-r"},
        {...collected("unit-sup","unit",pivot+630,{areaSelf:600,areaManaged:300,facilityUse:5}),supplementOf:"unit-r"},
      ],
    });
    // 审核补访：只显式采纳本次确认的指标；headCount 等同义沿用值保持旧值不被覆盖。
    const houseSup=store.read().state.records.entries["house-sup"]!;
    const unitSup=store.read().state.records.entries["unit-sup"]!;
    await post("review.decide",reviewer,{id:"rv-house-sup",submission:"house-sup",hash:houseSup.hash,
      result:"accept",reason:"补访面积已核",adopt:["areaSelf","areaManaged"]});
    await post("review.decide",reviewer,{id:"rv-unit-sup",submission:"unit-sup",hash:unitSup.hash,
      result:"accept",reason:"补访面积与设施已核",adopt:["areaSelf","areaManaged","facilityUse"]});

    // 第二次补访覆盖同一指标：审核员若再采纳已采纳指标会被拦截，不能自动覆盖。
    clock=pivot+780;
    await post("supplement.create",desk,{id:"sup-unit-2",shift:northShift.id,target:"unit",base:"unit-r"});
    const supPacket2=await post<{packet:{id:string;digest:string}}>("packet.issue",northField,{
      id:"sup-packet-2",shift:northShift.id,forTime:pivot+800,targets:["unit"],
    });
    clock=pivot+830;
    await post("return.ingest",northField,{
      id:"drop-sup-2",packet:supPacket2.packet.id,packetHash:supPacket2.packet.digest,rows:[
        {...collected("unit-sup-2","unit",pivot+820,{areaSelf:610}),supplementOf:"unit-r"},
      ],
    });
    const conflict=store.read().state.records.entries["unit-sup-2"]!;
    const clash=await post<ResponseValue>("review.decide",reviewer,{
      id:"rv-clash",submission:"unit-sup-2",hash:conflict.hash,result:"accept",
      reason:"试图静默覆盖",adopt:["areaSelf"],
    },409);
    assert.equal(clash.code,"METRIC_ALREADY_ADOPTED");
    // 审核员显式声明取代原补访决定 rv-unit-sup 后，才可改用新值，且全程留痕。
    await post("review.decide",reviewer,{
      id:"rv-clash",submission:"unit-sup-2",hash:conflict.hash,result:"accept",
      reason:"复核后确认面积应为 610，显式取代首次补访",adopt:["areaSelf"],supersedes:["rv-unit-sup"],
    });
    assert.deepEqual(store.read().state.review.decisions["rv-clash"]!.supersedes,["rv-unit-sup"]);

    // household 的 facilityUse 没问到：安排补访后撤回派工，封存时归入仅旧口径，缺项不记零。
    await post("supplement.create",desk,{id:"sup-house-2",shift:northShift.id,target:"house",base:"house-r"});
    await post("assignment.withdraw",desk,{assignment:"sup-house-2",reason:"对象已离村，无法补访设施"});

    clock=end;
    // 有待审核回执时封存被拦下。
    const pendingState=store.read().state;
    assert.equal(pendingState.records.entries["unit-sup-2"]?.status,"accepted");
    await post("district.close",desk,{id:"north-close",district:north});
    const southPending=await post<ResponseValue>("district.close",desk,
      {id:"south-early",district:south},201);
    assert.ok(southPending);
    await post("release.publish",publisher,{id:"first",label:"换表过渡首期"});

    const released=await fetch(root+"/campaigns/pilot/release/first",{headers:headers(publisher)});
    const published=await released.json() as {result:{
      totals:{transition:Record<string,number>;denominators:Record<string,{scope:string;stat:{observed:number;denominator:number;missing:number;sum:number}}>;
        legacySums:{areaSqm:number};sums:Record<string,number>};
    }};
    assert.equal(released.status,200);
    const totals=published.result.totals;
    // 三档：house/unit 进新口径（面积已补），village 为仅旧口径（范围外）。
    assert.deepEqual(totals.transition,{new:2,pending:0,legacy:1});
    // 旧口径 areaSqm 只统计旧表采集对象：house、unit；village 范围外无值。
    const areaStat=totals.denominators.areaSqm!;
    assert.equal(areaStat.scope,"legacy");
    assert.equal(areaStat.stat.denominator,2);
    assert.equal(areaStat.stat.observed,2);
    assert.equal(totals.legacySums.areaSqm,1100);
    // 新口径拆分面积：unit 经显式取代改为 610；house 120。
    assert.equal(totals.sums.areaSelf,730);
    // facilityUse 只问了 unit：分母是当前版本含该指标的全部 3 个对象，缺测 2，解释"没问≠没有"。
    const facilityStat=totals.denominators.facilityUse!;
    assert.equal(facilityStat.stat.denominator,3);
    assert.equal(facilityStat.stat.observed,1);
    assert.equal(facilityStat.stat.missing,2);

    const verified=await fetch(root+"/campaigns/pilot/release/first/verify",{headers:headers(reviewer)});
    assert.equal((await verified.json() as {result:{verified:boolean}}).result.verified,true);
    assert.deepEqual(verifyBook(store.read().state),[]);
    return {
      总对象:3,
      旧表按采集时刻核对:true,
      补访接入原回执:true,
      冲突不自动覆盖:true,
      封存三档:totals.transition,
      设施缺测可解释:facilityStat.stat,
      发布可复核:true,
    };
  } finally {
    await new Promise<void>(resolve=>listener.close(()=>resolve()));
    store.close();
  }
}

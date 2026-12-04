import test from "node:test";
import { strict as assert } from "node:assert";
import {
  actors, byKindV2, campaign, collected, demoCampaign, end, firstForm, north,
  northShift, northTargets, origin, pivot, secondForm, transitionV1V2,
} from "../src/operations/example.js";
import { districtStatus, taskQueue, transitionView } from "../src/service/queries.js";
import { monitoring } from "../src/operations/monitor.js";
import { verifyBook } from "../src/operations/verify.js";
import { scenario } from "./setup.js";

const {desk, northField, reviewer}=actors;

/** 只含 household 单对象的北区场景，避免封存时被未登记的其他对象干扰。 */
function singleHousehold() {
  const s=scenario();
  const oneCampaign={...demoCampaign,id:"pilot",districts:[{id:north,label:"仅北区"}]};
  s.act("campaign.open",desk,oneCampaign);
  s.intake(north,[northTargets[0]!]);
  s.act("frame.seal",desk,{});
  s.act("form.publish",desk,firstForm);
  s.act("shift.create",desk,northShift);
  s.act("assignment.create",desk,{id:"a1",shift:northShift.id,target:"house"});
  s.act("form.publish", desk, secondForm);
  s.act("transition.publish", desk, transitionV1V2);
  const packet=s.packet("p-old",northField,northShift.id,["house"],origin);
  return {s, packet};
}

test("缺少过渡说明时，旧表接受记录无法封存并给出明确口径错误", t=>{
  const s=scenario();
  t.after(()=>s.db.close());
  s.prep();
  s.assign();
  s.act("form.publish", desk, secondForm);
  // 故意不发布 transition.publish。
  const {n}=s.issue();
  s.clock(pivot+100);
  s.upload("d-old", northField, n, [
    collected("r1","house",origin+50,{areaSqm:100,headCount:2}),
    collected("r2","unit",origin+50,{areaSqm:50,workers:3}),
  ]);
  s.review("v1","r1","accept");
  s.review("v2","r2","accept");
  s.clock(end);
  assert.throws(()=>s.act("district.close",desk,{id:"seal",district:north}),
    {code:"TRANSITION_MISSING"});
});

test("过渡声明覆盖旧表每个指标，漏报或映射到不存在的指标被拒绝", t=>{
  const s=scenario();
  t.after(()=>s.db.close());
  s.prep();
  s.assign();
  s.act("form.publish", desk, secondForm);
  // household 漏掉 areaSqm 的说明。
  const incomplete={
    id:"bad",from:"v1",to:"v2",
    byKind:{...transitionV1V2.byKind, household:[
      {metric:"headCount",disposition:"reuse"},
    ]},
  };
  assert.throws(()=>s.act("transition.publish",desk,incomplete),{code:"TRANSITION_COVERAGE"});
  // 把旧表不存在的指标标成沿用。
  const ghost={
    id:"ghost",from:"v1",to:"v2",
    byKind:{...transitionV1V2.byKind, household:[
      ...transitionV1V2.byKind.household,
      {metric:"facilityUse",disposition:"reuse"},
    ]},
  };
  assert.throws(()=>s.act("transition.publish",desk,ghost),{code:"TRANSITION_SCOPE"});
});

test("待补访对象可封存为 pending，缺项保留空白且分母可解释", t=>{
  const {s, packet}=singleHousehold();
  t.after(()=>s.db.close());
  s.clock(pivot+100);
  s.upload("d-old", northField, packet, [
    collected("r1","house",origin+50,{areaSqm:100,headCount:2}),
  ]);
  s.review("v1","r1","accept");
  // 安排补访派工但不完成：封存时归入待补访。
  s.act("supplement.create",desk,{id:"sup1",shift:northShift.id,target:"house",base:"r1"});
  // 监控把在途补访呈现为 revisit，登记员任务队列能看到指向原回执的补访任务。
  const board=monitoring(s.db,campaign,north,desk);
  assert.equal(board.items.find(x=>x.id==="house")?.state,"revisit");
  const queue=taskQueue(s.db,northField,campaign);
  const supTask=queue.shifts.flatMap(x=>x.tasks).find(x=>x.id==="sup1");
  assert.equal(supTask?.supplementOf,"a1");
  // 过渡查询明确三分类：headCount 同义沿用，拆分面积需补访，旧 areaSqm 只按旧口径。
  const view=transitionView(s.db,desk,campaign,"house");
  assert.deepEqual(view.transition!.reuse,["headCount"]);
  assert.deepEqual(view.transition!.legacy,["areaSqm"]);
  assert.ok(view.transition!.supplement.includes("areaSelf"));
  assert.ok(view.transition!.supplement.includes("areaManaged"));
  assert.ok(view.transition!.supplement.includes("facilityUse"));
  s.clock(end);
  s.act("district.close",desk,{id:"seal-n",district:north});
  const closure=s.db.read().state.publications.closures["seal-n"]!;
  const row=closure.coverage.find(x=>x.target==="house")!;
  assert.equal(row.transition,"pending");
  assert.deepEqual(row.outstanding.sort(),["areaManaged","areaSelf"]);
  // 缺项不是零：新口径 answers 里没有这两个键，旧面积只在 legacyAnswers。
  assert.equal(row.answers.areaSelf,undefined);
  assert.equal(row.answers.areaManaged,undefined);
  assert.equal(row.legacyAnswers.areaSqm,100);
  const areaSelf=closure.totals.denominators.areaSelf!;
  assert.deepEqual(areaSelf.stat,{sum:0,observed:0,denominator:1,missing:1});
  // 同义沿用的 headCount 仍计入新口径。
  assert.equal(closure.totals.observed.headCount,1);
  const status=districtStatus(s.db,desk,campaign,north);
  assert.deepEqual(status.transitionCounts,{new:0,pending:1,legacy:0});
  assert.deepEqual(verifyBook(s.db.read().state),[]);
});

test("撤回补访派工后封存归入仅旧口径，旧面积不进新口径合计", t=>{
  const {s, packet}=singleHousehold();
  t.after(()=>s.db.close());
  s.clock(pivot+100);
  s.upload("d-old", northField, packet, [
    collected("r1","house",origin+50,{areaSqm:100,headCount:2}),
  ]);
  s.review("v1","r1","accept");
  s.act("supplement.create",desk,{id:"sup1",shift:northShift.id,target:"house",base:"r1"});
  s.act("assignment.withdraw",desk,{assignment:"sup1",reason:"对象已离村"});
  s.clock(end);
  s.act("district.close",desk,{id:"seal-n",district:north});
  const row=s.db.read().state.publications.closures["seal-n"]!.coverage[0]!;
  assert.equal(row.transition,"legacy");
  assert.equal(row.legacyAnswers.areaSqm,100);
  assert.equal(row.answers.areaSqm,undefined);
});

test("补访必须关联已接受回执，且只能填过渡补访指标", t=>{
  const {s, packet}=singleHousehold();
  t.after(()=>s.db.close());
  s.clock(pivot+100);
  s.upload("d-old", northField, packet, [
    collected("r1","house",origin+50,{areaSqm:100,headCount:2}),
  ]);
  // 未接受前不能安排补访。
  assert.throws(()=>s.act("supplement.create",desk,
    {id:"early",shift:northShift.id,target:"house",base:"r1"}),{code:"SUPPLEMENT_STATE"});
  s.review("v1","r1","accept");
  s.act("supplement.create",desk,{id:"sup1",shift:northShift.id,target:"house",base:"r1"});
  const supPacket=s.packet("p-sup",northField,northShift.id,["house"],pivot+200);
  assert.equal(supPacket.schema,"v2");
  s.clock(pivot+250);
  // 关联不存在的回执。
  assert.throws(()=>s.upload("bad",northField,supPacket,[
    {...collected("x","house",pivot+220,{areaSelf:10}),supplementOf:"r2"},
  ]),{code:"MISSING"});
  // 同义沿用指标不能在补访中改写。
  assert.throws(()=>s.upload("reuse",northField,supPacket,[
    {...collected("x","house",pivot+220,{headCount:9}),supplementOf:"r1"},
  ]),{code:"SUPPLEMENT_METRIC"});
  // 正常补访只填拆分面积。
  s.upload("ok",northField,supPacket,[
    {...collected("x","house",pivot+220,{areaSelf:60,areaManaged:40}),supplementOf:"r1"},
  ]);
  const entry=s.db.read().state.records.entries["x"]!;
  assert.equal(entry.supplementOf,"r1");
  // 接受补访但不采纳任何指标：基础值保持不变，不产生自动覆盖。
  s.act("review.decide",reviewer,{id:"d-x",submission:"x",hash:entry.hash,
    result:"accept",reason:"留存备查不调整",adopt:[]});
  s.clock(end);
  s.act("district.close",desk,{id:"seal",district:north});
  const row=s.db.read().state.publications.closures["seal"]!.coverage[0]!;
  assert.equal(row.answers.areaSelf,undefined);
  // 补访未采纳任何新口径值且补访派工已结束，归入仅旧口径。
  assert.equal(row.transition,"legacy");
});

test("同一指标已被前一补访采纳后，静默覆盖被拦截，显式取代可改值并留痕", t=>{
  const {s, packet}=singleHousehold();
  t.after(()=>s.db.close());
  s.clock(pivot+100);
  s.upload("d-old", northField, packet, [
    collected("r1","house",origin+50,{areaSqm:100,headCount:2}),
  ]);
  s.review("v1","r1","accept");
  s.act("supplement.create",desk,{id:"sup1",shift:northShift.id,target:"house",base:"r1"});
  const p1=s.packet("p1",northField,northShift.id,["house"],pivot+200);
  s.clock(pivot+250);
  s.upload("u1",northField,p1,[
    {...collected("s1","house",pivot+220,{areaSelf:60,areaManaged:40}),supplementOf:"r1"},
  ]);
  s.act("review.decide",reviewer,{id:"d1",submission:"s1",hash:s.db.read().state.records.entries["s1"]!.hash,
    result:"accept",reason:"采纳",adopt:["areaSelf","areaManaged"]});
  // 第二条补访派工与回执。
  s.act("supplement.create",desk,{id:"sup2",shift:northShift.id,target:"house",base:"r1"});
  const p2=s.packet("p2",northField,northShift.id,["house"],pivot+400);
  s.clock(pivot+450);
  s.upload("u2",northField,p2,[
    {...collected("s2","house",pivot+420,{areaSelf:77}),supplementOf:"r1"},
  ]);
  const s2=s.db.read().state.records.entries["s2"]!;
  // 不带取代声明直接采纳冲突指标被拦截。
  assert.throws(()=>s.act("review.decide",reviewer,
    {id:"d2",submission:"s2",hash:s2.hash,result:"accept",reason:"静默覆盖",adopt:["areaSelf"]}),
    {code:"METRIC_ALREADY_ADOPTED"});
  // 错误地引用不属于本补访链的决定也被拦截。
  assert.throws(()=>s.act("review.decide",reviewer,
    {id:"d2",submission:"s2",hash:s2.hash,result:"accept",reason:"乱指",adopt:["areaSelf"],supersedes:["nope"]}),
    {code:"SUPERSEDE_SCOPE"});
  // 显式取代首次补访决定 d1 后，可改用新值 77，且决定上保留取代留痕。
  s.act("review.decide",reviewer,{id:"d2",submission:"s2",hash:s2.hash,
    result:"accept",reason:"复核确认改值",adopt:["areaSelf"],supersedes:["d1"]});
  assert.deepEqual(s.db.read().state.review.decisions["d2"]!.supersedes,["d1"]);
  s.clock(end);
  s.act("district.close",desk,{id:"seal",district:north});
  const row=s.db.read().state.publications.closures["seal"]!.coverage[0]!;
  assert.equal(row.answers.areaSelf,77);
  // 未冲突的 areaManaged 仍取首次补访值 40。
  assert.equal(row.answers.areaManaged,40);
  assert.equal(row.transition,"new");
  assert.deepEqual(verifyBook(s.db.read().state),[]);
  // 人为抹掉取代留痕：核验器应识别为未授权的自动覆盖，并同时暴露决定哈希失配。
  const tampered=structuredClone(s.db.read().state);
  delete tampered.review.decisions["d2"]!.supersedes;
  const findings=verifyBook(tampered).map(x=>x.code);
  assert.ok(findings.includes("SUPPLEMENT_CONFLICT"));
  assert.ok(findings.includes("DECISION_LINK"));
});

test("v2 表单结构与过渡口径常量符合换表场景", ()=>{
  // v2 新增设施、拆分面积；v1 的经营面积不再出现在 v2。
  const household=byKindV2.household.map(x=>x.metric);
  assert.ok(household.includes("facilityUse"));
  assert.ok(household.includes("areaSelf"));
  assert.ok(household.includes("areaManaged"));
  assert.ok(!household.includes("areaSqm"));
});


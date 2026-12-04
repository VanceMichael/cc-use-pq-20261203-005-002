import { checkIntakeRows } from "../frame/import_receipts.js";
import { digest } from "../core/values.js";
import { targetReturns } from "../field/returns.js";
import type { Campaign } from "../frame/directory.js";
import type { Book } from "../store/book.js";

export interface Finding {
  campaign:string;
  subject:string;
  code:string;
}
function verifyFrame(campaign:Campaign):boolean {
  return !campaign.sealed || campaign.sealed.digest===digest({
    id:campaign.id,districts:campaign.districts,targets:campaign.targets});
}
export function verifyBook(state:Book):Finding[] {
  const output:Finding[]=[];
  const shifts=Object.values(state.roster.shifts);
  const assignments=Object.values(state.roster.assignments);
  const packets=Object.values(state.roster.packets);
  const returns=Object.values(state.records.entries);
  const decisions=Object.values(state.review.decisions);
  const closures=Object.values(state.publications.closures);
  const transitions=Object.values(state.transitions.declarations);
  function flag(ok:unknown,campaign:string,subject:string,code:string):void {
    if (!ok) {
      output.push({campaign,subject,code});
    }
  }
  for (const campaign of Object.values(state.directory.campaigns)) {
    const id=campaign.id;
    flag(verifyFrame(campaign),id,id,"FRAME_HASH");
    for (const issue of checkIntakeRows(campaign,state.intakes)) {
      output.push({campaign:id,subject:issue.id,code:issue.problem});
    }
    for (const target of Object.values(campaign.targets)) {
      // 未结派工（未撤回、未完成）至多一条；已完成的原派工与补访派工可并存。
      const open=assignments.filter(x=>x.campaign===id && x.target===target.id && !x.withdrawn && !x.completed);
      flag(open.length<=1,id,target.id,"ASSIGNMENT_OVERLAP");
      const results=targetReturns(state.records,id,target.id);
      // 基础回执（不带补访关联）至多一条处于待审或生效；补访回执是独立的后续记录。
      const current=results.filter(x=>(x.status==="accepted" || x.status==="pending") && !x.supplementOf);
      flag(current.length<=1,id,target.id,"RETURN_OVERLAP");
      flag(campaign.districts[target.district],id,target.id,"TARGET_DISTRICT");
      if (open[0]?.completed) {
        flag(current[0]?.status==="accepted" && current[0].assignment===open[0].id,id,target.id,"COMPLETE_WITHOUT_ACCEPT");
      }
    }
    for (const shift of shifts.filter(x=>x.campaign===id)) {
      const load=assignments.filter(x=>x.shift===shift.id && !x.withdrawn);
      flag(load.length<=shift.capacity,id,shift.id,"OVER_CAPACITY");
      flag(load.every(x=>x.worker===shift.worker && x.district===shift.district && x.campaign===id),id,shift.id,"SHIFT_SCOPE");
    }
  }
  for (const declaration of transitions) {
    const {hash,stamp: _stamp,...terms}=declaration;
    flag(hash===digest(terms),declaration.campaign,declaration.id,"TRANSITION_HASH");
    flag(Boolean(state.forms.versions[declaration.from] && state.forms.versions[declaration.to]),
      declaration.campaign,declaration.id,"TRANSITION_FORM");
  }
  for (const task of assignments.filter(x=>x.supplementOf)) {
    const base=assignments.find(x=>x.id===task.supplementOf);
    flag(Boolean(base?.completed) && base?.target===task.target && base?.campaign===task.campaign,
      task.campaign,task.id,"SUPPLEMENT_ASSIGNMENT");
  }
  for (const packet of packets) {
    const {digest:hash,...terms}=packet;
    flag(hash===digest(terms),packet.campaign,packet.id,"PACKET_HASH");
    flag(state.directory.campaigns[packet.campaign]?.sealed?.digest===packet.frame,
      packet.campaign,packet.id,"PACKET_FRAME");
    flag(state.forms.versions[packet.schema]?.campaign===packet.campaign,packet.campaign,packet.id,"PACKET_FORM");
    for (const row of packet.entries) {
      const task=state.roster.assignments[row.assignment];
      flag(task?.target===row.target && task.campaign===packet.campaign &&
        task.shift===packet.shift && task.worker===packet.worker,packet.campaign,packet.id,"PACKET_ASSIGNMENT");
    }
  }
  for (const row of returns) {
    const {hash,status,...terms}=row;
    flag(hash===digest(terms),row.campaign,row.id,"RETURN_HASH");
    const packet=state.roster.packets[row.packet];
    flag(packet?.entries.some(x=>x.target===row.target && x.assignment===row.assignment) &&
      packet.worker===row.agent,row.campaign,row.id,"RETURN_PACKET");
    if (status==="accepted" || status==="returned") {
      const votes=decisions.filter(x=>x.submission===row.id);
      flag(votes.length===1 && votes[0]?.submissionHash===hash &&
        votes[0].result===(status==="accepted" ? "accept" : "send-back"),row.campaign,row.id,"RETURN_REVIEW");
    }
    if (row.replaces) {
      const parent=state.records.entries[row.replaces];
      flag(parent?.target===row.target && parent.assignment===row.assignment &&
        parent.status==="returned",row.campaign,row.id,"RETURN_PREDECESSOR");
    }
    if (row.supplementOf) {
      const base=state.records.entries[row.supplementOf];
      const task=state.roster.assignments[row.assignment];
      flag(base?.target===row.target && base.status==="accepted" &&
        task?.supplementOf===base.assignment,row.campaign,row.id,"SUPPLEMENT_LINK");
      flag(row.outcome==="collected",row.campaign,row.id,"SUPPLEMENT_OUTCOME");
      if (status==="accepted") {
        const vote=decisions.find(x=>x.submission===row.id);
        flag(vote!==undefined && vote.adopt.every(metric=>metric in row.answers),
          row.campaign,row.id,"SUPPLEMENT_ADOPT");
        // 同一指标被两条接受补访采纳时，只有显式取代（supersedes 指向持有该指标的旧决定）才合法。
        // 检查只针对做出取代动作的较新决定；被取代的旧决定本身不构成违规。
        const siblings=targetReturns(state.records,row.campaign,row.target)
          .filter(x=>x.supplementOf===row.supplementOf && x.id!==row.id && x.status==="accepted" &&
            x.received.when<=row.received.when);
        const overridden=new Set(vote?.supersedes ?? []);
        for(const sibling of siblings) {
          const priorVote=decisions.find(d=>d.submission===sibling.id);
          if(!priorVote) {
            continue;
          }
          const shared=vote?.adopt.filter(metric=>priorVote.adopt.includes(metric)).length ?? 0;
          if(shared>0) {
            // 共享指标必须由本次决定显式取代该旧决定；否则视为未授权的自动覆盖。
            flag(overridden.has(priorVote.id),row.campaign,row.id,"SUPPLEMENT_CONFLICT");
          }
        }
      }
    }
  }
  for (const decision of decisions) {
    const {hash,...terms}=decision;
    flag(hash===digest(terms) && state.records.entries[decision.submission]?.hash===decision.submissionHash,
      decision.campaign,decision.id,"DECISION_LINK");
    if(decision.supersedes) {
      for(const older of decision.supersedes) {
        const prior=decisions.find(x=>x.id===older);
        flag(prior!==undefined && prior.target===decision.target,
          decision.campaign,decision.id,"SUPERSEDE_LINK");
      }
    }
  }
  for (const closure of closures) {
    const {hash,...terms}=closure;
    flag(hash===digest(terms),closure.campaign,closure.id,"CLOSURE_HASH");
    flag(state.directory.campaigns[closure.campaign]?.sealed?.digest===closure.frame,
      closure.campaign,closure.id,"CLOSURE_FRAME");
    for (const item of closure.coverage) {
      flag(state.records.entries[item.submission]?.hash===item.returnHash &&
        state.review.decisions[item.decision]?.hash===item.reviewHash,closure.campaign,closure.id,"CLOSURE_LINK");
      // 封存中标记为待补访的对象必须仍有在途补访派工；缺测数与分母必须自洽。
      if (item.transition==="pending") {
        const base=state.records.entries[item.submission]!;
        const openSupplement=assignments.some(x=>x.campaign===closure.campaign &&
          x.target===item.target && x.supplementOf===base.assignment && !x.withdrawn && !x.completed);
        flag(openSupplement,closure.campaign,closure.id,"PENDING_SUPPLEMENT");
        flag(item.outstanding.length>0,closure.campaign,closure.id,"PENDING_OUTSTANDING");
      }
      for (const [metric,info] of Object.entries(closure.totals.denominators)) {
        flag(info.stat.denominator>=info.stat.observed &&
          info.stat.missing===info.stat.denominator-info.stat.observed,
          closure.campaign,closure.id,"DENOMINATOR_"+metric);
      }
    }
  }
  for (const release of Object.values(state.publications.releases)) {
    const {hash,...terms}=release;
    flag(hash===digest(terms),release.campaign,release.id,"RELEASE_HASH");
    flag(release.districts.every(item=>state.publications.closures[item.closure]?.hash===item.digest),
      release.campaign,release.id,"RELEASE_LINK");
  }
  return output.sort((a,b)=>a.campaign.localeCompare(b.campaign) || a.subject.localeCompare(b.subject) || a.code.localeCompare(b.code));
}

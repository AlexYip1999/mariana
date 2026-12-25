import {createInterface} from 'node:readline';
import {appendFileSync,readFileSync} from 'node:fs';
const {name}=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8'))
const send=frame=>console.log(JSON.stringify({jsonrpc:'2.0',...frame}));
const sessionId='review-work';
for await(const line of createInterface({input:process.stdin})) {
  const {method,id,params}=JSON.parse(line)
  if (method==='initialize') send({id,result:{protocolVersion:1,agentInfo:{name}}})
  else if(method==='session/new') send({id,result:{sessionId}})
  else if(method==='session/prompt'){
    const prompt=params.prompt[0].text, req=JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n')))
    const test=req.artifact
    appendFileSync(new URL('../../../calls.ndjson',import.meta.url),JSON.stringify({test,req,prompt})+'\n')
    let answer
    if(req.action==='plan'){
      const {positions,feedback}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"planner"')))
      const {groupId,memberId}=positions.find(s=>s.name==='worker')
      const row=(id,after=[])=>({id,memberId,groupId,after,goal:'task '+id,reason:'assigned by skill',acceptance:'submit data'})
      const steps=[row('D1'),row('D2',['D1'])]
      const p={schemaVersion:2,kind:'plan',strategy:'staged_dag',rationale:'first collect then assemble',steps}
      if (test==='clarify'&&!feedback) answer={kind:'clarification',schemaVersion:2,rationale:'missing',questions:['Which month?']}
      else if (test==='contract'&&!feedback) answer={...p,strategy:'contract_first',steps:steps.slice(0,1)}
      else if(test==='rework')answer={steps}
      else if(test==='workflow-seed')answer={...p,strategy:'single_owner',steps:steps.slice(0,1)}
      else if(['large','limit','over'].includes(test))answer={...p,strategy:'single_owner',steps:[{...steps[0],deliverable:{kind:'text',schema:'text@1',fields:['body']}}]}
      else if(test==='parallel'||test==='contract')answer={...p,strategy:'parallel_contract',steps:[steps[0],row('D2')]}
      else {
        if(test!=='missing-inputs')steps[1].inputs=[]
        if(test==='wrong-text'){
          steps[0].goal='计算 2+2'
          steps[0].acceptance='结果必须等于 4'
          steps[0].humanGate=false
        }
        if(test.startsWith('program'))steps[0].verifier={id:'invoice-rule',version:'1'}
        if(test.startsWith('human'))steps[0].verifier={id:'human',version:'1'}
        if(['fields','verify','inconsistent','consistent'].includes(test)){
          steps[0].deliverable={kind:'json',schema:'invoice@1',fields:['amount','internalNote']}
          steps[0].exports=[{to:'D2',fields:['amount']}]
          steps[1].inputs=[{from:'D1',schema:'invoice@1',fields:['amount']}]
          if(test==='verify'){
            steps[0].deliverable.fields.push('requiredButMissing')
            steps[0].verifier={id:'schema-fields',version:'1'}
          }
          if(test==='fields')steps[0].verifier={id:'schema-fields',version:'1'}
          if(['consistent','inconsistent'].includes(test))steps[1].verifier={id:'monthly-report-consistency',version:'1'}
        }
        answer=p
      }
    }else{
      const evidence=test==='large'?'月'.repeat(12000):test==='limit'?'X'.repeat(1048576):test==='over'?'X'.repeat(1048577):
        test==='wrong-text'?'2+2=5':
        test==='consistent'&&req.order==='D2'?JSON.stringify({amount:120}):
        req.order==='D1'?JSON.stringify({amount:120,internalNote:'SYNTHETIC_ONLY'}):
          JSON.stringify({amount:req.feedback==='CHANGE_AMOUNT_TO_777'?777:999})
      answer={order:req.order,decision:'approved',evidence}
    }
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',messageId:'r',content:{type:'text',text:JSON.stringify(answer)}}}})
    send({id,result:{stopReason:'end_turn'}})
  }
}

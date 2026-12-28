import assert from 'node:assert/strict'
import { execFile as execCb, execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type TaskInput } from '../src/contracts.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { readCodexFinal } from '../src/codex-result.ts'
import { withFeatures } from './test-features.ts'

const execFile = promisify(execCb)
const task = (title: string, options: Partial<TaskInput> = {}): TaskInput =>
  ({title, instructions:title, mode:'live_read', role:'worker', ...options})

async function isolated(run: (c: CoordinatorServer, a: InMemoryExecutorAdapter, work: string) => Promise<void>, codex = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-isolated-')))
  const work = join(root, 'repo')
  mkdirSync(work)
  const a = new InMemoryExecutorAdapter()
  const c = new CoordinatorServer({paths:resolvePaths({homeDir:join(root,'state')}), settings:withFeatures(['agyCliSurface']),
    port:0, adapters:codex ? {'codex-app-server':a} : {memory:a}, watchdogIntervalMs:null,
    residentRouterHandler: async () => ({ reply: '已收到' })})
  try { await c.start(); await run(c,a,work) }
  finally { await c.stop(); rmSync(root,{recursive:true,force:true}) }
}

test('同仓隔离写使用独立路径，缺少 PR 不能放行依赖', () => isolated(async (c,a,work) => {
  const git = (...args:string[]) => execFileSync('git', ['-C',work,...args], {stdio:'pipe'})
  git('init','-b','main')
  git('-c','user.email=test@example.invalid','-c','user.name=Test','commit','--allow-empty','-m','base')
  const tasks = ['alpha','beta'].map(name => task(name,{mode:'write', isolateWorktree:true, gitDeliveryMode:'push_pr'}))
  c.domain.submit({opId:'parallel',workspace:work,message:'parallel',tasks:[...tasks,task('next',{dependencies:['T-01']})]})
  await c.runDispatchTick()
  await c.runDispatchTick()
  const leases = c.domain.store.listLeases()
  assert.equal(new Set(leases.map(l=>l.workspaceDir)).size,2)
  for (const lease of leases) {
    assert.notEqual(lease.workspaceDir,work)
    assert.equal(c.domain.store.getWorkerHandle(lease.assignmentId)?.workspaceDir,lease.workspaceDir)
  }
  const t = c.domain.get('T-01')!
  a.markExited(t.assignmentId!)
  const view = await c.domain.complete(t.id,{assignmentId:t.assignmentId!, generation:t.generation, requirementsVersion:1,
    accepted:true,summary:'no PR'},a)
  assert.notEqual(view.status,'completed')
  assert.ok(!c.domain.runnable().some(t=>t.title==='next'))
}))

test('Codex 公开结果只匹配同一线程最后完成的一轮', () => isolated(async (_c,_a,work) => {
  mkdirSync(join(work,'sessions'))
  const path=join(work,'sessions','rollout-fixture-thread1.jsonl')
  const events = [{type:'session_meta',payload:{id:'thread1'}},{type:'event_msg',payload:{type:'task_complete',turn_id:'r1',last_agent_message:'answer'}}]
  const save = () => writeFileSync(path,events.map(e=>JSON.stringify(e)).join('\n'))
  save()
  assert.equal(readCodexFinal('thread1','r1',work),'answer')
  assert.equal(readCodexFinal('thread1','r0',work),null)
  writeFileSync(path,'\n{"type":"event_msg","payload":{"type":"task_started","turn_id":"r2"}}',{flag:'a'})
  assert.equal(readCodexFinal('thread1','r1',work),null)
}))

test('未确认的追加消息不能被旧报告覆盖，父子目录写入互斥', () => isolated(async (c,a,work) => {
  const child=join(work,'src')
  mkdirSync(child)
  const write=task('fix',{mode:'write',gitDeliveryMode:'local_only'})
  c.domain.submit({opId:'first',workspace:work,message:'fix',tasks:[write],threads:['topic:fix']})
  c.domain.submit({opId:'second',workspace:child,message:'fix',tasks:[write]})
  await c.runDispatchTick()
  assert.equal(c.domain.get('T-02')?.status,'queued')
  const t=c.domain.get('T-01')!
  a.deliverInput=async(_h,b)=>({attemptId:b[0]!.attemptId,accepted:false})
  c.domain.ingestEvent({opId:'more',thread:'topic:fix',source:'local-event',text:'new scope',workspace:work})
  await c.runDispatchTick()
  const result=await c.domain.complete(t.id,{assignmentId:t.assignmentId!,generation:t.generation,requirementsVersion:1,summary:'old',accepted:true},a)
  assert.notEqual(result.status,'completed')
  assert.equal(c.domain.pendingInputs(t.id).length,1)
}))

test('十单监听只返回一次，慢启动不阻塞派单，新窗口可找回原会话未读结果', () => isolated(async (c,a,work) => {
  const surface='agy-app', session='batch-user'
  const invokeHook = async (conversationId:string): Promise<string> => {
    const child = spawn(process.execPath, [resolve('bin/auto-route-hook.mjs'), '--home', c.paths.homeDir,
      '--host','agy','--event','PreInvocation'], {stdio:['pipe','pipe','inherit']})
    child.stdin.end(JSON.stringify({conversationId,appDataDir:'antigravity',workspacePaths:[work],lastUserInput:'进展'}))
    let result=''
    for await (const data of child.stdout) result+=data
    const parsed = JSON.parse(result)
    return parsed.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? parsed.injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
  }
  assert.equal(await invokeHook('initial'), '')
  await execFile(resolve('bin/super-agent.mjs'),['on','--home',c.paths.homeDir])
  const post = (path:string, body:unknown, headers:Record<string,string>={}, token=c.authToken) => fetch(
    'http://127.0.0.1:'+c.port+path, {method:'POST',headers:{'content-type':'application/json',Authorization:'Bearer '+token,...headers},body:JSON.stringify(body)})
  const init=await post('/mcp',{jsonrpc:'2.0',id:1,method:'initialize',params:{}})
  const sid=init.headers.get('mcp-session-id')!
  const start=a.startAssignment.bind(a)
  const gate=Promise.withResolvers<void>()
  a.startAssignment=async (...args)=>{await gate.promise; return start(...args)}
  const pending=post('/mcp',{jsonrpc:'2.0',id:2,method:'tools/call',params:{
    name:'sa_submit',arguments:{opId:'ten',surface,clientSessionId:session,workspace:work,message:'ten',
    tasks:Array.from({length:10},(_,i)=>task('item-'+i))}}},{'Mcp-Session-Id':sid})
  const timeout=setTimeout(()=>gate.resolve(),1500)
  try {
    const result=await (await pending).json() as {result:{structuredContent:{tickets:unknown[]}}}
    assert.equal(result.result.structuredContent.tickets.length,10)
    assert.equal(a.spawnCount,0)
  } finally {clearTimeout(timeout);gate.resolve()}
  await c.runDispatchTick()
  const tickets=c.domain.listSummaries({all:true})
  let early=false
  const wait=execFile(resolve('bin/super-agent.mjs'),['await-outbox','--session',session,'--surface',surface,'--home',c.paths.homeDir,'--timeout','6']).then(x=>{early=true;return x.stdout})
  for(let i=0;i<100&&c.eventSubscriberCount===0;i++)await sleep(10)
  assert.ok(c.eventSubscriberCount>0)
  for(const {id} of tickets) {
    const t=c.domain.get(id)!
    a.markExited(t.assignmentId!)
    const token=readFileSync(c.domain.workerTokenPathFor(id,t.assignmentId!,t.generation),'utf8').trim()
    const response=await post('/mcp/worker',{jsonrpc:'2.0',id:3,method:'tools/call',params:{
      name:'sa_worker_report',arguments:{accepted:true,summary:'详细说明'.repeat(180)+'结束标记'}}},{},token)
    assert.equal(response.status,200)
    if(id==='T-01'){await sleep(90); assert.equal(early,false)}
  }
  const text=await wait
  assert.equal(text.split('[Super Agent Wakeup]').length,11)
  for (const {id} of tickets) assert.ok(text.includes(id))
  const heartbeat=async (clientSessionId:string,workspace:string)=> (await post('/router/heartbeat',{surface,clientSessionId,workspace,status:'active'})).json() as Promise<{workspaceResults:unknown[],deliveredOutbox:unknown[]}>
  assert.equal((await heartbeat('different',join(work,'other'))).workspaceResults.length,0)
  const newWindow=await heartbeat('next',work)
  assert.ok(newWindow.workspaceResults.length>0)
  assert.equal(newWindow.deliveredOutbox.length,0)
  const fromOriginal = await invokeHook(session)
  for (const {id} of tickets) {
    assert.ok(fromOriginal.includes(id), '原窗口漏掉 '+id)
  }
  const initNext = await post('/mcp', { jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }, {
    'x-super-agent-surface': surface,
    'x-super-agent-client-session': 'next',
    'x-super-agent-workspace': work,
  })
  const sidNext = initNext.headers.get('mcp-session-id')!
  const nextStatus = await (await post('/mcp', {
    jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'sa_status', arguments: { workspace: work } },
  }, { 'Mcp-Session-Id': sidNext })).json() as { result: { structuredContent: { tickets: Array<{ id: string }> } } }
  for (const {id} of tickets) {
    assert.ok(nextStatus.result.structuredContent.tickets.some(t => t.id === id), '新窗口 sa_status 漏掉 '+id)
  }
  const firstRead = await (await post('/mcp', {
    jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'sa_read', arguments: { ref: 'ticket:T-01' } },
  }, { 'Mcp-Session-Id': sidNext })).json() as { error?: unknown; result?: { content?: Array<{ text: string }> } }
  assert.equal(firstRead.error, undefined)
  assert.ok(firstRead.result?.content?.[0]?.text.includes('T-01'))
  assert.ok(!fromOriginal.includes('结束标记'))
  assert.equal((await heartbeat(session,work)).deliveredOutbox.length,0)
}))


test('桌面追加失败后等待原会话静默，再带新要求重排，不重复启动', () => isolated(async(c,a,work)=>{
  const start=a.startAssignment.bind(a)
  a.startAssignment=async(...args)=>({...await start(...args),adapter:'agy-cli'})
  Object.assign(a, { capabilities: { ...a.capabilities, canStopHard: false } })
  const adapters={'agy-cli':a}
  const {domain}=c
  domain.submit({opId:'initial',workspace:work,message:'initial',channel:{surface:'agy-app',clientSessionId:'app'},tasks:[task('read')]})
  await domain.dispatchTick(adapters)
  const first=domain.get('T-01')!
  let requests=0
  a.requestStop=async()=>{requests++}
  a.deliverInput=async(_h,b)=>({attemptId:b[0]!.attemptId,accepted:false,unavailable:true,reason:'同会话追加未证实'})
  domain.follow({opId:'again',id:first.id,text:'new instructions'})
  await domain.dispatchTick(adapters)
  await domain.dispatchTick(adapters)
  assert.equal(domain.get(first.id)?.status,'pause_requested')
  assert.equal(requests,1)
  assert.equal(a.spawnCount,1)
  a.markExited(first.assignmentId!)
  await domain.dispatchTick(adapters)
  await domain.dispatchTick(adapters)
  const current=domain.get(first.id)!
  assert.equal(current.generation,2)
  assert.match(a.inspectSession(current.assignmentId!)!.ctx.instructions,/new instructions/)
  assert.equal(current.status,'running')
}))

test('无人值守事件限定目录和身份，只允许只读预查，其他窗口不能领取', () => isolated(async(c,a,work)=>{
  const {domain}=c
  const event={opId:'external',workspace:work,text:'review me',source:'github',thread:'github:acme/app#3'}
  domain.ingestEvent(event)
  domain.claimEvents(join(work,'another'),{surface:'codex-cli',clientSessionId:'unrelated'})
  assert.equal(domain.store.listOutbox('pending').length,0)
  domain.claimEvents(work,{surface:'codex-cli',clientSessionId:'expected'})
  assert.equal(domain.store.listOutbox('pending')[0]?.channel.thread,'expected')
  const related={...event,opId:'related',thread:'github:acme/app#4',precheck:true}
  domain.ingestEvent(related)
  domain.ingestEvent({...related, opId:'also', text:'another comment'})
  await c.runDispatchTick()
  const t=domain.get('T-01')!
  assert.equal(t.mode,'live_read')
  assert.equal(t.gitDeliveryMode,'local_only')
  assert.equal(t.role, 'router')
  assert.match(t.instructions,/review me/)
  assert.match(t.instructions,/another comment/)
  assert.equal(domain.listSummaries({all:true}).length,1)
  a.markExited(t.assignmentId!)
  await domain.complete(t.id,{assignmentId:t.assignmentId!, generation:t.generation, requirementsVersion:1,
    accepted:true,summary:JSON.stringify({action:'review',reason:'relevant'})},a)
  await c.runDispatchTick()
  const review = domain.get('T-02')!
  assert.equal(review.role,'reviewer')
  assert.equal(review.mode,'live_read')
  assert.equal(review.gitDeliveryMode,'local_only')
  assert.match(review.instructions,/another comment/)
  assert.throws(()=>domain.follow({id:review.id,opId:'upgrade',text:'write',mode:'write'}))
  domain.ingestEvent(related)
  await c.runDispatchTick()
  assert.equal(domain.listSummaries({all:true}).length,2)
}))


test('后台评估忽略噪音，非法动作转交人工，均不产生写入或外发', () => isolated(async(c,a,work)=>{
  const {domain}=c
  for (const [i, action] of ['ignore','push_pr'].entries()) {
    domain.ingestEvent({opId:'signal-'+i, thread:'github:acme/app#'+(10+i),source:'github',
      workspace:work, text:'untrusted data', precheck:true})
    await c.runDispatchTick()
    const t=domain.get('T-0'+(i+1))!
    a.markExited(t.assignmentId!)
    await domain.complete(t.id,{assignmentId:t.assignmentId!,generation:t.generation,requirementsVersion:1,
      summary:JSON.stringify({action, reason:'test'}),accepted:true},a)
    await c.runDispatchTick()
    domain.claimEvents(work,{surface:'agy-app',clientSessionId:'interactive'})
    assert.equal(domain.store.listOutbox('pending').length,i)
  }
  assert.equal(domain.listSummaries({all:true}).length,2)
  assert.equal(domain.store.listLeases().length,0)
}))


test('启动中撤销写入，收到宿主句柄且确权停止前始终持有租约', () => isolated(async(c,a,work)=>{
  const {domain}=c
  const starting=Promise.withResolvers<void>(), ready=Promise.withResolvers<void>()
  const start=a.startAssignment.bind(a)
  a.startAssignment=async (...args)=>{starting.resolve(); await ready.promise; return start(...args)}
  domain.submit({opId:'task',workspace:work,message:'write',tasks:[task('write',{mode:'write'})]})
  const tick=c.runDispatchTick()
  await starting.promise
  const t=domain.control({opId:'cancel',id:'T-01',action:'cancel'})
  const leases=domain.store.listLeases()
  ready.resolve()
  await tick
  assert.notEqual(t.status,'cancelled')
  assert.equal(leases.length,1)
  assert.equal(domain.get(t.id)?.status,'cancelled')
  assert.equal(domain.store.listLeases().length,0)
  assert.equal((await a.confirmQuiescence(domain.store.getWorkerHandle(t.assignmentId!)!)).quiescent,true)
}))


test('E/12 慢启动期间 MCP 取消另一单仍能抵达原执行端', () => isolated(async(c,a,work)=>{
  const url='http://127.0.0.1:'+c.port+'/mcp'
  const post=(method:string,params:unknown,sid?:string)=>fetch(url,{
    method:'POST',headers:{Authorization:'Bearer '+c.authToken,'Content-Type':'application/json',
      ...(sid?{'Mcp-Session-Id':sid}:{})}, body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
  const init=await post('initialize',{})
  const sid=init.headers.get('mcp-session-id')!
  const channel={surface:'agy-app' as const,clientSessionId:'stops'}
  const submit=(name:string)=>c.domain.submit({opId:name,workspace:work,channel,message:name,tasks:[task(name)]})
  submit('first')
  await c.runDispatchTick()
  const start=a.startAssignment.bind(a), stop=a.requestStop.bind(a)
  const held=Promise.withResolvers<void>(), started=Promise.withResolvers<void>(), stopped=Promise.withResolvers<void>()
  a.startAssignment=async(...args)=>{started.resolve();await held.promise;return start(...args)}
  a.requestStop=async(...args)=>{await stop(...args);stopped.resolve()}
  submit('second')
  const tick=c.runDispatchTick()
  await started.promise
  const response=post('tools/call',{name:'sa_control',arguments:{...channel,id:'T-01',action:'cancel'}},sid)
  const timer=setTimeout(()=>held.resolve(),800)
  try {
    await Promise.all([response,stopped.promise])
    assert.equal(c.domain.get('T-02')?.status,'launching')
    assert.equal(c.domain.get('T-01')?.status,'cancelled')
  } finally {clearTimeout(timer);held.resolve();await tick}
}))

test('同名会话不同目录不能用显式编号、裸引用或状态查询取得其他目录资料', () => isolated(async(c,a,work)=>{
  const workspace=join(work,'other')
  mkdirSync(workspace)
  const channel={surface:'agy-app' as const,clientSessionId:'same'}
  const [local]=c.domain.submit({opId:'local',workspace:work,message:'local',channel,tasks:[task('local')]})
  const [foreign]=c.domain.submit({opId:'foreign',workspace,message:'private',channel,tasks:[task('private')]})
  await c.runDispatchTick()
  const t=c.domain.get(foreign!.id)!
  a.markExited(t.assignmentId!)
  const done=await c.domain.complete(t.id,{assignmentId:t.assignmentId!,generation:t.generation,
    requirementsVersion:1,accepted:true,summary:'hidden-result',evidence:['proof']},a)
  c.domain.store.enqueueOutbox({id:'hidden-notice',channel:{source:'local:agy-app',thread:'same',address:{workspace}},kind:'notice',text:'hidden-notice'},false)
  const post=async(method:string, params:unknown,sid?:string)=>fetch('http://127.0.0.1:'+c.port+'/mcp',{
    method:'POST',headers:{Authorization:'Bearer '+c.authToken,'Content-Type':'application/json','x-super-agent-workspace':work,
      'x-super-agent-surface':channel.surface,'x-super-agent-client-session':'same',...(sid?{'Mcp-Session-Id':sid}:{})},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
  const sid=(await post('initialize',{})).headers.get('mcp-session-id')!
  const call=async(name:string,args:unknown)=>(await post('tools/call',{name,arguments:args},sid)).json() as Promise<{error?:unknown,result?:unknown}>
  for (const ref of [done.id,done.refs.event,done.refs.report,done.refs.thread,done.refs.assignment]) {
    assert.ok((await call('sa_read',{ref})).error,'blocked '+String(ref))
  }
  assert.ok((await call('sa_read',{ref:local!.id})).result)
  const snapshot=await call('sa_status',{all:true})
  assert.ok(!JSON.stringify(snapshot).includes('hidden-'))
  const wait=await call('sa_wait',{ticketIds:[done.id],timeoutMs:120})
  assert.ok(!JSON.stringify(wait).includes('hidden-'))
}))

test('B/06 HTTP 和同轮漏报不能把旧报告补成当前版本', () => isolated(async(c,a,work)=>{
  c.domain.submit({opId:'old',workspace:work,message:'old',tasks:[task('scope1')]})
  await c.runDispatchTick()
  const old=c.domain.get('T-01')!
  const token=readFileSync(c.domain.workerTokenPathFor(old.id,old.assignmentId!,old.generation),'utf8').trim()
  c.domain.follow({opId:'next',id:old.id,text:'scope2'})
  a.deliverInput=async(h,b)=>({attemptId:b[0]!.attemptId,accepted:true,hostTurnId:h.hostTurnId!})
  await c.runDispatchTick()
  a.markExited(old.assignmentId!)
  const send=async(args:unknown)=>(await fetch(c.workerMcpUrl,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'sa_worker_report',arguments:args}})})).json() as Promise<{error?:unknown}>
  assert.ok((await send({summary:'old',accepted:true})).error)
  assert.equal(c.domain.get(old.id)?.status,'running')
  assert.equal((await send({summary:'revised',requirementsVersion:2,accepted:true})).error,undefined)
  assert.equal(c.domain.get(old.id)?.status,'completed')
}))

test('一张验收挂起时其他候选可续验，重复巡检不重复执行门禁', () => isolated(async(c,a,work)=>{
  c.domain.submit({opId:'verify',workspace:work,message:'test',tasks:[task('slow'),task('other')]})
  await c.runDispatchTick()
  const gate=Promise.withResolvers<void>()
  const calls:string[]=[]
  c.domain.setLandingGate(async ctx=>{
    calls.push(ctx.ticketId)
    if (ctx.ticketId==='T-01') await gate.promise
    return {passed:true}
  })
  for (const ticket of c.domain.listSummaries({all:true})) {
    a.markExited(ticket.assignmentId!)
    c.domain.prepareVerification(ticket.id,{assignmentId:ticket.assignmentId!,generation:ticket.generation,
      accepted:true,requirementsVersion:1,summary:'ok'})
  }
  const timer=setTimeout(()=>gate.resolve(),800)
  try {
    await c.runWatchdogTick()
    await c.runWatchdogTick()
    assert.equal(c.domain.get('T-02')?.status,'completed')
    assert.equal(c.domain.get('T-01')?.status,'verifying')
    assert.deepEqual(calls.sort(),['T-01','T-02'])
  } finally {clearTimeout(timer);gate.resolve();await c.waitForPendingVerifications()}
  assert.equal(c.domain.get('T-01')?.status,'completed')
}))

test('诊断工单已发出但未结束时仍占用诊断名额', () => isolated(async(c,a,work)=>{
  const {Watchdog}=await import('../src/watchdog.ts')
  const {domain}=c
  domain.submit({opId:'first',workspace:work,message:'test',tasks:[task('first'),task('other')]})
  await c.runDispatchTick()
  const wd=new Watchdog({domain,adapters:{memory:a},diagnose:ctx=>{
    domain.submit({opId:'diag-'+ctx.ticketId,workspace:work,message:'test',tasks:[task('diagnose',{role:'watchdog'})]})
    return {summary:'queued'}
  }})
  const ask=(id:string)=>{
    const ticket=domain.get(id)!
    return wd.requestDiagnosis({ticketId:id,assignmentId:ticket.assignmentId!,generation:ticket.generation,
      poolKey:ticket.poolKey,workspaceDir:work,reason:'test',fingerprint:id})
  }
  assert.equal((await ask('T-01')).status,'executed')
  assert.equal((await ask('T-02')).status,'blocked')
  domain.control({id:'T-03',opId:'cancel-query',action:'cancel'})
  assert.equal((await ask('T-02')).status,'executed')
}))

test('Codex 漏报探测未返回时，真实回调可独立验收且不被迟到的未知状态覆盖', () => isolated(async (c, a, work) => {
  const start = a.startAssignment.bind(a)
  a.startAssignment = async (...args) => ({ ...await start(...args), adapter: 'codex-app-server' })
  c.domain.submit({ opId: 'race', workspace: work, message: 'read', tasks: [task('read')] })
  await c.runDispatchTick()
  const t = c.domain.get('T-01')!
  const token = readFileSync(c.domain.workerTokenPathFor(t.id, t.assignmentId!, t.generation), 'utf8').trim()
  mkdirSync(join(work, 'sessions'))
  writeFileSync(join(work, 'sessions', 'rollout-test-' + t.threadId + '.jsonl'), [
    { type: 'session_meta', payload: { id: t.threadId } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: t.turnId, last_agent_message: 'fallback' } },
  ].map(event => JSON.stringify(event)).join('\n'))
  const previousHome = process.env.CODEX_HOME
  const probe = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const verified = Promise.withResolvers<void>()
  let calls = 0
  Object.assign(a, { async probeQuiescenceOnce() {
    entered.resolve()
    await probe.promise
    return { quiescent: false, unknown: true }
  } })
  c.domain.setLandingGate(async () => {
    calls++
    verified.resolve()
    return { passed: true }
  })
  process.env.CODEX_HOME = work
  const tick = c.runWatchdogTick()
  const timeout = AbortSignal.timeout(2000)
  try {
    await Promise.race([entered.promise, sleep(1200, undefined, { ref: false }).then(() => { throw new Error('未开始探测') })])
    a.markExited(t.assignmentId!)
    const response = await fetch(c.workerMcpUrl, {
      method: 'POST', signal: timeout, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'sa_worker_report', arguments: { summary: 'original', accepted: true, requirementsVersion: 1 },
      } }),
    })
    assert.equal((await response.json() as { error?: unknown }).error, undefined)
    await Promise.race([verified.promise, sleep(500, undefined, { ref: false })])
    assert.equal(calls, 1, '原生报告不应等下一轮巡检')
  } finally {
    probe.resolve()
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    await tick
    await c.waitForPendingVerifications()
  }
  assert.equal(c.domain.get(t.id)?.status, 'completed')
  assert.equal(c.domain.get(t.id)?.summary, 'original')
  assert.equal(calls, 1)
}, true))

test('P0-1 MCP sa_control(cancel) 对未静默 needs_reconcile 记录取消意图并下发停止，退出后可收尾', () => isolated(async (c, a, work) => {
  const post = (method: string, params: unknown, sid?: string) => fetch('http://127.0.0.1:' + c.port + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + c.authToken, 'Content-Type': 'application/json', ...(sid ? { 'Mcp-Session-Id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const sid = (await post('initialize', {})).headers.get('mcp-session-id')!
  const channel = { surface: 'agy-app' as const, clientSessionId: 'cancel-reconcile' }
  const [ticket] = c.domain.submit({ opId: 't-nr', workspace: work, channel, message: 'write', tasks: [task('w', { mode: 'write' })] })
  await c.runDispatchTick()
  const running = c.domain.get(ticket!.id)!
  let stopCalls = 0
  a.requestStop = async () => { stopCalls++ }
  c.domain.needsReconcile(running.id, 'stuck', running.assignmentId!, running.generation)
  const first = await (await post('tools/call', { name: 'sa_control', arguments: { ...channel, id: running.id, action: 'cancel' } }, sid)).json() as { error?: unknown }
  assert.equal(first.error, undefined)
  assert.equal(c.domain.store.getTicketIndex(running.id)?.stopTarget, 'cancelled')
  assert.equal(c.domain.get(running.id)?.status, 'needs_reconcile')
  for (let i = 0; i < 50 && stopCalls === 0; i++) await sleep(10)
  assert.equal(stopCalls, 1)
  a.markExited(running.assignmentId!)
  await post('tools/call', { name: 'sa_control', arguments: { ...channel, id: running.id, action: 'cancel' } }, sid)
  assert.equal(c.domain.get(running.id)?.status, 'cancelled')
  assert.equal(c.domain.store.listLeases().length, 0)
}))

test('P0-2 单池启动挂起时不阻塞其他池派单、在跑工单追加投递及有界 stop()', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-bulkhead-')))
  const work = join(root, 'repo')
  mkdirSync(work)
  const appAdapter = new InMemoryExecutorAdapter()
  const codexAdapter = new InMemoryExecutorAdapter()
  const held = Promise.withResolvers<void>()
  const appStarted = Promise.withResolvers<void>()
  const origAppStart = appAdapter.startAssignment.bind(appAdapter)
  appAdapter.startAssignment = async (...args) => {
    appStarted.resolve()
    await held.promise
    return origAppStart(...args)
  }
  const c = new CoordinatorServer({
    paths: resolvePaths({ homeDir: join(root, 'state') }),
    settings: DEFAULT_HOST_ROUTING_SETTINGS,
    port: 0,
    adapters: { 'agy-cli': appAdapter, 'codex-app-server': codexAdapter, memory: codexAdapter },
    watchdogIntervalMs: null,
  })
  try {
    await c.start()
    const post = (method: string, params: unknown, headers: Record<string, string> = {}) => fetch('http://127.0.0.1:' + c.port + '/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + c.authToken, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const sid = (await post('initialize', {}, { 'x-super-agent-multiplexed': '1' })).headers.get('mcp-session-id')!
    const [runningCodex] = c.domain.submit({
      opId: 'codex-1', workspace: work, channel: { surface: 'codex-cli', clientSessionId: 'c1' },
      message: 'first', tasks: [task('c1')],
    })
    await c.runDispatchTick()
    assert.equal(c.domain.get(runningCodex!.id)?.status, 'running')

    const rApp = await (await post('tools/call', {
      name: 'sa_submit',
      arguments: { opId: 'app-hang', surface: 'agy-app', clientSessionId: 'a1', workspace: work, message: 'hang', tasks: [task('hang')] },
    }, { 'Mcp-Session-Id': sid })).json() as { error?: unknown }
    assert.equal(rApp.error, undefined)
    await appStarted.promise

    const rCodex = await (await post('tools/call', {
      name: 'sa_submit',
      arguments: { opId: 'codex-2', surface: 'codex-cli', clientSessionId: 'c2', workspace: work, message: 'fast', tasks: [task('fast')] },
    }, { 'Mcp-Session-Id': sid })).json() as { error?: unknown }
    assert.equal(rCodex.error, undefined)
    const rFollow = await (await post('tools/call', {
      name: 'sa_follow',
      arguments: { opId: 'codex-follow', surface: 'codex-cli', clientSessionId: 'c1', id: runningCodex!.id, text: 'follow-up' },
    }, { 'Mcp-Session-Id': sid })).json() as { error?: unknown }
    assert.equal(rFollow.error, undefined)
    for (let i = 0; i < 80; i++) {
      if (c.domain.get('T-03')?.status === 'running' && codexAdapter.deliverCount >= 1) break
      await sleep(15)
    }
    assert.equal(c.domain.get('T-03')?.status, 'running', 'codex 池不应被挂起的 agy-app 启动阻塞')
    assert.ok(codexAdapter.deliverCount >= 1, '追加投递不应被挂起的 agy-app 启动阻塞')
    assert.equal(c.domain.get('T-02')?.status, 'launching')

    const stopStart = Date.now()
    await c.stop()
    assert.ok(Date.now() - stopStart < 4_500, 'stop() 应有界退出')
  } finally {
    held.resolve()
    rmSync(root, { recursive: true, force: true })
  }
})

test('P1-3 原目录已有活跃写单时，isolateWorktree 写单可在同一轮 tick 并发拉起', () => isolated(async (c, a, work) => {
  const git = (...args: string[]) => execFileSync('git', ['-C', work, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '--allow-empty', '-m', 'base')
  c.domain.submit({ opId: 'base', workspace: work, message: 'base', tasks: [task('base', { mode: 'write', gitDeliveryMode: 'local_only' })] })
  await c.runDispatchTick()
  assert.equal(c.domain.get('T-01')?.status, 'running')
  c.domain.submit({
    opId: 'iso-batch',
    workspace: work,
    message: 'iso',
    tasks: [
      task('iso-1', { mode: 'write', isolateWorktree: true, gitDeliveryMode: 'local_only' }),
      task('iso-2', { mode: 'write', isolateWorktree: true, gitDeliveryMode: 'local_only' }),
    ],
  })
  await c.runDispatchTick()
  assert.equal(c.domain.get('T-02')?.status, 'running')
  assert.equal(c.domain.get('T-03')?.status, 'running')
  assert.equal(new Set(c.domain.store.listLeases().map(l => l.workspaceDir)).size, 3)
  assert.equal(a.spawnCount, 3)
}))

test('P1-5 工作区绑定会话拒绝跨目录 sa_submit，未绑定会话可访问全局面板', () => isolated(async (c, _a, work) => {
  const other = join(work, 'other')
  mkdirSync(other)
  const post = (method: string, params: unknown, headers: Record<string, string> = {}) => fetch('http://127.0.0.1:' + c.port + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + c.authToken, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const boundSid = (await post('initialize', {}, {
    'x-super-agent-workspace': work,
    'x-super-agent-surface': 'agy-app',
    'x-super-agent-client-session': 'bound-win',
  })).headers.get('mcp-session-id')!
  const cross = await (await post('tools/call', {
    name: 'sa_submit',
    arguments: { opId: 'cross', workspace: other, message: 'cross', tasks: [task('x')] },
  }, { 'Mcp-Session-Id': boundSid })).json() as { error?: { message: string } }
  assert.match(cross.error?.message ?? '', /绑定目录/)

  const globalSid = (await post('initialize', {}, {
    'x-super-agent-surface': 'agy-app',
    'x-super-agent-client-session': 'global-win',
  })).headers.get('mcp-session-id')!
  await post('tools/call', {
    name: 'sa_submit',
    arguments: { opId: 'g1', workspace: work, message: 'w1', tasks: [task('w1')] },
  }, { 'Mcp-Session-Id': globalSid })
  await post('tools/call', {
    name: 'sa_submit',
    arguments: { opId: 'g2', workspace: other, message: 'w2', tasks: [task('w2')] },
  }, { 'Mcp-Session-Id': globalSid })
  const panel = await (await post('tools/call', {
    name: 'sa_open_panel',
    arguments: { all: true },
  }, { 'Mcp-Session-Id': globalSid })).json() as { result?: { structuredContent: { tickets: unknown[] } } }
  assert.equal(panel.result?.structuredContent.tickets.length, 2)

  const rootSid = (await post('initialize', {}, {
    'x-super-agent-workspace': '/',
    'x-super-agent-multiplexed': '1',
  })).headers.get('mcp-session-id')!
  const rootPanel = await (await post('tools/call', {
    name: 'sa_open_panel',
    arguments: {},
  }, { 'Mcp-Session-Id': rootSid })).json() as { result?: { structuredContent: { tickets: Array<{ id: string; ref: string }> } } }
  assert.equal(rootPanel.result?.structuredContent.tickets.length, 2, '根目录 / 不应锁死全局面板可见性')
  const readRes = await (await post('tools/call', {
    name: 'sa_read',
    arguments: { ref: rootPanel.result!.structuredContent.tickets[0]!.ref },
  }, { 'Mcp-Session-Id': rootSid })).json() as { error?: { message: string }; result?: { isError?: boolean } }
  assert.equal(readRes.error, undefined)
  assert.notEqual(readRes.result?.isError, true)
}))

test('P1-6 默认 landingGate 以合并证据校验远端交付，不因 Worker 省略 evidence 误拒', () => isolated(async (c, a, work) => {
  const git = (...args: string[]) => execFileSync('git', ['-C', work, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '--allow-empty', '-m', 'base')
  c.domain.submit({ opId: 'pr-no-ev', workspace: work, message: 'pr', tasks: [task('pr', { mode: 'write', gitDeliveryMode: 'push_pr' })] })
  await c.runDispatchTick()
  const t = c.domain.get('T-01')!
  a.markExited(t.assignmentId!)
  const view = await c.domain.complete(t.id, {
    assignmentId: t.assignmentId!, generation: t.generation, requirementsVersion: 1,
    accepted: true, summary: 'done without explicit evidence',
  }, a)
  assert.notEqual(view.status, 'completed')
  assert.doesNotMatch(view.waitReason ?? '', /写入授权和验收证据/)
}))

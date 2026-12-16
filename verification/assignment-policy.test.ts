import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import type { TaskInput, TicketView } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'

const task = (title: string, mode: TaskInput['mode'] = 'write', extra: Partial<TaskInput> = {}): TaskInput =>
  ({ title, instructions:title, role:'worker', mode, ...extra })

function scenario(t: TestContext) {
  const d = new Domain({dbPath:':memory:'})
  t.after(()=>d.close())
  const a = new InMemoryExecutorAdapter()
  const workspace = tmpdir()
  const go = () => d.dispatchTick({memory:a})
  const one = () => d.get('T-01')!
  const submit = (tasks=[task('first')],threads:string[]=[]) =>
    d.submit({opId:'initial', workspace, message:'start', tasks, threads})
  const control = (action:'pause'|'resume'|'cancel') => d.control({opId:action, id:'T-01', action})
  return {d, a, submit, go, one, control, workspace}
}

function report(ticket: TicketView) {
  return {assignmentId:ticket.assignmentId!,generation:ticket.generation,
    requirementsVersion:ticket.requirementsVersion,summary:'done',accepted:true}
}

test('A/01 未知写者不能通过暂停、降级或普通恢复换代', async t=>{
  const {d,a,go,one,submit,control}=scenario(t)
  const start=a.startAssignment.bind(a)
  a.startAssignment=async(...args)=>{await start(...args); throw new Error('lost acknowledgement')}
  submit()
  await go()
  assert.equal(one().status,'needs_reconcile')
  await assert.rejects(d.reconcile({opId:'retry',id:'T-01',action:'retry'}))
  const lease=d.store.listLeases()[0]!
  assert.ok(lease.dirty)
  assert.equal(control('pause').status,'needs_reconcile')
  assert.throws(()=>control('resume'))
  assert.throws(()=>d.follow({opId:'downgrade',id:'T-01',text:'resume',mode:'live_read'}))
  a.startAssignment=start
  await go()
  assert.equal(a.spawnCount,1)
  assert.deepEqual(d.store.listLeases(),[lease])
})

test('A/02 答复未静默的写者只投给原执行，保留正在使用的槽和租约', async t=>{
  const {d,a,go,one,submit}=scenario(t)
  submit()
  await go()
  const ticket=one()
  const ask=d.raiseAttention({id:ticket.id,...report(ticket),kind:'question',prompt:'why?',dirtyWorktree:false})
  assert.equal(d.store.listLeases().length,1)
  assert.equal(one().holdsSlot,true)
  const input={opId:'reply',attentionId:ask.id,reply:'continue'}
  d.resolveAttention(input)
  d.resolveAttention(input)
  await go()
  assert.equal(a.spawnCount,1)
  assert.equal(one().status,'running')
  assert.equal(a.inspectSession(ticket.assignmentId!)!.deliveredInputs.filter(i=>i.kind==='attention_reply').length,1)
  assert.throws(()=>d.resolveAttention({...input,reply:'different'}))
})

test('A/03 未答审批拒绝完工、空答复和撤销后的迟到答复', async t=>{
  const {d,a,go,one,submit,control}=scenario(t)
  submit()
  await go()
  const ticket=one()
  const ask=d.raiseAttention({id:ticket.id,...report(ticket),kind:'approval',prompt:'allow?'})
  a.markExited(ticket.assignmentId!)
  assert.equal((await d.complete(ticket.id,report(ticket),a)).status,'waiting')
  assert.throws(()=>d.resolveAttention({opId:'empty',attentionId:ask.id}))
  control('cancel')
  await go()
  assert.equal(d.store.getAttention(ask.id)?.status,'withdrawn')
  assert.throws(()=>d.resolveAttention({opId:'late',attentionId:ask.id,allow:true}))
  assert.equal(one().status,'cancelled')
})

test('A/04 失去执行端无法证明静默', async t=>{
  const {d,one,submit}=scenario(t)
  submit()
  d.start('T-01',{hostSessionId:'app',adapter:'agy-app'})
  await d.verifyAndComplete('T-01',report(one()),{})
  assert.equal(one().status,'needs_reconcile')
  assert.equal(d.store.listLeases().length,1)
})

test('B/05 订阅评论和追问不恢复暂停的写入，外部审批阻断直接恢复，拒收后明确恢复仅带入合法要求', async t=>{
  const {d,a,go,one,submit,control,workspace}=scenario(t)
  const thread='github:org/app#4'
  submit([task('fix','write',{gitDeliveryMode:'push_pr'})],[thread])
  await go()
  control('pause')
  await go()
  const receipt=d.ingestEvent({opId:'comment',workspace,thread,source:'github',text:'review',human:true})
  assert.equal(receipt.route,'fast_path_direct')
  assert.equal(one().status,'paused')
  d.follow({opId:'add',id:'T-01',text:'only after resume'})
  await go()
  assert.equal(a.spawnCount,1)
  assert.ok(d.read(receipt.eventRef))
  assert.throws(()=>control('resume'),/外部输入|审批|Attention/)
  const extAtt=d.store.getPendingAttentionForTicket('T-01')!
  assert.ok(extAtt)
  d.resolveAttention({opId:'deny-ext',attentionId:extAtt.id,allow:false})
  control('resume')
  await go()
  assert.equal(a.spawnCount,2)
  const gen2Ctx=a.inspectSession(one().assignmentId!)!.ctx
  assert.ok(gen2Ctx.instructions.includes('only after resume'))
  assert.equal(gen2Ctx.instructions.includes('review'),false)
})

test('B/06 追加同轮输入后只接收显式对应新要求的报告', async t=>{
  const {d,a,go,one,submit}=scenario(t)
  submit([task('read','live_read')])
  await go()
  const before=one()
  d.follow({opId:'extra',id:before.id,text:'important'})
  a.deliverInput=async(h,b)=>({attemptId:b[0]!.attemptId,accepted:true,hostTurnId:h.hostTurnId!})
  await go()
  a.markExited(before.assignmentId!)
  assert.equal((await d.complete(before.id,report(before),a)).status,'running')
  const core=d.store.tickets.get(before.coreId)!
  assert.ok(core.inputs.some(i=>i.kind==='trigger' && !i.readAt))
  assert.equal((await d.complete(before.id,report(one()),a)).status,'completed')
  assert.equal(d.store.listOutbox().filter(m=>m.kind==='reply').length,1)
})

test('B/07 同号同意图复用，异意图明确报错', t=>{
  const {submit,d}=scenario(t)
  submit()
  assert.equal(submit()[0]!.id,'T-01')
  assert.throws(()=>submit([task('different')]),/冲突|其他请求/)
  assert.equal(d.listSummaries({all:true}).length,1)
})

test('B/08 线程冲突不得完成', async t=>{
  const {d,a,go,one,submit}=scenario(t)
  submit()
  await go()
  const ticket=one()
  a.markExited(ticket.assignmentId!)
  assert.equal((await d.complete(ticket.id,{...report(ticket),threadId:'other'},a)).status,'running')
  assert.equal((await d.complete(ticket.id,report(ticket),a)).status,'completed')
})

test('D/11 启动期间上游被重新打开，固化原输入并阻断过期交付', async t=>{
  const {d,a,go,one,submit}=scenario(t)
  submit([task('producer','live_read'),task('consumer','live_read',{dependencies:['T-01']})])
  await go()
  const first=one()
  a.markExited(first.assignmentId!)
  const done=await d.complete(first.id,report(first),a)
  const start=a.startAssignment.bind(a)
  a.startAssignment=async(...args)=>{
    assert.ok(args[0].instructions.includes(done.refs.report!))
    d.follow({opId:'revision',id:first.id,text:'changed'})
    return start(...args)
  }
  await go()
  const next=d.get('T-02')!
  assert.equal(d.store.getWorkerHandle(next.assignmentId!)?.dependencyReports['T-01'],done.refs.report)
  a.markExited(next.assignmentId!)
  assert.equal((await d.complete(next.id,report(next),a)).status,'needs_reconcile')
})

test('核对等待静默期间取消，旧的重试请求不得重启', async t=>{
  const {d,a,go,submit,one,control}=scenario(t)
  submit()
  await go()
  const first=one()
  d.needsReconcile(first.id,'pending',first.assignmentId!,first.generation)
  const gate=Promise.withResolvers<void>()
  a.confirmQuiescence=async()=>{await gate.promise;return {quiescent:true}}
  const pending=d.reconcile({opId:'retry',id:first.id,action:'retry',adapters:{memory:a}})
  control('cancel')
  gate.resolve()
  await assert.rejects(pending)
  assert.equal(one().status,'needs_reconcile')
  assert.equal(d.store.listLeases().length,1)
  await d.reconcile({opId:'cancel-after',id:first.id,action:'cancel',adapters:{memory:a}})
  assert.equal(one().status,'cancelled')
})

test('AGY CLI 已退出后不能热追加，携带答复重排且只消费一次', async t=>{
  const {d,a,one,workspace}=scenario(t)
  const start=a.startAssignment.bind(a)
  a.startAssignment=async(...args)=>({...await start(...args),adapter:'agy-cli'})
  Object.assign(a, { capabilities: { ...a.capabilities, canSteerInFlight: false } })
  const adapters={'agy-cli':a}
  d.submit({opId:'ask',workspace,message:'ask',tasks:[task('write')],channel:{surface:'agy-cli',clientSessionId:'cli'}})
  await d.dispatchTick(adapters)
  const ticket=one()
  const ask=d.raiseAttention({id:ticket.id,...report(ticket),kind:'question',prompt:'what?'})
  a.markExited(ticket.assignmentId!)
  d.resolveAttention({opId:'response',attentionId:ask.id,reply:'continue safely'})
  a.deliverInput=async(_h,b)=>({accepted:false,attemptId:b[0]!.attemptId})
  await d.dispatchTick(adapters)
  await d.dispatchTick(adapters)
  assert.equal(a.spawnCount,2)
  const newCtx=a.inspectSession(one().assignmentId!)!.ctx
  assert.equal(newCtx.instructions.split('continue safely').length,2)
  assert.equal(d.pendingInputs(ticket.id).length,0)
})

test('旧同轮结果不能在追加后自动补收', async t=>{
  const {d,a,one,submit,go}=scenario(t)
  submit([task('read','live_read')])
  const start=a.startAssignment.bind(a)
  a.startAssignment=async(...args)=>({...await start(...args),adapter:'codex-app-server'})
  await go()
  const first=one()
  d.follow({opId:'rev',id:first.id,text:'second'})
  a.deliverInput=async(h,b)=>({accepted:true,attemptId:b[0]!.attemptId,hostTurnId:h.hostTurnId!})
  await d.dispatchTick({'codex-app-server':a})
  a.markExited(first.assignmentId!)
  assert.throws(()=>d.recoverCodexAnswer(first.id,{...report(one()),threadId:first.threadId!,turnId:first.turnId}))
  assert.equal(one().status,'running')
})

test('审批到期后不接受迟答并保持待核对', async t=>{
  const {d,go,one,submit}=scenario(t)
  submit()
  await go()
  const first=one()
  const pending=d.raiseAttention({id:first.id,...report(first),kind:'approval',prompt:'allow?',expiresAt:'2000-01-01T00:00:00Z'})
  assert.throws(()=>d.resolveAttention({opId:'late',attentionId:pending.id,allow:true}))
  assert.equal(d.store.getAttention(pending.id)?.status,'expired')
  assert.equal(one().status,'needs_reconcile')
  assert.equal(d.store.listLeases().length,1)
})

test('重启恢复不能把失联的启动请求当作已退出', async t=>{
  const {d,one,submit}=scenario(t)
  submit()
  const launch=d.beginLaunch('T-01')!
  d.store.saveDoc('launch_requested', launch.ctx.launchAttemptId, true)
  await d.reconcileStartup({})
  await d.reconcileStartup({})
  assert.equal(one().status,'needs_reconcile')
  assert.equal(d.runnable().length,0)
  assert.equal(d.store.listLeases()[0]!.dirty,true)
})

test('P0-1 无句柄 needs_reconcile 写单默认拒放，人工确认无残留执行后可解锁取消', async t => {
  const { d, one, submit } = scenario(t)
  submit()
  const launch = d.beginLaunch('T-01')!
  d.store.saveDoc('launch_requested', launch.ctx.launchAttemptId, true)
  await d.reconcileStartup({})
  assert.equal(one().status, 'needs_reconcile')
  assert.equal(d.store.listLeases().length, 1)
  await assert.rejects(d.reconcile({ opId: 'cancel-unconfirmed', id: 'T-01', action: 'cancel' }), /缺少外部句柄/)
  assert.equal(one().status, 'needs_reconcile')
  assert.equal(d.store.listLeases().length, 1)
  const cancelled = await d.reconcile({
    opId: 'cancel-confirmed',
    id: 'T-01',
    action: 'cancel',
    confirmNoActiveExecution: true,
  })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(d.store.listLeases().length, 0)
  assert.equal(d.store.getTicketIndex('T-01')?.launchAttemptId, null)
})

test('P2-1 queued 阶段追加要求后首轮启动的只读 Codex 工单可正常补收', async t => {
  const { d, a, one, submit, workspace } = scenario(t)
  const start = a.startAssignment.bind(a)
  a.startAssignment = async (...args) => ({ ...await start(...args), adapter: 'codex-app-server' })
  submit([task('read', 'live_read')])
  d.follow({ opId: 'pre-launch-follow', id: 'T-01', text: 'extra detail before launch' })
  assert.equal(one().requirementsVersion, 2)
  await d.dispatchTick({ 'codex-app-server': a })
  const running = one()
  assert.equal(running.status, 'running')
  const core = d.store.tickets.get(running.coreId)!
  assert.ok(core.inputs.every(i => i.kind !== 'trigger' || Boolean(i.readAt)))
  const recovered = d.recoverCodexAnswer('T-01', {
    ...report(running),
    threadId: running.threadId!,
    turnId: running.turnId!,
  })
  assert.equal(recovered.status, 'completed')
})

test('P2-2 后台评估单启动失败后释放 eval 并转交前台认领', async t => {
  const { d, a, workspace } = scenario(t)
  d.ingestEvent({
    opId: 'precheck-fail',
    workspace,
    thread: 'github:acme/app#77',
    source: 'github',
    text: 'needs review',
    precheck: true,
  })
  const origStart = a.startAssignment.bind(a)
  a.startAssignment = async () => { throw new Error('spawn failed') }
  await d.dispatchTick({ memory: a })
  a.startAssignment = origStart
  assert.equal(d.get('T-01')?.status, 'failed')
  assert.equal(d.store.listOutbox('pending').length, 0)
  d.claimEvents(workspace, { surface: 'agy-app', clientSessionId: 'front' })
  const notices = d.store.listOutbox('pending')
  assert.equal(notices.length, 1)
  assert.match(notices[0]!.text, /needs review/)
})

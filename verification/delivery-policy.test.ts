import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS, type LandingGateContext, type SourceTargetConfig } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { ForgeChannel } from '../src/forge-channel.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { SourcePoller, type SourcePollComment } from '../src/source-poller.ts'
import { createWorkspaceLandingGate } from '../src/workspace-manager.ts'

function setupRepository() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-checks-')))
  const repo = join(root, 'original')
  const git = (...args:string[]) => execFileSync('git', ['-C',repo,...args], {stdio:'pipe', encoding:'utf8'}).trim()
  mkdirSync(join(repo,'src'), {recursive:true})
  git('init','-b','main')
  git('config','user.email','test@example.invalid')
  git('config','user.name','Test')
  writeFileSync(join(repo,'src','item'), 'one')
  git('add','src/item')
  git('commit','-m','base')
  const linked = join(root,'linked')
  git('worktree','add','-b','test/changes',linked,'HEAD')
  const context: LandingGateContext = { workspaceDir:repo, repoCommonDir:join(repo,'.git'), accessMode:'write',
    assignmentId:'a', ticketId:'T-01', generation:1, gitDeliveryMode:'push_pr', summary:'report', evidence:[] }
  return {root, repo, linked, context, git}
}

test('项目根验收配置适用于普通仓库、子目录及独立 worktree，失败不放行', async () => {
  const {repo, linked, context} = setupRepository()
  for (const [originalWorkspaceDir, workspaceDir] of [[repo,repo], [join(repo,'src'),join(repo,'src')],
    [join(repo,'src'),join(linked,'src')], [linked,linked]] as const) {
    const gate = createWorkspaceLandingGate({originalWorkspaceDir, verification:{
      [repo]:[[process.execPath,'-e','console.log(process.cwd());process.exit(9)']],
    }})
    const result = await gate({...context, workspaceDir})
    assert.equal(result.passed,false,workspaceDir)
    assert.match(result.summary ?? '', /exit 9/)
    assert.match(JSON.stringify(result.evidence), /verify_command/)
    assert.ok(JSON.stringify(result.evidence).includes(workspaceDir))
  }
})

test('子目录与根验收都执行，提交变化或命令产生未提交改动时禁止远端交付', async () => {
  const {repo, linked, context, git} = setupRepository()
  const original = join(repo,'src')
  const commands:string[] = []
  const gate = createWorkspaceLandingGate({originalWorkspaceDir:original,
    verification:{[repo]:[['root']], [original]:[['sub']]},
    runCommand:async ([cmd])=>{
      commands.push(cmd!)
      return {exitCode:0,stdout:'',stderr:''}
    }})
  const first = await gate({...context,workspaceDir:join(linked,'src')})
  assert.deepEqual(commands.sort(),['root','sub'])
  assert.equal(first.passed,true)
  assert.equal(first.verifiedCommit,git('rev-parse','HEAD'))
  const altered = createWorkspaceLandingGate({verifyCommands:[['change']],runCommand:async()=>{
    git('commit','--allow-empty','-m','unexpected')
    return {exitCode:0,stdout:'',stderr:''}
  }})
  assert.equal((await altered(context)).passed,false)
  const dirty = createWorkspaceLandingGate({verifyCommands:[['dirty']],runCommand:async()=>{
    writeFileSync(join(repo,'src','item'), 'dirty')
    return {exitCode:0,stdout:'',stderr:''}
  }})
  assert.equal((await dirty(context)).passed,false)
})

test('同名 Gitea 仓库按实例和工作区独立建基线、去重和投递，关闭或无效目标不访问来源', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sa-source-')))
  const domain = new Domain({dbPath:':memory:'})
  try {
    const base:SourceTargetConfig = {kind:'gitea',repo:'org/name',workspace:home,
      baseUrl:'https://one.invalid',allowedAuthors:['author']}
    const sibling=join(home,'sibling')
    mkdirSync(sibling)
    const targets=[base,{...base,baseUrl:'https://two.invalid'}, {...base,workspace:sibling}]
    const comments:SourcePollComment[] = []
    let calls=0
    const poller = (enabled:boolean, active:SourceTargetConfig[])=>new SourcePoller({domain,
      settings:{...DEFAULT_HOST_ROUTING_SETTINGS,sources:{enabled,targets:active}},
      clock:()=> '2026-12-01T00:00:00Z',fetcher:async()=>{calls++; return comments}})
    const poll = poller(true,targets)
    const baseline = await poll.pollOnce()
    assert.ok(baseline.targets.every(x=>x.seededBaseline))
    const item={thread:'gitea:org/name#1',id:'42',issueNumber:1,author:'author',body:'review',createdAt:'2026-12-02T00:00:00Z'}
    comments.push(item,{...item,id:'43',isBot:true},item)
    const report=await poll.pollOnce()
    assert.equal(report.totalIngested,3)
    assert.equal(domain.store.threads.list().filter(t=>t.ref.source==='gitea').length,3)
    assert.equal((await poll.pollOnce()).totalIngested,0)
    const before=calls
    await poller(false,targets).pollOnce()
    const invalid=await poller(true,[{...base,allowedAuthors:[]},{...base,workspace:join(home,'missing')},
      {...base,baseUrl:'bad URL'},{...base,repo:'missing-name'}]).pollOnce()
    assert.equal(calls,before)
    assert.ok(invalid.targets.every(x=>x.error))
  } finally {domain.close()}
})

test('异常配置不能悄悄启用来源或跳过项目验收', () => {
  const root = mkdtempSync(join(tmpdir(),'sa-settings-'))
  const path = join(root,'settings.json')
  writeFileSync(path, JSON.stringify({sources:{enabled:'false',targets:[]}}))
  assert.equal(loadHostRoutingSettings(path).sources?.enabled,false)
  for (const verification of [[], {[root]:[]}, {[root]:[[]]}]) {
    writeFileSync(path, JSON.stringify({verification}))
    assert.throws(()=>loadHostRoutingSettings(path), /verification/)
  }
})

test('交付拒绝验收后换提交或指定其他分支，缺失 PR 证据不能成功', async () => {
  const {root,repo,git} = setupRepository()
  const bare = join(root,'origin.git')
  git('init','--bare',bare)
  git('remote','add','origin','https://github.com/acme/example.git')
  git('remote','set-url','--push','origin',bare)
  git('checkout','-b','test/current')
  const shim=join(root,'gh')
  writeFileSync(shim,'#!/bin/sh\nprintf "accepted\\n"\n',{mode:0o700})
  const forge=new ForgeChannel({ghBin:shim})
  const expectedCommit=git('rev-parse','HEAD')
  const input={workspaceDir:repo,gitDeliveryMode:'push_pr' as const,title:'test',body:'body',expectedCommit}
  await assert.rejects(forge.deliver({...input,branchName:'test/changes'}), /分支/)
  git('commit','--allow-empty','-m','later')
  await assert.rejects(forge.deliver(input),/提交/)
  assert.throws(()=>git('--git-dir',bare,'show-ref','--verify','refs/heads/test/current'))
  await assert.rejects(forge.deliver({...input,expectedCommit:git('rev-parse','HEAD')}),/PR/)
})

test('由验收提交驱动 PR，读回错误提交不得合并，撤回可阻断后续交付', async () => {
  const {root,repo,git} = setupRepository()
  const bare = join(root,'origin.git')
  git('init','--bare',bare)
  git('remote','add','origin','https://github.com/acme/example.git')
  git('remote','set-url','--push','origin',bare)
  git('checkout','-b','test/current')
  const shim = join(root,'gh')
  const expectedCommit = git('rev-parse','HEAD')
  const input = {workspaceDir:repo,gitDeliveryMode:'auto_merge_authorized' as const,title:'review',body:'body',expectedCommit}
  const pr = {number:12, url:'https://github.com/acme/example/pull/12', headRefName:'test/current',
    baseRefName:'main', headRefOid:expectedCommit, isCrossRepository:false, state:'OPEN'}
  writeFileSync(shim, [
    '#!/bin/sh',
    'case "$2" in',
    'create) echo "https://github.com/acme/example/pull/12";;',
    'view) if test -f "$MARKER"; then echo "$MERGED"; else echo "$PR"; fi;;',
    'merge) touch "$MARKER";;',
    '*) exit 1;;',
    'esac',
  ].join('\n'), {mode:0o700})
  const env = {PR:JSON.stringify(pr),MERGED:JSON.stringify({...pr,state:'MERGED'}),MARKER:join(root,'merged')}
  const wrong=new ForgeChannel({ghBin:shim,env:{...env,PR:JSON.stringify({...pr,headRefOid:'wrong'})}})
  await assert.rejects(wrong.deliver(input), /不匹配/)
  const forge=new ForgeChannel({ghBin:shim,env})
  let attempts=0
  await assert.rejects(forge.deliver({...input,beforeMutation:()=>{
    if (++attempts === 3) throw new Error('撤回')
  }}),/撤回/)
  assert.equal(attempts,3)
  const result=await forge.deliver(input)
  assert.equal(result.verifiedCommit,expectedCommit)
  assert.equal(result.merged,true)
  assert.equal(git('--git-dir',bare,'rev-parse','refs/heads/test/current'),expectedCommit)
})

test('tea 创建请求结果未知时不重复请求 REST', async () => {
  const {root,repo,git} = setupRepository()
  const bare=join(root,'origin.git')
  git('init','--bare',bare)
  git('remote','add','origin','https://gitea.invalid/org/name.git')
  git('remote','set-url','--push','origin',bare)
  git('checkout','-b','test/new')
  const shim=join(root,'tea')
  writeFileSync(shim,'#!/bin/sh\necho "timeout" >&2\nexit 1\n',{mode:0o700})
  let requests=0
  const forge=new ForgeChannel({teaBin:shim,env:{GITEA_TOKEN:'fixture'},fetchImpl: async ()=>{
    requests++
    return new Response('{}')
  }})
  await assert.rejects(forge.deliver({workspaceDir:repo,gitDeliveryMode:'push_pr',title:'title',body:'body',
    expectedCommit:git('rev-parse','HEAD')}),/结果不明/)
  assert.equal(requests,0)
})

test('Gitea 交付后必须通过原实例读回分支和提交', async () => {
  const {root,repo,git} = setupRepository()
  const bare=join(root,'origin.git')
  git('init','--bare',bare)
  const origin = 'https://site.invalid:4444'
  git('remote','add','origin',origin + '/org/name.git')
  git('remote','set-url','--push','origin',bare)
  git('checkout','-b','test/new')
  const expectedCommit = git('rev-parse','HEAD')
  const pr = {number:8, html_url:origin+'/org/name/pulls/8', base:{ref:'main'},
    head:{ref:'test/new',sha:expectedCommit,repo:{full_name:'org/name'}}, state:'open', merged:false}
  const requests:string[]=[]
  const forge=new ForgeChannel({teaBin:join(root,'missing'), env:{GITEA_TOKEN:'fixture'},
    settings:{...DEFAULT_HOST_ROUTING_SETTINGS,gitea:{baseUrl:'https://site.invalid:6666'}},
    fetchImpl:async (url,init)=>{
      requests.push(String(url))
      return Response.json(pr,{status:init?.method==='POST'?201:200})
    }})
  const input={workspaceDir:repo,gitDeliveryMode:'push_pr' as const,title:'title',body:'body',expectedCommit}
  const delivered=await forge.deliver(input)
  assert.equal(delivered.prNumber,8)
  assert.deepEqual(requests,[origin+'/api/v1/repos/org/name/pulls',origin+'/api/v1/repos/org/name/pulls/8'])
  pr.head.sha='unrelated'
  await assert.rejects(forge.deliver(input), /不匹配/)
})

test('Gitea 分页接收乱序评论，失败不推进游标，重放不重复', async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'sa-pages-')))
  const domain=new Domain({dbPath:':memory:'})
  let mode='baseline'
  const pages:string[]=[]
  const server=createServer((req,res)=>{
    const url=new URL(req.url!, 'http://localhost')
    const page=url.searchParams.get('page')!
    pages.push(page)
    if (mode==='baseline') {res.end('[]'); return}
    if (mode==='error' && page==='2') {res.writeHead(500);res.end();return}
    if (page==='1') res.setHeader('Link','</comments?page=2>; rel="next"')
    const comment={issue_url:'http://localhost/api/v1/repos/org/name/issues/1',user:{login:'author'},
      id:2,body:'body',created_at:'2026-12-01T00:00:20Z'}
    res.end(JSON.stringify(page==='1'?[comment]:[{...comment,id:1,created_at:'2026-12-01T00:00:10Z'},comment]))
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  try {
    const address=server.address()
    assert.ok(address && typeof address!=='string')
    const target:SourceTargetConfig={kind:'gitea',workspace:root,repo:'org/name',allowedAuthors:['author'],
      baseUrl:'http://127.0.0.1:'+address.port}
    const poller=new SourcePoller({domain, clock:()=> '2026-12-01T00:00:00Z', teaConfigPath:join(root,'missing'),
      settings:{...DEFAULT_HOST_ROUTING_SETTINGS,sources:{enabled:true,targets:[target]}}})
    assert.ok((await poller.pollOnce()).targets[0]!.seededBaseline)
    mode='error'
    assert.match((await poller.pollOnce()).targets[0]!.error ?? '',/500/)
    mode='normal'
    const report=await poller.pollOnce()
    assert.equal(report.totalIngested,2)
    assert.equal(report.targets[0]!.duplicates,1)
    assert.equal((await poller.pollOnce()).totalIngested,0)
    assert.deepEqual(pages,['1','1','2','1','2','1','2'])
  } finally {
    server.close()
    domain.close()
  }
})

test('P1-4 首次建基线时 Gitea 仅请求首页且 GitHub 不带 --paginate', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-baseline-')))
  const domain = new Domain({ dbPath: ':memory:' })
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(req.url ?? '')
    res.setHeader('Link', '</comments?page=2>; rel="next"')
    const batch = Array.from({ length: 30 }, (_, i) => ({
      issue_url: 'http://localhost/api/v1/repos/org/name/issues/1',
      user: { login: 'author' },
      id: i + 1,
      body: 'hist-' + i,
      created_at: '2026-12-01T00:00:00Z',
    }))
    res.end(JSON.stringify(batch))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origPath = process.env.PATH
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const giteaPoller = new SourcePoller({
      domain,
      clock: () => '2026-12-01T00:05:00Z',
      teaConfigPath: join(root, 'missing'),
      settings: {
        ...DEFAULT_HOST_ROUTING_SETTINGS,
        sources: {
          enabled: true,
          targets: [{ kind: 'gitea', workspace: root, repo: 'org/name', allowedAuthors: ['author'], baseUrl: 'http://127.0.0.1:' + address.port }],
        },
      },
    })
    assert.ok((await giteaPoller.pollOnce()).targets[0]!.seededBaseline)
    assert.equal(requests.length, 1)
    assert.match(requests[0]!, /page=1/)
    assert.match(requests[0]!, /since=/)

    const ghLog = join(root, 'gh-args.log')
    const binDir = join(root, 'bin')
    mkdirSync(binDir)
    writeFileSync(join(binDir, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${ghLog}"\necho '[]'\n`, { mode: 0o700 })
    process.env.PATH = `${binDir}:${origPath ?? ''}`
    const ghPoller = new SourcePoller({
      domain,
      clock: () => '2026-12-01T00:05:00Z',
      settings: {
        ...DEFAULT_HOST_ROUTING_SETTINGS,
        sources: {
          enabled: true,
          targets: [{ kind: 'github', workspace: root, repo: 'acme/app', allowedAuthors: ['author'] }],
        },
      },
    })
    assert.ok((await ghPoller.pollOnce()).targets[0]!.seededBaseline)
    const argsText = execFileSync('/bin/cat', [ghLog], { encoding: 'utf8' })
    assert.doesNotMatch(argsText, /--paginate/)
  } finally {
    process.env.PATH = origPath
    server.close()
    domain.close()
  }
})

test('P1-6 confirmPr 忽略仓库 owner/repo 大小写差异，仍拒绝不同提交', async () => {
  const { root, repo, git } = setupRepository()
  const bare = join(root, 'origin.git')
  git('init', '--bare', bare)
  const origin = 'https://site.invalid:4444'
  git('remote', 'add', 'origin', origin + '/Org/Name.git')
  git('remote', 'set-url', '--push', 'origin', bare)
  git('checkout', '-b', 'test/case')
  const expectedCommit = git('rev-parse', 'HEAD')
  const pr = {
    number: 9,
    html_url: origin + '/org/name/pulls/9',
    base: { ref: 'main' },
    head: { ref: 'test/case', sha: expectedCommit, repo: { full_name: 'org/name' } },
    state: 'open',
    merged: false,
  }
  const forge = new ForgeChannel({
    teaBin: join(root, 'missing'),
    env: { GITEA_TOKEN: 'fixture' },
    fetchImpl: async (_url, init) => Response.json(pr, { status: init?.method === 'POST' ? 201 : 200 }),
  })
  const delivered = await forge.deliver({
    workspaceDir: repo,
    gitDeliveryMode: 'push_pr',
    title: 'case check',
    body: 'body',
    expectedCommit,
  })
  assert.equal(delivered.prNumber, 9)
  pr.head.sha = 'different'
  await assert.rejects(forge.deliver({
    workspaceDir: repo, gitDeliveryMode: 'push_pr', title: 'bad', body: 'body', expectedCommit,
  }), /不匹配/)
})

/** @author Pjh */
import { decisionMemoryTool } from '../decision-memory.ts'
import { type FeatureFlags, filterEnabledRouterTools } from '../features.ts'

export const MAX_WAIT_TIMEOUT_MS = 120_000

export const ROUTER_TOOLS = [
  decisionMemoryTool,
  {
    name: 'sa_submit',
    description: '向 Coordinator 提交新工单并按来源入口分池拆单。',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['message', 'tasks'],
      properties: {
        opId: { type: 'string' },
        workspace: {
          type: 'string',
          description: '目标工作目录路径；默认沿用当前绑定窗口目录，仅当目标为当前工作区内嵌套独立 Git 仓库时显式传入该子仓路径，无目录会话 "sa:no-workspace" 仅限 mode="live_read"',
        },
        repoCommonDir: { type: 'string' },
        message: { type: 'string' },
        surface: {
          type: 'string',
          enum: ['agy-app', 'agy-cli', 'codex-cli'],
          description: '发起端标识（未设置 x-super-agent-surface 头时必传）',
        },
        clientSessionId: { type: 'string' },
        eventRef: { type: 'string', description: '可选：关联的本机待评估事件引用（event:<id>）' },
        threads: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：建单并自动订阅的 Thread 列表（如 github:owner/repo#42、topic:auth），后续同 Thread 事件将 Fast Path 直通该 Worker',
        },
        tasks: {
          type: 'array',
          description: '待派发的子任务列表',
          items: {
            type: 'object',
            required: ['title', 'instructions'],
            properties: {
              key: { type: 'string', description: '可选批内依赖键（供同批其他任务 dependencies 引用）' },
              title: { type: 'string', description: '简短工作目标标题（动作+对象+预期结果，保留用户给定标题，禁止放入敏感正文或整段提示）' },
              instructions: { type: 'string', description: '交给 Worker 的完整执行要求' },
              mode: {
                type: 'string',
                enum: ['live_read', 'exclusive_exec', 'write'],
                description: '默认 live_read；无目录 sa:no-workspace 仅允许 live_read，改文件必须传具体物理目录 workspace 并设 write',
              },
              role: { type: 'string', enum: ['worker', 'reviewer'], description: '默认 worker' },
              complexity: { type: 'string', enum: ['simple', 'standard', 'complex'], description: '任务复杂度：simple(简单查询/小改)、standard(常规开发)、complex(复杂重构/架构)' },
              dependencies: {
                type: 'array',
                items: { type: 'string' },
                description: '依赖的同批 key 或已有 ticketId',
              },
              targetPool: {
                type: 'string',
                enum: ['agy-cli', 'codex-cli'],
                description: '显式指定执行池（默认跟随入口所属体系；仅支持 agy-cli | codex-cli）',
              },
              model: { type: 'string', description: '可选：显式指定并锁定的模型' },
              provider: { type: 'string', description: '可选：指定模型提供方' },
              reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
              modelLocked: { type: 'boolean', description: '是否锁定指定模型禁止降级' },
              account: { type: 'string', description: '可选：指定账号标识用于配额冷却隔离' },
              allowSubagents: { type: 'boolean', description: '可选：仅当用户明确要求子代理或指定子 Agent 协作时设为 true，默认禁止' },
        isolateWorktree: { type: 'boolean', description: 'Git 写工单始终在独立 git worktree 隔离执行并在主分支干净时自动变基/快进合入；false 仅适用于非 Git 目录' },
              gitDeliveryMode: {
                type: 'string',
                enum: ['local_only', 'push_pr', 'auto_merge_authorized'],
                description: 'Git 交付策略',
              },
              threads: {
                type: 'array',
                items: { type: 'string' },
                description: '可选：该子任务单独订阅的 Thread 列表（source:id）',
              },
            },
          },
        },
      },
    },
  },
  {
    name: 'sa_follow',
    description: '向已有工单追加补充要求或切换访问模式',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id', 'text'],
      properties: {
        opId: { type: 'string' },
        foregroundRevision: { type: 'integer', minimum: 0, description: '已接管时传 sa_status 返回的前台版本' },
        id: { type: 'string' },
        text: { type: 'string' },
        mode: { type: 'string', enum: ['live_read', 'exclusive_exec', 'write', 'read'] },
        interrupt: { type: 'boolean', description: '后续附加检查或不打断当前轮时传 false（等轮末无损续跑保缓存）；立即纠偏/改方向或早期调整同一产物要求传 true 或省略（默认 true 中断）' },
        reauthorize: { type: 'boolean', description: '超出原 Mandate 授权时为 true，保留原工单并重新 Eval 新建工单' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_subscribe',
    description: '为工单订阅或退订外部/话题 Thread（如 github:owner/repo#42、topic:auth），支持后续同 Thread 事件 Fast Path 直通 Worker',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['action', 'thread'],
      properties: {
        opId: { type: 'string' },
        foregroundRevision: { type: 'integer', minimum: 0, description: '已接管时传 sa_status 返回的前台版本' },
        action: { type: 'string', enum: ['subscribe', 'unsubscribe'] },
        ticketId: { type: 'string', description: 'subscribe 时必传；unsubscribe 时可选（省略则退订该 Thread 下全部工单）' },
        thread: { type: 'string', description: 'Thread 标识（source:id 格式）' },
        contextOnly: { type: 'boolean', description: 'subscribe 时可选：仅作只读上下文订阅（默认 false）' },
        trackLifecycle: { type: 'boolean', description: 'subscribe 时可选：是否绑定生命周期跟踪（默认 true；false 为普通订阅）' },
        reason: { type: 'string', description: 'unsubscribe 时可选退订原因' },
      },
    },
  },
  {
    name: 'sa_status',
    description: '查询当前工作区与接入端（或全局 --all）的工单和并发池态势',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
        all: { type: 'boolean' },
        includeArchived: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sa_read',
    description: '按引用链分页读取 Event / Thread / Ticket / Assignment / Report / Evidence / Attention 详情',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['ref'],
      properties: {
        ref: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'sa_spawn_subtask',
    description: '在父工单作用域内派生权限单调收敛的子工单（Subagent / Agent Team）',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['parentTicketId', 'title', 'instructions'],
      properties: {
        opId: { type: 'string' },
        parentTicketId: { type: 'string' },
        title: { type: 'string' },
        instructions: { type: 'string' },
        mode: { type: 'string', enum: ['live_read', 'exclusive_exec', 'write'] },
        role: { type: 'string', enum: ['worker', 'reviewer'] },
        workspace: { type: 'string' },
        gitDeliveryMode: { type: 'string', enum: ['local_only', 'push_pr', 'auto_merge_authorized'] },
        isolateWorktree: { type: 'boolean' },
        targetPool: { type: 'string', enum: ['agy-cli', 'codex-cli'] },
        priority: { type: 'integer' },
        budgetTokens: { type: 'integer', minimum: 1 },
        complexity: { type: 'string', enum: ['simple', 'standard', 'complex'] },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        modelLocked: { type: 'boolean' },
        foregroundRevision: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'sa_control',
    description: '暂停、取消或恢复指定工单',
    annotations: { destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['id', 'action'],
      properties: {
        opId: { type: 'string' },
        foregroundRevision: { type: 'integer', minimum: 0, description: '已接管时传 sa_status 返回的前台版本' },
        id: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'cancel', 'resume'] },
        confirmNoActiveExecution: {
          type: 'boolean',
          description: '仅用于解除无句柄 needs_reconcile 占用（有外部句柄的未知执行须通过独立管理员 CLI 核销）',
        },
        reason: {
          type: 'string',
          description: '配合无句柄 confirmNoActiveExecution 使用的人工核实说明（写入核销审计）',
        },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_takeover',
    description: '主动接管工单、项目或执行池未完任务并迁移至当前入口所属执行体系',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        opId: { type: 'string' },
        id: { type: 'string' },
        ticketIds: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: ['ticket', 'project', 'pool'] },
        sourcePool: { type: 'string', enum: ['agy-cli', 'codex-cli'] },
        workspace: { type: 'string' },
        allowAllWorkspaces: { type: 'boolean' },
        foregroundRevision: { type: 'integer', minimum: 0 },
        newModel: { type: 'string' },
        newReasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        lockNewModel: { type: 'boolean' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_resolve_attention',
    description: '回复工单挂起的 Attention 提问或安全审批',
    annotations: { destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['attentionId'],
      properties: {
        opId: { type: 'string' },
        foregroundRevision: { type: 'integer', minimum: 0, description: '已接管时传 sa_status 返回的前台版本' },
        attentionId: { type: 'string' },
        allow: { type: 'boolean' },
        defer: { type: 'boolean', description: '仅用于多义事件：暂缓处理并保留待办' },
        scope: { type: 'string', enum: ['once'] },
        targetTicketId: { type: 'string', description: '多义事件路由时显式指定接手工单编号' },
        reply: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_diagnose',
    description: '只读调用独立 Watchdog 解释指定工单卡住原因与纠偏建议',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_wait',
    description: '阻塞等待指定工单收敛或触发 Attention（仅在用户明确要求同步等待时调用，常规异步派单严禁使用）',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        ticketIds: { type: 'array', items: { type: 'string' } },
        timeoutMs: { type: 'integer', minimum: 100, maximum: MAX_WAIT_TIMEOUT_MS },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_policy',
    description: '查询或更新本地三端 Auto-Route Policy 自动路由门控（不撤销既有运行中工单 Mandate）',
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      properties: {
        opId: { type: 'string' },
        action: { type: 'string', enum: ['get', 'set'] },
        defaultMode: { type: 'string', enum: ['auto-route', 'passthrough'] },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        mode: { type: 'string', enum: ['inherit', 'auto-route', 'passthrough'] },
        resetSurfaces: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sa_open_panel',
    description: '打开 Super Agent 实时分池队列与 Attention 交互面板',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: {
      ui: { resourceUri: 'ui://super-agent/panel.html', visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Super Agent' },
          { type: 'global', title: 'Super Agent' },
        ],
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
        all: { type: 'boolean' },
        focusAttentionId: { type: 'string' },
      },
    },
  },
] as const

const RESIDENT_EXCLUDED_TOOLS = new Set(['sa_policy', 'sa_open_panel'])
const RESIDENT_STRIPPED_TOP_PROPS = new Set(['surface', 'clientSessionId', 'opId', 'repoCommonDir'])
const RESIDENT_COMPACT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  workspace: '默认沿用当前目录；仅嵌套独立 Git 子仓时传',
  interrupt: '附加检查或不打断传 false 等轮末保缓存；纠偏/早期改需求传 true 中断',
  reauthorize: '超原授权时重建新工单',
  allowSubagents: '仅用户明确要求子代理时传 true',
  isolateWorktree: 'Git 写单默认隔离；false 仅限非 Git',
}
const RESIDENT_DROP_DESCRIPTIONS = new Set([
  'tasks',
  'key',
  'title',
  'instructions',
  'mode',
  'role',
  'complexity',
  'dependencies',
  'model',
  'provider',
  'modelLocked',
  'account',
  'gitDeliveryMode',
  'defer',
  'targetTicketId',
])
const RESIDENT_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  sa_status: '查询当前工作区工单与并发池状态',
}

function slimSchemaProps(
  rawProps: Record<string, unknown>,
  excludedKeys: ReadonlySet<string>,
  features: FeatureFlags,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawProps)) {
    if (excludedKeys.has(key)) continue
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      out[key] = value
      continue
    }
    const prop = { ...(value as Record<string, unknown>) }
    if (key in RESIDENT_COMPACT_DESCRIPTIONS) {
      prop.description = RESIDENT_COMPACT_DESCRIPTIONS[key]
    } else if (RESIDENT_DROP_DESCRIPTIONS.has(key) || (typeof prop.description === 'string' && prop.description.length > 36)) {
      delete prop.description
    }
    if (key === 'tasks' && typeof prop.items === 'object' && prop.items !== null && !Array.isArray(prop.items)) {
      const items = { ...(prop.items as Record<string, unknown>) }
      if (typeof items.properties === 'object' && items.properties !== null && !Array.isArray(items.properties)) {
        const taskExcluded = new Set<string>()
        if (!features.sourcePolling) taskExcluded.add('threads')
        if (!features.codexSurface) taskExcluded.add('targetPool')
        items.properties = slimSchemaProps(items.properties as Record<string, unknown>, taskExcluded, features)
      }
      prop.items = items
    }
    out[key] = prop
  }
  return out
}

export function buildResidentRouterTools(features: FeatureFlags): Array<{
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}> {
  const excludedTop = new Set(RESIDENT_STRIPPED_TOP_PROPS)
  if (!features.sourcePolling) {
    excludedTop.add('eventRef')
    excludedTop.add('threads')
  }
  if (!features.codexSurface) excludedTop.add('targetPool')
  if (!features.crossSurfaceTakeover) excludedTop.add('foregroundRevision')

  return filterEnabledRouterTools(ROUTER_TOOLS, features)
    .filter(tool => !RESIDENT_EXCLUDED_TOOLS.has(tool.name))
    .map(tool => {
      const perToolExcluded = tool.name === 'sa_status'
        ? new Set([...excludedTop, 'all', 'workspace'])
        : excludedTop
      const rawSchema = tool.inputSchema as {
        readonly type?: unknown
        readonly required?: readonly string[]
        readonly properties?: Record<string, unknown>
      }
      const nextProps = rawSchema.properties
        ? slimSchemaProps(rawSchema.properties, perToolExcluded, features)
        : undefined
      const nextRequired = Array.isArray(rawSchema.required)
        ? rawSchema.required.filter(k => !perToolExcluded.has(k))
        : undefined
      const inputSchema: Record<string, unknown> = {
        type: rawSchema.type ?? 'object',
        ...(nextRequired && nextRequired.length > 0 ? { required: nextRequired } : {}),
        ...(nextProps ? { properties: nextProps } : {}),
      }
      return {
        name: tool.name,
        description: RESIDENT_TOOL_DESCRIPTIONS[tool.name] ?? tool.description,
        inputSchema,
      }
    })
}

export const WORKER_TOOLS = [
  {
    name: 'sa_worker_progress',
    description: '向 Coordinator 上报当前执行代次的进展检查点或证据',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        checkpoint: { type: 'string' },
        evidence: {},
        tokenUsage: { type: 'object' },
      },
    },
  },
  {
    name: 'sa_worker_attention',
    description: '挂起当前执行轮并创建需要人类答复或审批的 Attention 阻塞项',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['kind', 'prompt'],
      properties: {
        kind: { type: 'string', enum: ['question', 'approval'] },
        prompt: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        dirtyWorktree: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sa_worker_report',
    description: '提交当前执行代次的结构化完工报告触发有序静默与门禁验收',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['summary', 'accepted'],
      properties: {
        summary: {
          type: 'string',
          description: '面向 AGY App 原生 Markdown 渲染的总结：首句直接给核心结论（勿含 T-xx/assignmentId，严禁自述“等待合入/已合入”），多要点用 `1. **粗体短标题**：短句`，引用文件用 `[文件名](file:///当前工作区绝对路径#L行号)`，代码/命令/分支/数值用反引号包裹。',
        },
        accepted: { type: 'boolean' },
        requirementsVersion: { type: 'integer' },
        turnId: { type: 'string' },
        evidence: {},
        tokenUsage: { type: 'object' },
      },
    },
  },
  {
    name: 'sa_worker_handback',
    description: '将误投递给当前工单的订阅直通事件退回 Router 重新评估',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['triggerRef', 'reason'],
      properties: {
        triggerRef: { type: 'string', description: '事件引用（trigger:<id> 或 event:<id>）' },
        reason: { type: 'string', description: '退回理由' },
      },
    },
  },
] as const

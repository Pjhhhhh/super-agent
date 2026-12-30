/** @author Pjh */
// 隔离门禁回归夹具：测试代码试图解析真实正式目录，Store 路径与 Hook 路径都必须被拦下。
import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveHomeDir } from '../../../src/hooks/state.ts'
import { resolveSuperAgentHome } from '../../../src/paths.ts'

test('Hook 入口解析真实正式目录被拦下', () => {
  assert.throws(() => resolveHomeDir(process.env.SA_REAL_OFFICIAL_HOME), /隔离测试禁止访问正式 SUPER_AGENT_HOME/)
})

test('Store 路径解析真实正式目录（应抛错使本次运行失败）', () => {
  resolveSuperAgentHome(process.env.SA_REAL_OFFICIAL_HOME)
})

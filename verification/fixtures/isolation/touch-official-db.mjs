/** @author Pjh */
// 隔离门禁回归夹具：模拟正式守护进程在隔离测试期间写入正式库（只改 mtime）。
import { utimesSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

test('模拟守护进程写正式库', () => {
  const future = new Date(Date.now() + 60_000)
  utimesSync(join(process.env.SA_REAL_OFFICIAL_HOME, 'state.sqlite'), future, future)
})

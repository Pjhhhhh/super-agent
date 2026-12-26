import { realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { WorkspaceManager, type PrepareWriteRequest, type WorkspaceManagerOptions } from './workspace-manager.ts'

function prepare(request: PrepareWriteRequest, manager: WorkspaceManager) {
  const {workspaceDir, existing} = request
  const mode = request.isolateMode ?? (request.isolate === true ? 'always' : request.isolate === false ? 'never' : 'auto')
  const inspection = manager.inspectWorkspace(workspaceDir)
  const {repoCommonDir, topLevelDir} = inspection
  if (!existing && mode === 'never') return {repoCommonDir, workspaceDir}
  if (!topLevelDir) {
    if (mode === 'always') throw new Error('隔离写入需要可检出的 Git 仓库')
    return { repoCommonDir, workspaceDir }
  }
  if (!existing && request.requireCleanBase && manager.inspectWorktreeStatus(workspaceDir).dirty) {
    throw new Error('原工作树有未提交内容，无法保证独立工作树包含这些输入')
  }
  let tree = existing ?? manager.allocateWorktree(workspaceDir, request)
  if (existing && !manager.inspectWorktreeStatus(existing.worktreePath).dirty) {
    const wtCommit = manager.currentCommit(existing.worktreePath)
    const mainHead = manager.currentCommit(workspaceDir)
    if (wtCommit && existing.baseCommit && wtCommit === existing.baseCommit && mainHead && mainHead !== existing.baseCommit) {
      tree = manager.fastForwardCleanWorktree(existing, mainHead)
    }
  }
  const target = realpathSync(join(tree.worktreePath, relative(topLevelDir, workspaceDir)))
  if (tree.repoCommonDir !== repoCommonDir || (target !== tree.worktreePath && !target.startsWith(tree.worktreePath + sep))
      || manager.inspectWorkspace(target).repoCommonDir !== repoCommonDir) {
    throw new Error('隔离工作区不属于目标仓库')
  }
  return {tree, workspaceDir:target, repoCommonDir}
}

const {request, options} = workerData as {request:PrepareWriteRequest, options:WorkspaceManagerOptions}
parentPort!.postMessage(prepare(request, new WorkspaceManager(options)))

/** @author Pjh */
export const PANEL_SCRIPT_FORMATTERS = String.raw`
  function isSurfaceEnabled(data, surf) {
    if (surf === 'agy-app') return true;
    const f = data && data.features;
    if (!f) return true;
    if (surf === 'agy-cli') return f.agyCliSurface === true;
    if (surf === 'codex-cli') return f.codexSurface === true;
    return false;
  }

  function getEnabledSurfaces(data) {
    return ['agy-app', 'agy-cli', 'codex-cli'].filter(function (s) {
      return isSurfaceEnabled(data, s);
    });
  }

  function isPoolEnabled(data, pool) {
    if (pool && typeof pool.enabled === 'boolean') return pool.enabled;
    const f = data && data.features;
    if (pool && pool.poolKey === 'codex-cli' && f) return f.codexSurface === true;
    return true;
  }

  function isTakeoverEnabled(data) {
    const f = data && data.features;
    return !f || f.crossSurfaceTakeover === true;
  }

  function formatWorkspaceLabel(workspace) {
    if (workspace === NO_WORKSPACE) return NO_WORKSPACE_LABEL;
    const parts = String(workspace).split('/');
    return parts[parts.length - 1] || String(workspace);
  }

  function formatTriggerRef(eventRef) {
    const raw = String(eventRef || '');
    if (raw.indexOf('event:') === 0) {
      return 'event:' + raw.slice(6, 14);
    }
    return raw.slice(0, 8);
  }

  function takeoverCommand(poolKey, threadId) {
    if (!threadId || UNSAFE_ID.test(threadId) || threadId.indexOf(String.fromCharCode(96)) !== -1) return null;
    if (poolKey === 'codex-cli') return 'codex resume ' + threadId;
    if (poolKey === 'agy-cli') return 'super-agent takeover ' + threadId;
    return 'agy --conversation ' + threadId;
  }

  function stripMachinePrefix(text) {
    return String(text || '')
      .trim()
      .replace(/^\[\s*T-\d+\s*\|\s*kind=(?:approval|question)\s*\|\s*gen=\d+\s*\|\s*ws=[^\]]+\]\s*/i, '')
      .replace(/^工单\s+T-\d+\s+/, '')
      .replace(/^\[Watchdog\s+偏离提醒\]\s*/i, '')
      .replace(/(?:工作树\s+)?\/[^\s\n\x60"'()（），。；]*?\/worktrees\/[0-9a-f]{8}\/[A-Za-z0-9._-]+(?:-g\d+)?\s*|工作树\s+\/[^\n]*?\/worktrees\/[^\s\n]+\s*/gi, '');
  }

  function formatTicketStatusLabel(status) {
    const map = {
      running: '运行中',
      waiting: '待确认',
      needs_reconcile: '需人工核对',
      paused: '已暂停',
      completed: '已完成',
      failed: '已失败',
      cancelled: '已取消',
      queued: '排队中',
      launching: '启动中',
      verifying: '验收中',
      pause_requested: '暂停中',
      cancel_requested: '取消中'
    };
    return map[status] || String(status || '');
  }

  function formatDeliveryStageLabel(stage) {
    const map = {
      working: '执行中',
      verified: '已验收',
      pending_delivery: '待交付',
      committed_unmerged: '已提交待合入',
      delivery_unconfirmed: '交付待核实',
      delivered: '已交付',
      needs_reconcile: '需人工核对',
      aborted: '已中止'
    };
    return map[stage] || String(stage || '');
  }

  function formatAccessModeLabel(mode) {
    const map = {
      live_read: '只读',
      exclusive_exec: '独占检查',
      write: '写入'
    };
    return map[mode] || '';
  }

  function formatStopStateLabel(stopState) {
    const map = {
      quiesced: '已静默',
      stopping: '停止中',
      stop_requested: '已请求停止',
      timed_out: '停止超时',
      active: '运行中'
    };
    return map[stopState] || String(stopState || '');
  }

  function formatOutboxStatusLabel(status) {
    const map = {
      sent: '已回投',
      pending: '待回投',
      withdrawn: '已撤回',
      dropped: '已丢弃',
      failed: '投递失败'
    };
    return map[status] || String(status || '');
  }

  function formatOutboxKindLabel(kind) {
    const map = {
      reply: '结果',
      notice: '通知',
      question: '提问',
      acknowledgement: '已受理'
    };
    return map[kind] || String(kind || '');
  }

  function formatApprovalOptionLabel(optText) {
    const map = {
      allow_once: '允许一次',
      allow_always: '始终允许',
      reject_once: '拒绝本次',
      reject_always: '始终拒绝'
    };
    return map[optText] || optText;
  }

  function formatShortTime(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      const now = new Date();
      const hh = ('0' + d.getHours()).slice(-2);
      const mm = ('0' + d.getMinutes()).slice(-2);
      const sameDay = d.getFullYear() === now.getFullYear()
        && d.getMonth() === now.getMonth()
        && d.getDate() === now.getDate();
      if (sameDay) return hh + ':' + mm;
      const mo = ('0' + (d.getMonth() + 1)).slice(-2);
      const dd = ('0' + d.getDate()).slice(-2);
      return mo + '-' + dd + ' ' + hh + ':' + mm;
    } catch (e) {
      return '';
    }
  }

  function formatPoolCompactTokens(usage) {
    if (!usage) return '未上报';
    const compact = formatCompactTokens(usage);
    const input = Number(usage.inputTokens || 0);
    const cached = Number(usage.cachedInputTokens || 0);
    if (input > 0 && cached > 0) {
      return compact + '（缓存 ' + Math.round((cached / input) * 100) + '%）';
    }
    return compact;
  }

  function isTicketTerminal(status) {
    return status === 'completed' || status === 'cancelled' || status === 'failed';
  }

  function isPendingDeliveryTicket(ticket) {
    return Boolean(ticket && ticket.status === 'completed' && ticket.deliveryStage && ticket.deliveryStage !== 'delivered');
  }

  function ticketNumericId(id) {
    const m = /^T-(\d+)$/i.exec(String(id || ''));
    return m ? Number(m[1]) : 0;
  }

  function sortTicketsForDisplay(tickets) {
    return tickets.slice().sort(function (a, b) {
      const aGroup = !isTicketTerminal(a.status) ? 0 : (isPendingDeliveryTicket(a) ? 1 : 2);
      const bGroup = !isTicketTerminal(b.status) ? 0 : (isPendingDeliveryTicket(b) ? 1 : 2);
      if (aGroup !== bGroup) return aGroup - bGroup;
      const aTime = String(a.updatedAt || a.checkpointAt || a.createdAt || '');
      const bTime = String(b.updatedAt || b.checkpointAt || b.createdAt || '');
      if (aTime !== bTime) return bTime.localeCompare(aTime);
      return ticketNumericId(b.id) - ticketNumericId(a.id);
    });
  }

  function formatCompactTokens(usage) {
    if (!usage) return '未上报';
    const n = Number(usage.totalTokens || 0);
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M tok';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k tok';
    return n + ' tok';
  }

  function formatTokenUsageText(usage) {
    if (!usage) return '未上报';
    const uncached = Math.max(0, Number(usage.inputTokens || 0) - Number(usage.cachedInputTokens || 0));
    const hitRate = usage.inputTokens > 0 ? Math.round((usage.cachedInputTokens / usage.inputTokens) * 100) : 0;
    const parts = ['new in ' + uncached, 'cached ' + usage.cachedInputTokens + ' (' + hitRate + '%)', 'out ' + usage.outputTokens];
    if (usage.reasoningOutputTokens > 0) parts.push('reason ' + usage.reasoningOutputTokens);
    const cost = typeof usage.costUsd === 'number' ? ' · $' + Number(usage.costUsd).toFixed(4) : '';
    const subTotal = usage.subagentTokenUsage && Number(usage.subagentTokenUsage.totalTokens || 0) > 0
      ? Number(usage.subagentTokenUsage.totalTokens)
      : 0;
    const workerTotal = usage.workerTokenUsage && typeof usage.workerTokenUsage.totalTokens === 'number'
      ? Number(usage.workerTokenUsage.totalTokens)
      : Math.max(0, Number(usage.totalTokens || 0) - subTotal);
    const splitSuffix = subTotal > 0 ? ' [Worker ' + workerTotal + ' + Subagent ' + subTotal + ']' : '';
    return usage.totalTokens + ' tok (' + parts.join(' / ') + ')' + splitSuffix + cost;
  }

  function nowClock() {
    const d = new Date();
    const hh = ('0' + d.getHours()).slice(-2);
    const mm = ('0' + d.getMinutes()).slice(-2);
    const ss = ('0' + d.getSeconds()).slice(-2);
    return hh + ':' + mm + ':' + ss;
  }
`

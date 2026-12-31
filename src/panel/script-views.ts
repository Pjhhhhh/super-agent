/** @author Pjh */
export const PANEL_SCRIPT_VIEWS = String.raw`
  function renderTicket(data, ticket) {
    const noWorkspace = ticket.workspace === NO_WORKSPACE;
    const pendingDelivery = isPendingDeliveryTicket(ticket);
    const modeLabel = formatAccessModeLabel(ticket.mode);
    const timeLabel = formatShortTime(ticket.updatedAt || ticket.createdAt);
    const workspaceBadge = h('span', {
      className: noWorkspace ? 'badge nows' : 'badge',
      'data-role': 'workspace',
      title: noWorkspace ? NO_WORKSPACE_LABEL : ticket.workspace,
      text: formatWorkspaceLabel(ticket.workspace)
    });
    const deliveryBadge = pendingDelivery
      ? h('span', { className: 'badge', 'data-role': 'delivery-badge', 'data-status': ticket.deliveryStage, text: formatDeliveryStageLabel(ticket.deliveryStage) })
      : null;
    const head = h('div', { className: 'row between' },
      h('div', { className: 'row' },
        h('strong', { className: 'ticket-title', text: ticket.title || ticket.id }),
        h('span', { className: 'badge', 'data-role': 'status', 'data-status': ticket.status, text: formatTicketStatusLabel(ticket.status) }),
        deliveryBadge,
        modeLabel ? h('span', { className: 'badge', 'data-role': 'access-mode', text: modeLabel }) : null,
        h('span', { className: 'badge', text: ticket.surface }),
        workspaceBadge),
      timeLabel ? h('span', { className: 'time-meta', text: timeLabel }) : null);

    const box = h('div', {
      className: 'ticket',
      'data-ticket-id': ticket.id,
      'data-ticket-status': ticket.status,
      'data-pending-delivery': pendingDelivery ? 'true' : 'false'
    }, head);
    if (ticket.refs && ticket.refs.event) {
      box.append(h('div', {
        className: 'ticket-meta',
        'data-role': 'trigger-ref',
        title: String(ticket.refs.event),
        text: 'Trigger: ' + formatTriggerRef(ticket.refs.event)
      }));
    }
    box.append(h('div', { className: 'ticket-meta', 'data-role': 'token-usage', text: 'Token 用量: ' + formatTokenUsageText(ticket.tokenUsage) }));
    if (ticket.requestedModel || ticket.confirmedModel || ticket.modelMismatch || ticket.modelConfirmed || ticket.runtimeModelConfirmed || ticket.orchestratorConfig || ticket.orchestratorProof) {
      const orchCfg = ticket.orchestratorConfig || null;
      const orchProof = ticket.orchestratorProof || null;
      if (orchCfg || orchProof) {
        const mReq = ticket.requestedModel || 'default';
        const srcRaw = (orchProof && orchProof.source) || (orchCfg && orchCfg.source) || '';
        const srcUnspecified = orchCfg && orchCfg.plannerSource === 'agy-app-unspecified' && orchCfg.executorSource === 'agy-app-unspecified';
        const srcLabel = srcRaw === 'agy-app'
          ? (srcUnspecified ? 'AGY App (宿主默认未指定)' : (orchCfg && orchCfg.failed ? 'AGY App (读取失败)' : 'AGY App'))
          : srcRaw === 'agy-cli'
            ? 'AGY CLI'
            : srcRaw === 'explicit'
              ? '独立配置'
              : '默认';
        const roleStatusLabel = function (s) {
          if (s === 'confirmed') return '已确认';
          if (s === 'outer_only') return '外层已确认(档位未单独实证)';
          if (s === 'not_invoked') return '本轮未调用';
          if (s === 'alias_only') return '仅宿主别名';
          if (s === 'mismatch') return '不匹配';
          return '未确认';
        };
        const plannerReq = (orchProof && orchProof.planner && orchProof.planner.requested) || (orchCfg && orchCfg.planner) || mReq;
        const plannerActual = (orchProof && orchProof.planner && orchProof.planner.actual) || '未确认';
        const plannerState = orchProof && orchProof.planner ? roleStatusLabel(orchProof.planner.status) : (ticket.runtimeModelConfirmed === true ? '已确认' : '未确认');
        const execReq = (orchProof && orchProof.executor && orchProof.executor.requested) || (orchCfg && orchCfg.executor) || '默认';
        const execProof = orchProof && orchProof.executor ? orchProof.executor : null;
        let execLine = 'Executor: 要求=' + execReq + ' · 状态=未确认';
        if (execProof) {
          if (execProof.status === 'not_invoked') {
            execLine = 'Executor: 要求=' + execReq + ' · 状态=本轮未调用';
          } else if (execProof.status === 'alias_only') {
            execLine = 'Executor: 要求=' + execReq + ' · 宿主记录=' + (execProof.hostRecorded || '未记录') + ' · 实际模型=未确认 · 实际档位=未确认';
          } else if (execProof.status === 'confirmed') {
            execLine = 'Executor: 要求=' + execReq + ' · 实际=' + (execProof.actual || '未确认') + ' · 状态=已确认';
          } else if (execProof.status === 'mismatch') {
            execLine = 'Executor: 要求=' + execReq + ' · 实际=' + (execProof.actual || execProof.hostRecorded || '未知') + ' · 状态=不匹配';
          }
        }
        const evBox = h('div', { className: 'ticket-meta', 'data-role': 'model-evidence' },
          h('div', { text: 'Worker: ' + mReq + ' · 配置来源: ' + srcLabel }),
          h('div', { text: 'Planner: 要求=' + plannerReq + ' · 实际=' + plannerActual + ' · 状态=' + plannerState }),
          h('div', { text: execLine }));
        box.append(evBox);
      } else {
        const mReq = ticket.requestedModel || 'default';
        const mActual = ticket.confirmedModel || '未确认';
        const mStatus = ticket.modelMismatch
          ? '不匹配'
          : ticket.runtimeModelConfirmed === true
            ? '实际推理已验证'
            : ticket.modelConfirmed === true
              ? '配置已确认(缺推理记录)'
              : '未确认';
        const mEffort = ticket.confirmedReasoningEffort || ticket.requestedReasoningEffort || '';
        const mText = '模型=' + mActual + '(要求=' + mReq + ', 验证=' + mStatus + (mEffort ? ', 档位=' + mEffort : '') + ')';
        box.append(h('div', { className: 'ticket-meta', 'data-role': 'model-evidence', text: '模型证明: ' + mText }));
      }
    }
    const cleanSummary = ticket.summary ? stripMachinePrefix(ticket.summary) : '';
    const cleanWaitReason = ticket.waitReason ? stripMachinePrefix(ticket.waitReason) : '';
    if (cleanSummary && cleanSummary !== cleanWaitReason) {
      box.append(h('div', { className: 'ticket-summary', 'data-role': 'ticket-summary', text: cleanSummary }));
    }
    if (cleanWaitReason) {
      const reasonPrefix = ticket.status === 'needs_reconcile' ? '需人工核对原因: ' : '等待原因: ';
      box.append(h('div', { className: 'ticket-meta', text: reasonPrefix + cleanWaitReason }));
    }
    if (ticket.deliveryStage && ticket.deliveryStage !== 'working') {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'delivery-stage', text: '交付阶段: ' + formatDeliveryStageLabel(ticket.deliveryStage) }));
    }
    if (ticket.verification && ticket.verification.missing && ticket.verification.missing.length) {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'verification-missing', text: '验收缺口: ' + ticket.verification.missing.join('; ') }));
    }
    if (ticket.childBlockers && ticket.childBlockers.length) {
      const blockerText = ticket.childBlockers.map(function (b) { return b.id + '(' + formatTicketStatusLabel(b.status) + '): ' + b.reason; }).join('; ');
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'child-blockers', text: '阻塞子工单: ' + blockerText }));
    }
    if (ticket.stopState && ticket.stopState !== 'none') {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'stop-state', text: '停止状态: ' + formatStopStateLabel(ticket.stopState) }));
    }
    if (ticket.retainedServices && ticket.retainedServices.length) {
      const svcText = ticket.retainedServices.map(function (s) { return s.label + (s.pid ? '(pid=' + s.pid + ')' : ''); }).join(', ');
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'retained-services', text: '保留服务: ' + svcText }));
    }
    if (ticket.inputDeliveries && ticket.inputDeliveries.length) {
      const inputText = ticket.inputDeliveries.map(function (d) { return d.kind + ':' + d.state; }).join(', ');
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'input-deliveries', text: '输入投递: ' + inputText }));
    }
    if (ticket.originSurface && ticket.originSurface !== ticket.surface) {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'origin-surface', text: '原入口: ' + ticket.originSurface + ' → 当前: ' + ticket.surface + ' (执行池: ' + ticket.poolKey + ')' }));
    }
    if (ticket.migrationFrozen) {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'migration-frozen', text: '体系迁移冻结中，禁止旧代派生' }));
    }

    const takeover = isTakeoverEnabled(data) ? takeoverCommand(ticket.poolKey, ticket.threadId) : null;
    if (takeover) {
      box.append(h('div', { className: 'takeover-box' }, h('span', { className: 'muted', text: '接管:' }), h('code', { 'data-role': 'takeover', text: takeover })));
    }

    const actions = h('div', { className: 'row' });
    if (!TERMINAL[ticket.status]) {
      if (RESUMABLE[ticket.status]) {
        actions.append(button('恢复', 'resume', function () { mutate('sa_control', { id: ticket.id, action: 'resume' }); }, { className: 'compact primary' }));
      } else {
        actions.append(button('暂停', 'pause', function () { mutate('sa_control', { id: ticket.id, action: 'pause' }); }, { className: 'compact' }));
      }
      if (ticket.status !== 'failed') {
        actions.append(button('取消', 'cancel', function () { mutate('sa_control', { id: ticket.id, action: 'cancel' }); }, { className: 'compact danger' }));
      }
    }
    actions.append(button(state.details[ticket.id] ? '收起' : '展开', 'expand', function () { toggleDetails(ticket); }, { className: 'compact' }));
    if (!noWorkspace) {
      actions.append(button('打开目录', 'open-directory', function () { openDirectory(ticket.workspace); }, { className: 'compact' }));
    }
    box.append(actions);

    const detail = state.details[ticket.id];
    if (detail) {
      detail.items.forEach(function (item) { box.append(h('pre', { 'data-role': 'detail', text: JSON.stringify(item, null, 2) })); });
      if (detail.nextOffset !== null && detail.nextOffset !== undefined) {
        box.append(button('加载更多', 'read-more', function () { loadDetails(ticket, detail.nextOffset); }, { className: 'compact' }));
      }
    }
    return box;
  }

  function renderRouterSessions(data, m) {
    const routers = m.routers;
    const box = h('section', { className: 'section', 'data-role': 'router-sessions' },
      h('div', { className: 'section-head' },
        h('h2', { text: 'Router 协调会话' }, h('span', { className: 'count-pill', text: String(routers.length) })),
        h('span', { className: 'ticket-meta', title: formatTokenUsageText(data.routerSelfTokenUsage), text: 'Router 协调开销: ' + formatPoolCompactTokens(data.routerSelfTokenUsage) })));
    if (routers.length === 0) {
      box.append(h('div', { className: 'inline-hint', text: '当前无正在使用的 Router 会话（发话路由中或持有在途 Worker 时自动显示）' }));
      const wsUsages = Array.isArray(data.routerTokenUsageByWorkspace) ? data.routerTokenUsageByWorkspace : [];
      if (wsUsages.length > 0) {
        const usageList = h('div', { className: 'section', 'data-role': 'router-workspace-usages' },
          h('div', { className: 'section-head' },
            h('h2', { text: '按工作区 Router 历史开销' }, h('span', { className: 'count-pill', text: String(wsUsages.length) }))));
        wsUsages.slice(0, 8).forEach(function (entry) {
          usageList.append(h('div', { className: 'team-card' },
            h('div', { className: 'team-card-body' },
              h('div', { className: 'row between' },
                h('span', { className: 'ticket-title', title: String(entry.workspace || ''), text: formatWorkspaceLabel(entry.workspace) }),
                h('span', { className: 'ticket-meta', title: formatTokenUsageText(entry.tokenUsage), text: formatPoolCompactTokens(entry.tokenUsage) })))));
        });
        box.append(usageList);
      }
      return box;
    }
    routers.forEach(function (session) {
      const noWs = session.workspace === NO_WORKSPACE;
      const shortId = String(session.clientSessionId || '').slice(0, 8);
      const prefix = session.isPartial ? '≥ ' : '';
      const isTurning = session.status === 'active';
      const selfText = '自身: ' + formatPoolCompactTokens(session.selfTokenUsage);
      const spawnedText = '派生 Ticket (' + ((session.ticketIds && session.ticketIds.length) || 0) + '): ' + formatCompactTokens(session.spawnedWorkerTokenUsage);
      const attrText = '归因小计: ' + prefix + formatCompactTokens(session.attributedTokenUsage);
      const cleanTitle = String(session.title || '只读 Router 主会话').replace(/\s+/g, ' ').trim();

      const card = h('div', {
        className: 'router-card',
        'data-router-session': session.clientSessionId,
        'data-router-status': session.status
      },
      h('div', { className: 'router-top' },
        h('div', { className: 'pixel-frame sm' },
          h('div', { className: 'pixel-sprite sm' }, h('div', { className: 'pixel-art pixel-router' }))),
        h('div', { className: 'router-body' },
          h('div', { className: 'row' },
            h('span', { className: 'pulse-dot', 'data-tone': 'ok', 'data-pulse': isTurning ? 'true' : 'false' }),
            h('strong', { text: shortId || '-' }),
            h('span', { className: 'badge', 'data-status': 'running', text: isTurning ? '路由中' : '使用中' }),
            h('span', { className: 'badge', text: session.surface }),
            h('span', {
              className: noWs ? 'badge nows' : 'badge',
              title: noWs ? NO_WORKSPACE_LABEL : session.workspace,
              text: formatWorkspaceLabel(session.workspace)
            })),
          h('div', { className: 'router-title', text: cleanTitle }))),
      h('div', { className: 'router-ledger', 'data-role': 'router-token-usage' },
        h('span', { className: 'ledger-cell', title: formatTokenUsageText(session.selfTokenUsage), text: selfText }),
        h('span', { className: 'ledger-cell', text: spawnedText }),
        h('span', { className: 'ledger-cell', text: attrText })));
      box.append(card);
    });
    return box;
  }

  function renderTopologyBar(m, receipts) {
    const triggerActive = m.routers.length > 0 || m.activeCount > 0;
    const link0Active = triggerActive;
    const link1Active = m.routers.length > 0 || m.activeCount > 0;
    const link2Active = m.usedSlots > 0 || m.queuedSlots > 0;
    const pendingReceipts = receipts.filter(function (r) { return r.status === 'pending'; }).length;
    const outboxActive = pendingReceipts > 0 || m.activeCount > 0;
    const link3Active = outboxActive;
    const poolNodeLabel = m.pools.length === 1 ? '1 Pool' : (m.pools.length + ' Pools');

    return h('section', { className: 'topology-card', 'data-role': 'topology' },
      h('span', { className: 'eyebrow', text: 'LIVE PIPELINE · TRIGGER → OUTBOX' }),
      h('div', { className: 'topo-row' },
        h('div', { className: 'topo-node', 'data-node': 'trigger', 'data-active': triggerActive ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: 'Trigger' }),
          h('span', { className: 'topo-node-sub', text: 'source:local · ' + m.tickets.length + ' 条触发' })),
        h('div', { className: 'topo-link', 'data-flowing': link0Active ? 'true' : 'false' }),
        h('div', { className: 'topo-node', 'data-node': 'router', 'data-active': m.routers.length > 0 ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: 'Router' }),
          h('span', { className: 'topo-node-sub', text: m.routers.length + ' 在用' })),
        h('div', { className: 'topo-link', 'data-flowing': link1Active ? 'true' : 'false' }),
        h('div', { className: 'topo-node', 'data-node': 'coordinator', 'data-active': !state.error ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: 'Coordinator' }),
          h('span', { className: 'topo-node-sub', text: state.error ? '异常' : '在线' })),
        h('div', { className: 'topo-link', 'data-flowing': link2Active ? 'true' : 'false' }),
        h('div', { className: 'topo-node', 'data-node': 'pools', 'data-active': m.usedSlots > 0 ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: poolNodeLabel }),
          h('span', { className: 'topo-node-sub', text: m.usedSlots + '/' + m.totalSlots + ' 槽位' })),
        h('div', { className: 'topo-link', 'data-flowing': link3Active ? 'true' : 'false' }),
        h('div', { className: 'topo-node', 'data-node': 'outbox', 'data-active': outboxActive ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: 'Outbox' }),
          h('span', { className: 'topo-node-sub', text: m.sentCount + '/' + receipts.length + ' 已回投' }))));
  }

  function renderTicketsTab(data, attentions, m) {
    const attentionBox = h('section', { className: 'section', 'data-role': 'attentions' },
      h('div', { className: 'section-head' },
        h('h2', { text: 'Attention 审批与提问' }, h('span', { className: 'count-pill', text: String(attentions.length) }))));
    if (attentions.length === 0) {
      attentionBox.append(h('div', { className: 'inline-hint', text: '暂无挂起的审批或人工确认请求' }));
    } else {
      attentions.forEach(function (item) { attentionBox.append(renderAttention(item)); });
    }

    const tickets = m.tickets;
    const filteredTickets = filterTicketsByStatus(tickets);
    const ticketBox = h('section', { className: 'section', 'data-role': 'tickets' },
      h('div', { className: 'section-head' },
        h('h2', { text: 'Worker 执行队列' }, h('span', { className: 'count-pill', text: String(filteredTickets.length) }))));
    const statusBar = renderStatusFilterBar(m);
    if (statusBar) ticketBox.append(statusBar);

    if (tickets.length === 0) {
      const enabledSurfaces = getEnabledSurfaces(data);
      const isSingleSurface = enabledSurfaces.length === 1;
      const targetSurf = state.surface || 'agy-app';
      const isTargetAuto = resolveEffectiveSurfaceMode(data.policy, targetSurf) === 'auto-route'
        || (!state.surface && data.policy && data.policy.defaultMode === 'auto-route');
      const emptyTitle = isTargetAuto ? '自动路由已启用，等待下一轮新发话' : '当前处于「原生直通」策略（未开启自动路由）';
      const emptyDesc = isTargetAuto
        ? '策略切换不回溯接管历史消息；在新会话中发话后，Hook 会自动转交后台只读 Router 拆单执行并在此同步进度与分账 Token（既有老会话默认免拦截）。'
        : '此时宿主原生会话直接执行，不会进入本面板（历史对话不回溯）。点击右侧按钮开启后，从下一轮新发话起自动经只读 Router 拆单执行；当前也可显式调用 sa_submit 或终端派单：';
      const emptyActions = !isTargetAuto
        ? button(isSingleSurface ? '开启自动路由' : '开启默认自动路由', 'enable-auto-route', function () {
            if (isSingleSurface) mutate('sa_policy', { action: 'set', surface: 'agy-app', mode: 'auto-route' });
            else mutate('sa_policy', { action: 'set', defaultMode: 'auto-route', resetSurfaces: true });
          }, { className: 'compact primary' })
        : null;
      const cliHint = isSingleSurface
        ? 'super-agent on --surface agy-app   # 或 super-agent submit --workspace <项目目录> --message "你的工单要求"'
        : 'super-agent on   # 或 super-agent submit --workspace <项目目录> --message "你的工单要求"';
      ticketBox.append(h('div', { className: 'empty-card', 'data-role': 'empty-tickets' },
        h('div', { className: 'row between' }, h('div', { className: 'empty-title', text: emptyTitle }), emptyActions),
        h('div', { className: 'empty-desc', text: emptyDesc }),
        h('div', { className: 'takeover-box' }, h('code', { text: cliHint }))));
    } else if (filteredTickets.length === 0) {
      ticketBox.append(h('div', { className: 'inline-hint', text: '当前状态筛选下暂无匹配工单' }));
    } else {
      sortTicketsForDisplay(filteredTickets).forEach(function (ticket) { ticketBox.append(renderTicket(data, ticket)); });
    }

    return h('div', {
      className: 'tab-panel',
      'data-tab-panel': 'tickets',
      'data-tab-hidden': state.tab === 'tickets' ? 'false' : 'true'
    }, renderFilters(data), renderScopeBanner(data, m), attentionBox, ticketBox);
  }

  function renderOutboxTab(m, receipts, ticketTitleById) {
    const hasMore = receipts.length > DEFAULT_OUTBOX_VISIBLE;
    const toggleBtn = hasMore
      ? button(state.showAllOutbox ? ('仅看最近 ' + DEFAULT_OUTBOX_VISIBLE + ' 条') : ('展开全部 (' + receipts.length + ')'), 'toggle-all-outbox', function () {
          state.showAllOutbox = !state.showAllOutbox;
          render();
        }, { className: 'compact ghost' })
      : null;
    const receiptBox = h('section', { className: 'section', 'data-role': 'outbox' },
      h('div', { className: 'section-head' },
        h('h2', { text: 'Outbox 回投' }, h('span', { className: 'count-pill', text: String(receipts.length) })),
        toggleBtn));
    if (receipts.length === 0) {
      receiptBox.append(h('div', { className: 'inline-hint', text: '暂无回执记录' }));
    } else {
      const visible = state.showAllOutbox ? receipts.slice().reverse() : receipts.slice(-DEFAULT_OUTBOX_VISIBLE).reverse();
      visible.forEach(function (item) {
        const displayTitle = (item.ticketId && ticketTitleById && ticketTitleById[item.ticketId])
          ? ticketTitleById[item.ticketId]
          : (item.ticketId || '-');
        const tsLabel = formatShortTime(item.createdAt || item.updatedAt);
        receiptBox.append(h('div', { className: 'receipt', 'data-outbox-status': item.status },
          h('div', { className: 'receipt-head' },
            h('div', { className: 'row' },
              h('span', { className: 'badge', 'data-status': item.status, text: formatOutboxStatusLabel(item.status) }),
              h('strong', { text: displayTitle }),
              h('span', { className: 'badge', text: formatOutboxKindLabel(item.kind) })),
            tsLabel ? h('span', { className: 'time-meta', text: tsLabel }) : null),
          h('div', { className: 'receipt-body', text: stripMachinePrefix(item.text) })));
      });
    }
    return h('div', {
      className: 'tab-panel',
      'data-tab-panel': 'outbox',
      'data-tab-hidden': state.tab === 'outbox' ? 'false' : 'true'
    }, renderTopologyBar(m, receipts), receiptBox);
  }

  function render() {
    const data = state.data;
    state.lastUiKey = currentUiKey();
    domRefs = { timeEl: null, tabButtons: {}, tabPanels: {}, kpiToggleEl: null, kpiSummaryEl: null };
    root.textContent = '';
    root.append(renderHeader());
    if (state.error) root.append(h('div', { className: 'error-banner', 'data-role': 'error', text: state.error }));
    if (!data) {
      root.append(h('div', { className: 'inline-hint', text: '正在连接 Coordinator 守护进程…' }));
      return;
    }

    const tickets = data.tickets || [];
    const visibleIds = {};
    const ticketTitleById = {};
    tickets.forEach(function (ticket) {
      visibleIds[ticket.id] = true;
      if (ticket.title) ticketTitleById[ticket.id] = ticket.title;
    });
    const attentions = (data.attentions || []).filter(function (item) { return visibleIds[item.ticketId]; });
    let hasNewAttention = false;
    attentions.forEach(function (item) {
      if (!state.seenAttentionIds[item.id]) {
        state.seenAttentionIds[item.id] = true;
        hasNewAttention = true;
      }
    });
    if (hasNewAttention) state.spotlightCollapsed = false;
    const receipts = (data.outbox || []).filter(function (item) { return !item.ticketId || visibleIds[item.ticketId]; });
    const metrics = computeMetrics(data, receipts);
    const spotlight = renderApprovalSpotlight(attentions);
    if (spotlight) root.append(spotlight);

    root.append(renderTabBar({
      tickets: metrics.tickets.length,
      sessions: metrics.routers.length,
      outbox: receipts.length
    }, attentions.length, metrics.activeCount, metrics.reconcileCount + metrics.pendingDeliveryCount));

    const overviewPanel = h('div', {
      className: 'tab-panel',
      'data-tab-panel': 'overview',
      'data-tab-hidden': state.tab === 'overview' ? 'false' : 'true'
    },
    renderWatchdogDiagnosesBanner(data.recentWatchdogDiagnoses, data.watchdogTokenUsage),
    renderPolicyCard(data),
    renderKpiAccordion(data, attentions, metrics),
    renderScopeBanner(data, metrics),
    renderNeedsReconcileBanner(metrics.tickets),
    renderPendingDeliveryBanner(metrics),
    renderAttentionBanner(attentions),
    renderPools(data, metrics),
    renderTeamSection(data, metrics));

    const ticketsPanel = renderTicketsTab(data, attentions, metrics);

    const sessionsPanel = h('div', {
      className: 'tab-panel',
      'data-tab-panel': 'sessions',
      'data-tab-hidden': state.tab === 'sessions' ? 'false' : 'true'
    }, renderRouterSessions(data, metrics));

    const outboxPanel = renderOutboxTab(metrics, receipts, ticketTitleById);

    domRefs.tabPanels = {
      overview: overviewPanel,
      tickets: ticketsPanel,
      sessions: sessionsPanel,
      outbox: outboxPanel
    };

    root.append(overviewPanel, sessionsPanel, ticketsPanel, outboxPanel);
    notifySizeChanged();
  }

  render();
  request('ui/initialize', {
    protocolVersion: PROTOCOL_VERSION,
    appInfo: { name: 'super-agent-panel', version: '0.1.0' },
    appCapabilities: {}
  }).then(function (result) {
    state.hostCapabilities = (result && result.hostCapabilities) || {};
    applyHostContext(result && result.hostContext);
    notify('ui/notifications/initialized', {});
    return refresh(false, true);
  }).catch(function (error) {
    state.error = error.message;
    render();
  });
  setInterval(function () { refresh(true, false); }, 3000);
})();
`

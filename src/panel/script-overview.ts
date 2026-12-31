/** @author Pjh */
export const PANEL_SCRIPT_OVERVIEW = String.raw`
  function renderHeader() {
    let connState = 'connecting';
    let connLabel = '连接中…';
    let connTitle = '正在连接 Coordinator';
    if (state.error) {
      connState = 'error';
      connLabel = '连接异常';
      connTitle = '连接异常';
    } else if (state.data) {
      connState = 'live';
      connLabel = 'Live';
      connTitle = 'Coordinator 运行中';
    }
    const pill = h('span', { className: 'conn-pill', 'data-conn': connState, title: connTitle },
      h('span', { className: 'pulse-dot' }),
      h('span', { text: connLabel }));
    const timeEl = h('span', {
      className: 'top-time',
      'data-role': 'updated-at',
      text: state.updatedAt ? ('更新于 ' + state.updatedAt) : ''
    });
    domRefs.timeEl = timeEl;
    return h('div', { className: 'topbar', 'data-role': 'topbar' },
      h('div', { className: 'brand' }, h('h1', { text: 'Super Agent' })),
      h('div', { className: 'top-meta' },
        pill,
        timeEl,
        button('刷新', 'refresh', function () { refresh(false, true); }, { className: 'compact ghost' })));
  }

  function renderTabBar(counts, attentionCount, activeCount, reconcileCount) {
    const bar = h('nav', { className: 'tab-bar', 'data-role': 'tab-bar', role: 'tablist' });
    const defs = [
      { key: 'overview', label: '总览', count: null, alert: false, running: 0 },
      { key: 'sessions', label: 'Router', count: counts.sessions, alert: false, running: 0 },
      { key: 'tickets', label: 'Worker', count: counts.tickets, alert: attentionCount > 0 || reconcileCount > 0, running: activeCount },
      { key: 'outbox', label: '回执', count: counts.outbox, alert: false, running: 0 }
    ];
    domRefs.tabButtons = {};
    defs.forEach(function (def) {
      const active = state.tab === def.key;
      const btn = h('button', {
        type: 'button',
        role: 'tab',
        className: 'tab-btn',
        'data-tab': def.key,
        'data-active': active ? 'true' : 'false',
        'aria-selected': active ? 'true' : 'false'
      },
      h('span', { text: def.label }),
      def.count !== null ? h('span', { className: 'tab-count', text: String(def.count) }) : null,
      def.running > 0 ? h('span', { className: 'pulse-dot', 'data-tone': 'ok', 'data-pulse': 'true', title: '运行中 ' + def.running }) : null,
      def.alert ? h('span', { className: 'tab-alert-dot', title: attentionCount > 0 ? '存在待审批 Attention' : '存在待合入或需人工核对工单' }) : null);
      btn.addEventListener('click', function () { switchTab(def.key); });
      domRefs.tabButtons[def.key] = btn;
      bar.append(btn);
    });
    return bar;
  }

  function renderScopeBanner(data, m) {
    const hiddenRunning = Math.max(0, m.usedSlots - m.heldSlots);
    const filter = data && data.filter;
    const serverScoped = Boolean(filter && !filter.all && (filter.surface || filter.workspace));
    if (hiddenRunning <= 0 && !(serverScoped && !state.surface && !state.workspace && !state.all)) {
      return null;
    }
    const parts = [];
    if (hiddenRunning > 0) {
      parts.push('当前筛选范围外有 ' + hiddenRunning + ' 个运行中任务');
    }
    if (serverScoped) {
      const scopeTags = [];
      if (filter.surface) scopeTags.push(String(filter.surface));
      if (filter.workspace) scopeTags.push(formatWorkspaceLabel(filter.workspace));
      parts.push('当前视图范围：' + scopeTags.join(' · '));
    }
    const showAllBtn = button('显示全部', 'show-all-scope', function () {
      state.all = true;
      state.surface = '';
      state.workspace = '';
      state.statusFilter = 'all';
      switchTab('tickets');
      refresh(false, true);
    }, { className: 'compact primary', 'data-action': 'show-all-scope' });
    return h('section', { className: 'diag-banner', 'data-role': 'scope-banner' },
      h('div', { className: 'row between' },
        h('span', { text: parts.join('（') + (hiddenRunning > 0 && serverScoped ? '）' : '') }),
        showAllBtn));
  }

  function renderPolicyCard(data) {
    const policy = (data && data.policy) || {
      version: 1,
      defaultMode: 'passthrough',
      surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' }
    };
    const enabledSurfaces = getEnabledSurfaces(data);
    const isSingleSurface = enabledSurfaces.length === 1;
    const isDefaultAuto = policy.defaultMode === 'auto-route';
    const effAgyApp = resolveEffectiveSurfaceMode(policy, 'agy-app');
    const enabledAutoSurfaces = enabledSurfaces.filter(function (s) {
      return resolveEffectiveSurfaceMode(policy, s) === 'auto-route';
    });
    const allEnabledAuto = enabledAutoSurfaces.length === enabledSurfaces.length;
    const someEnabledAuto = enabledAutoSurfaces.length > 0;

    let toggleLabel = '自动路由: 原生直通';
    let toggleActionLabel = isSingleSurface ? '开启自动路由' : '开启默认自动路由';
    let heroTitle = isSingleSurface ? '当前默认原生直通，按需开启自动路由' : '当前默认原生直通，按需切换自动路由';
    let heroDesc = isSingleSurface
      ? '默认由 AGY App 原生直通执行；开启后新会话自动经只读 Router 拆单并独立分账核算 Token（不打断既有老会话）。'
      : '默认由宿主原生直通执行；开启后新发话自动经只读 Router 拆单并独立分账核算 Token。';
    let badgeStatus = 'paused';

    if (isSingleSurface && effAgyApp === 'auto-route') {
      toggleLabel = '自动路由: 已启用';
      toggleActionLabel = '切回原生直通';
      heroTitle = 'AGY App 自动路由已开启';
      heroDesc = '新会话发话自动经只读 Router 拆单并派发后台隔离执行；既有原生老会话自动免拦截（native-exempt）。';
      badgeStatus = 'running';
    } else if (!isSingleSurface && allEnabledAuto) {
      toggleLabel = '自动路由: 已启用';
      toggleActionLabel = '切回原生直通';
      heroTitle = '已启用入口自动路由门控已开启';
      heroDesc = '前台新发话默认进入只读 Router 执行 Eval 拆单与并发调度，不撤销既有 Mandate。';
      badgeStatus = 'running';
    } else if (!isSingleSurface && someEnabledAuto) {
      toggleLabel = '自动路由: 部分启用（' + enabledAutoSurfaces.join(' / ') + '）';
      toggleActionLabel = '开启默认自动路由';
      heroTitle = '部分入口已开启自动路由（' + enabledAutoSurfaces.join(' / ') + '）';
      heroDesc = '已启用自动路由的入口新发话经只读 Router 拆单并并发调度，其余入口保持原生直通。';
      badgeStatus = 'running';
    }

    const defaultBadge = h('span', {
      className: 'badge',
      'data-role': 'policy-default-badge',
      'data-status': badgeStatus,
      text: toggleLabel
    });
    const toggleBtn = button(toggleActionLabel, 'toggle-default-policy', function () {
      if (isSingleSurface) {
        if (effAgyApp === 'auto-route') {
          if (isDefaultAuto) mutate('sa_policy', { action: 'set', defaultMode: 'passthrough', resetSurfaces: true });
          else mutate('sa_policy', { action: 'set', surface: 'agy-app', mode: 'passthrough' });
        } else {
          mutate('sa_policy', { action: 'set', surface: 'agy-app', mode: 'auto-route' });
        }
        return;
      }
      mutate('sa_policy', {
        action: 'set',
        defaultMode: allEnabledAuto ? 'passthrough' : 'auto-route',
        resetSurfaces: true
      });
    }, { className: (isSingleSurface ? effAgyApp === 'auto-route' : allEnabledAuto) ? 'compact' : 'compact primary' });

    let footerEl = null;
    if (isSingleSurface) {
      footerEl = h('div', { className: 'policy-hints', 'data-role': 'policy-hints' },
        h('span', { className: 'hint-chip', text: '主入口: AGY App' }),
        h('span', { className: 'hint-chip', text: '/direct 单轮直通' }),
        h('span', { className: 'hint-chip', text: '/sa session off|on|inherit 单窗开关' }),
        h('span', { className: 'hint-chip muted-chip', text: 'agy-cli / codex-cli 已按路线关闭' }));
    } else {
      const surfacesBox = h('div', { className: 'policy-surfaces' });
      enabledSurfaces.forEach(function (surf) {
        const mode = (policy.surfaces && policy.surfaces[surf]) || 'inherit';
        const effLabel = isDefaultAuto ? '自动路由' : '原生直通';
        const sel = h('select', { 'data-role': 'surface-policy', 'data-surface': surf });
        sel.append(h('option', { value: 'inherit', text: surf + ': 跟随默认（' + effLabel + '）' }));
        sel.append(h('option', { value: 'auto-route', text: surf + ': 自动路由（覆盖）' }));
        sel.append(h('option', { value: 'passthrough', text: surf + ': 原生直通（覆盖）' }));
        sel.value = mode;
        sel.addEventListener('change', function () {
          mutate('sa_policy', { action: 'set', surface: surf, mode: sel.value });
        });
        surfacesBox.append(sel);
      });
      footerEl = surfacesBox;
    }

    return h('section', { className: 'policy-card', 'data-role': 'policy-bar' },
      h('div', { className: 'policy-top' },
        h('span', { className: 'eyebrow', text: 'POLICY · AUTO-ROUTE GATE' }),
        h('div', { className: 'row' }, defaultBadge, toggleBtn)),
      h('div', { className: 'policy-title', text: heroTitle }),
      h('div', { className: 'policy-desc', text: heroDesc }),
      footerEl);
  }

  function renderKpiAccordion(data, attentions, m) {
    const slotPct = m.totalSlots > 0 ? Math.min(100, Math.round((m.usedSlots / m.totalSlots) * 100)) : 0;
    const splitBase = (data.routerSelfTokenUsage || data.workerPoolTokenUsage)
      ? ('Router 协调 ' + formatCompactTokens(data.routerSelfTokenUsage) + ' + Worker 执行 ' + formatCompactTokens(data.workerPoolTokenUsage))
      : formatTokenUsageText(data.totalTokenUsage);
    const splitSub = data.watchdogTokenUsage
      ? (splitBase + ' + Watchdog ' + formatCompactTokens(data.watchdogTokenUsage))
      : splitBase;

    const collapsedStr = state.kpiCollapsed ? 'true' : 'false';
    let checkState = 'idle';
    let checkGlyph = '○';
    if (m.activeCount > 0) {
      checkState = 'active';
      checkGlyph = '●';
    } else if (m.tickets.length > 0 && m.doneCount === m.tickets.length) {
      checkState = 'ok';
      checkGlyph = '✓';
    }

    let summaryHead = '暂无活跃工单';
    if (m.tickets.length > 0) {
      if (m.activeCount > 0) summaryHead = '运行中 ' + m.activeCount + ' · 已完成 ' + m.doneCount + ' / ' + m.tickets.length + ' 工单';
      else summaryHead = m.doneCount + ' / ' + m.tickets.length + ' 工单已完成';
      if (m.pendingDeliveryCount > 0) summaryHead += ' · 待合入/核实 ' + m.pendingDeliveryCount;
    }
    const summaryMeta = '槽位 ' + m.usedSlots + '/' + m.totalSlots + ' · 总消耗 ' + formatCompactTokens(data.totalTokenUsage);

    const toggleBtn = h('button', {
      type: 'button',
      className: 'kpi-toggle',
      'data-action': 'toggle-kpi',
      'data-collapsed': collapsedStr,
      'aria-expanded': state.kpiCollapsed ? 'false' : 'true'
    },
    h('span', { className: 'kpi-toggle-left' },
      h('span', { className: 'kpi-check', 'data-state': checkState, text: checkGlyph }),
      h('span', { className: 'kpi-toggle-text', text: summaryHead }),
      h('span', { className: 'kpi-toggle-meta', text: summaryMeta })),
    h('span', { className: 'kpi-chevron', text: '▾' }));
    toggleBtn.addEventListener('click', toggleKpi);

    const archivedSuffix = Number(data.archivedCount || 0) > 0 ? (' · 已归档: ' + data.archivedCount) : '';
    const pendingSuffix = m.pendingDeliveryCount > 0 ? (' · 待合入/核实: ' + m.pendingDeliveryCount) : '';
    const kpiGrid = h('section', {
      className: 'kpi-grid',
      'data-role': 'kpi-summary',
      'data-collapsed': collapsedStr
    },
    h('div', { className: 'kpi-card' },
      h('span', { className: 'kpi-label', text: '活跃会话与工单' }),
      h('div', { className: 'kpi-value', text: m.activeCount + ' / ' + m.tickets.length }),
      h('span', { className: 'kpi-sub', text: '在用 Router: ' + m.routers.length + ' · 待审批 Attention: ' + attentions.length + pendingSuffix + archivedSuffix })),
    h('div', { className: 'kpi-card' },
      h('span', { className: 'kpi-label', text: '并发槽位' }),
      h('div', { className: 'kpi-value', text: m.usedSlots + ' / ' + m.totalSlots }),
      h('div', { className: 'bar-track' }, h('div', { className: 'bar-fill', style: 'width:' + slotPct + '%' })),
      h('span', { className: 'kpi-sub', text: '排队中: ' + m.queuedSlots + ' · ' + (m.pools.length > 1 ? '双执行池' : 'AGY CLI 执行池') })),
    h('div', { className: 'kpi-card' },
      h('span', { className: 'kpi-label', text: '全机 Token 总消耗' }),
      h('div', { className: 'kpi-value', text: formatCompactTokens(data.totalTokenUsage) }),
      h('span', { className: 'kpi-sub', text: splitSub })));

    domRefs.kpiToggleEl = toggleBtn;
    domRefs.kpiSummaryEl = kpiGrid;

    return h('div', { className: 'kpi-accordion' }, toggleBtn, kpiGrid);
  }

  function renderNeedsReconcileBanner(tickets) {
    const reconcileList = (Array.isArray(tickets) ? tickets : []).filter(function (t) {
      return t && t.status === 'needs_reconcile';
    });
    if (reconcileList.length === 0) return null;
    const list = h('div', { className: 'spotlight-list' });
    reconcileList.forEach(function (ticket) {
      const label = ticket.title || ticket.id;
      const reason = stripMachinePrefix(ticket.waitReason) || '请核对执行状态';
      const card = h('div', {
        className: 'spotlight-card',
        'data-role': 'needs-reconcile-card',
        'data-ticket-id': ticket.id
      },
      h('div', { className: 'row between' },
        h('div', { className: 'row' },
          h('strong', { text: label }),
          h('span', { className: 'badge', 'data-status': 'needs_reconcile', text: '需人工核对' }))),
      h('div', { className: 'spotlight-prompt', text: reason }),
      h('div', { className: 'row' },
        button('恢复重试', 'reconcile-resume', function () { mutate('sa_control', { id: ticket.id, action: 'resume' }); }, { className: 'compact primary' }),
        button('取消释放', 'reconcile-cancel', function () { mutate('sa_control', { id: ticket.id, action: 'cancel' }); }, { className: 'compact danger' }),
        button('前往 Worker', 'jump-reconcile-tickets', function () { switchTab('tickets'); }, { className: 'compact' })));
      list.append(card);
    });
    return h('section', { className: 'approval-spotlight', 'data-role': 'needs-reconcile-banner' },
      h('div', { className: 'spotlight-head' },
        h('div', { className: 'row' },
          h('strong', { text: '需人工核对 (' + reconcileList.length + ')' }),
          h('span', { className: 'badge', 'data-status': 'needs_reconcile', text: String(reconcileList.length) }))),
      list);
  }

  function renderPendingDeliveryBanner(m) {
    if (!m.pendingDeliveryCount) return null;
    const lead = m.pendingDeliveryTickets[0];
    const leadTitle = lead ? (lead.title || lead.id) : '';
    const leadStage = lead && lead.deliveryStage ? formatDeliveryStageLabel(lead.deliveryStage) : '';
    const summaryText = leadTitle
      ? (leadTitle + (leadStage ? '（' + leadStage + '）' : '') + (m.pendingDeliveryCount > 1 ? ' 等 ' + m.pendingDeliveryCount + ' 项' : ''))
      : ('共 ' + m.pendingDeliveryCount + ' 项待合入或待核实');
    const banner = h('button', {
      type: 'button',
      className: 'pending-banner',
      'data-role': 'pending-delivery-banner',
      'data-action': 'jump-pending-delivery'
    },
    h('span', { className: 'attention-banner-main' },
      h('span', { className: 'pulse-dot', 'data-pulse': 'false', 'data-tone': 'warn' }),
      h('strong', { text: '待合入/核实 (' + m.pendingDeliveryCount + ')' }),
      h('span', { className: 'attention-banner-prompt', text: summaryText })),
    h('span', { className: 'attention-banner-cta', text: '查看工单 ›' }));
    banner.addEventListener('click', function () {
      state.statusFilter = 'pending_delivery';
      state.tab = 'tickets';
      render();
    });
    return banner;
  }

  function renderAttentionBanner(attentions) {
    if (attentions.length === 0) return null;
    const firstPrompt = attentions[0] && attentions[0].prompt ? String(attentions[0].prompt) : '';
    const banner = h('button', {
      type: 'button',
      className: 'attention-banner',
      'data-action': 'jump-attentions'
    },
    h('span', { className: 'attention-banner-main' },
      h('span', { className: 'pulse-dot', 'data-pulse': 'true', 'data-tone': 'warn' }),
      h('strong', { text: '待审批 Attention (' + attentions.length + ')' }),
      firstPrompt ? h('span', { className: 'attention-banner-prompt', text: firstPrompt }) : null),
    h('span', { className: 'attention-banner-cta', text: '前往处理 ›' }));
    banner.addEventListener('click', function () { switchTab('tickets'); });
    return banner;
  }

  function renderPools(data, m) {
    const pools = m.pools;
    const poolHeading = pools.length > 1 ? '双执行池占用（AGY CLI / Codex CLI）' : '执行池占用（AGY CLI）';
    const poolUsageSummary = data.workerPoolTokenUsage !== undefined ? data.workerPoolTokenUsage : data.totalTokenUsage;
    const box = h('section', { className: 'section', 'data-role': 'pools' },
      h('div', { className: 'section-head' },
        h('h2', { text: poolHeading }, h('span', { className: 'count-pill', text: String(pools.length) })),
        h('span', { className: 'ticket-meta', title: formatTokenUsageText(poolUsageSummary), text: 'Worker 池汇总: ' + formatPoolCompactTokens(poolUsageSummary) })));

    if (pools.length === 0) {
      box.append(h('div', { className: 'inline-hint', text: '暂无并发池数据' }));
      return box;
    }

    const list = h('div', { className: 'pool-list' });
    pools.forEach(function (pool) {
      const active = Number(pool.activeSlots || 0);
      const maxW = Number(pool.maxWorkers || 0);
      const pct = maxW > 0 ? Math.min(100, Math.round((active / maxW) * 100)) : 0;
      let tone = 'idle';
      if (pool.rateLimited) tone = 'warn';
      else if (active > 0) tone = 'ok';
      const pulsing = active > 0 && !pool.rateLimited;
      const activatePool = function () {
        state.all = false;
        state.statusFilter = 'all';
        state.surface = (pool.poolKey === 'agy-cli' && !isSurfaceEnabled(data, 'agy-cli')) ? 'agy-app' : pool.poolKey;
        switchTab('tickets');
        refresh(false, true);
      };
      const row = h('div', {
        className: 'pool-row',
        role: 'button',
        tabindex: '0',
        'data-pool': pool.poolKey,
        'data-pool-state': tone
      },
      h('div', { className: 'pool-left' },
        h('span', { className: 'pulse-dot', 'data-tone': tone, 'data-pulse': pulsing ? 'true' : 'false' }),
        h('div', { className: 'pool-info' },
          h('span', { className: 'pool-name', text: pool.poolKey }),
          h('span', {
            className: 'pool-meta',
            title: formatTokenUsageText(pool.tokenUsage),
            text: '排队 ' + pool.queuedCount + (pool.rateLimited ? ' · 冷却中（宿主余额未知）' : '') + (pool.legacyDrainingCount > 0 ? ' · 旧App退场 ' + pool.legacyDrainingCount : '') + ' · Token: ' + formatPoolCompactTokens(pool.tokenUsage)
          }))),
      h('div', { className: 'pool-right' },
        h('div', { className: 'bar-track pool-track' },
          h('div', {
            className: 'bar-fill',
            'data-role': 'pool-bar',
            'data-warn': pool.rateLimited ? 'true' : 'false',
            'data-active': active > 0 ? 'true' : 'false',
            style: 'width:' + pct + '%'
          })),
        h('span', { className: 'pool-slots', text: '本地占用 ' + active + '/' + maxW + '（非余额）' }),
        h('span', { className: 'pool-arrow', text: '›' })));

      row.addEventListener('click', activatePool);
      row.addEventListener('keydown', function (event) {
        if (event && (event.key === 'Enter' || event.key === ' ')) activatePool();
      });
      list.append(row);
    });
    box.append(list);

    if (m.disabledPoolsWithUsage.length > 0) {
      const closedParts = m.disabledPoolsWithUsage.map(function (p) {
        return p.poolKey + ' ' + formatPoolCompactTokens(p.tokenUsage);
      });
      box.append(h('div', {
        className: 'pool-closed-note',
        'data-role': 'disabled-pools-note',
        text: '已关闭执行池历史用量：' + closedParts.join(' · ') + '（不计入当前可用槽位）'
      }));
    }
    return box;
  }

  function renderTeamSection(data, m) {
    const coordStatus = state.error ? '连接异常' : 'Coordinator 运行中';
    const coordSub = state.error
      ? '守护进程响应异常，可点击右上角刷新重试'
      : ('活跃 Worker ' + m.usedSlots + ' · 在用 Router ' + m.routers.length + ' · 本机账本常驻在线');

    const coordCard = h('div', { className: 'team-card', 'data-role': 'coordinator-card' },
      h('div', { className: 'pixel-frame' },
        h('div', { className: 'pixel-sprite' }, h('div', { className: 'pixel-art pixel-coordinator' }))),
      h('div', { className: 'team-card-body' },
        h('div', { className: 'team-title-row' },
          h('span', { className: 'team-name', text: 'Coordinator' }),
          h('span', { className: 'badge', 'data-status': state.error ? 'failed' : 'running', text: coordStatus })),
        h('span', { className: 'team-sub', text: coordSub })));

    const hasActiveRouter = m.activeRouters.length > 0;
    const leadRouter = hasActiveRouter ? m.activeRouters[0] : null;
    const routerBadgeText = hasActiveRouter
      ? (m.turningRouters.length > 0 ? ('路由中 (' + m.routers.length + ')') : ('使用中 (' + m.routers.length + ')'))
      : '待命';
    const routerSub = leadRouter
      ? (leadRouter.surface + ' · ' + formatWorkspaceLabel(leadRouter.workspace) + ' · ' + (leadRouter.title || '只读 Router 主会话'))
      : ('轻量常驻只读协调器 · 协调开销 ' + formatPoolCompactTokens(data.routerSelfTokenUsage));
    const routerCard = h('button', {
      type: 'button',
      className: 'team-card interactive',
      'data-role': 'router-role-card',
      'data-action': 'jump-sessions'
    },
    h('div', { className: 'row' },
      h('div', { className: 'pixel-frame sm' },
        h('div', { className: 'pixel-sprite sm' }, h('div', { className: 'pixel-art pixel-router' }))),
      h('div', { className: 'team-card-body' },
        h('div', { className: 'team-title-row' },
          h('span', { className: 'pulse-dot', 'data-tone': hasActiveRouter ? 'ok' : 'idle', 'data-pulse': hasActiveRouter ? 'true' : 'false' }),
          h('span', { className: 'team-name', text: 'Router' }),
          h('span', { className: 'badge', 'data-status': hasActiveRouter ? 'running' : 'idle', text: routerBadgeText })),
        h('span', { className: 'team-sub', text: routerSub }))),
    h('span', { className: 'pool-arrow', text: '›' }));
    routerCard.addEventListener('click', function () { switchTab('sessions'); });

    const features = data && data.features;
    const wdBadge = features && features.watchdogSemantic ? '语义增强' : '确定性巡检';
    const wdSub = features && features.watchdogAutoStop
      ? '静默探测、重启对账与异常自动暂停在线'
      : '静默探测与重启对账在线（异常自动暂停已按路线关闭）';
    const watchdogCard = h('div', { className: 'team-card', 'data-role': 'watchdog-role-card' },
      h('div', { className: 'pixel-frame sm' },
        h('div', { className: 'pixel-sprite sm' }, h('div', { className: 'pixel-art pixel-watchdog' }))),
      h('div', { className: 'team-card-body' },
        h('div', { className: 'team-title-row' },
          h('span', { className: 'team-name', text: 'Watchdog' }),
          h('span', { className: 'badge', 'data-status': state.error ? 'failed' : 'running', text: wdBadge })),
        h('span', { className: 'team-sub', text: wdSub })));

    return h('section', { className: 'section', 'data-role': 'team-section' },
      h('div', { className: 'section-head' }, h('h2', { text: '协作角色' })),
      h('div', { className: 'team-stack' }, coordCard, routerCard, watchdogCard));
  }
`

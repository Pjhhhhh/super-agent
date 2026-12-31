/** @author Pjh */
import { APPROVAL_CLASSIFIER_INLINE_JS } from '../workspace-guard.ts'

export const PANEL_SCRIPT_ATTENTION = String.raw`
  function renderFilters(data) {
    const surfaceSelect = h('select', { 'data-role': 'surface-filter' });
    const enabled = getEnabledSurfaces(data);
    const seenSurfaces = {};
    enabled.forEach(function (s) { seenSurfaces[s] = true; });
    const ticketSurfaces = {};
    ((data && data.tickets) || []).forEach(function (t) {
      if (t && t.surface) ticketSurfaces[t.surface] = true;
    });
    const surfaceOpts = [['', '全部接入端']];
    ['agy-app', 'agy-cli', 'codex-cli'].forEach(function (s) {
      if (seenSurfaces[s]) surfaceOpts.push([s, s]);
      else if (ticketSurfaces[s] || state.surface === s) surfaceOpts.push([s, s + '（历史）']);
    });
    surfaceOpts.forEach(function (pair) {
      surfaceSelect.append(h('option', { value: pair[0], text: pair[1] }));
    });
    surfaceSelect.value = state.surface;
    surfaceSelect.disabled = state.all;
    surfaceSelect.addEventListener('change', function () { state.surface = surfaceSelect.value; refresh(false, false); });

    const workspaceSelect = h('select', { 'data-role': 'workspace-filter' });
    workspaceSelect.append(h('option', { value: '', text: '全部工作目录' }));
    const workspaces = (data && data.workspaces) || [];
    const hasNoWorkspace = workspaces.indexOf(NO_WORKSPACE) !== -1;
    const noWorkspaceViable = state.surface === '' || state.surface === 'agy-app' || state.surface === 'agy-cli';
    if (hasNoWorkspace || noWorkspaceViable) {
      workspaceSelect.append(h('option', { value: NO_WORKSPACE, text: NO_WORKSPACE_LABEL }));
    }
    workspaces.filter(function (ws) { return ws !== NO_WORKSPACE; }).forEach(function (ws) {
      workspaceSelect.append(h('option', { value: ws, text: ws }));
    });
    workspaceSelect.value = state.workspace;
    workspaceSelect.disabled = state.all;
    workspaceSelect.addEventListener('change', function () { state.workspace = workspaceSelect.value; refresh(false, false); });

    const allBox = h('input', { type: 'checkbox', 'data-role': 'all-toggle' });
    allBox.checked = state.all;
    allBox.addEventListener('change', function () { state.all = allBox.checked; refresh(false, false); });

    const archivedCount = Number((data && data.archivedCount) || 0);
    let archivedChip = null;
    if (archivedCount > 0 || state.includeArchived) {
      const archivedBox = h('input', { type: 'checkbox', 'data-role': 'archived-toggle' });
      archivedBox.checked = state.includeArchived;
      archivedBox.addEventListener('change', function () { state.includeArchived = archivedBox.checked; refresh(false, true); });
      const archivedLabel = archivedCount > 0 ? (' 含已归档 (' + archivedCount + ')') : ' 含已归档';
      archivedChip = h('label', { className: 'toggle-chip' }, archivedBox, h('span', { text: archivedLabel }));
    }

    const hasActiveFilter = Boolean(state.surface || state.workspace || state.all || state.includeArchived || state.statusFilter !== 'all');
    const resetBtn = hasActiveFilter
      ? button('重置', 'reset-filters', function () {
          state.surface = '';
          state.workspace = '';
          state.all = false;
          state.includeArchived = false;
          state.statusFilter = 'all';
          refresh(false, true);
        }, { className: 'compact ghost', 'data-action': 'reset-filters' })
      : null;

    return h('header', { className: 'toolbar', 'data-role': 'filters' },
      surfaceSelect,
      workspaceSelect,
      h('label', { className: 'toggle-chip' }, allBox, h('span', { text: ' 全部范围 (--all)' })),
      archivedChip,
      resetBtn);
  }

  function renderStatusFilterBar(m) {
    if (m.tickets.length === 0) return null;
    const defs = [
      { key: 'all', label: '全部', count: m.tickets.length, tone: '' },
      { key: 'active', label: '进行中', count: m.activeCount, tone: '' },
      { key: 'pending_delivery', label: '待合入/核实', count: m.pendingDeliveryCount, tone: m.pendingDeliveryCount > 0 ? 'warn' : '' },
      { key: 'done', label: '已完成', count: m.doneCount, tone: '' },
      { key: 'failed', label: '失败/取消', count: m.failedOrCancelledCount, tone: '' }
    ];
    const bar = h('div', { className: 'filter-pills', 'data-role': 'status-filter-bar' });
    defs.forEach(function (def) {
      if (def.key !== 'all' && def.count === 0 && state.statusFilter !== def.key) return;
      const active = state.statusFilter === def.key;
      const pill = h('button', {
        type: 'button',
        className: 'filter-pill',
        'data-status-filter': def.key,
        'data-active': active ? 'true' : 'false',
        'data-tone': def.tone,
        text: def.label + ' ' + def.count
      });
      pill.addEventListener('click', function () {
        state.statusFilter = def.key;
        render();
      });
      bar.append(pill);
    });
    return bar;
  }

  function filterTicketsByStatus(tickets) {
    if (state.statusFilter === 'active') {
      return tickets.filter(function (t) { return !INACTIVE[t.status]; });
    }
    if (state.statusFilter === 'pending_delivery') {
      return tickets.filter(isPendingDeliveryTicket);
    }
    if (state.statusFilter === 'done') {
      return tickets.filter(function (t) { return t.status === 'completed' && !isPendingDeliveryTicket(t); });
    }
    if (state.statusFilter === 'failed') {
      return tickets.filter(function (t) { return t.status === 'failed' || t.status === 'cancelled'; });
    }
    return tickets;
  }

  function attentionKindLabel(item, isAmbiguous) {
    if (isAmbiguous) return '多义路由';
    if (item.kind === 'approval') return '待审批';
    if (item.kind === 'question') return '待答复';
    return String(item.kind || '待确认');
  }

  ${APPROVAL_CLASSIFIER_INLINE_JS}

  function buildAttentionActions(item, isAmbiguous, busy) {
    const draft = state.attentionDrafts[item.id] || '';
    const savedHint = state.attentionHints[item.id] || '';
    const reply = h('input', { type: 'text', placeholder: '输入补充答复或审批备注…', 'data-role': 'attention-reply', value: draft, disabled: busy });
    reply.addEventListener('input', function () {
      state.attentionDrafts[item.id] = reply.value;
    });
    if (isAmbiguous) {
      const candidates = Array.isArray(item.ambiguousCandidates) && item.ambiguousCandidates.length > 0
        ? item.ambiguousCandidates
        : [{ ticketId: item.ticketId, title: '', surface: item.surface, clientSessionId: item.clientSessionId }];
      const leadCand = candidates[0] || {};
      const row = h('div', { className: 'row', 'data-role': 'ambiguous-actions' });
      candidates.forEach(function (cand) {
        const label = '转入 ' + cand.ticketId + (cand.title ? ' · ' + cand.title : '');
        const ownerPayload = {};
        if (cand.surface) ownerPayload.surface = cand.surface;
        if (cand.clientSessionId) ownerPayload.clientSessionId = cand.clientSessionId;
        row.append(button(label, 'route-candidate', function () {
          mutate('sa_resolve_attention', Object.assign({ attentionId: item.id, allow: true, targetTicketId: cand.ticketId }, ownerPayload));
        }, { className: 'compact primary', 'data-target-ticket': cand.ticketId, disabled: busy }));
      });
      const fallbackOwner = {};
      if (leadCand.surface) fallbackOwner.surface = leadCand.surface;
      if (leadCand.clientSessionId) fallbackOwner.clientSessionId = leadCand.clientSessionId;
      row.append(
        button('暂不处理', 'defer', function () {
          mutate('sa_resolve_attention', Object.assign({ attentionId: item.id, defer: true }, fallbackOwner));
        }, { className: 'compact', disabled: busy }),
        button('忽略事件', 'dismiss', function () {
          mutate('sa_resolve_attention', Object.assign({ attentionId: item.id, allow: false }, fallbackOwner));
        }, { className: 'compact danger', disabled: busy })
      );
      return row;
    }
    const wrap = h('div', { className: 'section' });
    const unknownHint = h('div', { className: 'inline-hint', 'data-role': 'approval-option-hint', hidden: !savedHint, text: savedHint });
    const isApproval = item.kind === 'approval';
    if (Array.isArray(item.options) && item.options.length > 0) {
      const pills = h('div', { className: 'option-pills', 'data-role': 'attention-options' });
      item.options.forEach(function (opt) {
        const optText = String(opt);
        if (isApproval) {
          const intent = classifyApprovalOption(optText);
          const btnClass = intent === 'allow' ? 'compact primary' : intent === 'deny' ? 'compact danger' : 'compact';
          pills.append(button(formatApprovalOptionLabel(optText), 'option', function () {
            if (intent === 'allow') {
              mutate('sa_resolve_attention', { attentionId: item.id, allow: true, reply: optText });
              return;
            }
            if (intent === 'deny') {
              mutate('sa_resolve_attention', { attentionId: item.id, allow: false, reply: optText });
              return;
            }
            reply.value = optText;
            const hintMsg = '选项「' + optText + '」含义未明确，请点击「允许」或「拒绝」确认';
            state.attentionDrafts[item.id] = optText;
            state.attentionHints[item.id] = hintMsg;
            unknownHint.hidden = false;
            unknownHint.textContent = hintMsg;
          }, {
            className: btnClass,
            'data-role': 'attention-option',
            'data-option-value': optText,
            'data-option-intent': intent,
            disabled: busy
          }));
        } else {
          pills.append(button(optText, 'option', function () {
            mutate('sa_resolve_attention', { attentionId: item.id, reply: optText });
          }, {
            className: 'compact',
            'data-role': 'attention-option',
            'data-option-value': optText,
            'data-option-intent': 'reply',
            disabled: busy
          }));
        }
      });
      wrap.append(pills);
    }
    wrap.append(unknownHint);
    wrap.append(h('div', { className: 'row' },
      button(busy ? '提交中…' : '允许', 'allow', function () {
        const note = reply.value.trim();
        mutate('sa_resolve_attention', note ? { attentionId: item.id, allow: true, reply: note } : { attentionId: item.id, allow: true });
      }, { className: 'compact primary', disabled: busy }),
      button('拒绝', 'deny', function () {
        const note = reply.value.trim();
        mutate('sa_resolve_attention', note ? { attentionId: item.id, allow: false, reply: note } : { attentionId: item.id, allow: false });
      }, { className: 'compact danger', disabled: busy }),
      reply,
      button('回复', 'reply', function () {
        const text = reply.value.trim();
        if (!text) return;
        if (isApproval) {
          const intent = classifyApprovalOption(text);
          if (intent === 'allow') {
            mutate('sa_resolve_attention', { attentionId: item.id, allow: true, reply: text });
            return;
          }
          if (intent === 'deny') {
            mutate('sa_resolve_attention', { attentionId: item.id, allow: false, reply: text });
            return;
          }
          const hintMsg = '输入「' + text + '」含义未明确，请点击「允许」或「拒绝」确认';
          state.attentionHints[item.id] = hintMsg;
          unknownHint.hidden = false;
          unknownHint.textContent = hintMsg;
          return;
        }
        mutate('sa_resolve_attention', { attentionId: item.id, reply: text });
      }, { className: 'compact', disabled: busy })));
    return wrap;
  }

  function renderAttention(item) {
    const isAmbiguous = Boolean(
      item.ambiguous
      || (typeof item.assignmentId === 'string' && item.assignmentId.indexOf('ambiguous-event:') === 0)
    );
    const busy = Boolean(state.resolvingIds[item.id]);
    const attentionTicket = (state.data.tickets || []).find(function (t) { return t.id === item.ticketId; });
    const attentionTitle = item.ticketTitle || (attentionTicket && attentionTicket.title) || '';
    const box = h('div', { className: 'attention', 'data-attention-id': item.id },
      h('div', { className: 'row' },
        h('strong', { text: attentionTitle || item.ticketId }),
        h('span', { className: 'badge', 'data-status': 'waiting', text: attentionKindLabel(item, isAmbiguous) })),
      h('div', { className: 'spotlight-prompt', text: stripMachinePrefix(item.prompt) }));
    box.append(buildAttentionActions(item, isAmbiguous, busy));
    return box;
  }

  function renderApprovalSpotlight(attentions) {
    if (!attentions || attentions.length === 0) return null;
    const toggleLabel = state.spotlightCollapsed ? ('展开审批 (' + attentions.length + ')') : '收起';
    const box = h('section', { className: 'approval-spotlight', 'data-role': 'approval-spotlight' },
      h('div', { className: 'spotlight-head' },
        h('div', { className: 'row' },
          h('strong', { text: '应用内待审批与提问' }),
          h('span', { className: 'badge', 'data-status': 'waiting', text: String(attentions.length) })),
        button(toggleLabel, 'spotlight-toggle', function () {
          state.spotlightCollapsed = !state.spotlightCollapsed;
          render();
        }, { className: 'compact ghost', 'data-role': 'spotlight-toggle' })));
    if (!state.spotlightCollapsed) {
      const list = h('div', { className: 'spotlight-list' });
      attentions.forEach(function (item) {
        const isAmbiguous = Boolean(
          item.ambiguous
          || (typeof item.assignmentId === 'string' && item.assignmentId.indexOf('ambiguous-event:') === 0)
        );
        const busy = Boolean(state.resolvingIds[item.id]);
        const attentionTicket = (state.data.tickets || []).find(function (t) { return t.id === item.ticketId; });
        const attentionTitle = item.ticketTitle || (attentionTicket && attentionTicket.title) || '';
        const focused = state.focusAttentionId === item.id ? 'true' : 'false';
        const card = h('div', {
          className: 'spotlight-card',
          'data-role': 'spotlight-card',
          'data-attention-id': item.id,
          'data-focused': focused
        },
        h('div', { className: 'row between' },
          h('div', { className: 'row' },
            h('strong', { text: attentionTitle || item.ticketId }),
            h('span', { className: 'badge', 'data-status': 'waiting', text: attentionKindLabel(item, isAmbiguous) }))),
        h('div', { className: 'spotlight-prompt', text: stripMachinePrefix(item.prompt) }),
        buildAttentionActions(item, isAmbiguous, busy));
        list.append(card);
      });
      box.append(list);
    }
    return box;
  }

  function renderWatchdogDiagnosesBanner(diagnoses, watchdogTokenUsage) {
    const allTickets = (state.data && Array.isArray(state.data.tickets)) ? state.data.tickets : [];
    const ticketById = {};
    allTickets.forEach(function (t) { if (t && t.id) ticketById[t.id] = t; });
    const seenTicket = {};
    const advisories = (Array.isArray(diagnoses) ? diagnoses : []).filter(function (d) {
      if (!d || d.advisorySent !== true) return false;
      const ticket = ticketById[d.ticketId];
      if (ticket && isTicketTerminal(ticket.status)) return false;
      if (ticket && typeof ticket.generation === 'number' && typeof d.generation === 'number' && d.generation < ticket.generation) return false;
      if (d.ticketId && seenTicket[d.ticketId]) return false;
      if (d.ticketId) seenTicket[d.ticketId] = true;
      return true;
    });
    if (advisories.length === 0) return null;
    const titleText = watchdogTokenUsage
      ? ('Watchdog 偏离提醒（只读建议 · 累计用量 ' + formatCompactTokens(watchdogTokenUsage) + '）')
      : 'Watchdog 偏离提醒（只读建议，未自动停止或改代码）';
    const box = h('section', { className: 'diag-banner', 'data-role': 'watchdog-advisories' },
      h('strong', { text: titleText }));
    advisories.slice(0, 3).forEach(function (item) {
      const label = item.verdict === 'looping' ? '疑似打转' : item.verdict === 'drifting' ? '疑似偏离目标' : '疑似停滞';
      const matched = ticketById[item.ticketId];
      const itemTitle = (matched && matched.title) ? matched.title : item.ticketId;
      box.append(h('div', { text: itemTitle + ' · ' + label + '：' + item.userMessage }));
    });
    return box;
  }
`

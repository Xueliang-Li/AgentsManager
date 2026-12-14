'use strict';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toAsciiDigits(str) {
  return String(str || '')
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[：．。]/g, (ch) => (ch === '：' ? ':' : '.'));
}

function normalizeTimeText(raw) {
  const cleaned = toAsciiDigits(raw).trim();
  if (!cleaned) return '';
  let hours;
  let minutes;

  if (/^\d{1,2}[:.]\d{1,2}(?::\d{1,2})?$/.test(cleaned)) {
    const parts = cleaned.split(/[:.]/);
    hours = Number(parts[0]);
    minutes = Number(parts[1]);
  } else if (/^\d{1,2}$/.test(cleaned)) {
    hours = Number(cleaned);
    minutes = 0;
  } else if (/^\d{3,4}$/.test(cleaned)) {
    const padded = cleaned.length === 3 ? `0${cleaned}` : cleaned;
    hours = Number(padded.slice(0, 2));
    minutes = Number(padded.slice(2, 4));
  } else {
    return null;
  }

  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

function toDatetimeLocalValue(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function splitDatetimeLocalValue(localStr) {
  const raw = String(localStr || '').trim();
  if (!raw) return { date: '', time: '' };
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (!match) return { date: '', time: '' };
  return { date: match[1], time: match[2] };
}

function isValidLocalDateString(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const probe = new Date(y, mo - 1, d);
  return probe.getFullYear() === y && probe.getMonth() === mo - 1 && probe.getDate() === d;
}

function combineDateAndTimeValue(dateRaw, timeRaw, { now = new Date() } = {}) {
  const timeNorm = normalizeTimeText(timeRaw);
  if (timeNorm === null) {
    return { date: '', time: '', value: '', error: `时间格式无效（${timeRaw}），请输入 24 小时制如 18:30 或 930` };
  }
  const dateTrim = String(dateRaw || '').trim();
  if (!dateTrim && !timeNorm) {
    return { date: '', time: '', value: '', error: null };
  }
  const resolvedDate = dateTrim || `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  if (!isValidLocalDateString(resolvedDate)) {
    return { date: '', time: '', value: '', error: `日期无效（${resolvedDate}）` };
  }
  const resolvedTime = timeNorm || '00:00';
  return {
    date: resolvedDate,
    time: resolvedTime,
    value: `${resolvedDate}T${resolvedTime}`,
    error: null,
  };
}

function fromDatetimeLocalValue(raw) {
  if (!raw || !String(raw).trim()) return null;
  const match = String(raw).trim().match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (match) {
    const d = new Date(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6] || 0),
      0
    );
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    normalizeTimeText,
    splitDatetimeLocalValue,
    combineDateAndTimeValue,
    fromDatetimeLocalValue,
    toDatetimeLocalValue,
  };
}

(function () {
  if (typeof window === 'undefined') return;
  const ui = window.AgentsManagerUI;
  if (!ui) return;

  const {
    state,
    $,
    el,
    api,
    showToast,
    formatTime,
    formatDateTime,
    projectDisplayName,
    createAgentAvatarSvg,
    renderMarkdownDom,
    renderChatWorkspace,
    updateTopbarBreadcrumb,
    closeAllPopovers,
    loadQuota,
    loadRuns,
    AGENT_LABELS,
    MODE_LABELS,
    REASONING_LABELS,
  } = ui;

  const PLAN_STATUS_LABELS = {
    draft: '草稿',
    running: '执行中',
    paused: '已暂停',
    completed: '已完成',
    failed: '有步骤失败',
    cancelled: '已取消',
  };

  const TASK_STATUS_LABELS = {
    pending: '待启动',
    waiting_deps: '等待前置',
    scheduled: '已定时',
    waiting_quota: '等额度恢复',
    awaiting_confirm: '待确认',
    running: '运行中',
    succeeded: '已完成',
    failed: '已失败',
    skipped: '已跳过',
    cancelled: '已取消',
  };

  const TRIGGER_LABELS = {
    immediate: '前置完成后立即执行',
    at_time: '定时发送',
    quota_ready: '等额度恢复',
    time_and_quota: '定时 + 额度恢复',
  };

  const POLICY_LABELS = {
    wait_quota: '缺额度等待恢复',
    auto_fallback: '缺额度自动切备用',
    pause_confirm: '缺额度暂停确认',
  };

  const STEP_ICONS = {
    succeeded: '✓',
    running: '●',
    scheduled: '🕒',
    waiting_quota: '🕒',
    awaiting_confirm: '⚠',
    failed: '✕',
    skipped: '↷',
    cancelled: '⊘',
    pending: '○',
    waiting_deps: '○',
  };

  const plannerState = {
    schedules: [],
    plans: [],
    selectedPlanId: null,
    planDetail: null,
    focusedTaskId: null,
    editingPlanId: null,
    editorRows: [],
    sessionCache: new Map(),
  };

  function setDispatchRunAtFields(localStr) {
    const parts = splitDatetimeLocalValue(localStr);
    if ($('dispatchRunAtDate')) $('dispatchRunAtDate').value = parts.date;
    if ($('dispatchRunAtTime')) $('dispatchRunAtTime').value = parts.time;
    if ($('dispatchRunAtInput')) $('dispatchRunAtInput').value = parts.date && parts.time ? `${parts.date}T${parts.time}` : '';
  }

  function readDispatchRunAtIso() {
    const combined = combineDateAndTimeValue(
      $('dispatchRunAtDate')?.value || '',
      $('dispatchRunAtTime')?.value || ''
    );
    if (combined.error) throw new Error(combined.error);
    if ($('dispatchRunAtInput')) $('dispatchRunAtInput').value = combined.value;
    if (combined.date && $('dispatchRunAtDate') && !$('dispatchRunAtDate').value) {
      $('dispatchRunAtDate').value = combined.date;
    }
    if (combined.time && $('dispatchRunAtTime')) {
      $('dispatchRunAtTime').value = combined.time;
    }
    return combined.value ? fromDatetimeLocalValue(combined.value) : null;
  }

  function getAgentResetAt(agent) {
    const snap = state.quota?.[agent];
    const resetIso = snap?.fiveHour?.resetAt || null;
    if (!resetIso) return null;
    const ms = Date.parse(resetIso);
    if (Number.isNaN(ms) || ms <= Date.now()) return null;
    return new Date(ms + 60_000).toISOString();
  }

  function fillModelOptions(selectEl, agent, currentValue = '') {
    if (!selectEl) return;
    const info = state.modelsByAgent[agent] || { defaultModel: null, models: [] };
    const nodes = [
      el('option', {
        value: '',
        textContent: info.defaultModel ? `跟随默认 (${info.defaultModel})` : '跟随默认模型',
      }),
    ];
    for (const m of info.models || []) {
      nodes.push(el('option', { value: m.id, textContent: m.label || m.id }));
    }
    selectEl.replaceChildren(...nodes);
    if (currentValue) {
      if (!Array.from(selectEl.options).some((o) => o.value === currentValue)) {
        selectEl.appendChild(el('option', { value: currentValue, textContent: currentValue }));
      }
      selectEl.value = currentValue;
    }
  }

  function fillProjectOptions(selectEl, agent, currentValue = '', { includeInherit = false } = {}) {
    if (!selectEl) return;
    const list =
      (agent && state.projectsByAgent[agent]?.length ? state.projectsByAgent[agent] : state.projects) || [];
    const nodes = [
      el('option', { value: '', textContent: includeInherit ? '继承计划默认项目' : '不限 / 全局' }),
    ];
    for (const p of list) {
      nodes.push(el('option', { value: p.path, textContent: `${p.name} (${p.path})` }));
    }
    selectEl.replaceChildren(...nodes);
    if (currentValue) {
      if (!Array.from(selectEl.options).some((o) => o.value === currentValue)) {
        selectEl.appendChild(el('option', { value: currentValue, textContent: currentValue }));
      }
      selectEl.value = currentValue;
    }
  }

  async function fetchAgentSessions(agent, projectPath) {
    const key = `${agent}::${projectPath || ''}`;
    const cached = plannerState.sessionCache.get(key);
    if (cached && Date.now() - cached.at < 10_000) return cached.sessions;
    const qs = new URLSearchParams({ agent, limit: '40' });
    if (projectPath) qs.set('projectPath', projectPath);
    try {
      const data = await api(`/api/sessions?${qs.toString()}`);
      const sessions = data.sessions || [];
      plannerState.sessionCache.set(key, { at: Date.now(), sessions });
      return sessions;
    } catch {
      return [];
    }
  }

  // ---------- 1. Composer 定时 / 等额度浮层 ----------

  function syncDispatchScheduleUI() {
    const mode = $('dispatchScheduleMode')?.value || 'immediate';
    const isScheduled = mode !== 'immediate';
    const needsTime = mode === 'at_time' || mode === 'time_and_quota';

    $('dispatchScheduleOptions')?.classList.toggle('hidden', !isScheduled);
    $('dispatchRunAtWrap')?.classList.toggle('hidden', !needsTime);

    const toggleBtn = $('toggleSchedulePopoverBtn');
    const banner = $('scheduleActiveBanner');
    const bannerText = $('scheduleActiveText');
    const sendBtn = $('sendDispatchBtn');

    if (toggleBtn) toggleBtn.classList.toggle('active', isScheduled);
    if (banner) banner.classList.toggle('hidden', !isScheduled);

    if (isScheduled && bannerText) {
      const parts = [TRIGGER_LABELS[mode] || mode];
      const combined = combineDateAndTimeValue(
        $('dispatchRunAtDate')?.value || '',
        $('dispatchRunAtTime')?.value || ''
      );
      if (needsTime && combined.value) parts.push(combined.value.replace('T', ' '));
      const policy = $('dispatchShortagePolicy')?.value || 'wait_quota';
      parts.push(POLICY_LABELS[policy] || policy);
      const fbAgent = $('dispatchFallbackAgent')?.value;
      const fbModel = $('dispatchFallbackModel')?.value;
      if (fbAgent) parts.push(`备用：${AGENT_LABELS[fbAgent] || fbAgent}${fbModel ? `/${fbModel}` : ''}`);
      bannerText.textContent = `🕒 ${parts.join(' · ')}`;
    }
    if (sendBtn) {
      sendBtn.textContent = isScheduled ? '加入定时 🕒' : '发送 ↑';
    }
  }

  function syncDispatchFallbackModels() {
    const fbAgent = $('dispatchFallbackAgent')?.value || '';
    const fbModelSelect = $('dispatchFallbackModel');
    if (!fbModelSelect) return;
    if (!fbAgent) {
      fbModelSelect.replaceChildren(el('option', { value: '', textContent: '跟随备用默认模型' }));
      return;
    }
    fillModelOptions(fbModelSelect, fbAgent, fbModelSelect.value);
  }

  function resetScheduleMode() {
    if ($('dispatchScheduleMode')) $('dispatchScheduleMode').value = 'immediate';
    if ($('dispatchScheduleLabel')) $('dispatchScheduleLabel').value = '';
    syncDispatchScheduleUI();
  }

  async function submitScheduledDispatch(basePayload, scheduleMode) {
    const needsTime = scheduleMode === 'at_time' || scheduleMode === 'time_and_quota';
    const runAt = needsTime ? readDispatchRunAtIso() : null;
    if (needsTime && !runAt) {
      throw new Error('请先在「🕒 定时 / 等额度」浮层里填写触发时间');
    }
    const minPctRaw = $('dispatchMinPctInput')?.value.trim() || '';
    const minRemainingPct = minPctRaw !== '' ? Number(minPctRaw) : null;
    const onQuotaShortage = $('dispatchShortagePolicy')?.value || 'wait_quota';
    const fbAgent = $('dispatchFallbackAgent')?.value || '';
    const fbModel = $('dispatchFallbackModel')?.value || '';
    const fallback = fbAgent || fbModel ? { agent: fbAgent || basePayload.agent, ...(fbModel ? { model: fbModel } : {}) } : null;
    const label =
      $('dispatchScheduleLabel')?.value.trim() ||
      `${AGENT_LABELS[basePayload.agent] || basePayload.agent} 定时发送`;

    const res = await api('/api/schedules', {
      method: 'POST',
      body: {
        ...basePayload,
        label,
        triggerType: scheduleMode,
        runAt,
        minRemainingPct,
        onQuotaShortage,
        fallback,
      },
    });
    showToast(`已加入定时队列：${res.job.waitReason || '等待条件触发'}`);
    resetScheduleMode();
    await loadSchedules();
  }

  // ---------- 2. 定时队列抽屉 ----------

  function renderSchedulesList() {
    const list = $('scheduledJobsList');
    const countBadge = $('schedulesCountBadge');
    const pendingCount = plannerState.schedules.filter((j) =>
      ['scheduled', 'waiting_quota', 'awaiting_confirm', 'running'].includes(j.status)
    ).length;
    if (countBadge) countBadge.textContent = String(pendingCount);
    if (!list) return;

    if (plannerState.schedules.length === 0) {
      list.replaceChildren(el('div', { className: 'empty-state', textContent: '暂无定时或等额度待发任务。' }));
      return;
    }

    const items = plannerState.schedules.map((job) => {
      const meta = [
        projectDisplayName(job.projectPath),
        TRIGGER_LABELS[job.triggerType] || job.triggerType,
        POLICY_LABELS[job.onQuotaShortage] || job.onQuotaShortage,
      ];
      if (job.fallback) {
        meta.push(`备用：${AGENT_LABELS[job.fallback.agent] || job.fallback.agent}${job.fallback.model ? `/${job.fallback.model}` : ''}`);
      }
      if (job.nextCheckAt && ['scheduled', 'waiting_quota'].includes(job.status)) {
        meta.push(`预计触发：${formatDateTime(job.nextCheckAt)}`);
      }

      const actions = [];
      if (['scheduled', 'waiting_quota', 'failed'].includes(job.status)) {
        actions.push(
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-xs',
            textContent: job.status === 'failed' ? '重试立即发送' : '立即发送',
            onClick: async () => {
              await api(`/api/schedules/${encodeURIComponent(job.id)}/run-now`, { method: 'POST', body: {} });
              await Promise.allSettled([loadSchedules(), loadRuns(), loadQuota()]);
              showToast('定时任务已立即触发');
            },
          })
        );
      }
      if (job.status === 'awaiting_confirm') {
        if (job.fallback) {
          actions.push(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-xs',
              textContent: '切备用发送',
              onClick: async () => {
                await api(`/api/schedules/${encodeURIComponent(job.id)}/confirm`, {
                  method: 'POST',
                  body: { action: 'use_fallback' },
                });
                await Promise.allSettled([loadSchedules(), loadRuns(), loadQuota()]);
                showToast('已切换备用发送');
              },
            })
          );
        }
        actions.push(
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            textContent: '改等额度恢复',
            onClick: async () => {
              await api(`/api/schedules/${encodeURIComponent(job.id)}/confirm`, {
                method: 'POST',
                body: { action: 'wait_quota' },
              });
              await loadSchedules();
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            textContent: '强制主模型',
            onClick: async () => {
              await api(`/api/schedules/${encodeURIComponent(job.id)}/confirm`, {
                method: 'POST',
                body: { action: 'force_primary' },
              });
              await Promise.allSettled([loadSchedules(), loadRuns(), loadQuota()]);
            },
          })
        );
      }
      if (['scheduled', 'waiting_quota', 'awaiting_confirm'].includes(job.status)) {
        actions.push(
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-xs',
            textContent: '取消',
            onClick: async () => {
              await api(`/api/schedules/${encodeURIComponent(job.id)}/cancel`, { method: 'POST', body: {} });
              await loadSchedules();
              showToast('定时任务已取消');
            },
          })
        );
      }

      return el('div', { className: 'list-item' }, [
        el('div', { className: 'list-item-head' }, [
          el('span', { className: 'inline-row' }, [
            createAgentAvatarSvg(job.agent, 18),
            el('span', { className: 'list-item-title', textContent: `${AGENT_LABELS[job.agent] || job.agent}${job.model ? ` · ${job.model}` : ''} · ${job.label || job.id}` }),
          ]),
          el('span', { className: `status-badge status-${job.status}`, textContent: TASK_STATUS_LABELS[job.status] || job.status }),
        ]),
        el('div', { className: 'list-item-meta', textContent: meta.join(' · ') }),
        job.waitReason ? el('div', { className: 'list-item-meta', textContent: job.waitReason }) : null,
        el('div', { className: 'list-item-meta', textContent: (job.prompt || '').slice(0, 110) }),
        actions.length ? el('div', { className: 'form-actions', style: 'margin-top:4px;' }, actions) : null,
      ]);
    });

    list.replaceChildren(...items);
  }

  async function loadSchedules() {
    const data = await api('/api/schedules?limit=60');
    plannerState.schedules = data.jobs || [];
    renderSchedulesList();
  }

  // ---------- 3. 左侧常驻 Plan 计划树 ----------

  function renderSidebarPlanTree() {
    const selectorRow = $('planSelectorRow');
    const selectEl = $('sidebarPlanSelect');
    const summaryEl = $('sidebarPlanSummary');
    const treeEl = $('sidebarPlanTree');
    const quickRunBtn = $('planQuickRunBtn');
    const editBtn = $('editCurrentPlanBtn');

    if (!treeEl) return;

    if (plannerState.plans.length === 0) {
      selectorRow?.classList.add('hidden');
      summaryEl?.classList.add('hidden');
      quickRunBtn?.classList.add('hidden');
      treeEl.replaceChildren(
        el('div', {
          className: 'plan-tree-empty',
          textContent: '暂无多任务计划。点击上方「+」新建，或开启下方「✦ Spec」和 AI 讨论完后让其通过 MCP 一键写入。',
        })
      );
      updateTopbarBreadcrumb();
      return;
    }

    selectorRow?.classList.remove('hidden');
    if (selectEl) {
      const opts = plannerState.plans.map((p) => {
        const prog = p.progress || { done: 0, total: 0 };
        return el('option', {
          value: p.id,
          textContent: `${p.title} (${prog.done}/${prog.total})`,
        });
      });
      selectEl.replaceChildren(...opts);
      if (plannerState.selectedPlanId && plannerState.plans.some((p) => p.id === plannerState.selectedPlanId)) {
        selectEl.value = plannerState.selectedPlanId;
      } else {
        plannerState.selectedPlanId = plannerState.plans[0].id;
        selectEl.value = plannerState.selectedPlanId;
      }
    }

    const detail = plannerState.planDetail;
    if (!detail || !detail.plan) {
      summaryEl?.classList.add('hidden');
      quickRunBtn?.classList.add('hidden');
      treeEl.replaceChildren(el('div', { className: 'plan-tree-empty', textContent: '正在加载计划步骤...' }));
      return;
    }

    const { plan, tasks = [] } = detail;
    const doneCount = tasks.filter((t) => t.status === 'succeeded' || t.status === 'skipped').length;
    summaryEl.textContent = `${plan.title} (${doneCount}/${tasks.length})`;
    summaryEl.classList.remove('hidden');

    if (editBtn) {
      editBtn.classList.toggle('hidden', !['draft', 'paused'].includes(plan.status));
    }

    if (quickRunBtn) {
      if (plan.status === 'running') {
        quickRunBtn.textContent = '⏸ 暂停';
        quickRunBtn.classList.remove('hidden');
      } else if (['draft', 'paused', 'failed'].includes(plan.status)) {
        quickRunBtn.textContent = '▶ 执行';
        quickRunBtn.classList.remove('hidden');
      } else {
        quickRunBtn.classList.add('hidden');
      }
    }

    const nodes = tasks.map((task) => {
      let rightText = '';
      let rightClass = 'plan-node-right';
      if (task.status === 'running') {
        rightText = '运行中';
        rightClass += ' is-running';
      } else if (task.status === 'awaiting_confirm') {
        rightText = '待确认';
        rightClass += ' is-warn';
      } else if (task.status === 'failed') {
        rightText = '失败';
        rightClass += ' is-danger';
      } else if (task.status === 'scheduled' && task.runAt) {
        rightText = `等 ${formatTime(task.runAt)}`;
        rightClass += ' is-warn';
      } else if (task.status === 'waiting_quota') {
        rightText = task.nextCheckAt ? `等 ${formatTime(task.nextCheckAt)}` : '等额度';
        rightClass += ' is-warn';
      } else if (task.fallback) {
        rightText = `备用:${AGENT_LABELS[task.fallback.agent] || task.fallback.agent}`;
      }

      const shortAgent = task.agent === 'agy' ? 'AGY' : task.agent === 'deepseek' ? 'DSH' : 'Codex';
      return el(
        'button',
        {
          type: 'button',
          className: `plan-tree-node${state.viewMode === 'plan' && plannerState.focusedTaskId === task.id ? ' active' : ''}`,
          title: `${task.seq}. ${task.title} (${AGENT_LABELS[task.agent] || task.agent}${task.model ? ` / ${task.model}` : ''})`,
          onClick: () => {
            plannerState.focusedTaskId = task.id;
            state.viewMode = 'plan';
            renderSidebarPlanTree();
            renderChatWorkspace();
            const card = document.querySelector(`[data-plan-task-id="${task.id}"]`);
            if (card) {
              card.scrollIntoView({ behavior: 'smooth', block: 'center' });
              card.classList.add('highlight-flash');
              setTimeout(() => card.classList.remove('highlight-flash'), 1600);
            }
          },
        },
        [
          el('span', { className: `step-state-icon step-icon-${task.status}`, textContent: STEP_ICONS[task.status] || '○' }),
          el('div', { className: 'plan-node-main' }, [
            el('div', { className: 'plan-node-top' }, [
              el('span', { className: 'plan-node-title', textContent: `${task.seq}. ${task.title}` }),
              el('span', { className: `agent-mini-badge badge-agent-${task.agent}`, textContent: shortAgent }),
            ]),
          ]),
          rightText ? el('span', { className: rightClass, textContent: rightText }) : null,
        ]
      );
    });

    treeEl.replaceChildren(...nodes);
    updateTopbarBreadcrumb();
  }

  // ---------- 4. 右侧主聊天画布渲染 Plan 执行对话流 ----------

  function renderPlanInChat(streamEl) {
    const detail = plannerState.planDetail;
    if (!detail || !detail.plan) {
      streamEl.replaceChildren(el('div', { className: 'empty-state', textContent: '请在左侧选择一个 Plan 或新建计划。' }));
      return;
    }

    const { plan, tasks = [] } = detail;
    const runById = new Map((state.runs || []).map((r) => [r.id, r]));

    // Top Plan summary banner inside chat stream
    const planButtons = [];
    if (['draft', 'paused', 'failed'].includes(plan.status)) {
      planButtons.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          textContent: plan.status === 'draft' ? '▶ 启动计划' : '▶ 继续执行',
          onClick: () => runPlanAction(plan.id, 'start', '计划已启动'),
        })
      );
    }
    if (plan.status === 'running') {
      planButtons.push(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-xs',
          textContent: '⏸ 暂停',
          onClick: () => runPlanAction(plan.id, 'pause', '计划已暂停'),
        })
      );
    }
    if (['draft', 'paused'].includes(plan.status)) {
      planButtons.push(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-xs',
          textContent: '编辑计划',
          onClick: () => openPlanEditor(detail),
        })
      );
    }
    if (!['completed', 'cancelled'].includes(plan.status)) {
      planButtons.push(
        el('button', {
          type: 'button',
          className: 'btn btn-danger btn-xs',
          textContent: '取消计划',
          onClick: () => runPlanAction(plan.id, 'cancel', '计划已取消'),
        })
      );
    }

    const headerBanner = el('div', { className: 'plan-header-banner' }, [
      el('div', { className: 'plan-header-banner-top' }, [
        el('strong', { textContent: `计划：${plan.title}` }),
        el('div', { className: 'inline-row' }, [
          el('span', { className: `status-badge status-${plan.status}`, textContent: PLAN_STATUS_LABELS[plan.status] || plan.status }),
          ...planButtons,
        ]),
      ]),
      plan.goal ? el('div', { className: 'muted', textContent: `目标：${plan.goal}` }) : null,
      plan.specSummary
        ? el('details', { className: 'msg-collapsible' }, [
            el('summary', { textContent: '查看方案 Spec 摘要' }),
            el('pre', { textContent: plan.specSummary }),
          ])
        : null,
    ]);

    const taskNodes = tasks.map((task) => {
      const linkedRun = task.activeRunId ? runById.get(task.activeRunId) : null;
      const effectiveAgent = task.usedFallback && task.fallback?.agent ? task.fallback.agent : task.agent;
      const effectiveModel = task.usedFallback && task.fallback?.model ? task.fallback.model : task.model;

      // User instruction bubble for this plan step
      const userBubble = el('div', { className: 'msg-user-row' }, [
        el('div', { className: 'msg-user-bubble' }, [
          el('span', {
            className: 'msg-spec-pill',
            textContent: `Plan #${task.seq} · ${task.title}`,
          }),
          el('div', { className: 'msg-user-text', textContent: task.prompt }),
        ]),
      ]);

      // Agent reply row with representative avatar on left
      const headChildren = [
        el('span', { className: 'msg-agent-name', textContent: labelOf(AGENT_LABELS, effectiveAgent) }),
      ];
      if (effectiveModel) {
        const mLabel = task.reasoningEffort && !task.usedFallback ? `${effectiveModel} · ${task.reasoningEffort}` : effectiveModel;
        headChildren.push(el('span', { className: 'msg-meta-pill', textContent: mLabel }));
      }
      headChildren.push(
        el('span', {
          className: `msg-meta-pill ${task.usedFallback ? 'pill-fallback' : 'pill-plan'}`,
          textContent: task.usedFallback ? `Plan #${task.seq} · 已由备用模型接管` : `Plan #${task.seq}`,
        })
      );
      headChildren.push(
        el('span', {
          className: `status-badge status-${task.status}`,
          textContent: TASK_STATUS_LABELS[task.status] || task.status,
        })
      );
      if (task.finishedAt || task.startedAt) {
        headChildren.push(el('span', { className: 'msg-time', textContent: formatTime(task.finishedAt || task.startedAt) }));
      }

      const bodyChildren = [el('div', { className: 'msg-agent-head' }, headChildren)];

      const fullOutput = linkedRun?.outputText || task.outputSummary || '';
      if (fullOutput.trim()) {
        bodyChildren.push(renderMarkdownDom(fullOutput));
      } else if (task.status === 'running') {
        bodyChildren.push(el('div', { className: 'msg-status-note', textContent: '正在执行此步骤，请稍候...' }));
      } else if (task.waitReason) {
        bodyChildren.push(
          el('div', {
            className: `msg-status-note ${task.status === 'failed' ? 'is-error' : 'is-warn'}`,
            textContent: `${task.waitReason}${task.nextCheckAt ? `（预计 ${formatDateTime(task.nextCheckAt)}）` : ''}`,
          })
        );
      } else {
        const metaHint = [
          `项目：${projectDisplayName(task.projectPath || plan.defaultProjectPath)}`,
          TRIGGER_LABELS[task.triggerType] || task.triggerType,
          POLICY_LABELS[task.onQuotaShortage] || task.onQuotaShortage,
        ];
        if (task.fallback) {
          metaHint.push(`备用：${AGENT_LABELS[task.fallback.agent] || task.fallback.agent}${task.fallback.model ? `/${task.fallback.model}` : ''}`);
        }
        bodyChildren.push(el('div', { className: 'msg-status-note', textContent: metaHint.join(' · ') }));
      }

      // Single-step action buttons
      const doAction = async (action, msg) => {
        try {
          await api(`/api/plans/${encodeURIComponent(plan.id)}/tasks/${encodeURIComponent(task.id)}/action`, {
            method: 'POST',
            body: { action },
          });
          showToast(msg);
          await Promise.allSettled([loadPlans(), loadRuns(), loadQuota()]);
        } catch (err) {
          showToast(`操作失败：${err.message}`);
        }
      };

      const stepBtns = [];
      if (['pending', 'waiting_deps', 'scheduled', 'waiting_quota'].includes(task.status)) {
        stepBtns.push(
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            textContent: '立即执行',
            onClick: () => doAction('run_now', `步骤 #${task.seq} 已立即触发`),
          })
        );
      }
      if (task.status === 'awaiting_confirm') {
        if (task.fallback) {
          stepBtns.push(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-xs',
              textContent: '切备用继续',
              onClick: () => doAction('use_fallback', `步骤 #${task.seq} 已切换备用执行`),
            })
          );
        }
        stepBtns.push(
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            textContent: '改等额度恢复',
            onClick: () => doAction('wait_quota', `步骤 #${task.seq} 已转为等待额度恢复`),
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            textContent: '强制主模型',
            onClick: () => doAction('force_primary', `步骤 #${task.seq} 已强制使用主模型`),
          })
        );
      }
      if (['failed', 'cancelled'].includes(task.status)) {
        stepBtns.push(
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-xs',
            textContent: '重试此步',
            onClick: () => doAction('retry', `步骤 #${task.seq} 已重试排队`),
          })
        );
      }
      if (!['succeeded', 'skipped', 'running'].includes(task.status)) {
        stepBtns.push(
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            textContent: '跳过',
            onClick: () => doAction('skip', `步骤 #${task.seq} 已跳过`),
          })
        );
      }
      if (stepBtns.length > 0) {
        bodyChildren.push(el('div', { className: 'msg-actions-bar' }, stepBtns));
      }

      const agentRow = el('div', { className: 'msg-agent-row' }, [
        el('div', { className: 'agent-avatar' }, [createAgentAvatarSvg(effectiveAgent, 34)]),
        el('div', { className: 'msg-agent-body' }, bodyChildren),
      ]);

      return el(
        'article',
        { className: 'chat-turn', dataset: { planTaskId: task.id } },
        [userBubble, agentRow]
      );
    });

    streamEl.replaceChildren(headerBanner, ...taskNodes);
  }

  async function runPlanAction(planId, action, msg) {
    try {
      await api(`/api/plans/${encodeURIComponent(planId)}/${action}`, { method: 'POST', body: {} });
      showToast(msg);
      await loadPlans();
    } catch (err) {
      showToast(`操作失败：${err.message}`);
    }
  }

  async function selectPlan(planId) {
    plannerState.selectedPlanId = planId;
    try {
      plannerState.planDetail = await api(`/api/plans/${encodeURIComponent(planId)}`);
    } catch {
      plannerState.planDetail = null;
    }
    renderSidebarPlanTree();
    if (state.viewMode === 'plan') {
      renderChatWorkspace();
    }
  }

  async function loadPlans() {
    const data = await api('/api/plans?limit=60');
    plannerState.plans = data.plans || [];
    if (!plannerState.selectedPlanId && plannerState.plans.length > 0) {
      plannerState.selectedPlanId = plannerState.plans[0].id;
    }
    if (plannerState.selectedPlanId && plannerState.plans.some((p) => p.id === plannerState.selectedPlanId)) {
      await selectPlan(plannerState.selectedPlanId);
    } else {
      plannerState.selectedPlanId = null;
      plannerState.planDetail = null;
      renderSidebarPlanTree();
    }
  }

  // ---------- 5. 多任务计划可视化编辑器弹窗 ----------

  function createEmptyTaskRow(seq) {
    return {
      title: `工作项 ${seq}`,
      prompt: '',
      depMode: seq === 1 ? 'none' : 'prev',
      customDeps: '',
      agent: 'codex',
      model: '',
      reasoningEffort: '',
      mode: 'execute',
      sandbox: 'workspace-write',
      projectPath: '',
      sessionId: '',
      triggerType: 'immediate',
      runAt: '',
      minRemainingPct: '',
      onQuotaShortage: 'wait_quota',
      fallbackAgent: '',
      fallbackModel: '',
      fallbackReasoning: '',
    };
  }

  function renderPlanEditorRows() {
    const container = $('planTaskRows');
    if (!container) return;

    const nodes = plannerState.editorRows.map((row, idx) => {
      const seq = idx + 1;

      const titleInput = el('input', { value: row.title || '', placeholder: '例如：实现后端接口与单测', required: 'true' });
      titleInput.addEventListener('input', () => { row.title = titleInput.value; });

      const depModeSelect = el('select', {}, [
        el('option', { value: 'prev', textContent: idx === 0 ? '无前置依赖（第 1 步）' : '默认串联上一步' }),
        el('option', { value: 'none', textContent: '无前置依赖（独立/并行）' }),
        el('option', { value: 'custom', textContent: '自定义依赖步骤序号（如 1,2）' }),
      ]);
      depModeSelect.value = idx === 0 && row.depMode === 'prev' ? 'none' : row.depMode;

      const customDepsInput = el('input', {
        value: row.customDeps || '',
        placeholder: '输入依赖步骤号，例如 1,2',
        className: depModeSelect.value === 'custom' ? '' : 'hidden',
      });
      depModeSelect.addEventListener('change', () => {
        row.depMode = depModeSelect.value;
        customDepsInput.classList.toggle('hidden', row.depMode !== 'custom');
      });
      customDepsInput.addEventListener('input', () => { row.customDeps = customDepsInput.value; });

      const agentSelect = el('select', {}, [
        el('option', { value: 'codex', textContent: 'Codex CLI' }),
        el('option', { value: 'agy', textContent: 'Antigravity (AGY)' }),
        el('option', { value: 'deepseek', textContent: 'DeepSeek Harness' }),
      ]);
      agentSelect.value = row.agent || 'codex';

      const modelSelect = el('select');
      fillModelOptions(modelSelect, agentSelect.value, row.model);
      modelSelect.addEventListener('change', () => { row.model = modelSelect.value; });

      const reasoningSelect = el('select', {}, [
        el('option', { value: '', textContent: '默认推理' }),
        ...['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((lvl) =>
          el('option', { value: lvl, textContent: REASONING_LABELS[lvl] || lvl })
        ),
      ]);
      reasoningSelect.value = row.reasoningEffort || '';
      reasoningSelect.addEventListener('change', () => { row.reasoningEffort = reasoningSelect.value; });

      const modeSelect = el('select', {}, [
        el('option', { value: 'execute', textContent: 'execute' }),
        el('option', { value: 'review', textContent: 'review' }),
        el('option', { value: 'ask', textContent: 'ask' }),
      ]);
      modeSelect.value = row.mode || 'execute';
      modeSelect.addEventListener('change', () => { row.mode = modeSelect.value; });

      const sandboxSelect = el('select', {}, [
        el('option', { value: 'workspace-write', textContent: '可写' }),
        el('option', { value: 'read-only', textContent: '只读' }),
      ]);
      sandboxSelect.value = row.sandbox || 'workspace-write';
      sandboxSelect.addEventListener('change', () => { row.sandbox = sandboxSelect.value; });

      const projectSelect = el('select');
      fillProjectOptions(projectSelect, agentSelect.value, row.projectPath, { includeInherit: true });

      const sessionSelect = el('select');
      const refreshSessions = async () => {
        const effProj = projectSelect.value || $('planDefaultProjectSelect').value || '';
        const sessions = await fetchAgentSessions(agentSelect.value, effProj);
        const sNodes = [el('option', { value: '', textContent: '+ 新建会话' })];
        if (idx > 0) {
          sNodes.push(el('option', { value: '@from:prev', textContent: `复用上一步 (#${idx}) 会话` }));
        }
        for (const s of sessions) {
          sNodes.push(
            el('option', { value: s.sessionId, textContent: `${s.title || s.sessionId.slice(0, 8)} (${s.sessionId.slice(0, 8)})` })
          );
        }
        sessionSelect.replaceChildren(...sNodes);
        if (row.sessionId) {
          if (!Array.from(sessionSelect.options).some((o) => o.value === row.sessionId)) {
            sessionSelect.appendChild(el('option', { value: row.sessionId, textContent: row.sessionId }));
          }
          sessionSelect.value = row.sessionId;
        }
      };
      refreshSessions();

      sessionSelect.addEventListener('change', () => { row.sessionId = sessionSelect.value; });
      projectSelect.addEventListener('change', () => {
        row.projectPath = projectSelect.value;
        refreshSessions();
      });
      agentSelect.addEventListener('change', () => {
        row.agent = agentSelect.value;
        row.model = '';
        row.sessionId = '';
        fillModelOptions(modelSelect, row.agent, '');
        fillProjectOptions(projectSelect, row.agent, row.projectPath, { includeInherit: true });
        refreshSessions();
      });

      const triggerSelect = el('select', {}, [
        el('option', { value: 'immediate', textContent: '前置完成后立即执行' }),
        el('option', { value: 'at_time', textContent: '指定时间后执行' }),
        el('option', { value: 'quota_ready', textContent: '等目标 Agent 额度恢复' }),
        el('option', { value: 'time_and_quota', textContent: '定时 + 额度恢复双条件' }),
      ]);
      triggerSelect.value = row.triggerType || 'immediate';

      const runAtInput = el('input', { type: 'datetime-local', value: row.runAt || '' });
      runAtInput.addEventListener('input', () => { row.runAt = runAtInput.value; });

      const fillResetBtn = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        textContent: '填入 5h 重置',
        onClick: () => {
          const resetIso = getAgentResetAt(row.agent);
          if (!resetIso) {
            showToast(`未检测到 ${AGENT_LABELS[row.agent] || row.agent} 的未来 5h 重置时间`);
            return;
          }
          const localVal = toDatetimeLocalValue(resetIso);
          runAtInput.value = localVal;
          row.runAt = localVal;
          if (triggerSelect.value === 'immediate' || triggerSelect.value === 'quota_ready') {
            triggerSelect.value = 'time_and_quota';
            row.triggerType = 'time_and_quota';
            runAtWrap.classList.remove('hidden');
          }
        },
      });

      const runAtWrap = el(
        'label',
        { className: ['at_time', 'time_and_quota'].includes(triggerSelect.value) ? '' : 'hidden' },
        [el('span', { textContent: '触发时间' }), el('div', { className: 'inline-row' }, [runAtInput, fillResetBtn])]
      );
      triggerSelect.addEventListener('change', () => {
        row.triggerType = triggerSelect.value;
        runAtWrap.classList.toggle('hidden', !['at_time', 'time_and_quota'].includes(row.triggerType));
      });

      const minPctInput = el('input', {
        type: 'number',
        min: '0',
        max: '100',
        step: '1',
        value: row.minRemainingPct ?? '',
        placeholder: '默认 15%',
      });
      minPctInput.addEventListener('input', () => { row.minRemainingPct = minPctInput.value; });

      const policySelect = el('select', {}, [
        el('option', { value: 'wait_quota', textContent: '缺额度：等待恢复再跑' }),
        el('option', { value: 'auto_fallback', textContent: '缺额度：自动切备用模型/Agent' }),
        el('option', { value: 'pause_confirm', textContent: '缺额度：暂停待确认' }),
      ]);
      policySelect.value = row.onQuotaShortage || 'wait_quota';
      policySelect.addEventListener('change', () => { row.onQuotaShortage = policySelect.value; });

      const fbAgentSelect = el('select', {}, [
        el('option', { value: '', textContent: '不设置备用' }),
        el('option', { value: 'codex', textContent: 'Codex CLI' }),
        el('option', { value: 'agy', textContent: 'Antigravity (AGY)' }),
        el('option', { value: 'deepseek', textContent: 'DeepSeek Harness' }),
      ]);
      fbAgentSelect.value = row.fallbackAgent || '';

      const fbModelSelect = el('select');
      if (fbAgentSelect.value) {
        fillModelOptions(fbModelSelect, fbAgentSelect.value, row.fallbackModel || '');
      } else {
        fbModelSelect.replaceChildren(el('option', { value: '', textContent: '跟随备用默认模型' }));
      }
      fbAgentSelect.addEventListener('change', () => {
        row.fallbackAgent = fbAgentSelect.value;
        row.fallbackModel = '';
        if (row.fallbackAgent) fillModelOptions(fbModelSelect, row.fallbackAgent, '');
        else fbModelSelect.replaceChildren(el('option', { value: '', textContent: '跟随备用默认模型' }));
      });
      fbModelSelect.addEventListener('change', () => { row.fallbackModel = fbModelSelect.value; });

      const promptArea = el('textarea', {
        rows: '3',
        placeholder: '输入该步骤的具体任务指令...',
        required: 'true',
      });
      promptArea.value = row.prompt || '';
      promptArea.addEventListener('input', () => { row.prompt = promptArea.value; });

      return el('div', { className: 'plan-editor-row' }, [
        el('div', { className: 'plan-task-card-head' }, [
          el('strong', { textContent: `步骤 #${seq}` }),
          el('div', { className: 'inline-row' }, [
            idx > 0
              ? el('button', {
                  type: 'button',
                  className: 'btn btn-ghost btn-xs',
                  textContent: '上移',
                  onClick: () => {
                    const tmp = plannerState.editorRows[idx - 1];
                    plannerState.editorRows[idx - 1] = plannerState.editorRows[idx];
                    plannerState.editorRows[idx] = tmp;
                    renderPlanEditorRows();
                  },
                })
              : null,
            plannerState.editorRows.length > 1
              ? el('button', {
                  type: 'button',
                  className: 'btn btn-danger btn-xs',
                  textContent: '删除',
                  onClick: () => {
                    plannerState.editorRows.splice(idx, 1);
                    renderPlanEditorRows();
                  },
                })
              : null,
          ]),
        ]),
        el('div', { className: 'form-grid-2' }, [
          el('label', {}, [el('span', { textContent: '工作项名称' }), titleInput]),
          el('label', {}, [el('span', { textContent: '前置依赖' }), depModeSelect, customDepsInput]),
        ]),
        el('div', { className: 'form-grid-4' }, [
          el('label', {}, [el('span', { textContent: '目标 Agent' }), agentSelect]),
          el('label', {}, [el('span', { textContent: '主模型' }), modelSelect]),
          el('label', {}, [el('span', { textContent: '推理强度' }), reasoningSelect]),
          el('label', {}, [el('span', { textContent: '模式 / 沙箱' }), el('div', { className: 'inline-row' }, [modeSelect, sandboxSelect])]),
        ]),
        el('div', { className: 'form-grid-2' }, [
          el('label', {}, [el('span', { textContent: '项目目录' }), projectSelect]),
          el('label', {}, [el('span', { textContent: '目标对话（新建 / 已有 / 复用上一步）' }), sessionSelect]),
        ]),
        el('div', { className: 'form-grid-3' }, [
          el('label', {}, [el('span', { textContent: '触发条件' }), triggerSelect]),
          runAtWrap,
          el('label', {}, [el('span', { textContent: '最低剩余额度 %' }), minPctInput]),
        ]),
        el('div', { className: 'form-grid-3' }, [
          el('label', {}, [el('span', { textContent: '缺额度策略' }), policySelect]),
          el('label', {}, [el('span', { textContent: '备用 Agent' }), fbAgentSelect]),
          el('label', {}, [el('span', { textContent: '备用模型' }), fbModelSelect]),
        ]),
        el('label', {}, [el('span', { textContent: '任务指令 (Prompt)' }), promptArea]),
      ]);
    });

    container.replaceChildren(...nodes);
  }

  function openPlanEditor(existingDetail = null) {
    const dialog = $('planEditorDialog');
    if (!dialog) return;

    fillProjectOptions(
      $('planDefaultProjectSelect'),
      '',
      existingDetail?.plan?.defaultProjectPath || state.selectedProjectPath || '',
      { includeInherit: false }
    );

    if (existingDetail && existingDetail.plan) {
      plannerState.editingPlanId = existingDetail.plan.id;
      $('planEditorHeading').textContent = `编辑计划：${existingDetail.plan.title}`;
      $('planTitleInput').value = existingDetail.plan.title || '';
      $('planGoalInput').value = existingDetail.plan.goal || '';
      $('planSpecSummaryInput').value = existingDetail.plan.specSummary || '';
      $('planAutoStartCheckbox').checked = false;
      $('planAutoStartCheckbox').disabled = true;

      const seqById = new Map((existingDetail.tasks || []).map((t) => [t.id, t.seq]));
      plannerState.editorRows = (existingDetail.tasks || []).map((t, idx) => {
        let depMode = 'none';
        let customDeps = '';
        if (t.dependsOn?.length === 1 && idx > 0 && t.dependsOn[0] === existingDetail.tasks[idx - 1].id) {
          depMode = 'prev';
        } else if (t.dependsOn?.length > 0) {
          depMode = 'custom';
          customDeps = t.dependsOn.map((id) => seqById.get(id) || id).join(',');
        }
        return {
          title: t.title,
          prompt: t.prompt,
          depMode,
          customDeps,
          agent: t.agent,
          model: t.model || '',
          reasoningEffort: t.reasoningEffort || '',
          mode: t.mode || 'execute',
          sandbox: t.sandbox || 'workspace-write',
          projectPath: t.projectPath === existingDetail.plan.defaultProjectPath ? '' : t.projectPath || '',
          sessionId:
            t.sessionId && idx > 0 && t.sessionId === `@from:${existingDetail.tasks[idx - 1].id}`
              ? '@from:prev'
              : t.sessionId || '',
          triggerType: t.triggerType || 'immediate',
          runAt: toDatetimeLocalValue(t.runAt),
          minRemainingPct: t.minRemainingPct ?? '',
          onQuotaShortage: t.onQuotaShortage || 'wait_quota',
          fallbackAgent: t.fallback?.agent || '',
          fallbackModel: t.fallback?.model || '',
          fallbackReasoning: t.fallback?.reasoningEffort || '',
        };
      });
    } else {
      plannerState.editingPlanId = null;
      $('planEditorHeading').textContent = '新建多任务协同计划';
      $('planTitleInput').value = '';
      $('planGoalInput').value = '';
      $('planSpecSummaryInput').value = '';
      $('planAutoStartCheckbox').checked = false;
      $('planAutoStartCheckbox').disabled = false;
      plannerState.editorRows = [createEmptyTaskRow(1)];
    }

    renderPlanEditorRows();
    dialog.showModal();
  }

  async function savePlanFromEditor(e) {
    e.preventDefault();
    try {
      const defaultProjectPath = $('planDefaultProjectSelect').value || '';
      const tasksPayload = plannerState.editorRows.map((row, idx) => {
        let dependsOn;
        if (row.depMode === 'none') dependsOn = [];
        else if (row.depMode === 'prev') dependsOn = idx > 0 ? ['prev'] : [];
        else {
          dependsOn = String(row.customDeps || '')
            .split(/[,，\s]+/)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
        }

        const needsTime = row.triggerType === 'at_time' || row.triggerType === 'time_and_quota';
        const runAt = needsTime ? fromDatetimeLocalValue(row.runAt) : null;
        if (needsTime && !runAt) {
          throw new Error(`步骤 #${idx + 1} 选择了定时触发，请设置有效时间`);
        }

        const fallback =
          row.fallbackAgent || row.fallbackModel
            ? {
                agent: row.fallbackAgent || row.agent,
                ...(row.fallbackModel ? { model: row.fallbackModel } : {}),
                ...(row.fallbackReasoning ? { reasoningEffort: row.fallbackReasoning } : {}),
              }
            : null;

        return {
          seq: idx + 1,
          title: row.title.trim() || `工作项 ${idx + 1}`,
          prompt: row.prompt,
          dependsOn,
          agent: row.agent,
          model: row.model || undefined,
          reasoningEffort: row.reasoningEffort || undefined,
          mode: row.mode,
          sandbox: row.sandbox,
          projectPath: row.projectPath || defaultProjectPath,
          sessionId: row.sessionId || undefined,
          triggerType: row.triggerType,
          runAt,
          minRemainingPct: row.minRemainingPct !== '' ? Number(row.minRemainingPct) : null,
          onQuotaShortage: row.onQuotaShortage,
          fallback,
        };
      });

      const body = {
        title: $('planTitleInput').value.trim(),
        goal: $('planGoalInput').value.trim(),
        specSummary: $('planSpecSummaryInput').value.trim(),
        defaultProjectPath,
        tasks: tasksPayload,
        autoStart: !plannerState.editingPlanId && $('planAutoStartCheckbox').checked,
      };

      let saved;
      if (plannerState.editingPlanId) {
        saved = await api(`/api/plans/${encodeURIComponent(plannerState.editingPlanId)}`, { method: 'PATCH', body });
        showToast('计划已更新');
      } else {
        saved = await api('/api/plans', { method: 'POST', body });
        showToast(body.autoStart ? '计划已创建并开始执行' : '计划已保存并同步到左侧 Plan 树');
      }

      $('planEditorDialog').close();
      state.viewMode = 'plan';
      await loadPlans();
      await selectPlan(saved.plan.id);
      renderChatWorkspace({ forceScroll: true });
    } catch (err) {
      showToast(`保存计划失败：${err.message}`);
    }
  }

  // ---------- 6. 事件绑定 ----------

  function bindPlannerEvents() {
    $('dispatchScheduleMode')?.addEventListener('change', syncDispatchScheduleUI);
    $('dispatchRunAtDate')?.addEventListener('change', syncDispatchScheduleUI);
    $('dispatchRunAtTime')?.addEventListener('input', syncDispatchScheduleUI);
    $('dispatchRunAtTime')?.addEventListener('blur', () => {
      try {
        readDispatchRunAtIso();
      } catch (err) {
        showToast(err.message);
      }
      syncDispatchScheduleUI();
    });
    $('dispatchShortagePolicy')?.addEventListener('change', syncDispatchScheduleUI);
    $('dispatchFallbackAgent')?.addEventListener('change', () => {
      syncDispatchFallbackModels();
      syncDispatchScheduleUI();
    });
    $('dispatchFallbackModel')?.addEventListener('change', syncDispatchScheduleUI);
    $('clearScheduleBtn')?.addEventListener('click', () => {
      resetScheduleMode();
      closeAllPopovers();
    });

    document.querySelectorAll('[data-quick-offset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mins = Number(btn.getAttribute('data-quick-offset') || 30);
        setDispatchRunAtFields(toDatetimeLocalValue(new Date(Date.now() + mins * 60_000).toISOString()));
        syncDispatchScheduleUI();
      });
    });

    $('dispatchFillResetBtn')?.addEventListener('click', () => {
      const agent = $('dispatchAgentSelect')?.value || 'codex';
      const resetIso = getAgentResetAt(agent);
      if (!resetIso) {
        showToast(`当前未检测到 ${AGENT_LABELS[agent] || agent} 的未来 5h 重置时间`);
        return;
      }
      setDispatchRunAtFields(toDatetimeLocalValue(resetIso));
      syncDispatchScheduleUI();
      showToast(`已填入 ${AGENT_LABELS[agent] || agent} 5h 重置时间`);
    });

    $('reloadSchedulesBtn')?.addEventListener('click', () => loadSchedules());

    // 侧边栏 Plan 树控制
    $('sidebarPlanSelect')?.addEventListener('change', async (e) => {
      await selectPlan(e.target.value);
      state.viewMode = 'plan';
      renderChatWorkspace();
    });
    $('editCurrentPlanBtn')?.addEventListener('click', () => {
      if (plannerState.planDetail) openPlanEditor(plannerState.planDetail);
    });
    $('planQuickRunBtn')?.addEventListener('click', async () => {
      const plan = plannerState.planDetail?.plan;
      if (!plan) return;
      if (plan.status === 'running') {
        await runPlanAction(plan.id, 'pause', '计划已暂停');
      } else {
        state.viewMode = 'plan';
        await runPlanAction(plan.id, 'start', '计划已开始执行，输出将实时显示在右侧对话窗口');
        renderChatWorkspace();
      }
    });

    $('openNewPlanBtn')?.addEventListener('click', () => openPlanEditor(null));
    $('closePlanEditorBtn')?.addEventListener('click', () => $('planEditorDialog')?.close());
    $('cancelPlanEditorBtn')?.addEventListener('click', () => $('planEditorDialog')?.close());
    $('addPlanTaskBtn')?.addEventListener('click', () => {
      plannerState.editorRows.push(createEmptyTaskRow(plannerState.editorRows.length + 1));
      renderPlanEditorRows();
    });
    $('planEditorForm')?.addEventListener('submit', savePlanFromEditor);
  }

  async function refresh() {
    syncDispatchScheduleUI();
    syncDispatchFallbackModels();
    await Promise.allSettled([loadSchedules(), loadPlans()]);
  }

  async function refreshQuiet() {
    await Promise.allSettled([loadSchedules(), loadPlans()]);
  }

  window.AgentsManagerPlanner = {
    refresh,
    refreshQuiet,
    submitScheduledDispatch,
    syncDispatchScheduleUI,
    openPlanEditor,
    loadSchedules,
    loadPlans,
    renderPlanInChat,
    getActivePlanDetail: () => plannerState.planDetail,
  };

  bindPlannerEvents();
  refresh();
})();

'use strict';

(function () {
  const WORKFLOW_STAGES = [
    'drafting',
    'reviewing',
    'revising',
    'awaiting_approval',
    'executing',
    'completed',
  ];

  const STAGE_LABELS = {
    drafting: '起草计划',
    reviewing: 'Codex 只读审阅',
    revising: '修订计划',
    awaiting_approval: '待用户审批',
    executing: '执行中',
    completed: '已完成',
    cancelled: '已取消',
  };

  const RUN_STATUS_LABELS = {
    queued: '排队中',
    running: '运行中',
    succeeded: '已成功',
    failed: '已失败',
    cancelled: '已取消',
    inbox_pending: '待 AGY 处理',
  };

  const MODE_LABELS = {
    ask: '直接提问',
    review: '审阅',
    execute: '执行',
  };

  const KIND_LABELS = {
    plan: '初始计划',
    review: '审阅意见',
    revised_plan: '修订计划',
    execution_result: '执行结果',
    note: '笔记',
  };

  const SOURCE_LABELS = {
    codex_logs: 'Codex 日志',
    manual_override: '手动覆盖',
    manual_calibrated: '已手动标定',
    calibrated_estimate: '标定智能估算',
    estimated_rolling: '滚动估算',
    configured_limits: '自定义上限',
    local_activity: '本地活跃统计',
    agy_cli: 'AGY 官方 CLI',
  };

  const AGY_CLI_STATUS = {
    cli_not_found: '未找到 AGY CLI',
    sign_in_required: '请先登录 AGY CLI',
    unsupported: 'AGY CLI 版本需更新',
    unavailable: '暂时无法读取 AGY CLI 数据',
  };

  const LEVEL_LABELS = {
    ok: '正常',
    warning: '低配额预警',
    critical: '配额已耗尽',
  };

  const AGENT_LABELS = {
    codex: 'Codex',
    agy: 'AGY',
    deepseek: 'DeepSeek',
    user: '用户',
  };

  const REASONING_LABELS = {
    low: 'low（快速低耗时）',
    medium: 'medium（均衡）',
    high: 'high（深入推理）',
    xhigh: 'xhigh（极高推理）',
    max: 'max（最大算力）',
    ultra: 'ultra（极限推理）',
  };

  const state = {
    health: null,
    quota: null,
    projects: [],
    projectsByAgent: { codex: [], agy: [] },
    modelsByAgent: {},
    workflows: [],
    selectedWorkflowId: null,
    workflowDetail: null,
    runs: [],
    artifacts: [],
    selectedArtifact: null,
    activeRunId: null,
    activeEventSource: null,
  };

  const $ = (id) => document.getElementById(id);

  function labelOf(map, key) {
    return map[key] || key || '-';
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, val] of Object.entries(props)) {
      if (key === 'className') node.className = val;
      else if (key === 'textContent') node.textContent = val;
      else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (val !== undefined && val !== null) {
        node.setAttribute(key, String(val));
      }
    }
    for (const child of children) {
      if (child == null) continue;
      if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  let toastTimer = null;
  function showToast(message) {
    const toast = $('toast');
    toast.textContent = message;
    toast.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), 3500);
  }

  async function api(url, options = {}) {
    const opts = { ...options };
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (HTTP ${res.status})`);
    }
    return data;
  }

  function formatTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('zh-CN');
  }

  function findProjectByPath(projectPath, list = state.projects) {
    if (!projectPath) return null;
    const lower = projectPath.toLowerCase();
    return (
      list.find(
        (p) =>
          p.path.toLowerCase() === lower ||
          (Array.isArray(p.aliasPaths) && p.aliasPaths.some((a) => a.toLowerCase() === lower))
      ) || null
    );
  }

  function projectDisplayName(projectPath) {
    if (!projectPath) return '全局';
    const found = findProjectByPath(projectPath);
    if (found) return found.name;
    const parts = projectPath.split(/[\\/]+/).filter(Boolean);
    return parts[parts.length - 1] || projectPath;
  }

  function formatProjectOptionLabel(proj, { showAgentTags = true } = {}) {
    if (!showAgentTags) return proj.name;
    const agents =
      Array.isArray(proj.agents) && proj.agents.length > 0
        ? ` [${proj.agents.map((a) => labelOf(AGENT_LABELS, a)).join(' / ')}]`
        : '';
    return `${proj.name}${agents}`;
  }

  function formatResetMeta(win, fallbackText) {
    if (!win) return fallbackText;
    const parts = [];
    if (typeof win.used === 'number') {
      parts.push(win.limit ? `已用 ${win.used}/${win.limit} 轮` : `已用 ${win.used} 轮`);
    }
    if (win.windowReset) {
      parts.push('窗口已重置');
    } else if (win.resetAt) {
      parts.push(`重置时间 ${formatTime(win.resetAt)}`);
    }
    return parts.join(' · ') || fallbackText;
  }

  function formatChineseAdvisory(quotaReport) {
    const adv = quotaReport?.advisory;
    if (!adv) return '正在检测 Codex 与 AGY 额度窗口...';
    const threshold = quotaReport.thresholdPct ?? 15;
    const rem5 = quotaReport.codex?.fiveHour?.remainingPct;
    const rem7 = quotaReport.codex?.weekly?.remainingPct;

    if (adv.level === 'ok') {
      return `Codex 5 小时与 7 天每周额度均处于健康水位（预警阈值 ${threshold}%），可正常由 Codex 执行或按需派发给 AGY。`;
    }

    const details = [];
    if (typeof rem5 === 'number' && rem5 < threshold) {
      details.push(rem5 <= 0 ? '5 小时窗口已耗尽 (0%)' : `5 小时窗口剩余 ${rem5}% (< ${threshold}%)`);
    }
    if (typeof rem7 === 'number' && rem7 < threshold) {
      details.push(rem7 <= 0 ? '7 天每周窗口已耗尽 (0%)' : `7 天每周窗口剩余 ${rem7}% (< ${threshold}%)`);
    }

    const prefix = adv.level === 'critical' ? 'Codex 额度已耗尽：' : 'Codex 低配额预警：';
    const detailText = details.length > 0 ? details.join('，') : adv.message;
    return `${prefix}${detailText}。建议改派 Antigravity (AGY) 或拆分任务——系统不会自动切换，等待您显式确认。`;
  }

  function applyMeter(barEl, pctEl, remainingPct, thresholdPct, unknownLabel = '本地计数') {
    barEl.classList.remove('warn', 'critical');
    if (typeof remainingPct !== 'number') {
      pctEl.textContent = unknownLabel;
      barEl.style.width = '0%';
      return;
    }
    pctEl.textContent = `剩余 ${remainingPct}%`;
    barEl.style.width = `${Math.max(0, Math.min(100, remainingPct))}%`;
    if (remainingPct <= 0) barEl.classList.add('critical');
    else if (remainingPct < thresholdPct) barEl.classList.add('warn');
  }

  // ---------- 1. 顶部配额状态条与设置弹窗 ----------

  function renderDeepSeekQuota(balance) {
    const balances = balance?.balances || [];
    $('deepseekBalance').textContent = balances.map((item) => `${item.totalBalance} ${item.currency}`).join(' · ') || '—';
    const statusText = {
      available: balance?.funded ? '官方 API · 可用' : '官方 API · 余额不足',
      cached: '小鲸鱼账本 · 上次观测',
      not_configured: '可配置 API Key 或启用 DSH 小鲸鱼记账',
      unauthorized: 'DeepSeek API 拒绝了当前密钥',
      unavailable: '暂时无法获取 DeepSeek 余额',
    };
    $('deepseekBalanceMeta').textContent = [statusText[balance?.status] || '暂无余额',
      balance?.updatedAt && formatTime(balance.updatedAt)].filter(Boolean).join(' · ');
    const periodLabels = { peak: '当前峰段', offPeak: '当前谷段', unknown: '节假日未确认' };
    $('deepseekPricingPeriod').textContent = periodLabels[balance?.pricingPeriod] || '';

    const usage = balance?.usage;
    const format = (value) => Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
    $('deepseekUsage').textContent = usage ? [
      '今日本机估算', `峰 ¥${format(usage.peak)}`, `谷 ¥${format(usage.offPeak)}`,
      usage.unknown > 0 && `未分类 ¥${format(usage.unknown)}`,
    ].filter(Boolean).join(' · ') : '';
  }

  function renderQuota() {
    const q = state.quota;
    if (!q) return;
    const threshold = q.thresholdPct ?? 15;

    applyMeter($('codex5hBar'), $('codex5hPct'), q.codex?.fiveHour?.remainingPct, threshold);
    $('codex5hMeta').textContent = `${labelOf(SOURCE_LABELS, q.codex?.source)} · ${formatResetMeta(q.codex?.fiveHour, '暂无 5h 记录')}`;

    applyMeter($('codex7dBar'), $('codex7dPct'), q.codex?.weekly?.remainingPct, threshold);
    const planPart = q.codex?.planType ? `套餐: ${q.codex.planType} · ` : '';
    $('codex7dMeta').textContent = `${planPart}${formatResetMeta(q.codex?.weekly, '暂无每周记录')}`;

    const agy5 = q.agy?.fiveHour;
    const agy7 = q.agy?.weekly;
    const agyCal = q.agy?.calibration;
    const liveAgy = q.agy?.source === 'agy_cli';
    applyMeter($('agyBar'), $('agyPct'), agy5?.remainingPct, threshold, '—');
    applyMeter($('agy7dBar'), $('agy7dPct'), agy7?.remainingPct, threshold, '—');
    $('agy5hMeta').textContent = formatResetMeta(agy5, agy5?.remainingPct == null ? '暂无 5 小时数据' : '');
    $('agy7dMeta').textContent = formatResetMeta(agy7, agy7?.remainingPct == null ? '暂无每周数据' : '');

    const agyMetaParts = [labelOf(SOURCE_LABELS, q.agy?.source)];
    if (liveAgy) agyMetaParts.push('Gemini 模型共享额度');
    else if (AGY_CLI_STATUS[q.agy?.cliStatus]) agyMetaParts.push(AGY_CLI_STATUS[q.agy.cliStatus]);
    if (agyCal?.fiveHour) {
      const c5 = agyCal.fiveHour;
      if (c5.pctPerStep != null) {
        agyMetaParts.push(`约 ${c5.pctPerStep}%/步`);
      } else if (c5.pctPerRun != null) {
        agyMetaParts.push(`约 ${c5.pctPerRun}%/轮`);
      } else {
        agyMetaParts.push('再标定 1 次即可自动学习速率');
      }
      if (c5.stepsSinceAnchor > 0) {
        agyMetaParts.push(`标定后 +${c5.stepsSinceAnchor} 步`);
      }
    }
    $('agyMeta').textContent = agyMetaParts.join(' · ');
    const otherQuota = (q.agy?.groups || []).flatMap((group) =>
      group.buckets.filter((bucket) => !['gemini-5h', 'gemini-weekly'].includes(bucket.id)).map((bucket) =>
        `${group.name || bucket.id} · ${bucket.window === '5h' ? '5 小时' : '每周'} ${bucket.remainingPct}%` +
        (bucket.resetAt ? ` · 重置 ${formatTime(bucket.resetAt)}` : '')
      )
    );
    $('agyOtherQuota').replaceChildren(...otherQuota.map((textContent) => el('div', { textContent })));

    renderDeepSeekQuota(q.deepseek);

    const banner = $('advisoryBanner');
    const level = q.advisory?.level || 'ok';
    banner.className = `advisory-banner advisory-${level}`;
    const recLabel = labelOf(AGENT_LABELS, q.advisory?.recommendedExecutor || 'codex');
    $('advisoryBadge').textContent = `${labelOf(LEVEL_LABELS, level)} · 建议: ${recLabel}`;
    $('advisoryMessage').textContent = formatChineseAdvisory(q);
  }

  async function loadQuota() {
    state.quota = await api('/api/quota');
    renderQuota();
  }

  async function loadAgyCalibrations() {
    const data = await api('/api/quota/calibrations?limit=12');
    const c5 = data.estimate?.fiveHour;
    const summaryParts = [];
    if (data.logPath) summaryParts.push(`日志：${data.logPath}`);
    if (c5?.pctPerStep != null) {
      summaryParts.push(`学习速率：${c5.pctPerStep}%/步（${c5.samplesCount} 组样本）`);
    } else if (c5?.pctPerRun != null) {
      summaryParts.push(`学习速率：${c5.pctPerRun}%/轮（${c5.samplesCount} 组样本）`);
    } else {
      summaryParts.push('提示：输入 2 次不同时间点的剩余 % 后将自动学习消耗速率，之后每次 AGY 对话步数增加会自动推算剩余额度。');
    }
    $('agyCalRateSummary').textContent = summaryParts.join(' · ');

    const listEl = $('agyCalLogList');
    const entries = data.entries || [];
    if (entries.length === 0) {
      listEl.replaceChildren(
        el('div', { className: 'cal-log-item', textContent: '尚无手动标定记录。' })
      );
      return;
    }
    const items = entries.map((e) => {
      const vals = [];
      if (typeof e.fiveHourRemainingPct === 'number') vals.push(`5h=${e.fiveHourRemainingPct}%`);
      if (typeof e.weeklyRemainingPct === 'number') vals.push(`7d=${e.weeklyRemainingPct}%`);
      vals.push(`累计步数=${e.totalSteps ?? 0}`);
      return el('div', { className: 'cal-log-item' }, [
        el('span', { textContent: vals.join(' · ') }),
        el('span', { textContent: formatTime(e.timestamp) }),
      ]);
    });
    listEl.replaceChildren(...items);
  }

  function populateQuotaSettingsForm(agent) {
    const settings = state.quota?.settings?.[agent] || {};
    $('qsAgentSelect').value = agent;
    $('qsWarnThreshold').value = settings.warnThresholdPct ?? 15;
    $('qsFiveHourLimit').value = settings.fiveHourLimit ?? '';
    $('qsWeeklyLimit').value = settings.weeklyLimit ?? '';
    $('qsOverride5h').value = settings.manualOverride?.fiveHourRemainingPct ?? '';
    $('qsOverride7d').value = settings.manualOverride?.weeklyRemainingPct ?? '';
  }

  // ---------- 项目、模型、推理强度与会话 ----------

  function updateProjectPathHints() {
    const wfPath = $('wfProjectSelect').value;
    $('wfProjectPathHint').textContent = wfPath ? `目录：${wfPath}` : '请先点击右上角“+ 新增项目”';

    const agent = $('dispatchAgentSelect').value;
    const dispPath = $('dispatchProjectSelect').value;
    const sessionPath = agent === 'deepseek' ? $('dispatchSessionSelect').selectedOptions[0]?.dataset.projectPath : '';
    $('dispatchProjectPathHint').textContent = (dispPath || sessionPath)
      ? `目录：${dispPath || sessionPath}`
      : `当前筛选：全部 ${labelOf(AGENT_LABELS, agent)} 项目`;
  }

  function populateProjectSelect(selectEl, projects, { includeAllOption = false, allLabel = '全部项目', showAgentTags = true } = {}) {
    const prev = selectEl.value;
    const nodes = [];
    if (includeAllOption) {
      nodes.push(el('option', { value: '', textContent: allLabel }));
    }
    for (const proj of projects) {
      nodes.push(
        el('option', {
          value: proj.path,
          textContent: formatProjectOptionLabel(proj, { showAgentTags }),
        })
      );
    }
    if (nodes.length === 0) {
      nodes.push(el('option', { value: '', textContent: '（暂无项目，请先新增）' }));
    }
    selectEl.replaceChildren(...nodes);
    if (prev && Array.from(selectEl.options).some((o) => o.value === prev)) {
      selectEl.value = prev;
    } else if (!includeAllOption && projects.length > 0) {
      selectEl.value = projects[0].path;
    }
  }

  function renderDispatchProjectSelect() {
    const agent = $('dispatchAgentSelect').value;
    const list = state.projectsByAgent[agent] ?? (agent === 'deepseek' ? [] : state.projects);
    const desktop = agent === 'deepseek' && $('dshDeliverySelect').value === 'desktop';
    populateProjectSelect($('dispatchProjectSelect'), desktop ? list.filter((project) => project.deepseekDesktop) : list, {
      includeAllOption: true,
      allLabel: `全部 ${labelOf(AGENT_LABELS, agent)} 项目`,
      showAgentTags: false,
    });
    updateProjectPathHints();
  }

  function renderAllProjectSelectors() {
    populateProjectSelect($('wfProjectSelect'), state.projects, { includeAllOption: false, showAgentTags: true });
    populateProjectSelect($('artProjectSelect'), state.projects, {
      includeAllOption: true,
      allLabel: '全局（不限项目）',
      showAgentTags: true,
    });
    renderDispatchProjectSelect();
  }

  async function loadProjects() {
    const [allRes, codexRes, agyRes, deepseekRes] = await Promise.allSettled([
      api('/api/projects'),
      api('/api/projects?agent=codex'),
      api('/api/projects?agent=agy'),
      api('/api/projects?agent=deepseek'),
    ]);
    if (allRes.status === 'fulfilled') state.projects = allRes.value.projects || [];
    if (codexRes.status === 'fulfilled') state.projectsByAgent.codex = codexRes.value.projects || [];
    if (agyRes.status === 'fulfilled') state.projectsByAgent.agy = agyRes.value.projects || [];
    if (deepseekRes.status === 'fulfilled') state.projectsByAgent.deepseek = deepseekRes.value.projects || [];
    renderAllProjectSelectors();
  }

  function populateReasoningSelect(selectEl, agent, modelId) {
    const info = state.modelsByAgent[agent] || { defaultReasoning: null, models: [] };
    const selectedModel =
      (info.models || []).find((m) => m.id === (modelId || info.defaultModel)) ||
      (info.models || [])[0] ||
      null;
    const levels =
      selectedModel && Array.isArray(selectedModel.reasoningLevels) && selectedModel.reasoningLevels.length > 0
        ? selectedModel.reasoningLevels
        : ['low', 'medium', 'high', 'xhigh'];
    const defReasoning = info.defaultReasoning || (selectedModel && selectedModel.defaultReasoning) || 'medium';

    const prev = selectEl.value;
    const nodes = [
      el('option', {
        value: '',
        textContent: `跟随默认 (${defReasoning})`,
      }),
    ];
    for (const lvl of levels) {
      const suffix = lvl === defReasoning ? ' · 默认' : '';
      nodes.push(el('option', { value: lvl, textContent: `${labelOf(REASONING_LABELS, lvl)}${suffix}` }));
    }
    selectEl.replaceChildren(...nodes);
    if (prev && Array.from(selectEl.options).some((o) => o.value === prev)) {
      selectEl.value = prev;
    }
  }

  function populateModelSelect(modelSelectEl, reasoningSelectEl, agent) {
    const info = state.modelsByAgent[agent] || { defaultModel: null, models: [] };
    const prev = modelSelectEl.value;
    const nodes = [
      el('option', {
        value: '',
        textContent: info.defaultModel ? `跟随默认 (${info.defaultModel})` : '跟随默认模型',
      }),
    ];
    for (const m of info.models || []) {
      const suffix = m.id === info.defaultModel ? '（默认）' : '';
      nodes.push(el('option', { value: m.id, textContent: `${m.label || m.id}${suffix}` }));
    }
    modelSelectEl.replaceChildren(...nodes);
    if (prev && Array.from(modelSelectEl.options).some((o) => o.value === prev)) {
      modelSelectEl.value = prev;
    }
    if (reasoningSelectEl && agent === 'codex') {
      populateReasoningSelect(reasoningSelectEl, agent, modelSelectEl.value);
    }
  }

  async function loadAllModels() {
    const [codexRes, agyRes, dshRes] = await Promise.allSettled([
      api('/api/models?agent=codex'),
      api('/api/models?agent=agy'),
      api('/api/models?agent=deepseek'),
    ]);
    if (codexRes.status === 'fulfilled') state.modelsByAgent.codex = codexRes.value;
    if (agyRes.status === 'fulfilled') state.modelsByAgent.agy = agyRes.value;
    if (dshRes.status === 'fulfilled') state.modelsByAgent.deepseek = dshRes.value;

    populateModelSelect(
      $('dispatchModelSelect'),
      $('dispatchReasoningSelect'),
      $('dispatchAgentSelect').value
    );
    populateModelSelect(
      $('approvalModelSelect'),
      $('approvalReasoningSelect'),
      $('approvalExecutorSelect').value
    );
    renderAgyConnectionStatus();
  }

  function renderAgyConnectionStatus() {
    const conn = state.health?.agyConnection || {
      connected: false,
      canResume: false,
      isSidecar: false,
      asUserSupported: null,
      mode: 'inbox_fallback',
    };
    const badge = $('agyConnBadge');
    const hint = $('agyConnHint');
    const selectedSession = $('dispatchSessionSelect').value;
    const cliSession = $('dispatchSessionSelect').selectedOptions[0]?.dataset.source === 'agy_cli';
    const modelPicker = $('dispatchModelSelect');
    const models = state.modelsByAgent.agy;
    const cliReady = models?.cliStatus === 'available';
    const desktopSession = Boolean(selectedSession && !cliSession);

    badge.textContent = [conn.connected ? '桌面版已连接' : '桌面版未连接', cliReady ? 'CLI 已连接' : ''].filter(Boolean).join(' · ');
    badge.className = `status-badge status-${(desktopSession ? conn.connected : cliReady) ? 'succeeded' : 'warning'}`;
    hint.textContent = desktopSession
      ? (conn.connected ? '桌面旧会话沿用当前模型，可在 Antigravity 桌面版内切换。' : '桌面会话暂不可达。可选择「新建会话」使用 CLI 实时问答。')
      : cliReady
      ? '指定模型时使用 AGY CLI，所选模型与推理档位取自当前 CLI 账号。'
      : AGY_CLI_STATUS[models?.cliStatus] || '正在读取 AGY CLI 模型。';

    if ($('dispatchAgentSelect').value !== 'agy') return;
    modelPicker.disabled = desktopSession || !cliReady;
    if (modelPicker.disabled) modelPicker.value = '';
    const canSend = desktopSession ? conn.connected : cliReady;
    $('sendDispatchBtn').disabled = !canSend;
    const sendsToCli = cliSession || !selectedSession;
    $('sendDispatchBtn').textContent = sendsToCli
      ? '发送给 AGY CLI（实时执行）'
      : (conn.connected ? '发送到 AGY 桌面会话' : 'AGY 桌面未连接');
    $('dispatchPromptLabel').textContent = '提示词内容';
  }

  async function loadHealth() {
    state.health = await api('/api/health');
    syncDispatchViewForAgent();
  }

  function syncDispatchViewForAgent() {
    const agent = $('dispatchAgentSelect').value;
    const isCodex = agent === 'codex';
    const isAgy = agent === 'agy';
    const isDsh = agent === 'deepseek';
    const dshDesktop = isDsh && $('dshDeliverySelect').value === 'desktop';
    const dshConnected = state.health?.deepseekDesktop?.connected;
    const agyConnected = state.health?.agyConnection?.connected || state.modelsByAgent.agy?.cliStatus === 'available';

    $('dispatchHeading').textContent = !isCodex && !isAgy
      ? 'DeepSeek Harness 调度'
      : isCodex
      ? 'Codex 直接调度与会话控制'
      : agyConnected
      ? 'Antigravity (AGY) 活跃会话与直接调度'
      : 'Antigravity (AGY) 会话参考与收件箱派发';
    $('dispatchModelLabel').textContent = '选择模型';
    $('dispatchSessionLabel').textContent = isAgy
      ? 'AGY 会话（新建或向已有对话发送）'
      : `${labelOf(AGENT_LABELS, agent)} 会话（新建或续聊）`;
    $('dispatchReasoningWrap').classList.toggle('hidden', !isCodex);
    $('codexSessionWrap').classList.remove('hidden');
    $('codexModeRow').classList.toggle('hidden', isAgy);
    $('codexFastModeWrap').classList.toggle('hidden', !isCodex);
    updateCodexQueueVisibility();
    $('sandboxHelpNote').classList.toggle('hidden', !isCodex);
    $('agyReadonlySessionsBox').classList.toggle('hidden', !isAgy);
    $('dshDeliveryWrap').classList.toggle('hidden', !isDsh);
    $('dshDeliveryHint').textContent = dshDesktop ? (dshConnected ? '桌面已连接。消息会进入 DSH 工作区里的选定会话。' :
      '桌面未连接。请启用 DSH 的 AgentsManager 插件，或明确选择后台模式。') : '后台会话在 AgentsManager 中运行和回看。';

    if (!isAgy) {
      $('dispatchModelSelect').disabled = false;
      $('sendDispatchBtn').disabled = dshDesktop && !dshConnected;
      $('dispatchPromptLabel').textContent = '提示词内容';
      $('sendDispatchBtn').textContent = isDsh ? (dshDesktop ? '发送到 DSH 桌面' : '在 DeepSeek 后台执行') :
        `发送给 ${labelOf(AGENT_LABELS, agent)}（实时执行）`;
    } else {
      renderAgyConnectionStatus();
    }
  }

  function updateCodexQueueVisibility() {
    const canQueue = $('dispatchAgentSelect').value === 'codex' && $('dispatchModeSelect').value === 'ask' &&
      Boolean($('dispatchSessionSelect').value);
    $('codexQueueWrap').classList.toggle('hidden', !canQueue);
    if (!canQueue) $('codexQueueCheckbox').checked = false;
  }

  function renderAgyReadonlySessions(sessions) {
    const box = $('agyReadonlySessionsList');
    if (!sessions || sessions.length === 0) {
      box.replaceChildren(
        el('div', {
          className: 'compact-item',
          textContent: '当前项目下暂无活跃 AGY 会话。',
        })
      );
      return;
    }

    const items = sessions.map((s) => {
      const archTag = s.archived ? ' [已归档]' : '';
      const projTag = s.projectName ? `[${s.projectName}] ` : '';
      return el(
        'button',
        {
          type: 'button',
          className: 'compact-item',
          style: 'width:100%; cursor:pointer; text-align:left;',
          onClick: () => {
            $('dispatchSessionSelect').value = s.sessionId;
            renderAgyConnectionStatus();
            showToast(`已选中 AGY 会话：${s.title}`);
          },
        },
        [
          el('span', { className: 'compact-item-title', textContent: `${projTag}${s.title}${archTag}` }),
          el('span', {
            className: 'compact-item-meta',
            textContent: `${s.sessionId.slice(0, 8)} · ${formatTime(s.updatedAt)}`,
          }),
        ]
      );
    });
    box.replaceChildren(...items);
  }

  let sessionRequest = 0;
  let sessionScope;
  async function loadSessionsForDispatch() {
    const request = ++sessionRequest;
    const agent = $('dispatchAgentSelect').value;
    const desktop = agent === 'deepseek' && $('dshDeliverySelect').value === 'desktop';
    const projectPath = $('dispatchProjectSelect').value.trim();
    const includeArchived = $('includeArchivedCheckbox').checked;
    const agentProjects = state.projectsByAgent[agent] || state.projects;
    const selectedProj = findProjectByPath(projectPath, agentProjects) || findProjectByPath(projectPath);
    const select = $('dispatchSessionSelect');
    const scope = JSON.stringify([agent, projectPath, desktop]);
    if (scope !== sessionScope) {
      sessionScope = scope;
      select.replaceChildren(el('option', { value: '', textContent: '+ 新建会话' }));
      updateProjectPathHints();
      if (agent === 'agy') renderAgyConnectionStatus();
    }

    const qs = new URLSearchParams({ agent, limit: '60' });
    if (desktop) qs.set('desktop', 'true');
    if (projectPath) qs.set('projectPath', projectPath);
    if (includeArchived) qs.set('includeArchived', 'true');
    if (agent === 'agy' && selectedProj?.agyProjectId) {
      qs.set('projectId', selectedProj.agyProjectId);
    }

    const data = await api(`/api/sessions?${qs.toString()}`);
    if (request !== sessionRequest) return;
    const sessions = data.sessions || [];

    const previous = select.value;
    const nodes = [el('option', { value: '', textContent: '+ 新建会话' })];

    for (const s of sessions) {
      const pName = s.projectName || projectDisplayName(s.projectPath);
      const projTag = !projectPath && pName && pName !== '全局' ? `[${pName}] ` : '';
      const archTag = s.archived ? ' [已归档]' : '';
      const cliTag = s.source === 'agy_cli' ? '[CLI] ' : '';
      const unavailable = agent === 'deepseek' && Boolean(s.projectPath) && s.projectAvailable === false;
      const desktopOnly = agent === 'deepseek' && s.requiresDesktop;
      const shortId = (agent === 'deepseek' ? s.sessionId.replace(/^session-/, '') : s.sessionId).slice(0, 8);
      const detail = unavailable ? ' [目录不可用]' : desktopOnly ? ' [需在 DSH 桌面续聊]' : '';
      const label = `${cliTag}${projTag}${s.title || s.sessionId}${archTag}${detail} (${shortId})`;
      const option = el('option', { value: s.sessionId, textContent: label, disabled: unavailable || desktopOnly || undefined });
      option.dataset.source = s.source || '';
      option.dataset.projectPath = s.projectPath || '';
      nodes.push(option);
    }
    select.replaceChildren(...nodes);
    if (previous && nodes.some((option) => option.value === previous && !option.disabled)) {
      select.value = previous;
    }

    updateProjectPathHints();
    updateCodexQueueVisibility();

    if (agent === 'agy') {
      renderAgyReadonlySessions(sessions);
      renderAgyConnectionStatus();
    }
  }

  // ---------- 2. 工作流审批台 ----------

  function renderWorkflowList() {
    const list = $('workflowList');
    if (state.workflows.length === 0) {
      list.replaceChildren(el('div', { className: 'empty-state', textContent: '暂无工作流，请点击右上角“+ 新建计划”。' }));
      return;
    }
    const items = state.workflows.map((wf) =>
      el(
        'button',
        {
          type: 'button',
          className: `list-item${wf.id === state.selectedWorkflowId ? ' selected' : ''}`,
          onClick: () => selectWorkflow(wf.id),
        },
        [
          el('div', { className: 'list-item-head' }, [
            el('span', { className: 'list-item-title', textContent: wf.title }),
            el('span', {
              className: `status-badge status-${wf.status}`,
              textContent: labelOf(STAGE_LABELS, wf.status),
            }),
          ]),
          el('div', {
            className: 'list-item-meta',
            textContent: `${projectDisplayName(wf.projectPath)} · ${formatTime(wf.updatedAt)}`,
          }),
        ]
      )
    );
    list.replaceChildren(...items);
  }

  function syncApprovalReasoningVisibility() {
    const exec = $('approvalExecutorSelect').value;
    $('approvalReasoningWrap').classList.toggle('hidden', exec !== 'codex');
  }

  function renderWorkflowDetail() {
    const detail = state.workflowDetail;
    if (!detail || !detail.workflow) {
      $('workflowEmptyState').classList.remove('hidden');
      $('workflowDetailContent').classList.add('hidden');
      return;
    }

    $('workflowEmptyState').classList.add('hidden');
    $('workflowDetailContent').classList.remove('hidden');

    const wf = detail.workflow;
    $('wfDetailTitle').textContent = wf.title;
    $('wfDetailMeta').textContent =
      `项目：${projectDisplayName(wf.projectPath)} (${wf.projectPath}) · ${wf.id} · 更新于 ${formatTime(wf.updatedAt)}`;
    const statusEl = $('wfDetailStatus');
    statusEl.textContent = labelOf(STAGE_LABELS, wf.status);
    statusEl.className = `status-badge status-${wf.status}`;

    const activeIdx = WORKFLOW_STAGES.indexOf(wf.status);
    const chips = WORKFLOW_STAGES.map((stage, idx) => {
      const cls =
        idx < activeIdx
          ? 'step-chip done'
          : idx === activeIdx
          ? 'step-chip active'
          : 'step-chip';
      return el('span', { className: cls, textContent: labelOf(STAGE_LABELS, stage) });
    });
    $('wfStepper').replaceChildren(...chips);

    const actions = [];
    if (['drafting', 'revising', 'awaiting_approval'].includes(wf.status)) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: '发起 Codex 只读审阅 (read-only)',
          onClick: () => runWorkflowReview(wf.id),
        })
      );
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-sm',
          textContent: '提交修订后计划',
          onClick: () => {
            $('reviseContentInput').value =
              detail.revisedArtifact?.content || detail.planArtifact?.content || '';
            $('revisePlanForm').classList.toggle('hidden');
          },
        })
      );
    }
    actions.push(
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        textContent: '刷新详情',
        onClick: () => selectWorkflow(wf.id),
      })
    );
    $('wfActionBar').replaceChildren(...actions);

    const approvalForm = $('approvalForm');
    if (wf.status === 'awaiting_approval') {
      approvalForm.classList.remove('hidden');
      const reportForAdv = detail.quotaReport || state.quota;
      const adv = reportForAdv?.advisory;
      const rec = wf.recommendedExecutor || adv?.recommendedExecutor || 'codex';
      $('approvalRecBadge').textContent = `建议执行方：${labelOf(AGENT_LABELS, rec)}`;
      $('approvalRecBadge').className = `status-badge status-${adv?.level || 'ok'}`;
      $('approvalAdvisoryText').textContent = formatChineseAdvisory(reportForAdv);
      $('approvalExecutorSelect').value = rec;
      populateModelSelect($('approvalModelSelect'), $('approvalReasoningSelect'), rec);
      syncApprovalReasoningVisibility();
    } else {
      approvalForm.classList.add('hidden');
    }

    $('wfPlanInfo').textContent = detail.planArtifact ? detail.planArtifact.id : '';
    $('wfPlanViewer').textContent = detail.planArtifact ? detail.planArtifact.content : '（暂无）';

    $('wfReviewInfo').textContent = detail.reviewArtifact ? detail.reviewArtifact.id : '';
    $('wfReviewViewer').textContent = detail.reviewArtifact
      ? detail.reviewArtifact.content
      : '（尚未发起审阅）';

    $('wfRevisedInfo').textContent = detail.revisedArtifact ? detail.revisedArtifact.id : '';
    $('wfRevisedViewer').textContent = detail.revisedArtifact
      ? detail.revisedArtifact.content
      : '（尚未提交修订）';

    const runBox = $('wfRunSection');
    if (detail.executionRun) {
      runBox.classList.remove('hidden');
      const run = detail.executionRun;
      $('wfRunStatus').textContent = `${labelOf(AGENT_LABELS, run.agent)} · ${run.sandbox} · ${labelOf(RUN_STATUS_LABELS, run.status)}`;
      $('wfRunStatus').className = `status-badge status-${run.status}`;
      $('wfRunOutput').textContent =
        run.outputText ||
        run.errorMessage ||
        (run.status === 'inbox_pending'
          ? '已进入 AGY 收件箱队列。当前 Antigravity 会话可通过 MCP 工具 hub_complete_inbox_run 认领并回填，也可直接在下方手动提交结果。'
          : '（正在执行中...）');

      const inboxForm = $('wfInboxCompleteForm');
      if (run.agent === 'agy' && run.status === 'inbox_pending') {
        inboxForm.classList.remove('hidden');
      } else {
        inboxForm.classList.add('hidden');
      }
    } else {
      runBox.classList.add('hidden');
    }
  }

  async function loadWorkflows() {
    const data = await api('/api/workflows');
    state.workflows = data.workflows || [];
    renderWorkflowList();
    if (state.selectedWorkflowId) {
      await selectWorkflow(state.selectedWorkflowId);
    }
  }

  async function selectWorkflow(id) {
    state.selectedWorkflowId = id;
    renderWorkflowList();
    state.workflowDetail = await api(`/api/workflows/${encodeURIComponent(id)}`);
    $('revisePlanForm').classList.add('hidden');
    renderWorkflowDetail();
  }

  async function runWorkflowReview(wfId) {
    try {
      showToast('正在以只读沙箱调用 Codex 审阅计划...');
      await api(`/api/workflows/${encodeURIComponent(wfId)}/review`, {
        method: 'POST',
        body: {
          model: $('dispatchModelSelect').value || undefined,
          reasoningEffort: $('dispatchReasoningSelect').value || undefined,
        },
      });
      showToast('Codex 只读审阅已完成。');
      await Promise.allSettled([loadWorkflows(), loadQuota(), loadArtifacts(), loadRuns()]);
    } catch (err) {
      showToast(`审阅失败：${err.message}`);
      await loadWorkflows().catch(() => {});
    }
  }

  // ---------- 3. 统一调度控制台与 SSE 流式输出 ----------

  function syncSandboxControlWithMode() {
    const mode = $('dispatchModeSelect').value;
    const sandboxEl = $('dispatchSandboxSelect');
    if (mode === 'review') {
      sandboxEl.value = 'read-only';
      sandboxEl.disabled = true;
    } else {
      sandboxEl.disabled = false;
      if (mode === 'execute') sandboxEl.value = 'workspace-write';
    }
  }

  function closeActiveStream() {
    if (state.activeEventSource) {
      state.activeEventSource.close();
      state.activeEventSource = null;
    }
  }

  function formatStreamEvent(evt) {
    if (evt.type === 'codex_event' && evt.event) {
      const inner = evt.event;
      if (inner.type === 'item.completed' && inner.item && inner.item.text) {
        return `[${inner.item.type}] ${inner.item.text}`;
      }
      return `[codex:${inner.type || '事件'}] ${JSON.stringify(inner)}`;
    }
    if (evt.type === 'stdout' || evt.type === 'stderr') {
      return `[${evt.type}] ${evt.text}`;
    }
    if (evt.type === 'inbox_pending') {
      return '[AGY 收件箱] 任务已入队，可在当前 Antigravity 会话通过 hub_list_inbox / hub_complete_inbox_run 认领并完成。';
    }
    if (evt.type === 'run_finished') {
      const parts = [`[执行结束] 状态=${labelOf(RUN_STATUS_LABELS, evt.status)}`];
      if (evt.sessionId) parts.push(`会话=${evt.sessionId}`);
      if (evt.errorMessage) parts.push(`错误=${evt.errorMessage}`);
      if (evt.outputText) parts.push(`\n--- 输出正文 ---\n${evt.outputText}`);
      return parts.join(' ');
    }
    return `[${evt.type || '事件'}] ${JSON.stringify(evt)}`;
  }

  function attachRunStream(runId) {
    closeActiveStream();
    state.activeRunId = runId;
    const outputEl = $('dispatchStreamOutput');
    outputEl.textContent = `正在监听任务 ${runId} 的实时输出...\n`;
    $('activeRunBadge').textContent = labelOf(RUN_STATUS_LABELS, 'running');
    $('activeRunBadge').className = 'status-badge status-running';
    $('cancelRunBtn').classList.remove('hidden');

    const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
    state.activeEventSource = es;

    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data);
        outputEl.textContent += `${formatStreamEvent(parsed)}\n`;
        outputEl.scrollTop = outputEl.scrollHeight;

        if (parsed.status) {
          $('activeRunBadge').textContent = labelOf(RUN_STATUS_LABELS, parsed.status);
          $('activeRunBadge').className = `status-badge status-${parsed.status}`;
        }

        if (parsed.type === 'run_finished') {
          closeActiveStream();
          if (parsed.status !== 'inbox_pending') {
            $('cancelRunBtn').classList.add('hidden');
            state.activeRunId = null;
          }
          Promise.allSettled([loadHealth(), loadRuns(), loadArtifacts(), loadQuota(), loadSessionsForDispatch()]);
        }
      } catch {
        // 忽略单条解析异常
      }
    };

    es.onerror = () => {
      closeActiveStream();
      loadRuns().catch(() => {});
    };
  }

  function renderRunsList() {
    const list = $('runsList');
    if (state.runs.length === 0) {
      list.replaceChildren(el('div', { className: 'empty-state', textContent: '暂无运行记录。' }));
      return;
    }

    const items = state.runs.map((run) => {
      const modelParts = [];
      if (run.meta?.model) modelParts.push(run.meta.model);
      if (run.meta?.reasoningEffort) modelParts.push(run.meta.reasoningEffort);
      if (run.meta?.fastMode) modelParts.push('极速');
      const modelTag = modelParts.length > 0 ? ` · ${modelParts.join('/')}` : '';
      const children = [
        el('div', { className: 'list-item-head' }, [
          el('span', {
            className: 'list-item-title',
            textContent: `${labelOf(AGENT_LABELS, run.agent)} · ${labelOf(MODE_LABELS, run.mode)}${modelTag} (${run.sandbox})`,
          }),
          el('span', {
            className: `status-badge status-${run.status}`,
            textContent: run.agent === 'deepseek' && run.status === 'succeeded' && run.meta?.delivery !== 'deepseek_desktop'
              ? '后台已完成' : labelOf(RUN_STATUS_LABELS, run.status),
          }),
        ]),
        el('div', {
          className: 'list-item-meta',
          textContent: `${projectDisplayName(run.projectPath)} · ${run.id} · ${formatTime(run.startedAt)}`,
        }),
        el('div', {
          className: 'list-item-meta',
          textContent: (run.prompt || '').slice(0, 110),
        }),
      ];

      const dshBusy = run.agent === 'deepseek' && run.status === 'failed' &&
        (run.meta?.errorCode === 'DSH_SESSION_BUSY' || /already owned by an active write handle/i.test(run.errorMessage || ''));
      const dshUnsupported = run.agent === 'deepseek' && run.status === 'failed' && run.meta?.errorCode === 'DSH_PRESET_UNAVAILABLE';
      if (run.status === 'failed' && run.errorMessage) {
        children.push(el('div', { className: 'list-item-meta', textContent: dshBusy ?
          '原会话正由 DSH 打开。可另开同项目会话。' : run.errorMessage.slice(0, 200) }));
      }
      if ((dshBusy || dshUnsupported) && run.sessionId) {
        const retryInDesktop = Boolean(state.health?.deepseekDesktop?.connected);
        children.push(el('button', {
          type: 'button', className: 'btn btn-secondary btn-sm', textContent: retryInDesktop ?
            '在同项目新建 DSH 桌面会话并重发' : '在同项目另开后台会话并重发',
          onClick: async (event) => {
            event.stopPropagation();
            const button = event.currentTarget;
            button.disabled = true;
            try {
              const { sessions } = await api('/api/sessions?agent=deepseek&limit=200');
              const session = sessions.find((entry) => entry.sessionId === run.sessionId);
              const projectPath = session?.projectPath || run.projectPath;
              if (!projectPath || session?.projectAvailable === false) throw new Error('原会话的项目不可用，请选择目录后重新发送。');
              const result = await api('/api/dispatch', { method: 'POST', body: {
                agent: 'deepseek', projectPath, mode: run.mode, sandbox: run.sandbox,
                model: run.meta?.model || undefined, prompt: run.prompt, async: true, deepseekDesktop: retryInDesktop,
              } });
              attachRunStream(result.run.id);
              await loadRuns();
            } catch (error) {
              showToast(error.message);
            } finally {
              button.disabled = false;
            }
          },
        }));
      }

      if (run.agent === 'agy' && run.status === 'inbox_pending') {
        children.push(
          el('div', { className: 'form-actions', style: 'margin-top:6px;' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              textContent: '回填完成结果',
              onClick: async (e) => {
                e.stopPropagation();
                const text = window.prompt('请输入该 AGY 收件箱任务的执行结果：');
                if (text === null) return;
                await api(`/api/runs/${encodeURIComponent(run.id)}/complete`, {
                  method: 'POST',
                  body: { outputText: text },
                });
                showToast('AGY 收件箱任务已标记完成。');
                await Promise.allSettled([loadRuns(), loadWorkflows(), loadArtifacts()]);
              },
            }),
          ])
        );
      }

      return el(
        'div',
        {
          className: 'list-item',
          onClick: () => {
            $('activeRunBadge').textContent = `${labelOf(AGENT_LABELS, run.agent)} · ${labelOf(RUN_STATUS_LABELS, run.status)}`;
            $('activeRunBadge').className = `status-badge status-${run.status}`;
            $('dispatchStreamOutput').textContent =
              run.outputText || run.errorMessage || `提示词：\n${run.prompt}`;
          },
        },
        children
      );
    });

    list.replaceChildren(...items);
  }

  async function loadRuns() {
    const data = await api('/api/runs?limit=50');
    state.runs = data.runs || [];
    renderRunsList();
  }

  // ---------- 4. 共享产物缓存 ----------

  function renderArtifactList() {
    const list = $('artifactList');
    if (state.artifacts.length === 0) {
      list.replaceChildren(el('div', { className: 'empty-state', textContent: '未检索到匹配的共享产物。' }));
      return;
    }

    const items = state.artifacts.map((art) =>
      el(
        'button',
        {
          type: 'button',
          className: `list-item${state.selectedArtifact?.id === art.id ? ' selected' : ''}`,
          onClick: () => selectArtifact(art.id),
        },
        [
          el('div', { className: 'list-item-head' }, [
            el('span', { className: 'list-item-title', textContent: art.title }),
            el('span', {
              className: 'status-badge',
              textContent: `${labelOf(AGENT_LABELS, art.authorAgent)} · ${labelOf(KIND_LABELS, art.kind)}`,
            }),
          ]),
          el('div', {
            className: 'list-item-meta',
            textContent: `${projectDisplayName(art.projectPath)} · ${art.id} · ${formatTime(art.createdAt)}`,
          }),
        ]
      )
    );
    list.replaceChildren(...items);
  }

  async function selectArtifact(id) {
    const data = await api(`/api/artifacts/${encodeURIComponent(id)}`);
    state.selectedArtifact = data.artifact;
    renderArtifactList();
    $('artifactEmptyState').classList.add('hidden');
    $('artifactReader').classList.remove('hidden');
    $('artReaderTitle').textContent = state.selectedArtifact.title;
    $('artReaderMeta').textContent =
      `${state.selectedArtifact.id} · 作者：${labelOf(AGENT_LABELS, state.selectedArtifact.authorAgent)} · 类型：${labelOf(KIND_LABELS, state.selectedArtifact.kind)} · 项目：${projectDisplayName(state.selectedArtifact.projectPath)} · ${formatTime(state.selectedArtifact.createdAt)}`;
    $('artReaderContent').textContent = state.selectedArtifact.content;
  }

  async function loadArtifacts() {
    const qs = new URLSearchParams({ limit: '100' });
    const q = $('artSearchQuery').value.trim();
    const author = $('artFilterAuthor').value;
    const kind = $('artFilterKind').value;
    if (q) qs.set('query', q);
    if (author) qs.set('authorAgent', author);
    if (kind) qs.set('kind', kind);

    const data = await api(`/api/artifacts?${qs.toString()}`);
    state.artifacts = data.artifacts || [];
    renderArtifactList();
  }

  // ---------- 主题切换（默认浅色，支持浅色 / 暗色可选） ----------

  function applyTheme(theme) {
    const normalized = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', normalized);
    localStorage.setItem('agents-manager-theme', normalized);
    $('themeLightBtn').classList.toggle('active', normalized === 'light');
    $('themeDarkBtn').classList.toggle('active', normalized === 'dark');
  }

  function initTheme() {
    const saved = localStorage.getItem('agents-manager-theme') || 'light';
    applyTheme(saved);
    $('themeLightBtn').addEventListener('click', () => applyTheme('light'));
    $('themeDarkBtn').addEventListener('click', () => applyTheme('dark'));
  }

  // ---------- 事件绑定 ----------

  function initTabs() {
    const buttons = document.querySelectorAll('.tab');
    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-tab');
        buttons.forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.tab-panel').forEach((panel) => {
          panel.classList.toggle('active', panel.id === `tab-${target}`);
        });
      });
    });
  }

  function bindEvents() {
    $('refreshAllBtn').addEventListener('click', () => refreshAll());

    // AGY 顶部快捷标定与日志展开
    $('toggleAgyCalLogBtn').addEventListener('click', () => {
      const drawer = $('agyCalLogDrawer');
      drawer.classList.toggle('hidden');
      if (!drawer.classList.contains('hidden')) {
        loadAgyCalibrations().catch(() => {});
      }
    });

    $('agyCalibrateForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw5 = $('agyCal5hInput').value.trim();
      const raw7 = $('agyCal7dInput').value.trim();
      if (raw5 === '' && raw7 === '') {
        showToast('请输入 AGY 当前 5h 或 7d 剩余百分比');
        return;
      }
      try {
        await api('/api/quota/calibrate', {
          method: 'POST',
          body: {
            fiveHourRemainingPct: raw5 !== '' ? Number(raw5) : null,
            weeklyRemainingPct: raw7 !== '' ? Number(raw7) : null,
            note: '顶部快捷标定',
          },
        });
        $('agyCal5hInput').value = '';
        $('agyCal7dInput').value = '';
        await Promise.allSettled([loadQuota(), loadAgyCalibrations()]);
        showToast('已记录 AGY 额度标定并更新本地估算模型。');
      } catch (err) {
        showToast(`标定失败：${err.message}`);
      }
    });

    // 新增项目弹窗
    const addProjDialog = $('addProjectDialog');
    $('openAddProjectBtn').addEventListener('click', () => addProjDialog.showModal());
    $('closeAddProjectBtn').addEventListener('click', () => addProjDialog.close());
    $('addProjectForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/projects', {
          method: 'POST',
          body: {
            name: $('newProjNameInput').value.trim(),
            path: $('newProjPathInput').value.trim(),
          },
        });
        $('addProjectForm').reset();
        addProjDialog.close();
        await loadProjects();
        await loadSessionsForDispatch().catch(() => {});
        showToast('项目已保存。');
      } catch (err) {
        showToast(`保存项目失败：${err.message}`);
      }
    });

    // 配额设置弹窗
    const dialog = $('quotaSettingsDialog');
    $('openQuotaSettingsBtn').addEventListener('click', () => {
      populateQuotaSettingsForm('codex');
      dialog.showModal();
    });
    $('closeQuotaModalBtn').addEventListener('click', () => dialog.close());
    $('qsAgentSelect').addEventListener('change', (e) => populateQuotaSettingsForm(e.target.value));

    $('clearOverrideBtn').addEventListener('click', async () => {
      const agent = $('qsAgentSelect').value;
      await api('/api/quota/settings', {
        method: 'POST',
        body: { agent, manualOverride: null },
      });
      await loadQuota();
      populateQuotaSettingsForm(agent);
      showToast(`已清除 ${labelOf(AGENT_LABELS, agent)} 的手动配额覆盖。`);
    });

    $('quotaSettingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const agent = $('qsAgentSelect').value;
      const warnThresholdPct = Number($('qsWarnThreshold').value || 15);
      const fiveHourLimit = $('qsFiveHourLimit').value ? Number($('qsFiveHourLimit').value) : null;
      const weeklyLimit = $('qsWeeklyLimit').value ? Number($('qsWeeklyLimit').value) : null;
      const ov5 = $('qsOverride5h').value !== '' ? Number($('qsOverride5h').value) : null;
      const ov7 = $('qsOverride7d').value !== '' ? Number($('qsOverride7d').value) : null;
      const manualOverride =
        ov5 !== null || ov7 !== null
          ? {
              ...(ov5 !== null ? { fiveHourRemainingPct: ov5 } : {}),
              ...(ov7 !== null ? { weeklyRemainingPct: ov7 } : {}),
            }
          : null;

      await api('/api/quota/settings', {
        method: 'POST',
        body: { agent, warnThresholdPct, fiveHourLimit, weeklyLimit, manualOverride },
      });
      await loadQuota();
      dialog.close();
      showToast(`已保存 ${labelOf(AGENT_LABELS, agent)} 的配额设置。`);
    });

    // 工作流表单
    $('wfProjectSelect').addEventListener('change', updateProjectPathHints);
    $('toggleNewWfBtn').addEventListener('click', () => $('newWorkflowForm').classList.toggle('hidden'));
    $('cancelNewWfBtn').addEventListener('click', () => $('newWorkflowForm').classList.add('hidden'));

    $('newWorkflowForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/workflows', {
          method: 'POST',
          body: {
            projectPath: $('wfProjectSelect').value,
            title: $('wfTitleInput').value.trim(),
            planContent: $('wfPlanInput').value,
          },
        });
        $('newWorkflowForm').reset();
        renderAllProjectSelectors();
        $('newWorkflowForm').classList.add('hidden');
        showToast('已创建计划工作流。');
        await Promise.allSettled([loadProjects(), loadWorkflows(), loadArtifacts()]);
        await selectWorkflow(res.workflow.id);
      } catch (err) {
        showToast(`创建工作流失败：${err.message}`);
      }
    });

    $('cancelReviseBtn').addEventListener('click', () => $('revisePlanForm').classList.add('hidden'));
    $('revisePlanForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedWorkflowId) return;
      try {
        await api(`/api/workflows/${encodeURIComponent(state.selectedWorkflowId)}/revise`, {
          method: 'POST',
          body: { revisedContent: $('reviseContentInput').value },
        });
        $('revisePlanForm').classList.add('hidden');
        showToast('已提交修订计划，进入待用户审批状态。');
        await Promise.allSettled([loadWorkflows(), loadQuota(), loadArtifacts()]);
      } catch (err) {
        showToast(`提交修订失败：${err.message}`);
      }
    });

    $('approvalExecutorSelect').addEventListener('change', (e) => {
      populateModelSelect($('approvalModelSelect'), $('approvalReasoningSelect'), e.target.value);
      syncApprovalReasoningVisibility();
    });
    $('approvalModelSelect').addEventListener('change', (e) => {
      if ($('approvalExecutorSelect').value === 'codex') {
        populateReasoningSelect($('approvalReasoningSelect'), 'codex', e.target.value);
      }
    });

    $('approvalForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedWorkflowId) return;
      try {
        const executor = $('approvalExecutorSelect').value;
        showToast('正在按您的确认派发执行任务...');
        await api(`/api/workflows/${encodeURIComponent(state.selectedWorkflowId)}/approve`, {
          method: 'POST',
          body: {
            executor,
            model: $('approvalModelSelect').value || undefined,
            reasoningEffort:
              executor === 'codex' ? $('approvalReasoningSelect').value || undefined : undefined,
            sandbox: $('approvalSandboxSelect').value,
            note: $('approvalNoteInput').value.trim(),
          },
        });
        $('approvalNoteInput').value = '';
        showToast('执行任务已派发。');
        await Promise.allSettled([loadWorkflows(), loadRuns(), loadArtifacts(), loadQuota()]);
      } catch (err) {
        showToast(`执行失败：${err.message}`);
      }
    });

    $('rejectToReviseBtn').addEventListener('click', async () => {
      if (!state.selectedWorkflowId) return;
      await api(`/api/workflows/${encodeURIComponent(state.selectedWorkflowId)}/reject`, {
        method: 'POST',
        body: { note: $('approvalNoteInput').value.trim() || '用户已打回修订' },
      });
      showToast('已将该工作流打回至修订阶段。');
      await loadWorkflows();
    });

    $('wfInboxCompleteForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const runId = state.workflowDetail?.executionRun?.id;
      if (!runId) return;
      await api(`/api/runs/${encodeURIComponent(runId)}/complete`, {
        method: 'POST',
        body: { outputText: $('wfInboxOutputInput').value },
      });
      $('wfInboxOutputInput').value = '';
      showToast('AGY 执行结果已提交，工作流已完成。');
      await Promise.allSettled([loadWorkflows(), loadRuns(), loadArtifacts()]);
    });

    // 统一调度控件（方案 A）
    const fastCheckbox = $('codexFastModeCheckbox');
    const savedFast = localStorage.getItem('agents-manager-codex-fast-mode');
    if (savedFast !== null) {
      fastCheckbox.checked = savedFast === '1';
    }
    fastCheckbox.addEventListener('change', () => {
      localStorage.setItem('agents-manager-codex-fast-mode', fastCheckbox.checked ? '1' : '0');
    });
    $('dispatchModeSelect').addEventListener('change', () => {
      syncSandboxControlWithMode();
      updateCodexQueueVisibility();
    });
    $('dispatchAgentSelect').addEventListener('change', async (e) => {
      const agent = e.target.value;
      syncDispatchViewForAgent();
      populateModelSelect($('dispatchModelSelect'), $('dispatchReasoningSelect'), agent);
      renderDispatchProjectSelect();
      await loadSessionsForDispatch().catch((err) => showToast(`加载会话失败：${err.message}`));
    });
    $('dispatchModelSelect').addEventListener('change', (e) => {
      if ($('dispatchAgentSelect').value === 'codex') {
        populateReasoningSelect($('dispatchReasoningSelect'), 'codex', e.target.value);
      } else {
        renderAgyConnectionStatus();
      }
    });
    $('dispatchProjectSelect').addEventListener('change', async () => {
      updateProjectPathHints();
      await loadSessionsForDispatch().catch((err) => showToast(`加载会话失败：${err.message}`));
    });
    $('dshDeliverySelect').addEventListener('change', () => {
      syncDispatchViewForAgent();
      renderDispatchProjectSelect();
      loadSessionsForDispatch().catch((err) => showToast(`加载 DSH 会话失败：${err.message}`));
    });
    $('dispatchSessionSelect').addEventListener('change', () => {
      updateProjectPathHints();
      updateCodexQueueVisibility();
      if ($('dispatchAgentSelect').value === 'agy') {
        renderAgyConnectionStatus();
      }
    });
    $('includeArchivedCheckbox').addEventListener('change', () => {
      loadSessionsForDispatch().catch((err) => showToast(`加载会话失败：${err.message}`));
    });
    $('reloadSessionsBtn').addEventListener('click', () => {
      loadSessionsForDispatch().catch((err) => showToast(`刷新会话失败：${err.message}`));
    });
    $('reloadAgySessionsBtn').addEventListener('click', () => {
      loadSessionsForDispatch().catch((err) => showToast(`刷新 AGY 会话失败：${err.message}`));
    });
    $('reloadRunsBtn').addEventListener('click', () => {
      loadRuns().catch((err) => showToast(`刷新记录失败：${err.message}`));
    });

    $('dispatchForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const agent = $('dispatchAgentSelect').value;
        const isCodex = agent === 'codex';
        const isAgy = agent === 'agy';
        const mode = isAgy ? 'ask' : $('dispatchModeSelect').value;
        const queuedCodex = isCodex && mode === 'ask' && !!$('dispatchSessionSelect').value && $('codexQueueCheckbox').checked;
        const sandbox = isAgy
          ? 'read-only'
          : mode === 'review'
          ? 'read-only'
          : $('dispatchSandboxSelect').value;
        const deepseekDesktop = agent === 'deepseek' && $('dshDeliverySelect').value === 'desktop';
        const projectPath = $('dispatchProjectSelect').value || (deepseekDesktop
          ? $('dispatchSessionSelect').selectedOptions[0]?.dataset.projectPath : undefined);
        const agentProjects = state.projectsByAgent[agent] || state.projects;
        const selectedProj = findProjectByPath(projectPath, agentProjects) || findProjectByPath(projectPath);

        const res = await api('/api/dispatch', {
          method: 'POST',
          body: {
            agent,
            projectPath,
            projectId: isAgy ? selectedProj?.agyProjectId : undefined,
            sessionId: $('dispatchSessionSelect').value || undefined,
            model: queuedCodex ? undefined : $('dispatchModelSelect').value || undefined,
            reasoningEffort: isCodex && !queuedCodex ? $('dispatchReasoningSelect').value || undefined : undefined,
            fastMode: isCodex && !queuedCodex ? $('codexFastModeCheckbox').checked : undefined,
            useSessionQueue: queuedCodex || undefined,
            mode,
            sandbox: queuedCodex ? undefined : sandbox,
            requireReply: isAgy,
            deepseekDesktop,
            prompt: $('dispatchPromptInput').value,
            async: true,
          },
        });
        attachRunStream(res.run.id);
        await loadRuns().catch(() => {});
      } catch (err) {
        showToast(`发送失败：${err.message}`);
      }
    });

    $('cancelRunBtn').addEventListener('click', async () => {
      if (!state.activeRunId) return;
      await api(`/api/runs/${encodeURIComponent(state.activeRunId)}/cancel`, { method: 'POST' });
      showToast('已发送取消任务请求。');
    });

    // 共享产物控件
    $('toggleNewArtifactBtn').addEventListener('click', () => $('newArtifactForm').classList.toggle('hidden'));
    $('cancelNewArtBtn').addEventListener('click', () => $('newArtifactForm').classList.add('hidden'));

    $('newArtifactForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const res = await api('/api/artifacts', {
        method: 'POST',
        body: {
          projectPath: $('artProjectSelect').value,
          authorAgent: $('artAuthorSelect').value,
          kind: $('artKindSelect').value,
          title: $('artTitleInput').value.trim(),
          content: $('artContentInput').value,
        },
      });
      $('newArtifactForm').reset();
      renderAllProjectSelectors();
      $('newArtifactForm').classList.add('hidden');
      await loadArtifacts();
      await selectArtifact(res.artifact.id);
      showToast('共享产物已保存。');
    });

    $('artifactFilterForm').addEventListener('submit', (e) => {
      e.preventDefault();
      loadArtifacts();
    });

    $('copyArtifactBtn').addEventListener('click', async () => {
      if (!state.selectedArtifact) return;
      await navigator.clipboard.writeText(state.selectedArtifact.content);
      showToast('产物内容已复制到剪贴板。');
    });
  }

  async function refreshAll() {
    const results = await Promise.allSettled([
      loadHealth(),
      loadQuota(),
      loadAgyCalibrations(),
      loadProjects(),
      loadAllModels(),
      loadWorkflows(),
      loadRuns(),
      loadArtifacts(),
    ]);
    await loadSessionsForDispatch().catch((err) => showToast(`加载会话失败：${err.message}`));

    const firstFailed = results.find((r) => r.status === 'rejected');
    if (firstFailed) {
      showToast(`部分数据加载失败：${firstFailed.reason?.message || '请确认已重启新版服务'}`);
    }
  }

  initTheme();
  initTabs();
  syncSandboxControlWithMode();
  syncDispatchViewForAgent();
  bindEvents();
  refreshAll();

  // 每 30 秒后台刷新配额
  setInterval(() => {
    loadQuota().catch(() => {});
  }, 30000);
})();

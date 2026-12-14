'use strict';

(function () {
  const DEFAULT_SPEC_PREFIX = '使用本地的AgentsManager工具，阅读其使用文档以执行spec。';
  const SPEC_PREFIX_RE = /^使用本地的[^\n]*AgentsManager工具，阅读其使用文档以执行spec。/;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function getSpecPrefix() {
    const appRoot = state.health?.appRoot;
    if (appRoot && String(appRoot).trim()) {
      return `使用本地的${String(appRoot).trim()}工具，阅读其使用文档以执行spec。`;
    }
    return DEFAULT_SPEC_PREFIX;
  }

  function updateSpecPrefixUi() {
    const prefix = getSpecPrefix();
    const preview = $('specPrefixPreview');
    if (preview) {
      preview.replaceChildren(
        el('strong', { textContent: '已启用 Spec 前缀：' }),
        document.createTextNode(prefix)
      );
    }
    const btn = $('specModeToggleBtn');
    if (btn) {
      btn.setAttribute('title', `开启后自动在提示词开头加上：${prefix}`);
    }
  }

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
    running: '思考中...',
    succeeded: '已完成',
    failed: '已失败',
    cancelled: '已取消',
    inbox_pending: '待 AGY 处理',
  };

  const MODE_LABELS = {
    ask: '直接提问',
    review: '只读审阅',
    execute: '执行改动',
  };

  const KIND_LABELS = {
    plan: '初始计划',
    review: '审阅意见',
    revised_plan: '修订计划',
    execution_result: '执行结果',
    note: '笔记',
  };

  const LEVEL_LABELS = {
    ok: '正常',
    warning: '低配额',
    critical: '已耗尽',
  };

  const AGENT_LABELS = {
    codex: 'Codex',
    agy: 'Antigravity',
    deepseek: 'DeepSeek',
    user: '用户',
  };

  const REASONING_LABELS = {
    low: 'low（快速）',
    medium: 'medium（均衡）',
    high: 'high（深入）',
    xhigh: 'xhigh（极高）',
    max: 'max（最大）',
    ultra: 'ultra（极限）',
  };

  const state = {
    health: null,
    quota: null,
    projects: [],
    projectsByAgent: { codex: [], agy: [], deepseek: [] },
    sessionsByAgent: { codex: [], agy: [], deepseek: [] },
    modelsByAgent: {},
    workflows: [],
    selectedWorkflowId: null,
    workflowDetail: null,
    runs: [],
    artifacts: [],
    selectedArtifact: null,
    expandedProjects: new Set(),
    sidebarClient: localStorage.getItem('agents-manager-sidebar-client') || 'codex',
    deepseekDesktopSync: false,
    sessionHistoryCache: new Map(), // `${agent}:${sessionId}` -> { loading, messages, truncated, totalParsed, source, error }
    selectedProjectPath: '',
    selectedSessionId: '',
    selectedSessionAgent: '',
    selectedSessionTitle: '',
    viewMode: 'chat', // 'chat' | 'plan'
    specMode: false,
    activeRunId: null,
    activeEventSource: null,
    liveStreams: new Map(), // runId -> { text, trace[], notice, status, agent, model, prompt, startedAt }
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
      else if (key === 'dataset' && val && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (val !== undefined && val !== null) {
        node.setAttribute(key, String(val));
      }
    }
    for (const child of children) {
      if (child == null || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function svgEl(tag, attrs = {}, children = []) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child) node.appendChild(child);
    }
    return node;
  }

  // ---------- 各 Agent 专属代表 SVG 头像（纯 DOM 构建） ----------

  function createAgentAvatarSvg(agent, size = 34) {
    const key = String(agent || 'codex').toLowerCase();
    const uid = `av_${key}_${Math.random().toString(36).slice(2, 7)}`;

    if (key === 'agy') {
      // Antigravity: 蓝紫渐变圆 + 四芒星芒
      const grad = svgEl('linearGradient', { id: uid, x1: '0%', y1: '0%', x2: '100%', y2: '100%' }, [
        svgEl('stop', { offset: '0%', 'stop-color': '#6366f1' }),
        svgEl('stop', { offset: '55%', 'stop-color': '#7c3aed' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#38bdf8' }),
      ]);
      return svgEl('svg', { viewBox: '0 0 36 36', width: size, height: size, 'aria-hidden': 'true' }, [
        svgEl('defs', {}, [grad]),
        svgEl('circle', { cx: '18', cy: '18', r: '17', fill: `url(#${uid})` }),
        svgEl('path', {
          d: 'M18 7.5 C19.4 13.8 22.2 16.6 28.5 18 C22.2 19.4 19.4 22.2 18 28.5 C16.6 22.2 13.8 19.4 7.5 18 C13.8 16.6 16.6 13.8 18 7.5 Z',
          fill: '#ffffff',
        }),
      ]);
    }

    if (key === 'deepseek') {
      // DeepSeek: 蔚蓝圆 + 极简小鲸鱼剪影
      const grad = svgEl('linearGradient', { id: uid, x1: '0%', y1: '0%', x2: '100%', y2: '100%' }, [
        svgEl('stop', { offset: '0%', 'stop-color': '#0ea5e9' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#2563eb' }),
      ]);
      return svgEl('svg', { viewBox: '0 0 36 36', width: size, height: size, 'aria-hidden': 'true' }, [
        svgEl('defs', {}, [grad]),
        svgEl('circle', { cx: '18', cy: '18', r: '17', fill: `url(#${uid})` }),
        svgEl('path', {
          d: 'M9.5 21.5 C9.5 15.8 14 12.2 19.6 12.6 C23.6 12.9 26.2 15.4 26.8 18.8 C27.2 21.1 25.5 23.6 22 24.1 C18.2 24.7 14.3 24.4 11.4 22.8 C10.2 22.2 9.5 22.1 9.5 21.5 Z',
          fill: '#ffffff',
        }),
        svgEl('path', {
          d: 'M24.8 16.2 C26.6 14.5 28.4 14.3 29.2 15.6 C27.8 16.5 27.6 17.8 28.8 19.1 C27.1 19.5 25.5 18.7 24.8 17.2 Z',
          fill: '#ffffff',
        }),
        svgEl('circle', { cx: '14.5', cy: '17.8', r: '1.35', fill: '#0284c7' }),
      ]);
    }

    // Codex: 翡翠绿圆 + 六边形编织几何节点
    const grad = svgEl('linearGradient', { id: uid, x1: '0%', y1: '0%', x2: '100%', y2: '100%' }, [
      svgEl('stop', { offset: '0%', 'stop-color': '#10a37f' }),
      svgEl('stop', { offset: '100%', 'stop-color': '#15803d' }),
    ]);
    return svgEl('svg', { viewBox: '0 0 36 36', width: size, height: size, 'aria-hidden': 'true' }, [
      svgEl('defs', {}, [grad]),
      svgEl('circle', { cx: '18', cy: '18', r: '17', fill: `url(#${uid})` }),
      svgEl('polygon', {
        points: '18,9.2 25.6,13.6 25.6,22.4 18,26.8 10.4,22.4 10.4,13.6',
        fill: 'none',
        stroke: '#ffffff',
        'stroke-width': '2.1',
        'stroke-linejoin': 'round',
      }),
      svgEl('circle', { cx: '18', cy: '18', r: '3.2', fill: '#ffffff' }),
      svgEl('line', { x1: '18', y1: '9.2', x2: '18', y2: '14.8', stroke: '#ffffff', 'stroke-width': '1.8' }),
      svgEl('line', { x1: '25.6', y1: '22.4', x2: '20.8', y2: '19.6', stroke: '#ffffff', 'stroke-width': '1.8' }),
      svgEl('line', { x1: '10.4', y1: '22.4', x2: '15.2', y2: '19.6', stroke: '#ffffff', 'stroke-width': '1.8' }),
    ]);
  }

  function hydrateAvatarSlots() {
    document.querySelectorAll('.mini-avatar-slot[data-avatar]').forEach((slot) => {
      const agent = slot.getAttribute('data-avatar') || 'codex';
      slot.replaceChildren(createAgentAvatarSvg(agent, 16));
    });
  }

  // ---------- 安全纯 DOM Markdown 渲染器 ----------

  function appendInlineMarkdown(parent, text) {
    const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const token = match[0];
      if (token.startsWith('**') && token.endsWith('**')) {
        parent.appendChild(el('strong', { textContent: token.slice(2, -2) }));
      } else if (token.startsWith('`') && token.endsWith('`')) {
        parent.appendChild(el('code', { className: 'md-inline-code', textContent: token.slice(1, -1) }));
      } else if (token.startsWith('[')) {
        const lm = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
        if (lm) {
          parent.appendChild(
            el('a', { href: lm[2], target: '_blank', rel: 'noopener noreferrer', textContent: lm[1] })
          );
        } else {
          parent.appendChild(document.createTextNode(token));
        }
      }
      lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < text.length) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function renderMarkdownDom(markdownText) {
    const root = el('div', { className: 'md-content' });
    const raw = String(markdownText || '');
    if (!raw.trim()) return root;

    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      const fenceMatch = line.match(/^```([\w.+-]*)\s*$/);
      if (fenceMatch) {
        const lang = fenceMatch[1] || 'code';
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        i += 1;
        const codeText = codeLines.join('\n');
        const copyBtn = el('button', {
          type: 'button',
          className: 'link-btn',
          textContent: '复制',
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(codeText);
              showToast('代码已复制');
            } catch {
              showToast('复制失败');
            }
          },
        });
        root.appendChild(
          el('div', { className: 'md-code-block' }, [
            el('div', { className: 'md-code-head' }, [el('span', { textContent: lang }), copyBtn]),
            el('pre', { className: 'md-code-pre', textContent: codeText }),
          ])
        );
        continue;
      }

      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Headings
      const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
      if (hMatch) {
        const hEl = el(`h${hMatch[1].length}`);
        appendInlineMarkdown(hEl, hMatch[2].trim());
        root.appendChild(hEl);
        i += 1;
        continue;
      }

      // Blockquote
      if (line.startsWith('> ')) {
        const bqLines = [];
        while (i < lines.length && lines[i].startsWith('> ')) {
          bqLines.push(lines[i].slice(2));
          i += 1;
        }
        const bq = el('blockquote');
        appendInlineMarkdown(bq, bqLines.join('\n'));
        root.appendChild(bq);
        continue;
      }

      // Unordered list
      if (/^\s*[-*]\s+/.test(line)) {
        const ul = el('ul');
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const li = el('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*[-*]\s+/, ''));
          ul.appendChild(li);
          i += 1;
        }
        root.appendChild(ul);
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = el('ol');
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = el('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
          ol.appendChild(li);
          i += 1;
        }
        root.appendChild(ol);
        continue;
      }

      // Paragraph
      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^```/.test(lines[i]) &&
        !/^#{1,3}\s+/.test(lines[i]) &&
        !lines[i].startsWith('> ') &&
        !/^\s*[-*]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i += 1;
      }
      const p = el('p');
      appendInlineMarkdown(p, paraLines.join('\n'));
      root.appendChild(p);
    }

    return root;
  }

  // ---------- 工具方法 ----------

  let toastTimer = null;
  function showToast(msg) {
    const toast = $('toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), 3200);
  }

  function formatTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function formatDateTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function formatResetCountdown(iso) {
    if (!iso) return '';
    const diff = Date.parse(iso) - Date.now();
    if (Number.isNaN(diff)) return '';
    if (diff <= 0) return '已重置';
    const totalMins = Math.ceil(diff / 60000);
    const hrs = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    if (hrs > 0) return `${hrs}h${mins}m 重置`;
    return `${mins}m 重置`;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function findProjectByPath(projectPath, list = state.projects) {
    if (!projectPath) return null;
    const norm = String(projectPath).trim().toLowerCase();
    return (
      (list || []).find((p) => {
        if (p.path.toLowerCase() === norm) return true;
        if (Array.isArray(p.aliasPaths)) {
          return p.aliasPaths.some((a) => String(a).toLowerCase() === norm);
        }
        return false;
      }) || null
    );
  }

  function getClientProjects(agent) {
    const raw = state.projectsByAgent[agent] || [];
    if (agent === 'deepseek' && state.health?.deepseekDesktop?.connected) {
      const desktopOnly = raw.filter((p) => p.deepseekDesktop);
      if (desktopOnly.length > 0) return desktopOnly;
    }
    return raw;
  }

  function projectDisplayName(projectPath, agent = state.sidebarClient) {
    if (!projectPath) return '全部项目';
    const agentList = agent ? state.projectsByAgent[agent] : null;
    const found =
      (agentList && findProjectByPath(projectPath, agentList)) ||
      findProjectByPath(projectPath);
    if (found && found.name) return found.name;
    const parts = String(projectPath).replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || projectPath;
  }

  // ---------- 1. 左下角紧凑三端额度状态 ----------

  function renderQuota() {
    const q = state.quota;
    if (!q) return;

    // Codex 5h + 7d
    const c5 = q.codex?.fiveHour || {};
    const c7 = q.codex?.weekly || {};
    $('codex5hPct').textContent = typeof c5.remainingPct === 'number' ? `${Math.round(c5.remainingPct)}%` : '--';
    $('codex5hBar').style.width = typeof c5.remainingPct === 'number' ? `${Math.max(0, Math.min(100, c5.remainingPct))}%` : '0%';
    $('codex5hMeta').textContent = c5.resetAt ? formatResetCountdown(c5.resetAt) : `${c5.used || 0}轮`;
    $('codex7dPct').textContent = typeof c7.remainingPct === 'number' ? `${Math.round(c7.remainingPct)}%` : '--';
    $('codex7dMeta').textContent = c7.resetAt ? formatResetCountdown(c7.resetAt) : '';

    // AGY 5h + 7d
    const a5 = q.agy?.fiveHour || {};
    const a7 = q.agy?.weekly || {};
    $('agyPct').textContent = typeof a5.remainingPct === 'number' ? `${Math.round(a5.remainingPct)}%` : '--';
    $('agyBar').style.width = typeof a5.remainingPct === 'number' ? `${Math.max(0, Math.min(100, a5.remainingPct))}%` : '0%';
    $('agy5hMeta').textContent = a5.resetAt ? formatResetCountdown(a5.resetAt) : '可标定';
    $('agy7dPct').textContent = typeof a7.remainingPct === 'number' ? `${Math.round(a7.remainingPct)}%` : '--';
    $('agy7dMeta').textContent = a7.resetAt ? formatResetCountdown(a7.resetAt) : '';
    $('agyMeta').textContent = `AGY 来源：${q.agy?.source || 'local'} · 更新：${formatTime(q.agy?.updatedAt)}`;

    // DeepSeek balance
    const ds = q.deepseek || {};
    const primaryBal = Array.isArray(ds.balances) && ds.balances.length > 0 ? ds.balances[0] : null;
    if (primaryBal) {
      const sym = primaryBal.currency === 'USD' ? '$' : '¥';
      $('deepseekBalance').textContent = `${sym}${Number(primaryBal.totalBalance).toFixed(2)}`;
    } else {
      $('deepseekBalance').textContent = ds.status === 'not_configured' ? '未配置' : '--';
    }
    const period = ds.pricingPeriod;
    const periodEl = $('deepseekPricingPeriod');
    if (period?.label) {
      periodEl.textContent = period.label;
    } else {
      periodEl.textContent = ds.funded === false ? '余额不足' : '可用';
    }
    $('deepseekBalanceMeta').textContent = ds.status === 'available' ? `DeepSeek 余额来源：${ds.source || 'api'}` : 'DeepSeek 余额未配置或暂不可用';
    if (ds.usage?.today) {
      $('deepseekUsage').textContent = `今日估算：¥${Number(ds.usage.today.total || 0).toFixed(4)}`;
    }

    // Advisory badge
    const level = q.advisory?.level || 'ok';
    const badge = $('advisoryBadge');
    badge.textContent = labelOf(LEVEL_LABELS, level);
    badge.className = `mini-dot-badge badge-${level}`;
    $('advisoryMessage').textContent = q.advisory?.message || '三端额度状态正常';
  }

  async function loadQuota() {
    state.quota = await api('/api/quota');
    renderQuota();
  }

  async function loadAgyCalibrations() {
    try {
      const data = await api('/api/quota/calibrations?limit=8');
      const est = data.estimate || {};
      const rateParts = [];
      if (est.pctPerStep != null) rateParts.push(`步均耗用 ${est.pctPerStep}%`);
      if (est.pctPerRun != null) rateParts.push(`轮均耗用 ${est.pctPerRun}%`);
      $('agyCalRateSummary').textContent = rateParts.length > 0 ? rateParts.join(' · ') : '标定 2 次后自动学习消耗速率';
      const items = (data.entries || []).map((entry) =>
        el('div', {
          className: 'muted',
          textContent: `${formatTime(entry.timestamp)} · 5h:${entry.fiveHourRemainingPct ?? '-'}% 7d:${entry.weeklyRemainingPct ?? '-'}%`,
        })
      );
      $('agyCalLogList').replaceChildren(...items);
    } catch {
      // Ignore
    }
  }

  // ---------- 2. 左侧项目与会话树 ----------

  function populateProjectSelect(selectEl, projects, { includeAllOption = false, allLabel = '全部项目' } = {}) {
    if (!selectEl) return;
    const prev = selectEl.value;
    const nodes = [];
    if (includeAllOption) {
      nodes.push(el('option', { value: '', textContent: allLabel }));
    }
    for (const p of projects || []) {
      nodes.push(el('option', { value: p.path, textContent: `${p.name}` }));
    }
    selectEl.replaceChildren(...nodes);
    if (prev && Array.from(selectEl.options).some((o) => o.value === prev)) {
      selectEl.value = prev;
    }
  }

  function renderSidebarClientTabs() {
    document.querySelectorAll('#sidebarClientTabs .client-tab').forEach((btn) => {
      const tab = btn.getAttribute('data-client-tab');
      const active = tab === state.sidebarClient;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    const hint = $('sidebarSyncModeHint');
    if (hint) {
      if (state.sidebarClient === 'agy') {
        hint.textContent = state.health?.agyConnection?.connected ? '实时同步' : '本地缓存';
      } else if (state.sidebarClient === 'codex') {
        hint.textContent = '桌面同步';
      } else {
        hint.textContent = state.deepseekDesktopSync ? '桌面同步' : '本地目录';
      }
    }
  }

  function setSidebarClient(client, { syncComposer = true } = {}) {
    if (!['agy', 'codex', 'deepseek'].includes(client)) return;
    const changed = state.sidebarClient !== client;
    state.sidebarClient = client;
    localStorage.setItem('agents-manager-sidebar-client', client);
    renderSidebarClientTabs();

    if (syncComposer && $('dispatchAgentSelect') && $('dispatchAgentSelect').value !== client) {
      $('dispatchAgentSelect').value = client;
      syncComposerAgentUI();
    }

    if (changed) {
      if (state.selectedSessionAgent && state.selectedSessionAgent !== client) {
        state.selectedSessionId = '';
        state.selectedSessionAgent = '';
        state.selectedSessionTitle = '';
      }
      const clientProjects = getClientProjects(client);
      if (state.selectedProjectPath && !findProjectByPath(state.selectedProjectPath, clientProjects)) {
        state.selectedProjectPath = '';
      }
      syncComposerWithSelection();
      renderProjectTree();
      renderChatWorkspace();
      Promise.allSettled([loadHealth(), loadProjects(), loadAllSessions()]).catch(() => {});
    }
  }

  function renderProjectTree() {
    const container = $('sidebarProjectTree');
    if (!container) return;
    renderSidebarClientTabs();

    const activeClient = state.sidebarClient || 'codex';
    const clientProjects = getClientProjects(activeClient);
    const clientSessions = (state.sessionsByAgent[activeClient] || [])
      .map((s) => ({ ...s, agent: activeClient }))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

    const matchSessionToProject = (sess, proj) => {
      if (activeClient === 'agy' && sess.projectId) {
        return Boolean(proj.agyProjectId && sess.projectId === proj.agyProjectId);
      }
      if (activeClient === 'codex' && sess.codexProjectId) {
        return Boolean(proj.codexProjectId && sess.codexProjectId === proj.codexProjectId);
      }
      const pLower = proj.path.toLowerCase();
      if (sess.projectPath && sess.projectPath.toLowerCase() === pLower) return true;
      if (Array.isArray(proj.aliasPaths) && sess.projectPath) {
        if (proj.aliasPaths.some((a) => a.toLowerCase() === sess.projectPath.toLowerCase())) return true;
      }
      return false;
    };

    const nodes = [];
    // 当前客户端总览快捷行
    const clientRunsCount = state.runs.filter((r) => r.agent === activeClient).length;
    nodes.push(
      el(
        'button',
        {
          type: 'button',
          className: `tree-folder-btn${!state.selectedProjectPath && !state.selectedSessionId && state.viewMode === 'chat' ? ' active' : ''}`,
          onClick: () => {
            state.selectedProjectPath = '';
            state.selectedSessionId = '';
            state.selectedSessionAgent = '';
            state.selectedSessionTitle = '';
            state.viewMode = 'chat';
            syncComposerWithSelection();
            renderProjectTree();
            renderChatWorkspace();
          },
        },
        [
          el('span', { className: 'tree-caret', textContent: '◉' }),
          el('span', { className: 'tree-folder-name', textContent: `${labelOf(AGENT_LABELS, activeClient)} 全部项目` }),
          el('span', { className: 'tree-folder-count', textContent: clientRunsCount ? String(clientRunsCount) : '' }),
        ]
      )
    );

    const expandedKey = (proj) => `${activeClient}:${proj.path.toLowerCase()}`;
    const hasExpandedInClient = clientProjects.some((p) => state.expandedProjects.has(expandedKey(p)));
    if (!hasExpandedInClient && clientProjects.length > 0) {
      state.expandedProjects.add(expandedKey(clientProjects[0]));
    }

    if (clientProjects.length === 0) {
      nodes.push(
        el('div', {
          className: 'muted',
          style: 'padding:8px 10px;',
          textContent: `未发现 ${labelOf(AGENT_LABELS, activeClient)} 项目，可点击右上角 + 手动添加。`,
        })
      );
      container.replaceChildren(...nodes);
      return;
    }

    for (const proj of clientProjects) {
      const pLower = proj.path.toLowerCase();
      const eKey = expandedKey(proj);
      const isExpanded = state.expandedProjects.has(eKey);
      const isProjSelected =
        state.viewMode === 'chat' &&
        state.selectedProjectPath.toLowerCase() === pLower &&
        !state.selectedSessionId;
      const projSessions = clientSessions.filter((s) => matchSessionToProject(s, proj));

      const folderBtn = el(
        'button',
        {
          type: 'button',
          className: `tree-folder-btn${isProjSelected ? ' active' : ''}`,
          title: proj.path,
          onClick: () => {
            if (isExpanded) {
              if (state.selectedProjectPath.toLowerCase() === pLower && !state.selectedSessionId) {
                state.expandedProjects.delete(eKey);
              }
            } else {
              state.expandedProjects.add(eKey);
            }
            state.selectedProjectPath = proj.path;
            state.selectedSessionId = '';
            state.selectedSessionAgent = '';
            state.selectedSessionTitle = '';
            state.viewMode = 'chat';
            syncComposerWithSelection();
            renderProjectTree();
            renderChatWorkspace();
          },
        },
        [
          el('span', { className: 'tree-caret', textContent: isExpanded ? '▾' : '▸' }),
          el('span', { className: 'tree-folder-name', textContent: proj.name }),
          el('span', { className: 'tree-folder-count', textContent: projSessions.length ? String(projSessions.length) : '' }),
        ]
      );

      const children = [folderBtn];
      if (isExpanded) {
        const sessItems = projSessions.map((s) => {
          const isSessActive =
            state.viewMode === 'chat' &&
            state.selectedSessionId === s.sessionId &&
            state.selectedSessionAgent === activeClient;
          return el(
            'button',
            {
              type: 'button',
              className: `tree-session-btn${isSessActive ? ' active' : ''}`,
              title: `${labelOf(AGENT_LABELS, activeClient)} · ${s.title || s.sessionId}`,
              onClick: () => {
                state.selectedProjectPath = proj.path;
                state.selectedSessionId = s.sessionId;
                state.selectedSessionAgent = activeClient;
                state.selectedSessionTitle = s.title || s.sessionId.slice(0, 8);
                state.viewMode = 'chat';
                if ($('dispatchAgentSelect') && $('dispatchAgentSelect').value !== activeClient) {
                  $('dispatchAgentSelect').value = activeClient;
                  syncComposerAgentUI();
                }
                syncComposerWithSelection();
                renderProjectTree();
                renderChatWorkspace({ forceScroll: true });
                loadSessionHistory(activeClient, s.sessionId);
              },
            },
            [
              el('span', { className: `agent-dot agent-dot-${activeClient}` }),
              el('span', { className: 'tree-session-title', textContent: s.title || s.sessionId.slice(0, 8) }),
              s.archived ? el('span', { className: 'tree-archived-tag', textContent: '归档' }) : null,
            ]
          );
        });
        if (sessItems.length === 0) {
          sessItems.push(el('div', { className: 'muted', style: 'padding:3px 8px;', textContent: '暂无活跃会话' }));
        }
        children.push(el('div', { className: 'tree-sessions' }, sessItems));
      }

      nodes.push(el('div', { className: 'tree-folder' }, children));
    }

    container.replaceChildren(...nodes);
  }

  function syncComposerWithSelection() {
    const agent = $('dispatchAgentSelect')?.value || 'codex';
    const agentProjects = getClientProjects(agent).length ? getClientProjects(agent) : state.projects;
    populateProjectSelect($('dispatchProjectSelect'), agentProjects, {
      includeAllOption: true,
      allLabel: '不限项目',
    });
    if (state.selectedProjectPath) {
      const sel = $('dispatchProjectSelect');
      if (sel) {
        if (!Array.from(sel.options).some((o) => o.value.toLowerCase() === state.selectedProjectPath.toLowerCase())) {
          sel.appendChild(el('option', { value: state.selectedProjectPath, textContent: projectDisplayName(state.selectedProjectPath, agent) }));
        }
        const matched = Array.from(sel.options).find((o) => o.value.toLowerCase() === state.selectedProjectPath.toLowerCase());
        if (matched) sel.value = matched.value;
      }
    }
    $('dispatchProjectPathHint').textContent = $('dispatchProjectSelect')?.value || '';

    // Populate session dropdown for selected agent & project
    const sessSel = $('dispatchSessionSelect');
    if (sessSel) {
      const list = (state.sessionsByAgent[agent] || []).filter((s) => {
        if (!state.selectedProjectPath) return true;
        const proj = findProjectByPath(state.selectedProjectPath, agentProjects) || findProjectByPath(state.selectedProjectPath);
        if (agent === 'agy' && s.projectId) {
          return Boolean(proj?.agyProjectId && s.projectId === proj.agyProjectId);
        }
        if (agent === 'codex' && s.codexProjectId) {
          return Boolean(proj?.codexProjectId && s.codexProjectId === proj.codexProjectId);
        }
        if (s.projectPath && s.projectPath.toLowerCase() === state.selectedProjectPath.toLowerCase()) return true;
        if (Array.isArray(proj?.aliasPaths) && s.projectPath) {
          if (proj.aliasPaths.some((a) => a.toLowerCase() === s.projectPath.toLowerCase())) return true;
        }
        return false;
      });
      const opts = [el('option', { value: '', textContent: '+ 新建会话' })];
      for (const s of list) {
        opts.push(
          el('option', {
            value: s.sessionId,
            dataset: { projectPath: s.projectPath || '' },
            textContent: `${s.title || s.sessionId.slice(0, 8)} (${s.sessionId.slice(0, 8)})`,
          })
        );
      }
      sessSel.replaceChildren(...opts);
      if (state.selectedSessionId && state.selectedSessionAgent === agent) {
        if (!Array.from(sessSel.options).some((o) => o.value === state.selectedSessionId)) {
          sessSel.appendChild(
            el('option', { value: state.selectedSessionId, textContent: state.selectedSessionTitle || state.selectedSessionId })
          );
        }
        sessSel.value = state.selectedSessionId;
      }
    }

    updatePermissionSummary();
  }

  async function loadProjects() {
    const [allRes, codexRes, agyRes, dsRes] = await Promise.allSettled([
      api('/api/projects'),
      api('/api/projects?agent=codex'),
      api('/api/projects?agent=agy'),
      api('/api/projects?agent=deepseek'),
    ]);
    if (allRes.status === 'fulfilled') state.projects = allRes.value.projects || [];
    if (codexRes.status === 'fulfilled') state.projectsByAgent.codex = codexRes.value.projects || [];
    if (agyRes.status === 'fulfilled') state.projectsByAgent.agy = agyRes.value.projects || [];
    if (dsRes.status === 'fulfilled') state.projectsByAgent.deepseek = dsRes.value.projects || [];

    populateProjectSelect($('wfProjectSelect'), state.projects, { includeAllOption: false });
    populateProjectSelect($('artProjectSelect'), state.projects, { includeAllOption: true, allLabel: '全局' });
    syncComposerWithSelection();
    renderProjectTree();
  }

  async function loadAllSessions() {
    const includeArchived = $('includeArchivedCheckbox')?.checked ? '&includeArchived=true' : '';
    const [codexRes, agyRes, dsRes] = await Promise.allSettled([
      api(`/api/sessions?agent=codex&limit=60${includeArchived}`),
      api(`/api/sessions?agent=agy&limit=60${includeArchived}`),
      api(`/api/sessions?agent=deepseek&desktop=auto&limit=60${includeArchived}`),
    ]);
    if (codexRes.status === 'fulfilled') state.sessionsByAgent.codex = codexRes.value.sessions || [];
    if (agyRes.status === 'fulfilled') state.sessionsByAgent.agy = agyRes.value.sessions || [];
    if (dsRes.status === 'fulfilled') {
      state.sessionsByAgent.deepseek = dsRes.value.sessions || [];
      state.deepseekDesktopSync = Boolean(dsRes.value.desktop);
    }
    renderProjectTree();
    syncComposerWithSelection();
  }

  async function loadSessionHistory(agent, sessionId, { force = false } = {}) {
    if (!agent || !sessionId) return;
    const key = `${agent}:${sessionId}`;
    const existing = state.sessionHistoryCache.get(key);
    if (!force && existing && !existing.loading && !existing.error) {
      return;
    }
    state.sessionHistoryCache.set(key, {
      loading: true,
      messages: existing?.messages || [],
      truncated: false,
      totalParsed: 0,
      source: '',
      error: null,
    });
    if (state.selectedSessionId === sessionId && state.selectedSessionAgent === agent) {
      renderChatWorkspace();
    }
    try {
      const data = await api(
        `/api/sessions/history?agent=${encodeURIComponent(agent)}&sessionId=${encodeURIComponent(sessionId)}&limit=60`
      );
      state.sessionHistoryCache.set(key, {
        loading: false,
        messages: Array.isArray(data.messages) ? data.messages : [],
        truncated: Boolean(data.truncated),
        totalParsed: Number(data.totalParsed || 0),
        source: data.source || '',
        error: null,
      });
    } catch (err) {
      state.sessionHistoryCache.set(key, {
        loading: false,
        messages: [],
        truncated: false,
        totalParsed: 0,
        source: '',
        error: err.message,
      });
    }
    if (state.selectedSessionId === sessionId && state.selectedSessionAgent === agent) {
      renderChatWorkspace({ forceScroll: true });
    }
  }

  // ---------- 3. 模型与连接状态 ----------

  function populateReasoningSelect(selectEl, agent, modelId) {
    if (!selectEl) return;
    const info = state.modelsByAgent[agent] || { defaultReasoning: null, models: [] };
    const selectedModel =
      (info.models || []).find((m) => m.id === (modelId || info.defaultModel)) ||
      (info.models || [])[0] ||
      null;
    const levels =
      selectedModel && Array.isArray(selectedModel.reasoningLevels) && selectedModel.reasoningLevels.length > 0
        ? selectedModel.reasoningLevels
        : ['low', 'medium', 'high', 'xhigh'];
    const defR = info.defaultReasoning || selectedModel?.defaultReasoning || 'medium';
    const prev = selectEl.value;
    const opts = [el('option', { value: '', textContent: `推理：${defR}` })];
    for (const lvl of levels) {
      opts.push(el('option', { value: lvl, textContent: labelOf(REASONING_LABELS, lvl) }));
    }
    selectEl.replaceChildren(...opts);
    if (prev && Array.from(selectEl.options).some((o) => o.value === prev)) {
      selectEl.value = prev;
    }
  }

  function populateModelSelect(modelSelectEl, reasoningSelectEl, agent) {
    if (!modelSelectEl) return;
    const info = state.modelsByAgent[agent] || { defaultModel: null, models: [] };
    const prev = modelSelectEl.value;
    const opts = [
      el('option', {
        value: '',
        textContent: info.defaultModel ? `默认 (${info.defaultModel})` : '默认模型',
      }),
    ];
    for (const m of info.models || []) {
      opts.push(el('option', { value: m.id, textContent: m.label || m.id }));
    }
    modelSelectEl.replaceChildren(...opts);
    if (prev && Array.from(modelSelectEl.options).some((o) => o.value === prev)) {
      modelSelectEl.value = prev;
    }
    if (reasoningSelectEl && agent === 'codex') {
      populateReasoningSelect(reasoningSelectEl, agent, modelSelectEl.value);
    }
  }

  async function loadAllModels() {
    const [codexRes, agyRes, dsRes] = await Promise.allSettled([
      api('/api/models?agent=codex'),
      api('/api/models?agent=agy'),
      api('/api/models?agent=deepseek'),
    ]);
    if (codexRes.status === 'fulfilled') state.modelsByAgent.codex = codexRes.value;
    if (agyRes.status === 'fulfilled') state.modelsByAgent.agy = agyRes.value;
    if (dsRes.status === 'fulfilled') state.modelsByAgent.deepseek = dsRes.value;

    const agent = $('dispatchAgentSelect')?.value || 'codex';
    populateModelSelect($('dispatchModelSelect'), $('dispatchReasoningSelect'), agent);
  }

  function renderConnectionStatus() {
    const conn = state.health?.agyConnection || {};
    const badge = $('agyConnBadge');
    const hint = $('agyConnHint');
    if (badge) {
      if (conn.connected && (conn.isSidecar || conn.asUserSupported === true)) {
        badge.textContent = 'Sidecar 直连';
        badge.className = 'conn-pill conn-ok';
      } else if (conn.connected) {
        badge.textContent = 'AGY 已连接';
        badge.className = 'conn-pill conn-ok';
      } else {
        badge.textContent = '独立模式';
        badge.className = 'conn-pill conn-warn';
      }
    }
    if (hint) {
      hint.textContent = conn.connected
        ? 'Antigravity 官方 ConversationService 已直连，新建与续聊均可实时送达。'
        : '当前处于独立模式，AGY 请求将入队至收件箱或通过官方 AGY CLI 执行。';
    }
  }

  async function loadHealth() {
    state.health = await api('/api/health');
    updateSpecPrefixUi();
    renderConnectionStatus();
    renderProjectTree();
  }

  function syncComposerAgentUI() {
    const agent = $('dispatchAgentSelect')?.value || 'codex';
    const isCodex = agent === 'codex';
    const isAgy = agent === 'agy';
    const isDs = agent === 'deepseek';

    const avSlot = $('composerAgentAvatar');
    if (avSlot) {
      avSlot.setAttribute('data-avatar', agent);
      avSlot.replaceChildren(createAgentAvatarSvg(agent, 16));
    }

    $('dispatchReasoningSelect')?.classList.toggle('hidden', !isCodex);
    $('codexModeRow')?.classList.toggle('hidden', isAgy);
    $('codexFastModeWrap')?.classList.toggle('hidden', !isCodex);
    $('dshDeliveryWrap')?.classList.toggle('hidden', !isDs);
    $('agyReadonlySessionsBox')?.classList.toggle('hidden', !isAgy);

    populateModelSelect($('dispatchModelSelect'), $('dispatchReasoningSelect'), agent);
    updateCodexQueueVisibility();
    updatePermissionSummary();
  }

  function updateCodexQueueVisibility() {
    const agent = $('dispatchAgentSelect')?.value || 'codex';
    const mode = $('dispatchModeSelect')?.value || 'ask';
    const hasSession = Boolean($('dispatchSessionSelect')?.value);
    const show = agent === 'codex' && mode === 'ask' && hasSession;
    $('codexQueueWrap')?.classList.toggle('hidden', !show);
  }

  function updatePermissionSummary() {
    const agent = $('dispatchAgentSelect')?.value || 'codex';
    const mode = agent === 'agy' ? 'ask' : $('dispatchModeSelect')?.value || 'ask';
    const sandbox = mode === 'review' ? '只读' : $('dispatchSandboxSelect')?.value === 'workspace-write' ? '可写' : '只读';
    const hasSess = Boolean($('dispatchSessionSelect')?.value);
    const label = $('permissionSummaryLabel');
    if (label) {
      label.textContent = `${sandbox}${hasSess ? ' · 续聊' : ''} ▾`;
    }
  }

  // ---------- 4. 右侧统一多 Agent 聊天流渲染 ----------

  function splitSpecPrefix(promptText) {
    const raw = String(promptText || '');
    const prefix = getSpecPrefix();
    if (raw.startsWith(prefix)) {
      return { isSpec: true, body: raw.slice(prefix.length).replace(/^\s+/, '') };
    }
    const m = raw.match(SPEC_PREFIX_RE);
    if (m) {
      return { isSpec: true, body: raw.slice(m[0].length).replace(/^\s+/, '') };
    }
    return { isSpec: false, body: raw };
  }

  function buildChatTurnElement(run) {
    const live = state.liveStreams.get(run.id);
    const status = live?.status || run.status;
    const outputText = live?.text || run.outputText || '';
    const traceLines = live?.trace || [];
    const meta = run.meta || {};
    const { isSpec, body: userBody } = splitSpecPrefix(run.prompt);

    // 1. User bubble (skip duplicating verbose plan header if it's an auto plan task)
    const userBubbleChildren = [];
    if (isSpec) {
      userBubbleChildren.push(el('span', { className: 'msg-spec-pill', textContent: '✦ Spec 模式' }));
    }
    if (meta.planTaskSeq) {
      userBubbleChildren.push(
        el('span', { className: 'msg-spec-pill', textContent: `Plan 步骤 #${meta.planTaskSeq}：${meta.planTaskTitle || ''}` })
      );
    } else if (meta.scheduledJobId) {
      userBubbleChildren.push(
        el('span', { className: 'msg-spec-pill', textContent: `🕒 定时任务${meta.scheduledLabel ? `：${meta.scheduledLabel}` : ''}` })
      );
    }
    userBubbleChildren.push(el('div', { className: 'msg-user-text', textContent: userBody }));

    const userRow = el('div', { className: 'msg-user-row' }, [
      el('div', { className: 'msg-user-bubble' }, userBubbleChildren),
    ]);

    // 2. Agent reply row with representative SVG Avatar on the LEFT
    const headerChildren = [
      el('span', { className: 'msg-agent-name', textContent: labelOf(AGENT_LABELS, run.agent) }),
    ];
    if (meta.model) {
      const mText = meta.reasoningEffort ? `${meta.model} · ${meta.reasoningEffort}` : meta.model;
      headerChildren.push(el('span', { className: 'msg-meta-pill', textContent: mText }));
    }
    if (meta.planTaskSeq) {
      headerChildren.push(
        el('span', {
          className: `msg-meta-pill ${meta.usedFallback ? 'pill-fallback' : 'pill-plan'}`,
          textContent: meta.usedFallback ? `Plan #${meta.planTaskSeq} · 已由备用模型接管` : `Plan #${meta.planTaskSeq}`,
        })
      );
    } else if (meta.usedFallback) {
      headerChildren.push(el('span', { className: 'msg-meta-pill pill-fallback', textContent: '已由备用模型接管' }));
    }
    if (meta.lockFallback) {
      headerChildren.push(
        el('span', {
          className: 'msg-meta-pill pill-queue',
          textContent: meta.delivery === 'deepseek_desktop' ? '桌面桥接自动接管' : '桌面队列自动接管',
        })
      );
    } else if (meta.delivery === 'codex_session_queue') {
      headerChildren.push(el('span', { className: 'msg-meta-pill pill-queue', textContent: '桌面队列' }));
    }
    if (status === 'running') {
      headerChildren.push(el('span', { className: 'msg-meta-pill pill-plan', textContent: '输出中...' }));
    } else if (status === 'failed') {
      headerChildren.push(el('span', { className: 'msg-meta-pill pill-err', textContent: '执行失败' }));
    } else if (status === 'inbox_pending') {
      headerChildren.push(el('span', { className: 'msg-meta-pill pill-fallback', textContent: '待 AGY 处理' }));
    }
    headerChildren.push(el('span', { className: 'msg-time', textContent: formatTime(run.finishedAt || run.startedAt) }));

    const bodyChildren = [el('div', { className: 'msg-agent-head' }, headerChildren)];

    if (live?.notice) {
      bodyChildren.push(el('div', { className: 'msg-status-note', textContent: live.notice }));
    }

    if (outputText.trim()) {
      bodyChildren.push(renderMarkdownDom(outputText));
    } else if (status === 'running') {
      bodyChildren.push(el('div', { className: 'msg-status-note', textContent: live?.notice ? '已自动切换投递通道，正在等待目标会话回复...' : '正在思考并生成回复...' }));
    } else if (status === 'inbox_pending') {
      bodyChildren.push(
        el('div', {
          className: 'msg-status-note is-warn',
          textContent: '该任务已放入 AGY 收件箱队列，可在 Antigravity 中认领或点击下方手动回填结果。',
        })
      );
      bodyChildren.push(
        el('div', { className: 'msg-actions-bar' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-xs',
            textContent: '回填完成结果',
            onClick: async () => {
              const text = window.prompt('请输入该 AGY 任务的执行结果：');
              if (text === null) return;
              await api(`/api/runs/${encodeURIComponent(run.id)}/complete`, {
                method: 'POST',
                body: { outputText: text },
              });
              showToast('已标记完成');
              await loadRuns();
            },
          }),
        ])
      );
    } else if (run.errorMessage) {
      bodyChildren.push(el('div', { className: 'msg-status-note is-error', textContent: `错误：${run.errorMessage}` }));
    }

    if (traceLines.length > 0) {
      bodyChildren.push(
        el('details', { className: 'msg-collapsible' }, [
          el('summary', { textContent: `运行过程日志 (${traceLines.length} 条)` }),
          el('pre', { textContent: traceLines.join('\n') }),
        ])
      );
    }

    const agentRow = el('div', { className: 'msg-agent-row' }, [
      el('div', { className: 'agent-avatar' }, [createAgentAvatarSvg(run.agent, 34)]),
      el('div', { className: 'msg-agent-body' }, bodyChildren),
    ]);

    return el(
      'article',
      {
        className: 'chat-turn',
        dataset: { runId: run.id, planTaskId: meta.planTaskId || '' },
      },
      [userRow, agentRow]
    );
  }

  function renderWelcomeView() {
    const projName = projectDisplayName(state.selectedProjectPath);
    const subtitle = state.selectedSessionId
      ? `已定位会话「${state.selectedSessionTitle}」（${labelOf(AGENT_LABELS, state.selectedSessionAgent)}），在下方输入即可直接续聊。`
      : `当前上下文：${projName}。直接提问、开启「✦ Spec」讨论方案，或从左侧「Plan 计划树」一键编排多 Agent 协同执行。`;

    return el('div', { className: 'chat-welcome' }, [
      el('div', { className: 'chat-welcome-avatars' }, [
        el('div', { className: 'agent-avatar' }, [createAgentAvatarSvg('agy', 36)]),
        el('div', { className: 'agent-avatar' }, [createAgentAvatarSvg('codex', 36)]),
        el('div', { className: 'agent-avatar' }, [createAgentAvatarSvg('deepseek', 36)]),
      ]),
      el('h2', { textContent: '多 Agent 协同聊天工作台' }),
      el('p', { textContent: subtitle }),
      el('div', { className: 'welcome-chips' }, [
        el('button', {
          type: 'button',
          className: 'welcome-chip',
          textContent: '✦ 开启 Spec 讨论',
          onClick: () => {
            setSpecMode(true);
            $('dispatchPromptInput')?.focus();
          },
        }),
        el('button', {
          type: 'button',
          className: 'welcome-chip',
          textContent: '+ 新建多任务 Plan',
          onClick: () => window.AgentsManagerPlanner?.openPlanEditor?.(null),
        }),
        el('button', {
          type: 'button',
          className: 'welcome-chip',
          textContent: '🕒 预约 5h 重置后发送',
          onClick: () => {
            openPopover('schedulePopover');
            $('dispatchScheduleMode').value = 'time_and_quota';
            window.AgentsManagerPlanner?.syncDispatchScheduleUI?.();
          },
        }),
      ]),
    ]);
  }

  function updateTopbarBreadcrumb() {
    const titleEl = $('chatBreadcrumbTitle');
    const pillEl = $('chatPlanStatusPill');
    const viewAllBtn = $('viewModeAllBtn');
    const viewPlanBtn = $('viewModePlanBtn');

    const activePlanDetail = window.AgentsManagerPlanner?.getActivePlanDetail?.();
    viewPlanBtn?.classList.toggle('hidden', !activePlanDetail?.plan);
    viewAllBtn?.classList.toggle('active', state.viewMode === 'chat');
    viewPlanBtn?.classList.toggle('active', state.viewMode === 'plan');

    if (state.viewMode === 'plan' && activePlanDetail?.plan) {
      const p = activePlanDetail.plan;
      const tasks = activePlanDetail.tasks || [];
      const done = tasks.filter((t) => t.status === 'succeeded' || t.status === 'skipped').length;
      titleEl.textContent = `${projectDisplayName(p.defaultProjectPath)} / ${p.title}`;
      pillEl.textContent = `Plan ${p.status === 'running' ? '执行中' : p.status === 'completed' ? '已完成' : p.status} · ${done}/${tasks.length}`;
      pillEl.classList.remove('hidden');
      return;
    }

    const activeClient = state.selectedSessionAgent || state.sidebarClient || 'codex';
    const projLabel = projectDisplayName(state.selectedProjectPath, activeClient);
    const sessLabel = state.selectedSessionTitle || '新对话';
    titleEl.textContent = `${labelOf(AGENT_LABELS, activeClient)} · ${projLabel} / ${sessLabel}`;

    if (activePlanDetail?.plan && activePlanDetail.plan.status === 'running') {
      const tasks = activePlanDetail.tasks || [];
      const done = tasks.filter((t) => t.status === 'succeeded' || t.status === 'skipped').length;
      pillEl.textContent = `Plan 执行中 · ${done}/${tasks.length}`;
      pillEl.classList.remove('hidden');
    } else {
      pillEl.classList.add('hidden');
    }
  }

  function scrollChatToBottom(force = false) {
    const wrap = $('chatStreamWrap');
    if (!wrap) return;
    const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 140;
    if (force || nearBottom) {
      wrap.scrollTop = wrap.scrollHeight;
    }
  }

  function buildHistoryMessageElement(msg, agent) {
    if (msg.role === 'user') {
      const { isSpec, body } = splitSpecPrefix(msg.content);
      const bubbleChildren = [];
      if (isSpec) {
        bubbleChildren.push(el('span', { className: 'msg-spec-pill', textContent: '✦ Spec 模式' }));
      }
      bubbleChildren.push(el('div', { className: 'msg-user-text', textContent: body }));
      return el('div', { className: 'msg-user-row' }, [
        el('div', { className: 'msg-user-bubble' }, bubbleChildren),
      ]);
    }

    const headChildren = [
      el('span', { className: 'msg-agent-name', textContent: labelOf(AGENT_LABELS, agent) }),
    ];
    if (msg.model) {
      const mText = msg.effort ? `${msg.model} · ${msg.effort}` : msg.model;
      headChildren.push(el('span', { className: 'msg-meta-pill', textContent: mText }));
    }
    if (msg.lockFallback) {
      headChildren.push(
        el('span', {
          className: 'msg-meta-pill pill-queue',
          textContent: msg.delivery === 'deepseek_desktop' ? '桌面桥接自动接管' : '桌面队列自动接管',
        })
      );
    }
    headChildren.push(el('span', { className: 'msg-time', textContent: formatTime(msg.timestamp) }));

    return el('div', { className: 'msg-agent-row' }, [
      el('div', { className: 'agent-avatar' }, [createAgentAvatarSvg(agent, 34)]),
      el('div', { className: 'msg-agent-body' }, [
        el('div', { className: 'msg-agent-head' }, headChildren),
        renderMarkdownDom(msg.content),
      ]),
    ]);
  }

  function buildCollapsedHistoricalErrorElement(run) {
    const label = run.status === 'cancelled' ? '历史已取消记录' : '历史失败记录';
    const preview = String(run.prompt || '').split(/\r?\n/)[0].trim().slice(0, 36);
    return el('details', { className: 'history-stale-error' }, [
      el('summary', {
        textContent: `${formatDateTime(run.finishedAt || run.startedAt)} · ${label}（${preview || run.id}）`,
      }),
      el('div', {
        className: 'msg-status-note is-error',
        textContent: run.errorMessage || '该历史任务未成功完成。',
      }),
    ]);
  }

  function renderChatWorkspace({ forceScroll = false } = {}) {
    updateTopbarBreadcrumb();
    const streamEl = $('chatStream');
    if (!streamEl) return;

    if (state.viewMode === 'plan' && window.AgentsManagerPlanner?.renderPlanInChat) {
      window.AgentsManagerPlanner.renderPlanInChat(streamEl);
      if (forceScroll) scrollChatToBottom(true);
      return;
    }

    const activeClient = state.selectedSessionAgent || state.sidebarClient || 'codex';

    // Filter AgentsManager runs by selected session or selected project + active client
    const filtered = state.runs.filter((run) => {
      if (state.selectedSessionId) {
        return run.sessionId === state.selectedSessionId;
      }
      if (run.agent !== activeClient) return false;
      if (state.selectedProjectPath) {
        const pLower = state.selectedProjectPath.toLowerCase();
        if (run.projectPath && run.projectPath.toLowerCase() === pLower) return true;
        const proj =
          findProjectByPath(state.selectedProjectPath, getClientProjects(activeClient)) ||
          findProjectByPath(state.selectedProjectPath);
        if (proj?.aliasPaths?.some((a) => a.toLowerCase() === String(run.projectPath || '').toLowerCase())) {
          return true;
        }
        return false;
      }
      return true;
    });

    const chronologicalRuns = filtered.slice().reverse();

    // When a specific client session is selected, merge native history + AgentsManager runs in true chronological order!
    if (state.selectedSessionId) {
      const histKey = `${activeClient}:${state.selectedSessionId}`;
      const hist = state.sessionHistoryCache.get(histKey);

      if (hist?.loading && (!hist.messages || hist.messages.length === 0) && chronologicalRuns.length === 0) {
        streamEl.replaceChildren(
          el('div', { className: 'chat-welcome' }, [
            el('div', { className: 'agent-avatar' }, [createAgentAvatarSvg(activeClient, 38)]),
            el('h2', { textContent: state.selectedSessionTitle || '正在加载会话' }),
            el('p', { textContent: `正在从 ${labelOf(AGENT_LABELS, activeClient)} 本地记录同步历史对话...` }),
          ])
        );
        return;
      }

      const toMs = (iso) => {
        const n = Date.parse(iso || '');
        return Number.isNaN(n) ? 0 : n;
      };

      const nativeMessages = (hist?.messages || []).map((m) => ({ ...m }));
      const nativeSnippetSet = new Set();
      let latestSuccessTs = 0;

      for (const msg of nativeMessages) {
        const norm = String(msg.content || '').trim().slice(0, 120);
        if (norm) nativeSnippetSet.add(`${msg.role}:${norm}`);
        const ms = toMs(msg.timestamp);
        if (msg.role === 'assistant' && ms > latestSuccessTs) latestSuccessTs = ms;
      }

      for (const run of chronologicalRuns) {
        const st = state.liveStreams.get(run.id)?.status || run.status;
        if (st === 'succeeded') {
          const ms = toMs(run.finishedAt || run.startedAt);
          if (ms > latestSuccessTs) latestSuccessTs = ms;
          // Attach lockFallback metadata to matching native assistant message when deduplicated
          if (run.meta?.lockFallback && run.outputText) {
            const outHead = String(run.outputText).trim().slice(0, 120);
            const matchedMsg = nativeMessages.find(
              (m) => m.role === 'assistant' && String(m.content || '').trim().slice(0, 120) === outHead && Math.abs(toMs(m.timestamp) - ms) < 90_000
            );
            if (matchedMsg) {
              matchedMsg.lockFallback = true;
              matchedMsg.delivery = run.meta.delivery;
            }
          }
        }
      }

      const timeline = [];
      let orderIdx = 0;

      for (const msg of nativeMessages) {
        timeline.push({
          ts: toMs(msg.timestamp),
          order: orderIdx++,
          node: buildHistoryMessageElement(msg, activeClient),
        });
      }

      for (const run of chronologicalRuns) {
        const st = state.liveStreams.get(run.id)?.status || run.status;
        const isLive = ['running', 'queued', 'inbox_pending'].includes(st);
        const isAbnormal = ['failed', 'cancelled'].includes(st);
        const runTs = toMs(run.finishedAt || run.startedAt);

        if (!isLive && !isAbnormal && nativeMessages.length > 0) {
          const outKey = `assistant:${String(run.outputText || '').trim().slice(0, 120)}`;
          const promptKey = `user:${String(run.prompt || '').trim().slice(0, 120)}`;
          if (nativeSnippetSet.has(outKey) || nativeSnippetSet.has(promptKey)) {
            continue;
          }
        }

        // Collapse stale historical failures/cancellations that are older than newer succeeded turns
        const isStaleHistoricalError = isAbnormal && latestSuccessTs > 0 && runTs > 0 && runTs < latestSuccessTs;
        timeline.push({
          ts: isLive ? Date.now() + 1_000_000 : runTs,
          order: orderIdx++,
          node: isStaleHistoricalError ? buildCollapsedHistoricalErrorElement(run) : buildChatTurnElement(run),
        });
      }

      timeline.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.order - b.order));

      const nodes = [];
      if (hist?.truncated) {
        nodes.push(
          el('div', {
            className: 'history-banner',
            textContent: `已同步 ${labelOf(AGENT_LABELS, activeClient)} 最近 ${nativeMessages.length} 条对话记录（共 ${hist.totalParsed} 条）`,
          })
        );
      }
      for (const item of timeline) nodes.push(item.node);

      if (nodes.length === 0) {
        streamEl.replaceChildren(renderWelcomeView());
        return;
      }
      streamEl.replaceChildren(...nodes);
      scrollChatToBottom(forceScroll);
      return;
    }

    if (chronologicalRuns.length === 0) {
      streamEl.replaceChildren(renderWelcomeView());
      return;
    }

    const nodes = chronologicalRuns.map((run) => buildChatTurnElement(run));
    streamEl.replaceChildren(...nodes);
    scrollChatToBottom(forceScroll);
  }

  // ---------- 5. SSE 流式接收 ----------

  function closeActiveStream() {
    if (state.activeEventSource) {
      state.activeEventSource.close();
      state.activeEventSource = null;
    }
  }

  function attachRunStream(run) {
    closeActiveStream();
    state.activeRunId = run.id;
    $('cancelRunBtn')?.classList.remove('hidden');

    state.liveStreams.set(run.id, {
      text: '',
      trace: [],
      status: 'running',
      agent: run.agent,
      model: run.meta?.model || null,
    });

    if (!state.runs.some((r) => r.id === run.id)) {
      state.runs.unshift(run);
    }
    state.viewMode = 'chat';
    renderChatWorkspace({ forceScroll: true });

    const es = new EventSource(`/api/runs/${encodeURIComponent(run.id)}/stream`);
    state.activeEventSource = es;

    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data);
        const live = state.liveStreams.get(run.id) || { text: '', trace: [], status: 'running' };

        if (parsed.type === 'codex_event' && parsed.event) {
          const inner = parsed.event;
          if (inner.type === 'item.completed' && inner.item) {
            if ((inner.item.type === 'agent_message' || inner.item.type === 'message') && inner.item.text) {
              live.text = live.text ? `${live.text}\n\n${inner.item.text}` : inner.item.text;
            } else if (inner.item.text) {
              live.trace.push(`[${inner.item.type}] ${inner.item.text}`);
            }
          } else if (inner.type === 'response.output_text.delta' && typeof inner.delta === 'string') {
            live.text += inner.delta;
          }
        } else if (
          parsed.type === 'codex_queue_fallback' ||
          parsed.type === 'deepseek_desktop_fallback' ||
          parsed.type === 'codex_queue_accepted'
        ) {
          if (parsed.text) {
            live.notice = parsed.text;
            live.trace.push(`[${parsed.type}] ${parsed.text}`);
          }
        } else if (parsed.type === 'stdout' && parsed.text) {
          live.trace.push(parsed.text);
        } else if (parsed.type === 'stderr' && parsed.text) {
          live.trace.push(`[stderr] ${parsed.text}`);
        } else if (parsed.type === 'run_finished') {
          live.status = parsed.status || 'succeeded';
          if (parsed.outputText) live.text = parsed.outputText;
          closeActiveStream();
          state.activeRunId = null;
          $('cancelRunBtn')?.classList.add('hidden');
          // Sync sessionId if a new session was created
          if (parsed.sessionId && !state.selectedSessionId) {
            const idx = state.runs.findIndex((r) => r.id === run.id);
            if (idx >= 0) state.runs[idx].sessionId = parsed.sessionId;
          }
          const refreshTasks = [loadHealth(), loadRuns(), loadAllSessions(), loadQuota(), loadArtifacts()];
          if (state.selectedSessionId && state.selectedSessionAgent) {
            refreshTasks.push(loadSessionHistory(state.selectedSessionAgent, state.selectedSessionId, { force: true }));
          }
          Promise.allSettled(refreshTasks).then(() => {
            state.liveStreams.delete(run.id);
            renderChatWorkspace({ forceScroll: true });
          });
          return;
        }

        state.liveStreams.set(run.id, live);
        renderChatWorkspace();
      } catch {
        // Ignore parse glitch
      }
    };

    es.onerror = () => {
      closeActiveStream();
      state.activeRunId = null;
      $('cancelRunBtn')?.classList.add('hidden');
      loadRuns().catch(() => {});
    };
  }

  async function loadRuns() {
    const data = await api('/api/runs?limit=120');
    state.runs = data.runs || [];
    renderChatWorkspace();
  }

  // ---------- 6. Spec 开关、浮层与抽屉 ----------

  function setSpecMode(enabled) {
    state.specMode = Boolean(enabled);
    const btn = $('specModeToggleBtn');
    const banner = $('specPrefixBanner');
    if (btn) {
      btn.classList.toggle('active', state.specMode);
      btn.setAttribute('aria-pressed', String(state.specMode));
    }
    if (banner) {
      banner.classList.toggle('hidden', !state.specMode);
    }
  }

  function closeAllPopovers() {
    ['schedulePopover', 'advancedPopover'].forEach((id) => $(id)?.classList.add('hidden'));
    $('toggleSchedulePopoverBtn')?.setAttribute('aria-expanded', 'false');
    $('toggleAdvancedPopoverBtn')?.setAttribute('aria-expanded', 'false');
  }

  function openPopover(id) {
    const target = $(id);
    if (!target) return;
    const wasHidden = target.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) {
      target.classList.remove('hidden');
      if (id === 'schedulePopover') $('toggleSchedulePopoverBtn')?.setAttribute('aria-expanded', 'true');
      if (id === 'advancedPopover') $('toggleAdvancedPopoverBtn')?.setAttribute('aria-expanded', 'true');
    }
  }

  function openDrawer(id) {
    $(id)?.classList.remove('hidden');
  }

  function closeDrawer(id) {
    $(id)?.classList.add('hidden');
  }

  // ---------- 7. 抽屉：共享产物 & 旧版工作流审批台 ----------

  function renderArtifactList() {
    const list = $('artifactList');
    if (!list) return;
    if (state.artifacts.length === 0) {
      list.replaceChildren(el('div', { className: 'empty-state', textContent: '暂无共享产物' }));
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
            el('span', { className: 'status-badge', textContent: `${labelOf(AGENT_LABELS, art.authorAgent)} · ${labelOf(KIND_LABELS, art.kind)}` }),
          ]),
          el('div', { className: 'list-item-meta', textContent: `${projectDisplayName(art.projectPath)} · ${formatDateTime(art.createdAt)}` }),
        ]
      )
    );
    list.replaceChildren(...items);
  }

  async function selectArtifact(id) {
    const data = await api(`/api/artifacts/${encodeURIComponent(id)}`);
    state.selectedArtifact = data.artifact;
    renderArtifactList();
    $('artifactEmptyState')?.classList.add('hidden');
    $('artifactReader')?.classList.remove('hidden');
    $('artReaderTitle').textContent = state.selectedArtifact.title;
    $('artReaderMeta').textContent = `${state.selectedArtifact.id} · ${labelOf(AGENT_LABELS, state.selectedArtifact.authorAgent)} · ${formatDateTime(state.selectedArtifact.createdAt)}`;
    $('artReaderContent').textContent = state.selectedArtifact.content;
  }

  async function loadArtifacts() {
    const qs = new URLSearchParams({ limit: '80' });
    const q = $('artSearchQuery')?.value.trim();
    const author = $('artFilterAuthor')?.value;
    const kind = $('artFilterKind')?.value;
    if (q) qs.set('query', q);
    if (author) qs.set('authorAgent', author);
    if (kind) qs.set('kind', kind);
    const data = await api(`/api/artifacts?${qs.toString()}`);
    state.artifacts = data.artifacts || [];
    renderArtifactList();
  }

  function renderWorkflowList() {
    const list = $('workflowList');
    if (!list) return;
    if (state.workflows.length === 0) {
      list.replaceChildren(el('div', { className: 'empty-state', textContent: '暂无旧版审批工作流' }));
      return;
    }
    list.replaceChildren(
      ...state.workflows.map((wf) =>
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
              el('span', { className: `status-badge status-${wf.status}`, textContent: labelOf(STAGE_LABELS, wf.status) }),
            ]),
            el('div', { className: 'list-item-meta', textContent: `${projectDisplayName(wf.projectPath)} · ${formatDateTime(wf.updatedAt)}` }),
          ]
        )
      )
    );
  }

  async function selectWorkflow(id) {
    state.selectedWorkflowId = id;
    renderWorkflowList();
    state.workflowDetail = await api(`/api/workflows/${encodeURIComponent(id)}`);
    const wf = state.workflowDetail.workflow;
    $('workflowEmptyState')?.classList.add('hidden');
    $('workflowDetailContent')?.classList.remove('hidden');
    $('wfDetailTitle').textContent = wf.title;
    $('wfDetailMeta').textContent = `${projectDisplayName(wf.projectPath)} · ${wf.id}`;
    $('wfDetailStatus').textContent = labelOf(STAGE_LABELS, wf.status);
    $('wfDetailStatus').className = `status-badge status-${wf.status}`;
    $('wfPlanViewer').textContent = state.workflowDetail.revisedArtifact?.content || state.workflowDetail.planArtifact?.content || '';
    $('wfReviewViewer').textContent = state.workflowDetail.reviewArtifact?.content || '（尚未审阅）';

    const actions = [];
    if (['drafting', 'revising', 'awaiting_approval'].includes(wf.status)) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'Codex 只读审阅',
          onClick: async () => {
            showToast('正在审阅...');
            await api(`/api/workflows/${encodeURIComponent(wf.id)}/review`, { method: 'POST', body: {} });
            await loadWorkflows();
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-sm',
          textContent: '提交修订',
          onClick: () => {
            $('reviseContentInput').value = state.workflowDetail.revisedArtifact?.content || state.workflowDetail.planArtifact?.content || '';
            $('revisePlanForm')?.classList.toggle('hidden');
          },
        })
      );
    }
    $('wfActionBar').replaceChildren(...actions);
    $('approvalForm')?.classList.toggle('hidden', wf.status !== 'awaiting_approval');
    if (wf.status === 'awaiting_approval') {
      $('approvalAdvisoryText').textContent = state.workflowDetail.quotaReport?.advisory?.message || '';
    }
  }

  async function loadWorkflows() {
    const data = await api('/api/workflows');
    state.workflows = data.workflows || [];
    renderWorkflowList();
    if (state.selectedWorkflowId) await selectWorkflow(state.selectedWorkflowId);
  }

  // ---------- 8. 主题切换（默认 light，支持 light / dark） ----------

  function applyTheme(theme) {
    const normalized = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', normalized);
    localStorage.setItem('agents-manager-theme', normalized);
    const btn = $('themeToggleBtn');
    if (btn) btn.textContent = normalized === 'dark' ? '☾' : '☀';
  }

  function initTheme() {
    const saved = localStorage.getItem('agents-manager-theme') || 'light';
    applyTheme(saved);
    $('themeToggleBtn')?.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });
  }

  // ---------- 9. 事件绑定 ----------

  function bindEvents() {
    $('refreshAllBtn')?.addEventListener('click', () => refreshAll());
    $('reloadSessionsBtn')?.addEventListener('click', () => {
      Promise.allSettled([loadHealth(), loadProjects(), loadAllSessions()]).then(() => {
        if (state.selectedSessionId && state.selectedSessionAgent) {
          loadSessionHistory(state.selectedSessionAgent, state.selectedSessionId, { force: true });
        }
      });
    });
    $('includeArchivedCheckbox')?.addEventListener('change', () => loadAllSessions());

    // 侧边栏三端客户端切换（AGY / Codex / DeepSeek）
    document.querySelectorAll('#sidebarClientTabs .client-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-client-tab');
        if (tab) setSidebarClient(tab, { syncComposer: true });
      });
    });

    // 侧边栏折叠
    $('toggleProjectsSectionBtn')?.addEventListener('click', () => {
      $('sidebarProjectsBody')?.classList.toggle('hidden');
    });
    $('togglePlanSectionBtn')?.addEventListener('click', () => {
      $('sidebarPlanBody')?.classList.toggle('hidden');
    });
    $('toggleQuotaDetailsBtn')?.addEventListener('click', () => {
      $('quotaDetailsDrawer')?.classList.toggle('hidden');
    });

    // 新建对话
    $('sidebarNewChatBtn')?.addEventListener('click', () => {
      state.selectedSessionId = '';
      state.selectedSessionAgent = '';
      state.selectedSessionTitle = '';
      state.viewMode = 'chat';
      if ($('dispatchSessionSelect')) $('dispatchSessionSelect').value = '';
      renderProjectTree();
      renderChatWorkspace();
      $('dispatchPromptInput')?.focus();
    });

    // 视图切换
    $('viewModeAllBtn')?.addEventListener('click', () => {
      state.viewMode = 'chat';
      renderChatWorkspace();
    });
    $('viewModePlanBtn')?.addEventListener('click', () => {
      state.viewMode = 'plan';
      renderChatWorkspace();
    });

    // 抽屉开关
    $('openSchedulesDrawerBtn')?.addEventListener('click', () => {
      openDrawer('schedulesDrawer');
      window.AgentsManagerPlanner?.loadSchedules?.().catch(() => {});
    });
    $('openArtifactsDrawerBtn')?.addEventListener('click', () => {
      openDrawer('artifactsDrawer');
      loadArtifacts().catch(() => {});
    });
    $('openWorkflowsDrawerBtn')?.addEventListener('click', () => {
      openDrawer('workflowsDrawer');
      loadWorkflows().catch(() => {});
    });
    document.querySelectorAll('[data-close-drawer]').forEach((btn) => {
      btn.addEventListener('click', () => closeDrawer(btn.getAttribute('data-close-drawer')));
    });
    document.querySelectorAll('.drawer-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) bd.classList.add('hidden');
      });
    });

    // Popover 浮层
    $('toggleSchedulePopoverBtn')?.addEventListener('click', () => openPopover('schedulePopover'));
    $('closeSchedulePopoverBtn')?.addEventListener('click', closeAllPopovers);
    $('toggleAdvancedPopoverBtn')?.addEventListener('click', () => openPopover('advancedPopover'));
    $('closeAdvancedPopoverBtn')?.addEventListener('click', closeAllPopovers);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAllPopovers();
    });

    // Spec 开关
    $('specModeToggleBtn')?.addEventListener('click', () => setSpecMode(!state.specMode));
    $('clearSpecModeBtn')?.addEventListener('click', () => setSpecMode(false));

    // Composer 控件联动
    $('dispatchAgentSelect')?.addEventListener('change', () => {
      const nextAgent = $('dispatchAgentSelect').value;
      syncComposerAgentUI();
      if (state.viewMode !== 'plan') {
        setSidebarClient(nextAgent, { syncComposer: false });
      }
      syncComposerWithSelection();
    });
    $('dispatchModelSelect')?.addEventListener('change', (e) => {
      if ($('dispatchAgentSelect').value === 'codex') {
        populateReasoningSelect($('dispatchReasoningSelect'), 'codex', e.target.value);
      }
    });
    $('dispatchProjectSelect')?.addEventListener('change', () => {
      state.selectedProjectPath = $('dispatchProjectSelect').value || '';
      $('dispatchProjectPathHint').textContent = state.selectedProjectPath;
      syncComposerWithSelection();
      renderProjectTree();
      renderChatWorkspace();
    });
    $('dispatchSessionSelect')?.addEventListener('change', () => {
      const val = $('dispatchSessionSelect').value || '';
      const agent = $('dispatchAgentSelect').value;
      state.selectedSessionId = val;
      state.selectedSessionAgent = val ? agent : '';
      state.selectedSessionTitle = val ? $('dispatchSessionSelect').selectedOptions[0]?.textContent || val : '';
      updateCodexQueueVisibility();
      updatePermissionSummary();
      renderProjectTree();
      renderChatWorkspace({ forceScroll: true });
      if (val) loadSessionHistory(agent, val);
    });
    $('dispatchModeSelect')?.addEventListener('change', () => {
      const mode = $('dispatchModeSelect').value;
      const sb = $('dispatchSandboxSelect');
      if (mode === 'review') {
        sb.value = 'read-only';
        sb.disabled = true;
      } else {
        sb.disabled = false;
        if (mode === 'execute') sb.value = 'workspace-write';
      }
      updateCodexQueueVisibility();
      updatePermissionSummary();
    });
    $('dispatchSandboxSelect')?.addEventListener('change', updatePermissionSummary);

    // 极速模式记忆
    const fastCb = $('codexFastModeCheckbox');
    const savedFast = localStorage.getItem('agents-manager-codex-fast-mode');
    if (savedFast !== null && fastCb) fastCb.checked = savedFast === '1';
    fastCb?.addEventListener('change', () => {
      localStorage.setItem('agents-manager-codex-fast-mode', fastCb.checked ? '1' : '0');
    });

    // Ctrl+Enter 快捷发送 + 自动增高 textarea
    const textarea = $('dispatchPromptInput');
    textarea?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        $('dispatchForm')?.requestSubmit();
      }
    });
    textarea?.addEventListener('input', () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(200, Math.max(44, textarea.scrollHeight))}px`;
    });

    // 发送表单提交（支持 Spec 前缀 + 立即发送 + 定时/等额度发送）
    $('dispatchForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        closeAllPopovers();
        const rawPrompt = $('dispatchPromptInput').value.trim();
        if (!rawPrompt) return;
        const finalPrompt = state.specMode ? `${getSpecPrefix()}\n\n${rawPrompt}` : rawPrompt;

        const agent = $('dispatchAgentSelect').value;
        const isCodex = agent === 'codex';
        const isAgy = agent === 'agy';
        const mode = isAgy ? 'ask' : $('dispatchModeSelect').value;
        const queuedCodex = isCodex && mode === 'ask' && Boolean($('dispatchSessionSelect').value) && $('codexQueueCheckbox').checked;
        const sandbox = isAgy ? 'read-only' : mode === 'review' ? 'read-only' : $('dispatchSandboxSelect').value;
        const deepseekDesktop = agent === 'deepseek' && $('dshDeliverySelect').value === 'desktop';
        const projectPath = $('dispatchProjectSelect').value || state.selectedProjectPath || '';
        const agentProjects = state.projectsByAgent[agent] || state.projects;
        const selectedProj = findProjectByPath(projectPath, agentProjects) || findProjectByPath(projectPath);

        const basePayload = {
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
          prompt: finalPrompt,
        };

        const scheduleMode = $('dispatchScheduleMode')?.value || 'immediate';
        if (scheduleMode !== 'immediate' && window.AgentsManagerPlanner?.submitScheduledDispatch) {
          await window.AgentsManagerPlanner.submitScheduledDispatch(basePayload, scheduleMode);
          $('dispatchPromptInput').value = '';
          $('dispatchPromptInput').style.height = 'auto';
          setSpecMode(false);
          return;
        }

        const res = await api('/api/dispatch', {
          method: 'POST',
          body: { ...basePayload, async: true },
        });
        $('dispatchPromptInput').value = '';
        $('dispatchPromptInput').style.height = 'auto';
        setSpecMode(false);
        attachRunStream(res.run);
      } catch (err) {
        showToast(`发送失败：${err.message}`);
      }
    });

    $('cancelRunBtn')?.addEventListener('click', async () => {
      if (!state.activeRunId) return;
      await api(`/api/runs/${encodeURIComponent(state.activeRunId)}/cancel`, { method: 'POST' });
      showToast('已发送取消请求');
    });

    // AGY 标定
    $('toggleAgyCalLogBtn')?.addEventListener('click', () => {
      $('agyCalLogDrawer')?.classList.toggle('hidden');
      loadAgyCalibrations().catch(() => {});
    });
    $('agyCalibrateForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw5 = $('agyCal5hInput').value.trim();
      const raw7 = $('agyCal7dInput').value.trim();
      if (!raw5 && !raw7) {
        showToast('请输入 5h 或 7d 剩余百分比');
        return;
      }
      await api('/api/quota/calibrate', {
        method: 'POST',
        body: {
          fiveHourRemainingPct: raw5 !== '' ? Number(raw5) : null,
          weeklyRemainingPct: raw7 !== '' ? Number(raw7) : null,
          note: '侧边栏标定',
        },
      });
      $('agyCal5hInput').value = '';
      $('agyCal7dInput').value = '';
      await Promise.allSettled([loadQuota(), loadAgyCalibrations()]);
      showToast('AGY 额度标定已更新');
    });

    // 新增项目弹窗
    const addProjDialog = $('addProjectDialog');
    $('openAddProjectBtn')?.addEventListener('click', () => addProjDialog?.showModal());
    $('closeAddProjectBtn')?.addEventListener('click', () => addProjDialog?.close());
    $('addProjectForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/projects', {
        method: 'POST',
        body: { name: $('newProjNameInput').value.trim(), path: $('newProjPathInput').value.trim() },
      });
      $('addProjectForm').reset();
      addProjDialog.close();
      await loadProjects();
      showToast('项目已新增');
    });

    // 配额设置弹窗
    const qsDialog = $('quotaSettingsDialog');
    const populateQs = (agent) => {
      const s = state.quota?.settings?.[agent] || {};
      $('qsAgentSelect').value = agent;
      $('qsWarnThreshold').value = s.warnThresholdPct ?? 15;
      $('qsFiveHourLimit').value = s.fiveHourLimit ?? '';
      $('qsWeeklyLimit').value = s.weeklyLimit ?? '';
      $('qsOverride5h').value = s.manualOverride?.fiveHourRemainingPct ?? '';
      $('qsOverride7d').value = s.manualOverride?.weeklyRemainingPct ?? '';
    };
    $('openQuotaSettingsBtn')?.addEventListener('click', () => {
      populateQs('codex');
      qsDialog?.showModal();
    });
    $('closeQuotaModalBtn')?.addEventListener('click', () => qsDialog?.close());
    $('qsAgentSelect')?.addEventListener('change', (e) => populateQs(e.target.value));
    $('clearOverrideBtn')?.addEventListener('click', async () => {
      const agent = $('qsAgentSelect').value;
      await api('/api/quota/settings', { method: 'POST', body: { agent, manualOverride: null } });
      await loadQuota();
      populateQs(agent);
      showToast('已清除手动覆盖');
    });
    $('quotaSettingsForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const agent = $('qsAgentSelect').value;
      const ov5 = $('qsOverride5h').value !== '' ? Number($('qsOverride5h').value) : null;
      const ov7 = $('qsOverride7d').value !== '' ? Number($('qsOverride7d').value) : null;
      await api('/api/quota/settings', {
        method: 'POST',
        body: {
          agent,
          warnThresholdPct: Number($('qsWarnThreshold').value || 15),
          fiveHourLimit: $('qsFiveHourLimit').value ? Number($('qsFiveHourLimit').value) : null,
          weeklyLimit: $('qsWeeklyLimit').value ? Number($('qsWeeklyLimit').value) : null,
          manualOverride: ov5 !== null || ov7 !== null ? { ...(ov5 !== null ? { fiveHourRemainingPct: ov5 } : {}), ...(ov7 !== null ? { weeklyRemainingPct: ov7 } : {}) } : null,
        },
      });
      await loadQuota();
      qsDialog.close();
      showToast('配额设置已保存');
    });

    // 共享产物抽屉表单
    $('toggleNewArtifactBtn')?.addEventListener('click', () => $('newArtifactForm')?.classList.toggle('hidden'));
    $('cancelNewArtBtn')?.addEventListener('click', () => $('newArtifactForm')?.classList.add('hidden'));
    $('newArtifactForm')?.addEventListener('submit', async (e) => {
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
      $('newArtifactForm').classList.add('hidden');
      await loadArtifacts();
      await selectArtifact(res.artifact.id);
      showToast('共享产物已保存');
    });
    $('artifactFilterForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      loadArtifacts();
    });
    $('copyArtifactBtn')?.addEventListener('click', async () => {
      if (!state.selectedArtifact) return;
      await navigator.clipboard.writeText(state.selectedArtifact.content);
      showToast('已复制产物正文');
    });

    // 工作流抽屉表单
    $('toggleNewWfBtn')?.addEventListener('click', () => $('newWorkflowForm')?.classList.toggle('hidden'));
    $('cancelNewWfBtn')?.addEventListener('click', () => $('newWorkflowForm')?.classList.add('hidden'));
    $('newWorkflowForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const res = await api('/api/workflows', {
        method: 'POST',
        body: {
          projectPath: $('wfProjectSelect').value,
          title: $('wfTitleInput').value.trim(),
          planContent: $('wfPlanInput').value,
        },
      });
      $('newWorkflowForm').reset();
      $('newWorkflowForm').classList.add('hidden');
      await loadWorkflows();
      await selectWorkflow(res.workflow.id);
    });
    $('cancelReviseBtn')?.addEventListener('click', () => $('revisePlanForm')?.classList.add('hidden'));
    $('revisePlanForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedWorkflowId) return;
      await api(`/api/workflows/${encodeURIComponent(state.selectedWorkflowId)}/revise`, {
        method: 'POST',
        body: { revisedContent: $('reviseContentInput').value },
      });
      $('revisePlanForm').classList.add('hidden');
      await loadWorkflows();
    });
    $('approvalForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedWorkflowId) return;
      await api(`/api/workflows/${encodeURIComponent(state.selectedWorkflowId)}/approve`, {
        method: 'POST',
        body: {
          executor: $('approvalExecutorSelect').value,
          sandbox: $('approvalSandboxSelect').value,
          note: $('approvalNoteInput').value.trim(),
        },
      });
      await Promise.allSettled([loadWorkflows(), loadRuns(), loadQuota()]);
      showToast('已批准并开始执行');
    });
    $('rejectToReviseBtn')?.addEventListener('click', async () => {
      if (!state.selectedWorkflowId) return;
      await api(`/api/workflows/${encodeURIComponent(state.selectedWorkflowId)}/reject`, {
        method: 'POST',
        body: { note: $('approvalNoteInput').value.trim() || '打回修订' },
      });
      await loadWorkflows();
    });
  }

  async function refreshAll() {
    await Promise.allSettled([
      loadHealth(),
      loadQuota(),
      loadAgyCalibrations(),
      loadProjects(),
      loadAllModels(),
      loadAllSessions(),
      loadRuns(),
      loadArtifacts(),
      loadWorkflows(),
    ]);
    syncComposerAgentUI();
    if (window.AgentsManagerPlanner?.refresh) {
      await window.AgentsManagerPlanner.refresh().catch(() => {});
    }
  }

  window.AgentsManagerUI = {
    getSpecPrefix,
    state,
    $,
    el,
    api,
    showToast,
    formatTime,
    formatDateTime,
    projectDisplayName,
    findProjectByPath,
    createAgentAvatarSvg,
    renderMarkdownDom,
    renderChatWorkspace,
    updateTopbarBreadcrumb,
    closeAllPopovers,
    loadQuota,
    loadRuns,
    loadProjects,
    AGENT_LABELS,
    MODE_LABELS,
    REASONING_LABELS,
  };

  initTheme();
  hydrateAvatarSlots();
  if ($('dispatchAgentSelect') && ['agy', 'codex', 'deepseek'].includes(state.sidebarClient)) {
    $('dispatchAgentSelect').value = state.sidebarClient;
  }
  renderSidebarClientTabs();
  bindEvents();
  refreshAll();

  // 仅在页面可见时静默轮询：每 15 秒刷新本地运行与计划状态（纯 SQLite），每 60 秒刷新一次三端额度
  let pollTickCount = 0;
  setInterval(() => {
    if (document.hidden) return;
    pollTickCount += 1;
    const tasks = [loadRuns()];
    if (pollTickCount % 4 === 0) {
      tasks.push(loadQuota());
    }
    Promise.allSettled(tasks).catch(() => {});
    if (window.AgentsManagerPlanner?.refreshQuiet) {
      window.AgentsManagerPlanner.refreshQuiet().catch(() => {});
    }
  }, 15000);
})();

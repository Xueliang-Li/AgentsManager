'use strict';

const { DEFAULT_PROTOCOL_VERSION } = require('./protocol');
const { resolveEffectiveSandbox } = require('../adapters/codex-adapter');

const TOOL_DEFINITIONS = [
  {
    name: 'hub_get_quota',
    description:
      'Returns Codex and AGY quota, DeepSeek API balance when configured, and a non-binding low-quota advisory.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'hub_list_projects',
    description:
      'Lists registered and auto-discovered local project directories tracked by AgentsManager.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_list_sessions',
    description:
      'Lists recent sessions for Codex, Antigravity, or DeepSeek Harness, optionally filtered by projectPath.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agent id: codex, agy, or deepseek' },
        projectPath: { type: 'string' },
        deepseekDesktop: { type: 'boolean', description: 'List only sessions registered in DSH desktop workspaces.' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['agent'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_dispatch',
    description:
      'Dispatches to Codex, Antigravity, or DeepSeek Harness and returns the run status and result. Only a succeeded run has completed; inbox_pending is still awaiting processing. Failed or cancelled dispatches are tool errors. Provide projectPath and exact sessionTitle to resolve an existing session in one call. Use compact for a shorter reply.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Target agent id (codex, agy, or deepseek)' },
        projectPath: { type: 'string' },
        sessionId: { type: 'string' },
        sessionTitle: { type: 'string', description: 'Exact title of one session in projectPath. Alternative to sessionId.' },
        compact: { type: 'boolean', description: 'Return only run ID, session ID, status, answer, error and artifact ID.' },
        mode: { type: 'string', enum: ['review', 'ask', 'execute'] },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        useSessionQueue: {
          type: 'boolean',
          description: 'Use Codex’s existing session queue, including when a desktop writer holds the session. Set only for an ask with a sessionId. Omit sandbox, model and reasoningEffort to inherit the existing session settings.',
        },
        prompt: { type: 'string' },
        depth: { type: 'integer', minimum: 0 },
        parentRunId: { type: 'string' },
        deepseekDesktop: { type: 'boolean', description: 'Dispatch to the DSH desktop workspace and use its native session owner.' },
        requireReply: { type: 'boolean', description: 'Require an AGY reply instead of adding the request to its inbox.' },
        workflowId: { type: 'string' },
        artifactTitle: { type: 'string' },
      },
      required: ['agent', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_save_artifact',
    description:
      'Saves a plan, review, revised_plan, execution_result, or note into the shared SQLite artifact cache.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        workflowId: { type: 'string' },
        runId: { type: 'string' },
        authorAgent: { type: 'string' },
        kind: { type: 'string', enum: ['plan', 'review', 'revised_plan', 'execution_result', 'note'] },
        title: { type: 'string' },
        content: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['authorAgent', 'title', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_read_artifact',
    description: 'Reads the full content and metadata of a cached shared artifact by id.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_search_artifacts',
    description:
      'Searches shared cached artifacts by projectPath, workflowId, kind, authorAgent, or keyword query.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        workflowId: { type: 'string' },
        kind: { type: 'string' },
        authorAgent: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_workflow_create',
    description:
      'Creates a new structured Plan -> Review -> Revise -> Approve -> Execute workflow with an initial plan artifact.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        title: { type: 'string' },
        planContent: { type: 'string' },
        authorAgent: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['projectPath', 'title', 'planContent'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_workflow_run_review',
    description:
      'Runs Codex in forced read-only sandbox mode to review the workflow plan and saves the review artifact.',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string' },
        sessionId: { type: 'string' },
        instructions: { type: 'string' },
      },
      required: ['workflowId'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_workflow_submit_revision',
    description:
      'Saves AGY revised plan and transitions workflow to awaiting_approval with a live quota advisory for user confirmation.',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string' },
        revisedContent: { type: 'string' },
        title: { type: 'string' },
        authorAgent: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['workflowId', 'revisedContent'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_workflow_status',
    description:
      'Gets detailed status, linked artifact IDs, approval decision, and live quota advisory for a workflow (or lists recent workflows if workflowId omitted).',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_list_inbox',
    description:
      'Lists pending tasks queued for Antigravity (AGY) in inbox_pending status.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_complete_inbox_run',
    description:
      'Completes a pending AGY inbox run, persists output as a shared artifact, and syncs any linked workflow.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        outputText: { type: 'string' },
        sessionId: { type: 'string' },
        status: { type: 'string', enum: ['succeeded', 'failed'] },
        errorMessage: { type: 'string' },
        saveArtifact: { type: 'boolean' },
      },
      required: ['runId', 'outputText'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_schedule_dispatch',
    description:
      'Schedules a single agent dispatch to fire at a specific time (runAt), when quota recovers (quota_ready), or both (time_and_quota), with optional pre-authorized fallback model/agent.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string' },
        agent: { type: 'string', enum: ['codex', 'agy', 'deepseek'] },
        projectPath: { type: 'string' },
        projectId: { type: 'string' },
        sessionId: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        mode: { type: 'string', enum: ['ask', 'review', 'execute'] },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        fastMode: { type: 'boolean' },
        requireReply: { type: 'boolean' },
        deepseekDesktop: { type: 'boolean' },
        prompt: { type: 'string' },
        triggerType: { type: 'string', enum: ['at_time', 'quota_ready', 'time_and_quota'] },
        runAt: { type: 'string', description: 'ISO-8601 timestamp when to run.' },
        minRemainingPct: { type: 'number', minimum: 0, maximum: 100 },
        onQuotaShortage: { type: 'string', enum: ['auto_fallback', 'wait_quota', 'pause_confirm'] },
        fallback: {
          type: 'object',
          properties: {
            agent: { type: 'string', enum: ['codex', 'agy', 'deepseek'] },
            model: { type: 'string' },
            reasoningEffort: { type: 'string' },
            projectPath: { type: 'string' },
            sessionId: { type: 'string' },
          },
        },
      },
      required: ['agent', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_list_schedules',
    description:
      'Lists scheduled / quota-waiting single dispatches tracked by AgentsManager.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        agent: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_cancel_schedule',
    description:
      'Cancels a pending or quota-waiting scheduled dispatch by jobId.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_plan_create',
    description:
      'Creates a structured multi-task Spec -> Plan orchestration with per-task agent (codex/agy/deepseek), model, project, session (or @from:prev), dependencies, schedule/quota trigger, and fallback model/agent policy.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        goal: { type: 'string' },
        specSummary: { type: 'string' },
        specArtifactId: { type: 'string' },
        defaultProjectPath: { type: 'string' },
        autoStart: { type: 'boolean', description: 'Optional: immediately start the plan after creation.' },
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              key: { type: 'string' },
              seq: { type: 'integer', minimum: 1 },
              title: { type: 'string' },
              prompt: { type: 'string' },
              dependsOn: { type: 'array', items: { type: ['string', 'integer'] } },
              agent: { type: 'string', enum: ['codex', 'agy', 'deepseek'] },
              projectPath: { type: 'string' },
              projectId: { type: 'string' },
              sessionId: { type: 'string', description: 'Optional existing sessionId or @from:prev / @from:<taskId>.' },
              model: { type: 'string' },
              reasoningEffort: { type: 'string' },
              mode: { type: 'string', enum: ['ask', 'review', 'execute'] },
              sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
              fastMode: { type: 'boolean' },
              requireReply: { type: 'boolean' },
              deepseekDesktop: { type: 'boolean' },
              triggerType: { type: 'string', enum: ['immediate', 'at_time', 'quota_ready', 'time_and_quota'] },
              runAt: { type: 'string' },
              minRemainingPct: { type: 'number', minimum: 0, maximum: 100 },
              onQuotaShortage: { type: 'string', enum: ['auto_fallback', 'wait_quota', 'pause_confirm'] },
              fallback: {
                type: 'object',
                properties: {
                  agent: { type: 'string', enum: ['codex', 'agy', 'deepseek'] },
                  model: { type: 'string' },
                  reasoningEffort: { type: 'string' },
                  projectPath: { type: 'string' },
                  sessionId: { type: 'string' },
                },
              },
            },
            required: ['title', 'prompt', 'agent'],
          },
        },
      },
      required: ['title', 'tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_plan_status',
    description:
      'Returns detailed status and tasks for a multi-task plan by planId, or lists all recent plans if planId is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_plan_control',
    description:
      'Controls a multi-task plan (start/pause/cancel) or a specific task within it (run_now/retry/use_fallback/force_primary/wait_quota/skip/cancel).',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string' },
        taskId: { type: 'string', description: 'Omit to control the whole plan; provide to control a single task.' },
        action: {
          type: 'string',
          enum: ['start', 'pause', 'cancel', 'run_now', 'retry', 'use_fallback', 'force_primary', 'wait_quota', 'skip'],
        },
      },
      required: ['planId', 'action'],
      additionalProperties: false,
    },
  },
];

function toolSuccess(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: false,
  };
}

function toolError(message, details) {
  const body = details ? { error: message, details } : { error: message };
  return {
    content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
    structuredContent: body,
    isError: true,
  };
}

function createMcpHandler({
  repo,
  registry,
  workflowService,
  schedulerEngine = null,
  planService = null,
  getQuotaReport,
  dispatchTurn,
  mcpParentRunId = null,
  maxDepth = 3,
  serverInfo = { name: 'agents-manager', version: '1.0.0' },
} = {}) {
  if (!repo) throw new Error('createMcpHandler requires repo');
  if (!registry) throw new Error('createMcpHandler requires registry');
  if (!workflowService) throw new Error('createMcpHandler requires workflowService');
  if (typeof getQuotaReport !== 'function') throw new Error('createMcpHandler requires getQuotaReport');

  async function defaultDispatch(args) {
    const {
      agent,
      projectPath = '',
      sessionId = null,
      mode = 'ask',
      sandbox,
      prompt,
      depth = 0,
      parentRunId = null,
      workflowId = null,
      artifactTitle,
    } = args;

    let effectiveDepth = Number(depth || 0);
    if (parentRunId) {
      const parentRun = repo.getRun(parentRunId);
      if (parentRun) {
        effectiveDepth = Math.max(effectiveDepth, Number(parentRun.depth || 0) + 1);
      }
    }
    if (effectiveDepth >= maxDepth) {
      throw new Error(
        `Recursion depth guard triggered: effective depth ${effectiveDepth} >= maxDepth (${maxDepth}). Refusing nested dispatch.`
      );
    }

    const adapter = registry.require(agent);
    const effectiveSandbox =
      agent === 'codex'
        ? resolveEffectiveSandbox({ mode, sandbox })
        : mode === 'review'
        ? 'read-only'
        : sandbox || (mode === 'execute' ? 'workspace-write' : 'read-only');

    if (projectPath && String(projectPath).trim()) {
      repo.upsertProject({ path: projectPath, source: 'manual' });
    }

    const run = repo.createRun({
      agent,
      projectPath,
      sessionId,
      mode,
      sandbox: effectiveSandbox,
      prompt,
      status: 'running',
      depth: effectiveDepth,
      parentRunId,
      workflowId,
    });

    const result = await adapter.runTurn({
      runId: run.id,
      projectPath: run.projectPath,
      sessionId: sessionId || undefined,
      mode,
      sandbox: effectiveSandbox,
      prompt,
    });

    const isTerminal = result.status !== 'inbox_pending' && result.status !== 'running';
    const updatedRun = repo.updateRun(run.id, {
      status: result.status,
      sessionId: result.sessionId || run.sessionId,
      outputText: result.outputText || '',
      sandbox: result.sandbox || effectiveSandbox,
      finishedAt: isTerminal ? new Date().toISOString() : null,
      errorMessage: result.errorMessage || null,
    });

    let artifact = null;
    if (updatedRun.status === 'succeeded' && updatedRun.outputText.trim()) {
      const kind =
        mode === 'review' ? 'review' : mode === 'execute' ? 'execution_result' : 'note';
      artifact = repo.saveArtifact({
        projectPath: updatedRun.projectPath,
        workflowId: updatedRun.workflowId,
        runId: updatedRun.id,
        authorAgent: agent,
        kind,
        title: artifactTitle || `${agent.toUpperCase()} ${mode} output (${updatedRun.id})`,
        content: updatedRun.outputText,
        tags: [agent, mode, updatedRun.sandbox],
      });
    }

    return { run: updatedRun, artifact };
  }

  async function initialize(params = {}) {
    return {
      protocolVersion: params.protocolVersion || DEFAULT_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo,
    };
  }

  async function listTools() {
    return { tools: TOOL_DEFINITIONS };
  }

  async function callTool(params = {}) {
    const name = params.name;
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    try {
      switch (name) {
        case 'hub_get_quota': {
          const report = await getQuotaReport();
          return toolSuccess(report);
        }

        case 'hub_list_projects': {
          for (const adapter of registry.list()) {
            if (typeof adapter.discoverProjects === 'function') {
              for (const proj of adapter.discoverProjects()) {
                repo.upsertProject({
                  name: proj.name,
                  path: proj.path,
                  source: 'discovered',
                  lastUsedAt: proj.lastUsedAt,
                });
              }
            }
          }
          const projects = repo.listProjects({ limit: args.limit || 200 });
          return toolSuccess({ projects });
        }

        case 'hub_list_sessions': {
          if (!args.agent) return toolError('Missing required argument: agent');
          const adapter = registry.require(args.agent);
          const list = args.agent === 'deepseek' && args.deepseekDesktop ? adapter.listDesktopSessions : adapter.listSessions;
          const sessions = await list({
            projectPath: args.projectPath,
            projectId: args.projectId,
            limit: args.limit || 50,
          });
          return toolSuccess({ agent: args.agent, sessions });
        }

        case 'hub_dispatch': {
          if (!args.agent) return toolError('Missing required argument: agent');
          if (!args.prompt) return toolError('Missing required argument: prompt');
          const runner = typeof dispatchTurn === 'function' ? dispatchTurn : defaultDispatch;
          if (args.useSessionQueue && typeof dispatchTurn !== 'function') return toolError('Session queue requires the AgentsManager runtime');
          const dispatch = { ...args };
          if (mcpParentRunId) {
            const parent = repo.getRun(mcpParentRunId);
            if (!parent || parent.status !== 'running') return toolError('Parent run is no longer active');
            dispatch.parentRunId = parent.id;
            if (parent.sandbox === 'read-only' ||
                (parent.sandbox === 'workspace-write' && args.sandbox === 'danger-full-access')) {
              dispatch.sandbox = parent.sandbox;
            }
          }
          if (args.sessionTitle !== undefined) {
            const title = String(args.sessionTitle).trim();
            if (!title || !args.projectPath || args.sessionId) {
              return toolError('Use sessionTitle with projectPath and omit sessionId.');
            }
            const adapter = registry.require(args.agent);
            const list = args.agent === 'deepseek' && args.deepseekDesktop ? adapter.listDesktopSessions : adapter.listSessions;
            const recent = await list({ projectPath: args.projectPath, limit: 200 });
            const matches = recent.filter((session) => session.title === title);
            if (matches.length !== 1) {
              return toolError(matches.length ? 'More than one session has that title. Supply its sessionId.' : 'No recent session in the project has that title.');
            }
            dispatch.sessionId = matches[0].sessionId;
          }
          const result = await runner(dispatch);
          const { run, artifact } = result;
          const payload = args.compact ? { runId: run.id, sessionId: run.sessionId, status: run.status,
            outputText: run.outputText, errorMessage: run.errorMessage, artifactId: artifact?.id || null } : result;
          return { ...toolSuccess(payload), isError: run.status === 'failed' || run.status === 'cancelled' };
        }

        case 'hub_save_artifact': {
          const artifact = repo.saveArtifact({
            projectPath: args.projectPath || '',
            workflowId: args.workflowId || null,
            runId: args.runId || null,
            authorAgent: args.authorAgent,
            kind: args.kind || 'note',
            title: args.title,
            content: args.content,
            tags: args.tags || [],
          });
          return toolSuccess({ artifact });
        }

        case 'hub_read_artifact': {
          if (!args.id) return toolError('Missing required argument: id');
          const artifact = repo.getArtifact(args.id);
          if (!artifact) return toolError(`Artifact not found: ${args.id}`);
          return toolSuccess({ artifact });
        }

        case 'hub_search_artifacts': {
          const artifacts = repo.searchArtifacts({
            projectPath: args.projectPath,
            workflowId: args.workflowId,
            kind: args.kind,
            authorAgent: args.authorAgent,
            query: args.query,
            limit: args.limit || 50,
          });
          return toolSuccess({ artifacts });
        }

        case 'hub_workflow_create': {
          const created = workflowService.createPlanWorkflow({
            projectPath: args.projectPath,
            title: args.title,
            planContent: args.planContent,
            authorAgent: args.authorAgent || 'agy',
            tags: args.tags || [],
          });
          return toolSuccess(created);
        }

        case 'hub_workflow_run_review': {
          const reviewed = await workflowService.runCodexReview(args.workflowId, {
            sessionId: args.sessionId,
            instructions: args.instructions,
          });
          return toolSuccess(reviewed);
        }

        case 'hub_workflow_submit_revision': {
          const revised = await workflowService.submitRevisedPlan(args.workflowId, {
            revisedContent: args.revisedContent,
            title: args.title,
            authorAgent: args.authorAgent || 'agy',
            tags: args.tags || [],
          });
          return toolSuccess(revised);
        }

        case 'hub_workflow_status': {
          if (args.workflowId) {
            const detail = await workflowService.getWorkflowDetail(args.workflowId);
            if (!detail) return toolError(`Workflow not found: ${args.workflowId}`);
            return toolSuccess(detail);
          }
          const workflows = repo.listWorkflows({
            status: args.status,
            limit: args.limit || 30,
          });
          return toolSuccess({ workflows });
        }

        case 'hub_list_inbox': {
          const agy = registry.require('agy');
          const runs = agy.listInboxRuns({
            projectPath: args.projectPath,
            limit: args.limit || 50,
          });
          return toolSuccess({ runs });
        }

        case 'hub_complete_inbox_run': {
          if (!args.runId) return toolError('Missing required argument: runId');
          const agy = registry.require('agy');
          const run = agy.completeInboxRun(args.runId, {
            outputText: args.outputText,
            sessionId: args.sessionId,
            status: args.status || 'succeeded',
            errorMessage: args.errorMessage || null,
          });

          const workflowSync = workflowService.syncWorkflowFromRun(run.id);
          let artifact = workflowSync ? workflowSync.executionArtifact : null;

          if (!artifact && args.saveArtifact !== false && run.status === 'succeeded' && run.outputText.trim()) {
            const kind =
              run.mode === 'review' ? 'review' : run.mode === 'execute' ? 'execution_result' : 'note';
            artifact = repo.saveArtifact({
              projectPath: run.projectPath,
              workflowId: run.workflowId,
              runId: run.id,
              authorAgent: 'agy',
              kind,
              title: `AGY ${run.mode} output (${run.id})`,
              content: run.outputText,
              tags: ['agy', run.mode, 'inbox'],
            });
          }

          return toolSuccess({ run, artifact, workflowSync });
        }

        case 'hub_schedule_dispatch': {
          if (!schedulerEngine) return toolError('Scheduler engine is not enabled');
          const job = schedulerEngine.scheduleJob(args);
          return toolSuccess({ job });
        }

        case 'hub_list_schedules': {
          if (!schedulerEngine) return toolError('Scheduler engine is not enabled');
          const jobs = schedulerEngine.listJobs({
            status: args.status,
            agent: args.agent,
            limit: args.limit || 50,
          });
          return toolSuccess({ jobs });
        }

        case 'hub_cancel_schedule': {
          if (!schedulerEngine) return toolError('Scheduler engine is not enabled');
          if (!args.jobId) return toolError('Missing required argument: jobId');
          const job = schedulerEngine.cancelJob(args.jobId);
          return toolSuccess({ job });
        }

        case 'hub_plan_create': {
          if (!planService) return toolError('Plan service is not enabled');
          const created = planService.createPlan(args);
          if (args.autoStart) {
            const started = planService.startPlan(created.plan.id);
            return toolSuccess(started);
          }
          return toolSuccess(created);
        }

        case 'hub_plan_status': {
          if (!planService) return toolError('Plan service is not enabled');
          if (args.planId) {
            const detail = await planService.getPlanDetail(args.planId);
            if (!detail) return toolError(`Plan not found: ${args.planId}`);
            return toolSuccess(detail);
          }
          const plans = planService.listPlans({ status: args.status, limit: args.limit || 50 });
          return toolSuccess({ plans });
        }

        case 'hub_plan_control': {
          if (!planService) return toolError('Plan service is not enabled');
          if (!args.planId) return toolError('Missing required argument: planId');
          if (args.taskId) {
            const res = await planService.controlTask(args.planId, args.taskId, { action: args.action });
            return toolSuccess(res);
          }
          if (args.action === 'start') return toolSuccess(planService.startPlan(args.planId));
          if (args.action === 'pause') return toolSuccess(planService.pausePlan(args.planId));
          if (args.action === 'cancel') return toolSuccess(planService.cancelPlan(args.planId));
          return toolError(`Unsupported plan-level action: ${args.action}`);
        }

        default:
          return toolError(`Unknown tool: ${name}`);
      }
    } catch (err) {
      return toolError(err && err.message ? err.message : String(err));
    }
  }

  return {
    initialize,
    listTools,
    callTool,
    TOOL_DEFINITIONS,
  };
}

module.exports = {
  TOOL_DEFINITIONS,
  createMcpHandler,
};

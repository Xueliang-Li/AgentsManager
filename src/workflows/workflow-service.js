'use strict';

function buildReviewPrompt({ workflow, planArtifact, instructions }) {
  const parts = [
    'You are reviewing an implementation plan in READ-ONLY mode.',
    'Do NOT modify any files. Inspect the repository as needed, identify edge cases, missing tests, architecture/security risks, and suggest concrete improvements.',
    '',
    `Workflow Title: ${workflow.title}`,
    `Project Path: ${workflow.projectPath}`,
    '',
    '=== PLAN TO REVIEW ===',
    planArtifact ? planArtifact.content : '(No plan content provided)',
    '=== END PLAN ===',
  ];
  if (instructions && String(instructions).trim()) {
    parts.push('', 'Additional Review Instructions:', String(instructions).trim());
  }
  return parts.join('\n');
}

function buildExecutionPrompt({ workflow, planArtifact, reviewArtifact, instructions }) {
  const parts = [
    `Execute the approved implementation plan for "${workflow.title}" in workspace "${workflow.projectPath}".`,
    '',
    '=== APPROVED PLAN ===',
    planArtifact ? planArtifact.content : '(No plan content)',
    '=== END APPROVED PLAN ===',
  ];
  if (reviewArtifact && reviewArtifact.content) {
    parts.push('', '=== CODEX REVIEW NOTES (FOR REFERENCE) ===', reviewArtifact.content, '=== END REVIEW NOTES ===');
  }
  if (instructions && String(instructions).trim()) {
    parts.push('', 'User Approval / Execution Notes:', String(instructions).trim());
  }
  return parts.join('\n');
}

function createWorkflowService({
  repo,
  registry,
  getQuotaReport,
  onRunEvent,
  onRunStarted,
  onRunFinished,
} = {}) {
  if (!repo) throw new Error('WorkflowService requires repo');
  if (!registry) throw new Error('WorkflowService requires registry');
  if (typeof getQuotaReport !== 'function') throw new Error('WorkflowService requires getQuotaReport');

  function createPlanWorkflow({
    projectPath,
    title,
    planContent,
    authorAgent = 'agy',
    tags = [],
  }) {
    if (!projectPath || !String(projectPath).trim()) {
      throw new Error('projectPath is required');
    }
    if (!title || !String(title).trim()) {
      throw new Error('title is required');
    }
    if (!planContent || !String(planContent).trim()) {
      throw new Error('planContent is required');
    }

    const project = repo.upsertProject({ path: projectPath, source: 'manual' });
    const workflow = repo.createWorkflow({
      projectPath: project.path,
      title: String(title).trim(),
      status: 'drafting',
    });

    const planArtifact = repo.saveArtifact({
      projectPath: project.path,
      workflowId: workflow.id,
      authorAgent,
      kind: 'plan',
      title: `${workflow.title} — Initial Plan`,
      content: String(planContent),
      tags: Array.isArray(tags) ? tags : [],
    });

    const updated = repo.updateWorkflow(workflow.id, {
      planArtifactId: planArtifact.id,
    });

    return {
      workflow: updated,
      planArtifact,
    };
  }

  async function runCodexReview(
    workflowId,
    { sessionId, model, reasoningEffort, instructions, signal } = {}
  ) {
    const workflow = repo.getWorkflow(workflowId);
    if (!workflow) throw new Error(`Workflow not found: ${workflowId}`);
    if (!['drafting', 'revising', 'awaiting_approval'].includes(workflow.status)) {
      throw new Error(`Cannot run Codex review when workflow is in status "${workflow.status}"`);
    }

    const previousStatus = workflow.status;
    const planArtifact =
      (workflow.revisedArtifactId && repo.getArtifact(workflow.revisedArtifactId)) ||
      (workflow.planArtifactId && repo.getArtifact(workflow.planArtifactId));
    if (!planArtifact) {
      throw new Error(`Workflow ${workflowId} has no plan artifact to review`);
    }

    const codexAdapter = registry.require('codex');
    const prompt = buildReviewPrompt({ workflow, planArtifact, instructions });

    repo.updateWorkflow(workflowId, { status: 'reviewing' });

    const run = repo.createRun({
      agent: 'codex',
      projectPath: workflow.projectPath,
      sessionId: sessionId || null,
      mode: 'review',
      sandbox: 'read-only',
      prompt,
      status: 'running',
      workflowId: workflow.id,
      meta: { phase: 'review', planArtifactId: planArtifact.id },
    });

    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', forwardAbort, { once: true });
    }
    if (typeof onRunStarted === 'function') onRunStarted(run, controller);

    try {
      const result = await codexAdapter.runTurn({
        runId: run.id,
        projectPath: workflow.projectPath,
        sessionId: sessionId || undefined,
        mode: 'review',
        sandbox: 'read-only',
        model: model || undefined,
        reasoningEffort: reasoningEffort || undefined,
        prompt,
        signal: controller.signal,
        onEvent: (evt) => {
          if (typeof onRunEvent === 'function') onRunEvent(run.id, evt);
        },
      });

      const finishedRun = repo.updateRun(run.id, {
        status: result.status,
        sessionId: result.sessionId || run.sessionId,
        outputText: result.outputText || '',
        sandbox: 'read-only',
        finishedAt: new Date().toISOString(),
        errorMessage: result.errorMessage || null,
      });

      if (result.status !== 'succeeded') {
        repo.updateWorkflow(workflowId, { status: previousStatus });
        throw new Error(result.errorMessage || `Codex review ended with status "${result.status}"`);
      }

      const reviewArtifact = repo.saveArtifact({
        projectPath: workflow.projectPath,
        workflowId: workflow.id,
        runId: finishedRun.id,
        authorAgent: 'codex',
        kind: 'review',
        title: `${workflow.title} — Codex Review`,
        content: finishedRun.outputText || '(Empty review output)',
        tags: ['codex', 'review', 'read-only'],
      });

      const updatedWorkflow = repo.updateWorkflow(workflowId, {
        status: 'revising',
        reviewArtifactId: reviewArtifact.id,
      });

      return {
        workflow: updatedWorkflow,
        run: finishedRun,
        reviewArtifact,
      };
    } catch (err) {
      const latestRun = repo.getRun(run.id);
      if (latestRun && latestRun.status === 'running') {
        repo.updateRun(run.id, {
          status: 'failed',
          finishedAt: new Date().toISOString(),
          errorMessage: err.message,
        });
      }
      const latestWf = repo.getWorkflow(workflowId);
      if (latestWf && latestWf.status === 'reviewing') {
        repo.updateWorkflow(workflowId, { status: previousStatus });
      }
      throw err;
    } finally {
      if (signal) signal.removeEventListener('abort', forwardAbort);
      if (typeof onRunFinished === 'function') onRunFinished(run.id);
    }
  }

  async function submitRevisedPlan(
    workflowId,
    { revisedContent, title, authorAgent = 'agy', tags = [] } = {}
  ) {
    const workflow = repo.getWorkflow(workflowId);
    if (!workflow) throw new Error(`Workflow not found: ${workflowId}`);
    if (!['drafting', 'revising', 'awaiting_approval'].includes(workflow.status)) {
      throw new Error(`Cannot submit revised plan when workflow is in status "${workflow.status}"`);
    }
    if (!revisedContent || !String(revisedContent).trim()) {
      throw new Error('revisedContent is required');
    }

    const revisedArtifact = repo.saveArtifact({
      projectPath: workflow.projectPath,
      workflowId: workflow.id,
      authorAgent,
      kind: 'revised_plan',
      title: title || `${workflow.title} — Revised Plan`,
      content: String(revisedContent),
      tags: Array.isArray(tags) ? tags : [],
    });

    const quotaReport = await getQuotaReport();
    const recommendedExecutor = quotaReport?.advisory?.recommendedExecutor || 'codex';

    // Never set approvedExecutor here: explicit user confirmation is required.
    const updatedWorkflow = repo.updateWorkflow(workflowId, {
      status: 'awaiting_approval',
      revisedArtifactId: revisedArtifact.id,
      recommendedExecutor,
      approvedExecutor: null,
      approvedSandbox: null,
    });

    return {
      workflow: updatedWorkflow,
      revisedArtifact,
      quotaReport,
    };
  }

  function rejectToRevision(workflowId, { note = '' } = {}) {
    const workflow = repo.getWorkflow(workflowId);
    if (!workflow) throw new Error(`Workflow not found: ${workflowId}`);
    if (!['awaiting_approval', 'reviewing', 'drafting'].includes(workflow.status)) {
      throw new Error(`Cannot return workflow to revision from status "${workflow.status}"`);
    }
    return repo.updateWorkflow(workflowId, {
      status: 'revising',
      approvedExecutor: null,
      approvedSandbox: null,
      approvalNote: note ? String(note) : null,
    });
  }

  async function approveAndExecute(
    workflowId,
    { executor, sandbox, sessionId, model, reasoningEffort, note, instructions, signal } = {}
  ) {
    const workflow = repo.getWorkflow(workflowId);
    if (!workflow) throw new Error(`Workflow not found: ${workflowId}`);
    if (workflow.status !== 'awaiting_approval') {
      throw new Error(
        `Workflow must be in "awaiting_approval" status before execution (current: "${workflow.status}")`
      );
    }
    if (!executor || typeof executor !== 'string' || !executor.trim()) {
      throw new Error('Explicit executor selection (e.g. "codex" or "agy") is required for approval');
    }

    const chosenExecutor = executor.trim();
    const adapter = registry.require(chosenExecutor);
    const chosenSandbox = sandbox || 'workspace-write';

    const planArtifact =
      (workflow.revisedArtifactId && repo.getArtifact(workflow.revisedArtifactId)) ||
      (workflow.planArtifactId && repo.getArtifact(workflow.planArtifactId));
    const reviewArtifact = workflow.reviewArtifactId ? repo.getArtifact(workflow.reviewArtifactId) : null;

    const prompt = buildExecutionPrompt({
      workflow,
      planArtifact,
      reviewArtifact,
      instructions: instructions || note,
    });

    const run = repo.createRun({
      agent: chosenExecutor,
      projectPath: workflow.projectPath,
      sessionId: sessionId || null,
      mode: 'execute',
      sandbox: chosenSandbox,
      prompt,
      status: 'running',
      workflowId: workflow.id,
      meta: { phase: 'execute', approvedBy: 'user', approvalNote: note || null },
    });

    repo.updateWorkflow(workflowId, {
      status: 'executing',
      approvedExecutor: chosenExecutor,
      approvedSandbox: chosenSandbox,
      approvalNote: note ? String(note) : null,
      executionRunId: run.id,
    });

    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', forwardAbort, { once: true });
    }
    if (typeof onRunStarted === 'function') onRunStarted(run, controller);

    try {
      const result = await adapter.runTurn({
        runId: run.id,
        projectPath: workflow.projectPath,
        sessionId: sessionId || undefined,
        mode: 'execute',
        sandbox: chosenSandbox,
        model: model || undefined,
        reasoningEffort: reasoningEffort || undefined,
        prompt,
        signal: controller.signal,
        onEvent: (evt) => {
          if (typeof onRunEvent === 'function') onRunEvent(run.id, evt);
        },
      });

      const isTerminal = result.status !== 'inbox_pending' && result.status !== 'running';
      const updatedRun = repo.updateRun(run.id, {
        status: result.status,
        sessionId: result.sessionId || run.sessionId,
        outputText: result.outputText || '',
        sandbox: result.sandbox || chosenSandbox,
        finishedAt: isTerminal ? new Date().toISOString() : null,
        errorMessage: result.errorMessage || null,
      });

      if (result.status === 'inbox_pending') {
        return {
          workflow: repo.getWorkflow(workflowId),
          run: updatedRun,
          executionArtifact: null,
        };
      }

      if (result.status === 'succeeded') {
        const executionArtifact = repo.saveArtifact({
          projectPath: workflow.projectPath,
          workflowId: workflow.id,
          runId: updatedRun.id,
          authorAgent: chosenExecutor,
          kind: 'execution_result',
          title: `${workflow.title} — Execution Result (${chosenExecutor})`,
          content: updatedRun.outputText || '(Completed with empty output)',
          tags: [chosenExecutor, 'execution', chosenSandbox],
        });
        const completedWorkflow = repo.updateWorkflow(workflowId, { status: 'completed' });
        return {
          workflow: completedWorkflow,
          run: updatedRun,
          executionArtifact,
        };
      }

      // Failed or cancelled: move back to awaiting_approval so user can retry or switch executor.
      const revertedWorkflow = repo.updateWorkflow(workflowId, { status: 'awaiting_approval' });
      return {
        workflow: revertedWorkflow,
        run: updatedRun,
        executionArtifact: null,
      };
    } catch (err) {
      repo.updateRun(run.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        errorMessage: err.message,
      });
      repo.updateWorkflow(workflowId, { status: 'awaiting_approval' });
      throw err;
    } finally {
      if (signal) signal.removeEventListener('abort', forwardAbort);
      if (typeof onRunFinished === 'function') onRunFinished(run.id);
    }
  }

  function syncWorkflowFromRun(runId) {
    const run = repo.getRun(runId);
    if (!run || !run.workflowId) return null;
    const workflow = repo.getWorkflow(run.workflowId);
    if (!workflow || workflow.executionRunId !== run.id) return null;

    if (run.status === 'succeeded') {
      const existing = repo
        .searchArtifacts({ workflowId: workflow.id, kind: 'execution_result' })
        .find((a) => a.runId === run.id);
      const executionArtifact =
        existing ||
        repo.saveArtifact({
          projectPath: workflow.projectPath,
          workflowId: workflow.id,
          runId: run.id,
          authorAgent: run.agent,
          kind: 'execution_result',
          title: `${workflow.title} — Execution Result (${run.agent})`,
          content: run.outputText || '(Completed with empty output)',
          tags: [run.agent, 'execution', run.sandbox],
        });
      const updatedWorkflow = repo.updateWorkflow(workflow.id, { status: 'completed' });
      return { workflow: updatedWorkflow, run, executionArtifact };
    }

    if (run.status === 'failed' || run.status === 'cancelled') {
      const updatedWorkflow = repo.updateWorkflow(workflow.id, { status: 'awaiting_approval' });
      return { workflow: updatedWorkflow, run, executionArtifact: null };
    }

    return { workflow, run, executionArtifact: null };
  }

  async function getWorkflowDetail(workflowId, { includeQuota = true } = {}) {
    const workflow = repo.getWorkflow(workflowId);
    if (!workflow) return null;
    const planArtifact = workflow.planArtifactId ? repo.getArtifact(workflow.planArtifactId) : null;
    const reviewArtifact = workflow.reviewArtifactId ? repo.getArtifact(workflow.reviewArtifactId) : null;
    const revisedArtifact = workflow.revisedArtifactId ? repo.getArtifact(workflow.revisedArtifactId) : null;
    const executionRun = workflow.executionRunId ? repo.getRun(workflow.executionRunId) : null;
    const artifacts = repo.searchArtifacts({ workflowId: workflow.id, limit: 100 });
    const quotaReport = includeQuota ? await getQuotaReport() : null;

    return {
      workflow,
      planArtifact,
      reviewArtifact,
      revisedArtifact,
      executionRun,
      artifacts,
      quotaReport,
    };
  }

  return {
    createPlanWorkflow,
    runCodexReview,
    submitRevisedPlan,
    rejectToRevision,
    approveAndExecute,
    syncWorkflowFromRun,
    getWorkflowDetail,
  };
}

module.exports = {
  createWorkflowService,
};

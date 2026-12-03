import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectReviewContext, createIsolatedWorktree, getFullHeadSha, isGitRepo } from './git.mjs';
import {
  blockingFindingSignatures,
  loadPromptFile,
  renderReviewMarkdown,
  renderTemplate,
} from './prompts.mjs';
import {
  runAdversarialReview,
  runClaudeHeadless,
  runCodexExec,
} from './runners.mjs';
import {
  buildSkillHandoffSection,
  resolveSkills,
  stagePinnedSkills,
} from './skills.mjs';
import {
  atomicWriteJson,
  getTasksDir,
  loadWorkspaceConfig,
  readJsonSafe,
  writeHandoffFile,
} from './state.mjs';

/**
 * Dynamic Smart Router (A3):
 * Selects optimal 3-way collaboration strategy based on task characteristics unless overridden.
 */
export function chooseDynamicStrategy(taskText, { explicitStrategy = '', preferRace = false } = {}) {
  const valid = new Set([
    'claude-impl-codex-review',
    'codex-impl-claude-review',
    'dual-worktree-race',
  ]);
  if (explicitStrategy && valid.has(explicitStrategy)) {
    return { strategy: explicitStrategy, reason: `Explicitly requested strategy: ${explicitStrategy}` };
  }
  const lower = String(taskText || '').toLowerCase();

  const isRaceConditionBug = /\brace\s+condition\b/i.test(lower);
  if (
    preferRace ||
    (!isRaceConditionBug &&
      /\b(dual[- ]?worktree[- ]?race|race mode|compare approaches|two solutions|dual worktree|赛马|对比方案|两种实现)\b/i.test(
        lower,
      ))
  ) {
    return {
      strategy: 'dual-worktree-race',
      reason: 'Task asks to compare independent approaches or warrants high-stakes dual-worktree racing.',
    };
  }

  // Deep bug hunting, concurrency, algorithmic optimization, surgical backend/system fixes -> Codex writes, Claude reviews
  const codexBias =
    /\b(race condition|deadlock|memory leak|perf|benchmark|algorithm|parser|compiler|sql|migration|crypto|concurrency|flaky|segfault|竞态|死锁|性能|算法|底层|排查)\b/i.test(
      lower,
    );
  // Broad architecture, multi-file UI/refactor, feature scaffolding -> Claude writes, Codex reviews
  const claudeBias =
    /\b(ui|frontend|component|refactor|architecture|scaffold|docs|design system|migration plan|重构|前端|组件|架构|页面)\b/i.test(
      lower,
    );

  if (codexBias && !claudeBias) {
    return {
      strategy: 'codex-impl-claude-review',
      reason: 'Task is algorithmic/systems/bug-hunting heavy — routing implementation to Codex and architectural/adversarial review to Claude.',
    };
  }

  return {
    strategy: 'claude-impl-codex-review',
    reason: 'Routing primary implementation/refactoring to Claude Code and read-only Redacted Adversarial Review to Codex.',
  };
}

export function createOrchestrationTask(cwd, { goal, spec = '', strategy = '', maxRounds = 4 }) {
  const tasksDir = getTasksDir(cwd);
  const taskId = `task-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
  const taskDir = path.join(tasksDir, taskId);
  fs.mkdirSync(taskDir, { recursive: true });

  const routed = chooseDynamicStrategy(goal, { explicitStrategy: strategy });
  const specText = spec || `# Task Specification\n\n## Goal\n${goal}\n`;
  fs.writeFileSync(path.join(taskDir, 'spec.md'), specText, 'utf8');

  const state = {
    taskId,
    cwd: path.resolve(cwd),
    goal,
    strategy: routed.strategy,
    routeReason: routed.reason,
    phase: 'plan',
    round: 0,
    maxRounds: Math.max(1, Math.min(5, Number(maxRounds) || 4)),
    status: 'running',
    previousBlockingSignatures: [],
    rounds: [],
    worktrees: [],
    pinnedSkills: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  atomicWriteJson(path.join(taskDir, 'state.json'), state, 0o600);
  return { taskDir, state, specText };
}

export function saveOrchestrationState(taskDir, state) {
  state.updatedAt = new Date().toISOString();
  atomicWriteJson(path.join(taskDir, 'state.json'), state, 0o600);
  return state;
}

export function listOrchestrationTasks(cwd, { limit = 10 } = {}) {
  const tasksDir = path.join(path.resolve(cwd), '.ac', 'tasks');
  if (!fs.existsSync(tasksDir)) return [];
  const items = [];
  for (const name of fs.readdirSync(tasksDir)) {
    const st = readJsonSafe(path.join(tasksDir, name, 'state.json'), null);
    if (st && st.taskId) items.push(st);
  }
  return items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
}

/**
 * High-Autonomy Auto-Repair Orchestration Loop (up to maxRounds, default 4):
 *   Writer implements -> Redacted Read-Only Reviewer audits ->
 *   if critical/high findings exist (and not identical repeated loop) -> Writer fixes -> repeat!
 * Respects identical-finding circuit breaker & optional custom runner overrides for testing.
 */
export async function runAutoOrchestration({
  cwd,
  goal,
  spec = '',
  strategy = '',
  maxRounds,
  focus = '',
  model = '',
  effort = '',
  useWorktree = false,
  skills = [],
  skillOptions = {},
  promptsDir,
  schemasDir,
  dataDir,
  onStageChange,
  runners = {},
}) {
  const wsCfg = loadWorkspaceConfig(cwd, dataDir);
  const effectiveRounds = Math.max(1, Math.min(5, Number(maxRounds ?? wsCfg.maxAutoRounds ?? 4)));
  const oauthProtected = wsCfg.oauthProtected;

  // Resolve requested skills once up front (fail fast before mutating worktrees or launching agents)
  const resolvedSkills = Array.isArray(skills) && skills.length > 0
    ? resolveSkills(cwd, skills, skillOptions)
    : [];

  const { taskDir, state, specText } = createOrchestrationTask(cwd, {
    goal,
    spec,
    strategy,
    maxRounds: effectiveRounds,
  });

  const emitStage = (phase, detail = {}) => {
    state.phase = phase;
    saveOrchestrationState(taskDir, state);
    if (onStageChange) onStageChange({ taskId: state.taskId, phase, round: state.round, ...detail });
  };

  if (state.strategy === 'dual-worktree-race') {
    return runDualWorktreeRace({
      cwd,
      taskDir,
      state,
      specText,
      goal,
      model,
      effort,
      oauthProtected,
      resolvedSkills,
      promptsDir,
      emitStage,
      runners,
    });
  }

  const writer = state.strategy === 'codex-impl-claude-review' ? 'codex' : 'claude';
  const reviewer = writer === 'codex' ? 'claude' : 'codex';

  let workCwd = path.resolve(cwd);
  let createdWt = null;
  if (useWorktree) {
    createdWt = createIsolatedWorktree(cwd, { agent: writer, slug: state.taskId, carryDirty: true });
    workCwd = createdWt.worktreePath;
    state.worktrees.push(createdWt);
    saveOrchestrationState(taskDir, state);
  }

  // Stage pinned skill snapshots inside workCwd (guaranteed readable inside worktree/sandbox!)
  const pinnedSkills = resolvedSkills.length > 0 ? stagePinnedSkills(workCwd, resolvedSkills) : [];
  if (pinnedSkills.length > 0) {
    state.pinnedSkills = pinnedSkills.map((s) => ({
      name: s.name,
      qualifiedName: s.qualifiedName,
      hash: s.hash,
      bytes: s.bytes,
      stagedSkillPath: s.stagedSkillPath,
      sourcePath: s.sourcePath,
      advisories: s.advisories,
    }));
    saveOrchestrationState(taskDir, state);
  }

  // Capture baseline HEAD SHA before writer runs so committed changes CANNOT bypass adversarial review!
  const baselineHeadSha = isGitRepo(workCwd) ? getFullHeadSha(workCwd) : '';
  if (baselineHeadSha) {
    state.baselineHeadSha = baselineHeadSha;
    saveOrchestrationState(taskDir, state);
  }

  const execWriter = runners.execWriter || (async ({ prompt, round }) => {
    if (writer === 'codex') {
      return runCodexExec({
        cwd: workCwd,
        prompt,
        sandbox: 'workspace-write',
        approveForMe: true,
        model,
        effort,
        oauthProtected,
        role: 'writer',
      });
    }
    return runClaudeHeadless({
      cwd: workCwd,
      prompt,
      role: 'writer',
      permissionMode: 'acceptEdits',
      model,
      oauthProtected,
    });
  });

  const execReviewer = runners.execReviewer || (async ({ round }) =>
    runAdversarialReview({
      cwd: workCwd,
      reviewer,
      // Review cumulative diff since baselineHeadSha (covers commits + staged + unstaged + untracked!)
      scope: baselineHeadSha ? 'since-base' : 'uncommitted',
      base: baselineHeadSha,
      focus,
      // REDACTION RULE: pass ONLY specText + real git diff, NEVER writer's rationale!
      specContext: specText,
      model,
      effort,
      oauthProtected,
      promptsDir,
      schemasDir,
    })
  );

  const skillBlockFull = buildSkillHandoffSection(pinnedSkills);
  const skillBlockCompact = buildSkillHandoffSection(pinnedSkills, { compact: true });

  let writerPrompt = [
    `You are the ${writer.toUpperCase()} implementation engineer in an AC 3-way high-autonomy pipeline.`,
    `Task ID: ${state.taskId}`,
    createdWt ? `Worktree rule: Do NOT run git stash; use edits or WIP commits only.` : '',
    skillBlockFull ? `\n${skillBlockFull}` : '',
    '',
    specText,
    '',
    'Implement the task completely, run relevant tests, and keep changes clean and minimal.',
  ]
    .filter(Boolean)
    .join('\n');

  let finalReview = null;
  let haltedReason = '';

  for (let round = 1; round <= state.maxRounds; round += 1) {
    state.round = round;
    emitStage('impl', { writer, round });

    const implRes = await execWriter({ prompt: writerPrompt, round, writer, cwd: workCwd });
    const roundRecord = {
      round,
      writer,
      reviewer,
      implOk: Boolean(implRes.ok),
      implSessionId: implRes.sessionId || '',
      implSummary: String(implRes.output || '').slice(0, 1200),
      reviewVerdict: null,
      blockingCount: 0,
      circuitBroken: false,
    };

    if (!implRes.ok) {
      roundRecord.error = implRes.stderr || 'Writer failed';
      state.rounds.push(roundRecord);
      state.status = 'needs_human';
      haltedReason = `Writer (${writer}) failed in round ${round}: ${roundRecord.error}`;
      saveOrchestrationState(taskDir, state);
      break;
    }

    emitStage('review', { reviewer, round });
    const revRes = await execReviewer({ round, reviewer, cwd: workCwd });
    finalReview = revRes;
    const reviewObj = revRes?.review || { parsed: false, verdict: 'needs-attention', findings: [], summary: '' };
    const sigs = blockingFindingSignatures(reviewObj);

    roundRecord.reviewOk = Boolean(revRes?.ok);
    roundRecord.reviewParsed = Boolean(reviewObj.parsed);
    roundRecord.reviewVerdict = reviewObj.verdict;
    roundRecord.reviewSessionId = revRes?.sessionId || '';
    roundRecord.blockingCount = sigs.length;
    roundRecord.findings = reviewObj.findings || [];

    // Fail-closed: reviewer execution failure or unparseable schema output MUST NOT pass as approved!
    if (!revRes?.ok || !reviewObj.parsed) {
      roundRecord.error =
        !revRes?.ok
          ? revRes?.stderr || `Reviewer (${reviewer}) exited with error`
          : `Reviewer (${reviewer}) output failed strict review JSON schema parsing`;
      state.rounds.push(roundRecord);
      state.status = 'needs_human';
      haltedReason = `Review failed closed in round ${round}: ${roundRecord.error}. Escalating for human review.`;
      saveOrchestrationState(taskDir, state);
      break;
    }

    // Check pass condition strictly: process ok + schema parsed + explicit approve + zero critical/high findings
    if (reviewObj.verdict === 'approve' && sigs.length === 0) {
      state.rounds.push(roundRecord);
      state.status = 'completed';
      emitStage('done', { verdict: 'approve', round });
      break;
    }

    // Circuit breaker: identical blocking finding signatures across consecutive rounds
    const effectiveSigs =
      sigs.length > 0
        ? sigs
        : (reviewObj.findings || []).length > 0
          ? reviewObj.findings.map((f) => `${f.file}:${f.line_start}-${f.line_end}:${f.severity}`).sort()
          : [`verdict:${reviewObj.verdict}:${String(reviewObj.summary || '').slice(0, 120)}`];
    const prevKey = state.previousBlockingSignatures.join('|');
    const curKey = effectiveSigs.join('|');
    if (round > 1 && prevKey && prevKey === curKey) {
      roundRecord.circuitBroken = true;
      state.rounds.push(roundRecord);
      state.status = 'needs_human';
      haltedReason = `Circuit breaker triggered at round ${round}: identical blocking findings persisted (${curKey}). Escalating for human takeover.`;
      saveOrchestrationState(taskDir, state);
      break;
    }
    state.previousBlockingSignatures = effectiveSigs;
    state.rounds.push(roundRecord);
    saveOrchestrationState(taskDir, state);

    if (round === state.maxRounds) {
      state.status = 'needs_human';
      haltedReason = `Reached maxAutoRounds (${state.maxRounds}) with verdict "${reviewObj.verdict}" (${effectiveSigs.length} unresolved issue(s)). Escalating for human review.`;
      saveOrchestrationState(taskDir, state);
      break;
    }

    // Prepare next repair round handoff
    const reviewMd = renderReviewMarkdown(reviewObj, {
      reviewer,
      targetLabel: revRes.targetLabel,
      sessionId: revRes.sessionId,
    });
    const fixFile = writeHandoffFile(workCwd, `round-${round}-review-fixes`, reviewMd);
    writerPrompt = [
      `Round ${round + 1}/${state.maxRounds} automated repair pass.`,
      `Independent ${reviewer.toUpperCase()} adversarial review found blocking issues documented in: ${fixFile}`,
      skillBlockCompact ? `\n${skillBlockCompact}` : '',
      '',
      reviewMd,
      '',
      'Fix every critical/high finding cleanly, add/update regression tests, and verify tests pass.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  return {
    taskId: state.taskId,
    taskDir,
    strategy: state.strategy,
    routeReason: state.routeReason,
    status: state.status,
    roundsCompleted: state.round,
    maxRounds: state.maxRounds,
    haltedReason,
    worktree: createdWt,
    pinnedSkills,
    finalReview,
    state,
  };
}

/**
 * Dual-Worktree Race (A3):
 * Runs Claude Code and Codex in parallel inside two isolated dirty-carrying worktrees,
 * collects both diffs, and runs blind comparison via race-judge.md.
 */
async function runDualWorktreeRace({
  cwd,
  taskDir,
  state,
  specText,
  goal,
  model,
  effort,
  oauthProtected,
  resolvedSkills = [],
  promptsDir,
  emitStage,
  runners = {},
}) {
  emitStage('race_setup');
  const wtClaude = createIsolatedWorktree(cwd, { agent: 'claude', slug: `${state.taskId}-a`, carryDirty: true });
  const wtCodex = createIsolatedWorktree(cwd, { agent: 'codex', slug: `${state.taskId}-b`, carryDirty: true });
  state.worktrees = [wtClaude, wtCodex];

  // Stage identical content-addressed pinned skill snapshots into BOTH isolated worktrees
  const pinnedClaude = resolvedSkills.length > 0 ? stagePinnedSkills(wtClaude.worktreePath, resolvedSkills) : [];
  const pinnedCodex = resolvedSkills.length > 0 ? stagePinnedSkills(wtCodex.worktreePath, resolvedSkills) : [];
  if (pinnedClaude.length > 0) {
    state.pinnedSkills = pinnedClaude.map((s) => ({
      name: s.name,
      qualifiedName: s.qualifiedName,
      hash: s.hash,
      bytes: s.bytes,
      sourcePath: s.sourcePath,
      advisories: s.advisories,
    }));
  }
  saveOrchestrationState(taskDir, state);

  emitStage('race_impl', { worktrees: [wtClaude.worktreePath, wtCodex.worktreePath] });

  const buildRacePrompt = (pinned) => {
    const skillBlock = buildSkillHandoffSection(pinned);
    return [
      'You are competing in an AC Dual-Worktree Race. Implement the specification below cleanly and run tests.',
      'Worktree rule: Do NOT use `git stash`; keep changes in working tree or WIP commits.',
      skillBlock ? `\n${skillBlock}` : '',
      '',
      specText,
    ]
      .filter(Boolean)
      .join('\n');
  };

  const claudeRacePrompt = buildRacePrompt(pinnedClaude);
  const codexRacePrompt = buildRacePrompt(pinnedCodex);

  const runClaude = runners.runClaudeRace || (() =>
    runClaudeHeadless({
      cwd: wtClaude.worktreePath,
      prompt: claudeRacePrompt,
      role: 'writer',
      permissionMode: 'acceptEdits',
      model,
      oauthProtected,
    }));

  const runCodex = runners.runCodexRace || (() =>
    runCodexExec({
      cwd: wtCodex.worktreePath,
      prompt: codexRacePrompt,
      sandbox: 'workspace-write',
      approveForMe: true,
      model,
      effort,
      oauthProtected,
      role: 'writer',
    }));

  const [resClaude, resCodex] = await Promise.all([
    runClaude({ prompt: claudeRacePrompt, cwd: wtClaude.worktreePath, pinnedSkills: pinnedClaude }),
    runCodex({ prompt: codexRacePrompt, cwd: wtCodex.worktreePath, pinnedSkills: pinnedCodex }),
  ]);

  emitStage('race_judge');
  const diffClaude = collectReviewContext(wtClaude.worktreePath, { scope: 'uncommitted' });
  const diffCodex = collectReviewContext(wtCodex.worktreePath, { scope: 'uncommitted' });

  let judgeSummary = '';
  if (runners.runJudge) {
    judgeSummary = await runners.runJudge({ diffClaude, diffCodex, resClaude, resCodex });
  } else if (promptsDir && fs.existsSync(path.join(promptsDir, 'race-judge.md'))) {
    const tmpl = loadPromptFile(promptsDir, 'race-judge.md');
    const judgePrompt = renderTemplate(tmpl, {
      SPEC_CONTEXT: specText,
      LABEL_A: `Claude (${wtClaude.branch})`,
      DIFF_A: diffClaude.diff || '(no diff)',
      LABEL_B: `Codex (${wtCodex.branch})`,
      DIFF_B: diffCodex.diff || '(no diff)',
    });
    const judgeFile = writeHandoffFile(cwd, `race-judge-${state.taskId}`, judgePrompt);
    judgeSummary = `Dual-Worktree Race completed. Full side-by-side judge prompt saved to ${judgeFile}. AGY can inspect both diffs and call ac_worktree_manage(action="apply") on the winner.`;
  }

  state.round = 1;
  state.status = resClaude.ok || resCodex.ok ? 'completed' : 'needs_human';
  state.rounds.push({
    round: 1,
    kind: 'dual-worktree-race',
    claude: {
      ok: Boolean(resClaude.ok),
      worktreePath: wtClaude.worktreePath,
      branch: wtClaude.branch,
      changedFiles: diffClaude.changedFiles,
      sessionId: resClaude.sessionId || '',
    },
    codex: {
      ok: Boolean(resCodex.ok),
      worktreePath: wtCodex.worktreePath,
      branch: wtCodex.branch,
      changedFiles: diffCodex.changedFiles,
      sessionId: resCodex.sessionId || '',
    },
  });
  emitStage('done', { judgeSummary });

  return {
    taskId: state.taskId,
    taskDir,
    strategy: state.strategy,
    routeReason: state.routeReason,
    status: state.status,
    candidates: {
      claude: {
        ok: Boolean(resClaude.ok),
        worktreePath: wtClaude.worktreePath,
        branch: wtClaude.branch,
        changedFiles: diffClaude.changedFiles,
        stat: diffClaude.stat,
        pinnedSkills: pinnedClaude,
        outputPreview: String(resClaude.output || '').slice(0, 1200),
      },
      codex: {
        ok: Boolean(resCodex.ok),
        worktreePath: wtCodex.worktreePath,
        branch: wtCodex.branch,
        changedFiles: diffCodex.changedFiles,
        stat: diffCodex.stat,
        pinnedSkills: pinnedCodex,
        outputPreview: String(resCodex.output || '').slice(0, 1200),
      },
    },
    pinnedSkills: pinnedClaude,
    judgeSummary,
    state,
  };
}

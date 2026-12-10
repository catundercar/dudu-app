// GENERATED from shared/domain/steps.js@956c5078ef8e — DO NOT EDIT DIRECTLY
// Pure two-layer prompt-driven task plan (`task.plan` + `task.subplan`) parser & step state machine.

export const STEP_LABEL_UNITS = 24; // ~12 CJK chars or 24 ASCII chars for short step labels

export const PLAN_STRINGS = {
  en: {
    reviewing: 'Reviewing',
    planTitle: 'Steps',
    planProgress: (done, total) => `${done}/${total}`,
    planAutoReview: 'Auto-review',
    planAutoReviewTip: 'Auto-starts an independent reviewer on commit',
    planNoReview: 'No review',
    planNoReviewTip: 'No code review in this task plan',
    planRound: n => `R${n}`,
    planFoldedRounds: n => (n === 1 ? 'R1' : `R1–${n}`),
    planFallbackWork: 'Work',
    planFallbackReview: 'Review',
    planFallbackDone: 'Done',
    planPostStep: (done, total, step) => `${done}/${total} · ${step}`,
    depsTitle: 'Waiting',
    depsReady: 'Ready to dispatch',
    depsJumpTip: title => `Open ${title}`,
    depsAbandoned: 'Abandoned',
    depsMissing: 'Missing',
    substepsFoldTip: (done, total) => `${done}/${total} sub-steps`,
    detailReviewStepTip: 'Click to toggle review window',
  },
  zh: {
    reviewing: '审查中',
    planTitle: '步骤',
    planProgress: (done, total) => `${done}/${total}`,
    planAutoReview: '自动审',
    planAutoReviewTip: '提交后自动拉起独立审查',
    planNoReview: '免审',
    planNoReviewTip: '本任务计划不含代码审查',
    planRound: n => `第${n}轮`,
    planFoldedRounds: n => (n === 1 ? '第1轮' : `第1-${n}轮`),
    planFallbackWork: '执行',
    planFallbackReview: '审查',
    planFallbackDone: '完成',
    planPostStep: (done, total, step) => `${done}/${total} · ${step}`,
    depsTitle: '等待',
    depsReady: '可以派了',
    depsJumpTip: title => `跳转到 ${title}`,
    depsAbandoned: '已放弃',
    depsMissing: '不存在',
    substepsFoldTip: (done, total) => `${done}/${total} 个子步骤`,
    detailReviewStepTip: '点击开关审查小窗',
  },
};

/**
 * Look up a plan/steps i18n string from `PLAN_STRINGS`.
 *
 * @param {string} lang
 * @param {string} key
 * @param {...any} args
 * @returns {string}
 */
export function planWord(lang, key, ...args) {
  const table = PLAN_STRINGS[lang === 'zh' ? 'zh' : 'en'];
  const value = table[key];
  return typeof value === 'function' ? value(...args) : value ?? key;
}

/**
 * Infer a step's lifecycle anchor (`'work' | 'review' | 'merge' | 'custom'`) from
 * explicit `@anchor` tags or natural-language bilingual step text.
 *
 * @param {string | null | undefined} text
 * @returns {'work' | 'review' | 'merge' | 'custom'}
 */
export function inferStepAnchor(text) {
  const raw = String(text || '').trim();
  if (!raw) return 'custom';
  const tags = raw.match(/(?:^|\s)@(work|review|merge|custom|none)(?=\s|$)/gi);
  if (tags) {
    const k = tags[tags.length - 1].trim().slice(1).toLowerCase();
    return k === 'none' ? 'custom' : /** @type {'work' | 'review' | 'merge' | 'custom'} */ (k);
  }
  const negReviewRe = /(?:免|不|无需|不用|不做|跳过|无)(?:代码)?(?:审查|评审|复审|review)|\b(?:no|without|skip(?:ping)?)\s+(?:code\s+)?reviews?\b/i;
  const userSignoffRe = /(?:等你|用户|待你)(?:审查|审阅|确认|验收)|(?:和|与|给)用户|\b(?:your|user|human)\s+(?:review|sign-?off|approval|check)\b|\bwith\s+(?:the\s+)?(?:user|you|human)\b/i;
  const reviewHeadRe = /^\s*(?:(?:独立\s*)?(?:代码\s*)?(?:审查|复审|评审)|送审|(?:independent\s+)?(?:code\s+)?(?:re-?)?review(?:ing)?(?![a-z]))/i;
  const negMergeRe = /(?:不|无需|不用|暂不|先不|免)(?:合入|合并|合进|合到|合\s*(?:main|master|主分支|主线)|land)|\b(?:no|without|don'?t|do\s+not|not|skip(?:ping)?)\s+(?:code\s+)?(?:merge|land)(?:ing)?\b/gi;
  const mergeAnchorRe = /合进|合入|合到|合\s*(?:main|master|主分支|主线)|合并(?:进|入|到|\s*(?:main|master|主分支|主线|分支)|$)|(?:^|[^a-z])(?:pm\.py\s+)?land(?:\s+(?:to|into|on|in|branch|main|master)\b|\s*$)|(?:^|[^a-z])merge(?:\s+(?:to|into|with|branch|main|master|pr)\b|\s*$)/i;
  const coreWorkRe = /实现|开发|编码|修复|重构|调研|设计|翻译|\b(?:implement\w*|develop\w*|refactor\w*|research\w*|design\w*|translat\w*)\b/i;
  const customPostRe = /安装|装到|部署|发布|挂分支|待验收|等你|审阅|\b(?:install\w*|deploy\w*|release\w*|hold\w*|await\w*|sign-?off)\b/i;
  const workAnchorRe = /实现|开发|编写|编码|修复|改造|重构|调研|设计|出稿|交互稿|翻译|译为|修改|改动|调整|补充|补齐|盘点|迁移|优化|执行任务|\b(?:implement\w*|develop\w*|build\w*|code|coding|fix\w*|refactor\w*|research\w*|design\w*|translat\w*|modif\w*|updat\w*|migrat\w*|optimi[sz]\w*|patch\w*|writ(?:e|ing)|draft\w*)\b/i;

  const reviewMatch = reviewHeadRe.exec(raw);
  if (reviewMatch && !negReviewRe.test(raw) && !userSignoffRe.test(raw)) {
    const tail = raw.slice(reviewMatch[0].length);
    if (!workAnchorRe.test(tail) && !mergeAnchorRe.test(tail.replace(negMergeRe, ' '))) return 'review';
  }
  const mergeClean = raw.replace(negMergeRe, ' ');
  if (mergeAnchorRe.test(mergeClean)) return 'merge';
  if (customPostRe.test(raw) && !coreWorkRe.test(raw)) return 'custom';
  if (workAnchorRe.test(raw)) return 'work';
  return 'custom';
}

/**
 * Parse a `plan` or `subplan` field (semicolon/newline-delimited string, array, or `{ steps }`).
 *
 * @param {unknown} raw
 */
export function parsePlanItems(raw) {
  if (!raw) return [];
  let items;
  if (typeof raw === 'string') {
    items = raw.split(/[\n;；]/).map(s => s.trim()).filter(Boolean);
  } else if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'object') {
    const obj = /** @type {any} */ (raw);
    items = Array.isArray(obj.steps) ? obj.steps : Array.isArray(obj.items) ? obj.items : [];
  } else {
    return [];
  }
  const normState = (v, doneFlag) => {
    if (doneFlag === true) return 'done';
    const s = String(v || '').trim().toLowerCase();
    if (['done', 'completed', 'checked', 'x'].includes(s)) return 'done';
    if (['doing', 'in_progress', 'active', 'running', 'working', '>'].includes(s)) return 'doing';
    if (['todo', 'pending', 'open'].includes(s)) return 'todo';
    return '';
  };
  const normAnchor = v => {
    const s = String(v || '').trim().toLowerCase().replace(/^@/, '');
    if (['work', 'impl', 'execute', 'exec'].includes(s)) return 'work';
    if (s === 'review') return 'review';
    if (['merge', 'land'].includes(s)) return 'merge';
    if (s === 'custom' || s === 'none') return 'custom';
    return '';
  };
  const out = [];
  for (const item of items) {
    if (item == null) continue;
    let isObject = false;
    let text = '';
    let state = '';
    let explicitState = false;
    let explicitAnchor = '';
    let right = '';
    let at = '';
    let commit = '';
    let round = 0;
    if (typeof item === 'string') {
      text = item.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '');
    } else if (typeof item === 'object' && !Array.isArray(item)) {
      isObject = true;
      text = String(item.text ?? item.title ?? item.label ?? item.name ?? '').trim();
      const st = normState(item.state ?? item.status, item.done);
      if (st) { state = st; explicitState = true; }
      explicitAnchor = normAnchor(item.anchor ?? item.role ?? item.kind ?? item.tag);
      right = String(item.right || '');
      at = String(item.at || '');
      commit = String(item.commit || '');
      if (Number.isFinite(Number(item.round)) && Number(item.round) > 0) round = Math.floor(Number(item.round));
    } else {
      continue;
    }
    const prefix = /^\s*(?:\[([^\]]*)\]|([✓✔◌○]))\s*(.*)$/.exec(text);
    if (prefix) {
      const mark = (prefix[1] != null ? prefix[1] : prefix[2]).trim().toLowerCase();
      if (!explicitState) {
        if (['x', '✓', '✔'].includes(mark)) { state = 'done'; explicitState = true; }
        else if (['>', '*', '~', '◌'].includes(mark)) { state = 'doing'; explicitState = true; }
        else if (mark === '' || mark === '○') { state = 'todo'; explicitState = true; }
      }
      text = prefix[3].trim();
    }
    const tagRe = /(?:^|\s)@(work|review|merge|custom|none)(?=\s|$)/gi;
    let foundTag = '';
    text = text.replace(tagRe, (_, k) => { foundTag = k.toLowerCase(); return ' '; }).replace(/\s+/g, ' ').trim();
    if (!explicitAnchor && foundTag) explicitAnchor = normAnchor(foundTag);
    if (!text && foundTag) {
      text = { work: 'Work', review: 'Review', merge: 'Merge', custom: 'Step' }[foundTag] || '';
    }
    if (!text) continue;
    out.push({
      text,
      state: state || 'todo',
      explicitState,
      anchor: explicitAnchor || (isObject ? 'custom' : inferStepAnchor(text)),
      explicitAnchor: Boolean(explicitAnchor),
      right,
      at,
      commit,
      round,
    });
  }
  return out;
}

/**
 * Compute resolved step progression, review rounds, attached substeps, and rail summary for a task.
 *
 * @param {Record<string, any> | null | undefined} task
 * @param {{ lang?: string }} [options]
 */
export function taskSteps(task, { lang = 'en' } = {}) {
  const summarizeStep = raw => {
    const src = String(raw || '').trim();
    const notes = [];
    const stripped = src.replace(/（([^）]*)）|\(([^)]*)\)/g, (_, zhNote, enNote) => {
      const n = String(zhNote ?? enNote ?? '').trim();
      if (n) notes.push(n);
      return '';
    });
    const core = stripped.replace(/\s+/g, ' ').trim() || src;
    let units = 0;
    let cut = '';
    let clipped = false;
    for (const ch of core) {
      const w = ch.codePointAt(0) > 255 ? 2 : 1;
      if (units + w > STEP_LABEL_UNITS) { clipped = true; break; }
      cut += ch;
      units += w;
    }
    const shortText = clipped ? `${cut.trimEnd()}…` : core;
    const note = notes.join(' · ');
    const tip = shortText !== src ? src : '';
    return { shortText, note, tip };
  };
  const outer = parsePlanItems(task?.plan);
  const sub = parsePlanItems(task?.subplan);
  const status = String(task?.status || '');
  const rawRounds = Math.max(0, Number(task?.rounds) || 0, Array.isArray(task?.review_history) ? task.review_history.length : 0);
  const hasPlan = outer.length > 0;
  const hasSubplan = sub.length > 0;
  const substeps = sub.map((s, index) => ({ index, text: s.text, ...summarizeStep(s.text), state: s.state }));

  let steps;
  if (!hasPlan) {
    const hadReview = status === 'review' || Boolean(task?.review) || rawRounds > 0 ||
      (Array.isArray(task?.log) && task.log.some(e => /\bstatus=review\b/.test(String(e?.text || ''))));
    const templates = hadReview
      ? [
          { text: planWord(lang, 'planFallbackWork'), anchor: 'work' },
          { text: planWord(lang, 'planFallbackReview'), anchor: 'review' },
          { text: planWord(lang, 'planFallbackDone'), anchor: 'custom' },
        ]
      : [
          { text: planWord(lang, 'planFallbackWork'), anchor: 'work' },
          { text: planWord(lang, 'planFallbackDone'), anchor: 'custom' },
        ];
    const doneReview = Boolean(task?.review && ['done', 'merged', 'released'].includes(task.review.status));
    steps = templates.map((tpl, index) => {
      let state = 'todo';
      if (['done', 'released', 'merged'].includes(status)) {
        state = 'done';
      } else if (['abandoned', 'cancelled', 'proposed'].includes(status)) {
        state = 'todo';
      } else if (status === 'review') {
        state = tpl.anchor === 'work' ? 'done' : tpl.anchor === 'review' ? 'doing' : 'todo';
      } else if (status === 'paused') {
        if (hadReview && doneReview) state = tpl.anchor === 'work' || tpl.anchor === 'review' ? 'done' : 'todo';
        else state = tpl.anchor === 'work' ? 'doing' : 'todo';
      } else {
        state = tpl.anchor === 'work' ? 'doing' : 'todo';
      }
      return {
        index,
        text: tpl.text,
        ...summarizeStep(tpl.text),
        state,
        anchor: tpl.anchor,
        right: '',
        at: '',
        commit: '',
        round: 0,
        substeps: null,
        subProgress: null,
      };
    });
    if (['done', 'released', 'merged', 'review'].includes(status)) {
      for (const s of substeps) if (s.state === 'doing') s.state = 'done';
    } else if (['abandoned', 'cancelled', 'proposed'].includes(status)) {
      for (const s of substeps) if (s.state === 'doing') s.state = 'todo';
    }
  } else {
    steps = outer.map((item, index) => ({
      index,
      text: item.text,
      ...summarizeStep(item.text),
      state: item.state,
      anchor: item.anchor,
      right: item.right,
      at: item.at,
      commit: item.commit,
      round: item.round,
      substeps: null,
      subProgress: null,
    }));
    const closeDoingSub = () => {
      for (const s of substeps) if (s.state === 'doing') s.state = 'done';
    };
    if (['done', 'released'].includes(status)) {
      for (const s of steps) s.state = 'done';
      closeDoingSub();
    } else if (['abandoned', 'cancelled'].includes(status)) {
      for (const s of steps) if (s.state === 'doing') s.state = 'todo';
      for (const s of substeps) if (s.state === 'doing') s.state = 'todo';
    } else if (status === 'proposed') {
      for (const s of steps) if (s.state === 'doing') s.state = 'todo';
      for (const s of substeps) if (s.state === 'doing') s.state = 'todo';
    } else if (status === 'paused') {
      // Preserve recorded step states while paused.
    } else if (status === 'merged' || (status === 'in_progress' && Boolean(task?.landed || task?.merged_at))) {
      closeDoingSub();
      let mi = -1;
      for (let i = steps.length - 1; i >= 0; i--) if (steps[i].anchor === 'merge') { mi = i; break; }
      if (mi >= 0) {
        for (let i = 0; i <= mi; i++) steps[i].state = 'done';
        const nextIdx = steps.findIndex((s, i) => i > mi && s.state !== 'done');
        for (let i = mi + 1; i < steps.length; i++) {
          if (i === nextIdx) steps[i].state = 'doing';
          else if (steps[i].state === 'doing') steps[i].state = 'todo';
        }
      } else if (status === 'merged') {
        for (const s of steps) s.state = 'done';
      }
    } else if (status === 'review') {
      closeDoingSub();
      let ri = steps.findIndex(s => s.anchor === 'review' && s.state !== 'done');
      if (ri < 0) {
        for (let i = steps.length - 1; i >= 0; i--) if (steps[i].anchor === 'review') { ri = i; break; }
      }
      if (ri >= 0) {
        for (let i = 0; i < ri; i++) steps[i].state = 'done';
        steps[ri].state = 'doing';
        for (let i = ri + 1; i < steps.length; i++) if (steps[i].state === 'doing') steps[i].state = 'todo';
      } else {
        let wi = steps.findIndex(s => s.state === 'doing');
        if (wi < 0) wi = steps.findIndex(s => s.anchor === 'work' && s.state !== 'done');
        if (wi < 0) {
          for (let i = steps.length - 1; i >= 0; i--) if (steps[i].anchor === 'work') { wi = i; break; }
        }
        if (wi >= 0 && wi < steps.length - 1) {
          for (let i = 0; i <= wi; i++) steps[i].state = 'done';
          const nextIdx = steps.findIndex((s, i) => i > wi && s.state !== 'done');
          for (let i = wi + 1; i < steps.length; i++) {
            if (i === nextIdx) steps[i].state = 'doing';
            else if (steps[i].state === 'doing') steps[i].state = 'todo';
          }
        } else if (wi >= 0) {
          for (let i = 0; i < wi; i++) steps[i].state = 'done';
          steps[wi].state = 'doing';
        }
      }
    } else {
      // in_progress or blocked
      let di = steps.findIndex(s => s.state === 'doing');
      const unansweredBlocked = status === 'blocked' && !task?.answered;
      const reviewLive = Boolean(task?.review && !['done', 'merged', 'released', 'abandoned', 'cancelled', 'paused', 'proposed'].includes(task.review.status));
      if (di >= 0 && steps[di].anchor === 'review' && !reviewLive) {
        steps[di].state = 'todo';
        let wi = -1;
        for (let i = di - 1; i >= 0; i--) if (steps[i].anchor === 'work') { wi = i; break; }
        if (wi < 0 && di > 0) wi = 0;
        if (wi >= 0 && !(unansweredBlocked && steps[wi].state === 'done')) {
          steps[wi].state = 'doing';
          di = wi;
        } else {
          di = -1;
        }
      }
      if (di < 0) {
        let mergeDone = -1;
        for (let i = steps.length - 1; i >= 0; i--) {
          if (steps[i].anchor === 'merge' && steps[i].state === 'done') { mergeDone = i; break; }
        }
        if (mergeDone >= 0) {
          const next = steps.findIndex((s, i) => i > mergeDone && s.state === 'todo');
          if (next >= 0 && !(unansweredBlocked && steps[next].anchor === 'review' && !reviewLive)) {
            steps[next].state = 'doing';
          }
        } else {
          const workTodo = steps.findIndex(s => s.anchor === 'work' && s.state === 'todo');
          const anyTodo = steps.findIndex(s => s.state === 'todo');
          const pick = workTodo >= 0 ? workTodo : anyTodo;
          if (pick >= 0 && !(unansweredBlocked && steps[pick].anchor === 'review' && !reviewLive)) {
            steps[pick].state = 'doing';
          }
        }
      }
    }
  }

  const isOpenActive = !['done', 'merged', 'released', 'abandoned', 'cancelled', 'paused', 'proposed'].includes(status) &&
    !(status === 'blocked' && !task?.answered);
  const activeIndex = steps.findIndex(s => s.state === 'doing');
  const active = activeIndex >= 0 ? steps[activeIndex] : null;
  const hasPriorDoneMerge = activeIndex > 0 && steps.slice(0, activeIndex).some(s => s.anchor === 'merge' && s.state === 'done');
  const hasPriorDoneReviewNoMoreGates = activeIndex > 0 &&
    steps.slice(0, activeIndex).some(s => s.anchor === 'review' && s.state === 'done') &&
    !steps.slice(activeIndex).some(s => s.anchor === 'work' || s.anchor === 'review' || s.anchor === 'merge');
  const postGate = Boolean(hasPlan && isOpenActive && active && active.anchor === 'custom' &&
    (hasPriorDoneMerge || hasPriorDoneReviewNoMoreGates));

  const reviewOpen = status === 'review' ||
    Boolean(task?.review && !['done', 'merged', 'released', 'abandoned', 'cancelled', 'paused', 'proposed'].includes(task.review.status));
  const pastReview = postGate || steps.some(s => s.anchor === 'merge' && s.state === 'done') ||
    (steps.some(s => s.anchor === 'review' && s.state === 'done') && !steps.some(s => s.anchor === 'review' && s.state !== 'done'));
  let round = 0;
  let foldedRounds = 0;
  if (reviewOpen) {
    round = Math.max(1, rawRounds);
    foldedRounds = round > 1 ? round - 1 : 0;
  } else if (['in_progress', 'blocked'].includes(status) && !pastReview && rawRounds >= 1) {
    round = rawRounds + 1;
    foldedRounds = rawRounds;
  } else {
    round = 0;
    foldedRounds = rawRounds > 1 ? rawRounds - 1 : 0;
  }
  const foldedLabel = foldedRounds > 0 ? planWord(lang, 'planFoldedRounds', foldedRounds) : '';
  if (active && round > 1 && (active.anchor === 'review' || active.anchor === 'work')) {
    active.round = round;
  }

  let attachedSubsteps = [];
  if (hasSubplan && steps.length) {
    let attachIdx = -1;
    if (active && active.anchor === 'work') attachIdx = activeIndex;
    else if (active && active.anchor !== 'review' && active.anchor !== 'merge' && !postGate && !steps.some(s => s.anchor === 'work')) {
      attachIdx = activeIndex;
    } else {
      const bound = activeIndex >= 0 ? activeIndex : steps.length;
      for (let i = bound - 1; i >= 0; i--) if (steps[i].anchor === 'work' && steps[i].state === 'done') { attachIdx = i; break; }
      if (attachIdx < 0) for (let i = steps.length - 1; i >= 0; i--) if (steps[i].anchor === 'work' && steps[i].state === 'done') { attachIdx = i; break; }
      if (attachIdx < 0) for (let i = bound - 1; i >= 0; i--) if (steps[i].state === 'done') { attachIdx = i; break; }
      if (attachIdx < 0) attachIdx = steps.findIndex(s => s.anchor === 'work');
      if (attachIdx < 0) attachIdx = 0;
    }
    const subDone = substeps.filter(s => s.state === 'done').length;
    steps[attachIdx].substeps = substeps;
    steps[attachIdx].subProgress = { done: subDone, total: substeps.length };
    attachedSubsteps = substeps;
  }

  const done = steps.filter(s => s.state === 'done').length;
  const total = steps.length;
  const progress = total ? `${done}/${total}` : '';
  const pill = !hasPlan ? '' : postGate && active ? planWord(lang, 'planPostStep', done, total, active.shortText) : progress;
  const activeSubstep = attachedSubsteps.find(s => s.state === 'doing') || null;
  const noReview = Boolean(task?.no_review) || (hasPlan && !steps.some(s => s.anchor === 'review'));
  const autoReview = !noReview && task?.auto_review !== false && hasPlan && steps.some(s => s.anchor === 'review');
  const rail = [
    ...(foldedRounds > 0 ? [{ kind: 'folded', state: 'done', text: foldedLabel }] : []),
    ...steps.map(s => ({ kind: 'step', state: s.state, text: s.shortText, anchor: s.anchor, round: s.round })),
  ];
  return {
    hasPlan,
    hasSubplan,
    done,
    total,
    progress,
    pill,
    postGate,
    activeIndex,
    activeStep: active,
    activeSubstep,
    round,
    foldedRounds,
    foldedLabel,
    noReview,
    autoReview,
    paused: status === 'paused',
    steps,
    rail,
  };
}

/**
 * True when a task's active step is a post-merge/post-review custom step.
 *
 * @param {Record<string, any> | null | undefined} task
 * @returns {boolean}
 */
export function isPostGateTask(task) {
  if (!task?.plan) return false;
  return taskSteps(task).postGate;
}

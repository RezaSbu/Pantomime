import { INITIAL_CATEGORIES } from '../data/categories';
import { TAB_HARD_POOLS } from '../data/tab';
import {
  ActiveMatchState,
  AppSettings,
  CompletedMatch,
  Difficulty,
  GameSetupConfig,
  ScoreEvent,
  SecretDeckMode,
  WordItem,
} from '../types/game';
import { normalizePersianText } from '../utils/format';
import {
  getRoundTeamOrder,
  getSuddenDeathTeamOrder,
  resolveInitialStartIndex,
} from './roundManager';
import {
  calculateFoulPenalty,
  calculateSwapPenalty,
  calculateWordScore,
  computeTeamStandings,
  detectTopTiedTeams,
} from './scoringEngine';
import {
  createIdleTimer,
  getTimerSnapshot,
  pauseTimerState,
  resumeTimerState,
  startTimerState,
  stopTimerState,
} from './timerEngine';
import {
  selectGoldenChallengeWord,
  selectNextRegularWord,
  selectReplacementWord,
} from './wordSelector';

function uid(prefix: string, now = Date.now()): string {
  return `${prefix}_${now}_${Math.random().toString(36).slice(2, 8)}`;
}

export function makeComboKey(categoryId: string, difficulty: Difficulty): string {
  return `${categoryId}:${difficulty}`;
}

export function parseComboKey(key: string): { categoryId: string; difficulty: Difficulty } | null {
  const [categoryId, diff] = key.split(':');
  if (!categoryId || (diff !== 'easy' && diff !== 'medium' && diff !== 'hard')) {
    return null;
  }
  return { categoryId, difficulty: diff };
}

export function isComboUsedByTeam(
  match: ActiveMatchState,
  teamId: string,
  categoryId: string,
  difficulty: Difficulty
): boolean {
  const usedList = match.usedCombosByTeam?.[teamId] ?? [];
  return usedList.includes(makeComboKey(categoryId, difficulty));
}

export function getTeamUsedCombos(
  match: ActiveMatchState,
  teamId: string
): Array<{ key: string; categoryId: string; difficulty: Difficulty }> {
  const usedList = match.usedCombosByTeam?.[teamId] ?? [];
  const parsed: Array<{ key: string; categoryId: string; difficulty: Difficulty }> = [];
  for (const k of usedList) {
    const item = parseComboKey(k);
    if (item) {
      parsed.push({ key: k, ...item });
    }
  }
  return parsed;
}

function recordTeamComboLock(
  usedCombosByTeam: Record<string, string[]> | undefined,
  teamId: string,
  word: WordItem
): Record<string, string[]> {
  const base = usedCombosByTeam ?? {};
  if (word.kind === 'golden') return base;
  const key = makeComboKey(word.categoryId, word.difficulty);
  const current = base[teamId] ?? [];
  if (current.includes(key)) return base;
  return {
    ...base,
    [teamId]: [...current, key],
  };
}

function removeTeamComboLock(
  usedCombosByTeam: Record<string, string[]> | undefined,
  teamId: string,
  word: WordItem
): Record<string, string[]> {
  const base = usedCombosByTeam ?? {};
  if (word.kind === 'golden') return base;
  const key = makeComboKey(word.categoryId, word.difficulty);
  const current = base[teamId] ?? [];
  if (!current.includes(key)) return base;
  return {
    ...base,
    [teamId]: current.filter((item) => item !== key),
  };
}

export function isFinalRegularRound(match: ActiveMatchState): boolean {
  return !match.isSuddenDeath && match.currentRound === match.totalRounds;
}

export function createMatchState(
  config: GameSetupConfig,
  settings: AppSettings,
  now = Date.now(),
  rng: () => number = Math.random
): ActiveMatchState {
  const initialStartIndex = resolveInitialStartIndex(
    config.teams,
    config.startOrderMode,
    config.manualStartTeamId,
    rng
  );
  const roundTeamOrder = getRoundTeamOrder(config.teams, initialStartIndex, 1);

  const goldenUsedByTeam: Record<string, number> = {};
  const extraWrongGuessesByTeam: Record<string, number> = {};
  const usedCombosByTeam: Record<string, string[]> = {};
  const risk20UsedByTeam: Record<string, number> = {};
  for (const t of config.teams) {
    goldenUsedByTeam[t.id] = 0;
    extraWrongGuessesByTeam[t.id] = 0;
    usedCombosByTeam[t.id] = [];
    risk20UsedByTeam[t.id] = 0;
  }

  const allCategoryIds =
    config.selectedCategoryIds && config.selectedCategoryIds.length > 0
      ? config.selectedCategoryIds
      : INITIAL_CATEGORIES.map((c) => c.id);

  const allDifficulties: Difficulty[] =
    config.enabledDifficulties && config.enabledDifficulties.length > 0
      ? config.enabledDifficulties
      : ['easy', 'medium', 'hard'];

  return {
    id: uid('match', now),
    createdAt: now,
    updatedAt: now,
    teams: config.teams,
    totalRounds: Math.max(1, config.totalRounds),
    wordsPerTurn: Math.max(1, config.wordsPerTurn ?? 1),
    initialStartIndex,
    selectedCategoryIds: allCategoryIds,
    enabledDifficulties: allDifficulties,
    goldenEnabled: config.goldenEnabled ?? settings.goldenEnabled,
    secretDeckMode: config.secretDeckMode ?? settings.secretDeckMode ?? 'off',
    goldenOpportunitiesPerTeam: settings.goldenOpportunitiesPerTeam,
    currentRound: 1,
    currentTurnIndexInRound: 0,
    roundTeamOrder,
    isSuddenDeath: false,
    suddenDeathRound: 0,
    suddenDeathTeamIds: [],
    phase: 'PRE_TURN',
    currentSlot: null,
    turnCompletedEvents: [],
    allEvents: [],
    extraWrongGuessesByTeam,
    goldenUsedByTeam,
    risk20UsedByTeam,
    usedCombosByTeam,
    usedWordIds: [],
    categoryUsageCount: {},
    lastCategoryId: null,
    lastSimilarityTag: null,
    timer: {
      mode: settings.timerMode,
      status: 'idle',
      durationSec: null,
      startedAtTimestamp: null,
      accumulatedElapsedMs: 0,
    },
  };
}

export function getActiveTeam(match: ActiveMatchState) {
  const activeId = match.roundTeamOrder[match.currentTurnIndexInRound];
  return match.teams.find((t) => t.id === activeId) ?? match.teams[0];
}

/**
 * Golden Challenge is strictly unlocked ONLY on the FINAL regular round (currentRound === totalRounds),
 * and each team can use it at most once (goldenOpportunitiesPerTeam).
 */
export function canActiveTeamUseGolden(match: ActiveMatchState): boolean {
  if (!match.goldenEnabled || match.isSuddenDeath) return false;
  if (!isFinalRegularRound(match)) return false;
  const team = getActiveTeam(match);
  if (!team) return false;
  const used = match.goldenUsedByTeam[team.id] ?? 0;
  return used < match.goldenOpportunitiesPerTeam;
}

export const RISK20_TIME_SEC = 20;
export const RISK20_SUCCESS_POINTS = 20;
export const RISK20_FAILURE_POINTS = -5;

/**
 * Calculates per-team 20-second risk charges based on match length:
 * 1 opportunity per 5 rounds with a minimum floor of 1 for shorter matches.
 * e.g., 1-4 rounds -> 1, 5-9 rounds -> 1, 10-14 rounds -> 2, 15-19 rounds -> 3, 20-24 rounds -> 4.
 */
export function getRisk20Quota(totalRounds: number): number {
  return Math.max(1, Math.floor(totalRounds / 5));
}

/**
 * Returns remaining 20-second risk charges for a given team.
 */
export function getRisk20Remaining(match: ActiveMatchState, teamId: string): number {
  const quota = getRisk20Quota(match.totalRounds);
  const used = match.risk20UsedByTeam?.[teamId] ?? 0;
  return Math.max(0, quota - used);
}

/**
 * Checks if the current revealed turn slot is eligible for the 20-second risk:
 * - Must be in CONCEALED phase
 * - Word must be revealed to actor
 * - Difficulty must be Hard (6 points)
 * - Must be regular word kind (not golden)
 * - Category must NOT be children or proverb
 * - Active team must have remaining risk charges
 */
export function isRisk20Eligible(match: ActiveMatchState): boolean {
  if (match.phase !== 'CONCEALED') return false;
  const slot = match.currentSlot;
  if (!slot || !slot.isWordRevealedToActor) return false;
  const word = slot.word;
  if (word.difficulty !== 'hard') return false;
  if (word.kind !== 'regular') return false;
  if (
    word.categoryId === 'kids' ||
    word.categoryId === 'children' ||
    word.categoryId === 'proverbs' ||
    word.categoryId === 'proverb'
  ) {
    return false;
  }
  const team = getActiveTeam(match);
  if (!team) return false;
  return getRisk20Remaining(match, team.id) > 0;
}

/**
 * Toggles the 20-second risk mode on or off during CONCEALED phase.
 * Updates timer duration to 20s when activated, and restores word default time when deactivated.
 */
export function toggleRisk20ForCurrentTurn(match: ActiveMatchState): ActiveMatchState {
  if (!match.currentSlot) return match;
  if (!isRisk20Eligible(match) && !match.currentSlot.isRisk20Active) {
    return match;
  }
  const nextActive = !match.currentSlot.isRisk20Active;
  const durationSec = nextActive ? RISK20_TIME_SEC : match.currentSlot.word.defaultTimeSec;
  return {
    ...match,
    currentSlot: {
      ...match.currentSlot,
      isRisk20Active: nextActive,
    },
    timer: {
      ...match.timer,
      durationSec,
    },
  };
}

export const SECRET_DECK_HARD_POOLS = TAB_HARD_POOLS;

export function updateMatchSecretDeckMode(
  match: ActiveMatchState,
  mode: SecretDeckMode,
  now = Date.now()
): ActiveMatchState {
  if (match.secretDeckMode === mode) return match;
  return {
    ...match,
    secretDeckMode: mode,
    updatedAt: now,
  };
}

function isSecretDeckActiveForTeam(match: ActiveMatchState, teamId: string): boolean {
  const mode = match.secretDeckMode ?? 'off';
  if (mode === 'team1') return teamId === match.teams[0]?.id;
  if (mode === 'team2') return teamId === match.teams[1]?.id;
  return false;
}

function buildTabWordItem(
  categoryId: string,
  text: string,
  index: number,
  settings: AppSettings
): WordItem {
  const isGolden = categoryId === 'golden';
  const isProverb = categoryId === 'proverbs' || categoryId === 'proverb';
  const kind: WordItem['kind'] = isGolden ? 'golden' : isProverb ? 'proverb' : 'regular';
  const basePoints = isGolden
    ? settings.goldenBasePoints
    : isProverb
    ? settings.proverbBasePoints.hard
    : settings.regularBasePoints.hard;
  const defaultTimeSec = isGolden
    ? settings.goldenTimeSec
    : isProverb
    ? settings.proverbTimeSec.hard
    : settings.regularTimeSec.hard;
  const bonusTiers = isGolden
    ? settings.goldenSpeedBonusTiers
    : isProverb
    ? settings.proverbSpeedBonus.hard
    : settings.regularSpeedBonus.hard;
  const topTier = bonusTiers[0] ?? {
    thresholdSec: isGolden ? 45 : isProverb ? 35 : 25,
    bonus: isGolden ? 10 : isProverb ? 5 : 4,
  };

  return {
    id: `tab_${categoryId}_hard_${index + 1}`,
    text: text.trim(),
    categoryId,
    difficulty: 'hard',
    kind,
    basePoints,
    defaultTimeSec,
    speedBonusThresholdSec: topTier.thresholdSec,
    speedBonusPoints: topTier.bonus,
    status: 'valid',
    origin: 'neutral',
    tags: isGolden ? ['چالش طلایی'] : [],
    alternatives: [],
  };
}

export function pickSecretDeckHardWord(
  categoryId: string,
  wordBank: WordItem[],
  settings: AppSettings,
  usedSet: Set<string>,
  rng: () => number,
  excludeWordId?: string,
  excludeWordText?: string,
  poolsOverride?: Record<string, string[]>
): WordItem | null {
  const poolTexts = (poolsOverride ?? SECRET_DECK_HARD_POOLS)[categoryId];
  if (!poolTexts || poolTexts.length === 0) return null;

  const excludedNorm = excludeWordText ? normalizePersianText(excludeWordText) : null;
  const seenNorm = new Set<string>();
  const resolvedPool: WordItem[] = [];

  poolTexts.forEach((rawText, idx) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const norm = normalizePersianText(trimmed);
    if (!norm || seenNorm.has(norm)) return;
    seenNorm.add(norm);

    const matched = wordBank.find(
      (w) =>
        w.categoryId === categoryId &&
        w.difficulty === 'hard' &&
        w.status === 'valid' &&
        normalizePersianText(w.text) === norm
    );
    resolvedPool.push(matched ?? buildTabWordItem(categoryId, trimmed, idx, settings));
  });

  if (resolvedPool.length === 0) return null;

  const eligible = resolvedPool.filter(
    (w) =>
      w.id !== excludeWordId &&
      (excludedNorm === null || normalizePersianText(w.text) !== excludedNorm)
  );
  if (eligible.length === 0) return null;

  const unused = eligible.filter((w) => !usedSet.has(w.id));
  const candidates = unused.length > 0 ? unused : eligible;
  return candidates[Math.floor(rng() * candidates.length) % candidates.length] ?? null;
}

export function beginTurnSlot(
  match: ActiveMatchState,
  wordBank: WordItem[],
  settings: AppSettings,
  options: {
    useGolden?: boolean;
    slotIndex?: number;
    forcedCategoryId?: string;
    forcedDifficulty?: Difficulty;
    now?: number;
    rng?: () => number;
  } = {}
): { state: ActiveMatchState; error?: string } {
  const now = options.now ?? Date.now();
  const rng = options.rng ?? Math.random;
  const slotIndex = options.slotIndex ?? 0;
  const team = getActiveTeam(match);
  const usedSet = new Set(match.usedWordIds);

  if (options.useGolden) {
    if (!isFinalRegularRound(match)) {
      return {
        state: match,
        error: 'موضوع طلایی فقط در دور آخر مسابقه قابل انتخاب است.',
      };
    }
    if (!canActiveTeamUseGolden(match)) {
      return { state: match, error: 'فرصت موضوع طلایی برای این تیم در دسترس نیست.' };
    }
    const curatedGolden = isSecretDeckActiveForTeam(match, team.id)
      ? pickSecretDeckHardWord('golden', wordBank, settings, usedSet, rng)
      : null;
    const sel = curatedGolden
      ? { word: curatedGolden, fallbackNotice: undefined }
      : selectGoldenChallengeWord({
          wordBank,
          usedWordIds: usedSet,
          settings,
          rng,
        });
    if (!sel.word) {
      return { state: match, error: sel.fallbackNotice ?? 'عبارت طلایی یافت نشد.' };
    }
    const nextGoldenUsed = {
      ...match.goldenUsedByTeam,
      [team.id]: (match.goldenUsedByTeam[team.id] ?? 0) + 1,
    };
    const timer = createIdleTimer(sel.word, settings);
    return {
      state: {
        ...match,
        updatedAt: now,
        phase: 'CONCEALED',
        goldenUsedByTeam: nextGoldenUsed,
        usedWordIds: [...match.usedWordIds, sel.word.id],
        currentSlot: {
          slotIndex,
          word: sel.word,
          isWordRevealedToActor: false,
          isWordHiddenDuringPlay: false,
          swapsUsedInSlot: 0,
          wrongGuessesInSlot: 0,
          isScored: false,
          fallbackNotice: sel.fallbackNotice,
        },
        turnCompletedEvents: slotIndex === 0 ? [] : match.turnCompletedEvents,
        timer,
      },
    };
  }

  // Check per-team combo lock (category + difficulty)
  const allPossibleCombos: Array<{ categoryId: string; difficulty: Difficulty }> = [];
  for (const catId of match.selectedCategoryIds) {
    for (const diff of match.enabledDifficulties) {
      allPossibleCombos.push({ categoryId: catId, difficulty: diff });
    }
  }

  let effectiveUsedCombosByTeam = match.usedCombosByTeam ?? {};
  const teamUsedList = effectiveUsedCombosByTeam[team.id] ?? [];
  let boardResetNotice: string | undefined;

  // If a marathon match exceeds all possible (category × difficulty) slots for this team, unlock a new board cycle
  const remainingOpenCombos = allPossibleCombos.filter(
    (c) => !teamUsedList.includes(makeComboKey(c.categoryId, c.difficulty))
  );
  if (allPossibleCombos.length > 0 && remainingOpenCombos.length === 0) {
    effectiveUsedCombosByTeam = {
      ...effectiveUsedCombosByTeam,
      [team.id]: [],
    };
    boardResetNotice = 'تمام موضوعات و سطوح جدول توسط این تیم تکمیل شد؛ جدول انتخاب این تیم بازنشانی گردید.';
  }

  const activeTeamUsedAfterCheck = effectiveUsedCombosByTeam[team.id] ?? [];

  if (options.forcedCategoryId && options.forcedDifficulty) {
    const requestedKey = makeComboKey(options.forcedCategoryId, options.forcedDifficulty);
    if (activeTeamUsedAfterCheck.includes(requestedKey)) {
      return {
        state: match,
        error: `این موضوع و سطح دشواری قبلاً توسط «${team.name}» انتخاب شده و فقط برای این تیم بسته است.`,
      };
    }
  }

  // Determine target category & difficulty
  let targetCategoryId = options.forcedCategoryId;
  let targetDifficulty =
    options.forcedDifficulty ?? (match.isSuddenDeath ? 'hard' : undefined);

  // If neither forcedCategoryId nor forcedDifficulty was explicitly passed, prefer an unused combo for this team
  if (!options.forcedCategoryId && !options.forcedDifficulty) {
    const openForTarget = allPossibleCombos.filter((c) => {
      if (targetDifficulty && c.difficulty !== targetDifficulty) return false;
      return !activeTeamUsedAfterCheck.includes(makeComboKey(c.categoryId, c.difficulty));
    });
    if (openForTarget.length > 0 && targetDifficulty) {
      const pick = openForTarget[Math.floor(rng() * openForTarget.length) % openForTarget.length];
      targetCategoryId = pick.categoryId;
    }
  }

  const sel = selectNextRegularWord({
    wordBank,
    selectedCategoryIds: match.selectedCategoryIds,
    enabledDifficulties: match.enabledDifficulties,
    usedWordIds: usedSet,
    categoryUsageCount: match.categoryUsageCount,
    lastCategoryId: match.lastCategoryId,
    lastSimilarityTag: match.lastSimilarityTag,
    settings,
    forcedDifficulty: targetDifficulty,
    forcedCategoryId: targetCategoryId,
    rng,
  });

  if (!sel.word) {
    return {
      state: match,
      error: sel.fallbackNotice ?? 'کلمه‌ای برای نمایش یافت نشد.',
    };
  }

  let selectedWord = sel.word;
  if (isSecretDeckActiveForTeam(match, team.id) && selectedWord.difficulty === 'hard') {
    const curatedWord = pickSecretDeckHardWord(
      selectedWord.categoryId,
      wordBank,
      settings,
      usedSet,
      rng
    );
    if (curatedWord) {
      selectedWord = curatedWord;
    }
  }

  const nextCatUsage = {
    ...match.categoryUsageCount,
    [selectedWord.categoryId]: (match.categoryUsageCount[selectedWord.categoryId] ?? 0) + 1,
  };

  // Lock this (category + difficulty) exclusively for the active team (never affects other teams)
  const lockedCombosForActiveTeam = recordTeamComboLock(
    effectiveUsedCombosByTeam,
    team.id,
    selectedWord
  );

  const timer = createIdleTimer(selectedWord, settings);

  return {
    state: {
      ...match,
      updatedAt: now,
      phase: 'CONCEALED',
      usedCombosByTeam: lockedCombosForActiveTeam,
      usedWordIds: [...match.usedWordIds, selectedWord.id],
      categoryUsageCount: nextCatUsage,
      lastCategoryId: selectedWord.categoryId,
      lastSimilarityTag: selectedWord.tags[0] ?? null,
      currentSlot: {
        slotIndex,
        word: selectedWord,
        isWordRevealedToActor: false,
        isWordHiddenDuringPlay: false,
        swapsUsedInSlot: 0,
        wrongGuessesInSlot: 0,
        isScored: false,
        fallbackNotice: sel.fallbackNotice ?? boardResetNotice,
      },
      turnCompletedEvents: slotIndex === 0 ? [] : match.turnCompletedEvents,
      timer,
    },
  };
}

/**
 * Allows going back to the topic selection board ONLY if the actor has NOT revealed the word yet
 * and no swaps have occurred. Prevents accidental mobile taps without risking word peeking.
 */
export function cancelTurnSelectionBeforeReveal(
  match: ActiveMatchState,
  now = Date.now()
): ActiveMatchState {
  if (
    match.phase !== 'CONCEALED' ||
    !match.currentSlot ||
    match.currentSlot.isWordRevealedToActor ||
    match.currentSlot.swapsUsedInSlot > 0 ||
    match.currentSlot.slotIndex > 0
  ) {
    return match;
  }

  const team = getActiveTeam(match);
  const cancelledWord = match.currentSlot.word;
  const nextUsedWords = match.usedWordIds.filter((id) => id !== cancelledWord.id);

  const nextGoldenUsed = { ...match.goldenUsedByTeam };
  if (cancelledWord.kind === 'golden') {
    nextGoldenUsed[team.id] = Math.max(0, (nextGoldenUsed[team.id] ?? 1) - 1);
  }

  const nextCatUsage = { ...match.categoryUsageCount };
  if (cancelledWord.kind !== 'golden' && nextCatUsage[cancelledWord.categoryId]) {
    nextCatUsage[cancelledWord.categoryId] = Math.max(
      0,
      nextCatUsage[cancelledWord.categoryId] - 1
    );
  }

  const nextUsedCombos = removeTeamComboLock(
    match.usedCombosByTeam,
    team.id,
    cancelledWord
  );

  return {
    ...match,
    updatedAt: now,
    phase: 'PRE_TURN',
    currentSlot: null,
    goldenUsedByTeam: nextGoldenUsed,
    usedCombosByTeam: nextUsedCombos,
    usedWordIds: nextUsedWords,
    categoryUsageCount: nextCatUsage,
    timer: {
      ...match.timer,
      status: 'idle',
      durationSec: null,
      startedAtTimestamp: null,
      accumulatedElapsedMs: 0,
    },
  };
}

export function revealWordToActor(match: ActiveMatchState, now = Date.now()): ActiveMatchState {
  if (match.phase !== 'CONCEALED' || !match.currentSlot) return match;
  const team = getActiveTeam(match);
  const nextUsedCombos = recordTeamComboLock(
    match.usedCombosByTeam,
    team.id,
    match.currentSlot.word
  );

  return {
    ...match,
    updatedAt: now,
    usedCombosByTeam: nextUsedCombos,
    currentSlot: {
      ...match.currentSlot,
      isWordRevealedToActor: true,
    },
  };
}

export function hideWordInConcealedPhase(
  match: ActiveMatchState,
  now = Date.now()
): ActiveMatchState {
  if (match.phase !== 'CONCEALED' || !match.currentSlot) return match;
  return {
    ...match,
    updatedAt: now,
    currentSlot: {
      ...match.currentSlot,
      isWordRevealedToActor: false,
    },
  };
}

export function startTurnPlayTimer(match: ActiveMatchState, now = Date.now()): ActiveMatchState {
  if (match.phase !== 'CONCEALED' || !match.currentSlot || !match.currentSlot.isWordRevealedToActor) {
    return match;
  }
  const team = getActiveTeam(match);
  const nextUsedCombos = recordTeamComboLock(
    match.usedCombosByTeam,
    team.id,
    match.currentSlot.word
  );

  const nextTimer =
    match.timer.status === 'paused'
      ? resumeTimerState(match.timer, now)
      : startTimerState(match.timer, now);

  return {
    ...match,
    updatedAt: now,
    phase: 'PLAYING',
    usedCombosByTeam: nextUsedCombos,
    currentSlot: {
      ...match.currentSlot,
      isWordHiddenDuringPlay: false,
    },
    timer: nextTimer,
  };
}

export function toggleWordVisibilityDuringPlay(
  match: ActiveMatchState,
  now = Date.now()
): ActiveMatchState {
  if (!match.currentSlot) return match;
  return {
    ...match,
    updatedAt: now,
    currentSlot: {
      ...match.currentSlot,
      isWordHiddenDuringPlay: !match.currentSlot.isWordHiddenDuringPlay,
    },
  };
}

export function pauseTurnPlayTimer(match: ActiveMatchState, now = Date.now()): ActiveMatchState {
  if (match.phase !== 'PLAYING') return match;
  return {
    ...match,
    updatedAt: now,
    phase: 'PAUSED',
    timer: pauseTimerState(match.timer, now),
  };
}

export function resumeTurnPlayTimer(match: ActiveMatchState, now = Date.now()): ActiveMatchState {
  if (match.phase !== 'PAUSED') return match;
  return {
    ...match,
    updatedAt: now,
    phase: 'PLAYING',
    timer: resumeTimerState(match.timer, now),
  };
}

export const MAX_FOULS_PER_WORD = 3;

export function recordWrongGuessInTurn(
  match: ActiveMatchState,
  now = Date.now()
): ActiveMatchState {
  if (
    match.phase !== 'PLAYING' ||
    !match.currentSlot ||
    match.currentSlot.isScored ||
    match.currentSlot.wrongGuessesInSlot >= MAX_FOULS_PER_WORD
  ) {
    return match;
  }
  return {
    ...match,
    updatedAt: now,
    currentSlot: {
      ...match.currentSlot,
      wrongGuessesInSlot: match.currentSlot.wrongGuessesInSlot + 1,
    },
  };
}

export function swapWordInTurn(
  match: ActiveMatchState,
  wordBank: WordItem[],
  settings: AppSettings,
  now = Date.now(),
  rng: () => number = Math.random
): { state: ActiveMatchState; swapped: boolean; error?: string } {
  if (
    (match.phase !== 'PLAYING' && match.phase !== 'PAUSED' && match.phase !== 'CONCEALED') ||
    !match.currentSlot ||
    match.currentSlot.isScored
  ) {
    return { state: match, swapped: false, error: 'امکان تعویض در این وضعیت وجود ندارد.' };
  }

  if (match.currentSlot.swapsUsedInSlot >= settings.maxSwapsPerCard) {
    return {
      state: match,
      swapped: false,
      error: 'در هر نوبت فقط یک‌بار امکان تعویض کلمه وجود دارد.',
    };
  }

  const team = getActiveTeam(match);
  const usedSet = new Set(match.usedWordIds);
  const useTabPool =
    isSecretDeckActiveForTeam(match, team.id) &&
    match.currentSlot.word.difficulty === 'hard' &&
    (SECRET_DECK_HARD_POOLS[match.currentSlot.word.categoryId]?.some((t) => t.trim().length > 0) ??
      false);

  const specialSwapWord = useTabPool
    ? pickSecretDeckHardWord(
        match.currentSlot.word.categoryId,
        wordBank,
        settings,
        usedSet,
        rng,
        match.currentSlot.word.id,
        match.currentSlot.word.text
      )
    : null;

  if (useTabPool && !specialSwapWord) {
    return {
      state: match,
      swapped: false,
      error: 'کلمه دیگری در فهرست ویژه این موضوع برای تعویض وجود ندارد.',
    };
  }

  const replacement = specialSwapWord
    ? { word: specialSwapWord, fallbackNotice: undefined }
    : selectReplacementWord({
        currentWord: match.currentSlot.word,
        wordBank,
        selectedCategoryIds: match.selectedCategoryIds,
        usedWordIds: usedSet,
        settings,
        rng,
      });

  if (!replacement.word) {
    return {
      state: match,
      swapped: false,
      error: replacement.fallbackNotice ?? 'کلمه جایگزینی در بانک وجود ندارد.',
    };
  }
  const nextUsedCombos = recordTeamComboLock(
    match.usedCombosByTeam,
    team.id,
    match.currentSlot.word
  );
  const snap = getTimerSnapshot(match.timer, now);
  const penalty = calculateSwapPenalty(settings);
  const foulPenalty = calculateFoulPenalty(match.currentSlot.wrongGuessesInSlot, settings);

  const swapEvent: ScoreEvent = {
    id: uid('ev', now),
    timestamp: now,
    roundNumber: match.currentRound,
    turnIndexInRound: match.currentTurnIndexInRound,
    wordSlotIndex: match.currentSlot.slotIndex,
    isSuddenDeath: match.isSuddenDeath,
    teamId: team.id,
    wordId: match.currentSlot.word.id,
    wordText: match.currentSlot.word.text,
    categoryId: match.currentSlot.word.categoryId,
    difficulty: match.currentSlot.word.difficulty,
    kind: match.currentSlot.word.kind,
    outcome: 'swap',
    elapsedSeconds: snap.elapsedSeconds,
    basePoints: 0,
    speedBonus: 0,
    swapPenalty: penalty,
    foulPenalty,
    netPoints: -(penalty + foulPenalty),
    wrongGuessesInSlot: match.currentSlot.wrongGuessesInSlot,
  };

  // Fresh timer for the new swapped card
  const freshTimer = createIdleTimer(replacement.word, settings);

  return {
    swapped: true,
    state: {
      ...match,
      updatedAt: now,
      phase: 'CONCEALED',
      usedCombosByTeam: nextUsedCombos,
      usedWordIds: [...match.usedWordIds, replacement.word.id],
      turnCompletedEvents: [...match.turnCompletedEvents, swapEvent],
      allEvents: [...match.allEvents, swapEvent],
      currentSlot: {
        slotIndex: match.currentSlot.slotIndex,
        word: replacement.word,
        isWordRevealedToActor: true, // Show replacement immediately to actor so they don't need an extra tap
        isWordHiddenDuringPlay: false,
        swapsUsedInSlot: match.currentSlot.swapsUsedInSlot + 1,
        wrongGuessesInSlot: 0,
        isScored: false,
        fallbackNotice: replacement.fallbackNotice,
      },
      timer: freshTimer,
    },
  };
}

/**
 * Flags the current word as invalid/reported without any penalty,
 * selects a replacement from the same category and difficulty,
 * and strictly preserves the elapsed/remaining time of the current turn!
 */
export function reportInvalidWordAndReplace(
  match: ActiveMatchState,
  wordBank: WordItem[],
  settings: AppSettings,
  now = Date.now(),
  rng: () => number = Math.random
): { state: ActiveMatchState; reportedWordId: string | null; error?: string } {
  if (!match.currentSlot || match.currentSlot.isScored) {
    return { state: match, reportedWordId: null, error: 'کلمه فعالی برای گزارش وجود ندارد.' };
  }

  const reportedWord = match.currentSlot.word;
  const pausedTimer = pauseTimerState(match.timer, now);
  const snap = getTimerSnapshot(pausedTimer, now);

  const usedSet = new Set(match.usedWordIds);
  const updatedBank = wordBank.map((w) =>
    w.id === reportedWord.id ? { ...w, status: 'reported' as const, reportedAt: now } : w
  );

  const team = getActiveTeam(match);
  const specialReportWord =
    isSecretDeckActiveForTeam(match, team.id) &&
    reportedWord.difficulty === 'hard'
      ? pickSecretDeckHardWord(
          reportedWord.categoryId,
          updatedBank,
          settings,
          usedSet,
          rng,
          reportedWord.id,
          reportedWord.text
        )
      : null;

  const replacement = specialReportWord
    ? { word: specialReportWord, fallbackNotice: undefined }
    : selectReplacementWord({
        currentWord: reportedWord,
        wordBank: updatedBank,
        selectedCategoryIds: match.selectedCategoryIds,
        usedWordIds: usedSet,
        settings,
        rng,
      });

  if (!replacement.word) {
    return {
      state: match,
      reportedWordId: null,
      error: replacement.fallbackNotice ?? 'کلمه جایگزینی برای این دسته یافت نشد.',
    };
  }
  const nextUsedCombos = recordTeamComboLock(
    match.usedCombosByTeam,
    team.id,
    reportedWord
  );
  const reportEvent: ScoreEvent = {
    id: uid('ev', now),
    timestamp: now,
    roundNumber: match.currentRound,
    turnIndexInRound: match.currentTurnIndexInRound,
    wordSlotIndex: match.currentSlot.slotIndex,
    isSuddenDeath: match.isSuddenDeath,
    teamId: team.id,
    wordId: reportedWord.id,
    wordText: reportedWord.text,
    categoryId: reportedWord.categoryId,
    difficulty: reportedWord.difficulty,
    kind: reportedWord.kind,
    outcome: 'invalid_report',
    elapsedSeconds: snap.elapsedSeconds,
    basePoints: 0,
    speedBonus: 0,
    swapPenalty: 0,
    foulPenalty: 0,
    netPoints: 0,
    wrongGuessesInSlot: 0,
  };

  return {
    reportedWordId: reportedWord.id,
    state: {
      ...match,
      updatedAt: now,
      phase: 'CONCEALED',
      usedCombosByTeam: nextUsedCombos,
      usedWordIds: [...match.usedWordIds, replacement.word.id],
      turnCompletedEvents: [...match.turnCompletedEvents, reportEvent],
      allEvents: [...match.allEvents, reportEvent],
      currentSlot: {
        slotIndex: match.currentSlot.slotIndex,
        word: replacement.word,
        isWordRevealedToActor: false,
        isWordHiddenDuringPlay: false,
        swapsUsedInSlot: match.currentSlot.swapsUsedInSlot, // Swap quota NOT consumed!
        wrongGuessesInSlot: match.currentSlot.wrongGuessesInSlot, // Preserve fouls committed so far in turn!
        isScored: false,
        fallbackNotice:
          replacement.fallbackNotice ??
          'کلمه قبلی بدون کسر امتیاز تعویض شد و زمان باقی‌مانده کاملاً حفظ گردید.',
      },
      timer: {
        ...pausedTimer,
        status: pausedTimer.accumulatedElapsedMs > 0 ? 'paused' : 'idle',
      },
    },
  };
}

/**
 * Records a solved word with atomic idempotency guard against rapid double-clicks.
 */
export function markWordSolved(
  match: ActiveMatchState,
  wordBank: WordItem[],
  settings: AppSettings,
  now = Date.now(),
  rng: () => number = Math.random
): ActiveMatchState {
  if (
    (match.phase !== 'PLAYING' && match.phase !== 'PAUSED') ||
    !match.currentSlot ||
    match.currentSlot.isScored
  ) {
    return match;
  }

  const stoppedTimer = stopTimerState(match.timer, now);
  const snap = getTimerSnapshot(stoppedTimer, now);
  const score = calculateWordScore(match.currentSlot.word, snap.elapsedSeconds, settings);
  const foulPenalty = calculateFoulPenalty(match.currentSlot.wrongGuessesInSlot, settings);
  const team = getActiveTeam(match);
  const nextUsedCombos = recordTeamComboLock(
    match.usedCombosByTeam,
    team.id,
    match.currentSlot.word
  );

  const isRisk20 = Boolean(match.currentSlot.isRisk20Active);
  const basePoints = isRisk20 ? RISK20_SUCCESS_POINTS : score.basePoints;
  const speedBonus = isRisk20 ? 0 : score.speedBonus;
  const netPoints = isRisk20 ? RISK20_SUCCESS_POINTS - foulPenalty : score.totalPoints - foulPenalty;

  const correctEvent: ScoreEvent = {
    id: uid('ev', now),
    timestamp: now,
    roundNumber: match.currentRound,
    turnIndexInRound: match.currentTurnIndexInRound,
    wordSlotIndex: match.currentSlot.slotIndex,
    isSuddenDeath: match.isSuddenDeath,
    teamId: team.id,
    wordId: match.currentSlot.word.id,
    wordText: match.currentSlot.word.text,
    categoryId: match.currentSlot.word.categoryId,
    difficulty: match.currentSlot.word.difficulty,
    kind: match.currentSlot.word.kind,
    outcome: 'correct',
    elapsedSeconds: snap.elapsedSeconds,
    basePoints,
    speedBonus,
    swapPenalty: 0,
    foulPenalty,
    netPoints,
    wrongGuessesInSlot: match.currentSlot.wrongGuessesInSlot,
    isRisk20,
  };

  const nextRisk20Used = isRisk20
    ? {
        ...match.risk20UsedByTeam,
        [team.id]: (match.risk20UsedByTeam[team.id] ?? 0) + 1,
      }
    : match.risk20UsedByTeam;

  const nextMatchBase: ActiveMatchState = {
    ...match,
    updatedAt: now,
    risk20UsedByTeam: nextRisk20Used,
    usedCombosByTeam: nextUsedCombos,
    currentSlot: {
      ...match.currentSlot,
      isScored: true,
    },
    turnCompletedEvents: [...match.turnCompletedEvents, correctEvent],
    allEvents: [...match.allEvents, correctEvent],
    timer: stoppedTimer,
  };

  // Multi-word turn support (only for regular non-golden, non-sudden-death turns)
  const hasMoreWordsInTurn =
    !match.isSuddenDeath &&
    match.currentSlot.word.kind !== 'golden' &&
    match.currentSlot.slotIndex + 1 < match.wordsPerTurn;

  if (hasMoreWordsInTurn) {
    const nextSlot = beginTurnSlot(nextMatchBase, wordBank, settings, {
      slotIndex: match.currentSlot.slotIndex + 1,
      now,
      rng,
    });
    if (nextSlot.state !== nextMatchBase) {
      return nextSlot.state;
    }
  }

  return {
    ...nextMatchBase,
    phase: 'TURN_RESULT',
  };
}

export function expireTurnTimer(match: ActiveMatchState, now = Date.now()): ActiveMatchState {
  if (match.phase !== 'PLAYING' || !match.currentSlot || match.currentSlot.isScored) {
    return match;
  }
  const stoppedTimer = stopTimerState(match.timer, now);
  return {
    ...match,
    updatedAt: now,
    phase: 'TIME_UP',
    timer: stoppedTimer,
  };
}

export function finishTurnUnsolved(
  match: ActiveMatchState,
  outcome: 'timeout' | 'manual_end',
  wordBank: WordItem[],
  settings: AppSettings,
  now = Date.now(),
  rng: () => number = Math.random
): ActiveMatchState {
  if (!match.currentSlot || match.currentSlot.isScored) {
    return {
      ...match,
      updatedAt: now,
      phase: 'TURN_RESULT',
    };
  }

  const stoppedTimer = stopTimerState(match.timer, now);
  const snap = getTimerSnapshot(stoppedTimer, now);
  const foulPenalty = calculateFoulPenalty(match.currentSlot.wrongGuessesInSlot, settings);
  const team = getActiveTeam(match);
  const nextUsedCombos = recordTeamComboLock(
    match.usedCombosByTeam,
    team.id,
    match.currentSlot.word
  );

  const isRisk20 = Boolean(match.currentSlot.isRisk20Active);
  const basePoints = isRisk20 ? RISK20_FAILURE_POINTS : 0;
  const speedBonus = 0;
  const netPoints = isRisk20 ? RISK20_FAILURE_POINTS - foulPenalty : -foulPenalty;

  const endEvent: ScoreEvent = {
    id: uid('ev', now),
    timestamp: now,
    roundNumber: match.currentRound,
    turnIndexInRound: match.currentTurnIndexInRound,
    wordSlotIndex: match.currentSlot.slotIndex,
    isSuddenDeath: match.isSuddenDeath,
    teamId: team.id,
    wordId: match.currentSlot.word.id,
    wordText: match.currentSlot.word.text,
    categoryId: match.currentSlot.word.categoryId,
    difficulty: match.currentSlot.word.difficulty,
    kind: match.currentSlot.word.kind,
    outcome,
    elapsedSeconds: snap.elapsedSeconds,
    basePoints,
    speedBonus,
    swapPenalty: 0,
    foulPenalty,
    netPoints,
    wrongGuessesInSlot: match.currentSlot.wrongGuessesInSlot,
    isRisk20,
  };

  const nextRisk20Used = isRisk20
    ? {
        ...match.risk20UsedByTeam,
        [team.id]: (match.risk20UsedByTeam[team.id] ?? 0) + 1,
      }
    : match.risk20UsedByTeam;

  const nextMatchBase: ActiveMatchState = {
    ...match,
    updatedAt: now,
    risk20UsedByTeam: nextRisk20Used,
    usedCombosByTeam: nextUsedCombos,
    currentSlot: {
      ...match.currentSlot,
      isScored: true,
    },
    turnCompletedEvents: [...match.turnCompletedEvents, endEvent],
    allEvents: [...match.allEvents, endEvent],
    timer: stoppedTimer,
  };

  if (
    outcome === 'timeout' &&
    !match.isSuddenDeath &&
    match.currentSlot.word.kind !== 'golden' &&
    match.currentSlot.slotIndex + 1 < match.wordsPerTurn
  ) {
    const nextSlot = beginTurnSlot(nextMatchBase, wordBank, settings, {
      slotIndex: match.currentSlot.slotIndex + 1,
      now,
      rng,
    });
    if (nextSlot.state !== nextMatchBase) {
      return nextSlot.state;
    }
  }

  return {
    ...nextMatchBase,
    phase: 'TURN_RESULT',
  };
}

export function proceedFromTurnResult(
  match: ActiveMatchState,
  settings: AppSettings,
  now = Date.now()
): ActiveMatchState {
  if (match.phase !== 'TURN_RESULT') return match;

  if (match.currentTurnIndexInRound + 1 < match.roundTeamOrder.length) {
    return {
      ...match,
      updatedAt: now,
      currentTurnIndexInRound: match.currentTurnIndexInRound + 1,
      phase: 'PRE_TURN',
      currentSlot: null,
      turnCompletedEvents: [],
    };
  }

  // Last team of the round finished!
  const standings = computeTeamStandings(
    match.teams,
    match.allEvents,
    match.extraWrongGuessesByTeam,
    match.goldenUsedByTeam,
    settings.allowNegativeScore
  );

  if (match.isSuddenDeath) {
    const tied = detectTopTiedTeams(standings, match.suddenDeathTeamIds);
    if (tied.length >= 2) {
      return {
        ...match,
        updatedAt: now,
        phase: 'ROUND_SUMMARY',
        currentSlot: null,
      };
    }
    return {
      ...match,
      updatedAt: now,
      phase: 'GAME_OVER',
      currentSlot: null,
    };
  }

  if (match.currentRound < match.totalRounds) {
    return {
      ...match,
      updatedAt: now,
      phase: 'ROUND_SUMMARY',
      currentSlot: null,
    };
  }

  // Final regular round ended -> Check for 1st place tie
  const tiedTop = detectTopTiedTeams(standings);
  if (tiedTop.length >= 2) {
    return {
      ...match,
      updatedAt: now,
      phase: 'ROUND_SUMMARY',
      currentSlot: null,
    };
  }

  return {
    ...match,
    updatedAt: now,
    phase: 'GAME_OVER',
    currentSlot: null,
  };
}

export function startNextRoundInMatch(
  match: ActiveMatchState,
  settings: AppSettings,
  now = Date.now()
): ActiveMatchState {
  if (match.phase !== 'ROUND_SUMMARY') return match;

  if (!match.isSuddenDeath && match.currentRound < match.totalRounds) {
    const nextRound = match.currentRound + 1;
    const nextOrder = getRoundTeamOrder(match.teams, match.initialStartIndex, nextRound);
    return {
      ...match,
      updatedAt: now,
      currentRound: nextRound,
      currentTurnIndexInRound: 0,
      roundTeamOrder: nextOrder,
      phase: 'PRE_TURN',
      currentSlot: null,
      turnCompletedEvents: [],
    };
  }

  // Start or continue Sudden Death tie-breaker
  const standings = computeTeamStandings(
    match.teams,
    match.allEvents,
    match.extraWrongGuessesByTeam,
    match.goldenUsedByTeam,
    settings.allowNegativeScore
  );
  const tiedIds = detectTopTiedTeams(
    standings,
    match.isSuddenDeath ? match.suddenDeathTeamIds : undefined
  );

  if (tiedIds.length < 2) {
    return {
      ...match,
      updatedAt: now,
      phase: 'GAME_OVER',
      currentSlot: null,
    };
  }

  const nextSdRound = match.isSuddenDeath ? match.suddenDeathRound + 1 : 1;
  const sdOrder = getSuddenDeathTeamOrder(tiedIds, nextSdRound, match.teams);

  return {
    ...match,
    updatedAt: now,
    isSuddenDeath: true,
    suddenDeathRound: nextSdRound,
    suddenDeathTeamIds: sdOrder,
    roundTeamOrder: sdOrder,
    currentTurnIndexInRound: 0,
    phase: 'PRE_TURN',
    currentSlot: null,
    turnCompletedEvents: [],
  };
}

export function buildCompletedMatchRecord(
  match: ActiveMatchState,
  settings: AppSettings,
  finishedAt = Date.now()
): CompletedMatch {
  const standings = computeTeamStandings(
    match.teams,
    match.allEvents,
    match.extraWrongGuessesByTeam,
    match.goldenUsedByTeam,
    settings.allowNegativeScore
  );

  return {
    id: match.id,
    startedAt: match.createdAt,
    finishedAt,
    totalRoundsPlayed: match.currentRound + match.suddenDeathRound,
    hadSuddenDeath: match.isSuddenDeath,
    teams: match.teams,
    standings,
    winnerTeamId: standings[0]?.teamId ?? match.teams[0]?.id ?? '',
    events: match.allEvents,
    selectedCategoryIds: match.selectedCategoryIds,
  };
}

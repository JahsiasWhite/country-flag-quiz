import React, {
  forwardRef,
  useEffect,
  useRef,
  useState,
  useImperativeHandle,
} from 'react';
import * as THREE from 'three';
import {
  BORDER_LINE_COLOR,
  BORDER_LINE_COLOR_CORRECT,
  BORDER_LINE_COLOR_WRONG,
  QUESTION_TYPES,
  TURN_TIMER_OPTIONS,
} from './constants';
import { getCountryFocus } from './geoUtils';
import LobbyPanel from './multiplayer/LobbyPanel';
import { readCodeFromUrl } from './multiplayer/invite';
import useLobby from './multiplayer/useLobby';
import Select from './Select';
import './QuizMenu.css';

const HIGHLIGHT_FLASH_MS = 3000;

/** Unbiased Fisher–Yates shuffle (sort(() => Math.random() - 0.5) is not). */
function shuffle(items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const QuizMenu = forwardRef(({ countryMeta, stateRef, onQuizStart }, ref) => {
  // Quiz Configuration
  const [quizType, setQuizType] = useState('flag');
  const [quizLength, setQuizLength] = useState(10);
  const [ignoreIslands, setIgnoreIslands] = useState(false);
  const [turnTimer, setTurnTimer] = useState(0); // seconds per question; 0 = off

  // An invite link (?lobby=CODE) opens straight onto the multiplayer tab.
  const [arrivedWithInvite] = useState(() => readCodeFromUrl().length === 4);

  // Quiz State
  const [isOpen, setIsOpen] = useState(arrivedWithInvite);
  const [quizMode, setQuizMode] = useState(false);
  const [quizQuestion, setQuizQuestion] = useState(null);
  const [showSummary, setShowSummary] = useState(false);
  const [showTutorial, setShowTutorial] = useState(false);
  const [waitingForPlayers, setWaitingForPlayers] = useState(false);
  const [questionSecondsLeft, setQuestionSecondsLeft] = useState(null);

  // Scoring & Progress
  const [score, setScore] = useState(0);
  // Questions finished this quiz (correct, timed out or skipped).
  const [answeredCount, setAnsweredCount] = useState(0);
  const [correctFirstTry, setCorrectFirstTry] = useState(0);
  const [streak, setStreak] = useState(0);
  const [maxStreak, setMaxStreak] = useState(0);

  // Timer & Feedback
  const [timeElapsed, setTimeElapsed] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [feedbackType, setFeedbackType] = useState(''); // 'correct', 'incorrect', 'timeout'
  const [showFeedback, setShowFeedback] = useState(false);

  // Multiplayer
  const [playMode, setPlayMode] = useState(arrivedWithInvite ? 'multi' : 'solo'); // solo | multi
  const [isMultiplayer, setIsMultiplayer] = useState(false);
  const [standings, setStandings] = useState([]);
  const isMultiplayerRef = useRef(false);
  const scoreRef = useRef(0);
  const correctFirstTryRef = useRef(0);
  const answeredRef = useRef(0);
  const turnTimerRef = useRef(0);

  const multiplayer = useLobby({
    enabled: playMode === 'multi' || isMultiplayer,
    onRoundStart: handleRoundStart,
    onRoundFinish: handleRoundFinish,
  });
  const { lobby, playerId } = multiplayer;
  const lobbyPlayers = lobby?.players ?? [];
  const multiplayerRef = useRef(multiplayer);
  multiplayerRef.current = multiplayer;

  // Refs
  const timerRef = useRef(null);
  const questionTimerRef = useRef(null);
  const quizRef = useRef(null);
  const questionStartTimeRef = useRef(null);
  const feedbackTimerRef = useRef(null);

  useEffect(() => {
    isMultiplayerRef.current = isMultiplayer;
  }, [isMultiplayer]);

  useEffect(() => {
    scoreRef.current = score;
  }, [score]);

  useEffect(() => {
    correctFirstTryRef.current = correctFirstTry;
  }, [correctFirstTry]);

  // The server owns the round: it decides when everyone is done and reopens the
  // lobby on its own, so nothing here has to nudge it back to a joinable state.
  function handleRoundFinish(payload) {
    // Spectators watched this one — they just see the lobby's last-round list.
    if (!isMultiplayerRef.current) return;
    setStandings(payload?.standings || []);
    setWaitingForPlayers(false);
    setQuizMode(false);
    setQuizQuestion(null);
    quizRef.current = null;
    clearQuestionTimer();
    if (timerRef.current) clearInterval(timerRef.current);
    setShowSummary(true);
  }

  // Tell the server we're done (finished or ended early). Points never travel
  // this way: the server scores each answer itself.
  function reportDone() {
    if (!isMultiplayerRef.current) return;
    multiplayerRef.current.actions.reportProgress({ done: true });
  }

  // Adopt the server's numbers for score, first-try count and streak.
  function applyServerScore(res) {
    if (!res || res.score == null) return;
    setScore(res.score);
    scoreRef.current = res.score;
    setCorrectFirstTry(res.correctFirstTry);
    correctFirstTryRef.current = res.correctFirstTry;
    setStreak(res.streak);
    setMaxStreak((prev) => Math.max(prev, res.streak));
  }

  function skipOnServer(question) {
    if (!isMultiplayerRef.current || !question) return;
    multiplayerRef.current.actions.skipQuestion(question.index, applyServerScore);
  }

  // Share of finished questions answered correctly on the first try. Timeouts
  // and skips count as misses; questions never reached don't count at all.
  const accuracy =
    answeredCount === 0
      ? 0
      : Math.round((correctFirstTry / answeredCount) * 100);

  // One timer for the toast, so an older message's timeout can't hide a newer one.
  function flashFeedback(type, message, durationMs) {
    clearTimeout(feedbackTimerRef.current);
    setFeedbackType(type);
    setFeedback(message);
    setShowFeedback(true);
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setShowFeedback(false);
    }, durationMs);
  }

  function hideFeedback() {
    clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = null;
    setShowFeedback(false);
  }

  // Finish the current question and move on.
  function advanceQuestion() {
    answeredRef.current++;
    setAnsweredCount(answeredRef.current);
    quizRef.questionNumber++;
    startNewQuestion();
  }

  // Generate question based on type
  function generateProblemSet() {
    let countryNames = Object.keys(countryMeta);

    // Remove islands if wanted
    if (ignoreIslands) {
      countryNames = countryNames.filter((name) => !countryMeta[name].island);
    }

    const shuffled = shuffle(countryNames);

    // determine length
    const length =
      quizLength === 'all'
        ? shuffled.length
        : Math.min(quizLength, shuffled.length);

    return shuffled.slice(0, length).map((country, index) => {
      const type =
        quizType === 'mixed'
          ? ['flag', 'capital', 'name'][Math.floor(Math.random() * 3)]
          : quizType;

      return {
        id: Date.now() + index,
        country,
        type,
        flag: countryMeta[country].flag,
        capital: countryMeta[country].capital,
        firstTry: true,
        timeSpent: 0,
        attempts: 0,
        startTime: Date.now(),
      };
    });
  }

  function hydrateProblemSet(raw) {
    return (raw || []).map((q, index) => ({
      id: `${q.country}-${index}`,
      // Position in the round; the server uses it to reject out-of-order answers.
      index,
      country: q.country,
      type: q.type,
      flag: countryMeta[q.country]?.flag,
      capital: countryMeta[q.country]?.capital || '—',
      firstTry: true,
      timeSpent: 0,
      attempts: 0,
      startTime: Date.now(),
    }));
  }

  function beginWithProblems(problems, { multiplayer: isMulti = false, questionTimer, startIndex = 0 } = {}) {
    onQuizStart?.();
    setIsMultiplayer(isMulti);
    isMultiplayerRef.current = isMulti;
    setStandings([]);
    setWaitingForPlayers(false);
    // Only the ref: a multiplayer round's timer must not overwrite the player's
    // own solo setting.
    turnTimerRef.current = questionTimer ?? 0;
    setQuizMode(true);
    setIsOpen(true);
    setScore(0);
    scoreRef.current = 0;
    setAnsweredCount(startIndex);
    setCorrectFirstTry(0);
    correctFirstTryRef.current = 0;
    setStreak(0);
    setTimeElapsed(0);
    setMaxStreak(0);
    quizRef.questionNumber = startIndex + 1;
    setShowSummary(false);
    clearAllCountryColors();

    answeredRef.current = startIndex;
    quizRef.problemSet = problems;
    quizRef.problemIndex = startIndex;
    startNewQuestion();
  }

  function handleRoundStart(payload) {
    const problems = hydrateProblemSet(payload.problemSet);
    beginWithProblems(problems, {
      multiplayer: true,
      questionTimer: Number(payload.settings?.turnTimer) || 0,
      // A reconnect mid-round picks up where the server last saw us.
      startIndex: Math.min(Number(payload.progress) || 0, problems.length - 1),
    });

    if (!payload.resumed) return;
    const mine = payload.players?.find((p) => p.id === multiplayerRef.current.playerId);
    if (!mine) return;
    setScore(mine.score);
    scoreRef.current = mine.score;
    setCorrectFirstTry(mine.correctFirstTry);
    correctFirstTryRef.current = mine.correctFirstTry;
    const streakNow = Number(payload.streak) || 0;
    setStreak(streakNow);
    setMaxStreak(streakNow);
  }

  function clearQuestionTimer() {
    if (questionTimerRef.current) {
      clearInterval(questionTimerRef.current);
      questionTimerRef.current = null;
    }
    setQuestionSecondsLeft(null);
  }

  // Start new question
  function startNewQuestion() {
    if (!quizRef.problemSet) return;

    if (quizRef.problemIndex >= quizRef.problemSet.length) {
      endQuiz();
      return;
    }

    const nextQ = quizRef.problemSet[quizRef.problemIndex];
    setQuizQuestion(nextQ);
    quizRef.current = nextQ;
    quizRef.timingOut = false;
    questionStartTimeRef.current = Date.now();

    // TODO: This is all funky. We should just increment the visual number by 1. (So it shows "Question 1/5" instead of "0/5")
    // We are having issues because this is incremented differently in different places.
    quizRef.problemIndex++;

    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setTimeElapsed((prev) => prev + 1);
    }, 1000);

    clearQuestionTimer();
    const limit = turnTimerRef.current;
    if (limit > 0) {
      // Count down from a deadline and keep side effects out of state updaters:
      // StrictMode runs updaters twice, which used to time out two questions.
      const deadline = Date.now() + limit * 1000;
      setQuestionSecondsLeft(limit);
      questionTimerRef.current = setInterval(() => {
        const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        setQuestionSecondsLeft(left);
        if (left === 0) {
          clearInterval(questionTimerRef.current);
          questionTimerRef.current = null;
          handleTimeout();
        }
      }, 1000);
    }
  }

  // Handle timeout
  function handleTimeout() {
    if (!quizRef.current || quizRef.timingOut) return;
    quizRef.timingOut = true;

    clearInterval(timerRef.current);
    clearQuestionTimer();
    const question = quizRef.current;
    question.timeSpent = Math.floor(
      (Date.now() - questionStartTimeRef.current) / 1000
    );
    question.attempts = 0;

    flashFeedback('timeout', `Time's up! The answer was ${question.country}`, 3000);

    highlightCountry(question.country, BORDER_LINE_COLOR_WRONG, { flash: true });
    if (isMultiplayerRef.current) {
      skipOnServer(question);
    } else {
      findLocation();
    }

    setStreak(0);
    advanceQuestion();
  }

  // Handle globe click
  function handleGlobeClick(clickedCountry) {
    if (!quizRef.current) {
      highlightCountry(clickedCountry, BORDER_LINE_COLOR_CORRECT);
      return;
    }

    const question = quizRef.current;
    const correctCountry = question.country;
    const isCorrect = clickedCountry === correctCountry;
    question.attempts++;

    if (isMultiplayerRef.current) {
      // The globe reacts right away; the server's ack decides the points.
      multiplayerRef.current.actions.submitAnswer(
        question.index,
        clickedCountry,
        (res) => {
          applyServerScore(res);
          if (!res?.ok || !res.correct) return;
          flashFeedback(
            'correct',
            res.late
              ? `✅ ${clickedCountry} is correct, but time was up. +0 points`
              : `✅ ${clickedCountry} is correct! +${res.points} points${
                  question.firstTry ? ' (First try!)' : ''
                }`,
            2000
          );
        }
      );
    }

    if (isCorrect && isMultiplayerRef.current) {
      clearInterval(timerRef.current);
      clearQuestionTimer();
      flashFeedback('correct', `✅ ${clickedCountry} is correct!`, 2000);
      clearAllCountryColors();
      highlightCountry(correctCountry, BORDER_LINE_COLOR_CORRECT);
      advanceQuestion();
    } else if (isCorrect) {
      // Correct answer
      clearInterval(timerRef.current);
      clearQuestionTimer();
      question.timeSpent = Math.floor(
        (Date.now() - questionStartTimeRef.current) / 1000
      );

      const points = calculatePoints(question);
      setScore((prev) => {
        const next = prev + points;
        scoreRef.current = next;
        return next;
      });
      setCorrectFirstTry((prev) => {
        const next = prev + (question.firstTry ? 1 : 0);
        correctFirstTryRef.current = next;
        return next;
      });
      setStreak((prev) => {
        const newStreak = prev + 1;
        setMaxStreak((prevMax) => Math.max(prevMax, newStreak));
        return newStreak;
      });

      const note = question.usedHint
        ? ' (hint used)'
        : question.firstTry
          ? ' (First try!)'
          : '';
      flashFeedback(
        'correct',
        `✅ ${clickedCountry} is correct! +${points} points${note}`,
        2000
      );

      clearAllCountryColors();
      highlightCountry(correctCountry, BORDER_LINE_COLOR_CORRECT);

      advanceQuestion();
    } else {
      // Wrong answer
      question.firstTry = false;
      setStreak(0);

      flashFeedback('incorrect', `❌ ${clickedCountry} is wrong! Try again...`, 2000);

      highlightCountry(clickedCountry, BORDER_LINE_COLOR_WRONG, { flash: true });
    }
  }

  // Calculate points based on performance
  function calculatePoints(question) {
    // If used a hint, no points
    if (question.usedHint) return 0;

    let points = 10; // Base points

    // Bonus for first try
    if (question.firstTry) points += 5;

    // Bonus for speed (if under 10 seconds)
    if (question.timeSpent < 10) points += 3;

    // Streak bonus
    points += streak;

    return points;
  }

  function findLocation() {
    if (!quizRef.current) return;

    const countryName = quizRef.current.country;
    const countryFeature = stateRef.current.countriesByName?.[countryName];
    if (!countryFeature?.geometry) return;

    // A hinted answer scores nothing and doesn't count toward accuracy
    // (or the first-try tiebreak in multiplayer).
    quizRef.current.usedHint = true;
    quizRef.current.firstTry = false;

    const focus = getCountryFocus(countryFeature.geometry);
    if (focus && stateRef.current.moveCameraToCountry) {
      stateRef.current.moveCameraToCountry(
        focus.lat,
        focus.lon,
        focus.spanDeg
      );
    }

    highlightCountry(countryName, BORDER_LINE_COLOR_WRONG, { flash: true });
  }

  // Utility functions
  function clearHighlightAnim(name) {
    const anims = stateRef.current.highlightAnims;
    if (anims?.[name]) {
      anims[name].cancelled = true;
      delete anims[name];
    }
  }

  function paintVertexIndices(vertexIndices, color) {
    const geom = stateRef.current.bordersGeometry;
    if (!geom || !vertexIndices?.length) return;
    const colors = geom.getAttribute('color');
    if (!colors) return;
    const c = color.isColor ? color : new THREE.Color(color);
    for (const i of vertexIndices) {
      colors.setXYZ(i, c.r, c.g, c.b);
    }
    colors.needsUpdate = true;
  }

  /** Recolor this country and every shared-border copy from neighbors. */
  function getCountryBorderVertices(name) {
    const keys = stateRef.current.countryEdgeKeys?.[name];
    const edgeIndex = stateRef.current.borderEdgeIndex;
    if (!keys || !edgeIndex) {
      // Fallback: only this country's own segments
      const entry = stateRef.current.countryLines?.[name];
      if (!entry) return [];
      const verts = [];
      for (let i = entry.start; i < entry.start + entry.count; i++) verts.push(i);
      return verts;
    }

    const verts = [];
    const seen = new Set();
    for (const key of keys) {
      for (const segStart of edgeIndex.get(key) || []) {
        if (seen.has(segStart)) continue;
        seen.add(segStart);
        verts.push(segStart, segStart + 1);
      }
    }
    return verts;
  }

  function setCountryBorderColor(name, color) {
    const verts = getCountryBorderVertices(name);
    if (!verts.length) return null;
    paintVertexIndices(verts, color);
    return verts;
  }

  function reapplyPaintedBorders() {
    const painted = stateRef.current.paintedBorders;
    if (!painted) return;
    // Solid highlights last so they win on shared edges
    const entries = Object.entries(painted);
    entries.sort((a, b) => Number(a[1].flash) - Number(b[1].flash));
    for (const [name, info] of entries) {
      const verts = setCountryBorderColor(name, info.color);
      if (verts) info.vertices = verts;
    }
  }

  function clearAllCountryColors() {
    const anims = stateRef.current.highlightAnims;
    if (anims) {
      for (const anim of Object.values(anims)) anim.cancelled = true;
      stateRef.current.highlightAnims = {};
    }

    const painted = stateRef.current.paintedBorders;
    if (painted) {
      const white = new THREE.Color(BORDER_LINE_COLOR);
      for (const info of Object.values(painted)) {
        if (info.vertices) paintVertexIndices(info.vertices, white);
      }
      stateRef.current.paintedBorders = {};
    }
  }

  function highlightCountry(name, color = BORDER_LINE_COLOR_CORRECT, { flash = false } = {}) {
    clearHighlightAnim(name);

    const verts = setCountryBorderColor(name, color);
    if (!verts) return;

    if (!stateRef.current.paintedBorders) stateRef.current.paintedBorders = {};
    stateRef.current.paintedBorders[name] = { color, vertices: verts, flash };

    // Correct answers stay solid green until cleared
    if (!flash) return;

    // Wrong guesses: flash red, then ease gently back to white (no hard cut)
    const red = new THREE.Color(BORDER_LINE_COLOR_WRONG);
    const white = new THREE.Color(BORDER_LINE_COLOR);
    const mix = new THREE.Color();

    if (!stateRef.current.highlightAnims) stateRef.current.highlightAnims = {};
    const anim = { cancelled: false };
    stateRef.current.highlightAnims[name] = anim;

    const startTime = performance.now();
    const tick = (now) => {
      if (anim.cancelled) return;

      const t = Math.min((now - startTime) / HIGHLIGHT_FLASH_MS, 1);
      const info = stateRef.current.paintedBorders?.[name];
      const vertices = info?.vertices || verts;

      // Continuous strength: 1 = full red, 0 = white. Phases meet at the same value.
      let strength;
      if (t < 0.12) {
        const u = t / 0.12;
        strength = u * u * (3 - 2 * u); // smoothstep in → 1
      } else if (t < 0.38) {
        const u = (t - 0.12) / 0.26;
        // cos starts/ends at 1 so this joins cleanly with ease-in and fade
        strength = 0.7 + 0.3 * Math.cos(u * Math.PI * 4);
      } else {
        const u = (t - 0.38) / 0.62;
        // Slow ease-out to white (most of the animation)
        strength = Math.pow(1 - u, 2.75);
      }

      mix.copy(white).lerp(red, Math.max(0, strength));
      paintVertexIndices(vertices, mix);

      if (t >= 1) {
        // Already at white — clean up without a color snap
        clearHighlightAnim(name);
        if (stateRef.current.paintedBorders) {
          delete stateRef.current.paintedBorders[name];
        }
        reapplyPaintedBorders();
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // Quiz control functions
  function startQuiz() {
    beginWithProblems(generateProblemSet(), {
      multiplayer: false,
      questionTimer: turnTimer,
    });
  }

  function backToLobby() {
    setIsMultiplayer(false);
    isMultiplayerRef.current = false;
    setPlayMode('multi');
    setIsOpen(true);
  }

  function nextQuestion() {
    skipOnServer(quizRef.current);
    clearAllCountryColors();
    clearQuestionTimer();
    hideFeedback();
    advanceQuestion();
  }

  function endQuiz() {
    setQuizMode(false);
    setQuizQuestion(null);

    hideFeedback();

    clearAllCountryColors();
    if (timerRef.current) {
      clearInterval(timerRef.current);
    }
    clearQuestionTimer();

    if (isMultiplayerRef.current) {
      // Report in, then let the server call the round: it finishes on its own
      // once every connected player is done (or the round times out).
      reportDone();
      setWaitingForPlayers(true);
    } else {
      setShowSummary(true);
    }
    quizRef.current = null;
  }

  // Cleanup on unmount
  useEffect(() => {
    const state = stateRef.current;
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
      }
      if (questionTimerRef.current) {
        clearInterval(questionTimerRef.current);
      }
      clearTimeout(feedbackTimerRef.current);
      const anims = state.highlightAnims;
      if (anims) {
        for (const anim of Object.values(anims)) anim.cancelled = true;
        state.highlightAnims = {};
      }
      const painted = state.paintedBorders;
      if (painted) {
        const white = new THREE.Color(BORDER_LINE_COLOR);
        const geom = state.bordersGeometry;
        const colors = geom?.getAttribute('color');
        if (colors) {
          for (const info of Object.values(painted)) {
            for (const i of info.vertices || []) {
              colors.setXYZ(i, white.r, white.g, white.b);
            }
          }
          colors.needsUpdate = true;
        }
        state.paintedBorders = {};
      }
    };
  }, [stateRef]);

  useImperativeHandle(ref, () => ({
    handleGlobeClick,
    quizMode,
  }));

  // Tutorial modal
  // TODO: Move to separate component
  if (showTutorial) {
    return (
      <div className="tutorial-overlay">
        <div className="tutorial-modal">
          <h2>How to Play</h2>

          <div className="tutorial-section">
            <h3>🎯 Objective</h3>
            <p>
              Click on the correct country on the globe based on the question
              shown.
            </p>
          </div>

          <div className="tutorial-section">
            <h3>📝 Question Types</h3>
            <ul>
              <li>
                <strong>Flag Recognition:</strong> Identify the country by its
                flag
              </li>
              <li>
                <strong>Capital Cities:</strong> Find the country by its capital
                city
              </li>
              <li>
                <strong>Country Names:</strong> Locate the country by its name
              </li>
              <li>
                <strong>Mixed Challenge:</strong> Random mix of all types
              </li>
            </ul>
          </div>

          <div className="tutorial-section">
            <h3>🏆 Scoring</h3>
            <ul>
              <li>
                <strong>Base Points:</strong> 10 points per correct answer
              </li>
              <li>
                <strong>First Try Bonus:</strong> +5 points for getting it right
                first time
              </li>
              <li>
                <strong>Speed Bonus:</strong> +3 points for answering under 10
                seconds
              </li>
              <li>
                <strong>Streak Bonus:</strong> +1 point per consecutive correct
                answer
              </li>
              <li>
                <strong>Find Location:</strong> Moves camera to the correct
                location. In doing so, you will not get any points for that
                question, and it won&apos;t count toward your accuracy
              </li>
            </ul>
          </div>

          <div className="tutorial-section"></div>

          <button
            onClick={() => setShowTutorial(false)}
            className="tutorial-button"
          >
            Got it!
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div
        className="quiz-container "
      >
        {!quizMode ? (
          // Quiz Setup Screen
          <div>
            <div className="quiz-header">
              <div>
                <p className="quiz-kicker">Country Flag Quiz</p>
                <h2>World Quiz</h2>
              </div>
              <div className="quiz-header-actions">
                <button
                  onClick={() => setShowTutorial(true)}
                  className="help-button"
                  title="How to play"
                  type="button"
                >
                  ?
                </button>
                <button
                  type="button"
                  className="collapse-button"
                  onClick={() => setIsOpen(!isOpen)}
                  aria-label={isOpen ? 'Collapse panel' : 'Expand panel'}
                >
                  {isOpen ? '▲' : '▼'}
                </button>
              </div>
            </div>

            {!isOpen && (
              <button
                type="button"
                className="start-button start-button-compact"
                onClick={() => setIsOpen(true)}
              >
                Play
              </button>
            )}

            {isOpen && (
              <>
                <div className="mode-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    className={playMode === 'solo' ? 'active' : ''}
                    aria-selected={playMode === 'solo'}
                    onClick={() => {
                      if (playMode === 'multi') multiplayer.actions.leave();
                      setPlayMode('solo');
                    }}
                  >
                    Solo
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className={playMode === 'multi' ? 'active' : ''}
                    aria-selected={playMode === 'multi'}
                    onClick={() => setPlayMode('multi')}
                  >
                    Multiplayer
                  </button>
                </div>

                {playMode === 'solo' ? (
                  <>
                    <div className="form-group">
                      <label>Question Type</label>
                      <Select
                        value={quizType}
                        onChange={(e) => setQuizType(e.target.value)}
                      >
                        {QUESTION_TYPES.map((type) => (
                          <option key={type.value} value={type.value}>
                            {type.label}
                          </option>
                        ))}
                      </Select>
                    </div>

                    <div className="form-group">
                      <label>Number of Questions</label>
                      <Select
                        value={quizLength}
                        onChange={(e) =>
                          setQuizLength(
                            e.target.value === 'all'
                              ? 'all'
                              : Number(e.target.value)
                          )
                        }
                      >
                        <option value={5}>5 Questions</option>
                        <option value={10}>10 Questions</option>
                        <option value={20}>20 Questions</option>
                        <option value={50}>50 Questions</option>
                        <option value="all">All Countries</option>
                      </Select>
                    </div>

                    <div className="form-group">
                      <label>Time per Question</label>
                      <Select
                        value={turnTimer}
                        onChange={(e) => setTurnTimer(Number(e.target.value))}
                      >
                        {TURN_TIMER_OPTIONS.map((s) => (
                          <option key={s} value={s}>
                            {s === 0 ? 'Off' : `${s} seconds`}
                          </option>
                        ))}
                      </Select>
                    </div>

                    <div className="form-group">
                      <label>
                        <input
                          type="checkbox"
                          checked={ignoreIslands}
                          onChange={(e) => setIgnoreIslands(e.target.checked)}
                        />
                        Ignore Small Islands
                      </label>
                    </div>

                    <button
                      type="button"
                      onClick={startQuiz}
                      className="start-button"
                    >
                      Start Quiz
                    </button>
                  </>
                ) : (
                  <LobbyPanel
                    quizType={quizType}
                    quizLength={quizLength}
                    ignoreIslands={ignoreIslands}
                    turnTimer={turnTimer}
                    generateProblemSet={generateProblemSet}
                    lobby={multiplayer.lobby}
                    me={multiplayer.me}
                    isHost={multiplayer.isHost}
                    isSpectating={multiplayer.isSpectating}
                    status={multiplayer.status}
                    error={multiplayer.error}
                    notice={multiplayer.notice}
                    playerName={multiplayer.playerName}
                    actions={multiplayer.actions}
                    onSettingsChange={(settings) => {
                      if (settings.quizType != null)
                        setQuizType(settings.quizType);
                      if (settings.quizLength != null)
                        setQuizLength(settings.quizLength);
                      if (settings.ignoreIslands != null)
                        setIgnoreIslands(settings.ignoreIslands);
                      if (settings.turnTimer != null)
                        setTurnTimer(Number(settings.turnTimer) || 0);
                    }}
                  />
                )}
              </>
            )}
          </div>
        ) : (
          // Quiz Game Screen
          <div>
            {/* Header */}
            <div className="quiz-game-header">
              <div>
                <div className="question-counter">
                  Question {quizRef.questionNumber} /{' '}
                  {quizRef.problemSet.length}
                </div>
                <div className="score-display">Score: {score} pts</div>
              </div>
              <div className="timer-section">
                <div className="timer timer-normal">
                  {Math.floor(timeElapsed / 60)}:
                  {(timeElapsed % 60).toString().padStart(2, '0')}
                </div>
                {questionSecondsLeft != null && (
                  <div
                    className={`turn-timer ${
                      questionSecondsLeft <= 5 ? 'turn-timer-urgent' : ''
                    }`}
                  >
                    {questionSecondsLeft}s left
                  </div>
                )}
                <div className="streak-display">Streak: {streak}</div>
              </div>
            </div>

            {/* Question Display */}
            <div className="question-display">
              {quizQuestion ? (
                <div>
                  {quizQuestion.type === 'flag' ? (
                    <div className="question-content">
                      <img
                        src={quizQuestion.flag}
                        alt="flag"
                        className="flag-image"
                      />
                    </div>
                  ) : quizQuestion.type === 'capital' ? (
                    <div className="question-content">
                      <div className="question-text">
                        {quizQuestion.capital}
                      </div>
                    </div>
                  ) : (
                    <div className="question-content">
                      <div className="question-text">
                        {quizQuestion.country}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="loading-text">Loading question...</div>
              )}
            </div>

            {/* Action Buttons */}
            <div className="action-buttons">
              {!isMultiplayer && (
                <button onClick={findLocation} className="find-location-button">
                  📍 Find Location
                </button>
              )}

              <button onClick={nextQuestion} className="next-button">
                ➡️ Next Question
              </button>

              <button onClick={endQuiz} className="end-button">
                🏁 End
              </button>
            </div>

            {/* Stats */}
            <div className="stats-grid">
              <div>
                Accuracy: <strong>{accuracy}%</strong>
              </div>
              <div>
                Max Streak: <strong>{maxStreak}</strong>
              </div>
            </div>

            {isMultiplayer && lobbyPlayers.length > 0 && (
              <ul className="live-scores">
                {[...lobbyPlayers]
                  .filter((p) => !p.spectating)
                  .sort((a, b) => b.score - a.score)
                  .map((p, i) => (
                    <li
                      key={p.id}
                      className={p.id === playerId ? 'is-self' : ''}
                    >
                      <span>
                        {i + 1}. {p.name}
                        {!p.connected && ' (offline)'}
                      </span>
                      <span>
                        {p.score} pts ·{' '}
                        {p.finished ? 'done' : `${p.progress}/${p.total}`}
                      </span>
                    </li>
                  ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {waitingForPlayers && (
        <div className="summary-overlay">
          <div className="summary-modal waiting-modal">
            <h2>Waiting for players</h2>
            <p className="waiting-copy">
              You&apos;re done. Placements are ranked by points once everyone
              finishes — anyone who drops out is skipped automatically.
            </p>
            <div className="summary-score">
              <div className="score-number">{score} points</div>
            </div>
            <ul className="live-scores waiting-scores">
              {[...lobbyPlayers]
                .filter((p) => !p.spectating)
                .sort((a, b) => b.score - a.score)
                .map((p) => (
                  <li key={p.id} className={p.id === playerId ? 'is-self' : ''}>
                    <span>{p.name}</span>
                    <span>
                      {p.score} pts ·{' '}
                      {p.finished
                        ? 'finished'
                        : p.connected
                          ? `${p.progress}/${p.total}`
                          : 'offline'}
                    </span>
                  </li>
                ))}
            </ul>
            <div className="summary-actions">
              {multiplayer.isHost && (
                <button
                  type="button"
                  className="close-button"
                  onClick={multiplayer.actions.endRound}
                >
                  End round now
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showFeedback && (
        <div className="feedback-overlay" aria-live="polite">
          <div className={`feedback-toast ${feedbackType}`}>{feedback}</div>
        </div>
      )}

      {/* Quiz Summary Modal */}
      {showSummary && (
        <div className="summary-overlay">
          <div className="summary-modal">
            <div className="summary-emoji">
              {(() => {
                if (isMultiplayer && standings.length > 0) {
                  const place =
                    standings.find((p) => p.id === playerId)?.rank || 1;
                  if (place === 1) return '🏆';
                  if (place === 2) return '🥈';
                  if (place === 3) return '🥉';
                  return '📊';
                }
                if (accuracy >= 80) return '🏆';
                if (accuracy >= 60) return '🥈';
                if (accuracy >= 40) return '🥉';
                return '📊';
              })()}
            </div>

            <h2>Quiz Complete!</h2>

            <div className="summary-score">
              <div className="score-number">{score} points</div>
              <div className="score-details">
                {correctFirstTry} / {answeredCount} correct first try (
                {accuracy}% accuracy)
              </div>
              {answeredCount < (quizRef.problemSet?.length ?? 0) && (
                <div className="score-details">
                  Ended after {answeredCount} of {quizRef.problemSet.length}{' '}
                  questions
                </div>
              )}
            </div>

            <div className="summary-stats">
              <div className="stat-item">
                <div className="stat-label">Max Streak</div>
                <div className="stat-value">{maxStreak}</div>
              </div>
              <div className="stat-item">
                <div className="stat-label">Time</div>
                <div className="stat-value">
                  {Math.floor(timeElapsed / 60)}:
                  {(timeElapsed % 60).toString().padStart(2, '0')}
                </div>
              </div>
            </div>

            {isMultiplayer && standings.length > 0 && (
              <div className="summary-leaderboard">
                <h3>Final standings (by points)</h3>
                <ol>
                  {standings.map((p) => (
                    <li key={p.id} className={p.id === playerId ? 'is-self' : ''}>
                      <span>
                        {p.rank}. {p.name}
                        {!p.finished && ' (unfinished)'}
                      </span>
                      <span>{p.score} pts</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}

            <div className="summary-actions">
              <button
                onClick={() => {
                  setShowSummary(false);
                  if (isMultiplayer) {
                    backToLobby();
                  } else {
                    startQuiz();
                  }
                }}
                className="try-again-button"
              >
                {isMultiplayer ? 'Back to lobby' : 'Try Again'}
              </button>
              <button
                onClick={() => {
                  setShowSummary(false);
                  if (isMultiplayer) backToLobby();
                }}
                className="close-button"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
});

export default QuizMenu;

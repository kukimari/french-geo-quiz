// ===== MAP SETUP =====

const map = L.map('map', {
  center: [46.5, 2.3],
  zoom: 6,
  zoomControl: true,
  attributionControl: true
});

L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/">CARTO</a>',
  maxZoom: 19
}).addTo(map);

let geojsonLayer = null;
let layerByCode = {};  // code → Leaflet layer (built after GeoJSON loads)

const GEOJSON_URL = 'https://raw.githubusercontent.com/gregoiredavid/france-geojson/master/departements-version-simplifiee.geojson';

// ===== STYLES =====

function defaultStyle() {
  return { fillColor: '#a8c4e0', weight: 1, opacity: 1, color: '#555', fillOpacity: 0.6 };
}

function highlightStyle() {
  return { fillColor: '#f39c12', weight: 3, color: '#222', fillOpacity: 0.9 };
}

function correctStyle() {
  return { fillColor: '#27ae60', weight: 2, color: '#145a32', fillOpacity: 0.85 };
}

function wrongStyle() {
  return { fillColor: '#c0392b', weight: 2, color: '#7b241c', fillOpacity: 0.85 };
}

function dimStyle() {
  return { fillColor: '#cccccc', weight: 1, color: '#aaa', fillOpacity: 0.3 };
}

function inScopeStyle() {
  return defaultStyle();
}

// ===== QUIZ STATE =====

const state = {
  mode: 'find-on-map',
  scope: 'all',
  pool: [],
  remaining: [],
  current: null,
  score: { correct: 0, total: 0, streak: 0, maxStreak: 0 },
  awaitingClick: false,
  phase: 'question',  // 'question' | 'feedback' | 'complete'
  mapReady: false
};

// ===== DOM REFS =====

const el = {
  questionLabel:  document.getElementById('question-label'),
  questionText:   document.getElementById('question-text'),
  clickPrompt:    document.getElementById('click-prompt'),
  typeArea:       document.getElementById('type-area'),
  answerInput:    document.getElementById('answer-input'),
  submitBtn:      document.getElementById('submit-btn'),
  feedbackArea:   document.getElementById('feedback-area'),
  feedbackText:   document.getElementById('feedback-text'),
  correctAnswer:  document.getElementById('correct-answer'),
  nextBtn:        document.getElementById('next-btn'),
  hintRegion:     document.getElementById('hint-region'),
  scoreDisplay:   document.getElementById('score-display'),
  streakDisplay:  document.getElementById('streak-display'),
  progressBar:    document.getElementById('progress-bar'),
  roundComplete:  document.getElementById('round-complete'),
  finalScore:     document.getElementById('final-score'),
  bestStreak:     document.getElementById('best-streak'),
  missedList:     document.getElementById('missed-list'),
  replayBtn:      document.getElementById('replay-btn'),
  restartBtn:     document.getElementById('restart-btn'),
  mapError:       document.getElementById('map-error'),
  scopeSelect:    document.getElementById('scope-select'),
  regionSelect:   document.getElementById('region-select'),
  modeBtns:       document.querySelectorAll('.mode-btn'),
  questionCard:   document.getElementById('question-card')
};

// ===== UTILS =====

function normalize(str) {
  return str
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[-'\u2019\s]+/g, ' ')
    .trim();
}

function isCorrectAnswer(input, expected) {
  return normalize(input) === normalize(expected);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ===== PROGRESS (localStorage) =====

function loadProgress() {
  try { return JSON.parse(localStorage.getItem('fgq_progress') || '{}'); }
  catch { return {}; }
}

function recordResult(code, isCorrect) {
  const progress = loadProgress();
  if (!progress[code]) progress[code] = { seen: 0, correct: 0, lastSeen: 0 };
  progress[code].seen++;
  if (isCorrect) progress[code].correct++;
  progress[code].lastSeen = Date.now();
  try { localStorage.setItem('fgq_progress', JSON.stringify(progress)); } catch {}
}

// ===== MAP HELPERS =====

function resetAllStyles() {
  if (!geojsonLayer) return;
  geojsonLayer.eachLayer(layer => {
    const code = layer.feature.properties.code;
    if (state.scope === 'all') {
      layer.setStyle(defaultStyle());
    } else {
      const dept = DEPT_BY_CODE[code];
      layer.setStyle(dept && dept.region_code === state.scope ? inScopeStyle() : dimStyle());
    }
  });
}

function applyLayerStyle(code, styleFn) {
  const layer = layerByCode[code];
  if (layer) layer.setStyle(styleFn());
}

function highlightTarget(code) {
  resetAllStyles();
  applyLayerStyle(code, highlightStyle);
  const layer = layerByCode[code];
  if (layer) {
    layer.bringToFront();
    map.fitBounds(layer.getBounds(), { padding: [50, 50], maxZoom: 9 });
  }
}

function applyRegionScope() {
  if (!geojsonLayer) return;
  geojsonLayer.eachLayer(layer => {
    const code = layer.feature.properties.code;
    const dept = DEPT_BY_CODE[code];
    if (!dept) return;
    layer.setStyle(dept.region_code === state.scope ? inScopeStyle() : dimStyle());
  });
}

// ===== MAP EVENTS =====

function onEachFeature(feature, layer) {
  layer.on({
    click: handleMapClick,
    mouseover(e) {
      // Don't reveal the answer during find-on-map questions
      if (state.mode === 'find-on-map' && state.phase === 'question') return;
      const code = e.target.feature.properties.code;
      const dept = DEPT_BY_CODE[code];
      if (dept) {
        e.target.bindTooltip(
          `<strong>${code}</strong> — ${dept.nom}<br><em>${dept.prefecture}</em>`,
          { sticky: true, className: 'dept-tooltip' }
        ).openTooltip();
      }
    },
    mouseout(e) {
      e.target.closeTooltip();
    }
  });
}

function handleMapClick(e) {
  if (state.phase !== 'question' || !state.awaitingClick) return;
  const clicked = e.target.feature.properties.code;
  const isCorrect = clicked === state.current;
  processAnswer(isCorrect, clicked);
}

// ===== QUIZ LOGIC =====

function buildPool() {
  if (state.scope === 'all') {
    return DEPARTEMENTS.map(d => d.code);
  }
  return DEPARTEMENTS.filter(d => d.region_code === state.scope).map(d => d.code);
}

function startQuiz() {
  state.score = { correct: 0, total: 0, streak: 0, maxStreak: 0 };
  state.pool = buildPool();
  state.remaining = shuffle(state.pool);
  state.phase = 'question';

  el.roundComplete.hidden = true;
  el.questionCard.hidden = false;

  if (state.scope !== 'all') {
    applyRegionScope();
    // Fit map to region
    const regionDepts = DEPARTEMENTS.filter(d => d.region_code === state.scope);
    const codes = regionDepts.map(d => d.code);
    const layers = codes.map(c => layerByCode[c]).filter(Boolean);
    if (layers.length) {
      const bounds = layers.reduce((acc, l) => acc.extend(l.getBounds()), L.latLngBounds([]));
      map.fitBounds(bounds, { padding: [30, 30] });
    }
  } else {
    resetAllStyles();
    map.setView([46.5, 2.3], 6);
  }

  updateScore();
  nextQuestion();
}

function nextQuestion() {
  state.awaitingClick = false;
  state.phase = 'question';

  if (state.remaining.length === 0) {
    showRoundComplete();
    return;
  }

  state.current = state.remaining.pop();
  const dept = DEPT_BY_CODE[state.current];
  const region = REGIONS[dept.region_code];

  // Reset UI
  el.feedbackArea.hidden = true;
  el.feedbackText.className = '';
  el.feedbackText.textContent = '';
  el.correctAnswer.textContent = '';
  el.answerInput.value = '';

  // Set hint
  el.hintRegion.textContent = region ? `Région : ${region.nom}` : '';

  // Build question by mode
  buildQuestion(dept, region);
  updateScore();
}

function buildQuestion(dept, region) {
  switch (state.mode) {
    case 'find-on-map':
      el.questionLabel.textContent = 'Trouvez sur la carte :';
      el.questionText.textContent = `${dept.nom} (${dept.code})`;
      el.clickPrompt.hidden = false;
      el.typeArea.hidden = true;
      state.awaitingClick = true;
      // Show dept highlighted only in typed modes; for find-on-map just reset
      resetAllStyles();
      if (state.scope !== 'all') applyRegionScope();
      break;

    case 'name-this':
      el.questionLabel.textContent = 'Nommez ce département :';
      el.questionText.textContent = `Numéro ${dept.code}`;
      el.clickPrompt.hidden = true;
      el.typeArea.hidden = false;
      el.answerInput.focus();
      highlightTarget(dept.code);
      break;

    case 'number-quiz':
      el.questionLabel.textContent = 'Quel est le numéro ?';
      el.questionText.textContent = dept.nom;
      el.clickPrompt.hidden = true;
      el.typeArea.hidden = false;
      el.answerInput.focus();
      highlightTarget(dept.code);
      break;

    case 'prefecture-quiz':
      el.questionLabel.textContent = 'Quelle est la préfecture ?';
      el.questionText.textContent = `${dept.nom} (${dept.code})`;
      el.clickPrompt.hidden = true;
      el.typeArea.hidden = false;
      el.answerInput.focus();
      highlightTarget(dept.code);
      break;
  }
}

function handleSubmit() {
  if (state.phase !== 'question' || state.mode === 'find-on-map') return;
  const input = el.answerInput.value.trim();
  if (!input) return;

  const dept = DEPT_BY_CODE[state.current];
  let isCorrect = false;

  switch (state.mode) {
    case 'name-this':
      isCorrect = isCorrectAnswer(input, dept.nom);
      break;
    case 'number-quiz':
      isCorrect = input.trim().toUpperCase() === dept.code.toUpperCase();
      break;
    case 'prefecture-quiz':
      isCorrect = isCorrectAnswer(input, dept.prefecture);
      break;
  }

  processAnswer(isCorrect, null);
}

function processAnswer(isCorrect, clickedCode) {
  state.phase = 'feedback';
  state.awaitingClick = false;
  state.score.total++;
  recordResult(state.current, isCorrect);

  if (isCorrect) {
    state.score.correct++;
    state.score.streak++;
    if (state.score.streak > state.score.maxStreak) state.score.maxStreak = state.score.streak;
    applyLayerStyle(state.current, correctStyle);
    el.feedbackText.textContent = 'Correct !';
    el.feedbackText.className = 'correct';
    el.correctAnswer.textContent = '';
  } else {
    state.score.streak = 0;
    // Highlight correct answer on map
    applyLayerStyle(state.current, correctStyle);
    if (clickedCode && clickedCode !== state.current) {
      applyLayerStyle(clickedCode, wrongStyle);
    }
    const dept = DEPT_BY_CODE[state.current];
    el.feedbackText.textContent = 'Incorrect.';
    el.feedbackText.className = 'wrong';

    let correctText = '';
    switch (state.mode) {
      case 'find-on-map':
        correctText = `C'était : ${dept.nom} (${dept.code})`;
        break;
      case 'name-this':
        correctText = `Réponse : ${dept.nom}`;
        break;
      case 'number-quiz':
        correctText = `Réponse : ${dept.code}`;
        break;
      case 'prefecture-quiz':
        correctText = `Réponse : ${dept.prefecture}`;
        break;
    }
    el.correctAnswer.textContent = correctText;

    // Zoom to correct département
    const layer = layerByCode[state.current];
    if (layer) {
      layer.bringToFront();
      map.fitBounds(layer.getBounds(), { padding: [60, 60], maxZoom: 9 });
    }
  }

  el.feedbackArea.hidden = false;
  updateScore();
}

function updateScore() {
  const { correct, total, streak, maxStreak } = state.score;
  el.scoreDisplay.textContent = `${correct} / ${total}`;
  el.streakDisplay.textContent = streak >= 3 ? `Série : ${streak} 🔥` : '';
  const pct = state.pool.length ? (total / state.pool.length) * 100 : 0;
  el.progressBar.style.width = pct + '%';
}

function showRoundComplete() {
  state.phase = 'complete';
  resetAllStyles();
  if (state.scope !== 'all') applyRegionScope();

  el.questionCard.hidden = true;
  el.roundComplete.hidden = false;

  const { correct, total, maxStreak } = state.score;
  el.finalScore.textContent = `Score final : ${correct} / ${total}`;
  el.bestStreak.textContent = maxStreak >= 3 ? `Meilleure série : ${maxStreak}` : '';

  // Find missed questions from progress
  const progress = loadProgress();
  const missed = state.pool
    .filter(code => {
      const p = progress[code];
      return p && p.seen > 0 && p.correct < p.seen;
    })
    .map(code => {
      const d = DEPT_BY_CODE[code];
      return `${d.code} — ${d.nom} (${d.prefecture})`;
    });

  if (missed.length) {
    el.missedList.innerHTML = '<strong>À revoir :</strong><br>' + missed.join('<br>');
  } else {
    el.missedList.innerHTML = '';
  }
}

// ===== REGION SELECT POPULATION =====

function populateRegionSelect() {
  const sorted = Object.entries(REGIONS).sort((a, b) =>
    a[1].nom.localeCompare(b[1].nom, 'fr')
  );
  sorted.forEach(([code, r]) => {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = r.nom;
    el.regionSelect.appendChild(opt);
  });
}

// ===== EVENT LISTENERS =====

el.submitBtn.addEventListener('click', handleSubmit);

el.answerInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') handleSubmit();
});

el.nextBtn.addEventListener('click', () => {
  if (state.phase === 'feedback') nextQuestion();
});

el.replayBtn.addEventListener('click', () => {
  if (state.mapReady) startQuiz();
});

el.restartBtn.addEventListener('click', () => {
  el.roundComplete.hidden = true;
  el.questionCard.hidden = false;
  if (state.mapReady) startQuiz();
});

// Mode switching
el.modeBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    el.modeBtns.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.mode = btn.dataset.mode;
    if (state.mapReady) startQuiz();
  });
});

// Scope switching
el.scopeSelect.addEventListener('change', () => {
  const val = el.scopeSelect.value;
  if (val === 'region') {
    el.regionSelect.hidden = false;
    state.scope = el.regionSelect.value || el.regionSelect.options[0]?.value;
  } else {
    el.regionSelect.hidden = true;
    state.scope = 'all';
  }
  if (state.mapReady) startQuiz();
});

el.regionSelect.addEventListener('change', () => {
  state.scope = el.regionSelect.value;
  if (state.mapReady) startQuiz();
});

// ===== GEOJSON LOADING =====

populateRegionSelect();

fetch(GEOJSON_URL)
  .then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  })
  .then(data => {
    geojsonLayer = L.geoJSON(data, {
      style: defaultStyle,
      onEachFeature
    }).addTo(map);

    // Build lookup map
    geojsonLayer.eachLayer(layer => {
      const code = layer.feature.properties.code;
      layerByCode[code] = layer;
    });

    state.mapReady = true;
    el.questionText.textContent = '';
    startQuiz();
  })
  .catch(err => {
    console.error('GeoJSON load failed:', err);
    el.mapError.hidden = false;
    el.questionText.textContent = 'Erreur : impossible de charger la carte.';
  });

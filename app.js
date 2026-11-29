// Zero-build static viewer for the IChO Aufgabenarchiv.
// Supports both Git-diffable `.sql` dumps/patches and `.sqlite` binaries via sql.js,
// plus optional local PDF slice rendering via PDF.js.

const SQL_WASM_BASE = "https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/";
const PDFJS_WORKER = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

if (window.pdfjsLib) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
}

// Controlled vocabulary for internal criteria
const CONTROLLED_TOPIC_AREAS = [
  "Stöchiometrie",
  "Bindungstheorie",
  "Symmetrie",
  "Stoffchemie",
  "Festkörper",
  "Säure-Base",
  "Komplexe",
  "Redox",
  "Gleichgewichte",
  "Thermodynamik",
  "Kinetik",
  "Organische Synthese",
  "Mechanismen",
  "Strukturaufklärung",
  "Biochemie",
  "Quantenchemie (nicht MO)",
];

const SOURCE_TYPE_LABELS = {
  DE_AUFGABENBUCH: "Aufgabenbuch (DE)",
  IUVENTA_EN: "IUVENTA (EN)",
  PREP_PROBLEMS: "Prep. Problems",
  OTHER: "Sonstige",
};

const SCHEMA_SQL_v1_1 = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, filename TEXT NOT NULL, year INTEGER,
  source_type TEXT NOT NULL DEFAULT 'OTHER' CHECK(source_type IN ('DE_AUFGABENBUCH', 'IUVENTA_EN', 'PREP_PROBLEMS', 'OTHER')),
  source_url TEXT DEFAULT '', page_count INTEGER, notes TEXT
);
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY, source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  year INTEGER NOT NULL, round TEXT NOT NULL, exam_part TEXT DEFAULT '',
  task_number TEXT DEFAULT '', title TEXT DEFAULT '', language TEXT DEFAULT 'de',
  subjects TEXT NOT NULL DEFAULT 'Unbekannt',
  topic_areas TEXT DEFAULT '', specific_topic TEXT DEFAULT '',
  duration_min INTEGER, difficulty INTEGER, elaboration_quality INTEGER,
  concept_quality INTEGER, recyclability INTEGER,
  country TEXT DEFAULT '', reused_in TEXT DEFAULT '',
  points REAL, subtask_count INTEGER, raw_text TEXT DEFAULT '', solution_text TEXT DEFAULT '',
  extraction_confidence TEXT DEFAULT '', subject_confidence TEXT DEFAULT '',
  anomaly_flags TEXT DEFAULT '', review_status TEXT DEFAULT 'open',
  notes TEXT DEFAULT '', updated_at TEXT
);
CREATE TABLE IF NOT EXISTS slices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('question', 'solution')),
  seq INTEGER NOT NULL, page INTEGER NOT NULL,
  y_top REAL NOT NULL DEFAULT 65.0, y_bottom REAL NOT NULL DEFAULT 780.0,
  page_height REAL NOT NULL DEFAULT 842.0, is_manual INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS qualifiers (
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  key TEXT NOT NULL, value TEXT NOT NULL,
  value_type TEXT NOT NULL DEFAULT 'text', source TEXT NOT NULL DEFAULT 'excel',
  PRIMARY KEY (question_id, key, value)
);
CREATE TABLE IF NOT EXISTS latex_entries (
  question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  question_latex TEXT DEFAULT '', solution_latex TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'none', updated_at TEXT
);
`;

const state = {
  SQL: null,
  db: null,
  dbName: "",
  dbVersion: "v0.00.0",
  isDirty: false,
  pendingPatches: [],
  pdfMap: new Map(),
  pdfDocCache: new Map(),
  selectedId: null,
  sliceKind: "question",
  zoom: 1.2,
  editQualifiers: [],
  editSlices: [],
};

const el = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg) {
  const toast = el("toast");
  toast.textContent = msg;
  toast.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add("hidden"), 2800);
}

function bumpDbVersion(version) {
  const m = String(version || "").trim().match(/^v(\d{4})\.(\d{2})\.(\d+)(.*)$/);
  if (!m) return "v2026.00.1";
  return `v${m[1]}.${m[2]}.${Number(m[3]) + 1}${m[4]}`;
}

function sqlLiteral(val) {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "NULL";
  const s = String(val).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!s.includes("\n")) return `'${s.replace(/'/g, "''")}'`;
  let sentinel = "⏎";
  while (s.includes(sentinel)) sentinel += "⏎";
  return `replace('${s.replaceAll("\n", sentinel).replace(/'/g, "''")}', '${sentinel}', char(10))`;
}

function recordPatchStatement(sqlTemplate, params = []) {
  // Expand `?` placeholders deterministically so exported patch .sql is standalone & Git-readable
  let idx = 0;
  const expanded = sqlTemplate.replace(/\?/g, () => sqlLiteral(params[idx++]));
  state.pendingPatches.push(expanded.trim().replace(/;?$/, ";"));
  setDirty(true);
}

function setDirty(flag) {
  state.isDirty = flag;
  el("dirtyDot").classList.toggle("hidden", !flag);
  el("btnExportPatch").disabled = !state.db || !flag;
}

async function ensureSqlEngine() {
  if (!state.SQL) {
    state.SQL = await initSqlJs({
      locateFile: (file) => `${SQL_WASM_BASE}${file}`,
    });
  }
  return state.SQL;
}

function queryAll(sql, params = []) {
  if (!state.db) return [];
  const stmt = state.db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows.length ? rows[0] : null;
}

function execAndTrack(sql, params = []) {
  state.db.run(sql, params);
  recordPatchStatement(sql, params);
}

function enableFilterControls(enabled) {
  [
    "searchInput", "filterYearFrom", "filterYearTo", "filterRound", "filterSourceType",
    "filterTopicArea", "filterDifficulty", "filterRecyclability", "filterReused",
    "filterLatex", "filterReview", "filterQualifier", "btnResetFilters", "btnExportSql",
  ].forEach((id) => {
    el(id).disabled = !enabled;
  });
  el("filterSubjectsGroup").querySelectorAll("input").forEach((cb) => {
    cb.disabled = !enabled;
  });
}

function refreshMetaAndFilters() {
  const verRow = queryOne("SELECT value FROM meta WHERE key = 'db_version'");
  state.dbVersion = verRow?.value || "v0.00.0";
  el("dbVersionText").textContent = state.dbVersion;

  // Merge controlled topic areas + any existing values in DB
  const dbTopics = queryAll("SELECT topic_areas FROM questions WHERE COALESCE(topic_areas, '') != ''");
  const areaSet = new Set(CONTROLLED_TOPIC_AREAS);
  dbTopics.forEach((r) => {
    String(r.topic_areas).split(",").forEach((t) => {
      const clean = t.trim();
      if (clean) areaSet.add(clean);
    });
  });
  const areaSel = el("filterTopicArea");
  const curArea = areaSel.value;
  areaSel.innerHTML = '<option value="">Alle</option>' +
    Array.from(areaSet).map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join("");
  areaSel.value = curArea;

  const quals = queryAll("SELECT DISTINCT key, value FROM qualifiers ORDER BY key, value LIMIT 200");
  const qualSel = el("filterQualifier");
  const curQual = qualSel.value;
  qualSel.innerHTML = '<option value="">Alle</option>' +
    quals.map((r) => `<option value="${escapeHtml(`${r.key}::${r.value}`)}">${escapeHtml(r.key)}: ${escapeHtml(r.value)}</option>`).join("");
  qualSel.value = curQual;
}

function onDatabaseLoaded(name) {
  state.dbName = name;
  state.selectedId = null;
  state.pendingPatches = [];
  setDirty(false);
  el("dbStatusText").textContent = name;
  enableFilterControls(true);
  refreshMetaAndFilters();
  renderQuestionList();
  el("detailContent").classList.add("hidden");
  el("detailEmpty").classList.remove("hidden");
}

async function openDatabaseFile(file) {
  const SQL = await ensureSqlEngine();
  if (state.db) state.db.close();

  if (file.name.toLowerCase().endsWith(".sql")) {
    const sqlText = await file.text();
    state.db = new SQL.Database();
    state.db.run(sqlText);
  } else {
    const buf = await file.arrayBuffer();
    state.db = new SQL.Database(new Uint8Array(buf));
  }
  onDatabaseLoaded(file.name);
  showToast(`${file.name} geladen`);
}

function downloadTextFile(filename, content) {
  const blob = new Blob([content], { type: "text/sql;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function exportPatchSql() {
  if (!state.db || !state.pendingPatches.length) return;
  const nextVer = bumpDbVersion(state.dbVersion);
  const now = new Date().toISOString();
  const patchLines = [
    `-- IChO Aufgabenarchiv Patch (${state.dbVersion} -> ${nextVer})`,
    `-- Generated: ${now}`,
    "BEGIN TRANSACTION;",
    ...state.pendingPatches,
    `INSERT OR REPLACE INTO meta (key, value) VALUES ('db_version', ${sqlLiteral(nextVer)});`,
    `INSERT OR REPLACE INTO meta (key, value) VALUES ('built_at', ${sqlLiteral(now)});`,
    "COMMIT;",
    "",
  ];
  state.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('db_version', ?)", [nextVer]);
  state.dbVersion = nextVer;
  el("dbVersionText").textContent = nextVer;
  downloadTextFile(`patch_${nextVer}.sql`, patchLines.join("\n"));
  state.pendingPatches = [];
  setDirty(false);
  showToast(`Patch patch_${nextVer}.sql exportiert`);
}

function exportFullSql() {
  if (!state.db) return;
  let exportVer = state.dbVersion;
  if (state.pendingPatches.length) {
    exportVer = bumpDbVersion(state.dbVersion);
    state.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('db_version', ?)", [exportVer]);
    state.dbVersion = exportVer;
    el("dbVersionText").textContent = exportVer;
  }
  const now = new Date().toISOString();
  state.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('built_at', ?)", [now]);

  const lines = [
    "-- IChO Aufgabenarchiv Deterministic SQL Dump",
    `-- Version: ${exportVer}`,
    "-- Note: Each INSERT is strictly 1 line ordered by primary key for clean Git diffs.",
    "",
    SCHEMA_SQL_v1_1.trim(),
    "",
  ];

  const specs = [
    ["meta", ["key", "value"], "key"],
    ["sources", ["id", "filename", "year", "source_type", "source_url", "page_count", "notes"], "id"],
    [
      "questions",
      [
        "id", "source_id", "year", "round", "exam_part", "task_number", "title", "language",
        "subjects", "topic_areas", "specific_topic", "duration_min", "difficulty",
        "elaboration_quality", "concept_quality", "recyclability", "country", "reused_in",
        "points", "subtask_count", "raw_text", "solution_text", "extraction_confidence",
        "subject_confidence", "anomaly_flags", "review_status", "notes", "updated_at",
      ],
      "id",
    ],
    ["slices", ["id", "question_id", "kind", "seq", "page", "y_top", "y_bottom", "page_height", "is_manual"], "question_id, kind, seq, id"],
    ["qualifiers", ["question_id", "key", "value", "value_type", "source"], "question_id, key, value"],
    ["latex_entries", ["question_id", "question_latex", "solution_latex", "status", "updated_at"], "question_id"],
  ];

  for (const [table, cols, orderBy] of specs) {
    const colList = cols.join(", ");
    const rows = queryAll(`SELECT ${colList} FROM ${table} ORDER BY ${orderBy}`);
    if (!rows.length) continue;
    lines.push(`-- Table: ${table} (${rows.length} rows)`);
    for (const r of rows) {
      const vals = cols.map((c) => sqlLiteral(r[c])).join(", ");
      lines.push(`INSERT INTO ${table} (${colList}) VALUES (${vals});`);
    }
    lines.push("");
  }

  downloadTextFile("archive.sql", lines.join("\n"));
  state.pendingPatches = [];
  setDirty(false);
  showToast(`archive.sql (${exportVer}) exportiert`);
}

async function loadDemoDatabase() {
  const SQL = await ensureSqlEngine();
  if (state.db) state.db.close();
  state.db = new SQL.Database();
  state.db.run(SCHEMA_SQL_v1_1);

  const now = new Date().toISOString();
  state.db.run("INSERT INTO meta(key, value) VALUES ('schema_version', '1.1.1'), ('db_version', 'v2023.05.0-demo'), ('mode', 'demo')");
  state.db.run(
    "INSERT INTO sources(id, filename, year, source_type, source_url, page_count, notes) VALUES (?,?,?,?,?,?,?)",
    ["Aufgabenbuch_1996.pdf", "Aufgabenbuch_1996.pdf", 1996, "DE_AUFGABENBUCH",
     "https://www.scienceolympiaden.de/media/1106/download/Aufgabenbuch_1996.pdf?v=1", 110, "Demo"]
  );
  state.db.run(
    "INSERT INTO sources(id, filename, year, source_type, source_url, page_count, notes) VALUES (?,?,?,?,?,?,?)",
    ["v5-icho51-55.pdf", "v5-icho51-55.pdf", 2023, "IUVENTA_EN", "", 371, "55th IChO 2023"]
  );

  const demos = [
    [
      "DEMO_1996_R3_3_01", "Aufgabenbuch_1996.pdf", 1996, "R3", "K1", "3-01",
      "Legierungszusammensetzung durch Gasvolumetrie (Demo)", "de",
      "AC, PC", "Stöchiometrie, Stoffchemie", "Ideales Gasgesetz",
      15, 1, 1, 2, 1, "Deutschland", "2024-R3", 10, 2,
      "Aufgabe 1\nEine Probe enthält Magnesium- und Zinkpulver.\n5,00 g dieser Probe werden mit Schwefelsäure versetzt → 3,258 dm³ H₂.",
      "48,4 % Mg und 51,6 % Zn.", "mid_page_split", "approved", "",
    ],
    [
      "DEMO_2023_Int_Q7", "v5-icho51-55.pdf", 2023, "INT", "TH", "Q7",
      "Enzyme Kinetics (Demo)", "en",
      "PC, OC", "Kinetik, Biochemie", "Enzymkinetik",
      40, 3, 1, 2, 1, "Schweiz", "", null, 7,
      "THEORETICAL PROBLEM 7: Enzyme Kinetics\nThe Michaelis–Menten mechanism describes the kinetics of enzyme catalysis.",
      "Steady-state derivation and Lineweaver-Burk analysis.", "", "open", "",
    ],
  ];

  for (const r of demos) {
    state.db.run(
      `INSERT INTO questions(
        id, source_id, year, round, exam_part, task_number, title, language,
        subjects, topic_areas, specific_topic, duration_min, difficulty,
        elaboration_quality, concept_quality, recyclability, country, reused_in,
        points, subtask_count, raw_text, solution_text, anomaly_flags, review_status, notes, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [...r, now]
    );
  }
  state.db.run("INSERT INTO slices(question_id, kind, seq, page, y_top, y_bottom) VALUES ('DEMO_1996_R3_3_01','question',1,16,98,282)");
  state.db.run("INSERT INTO slices(question_id, kind, seq, page, y_top, y_bottom) VALUES ('DEMO_2023_Int_Q7','question',1,324,58,785)");
  state.db.run("INSERT INTO latex_entries(question_id, question_latex, solution_latex, status, updated_at) VALUES (?,?,?,?,?)",
    ["DEMO_1996_R3_3_01", "\\begin{aufgabe}{Legierungszusammensetzung}{10}\n...\n\\end{aufgabe}", "\\SI{48.4}{\\percent} Mg", "verified", now]);

  onDatabaseLoaded("Demo-Datenbank");
  showToast("Demo-Datenbank geladen");
}

const VOLUME_CANONICAL_FILES = {
  1: "v1-icho1-20.pdf",
  2: "v2-icho21-40.pdf",
  3: "v3-icho41-45.pdf",
  4: "v4-icho46-50.pdf",
  5: "v5-icho51-55.pdf",
};

function canonicalPdfKey(filename) {
  const base = String(filename || "").split(/[\\/]/).pop().trim().toLowerCase();
  if (!base) return "";
  const deMatch = base.match(/^(aufgabenbuch_\d{4})(?:_komplett[^.]*)?\.pdf$/i);
  if (deMatch) return `${deMatch[1].toLowerCase()}.pdf`;
  const volMatch = base.match(/^volume[\s_-]*([1-5])\b.*\.pdf$/i);
  if (volMatch) return VOLUME_CANONICAL_FILES[Number(volMatch[1])];
  return base;
}

async function scanDirectoryHandle(dirHandle) {
  for await (const entry of dirHandle.values()) {
    if (entry.kind === "file" && entry.name.toLowerCase().endsWith(".pdf")) {
      state.pdfMap.set(canonicalPdfKey(entry.name), entry);
    } else if (entry.kind === "directory") {
      await scanDirectoryHandle(entry);
    }
  }
}

async function linkPdfFolder() {
  if (window.showDirectoryPicker) {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: "read" });
      state.pdfMap.clear();
      state.pdfDocCache.clear();
      await scanDirectoryHandle(dirHandle);
      el("pdfStatusText").textContent = `${state.pdfMap.size} PDFs verknüpft`;
      showToast(`${state.pdfMap.size} lokale PDFs verknüpft`);
      if (state.selectedId) renderVisualTab();
      return;
    } catch (err) {
      if (err.name === "AbortError") return;
    }
  }
  el("pdfDirFallbackInput").click();
}

function getSelectedSubjectFilters() {
  return Array.from(el("filterSubjectsGroup").querySelectorAll("input:checked")).map((cb) => cb.value);
}

function getFilteredQuestions() {
  if (!state.db) return [];
  const clauses = ["1=1"];
  const params = [];

  const q = el("searchInput").value.trim().toLowerCase();
  if (q) {
    for (const tok of q.split(/\s+/).filter(Boolean)) {
      const pat = `%${tok}%`;
      clauses.push(`(
        LOWER(q.id) LIKE ? OR LOWER(q.title) LIKE ? OR LOWER(q.topic_areas) LIKE ? OR
        LOWER(q.specific_topic) LIKE ? OR LOWER(q.raw_text) LIKE ? OR LOWER(q.solution_text) LIKE ? OR
        LOWER(q.reused_in) LIKE ? OR LOWER(q.country) LIKE ? OR
        EXISTS (SELECT 1 FROM qualifiers ql WHERE ql.question_id = q.id AND LOWER(ql.key || ' ' || ql.value) LIKE ?)
      )`);
      params.push(pat, pat, pat, pat, pat, pat, pat, pat, pat);
    }
  }

  const selSubjects = getSelectedSubjectFilters();
  if (selSubjects.length) {
    const subOr = selSubjects.map(() => "(',' || REPLACE(q.subjects, ' ', '') || ',' LIKE ?)").join(" OR ");
    clauses.push(`(${subOr})`);
    selSubjects.forEach((s) => params.push(`%,${s},%`));
  }

  const yFrom = el("filterYearFrom").value.trim();
  const yTo = el("filterYearTo").value.trim();
  if (yFrom) { clauses.push("q.year >= ?"); params.push(Number(yFrom)); }
  if (yTo) { clauses.push("q.year <= ?"); params.push(Number(yTo)); }

  const round = el("filterRound").value;
  if (round) { clauses.push("q.round = ?"); params.push(round); }

  const sourceType = el("filterSourceType").value;
  if (sourceType) { clauses.push("s.source_type = ?"); params.push(sourceType); }

  const area = el("filterTopicArea").value;
  if (area) {
    clauses.push("(',' || REPLACE(q.topic_areas, ', ', ',') || ',' LIKE ?)");
    params.push(`%,${area},%`);
  }

  const diff = el("filterDifficulty").value;
  if (diff === "1-2") clauses.push("q.difficulty BETWEEN 1 AND 2");
  else if (diff === "3") clauses.push("q.difficulty = 3");
  else if (diff === "4-5") clauses.push("q.difficulty BETWEEN 4 AND 5");

  const rec = el("filterRecyclability").value;
  if (rec) { clauses.push("q.recyclability = ?"); params.push(Number(rec)); }

  const reused = el("filterReused").value;
  if (reused === "unused") clauses.push("TRIM(COALESCE(q.reused_in, '')) = ''");
  else if (reused === "reused") clauses.push("TRIM(COALESCE(q.reused_in, '')) != ''");

  const latexFilter = el("filterLatex").value;
  if (latexFilter === "has_any") clauses.push("COALESCE(le.status, 'none') IN ('draft', 'verified')");
  else if (latexFilter === "verified" || latexFilter === "draft") { clauses.push("le.status = ?"); params.push(latexFilter); }
  else if (latexFilter === "none") clauses.push("COALESCE(le.status, 'none') = 'none'");

  const review = el("filterReview").value;
  if (review === "anomalies") clauses.push("COALESCE(q.anomaly_flags, '') != ''");
  else if (review) { clauses.push("q.review_status = ?"); params.push(review); }

  const qual = el("filterQualifier").value;
  if (qual) {
    const [k, v] = qual.split("::");
    clauses.push("EXISTS (SELECT 1 FROM qualifiers ql WHERE ql.question_id = q.id AND ql.key = ? AND ql.value = ?)");
    params.push(k, v);
  }

  const sql = `
    SELECT q.*, s.source_type, COALESCE(le.status, 'none') AS latex_status
    FROM questions q
    LEFT JOIN sources s ON s.id = q.source_id
    LEFT JOIN latex_entries le ON le.question_id = q.id
    WHERE ${clauses.join(" AND ")}
    ORDER BY q.year DESC, q.round ASC, q.exam_part ASC, CAST(REPLACE(q.task_number, 'Q', '') AS INTEGER) ASC, q.task_number ASC
  `;
  return queryAll(sql, params);
}

function ratingLevel(val, max) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (max === 3) {
    if (num <= 1) return 1;
    if (num === 2) return 3;
    return 5;
  }
  return Math.min(5, Math.max(1, Math.round(num)));
}

function renderRatingPill(label, val, max, compact = false) {
  const lvl = ratingLevel(val, max);
  if (!lvl) return compact ? "" : `<span class="m-val">—</span>`;
  const cls = `rating-pill rating-${lvl}${compact ? " rating-compact" : ""}`;
  const text = compact ? `${label}:${val}` : `${val}`;
  return `<span class="${cls}" title="${escapeHtml(label)}: ${escapeHtml(val)} / ${max}">${escapeHtml(text)}</span>`;
}

function renderQuestionList() {
  const rows = getFilteredQuestions();
  el("resultCountText").textContent = `${rows.length} Aufgaben`;
  const listEl = el("questionList");

  if (!rows.length) {
    listEl.innerHTML = '<div class="empty-state"><p>Keine passenden Aufgaben gefunden.</p></div>';
    return;
  }

  listEl.innerHTML = rows.map((r) => {
    const activeCls = r.id === state.selectedId ? " active" : "";
    const roundBadgeCls = r.round === "INT" ? "badge badge-round-int" : "badge badge-round";
    const latexBadge =
      r.latex_status === "verified"
        ? '<span class="badge badge-latex-verified">LaTeX ✓</span>'
        : r.latex_status === "draft"
          ? '<span class="badge badge-latex-draft">LaTeX</span>'
          : "";
    const reusedBadge = r.reused_in
      ? `<span class="badge badge-reused" title="Genutzt in: ${escapeHtml(r.reused_in)}">Genutzt</span>`
      : "";
    const anomalyBadge = r.anomaly_flags
      ? `<span class="badge badge-anomaly" title="${escapeHtml(r.anomaly_flags)}">!</span>`
      : "";
    const title = r.title || `${r.round} ${r.task_number || r.id}`;
    const metaBits = [
      r.topic_areas || "Ohne Schwerpunktgebiet",
      r.duration_min ? `${r.duration_min} min` : null,
    ].filter(Boolean);
    const ratingPills = [
      renderRatingPill("S", r.difficulty, 5, true),
      renderRatingPill("R", r.recyclability, 3, true),
    ].filter(Boolean).join(" ");

    return `
      <div class="q-card${activeCls}" data-qid="${escapeHtml(r.id)}">
        <div class="q-card-top">
          <div class="badge-row">
            <span class="${roundBadgeCls}">${escapeHtml(r.year)} ${escapeHtml(r.round)}</span>
            <span class="badge badge-subject">${escapeHtml(r.subjects)}</span>
            ${reusedBadge}
            ${latexBadge}
            ${anomalyBadge}
          </div>
          <span class="q-card-id">${escapeHtml(r.task_number || "")}</span>
        </div>
        <div class="q-card-title">${escapeHtml(title)}</div>
        <div class="q-card-meta">${escapeHtml(metaBits.join(" · "))}${ratingPills ? ` ${ratingPills}` : ""}</div>
      </div>
    `;
  }).join("");
}

function renderTopicAreaCheckboxes(selectedCsv) {
  const selectedSet = new Set(
    String(selectedCsv || "").split(",").map((s) => s.trim()).filter(Boolean)
  );
  const allAreas = new Set([...CONTROLLED_TOPIC_AREAS, ...selectedSet]);
  el("editTopicAreasGroup").innerHTML = Array.from(allAreas).map((area) => `
    <label class="pill-check">
      <input type="checkbox" value="${escapeHtml(area)}" ${selectedSet.has(area) ? "checked" : ""} />
      <span>${escapeHtml(area)}</span>
    </label>
  `).join("");
}

function setEditSubjectCheckboxes(subjectsCsv) {
  const set = new Set(String(subjectsCsv || "Unbekannt").split(",").map((s) => s.trim()).filter(Boolean));
  el("editSubjectsGroup").querySelectorAll("input").forEach((cb) => {
    cb.checked = set.has(cb.value);
  });
}

function selectQuestion(qid) {
  state.selectedId = qid;
  renderQuestionList();

  const q = queryOne(
    `SELECT q.*, s.filename AS source_filename, s.source_type, s.source_url,
            COALESCE(le.question_latex, '') AS question_latex,
            COALESCE(le.solution_latex, '') AS solution_latex,
            COALESCE(le.status, 'none') AS latex_status
     FROM questions q
     LEFT JOIN sources s ON s.id = q.source_id
     LEFT JOIN latex_entries le ON le.question_id = q.id
     WHERE q.id = ?`,
    [qid]
  );
  if (!q) return;

  el("detailEmpty").classList.add("hidden");
  el("detailContent").classList.remove("hidden");

  const roundCls = q.round === "INT" ? "badge badge-round-int" : "badge badge-round";
  const srcLabel = SOURCE_TYPE_LABELS[q.source_type] || q.source_type || "Unbekannt";
  const badges = [
    `<span class="${roundCls}">${escapeHtml(q.year)} &middot; ${escapeHtml(q.round)} ${escapeHtml(q.exam_part || "")}</span>`,
    `<span class="badge badge-subject">${escapeHtml(q.subjects || "Unbekannt")}</span>`,
  ];
  if (q.reused_in) badges.push(`<span class="badge badge-reused">Genutzt in: ${escapeHtml(q.reused_in)}</span>`);
  if (q.latex_status === "verified") badges.push('<span class="badge badge-latex-verified">LaTeX geprüft</span>');
  else if (q.latex_status === "draft") badges.push('<span class="badge badge-latex-draft">LaTeX Entwurf</span>');
  if (q.review_status === "approved") badges.push('<span class="badge badge-approved">Freigegeben</span>');
  if (q.anomaly_flags) badges.push(`<span class="badge badge-anomaly">Hinweise: ${escapeHtml(q.anomaly_flags)}</span>`);
  el("detailBadges").innerHTML = badges.join("");

  el("detailTitle").textContent = q.title || `Aufgabe ${q.task_number || q.id}`;
  const langCode = (q.language || "").toUpperCase();
  const sourceDisplay = langCode && !srcLabel.includes(`(${langCode})`) ? `${srcLabel} (${langCode})` : srcLabel;
  const metaParts = [
    `Kennung: ${q.id}`,
    `Quelle: ${sourceDisplay}`,
    q.topic_areas ? `Gebiet: ${q.topic_areas}` : null,
    q.specific_topic ? `Thema: ${q.specific_topic}` : null,
    q.points != null ? `${q.points} Punkte` : null,
    q.subtask_count != null ? `${q.subtask_count} Teilaufgaben` : null,
  ].filter(Boolean);
  el("detailMetaLine").textContent = metaParts.join(" · ");
  el("quickReviewStatus").value = q.review_status || "open";

  // Criteria metric strip (color-coded pills for subjective ratings)
  const metricsHtml = [
    `<span class="metric-chip"><span class="m-lbl">Länge:</span><span class="m-val">${escapeHtml(q.duration_min ? `${q.duration_min} min` : "—")}</span></span>`,
    `<span class="metric-chip"><span class="m-lbl">Schwierigkeit:</span>${renderRatingPill("Schwierigkeit", q.difficulty, 5)}</span>`,
    `<span class="metric-chip"><span class="m-lbl">Ausarbeitung:</span>${renderRatingPill("Ausarbeitungsqualität", q.elaboration_quality, 3)}</span>`,
    `<span class="metric-chip"><span class="m-lbl">Konzept:</span>${renderRatingPill("Konzeptqualität", q.concept_quality, 5)}</span>`,
    `<span class="metric-chip"><span class="m-lbl">Recycling:</span>${renderRatingPill("Recyclingfähigkeit", q.recyclability, 3)}</span>`,
    `<span class="metric-chip"><span class="m-lbl">Land:</span><span class="m-val">${escapeHtml(q.country || "—")}</span></span>`,
    `<span class="metric-chip"><span class="m-lbl">Quelle:</span><span class="m-val">${escapeHtml(srcLabel)}</span></span>`,
    `<span class="metric-chip${q.reused_in ? " reused-active" : ""}"><span class="m-lbl">Genutzt in:</span><span class="m-val">${escapeHtml(q.reused_in || "noch nicht")}</span></span>`,
  ];
  el("detailCriteriaStrip").innerHTML = metricsHtml.join("");

  const firstSlice = queryOne(
    "SELECT page FROM slices WHERE question_id = ? AND kind = 'question' ORDER BY seq LIMIT 1",
    [qid]
  );
  const extBtn = el("btnExternalPdf");
  if (q.source_url) {
    extBtn.href = firstSlice ? `${q.source_url}#page=${firstSlice.page}` : q.source_url;
    extBtn.textContent = firstSlice ? `Original-PDF öffnen (S. ${firstSlice.page})` : "Original-PDF öffnen";
    extBtn.classList.remove("hidden");
  } else {
    extBtn.classList.add("hidden");
  }

  const quals = queryAll("SELECT key, value, source FROM qualifiers WHERE question_id = ? ORDER BY key, value", [qid]);
  el("detailQualifiersStrip").innerHTML = quals.map(
    (item) => `<span class="qual-pill"><strong>${escapeHtml(item.key)}:</strong> ${escapeHtml(item.value)}</span>`
  ).join("");

  el("rawTextView").textContent = q.raw_text || "(Kein extrahierter Aufgabentext vorhanden)";
  el("solutionTextView").textContent = q.solution_text || "(Kein extrahierter Lösungstext vorhanden)";

  el("latexStatusSelect").value = q.latex_status || "none";
  el("questionLatexInput").value = q.question_latex || "";
  el("solutionLatexInput").value = q.solution_latex || "";

  // Populate Edit Tab
  el("editTitle").value = q.title || "";
  setEditSubjectCheckboxes(q.subjects || "Unbekannt");
  renderTopicAreaCheckboxes(q.topic_areas || "");
  el("editSpecificTopic").value = q.specific_topic || "";
  el("editReusedIn").value = q.reused_in || "";
  el("editDuration").value = q.duration_min ?? "";
  el("editCountry").value = q.country || "";
  el("editDifficulty").value = q.difficulty ?? "";
  el("editElaboration").value = q.elaboration_quality ?? "";
  el("editConcept").value = q.concept_quality ?? "";
  el("editRecyclability").value = q.recyclability ?? "";
  el("editSourceType").value = q.source_type || "OTHER";
  el("editSourceUrl").value = q.source_url || "";
  el("editNotes").value = q.notes || "";

  state.editQualifiers = quals.map((x) => ({ ...x }));
  state.editSlices = queryAll(
    "SELECT id, kind, seq, page, y_top, y_bottom, page_height FROM slices WHERE question_id = ? ORDER BY kind, seq",
    [qid]
  );
  renderEditQualifiers();
  renderEditSlices();
  renderVisualTab();
}

async function getPdfDoc(filename) {
  const key = canonicalPdfKey(filename);
  if (state.pdfDocCache.has(key)) return state.pdfDocCache.get(key);
  const entry = state.pdfMap.get(key);
  if (!entry || !window.pdfjsLib) return null;
  const file = typeof entry.getFile === "function" ? await entry.getFile() : entry;
  const buf = await file.arrayBuffer();
  const doc = await window.pdfjsLib.getDocument({ data: buf }).promise;
  state.pdfDocCache.set(key, doc);
  return doc;
}

async function renderVisualTab() {
  if (!state.selectedId) return;
  const q = queryOne(
    "SELECT q.source_id, s.filename, s.source_url FROM questions q LEFT JOIN sources s ON s.id = q.source_id WHERE q.id = ?",
    [state.selectedId]
  );
  const slices = queryAll(
    "SELECT * FROM slices WHERE question_id = ? AND kind = ? ORDER BY seq",
    [state.selectedId, state.sliceKind]
  );
  const area = el("pdfRenderArea");
  const filename = q?.filename || q?.source_id || "";

  if (!slices.length) {
    area.innerHTML = `<div class="pdf-fallback-card"><p>Für den Bereich <strong>${state.sliceKind === "question" ? "Aufgabe" : "Lösung"}</strong> sind noch keine Seiten-Zuschnitte hinterlegt.</p></div>`;
    return;
  }

  if (!state.pdfMap.has(canonicalPdfKey(filename))) {
    const pagesDesc = slices.map((s) => `S. ${s.page} (y: ${Math.round(s.y_top)}–${Math.round(s.y_bottom)} pt)`).join(", ");
    const linkHtml = q?.source_url
      ? `<p><a class="btn btn-primary btn-small" href="${escapeHtml(q.source_url)}#page=${slices[0].page}" target="_blank" rel="noopener noreferrer">PDF online auf Seite ${slices[0].page} öffnen</a></p>`
      : "";
    area.innerHTML = `
      <div class="pdf-fallback-card">
        <h4>Lokale PDF nicht verknüpft (${escapeHtml(filename)})</h4>
        <p>Definierte Zuschnitte: ${escapeHtml(pagesDesc)}.</p>
        <p>Verknüpfe oben deinen lokalen PDF-Ordner (beliebiger Name), um die exakt zugeschnittenen Diagramme &amp; Formeln direkt hier anzuzeigen.</p>
        ${linkHtml}
      </div>
    `;
    return;
  }

  area.innerHTML = '<div class="pdf-fallback-card"><p>Rendere PDF-Zuschnitt …</p></div>';
  try {
    const pdfDoc = await getPdfDoc(filename);
    if (!pdfDoc) throw new Error("PDF.js nicht verfügbar");

    area.innerHTML = "";
    const dpr = window.devicePixelRatio || 1;
    const renderScale = state.zoom * dpr;

    for (const sl of slices) {
      if (sl.page < 1 || sl.page > pdfDoc.numPages) continue;
      const page = await pdfDoc.getPage(sl.page);
      const viewport = page.getViewport({ scale: renderScale });
      const ptToPx = viewport.height / (sl.page_height || 842);

      const fullCanvas = document.createElement("canvas");
      fullCanvas.width = Math.ceil(viewport.width);
      fullCanvas.height = Math.ceil(viewport.height);
      await page.render({ canvasContext: fullCanvas.getContext("2d"), viewport }).promise;

      const sy = Math.max(0, Math.floor(sl.y_top * ptToPx));
      const ey = Math.min(fullCanvas.height, Math.ceil(sl.y_bottom * ptToPx));
      const sh = Math.max(20, ey - sy);

      const cropCanvas = document.createElement("canvas");
      cropCanvas.width = fullCanvas.width;
      cropCanvas.height = sh;
      cropCanvas.style.width = `${Math.round(fullCanvas.width / dpr)}px`;
      cropCanvas.getContext("2d").drawImage(fullCanvas, 0, sy, fullCanvas.width, sh, 0, 0, fullCanvas.width, sh);

      const wrap = document.createElement("div");
      wrap.className = "slice-wrapper";
      wrap.appendChild(cropCanvas);

      const cap = document.createElement("div");
      cap.className = "slice-caption";
      cap.innerHTML = `<span>${escapeHtml(filename)} &middot; Seite ${sl.page}</span><span>${Math.round(sl.y_top)}–${Math.round(sl.y_bottom)} pt</span>`;
      wrap.appendChild(cap);
      area.appendChild(wrap);
    }
  } catch (err) {
    area.innerHTML = `<div class="pdf-fallback-card"><p>Fehler beim Rendern: ${escapeHtml(err.message)}</p></div>`;
  }
}

function renderEditQualifiers() {
  const container = el("editQualifiersList");
  if (!state.editQualifiers.length) {
    container.innerHTML = '<span class="q-card-meta">Keine zusätzlichen Qualifier hinterlegt.</span>';
    return;
  }
  container.innerHTML = state.editQualifiers.map((q, idx) => `
    <span class="qual-chip">
      <strong>${escapeHtml(q.key)}:</strong> ${escapeHtml(q.value)}
      <button type="button" data-remove-qual="${idx}" title="Entfernen">&times;</button>
    </span>
  `).join("");
}

function renderEditSlices() {
  const container = el("editSlicesList");
  if (!state.editSlices.length) {
    container.innerHTML = '<span class="q-card-meta">Keine Zuschnitte vorhanden.</span>';
    return;
  }
  container.innerHTML = state.editSlices.map((sl, idx) => `
    <div class="slice-edit-row" data-slice-idx="${idx}">
      <select data-field="kind">
        <option value="question" ${sl.kind === "question" ? "selected" : ""}>Aufgabe</option>
        <option value="solution" ${sl.kind === "solution" ? "selected" : ""}>Lösung</option>
      </select>
      <input type="number" data-field="page" value="${sl.page}" min="1" title="PDF-Seite" />
      <input type="number" data-field="y_top" value="${Math.round(sl.y_top)}" min="0" max="900" title="y_top (pt)" />
      <input type="number" data-field="y_bottom" value="${Math.round(sl.y_bottom)}" min="10" max="900" title="y_bottom (pt)" />
      <button type="button" class="btn btn-small btn-ghost" data-remove-slice="${idx}">Entfernen</button>
    </div>
  `).join("");
}

const ADVANCED_FILTER_IDS = [
  "filterYearFrom", "filterYearTo", "filterRound", "filterSourceType", "filterTopicArea",
  "filterDifficulty", "filterRecyclability", "filterReused",
  "filterLatex", "filterReview", "filterQualifier",
];

function countActiveAdvancedFilters() {
  let count = getSelectedSubjectFilters().length;
  for (const id of ADVANCED_FILTER_IDS) {
    if (el(id).value.trim() !== "") count++;
  }
  return count;
}

function updateFilterToggleButton() {
  const btn = el("btnToggleFilters");
  const panel = el("advancedFilters");
  if (!btn || !panel) return;
  const collapsed = panel.classList.contains("hidden");
  const activeCount = countActiveAdvancedFilters();
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.classList.toggle("has-active", collapsed && activeCount > 0);
  if (collapsed) {
    btn.textContent = activeCount > 0 ? `Filter (${activeCount}) ▾` : "Filter ▾";
  } else {
    btn.textContent = "Filter ▴";
  }
}

document.addEventListener("DOMContentLoaded", () => {
  el("btnToggleFilters").addEventListener("click", () => {
    el("advancedFilters").classList.toggle("hidden");
    updateFilterToggleButton();
  });

  el("dbFileInput").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (file) await openDatabaseFile(file);
    e.target.value = "";
  });

  el("btnLoadDemo").addEventListener("click", loadDemoDatabase);
  el("btnLinkPdfDir").addEventListener("click", linkPdfFolder);
  el("btnExportPatch").addEventListener("click", exportPatchSql);
  el("btnExportSql").addEventListener("click", exportFullSql);

  el("pdfDirFallbackInput").addEventListener("change", (e) => {
    const files = Array.from(e.target.files || []).filter((f) => f.name.toLowerCase().endsWith(".pdf"));
    state.pdfMap.clear();
    state.pdfDocCache.clear();
    files.forEach((f) => state.pdfMap.set(canonicalPdfKey(f.name), f));
    el("pdfStatusText").textContent = `${state.pdfMap.size} PDFs verknüpft`;
    showToast(`${state.pdfMap.size} lokale PDFs verknüpft`);
    if (state.selectedId) renderVisualTab();
  });

  let searchTimer = null;
  el("searchInput").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderQuestionList, 140);
  });

  el("filterSubjectsGroup").addEventListener("change", () => {
    updateFilterToggleButton();
    renderQuestionList();
  });

  ADVANCED_FILTER_IDS.forEach((id) => {
    el(id).addEventListener("change", () => {
      updateFilterToggleButton();
      renderQuestionList();
    });
  });

  el("btnResetFilters").addEventListener("click", () => {
    el("searchInput").value = "";
    el("filterSubjectsGroup").querySelectorAll("input").forEach((cb) => { cb.checked = false; });
    ADVANCED_FILTER_IDS.forEach((id) => { el(id).value = ""; });
    updateFilterToggleButton();
    renderQuestionList();
  });

  el("questionList").addEventListener("click", (e) => {
    const card = e.target.closest(".q-card");
    if (card?.dataset.qid) selectQuestion(card.dataset.qid);
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      el(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  [el("btnSliceKindQ"), el("btnSliceKindS")].forEach((btn) => {
    btn.addEventListener("click", () => {
      state.sliceKind = btn.dataset.kind;
      el("btnSliceKindQ").classList.toggle("active", state.sliceKind === "question");
      el("btnSliceKindS").classList.toggle("active", state.sliceKind === "solution");
      renderVisualTab();
    });
  });

  el("btnZoomOut").addEventListener("click", () => {
    state.zoom = Math.max(0.6, +(state.zoom - 0.2).toFixed(1));
    el("zoomLabel").textContent = `${Math.round(state.zoom * 100)}%`;
    renderVisualTab();
  });
  el("btnZoomIn").addEventListener("click", () => {
    state.zoom = Math.min(2.4, +(state.zoom + 0.2).toFixed(1));
    el("zoomLabel").textContent = `${Math.round(state.zoom * 100)}%`;
    renderVisualTab();
  });

  el("btnCopyQText").addEventListener("click", async () => {
    await navigator.clipboard.writeText(el("rawTextView").textContent);
    showToast("Aufgabentext kopiert");
  });
  el("btnCopySText").addEventListener("click", async () => {
    await navigator.clipboard.writeText(el("solutionTextView").textContent);
    showToast("Lösungstext kopiert");
  });
  el("btnCopyLatex").addEventListener("click", async () => {
    const qTex = el("questionLatexInput").value.trim();
    const sTex = el("solutionLatexInput").value.trim();
    await navigator.clipboard.writeText(sTex ? `${qTex}\n\n% --- Lösung ---\n${sTex}` : qTex);
    showToast("LaTeX-Code kopiert");
  });

  el("quickReviewStatus").addEventListener("change", () => {
    if (!state.selectedId) return;
    execAndTrack("UPDATE questions SET review_status = ?, updated_at = ? WHERE id = ?", [
      el("quickReviewStatus").value,
      new Date().toISOString(),
      state.selectedId,
    ]);
    selectQuestion(state.selectedId);
    showToast("Prüfstatus aktualisiert");
  });

  el("btnSaveLatex").addEventListener("click", () => {
    if (!state.selectedId) return;
    execAndTrack(
      "INSERT OR REPLACE INTO latex_entries(question_id, question_latex, solution_latex, status, updated_at) VALUES (?,?,?,?,?)",
      [
        state.selectedId,
        el("questionLatexInput").value,
        el("solutionLatexInput").value,
        el("latexStatusSelect").value,
        new Date().toISOString(),
      ]
    );
    selectQuestion(state.selectedId);
    showToast("LaTeX in DB übernommen");
  });

  // Mutual exclusion between 'Unbekannt' and {AC, OC, PC} in Edit Tab
  el("editSubjectsGroup").addEventListener("change", (e) => {
    const target = e.target;
    if (target.tagName !== "INPUT") return;
    const boxes = Array.from(el("editSubjectsGroup").querySelectorAll("input"));
    if (target.value === "Unbekannt" && target.checked) {
      boxes.forEach((b) => { if (b.value !== "Unbekannt") b.checked = false; });
    } else if (target.value !== "Unbekannt" && target.checked) {
      boxes.forEach((b) => { if (b.value === "Unbekannt") b.checked = false; });
    }
    if (!boxes.some((b) => b.checked)) {
      boxes.find((b) => b.value === "Unbekannt").checked = true;
    }
  });

  el("btnAddQualifier").addEventListener("click", () => {
    const k = el("newQualKey").value.trim();
    const v = el("newQualVal").value.trim();
    if (!k || !v) return;
    state.editQualifiers.push({ key: k, value: v, source: "manual" });
    el("newQualKey").value = "";
    el("newQualVal").value = "";
    renderEditQualifiers();
  });

  el("editQualifiersList").addEventListener("click", (e) => {
    const idx = e.target.dataset.removeQual;
    if (idx !== undefined) {
      state.editQualifiers.splice(Number(idx), 1);
      renderEditQualifiers();
    }
  });

  el("btnAddSlice").addEventListener("click", () => {
    const last = state.editSlices[state.editSlices.length - 1];
    state.editSlices.push({
      kind: state.sliceKind,
      page: last ? last.page + 1 : 1,
      y_top: 65,
      y_bottom: 780,
      page_height: 842,
    });
    renderEditSlices();
  });

  el("editSlicesList").addEventListener("click", (e) => {
    const idx = e.target.dataset.removeSlice;
    if (idx !== undefined) {
      state.editSlices.splice(Number(idx), 1);
      renderEditSlices();
    }
  });

  el("editSlicesList").addEventListener("change", (e) => {
    const row = e.target.closest(".slice-edit-row");
    const field = e.target.dataset.field;
    if (!row || !field) return;
    const sl = state.editSlices[Number(row.dataset.sliceIdx)];
    sl[field] = field === "kind" ? e.target.value : Number(e.target.value);
  });

  el("metaEditForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!state.selectedId) return;
    const now = new Date().toISOString();

    const checkedSubjects = Array.from(el("editSubjectsGroup").querySelectorAll("input:checked")).map((cb) => cb.value);
    const subjectsStr = checkedSubjects.length ? checkedSubjects.join(", ") : "Unbekannt";

    const checkedAreas = Array.from(el("editTopicAreasGroup").querySelectorAll("input:checked")).map((cb) => cb.value);
    const topicAreasStr = checkedAreas.join(", ");

    const intOrNull = (val) => (String(val).trim() === "" ? null : Number(val));

    execAndTrack(
      `UPDATE questions SET
        title = ?, subjects = ?, topic_areas = ?, specific_topic = ?,
        reused_in = ?, duration_min = ?, country = ?, difficulty = ?,
        elaboration_quality = ?, concept_quality = ?, recyclability = ?,
        notes = ?, updated_at = ?
      WHERE id = ?`,
      [
        el("editTitle").value.trim(),
        subjectsStr,
        topicAreasStr,
        el("editSpecificTopic").value.trim(),
        el("editReusedIn").value.trim(),
        intOrNull(el("editDuration").value),
        el("editCountry").value.trim(),
        intOrNull(el("editDifficulty").value),
        intOrNull(el("editElaboration").value),
        intOrNull(el("editConcept").value),
        intOrNull(el("editRecyclability").value),
        el("editNotes").value.trim(),
        now,
        state.selectedId,
      ]
    );

    const qRow = queryOne("SELECT source_id FROM questions WHERE id = ?", [state.selectedId]);
    if (qRow?.source_id) {
      execAndTrack(
        "UPDATE sources SET source_type = ?, source_url = ? WHERE id = ?",
        [el("editSourceType").value, el("editSourceUrl").value.trim(), qRow.source_id]
      );
    }

    execAndTrack("DELETE FROM qualifiers WHERE question_id = ?", [state.selectedId]);
    for (const q of state.editQualifiers) {
      execAndTrack(
        "INSERT OR IGNORE INTO qualifiers(question_id, key, value, value_type, source) VALUES (?,?,?,?,?)",
        [state.selectedId, q.key, q.value, "text", q.source || "manual"]
      );
    }

    refreshMetaAndFilters();
    selectQuestion(state.selectedId);
    showToast("Metadaten übernommen");
  });

  el("cropEditForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!state.selectedId) return;

    execAndTrack("DELETE FROM slices WHERE question_id = ?", [state.selectedId]);
    let qSeq = 1;
    let sSeq = 1;
    for (const sl of state.editSlices) {
      const seq = sl.kind === "solution" ? sSeq++ : qSeq++;
      execAndTrack(
        "INSERT INTO slices(question_id, kind, seq, page, y_top, y_bottom, page_height, is_manual) VALUES (?,?,?,?,?,?,?,1)",
        [state.selectedId, sl.kind, seq, sl.page, sl.y_top, sl.y_bottom, sl.page_height || 842]
      );
    }

    selectQuestion(state.selectedId);
    showToast("Zuschnitte übernommen");
  });
});

'use strict';
// SQLite-хранилище LokalAI (node:sqlite, встроенный модуль Node.js >= 22).
// Таблицы: conversations, messages, memory, tasks.
// Используется в main-процессе и в тестах (ядро не импортирует Electron).
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

function ensureDir(p) {
  try {
    fs.mkdirSync(p, { recursive: true });
  } catch (e) {
    /* ignore */
  }
}

function sqlNow() {
  return new Date().toISOString().replace('T', ' ').slice(0, 23);
}

function openDb(file) {
  let dbFile = file;
  if (dbFile === ':memory:') return new DatabaseSync(dbFile);
  if (!dbFile) dbFile = config.getConfig().paths.sqlite;
  dbFile = path.resolve(dbFile);
  ensureDir(path.dirname(dbFile));
  const db = new DatabaseSync(dbFile);
  // Совместная работа нескольких процессов с одной БД (GUI + Telegram-
  // worker): не падаем с SQLITE_BUSY сразу, а ждём до 5 секунд.
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT 'Новый диалог',
      summary TEXT,
      created TEXT NOT NULL,
      updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conv_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      reasoning TEXT,
      usage TEXT,
      ts TEXT NOT NULL,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, id);
    CREATE TABLE IF NOT EXISTS memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL DEFAULT 'fact',
      text TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      context TEXT,
      steps_json TEXT,
      updated TEXT NOT NULL
    );
  `);
  // Старые БД (без колонки summary): добавляем, если ещё нет.
  try {
    db.exec('ALTER TABLE conversations ADD COLUMN summary TEXT');
  } catch (e) {
    /* уже есть */
  }
}

function rowToObj(row) {
  if (!row) return null;
  const out = {};
  for (const k of Object.keys(row)) out[k] = row[k];
  return out;
}

function jsonCol(s) {
  if (s == null) return null;
  try {
    return JSON.parse(s);
  } catch (e) {
    return null;
  }
}

function createStore(file) {
  const db = openDb(file);
  migrate(db);

  db.exec('CREATE TABLE IF NOT EXISTS intent_dialogue (conv_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE, state TEXT NOT NULL)');
  const readIntent = db.prepare('SELECT state FROM intent_dialogue WHERE conv_id = ?');
  const writeIntent = db.prepare('INSERT INTO intent_dialogue (conv_id, state) VALUES (?, ?) ON CONFLICT(conv_id) DO UPDATE SET state = excluded.state');
  const deleteIntent = db.prepare('DELETE FROM intent_dialogue WHERE conv_id = ?');
  db.exec('CREATE TABLE IF NOT EXISTS orchestration (conv_id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
  // Separate ordinary chat snapshots cannot replace a saved project. Each CAS
  // commits its receipts and compatibility snapshot as one SQLite statement.
  db.exec('CREATE TABLE IF NOT EXISTS agent_runtime (conv_id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
  // Keep the large history outside progress snapshots. The owner revision and
  // its checkpoint are committed together, including after a WAL recovery.
  db.exec('CREATE TABLE IF NOT EXISTS runtime_checkpoint (conv_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE, state TEXT NOT NULL)');
  const checkpoint = db.prepare('SELECT state FROM runtime_checkpoint WHERE conv_id=?');
  const putCheckpoint = db.prepare('INSERT OR REPLACE INTO runtime_checkpoint(conv_id,state) VALUES (?,?)');
  const dropCheckpoint = db.prepare('DELETE FROM runtime_checkpoint WHERE conv_id=?');
  const readAgent = db.prepare('SELECT state FROM agent_runtime WHERE conv_id=?');
  function runtimeWriter(table) {
    const insert = db.prepare('INSERT OR IGNORE INTO ' + table + ' (conv_id,state) VALUES (?,?)');
    const update = db.prepare(`UPDATE ${table} SET state=? WHERE conv_id=?
      AND COALESCE(json_extract(state,'$.runtimeRevision'),0)=?`);
    return (run, previous) => {
      const expected = previous?.runtimeRevision ?? run.runtimeRevision ?? 0;
      const snapshot = JSON.stringify({ ...run, runtimeRevision: expected + 1 });
      const result = expected || previous || Object.hasOwn(run, 'runtimeRevision') ? update.run(snapshot, run.convId, expected) : insert.run(run.convId, snapshot);
      if (!result.changes) throw Object.assign(new Error('Устаревшая ревизия задачи. Обновите состояние.'), {code:'STALE_RUNTIME'});
      run.runtimeRevision = expected + 1;
    };
  }
  const commitProject = runtimeWriter('orchestration');
  const commitAgent = runtimeWriter('agent_runtime');
  const readOrchestration = db.prepare('SELECT state FROM orchestration WHERE conv_id = ?');
  const writeOrchestration = db.prepare(`INSERT INTO orchestration (conv_id, state) VALUES (?, ?)
    ON CONFLICT(conv_id) DO UPDATE SET state = excluded.state`);
  db.exec(`CREATE TABLE IF NOT EXISTS task_dataset_rows (
    conv_id INTEGER NOT NULL, owner TEXT NOT NULL, dataset TEXT NOT NULL, row_key TEXT NOT NULL,
    payload TEXT NOT NULL, PRIMARY KEY (conv_id, owner, dataset, row_key)
  )`);
  const selectDatasetRow = db.prepare('SELECT payload FROM task_dataset_rows WHERE conv_id=? AND owner=? AND dataset=? AND row_key=?');
  const putDatasetRow = db.prepare(`INSERT INTO task_dataset_rows VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(conv_id, owner, dataset, row_key) DO UPDATE SET payload=excluded.payload`);
  const countDataset = db.prepare('SELECT count(*) AS total FROM task_dataset_rows WHERE conv_id=? AND owner=? AND dataset=?');
  const pageDataset = db.prepare(`SELECT row_key, payload FROM task_dataset_rows WHERE conv_id=? AND owner=? AND dataset=?
    AND (row_key > ? OR ? IS NULL) AND instr(lower(payload), lower(?)) > 0 ORDER BY row_key LIMIT ?`);
  const api = {
    file: typeof file === 'string' && file !== ':memory:' ? path.resolve(file) : ':memory:',
    close() {
      try {
        db.close();
      } catch (e) {
        /* ignore */
      }
    },

    getIntent(convId) { return jsonCol(readIntent.get(convId)?.state); },
    saveIntent(convId, state) { writeIntent.run(convId, JSON.stringify(state)); },
    clearIntent(convId) { deleteIntent.run(convId); },
    recentIntentMessages(convId) {
      return db.prepare("SELECT role, content FROM messages WHERE conv_id = ? AND role IN ('user','assistant') ORDER BY id DESC LIMIT 6")
        .all(convId).reverse().map(({ role, content }) => ({ role, content: String(content || '').slice(-500) }));
    },
    getAgentRun(convId) { return jsonCol(readAgent.get(convId)?.state); },
    runtimeIds() { return db.prepare('SELECT conv_id FROM orchestration UNION SELECT conv_id FROM agent_runtime').all().map(row => row.conv_id); },
    commitRuntime(run, previous) {
      (run.lane === 'chat' ? commitAgent : commitProject)(run, previous);
    },
    getRuntimeCheckpoint(convId) { return jsonCol(checkpoint.get(convId)?.state); },
    clearRuntimeCheckpoint(convId) { dropCheckpoint.run(convId); },
    commitCheckpoint(run, state) {
      if (state && (state.runtimeId !== run.id || (state.projectId ?? null) !== (run.lane === 'chat' ? null : run.id))) {
        throw Object.assign(new Error('Контрольная точка другой задачи'), {code:'STALE_RUNTIME'});
      }
      const next = { ...run };
      db.exec('BEGIN IMMEDIATE');
      try {
        api.commitRuntime(next, run);
        if (state) putCheckpoint.run(run.convId, JSON.stringify({ ...state, runtimeRevision: next.runtimeRevision }));
        else dropCheckpoint.run(run.convId);
        db.exec('COMMIT');
        run.runtimeRevision = next.runtimeRevision;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    getOrchestration(convId) {
      const run = jsonCol(readOrchestration.get(convId)?.state);
      if (run) run.runtimeRevision ??= 0;
      return run;
    },
    saveOrchestration(run) {
      writeOrchestration.run(run.convId, JSON.stringify(run));
    },

    saveProjectMessage(run, message, receipt) {
      db.exec('BEGIN IMMEDIATE');
      try {
        api.addMessage(run.convId, message);
        if (receipt) api.addMessage(run.convId, { role: 'assistant', content: receipt });
        api.commitRuntime(run, run);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    mergeDataset(convId, owner, dataset, rows) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!api.getConversation(convId)) throw new Error('Диалог набора данных закрыт');
        let added = 0;
        let updated = 0;
        for (const [key, values] of rows) {
          const old = selectDatasetRow.get(convId, owner, dataset, key)?.payload;
          const payload = JSON.stringify({ ...(old ? JSON.parse(old) : {}), ...values });
          if (payload === old) continue;
          putDatasetRow.run(convId, owner, dataset, key, payload);
          if (old) updated++; else added++;
        }
        const { total } = countDataset.get(convId, owner, dataset);
        db.exec('COMMIT');
        return { dataset, total, added, updated };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    listDatasets(convId, owner) {
      return db.prepare(`SELECT dataset, count(*) AS total FROM task_dataset_rows
        WHERE conv_id=? AND owner=? GROUP BY dataset ORDER BY dataset LIMIT 100`).all(convId, owner);
    },
    readDataset(convId, owner, dataset, after, query, limit) {
      const rows = pageDataset.all(convId, owner, dataset, after, after, query, limit + 1);
      const page = rows.slice(0, limit);
      return { dataset, total: countDataset.get(convId, owner, dataset).total,
        rows: page.map(({ payload }) => JSON.parse(payload)), next: rows.length > limit ? page.at(-1).row_key : null };
    },

    // --- conversations ------------------------------------------------
    createConversation(title) {
      const now = sqlNow();
      const r = db.prepare('INSERT INTO conversations (title, created, updated) VALUES (?, ?, ?)').run(title || 'Новый диалог', now, now);
      return Number(r.lastInsertRowid);
    },
    listConversations() {
      return db.prepare('SELECT * FROM conversations ORDER BY updated DESC, id DESC').all();
    },
    getConversation(id) {
      return rowToObj(db.prepare('SELECT * FROM conversations WHERE id = ?').get(id));
    },
    setConversationTitle(id, title) {
      db.prepare('UPDATE conversations SET title = ?, updated = ? WHERE id = ?').run(title, sqlNow(), id);
    },
    // Сводка сжатого контекста (переносится между перезапусками,
    // чтобы сжатие не вычиталось заново).
    setConversationSummary(id, summary) {
      db.prepare('UPDATE conversations SET summary = ? WHERE id = ?').run(summary || null, id);
    },
    getConversationSummary(id) {
      const r = db.prepare('SELECT summary FROM conversations WHERE id = ?').get(id);
      return r && r.summary ? r.summary : null;
    },
    touchConversation(id) {
      db.prepare('UPDATE conversations SET updated = ? WHERE id = ?').run(sqlNow(), id);
    },
    deleteConversation(id) {
      db.prepare('DELETE FROM messages WHERE conv_id = ?').run(id);
      dropCheckpoint.run(id);
      db.prepare('DELETE FROM agent_runtime WHERE conv_id = ?').run(id);
      db.prepare('DELETE FROM orchestration WHERE conv_id = ?').run(id);
      db.prepare('DELETE FROM task_dataset_rows WHERE conv_id = ?').run(id);
      db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    },

    // --- messages -----------------------------------------------------
    // Durable boundary in the primary DB, independent of Telegram state.sqlite.
    remoteBoundaries(convId) {
      return db.prepare(`SELECT meta FROM messages WHERE conv_id=? AND role='system'
        AND CASE WHEN json_valid(meta) THEN json_extract(meta,'$.kind') END IN ('telegram-boundary','telegram-shared-boundary') ORDER BY id`).all(convId).map(r=>jsonCol(r.meta));
    },
    hasRemoteMessages(convId) {
      return !!db.prepare(`SELECT 1 FROM messages WHERE conv_id=? AND CASE WHEN json_valid(meta) THEN
        (json_extract(meta,'$.source')='telegram' OR json_extract(meta,'$.kind') IN ('telegram-boundary','telegram-shared-boundary')) ELSE 0 END LIMIT 1`).get(convId);
    },
    hasTelegramPrompt(convId, root) {
      return !!db.prepare(`SELECT 1 FROM messages WHERE conv_id=? AND role='user' AND CASE WHEN json_valid(meta) THEN
        (json_extract(meta,'$.source')='telegram' AND coalesce(json_extract(meta,'$.root'),json_extract(meta,'$.job'))=?) ELSE 0 END LIMIT 1`).get(convId,root);
    },
    hasSubmission(convId, requestId) {
      return !!db.prepare(`SELECT 1 FROM messages WHERE conv_id = ? AND role = 'user' AND json_valid(meta)
        AND json_extract(meta, '$.requestId') = ? LIMIT 1`).get(convId, requestId);
    },
    diagnostics(convId) {
      return db.prepare(`SELECT meta FROM messages WHERE conv_id = ? AND role = 'system' AND json_valid(meta)
        AND json_extract(meta, '$.kind') = 'diagnostic' ORDER BY id DESC LIMIT 50`)
        .all(convId).reverse().map(({ meta }) => jsonCol(meta).report);
    },
    addMessage(convId, { role, content, reasoning, usage, meta }) {
      const r = db
        .prepare('INSERT INTO messages (conv_id, role, content, reasoning, usage, ts, meta) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          convId,
          role,
          content == null ? '' : content,
          reasoning || null,
          usage ? JSON.stringify(usage) : null,
          sqlNow(),
          meta ? JSON.stringify(meta) : null
        );
      return Number(r.lastInsertRowid);
    },
    listMessages(convId, limit) {
      const lim = limit || 500;
      const rows = db.prepare('SELECT * FROM messages WHERE conv_id = ? ORDER BY id ASC LIMIT ?').all(convId, lim);
      return rows.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        reasoning: m.reasoning,
        usage: jsonCol(m.usage),
        ts: m.ts,
        meta: jsonCol(m.meta),
      }));
    },
    countMessages(convId) {
      const r = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conv_id = ?').get(convId);
      return Number(r.n);
    },
    lastMessagesBefore(convId, beforeId, limit) {
      const lim = limit || 200;
      const rows = db.prepare('SELECT * FROM messages WHERE conv_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(convId, beforeId, lim).reverse();
      return rows.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        reasoning: m.reasoning,
        usage: jsonCol(m.usage),
        ts: m.ts,
        meta: jsonCol(m.meta),
      }));
    },

    // --- memory -------------------------------------------------------
    addMemory(kind, text, importance) {
      const r = db
        .prepare('INSERT INTO memory (kind, text, importance, created) VALUES (?, ?, ?, ?)')
        .run(kind || 'fact', text, importance == null ? 0 : importance, sqlNow());
      return Number(r.lastInsertRowid);
    },
    listMemory(limit) {
      const lim = limit || 200;
      return db.prepare('SELECT * FROM memory ORDER BY importance DESC, id DESC LIMIT ?').all(lim);
    },
    // Простой поиск по ключевым словам (без эмбеддингов — по ARCHITECTURE.md).
    searchMemory(query, limit) {
      const words = String(query || '')
        .toLowerCase()
        .split(/[^a-zа-яё0-9_]+/i)
        .filter((w) => w.length >= 3);
      const lim = limit || 50;
      if (!words.length) return api.listMemory(lim);
      const like = words.map(() => 'text LIKE ?');
      const params = words.map((w) => `%${w}%`);
      try {
        return db.prepare(`SELECT * FROM memory WHERE ${like.join(' OR ')} ORDER BY importance DESC, id DESC LIMIT ?`).all(...params, lim);
      } catch (e) {
        return [];
      }
    },
    deleteMemory(id) {
      db.prepare('DELETE FROM memory WHERE id = ?').run(id);
    },

    // --- tasks ---------------------------------------------------------
    createTask({ title, status, context, steps }) {
      const r = db
        .prepare('INSERT INTO tasks (title, status, context, steps_json, updated) VALUES (?, ?, ?, ?, ?)')
        .run(title || 'Задача', status || 'pending', context ? JSON.stringify(context) : null, steps ? JSON.stringify(steps) : null, sqlNow());
      return Number(r.lastInsertRowid);
    },
    updateTask(id, patch) {
      const cur = rowToObj(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
      if (!cur) return null;
      let ctx = patch.context != null ? patch.context : cur.context;
      if (ctx != null && typeof ctx !== 'string') ctx = JSON.stringify(ctx);
      let steps = patch.steps != null ? patch.steps : jsonCol(cur.steps_json);
      const stepsStr = steps ? JSON.stringify(steps) : null;
      db.prepare('UPDATE tasks SET title = ?, status = ?, context = ?, steps_json = ?, updated = ? WHERE id = ?').run(
        patch.title != null ? patch.title : cur.title,
        patch.status || cur.status,
        ctx,
        stepsStr,
        sqlNow(),
        id
      );
      return api.getTask(id);
    },
    getTask(id) {
      const t = rowToObj(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
      if (t) {
        t.steps = jsonCol(t.steps_json);
        t.context = jsonCol(t.context);
      }
      return t;
    },
    listTasks(status) {
      const rows = status
        ? db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY updated DESC, id DESC').all(status)
        : db.prepare('SELECT * FROM tasks ORDER BY updated DESC, id DESC').all();
      return rows.map((t) => {
        t.steps = jsonCol(t.steps_json);
        t.context = jsonCol(t.context);
        return t;
      });
    },
    // Незавершённые задачи (для восстановления после перезапуска).
    listPending() {
      return db
        .prepare("SELECT * FROM tasks WHERE status IN ('pending', 'in_progress', 'failed') ORDER BY updated ASC, id ASC")
        .all()
        .map((t) => {
          t.steps = jsonCol(t.steps_json);
          t.context = jsonCol(t.context);
          return t;
        });
    },
    deleteTask(id) {
      db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    },
  };

  return api;
}

module.exports = { createStore, sqlNow };
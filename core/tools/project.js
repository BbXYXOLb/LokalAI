'use strict';
// Проекты: create/run/test (ARCHITECTURE.md §8).
// Запуск команд — через инъектированный runTerminal(cmd, cwd) (обычно
// реализация terminal.run), чтобы песочницу и лимиты не дублировать.
const fs = require('fs');
const path = require('path');

const SAFE_NAME = /^[a-zA-Z0-9_.-]+$/;

function createProjectTools(opts = {}) {
  const projectsDir = opts.projectsDir || 'data/projects';
  const runTerminal = opts.runTerminal || (async (cmd, cwd) => ({ stdout: '', stderr: 'runTerminal не задан', exit: 1, ms: 0 }));

  function projectPath(name) {
    const n = String(name || '').trim();
    if (!SAFE_NAME.test(n)) throw new Error('недопустимое имя проекта: ' + n);
    return opts.check ? opts.check(n, 'create') : path.resolve(projectsDir, n);
  }

  // run/test: имя не строже SAFE_NAME (важно, что каталог существует),
  // но должен оставаться внутри песочницы.
  function existingProjectDir(name) {
    const n = String(name || '').trim();
    if (opts.check) return opts.check(n || '.', 'terminal');
    if (!n || n === '.' || n === '..') throw new Error('недопустимое имя проекта: ' + n);
    const base = path.resolve(projectsDir);
    const p = path.resolve(base, n);
    if (p !== base && !p.startsWith(base + path.sep)) throw new Error('недопустимое имя проекта: ' + n);
    opts.protect?.(p, 'terminal');
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error('проект не найден: ' + n);
    return p;
  }

  function skeleton(name, type) {
    const dir = projectPath(name);
    opts.protect?.(dir, 'create');
    fs.mkdirSync(dir, { recursive: true });
    const created = [];
    const w = (rel, content) => {
      const p = opts.check ? opts.check(path.join(dir, rel), 'create') : path.join(dir, rel);
      opts.protect?.(p, 'create');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (!fs.existsSync(p)) {
        fs.writeFileSync(p, content, { encoding: 'utf8', flag: 'wx' });
        created.push(rel);
      }
    };
    if (type === 'python') {
      w('main.py', '# Проект ' + name + '\ndef main():\n    print("hello from ' + name + '")\n\nif __name__ == "__main__":\n    main()\n');
      w('requirements.txt', '');
    } else {
      // npm (по умолчанию)
      w('package.json', JSON.stringify({ name, version: '0.1.0', private: true, scripts: { start: 'node index.js', test: 'echo "no tests" && exit 0' } }, null, 2) + '\n');
      w('index.js', 'console.log("hello from ' + name + '");\n');
    }
    return { path: dir, created };
  }

  return [
    {
      name: 'project.list',
      parallel: true, // read-only: можно исполнять параллельно (ARCHITECTURE.md §8)
      description: 'Список проектов в песочнице (data/projects).',
      inputSchema: { type: 'object', properties: {} },
      run() {
        if (opts.check) opts.check('.', 'list');
        else fs.mkdirSync(projectsDir, { recursive: true });
        const entries = fs
          .readdirSync(projectsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort();
        return { projects: entries };
      },
    },
    {
      name: 'project.create',
      description: 'Создать проект-заготовку (npm или python) в песочнице. Существующие файлы не перезаписываются.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Имя проекта (латиница, цифры, _ . -)' },
          type: { type: 'string', description: 'Тип: npm (по умолчанию) или python' },
        },
        required: ['name'],
      },
      run(args) {
        const type = args.type === 'python' ? 'python' : 'npm';
        return skeleton(args.name, type);
      },
    },
    {
      name: 'project.run',
      description: 'Запустить проект: npm-проект — npm start (или указанный script), python — python main.py. Можно передать свою команду (выполнится в каталоге проекта).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Имя проекта' },
          cmd: { type: 'string', description: 'Своя команда (имеет приоритет)' },
        },
        required: ['name'],
      },
      safeCommand(args) {
        try { return args?.cmd ? opts.safeTerminal?.(args.cmd, existingProjectDir(args.name)) : null; }
        catch { return null; }
      },
      async run(args, context) {
        const dir = existingProjectDir(args.name);
        let cmd;
        if (args.cmd) {
          cmd = String(args.cmd);
        } else if (fs.existsSync(path.join(dir, 'package.json'))) {
          cmd = 'npm start';
        } else if (fs.existsSync(path.join(dir, 'main.py'))) {
          cmd = 'python main.py';
        } else {
          throw new Error('не определён способ запуска (нет package.json/main.py), передайте cmd');
        }
        const r = await runTerminal(cmd, dir, context);
        return { cmd, dir, stdout: r.stdout, stderr: r.stderr, exit: r.exit, ms: r.ms };
      },
    },
    {
      name: 'project.test',
      description: 'Прогнать тесты проекта: npm test (npm) или pytest (python).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Имя проекта' },
          cmd: { type: 'string', description: 'Своя команда тестов (имеет приоритет)' },
        },
        required: ['name'],
      },
      safeCommand(args) {
        try { return args?.cmd ? opts.safeTerminal?.(args.cmd, existingProjectDir(args.name)) : null; }
        catch { return null; }
      },
      async run(args, context) {
        const dir = existingProjectDir(args.name);
        const cmd = args.cmd
          ? String(args.cmd)
          : fs.existsSync(path.join(dir, 'package.json'))
            ? 'npm test'
            : fs.existsSync(path.join(dir, 'main.py'))
              ? 'python -m pytest'
              : null;
        if (!cmd) throw new Error('не определён способ запуска тестов, передайте cmd');
        const r = await runTerminal(cmd, dir, context);
        return { cmd, dir, stdout: r.stdout, stderr: r.stderr, exit: r.exit, ms: r.ms };
      },
    },
  ];
}

module.exports = { createProjectTools };
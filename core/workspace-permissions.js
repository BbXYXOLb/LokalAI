'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const { ROOT, isManagedInstall } = require('./config');
const managedRoot = isManagedInstall();

function protectedUpdatePath(target, operation) {
  if (!managedRoot || ['read', 'list', 'share'].includes(operation)) return false;
  const targets = ['main', 'renderer', 'core', 'telegram', 'installer', 'launcher', 'runtime', 'node_modules',
    'package.json', 'package-lock.json'].map((name) => path.join(ROOT, name));
  targets.push(path.join(path.dirname(ROOT), 'app-updates'));
  return targets.some((root) => within(root, target) || within(target, root));
}

const kinds = ['read', 'list', 'create', 'edit', 'delete', 'terminal', 'git', 'share'];

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function denied(target, operation, grantable = false) {
  return Object.assign(new Error('ACCESS_DENIED: ' + operation + ' · ' + target), {
    code: 'ACCESS_DENIED', path: target, operation, grantable,
  });
}

function probe(target, operation) {
  const base = path.parse(target).root;
  let current = base;
  let stat;
  for (const component of path.relative(base, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1) ||
          path.relative(current, fs.realpathSync.native(current)) !== '') throw denied(target, operation);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  return stat;
}

function createWorkspacePermissions(file) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    data = { projects: {}, chats: {} };
  }
  const session = new Map();
  const commandSession = new Map();
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    }
    finally { fs.rmSync(temp, { force: true }); }
  }
  function update(change) {
    const previous = structuredClone(data);
    try {
      change();
      save();
    } catch (error) {
      data = previous;
      throw error;
    }
  }
  const get = (id) => typeof id === 'string' && Object.hasOwn(data.projects, id) ? data.projects[id] : null;
  const chat = (id) => data.chats[String(id)] || { active: null, used: [] };
  function add(raw) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw) || /[\0]/.test(raw)) throw new Error('Укажите абсолютный путь');
    const root = path.resolve(raw);
    const identity = probe(root, 'list');
    if (root === path.parse(root).root || within(root, os.homedir()) || !identity?.isDirectory()) {
      throw new Error('Выберите существующую папку проекта внутри диска');
    }
    const existing = Object.values(data.projects).find((project) => path.relative(project.root, root) === '');
    if (existing) return existing.id;
    if (Object.values(data.projects).some((project) => within(project.root, root) || within(root, project.root))) {
      throw new Error('Вложенные рабочие директории должны использовать один набор разрешений');
    }
    const id = randomUUID();
    update(() => { data.projects[id] = { id, root, device: identity.dev, inode: identity.ino, permissions: { read: true, list: true } }; });
    return id;
  }
  function bind(convId, id) {
    if (id !== null && !get(id)) throw new Error('Рабочая директория недоступна');
    const state = chat(convId);
    update(() => { data.chats[String(convId)] = { active: id, used: [...new Set([...state.used, ...(id ? [id] : [])])] }; });
  }
  function set(id, permissions) {
    const project = get(id);
    if (!project) throw new Error('Рабочая директория недоступна');
    update(() => {
      project.permissions = Object.fromEntries(kinds.map((kind) => [kind, permissions?.[kind] === true]));
      // These approvals cannot be obtained through a tool's access request.
      if (project.permissions.share && permissions.repairCalls === true) project.permissions.repairCalls = true;
      if (project.permissions.share && permissions.takeover === true) project.permissions.takeover = true;
    });
    session.delete(id);
    commandSession.delete(id);
  }
  function setTerminalPolicy(id, policy, image, online = false) {
    if (!get(id) || !['confirm', 'approved-only', 'autonomous'].includes(policy) ||
        (policy === 'autonomous' && !/^sha256:[a-f0-9]{64}$/.test(image))) throw new Error('Недопустимая политика терминала');
    update(() => {
      const project = get(id);
      project.terminalPolicy = policy;
      if (policy === 'autonomous') {
        project.devImage = image;
        project.devOnline = online === true;
        for (const name of ['read','list','create','edit','terminal','git']) project.permissions[name] = true;
      } else {
        delete project.devImage;
        delete project.devOnline;
      }
    });
  }
  function setAndroidPolicy(id, value, section) {
    const reject = (code) => { throw Object.assign(new Error(code), { code }); };
    const project = get(id);
    if (!project) reject('WORKSPACE_UNREGISTERED');
    if (!value || ![undefined, 'local', 'docker'].includes(section)) reject('ANDROID_POLICY_INVALID');
    const policy = { ...project.androidPolicy };
    if (section !== 'docker') {
      const flags = section === 'local' ? ['localGradle', 'physicalInstall', 'exportApk'] : ['physicalInstall', 'exportApk'];
      if (flags.some((key) => typeof value[key] !== 'boolean')) reject('ANDROID_POLICY_INVALID');
      for (const key of flags) policy[key] = value[key];
    }
    if (section !== 'local') {
      if (typeof value.emulator !== 'boolean') reject('ANDROID_POLICY_INVALID');
      const image = value.image ?? '';
      if (image !== '' && (typeof image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image))) reject('ANDROID_POLICY_IMAGE_INVALID');
      if (value.emulator && !image) reject('ANDROID_POLICY_IMAGE_REQUIRED');
      Object.assign(policy, { image, emulator: value.emulator });
    }
    try { update(() => { project.androidPolicy = policy; }); }
    catch (error) {
      throw Object.assign(new Error('Не удалось записать правила Android', { cause: error }), { code: 'ANDROID_POLICY_SAVE_FAILED' });
    }
  }

  function setDiagnostics(id, enabled) {
    if (!get(id) || typeof enabled !== 'boolean') throw new Error('Недопустимая политика диагностики');
    update(() => { get(id).diagnosticsAllowed = enabled; });
  }

  function trustCommands(id, enabled) {
    if (!get(id)) throw new Error('Рабочая директория недоступна');
    update(() => {
      const project = get(id);
      project.trustedCommands = enabled === true;
      if (!enabled) delete project.commandApprovals;
    });
    if (!enabled) commandSession.delete(id);
  }
  function remove(id) {
    if (!get(id)) return;
    update(() => {
      data.retiredRoots = [...new Set([...(data.retiredRoots || []), get(id).root])];
      delete data.projects[id];
      for (const state of Object.values(data.chats)) if (state.active === id) state.active = null;
    });
    session.delete(id);
    commandSession.delete(id);
  }
  function scope(id, ceiling = kinds) {
    const root = get(id)?.root;
    if (!root) return null;
    const singleAccess = new AsyncLocalStorage();
    const rejected = new Map();
    const available = (kind) => ceiling.includes(kind) && !!get(id) &&
      (get(id).permissions[kind] === true || session.get(id)?.has(kind));
    function check(raw, requested) {
      if (typeof raw !== 'string' || !raw || /[\0]/.test(raw) ||
          raw.split(/[\\/]/).includes('..') ||
          (process.platform === 'win32' && (raw.replace(/^[a-z]:/i, '').includes(':') || /^\\\\[?.]\\/.test(raw) ||
            raw.split(/[\\/]/).some((part) => part !== '.' && /[ .]$/.test(part))))) throw denied(String(raw), requested);
      const target = path.resolve(root, raw);
      const project = get(id);
      if (!project || !within(root, target) || protectedUpdatePath(target, requested)) throw denied(target, requested);
      let identity;
      try { identity = probe(root, requested); }
      catch (error) {
        if (['EACCES', 'EPERM', 'ACCESS_DENIED'].includes(error.code)) {
          error.workspaceCode = error.code === 'ACCESS_DENIED' ? 'WORKSPACE_INVALID' : 'WORKSPACE_PERMISSION';
        }
        throw error;
      }
      if (!identity?.isDirectory() || identity.dev !== project.device || identity.ino !== project.inode) {
        throw Object.assign(denied(target, requested), { workspaceCode: identity ? 'WORKSPACE_INVALID' : 'WORKSPACE_MISSING' });
      }
      const stat = probe(target, requested);
      const operation = requested === 'write' ? stat ? 'edit' : 'create' : requested;
      if ((operation === 'delete' && target === root) || !ceiling.includes(operation)) throw denied(target, operation);
      if (!available(operation) && !singleAccess.getStore()?.has(operation + '\0' + target)) throw denied(target, operation, true);
      return target;
    }
    return {
      id, root, check,
      androidPolicy: () => get(id)?.androidPolicy || {},
      diagnosticsAllowed: () => get(id)?.diagnosticsAllowed !== false,
      devImage: () => get(id)?.terminalPolicy === 'autonomous' && /^sha256:[a-f0-9]{64}$/.test(get(id).devImage) ? get(id).devImage : null,
      devOnline: () => get(id)?.terminalPolicy === 'autonomous' && get(id).devOnline === true,
      terminalPolicy: () => get(id)?.terminalPolicy || 'confirm',
      commandRevision: () => [get(id)?.trustedCommands, get(id)?.commandApprovals, [...(commandSession.get(id) || [])]],
      commandAllowed(key, exact = false) {
        const project = get(id);
        return available('terminal') && !!((!exact && project?.trustedCommands) || project?.commandApprovals?.includes(key) ||
          commandSession.get(id)?.has(key));
      },
      rememberCommand(key, choice) {
        if (!available('terminal') || !/^[a-f0-9]{64}$/.test(key)) return;
        if (choice === 'session') {
          if (!commandSession.has(id)) commandSession.set(id, new Set());
          commandSession.get(id).add(key);
        }
        if (choice === 'always') update(() => {
          const project = get(id);
          project.commandApprovals = [...new Set([...(project.commandApprovals || []), key])];
        });
      },
      permissions: () => kinds.filter(available),
      externalControl: () => available('share') && (get(id).permissions.takeover ? 'execute' :
        get(id).permissions.repairCalls ? 'repair' : null),
      inherit: () => scope(id, kinds.filter(available)),
      run(call, ask) {
        const single = new Set();
        return singleAccess.run(single, async () => {
          const refused = new Set();
          try {
            for (;;) {
              const result = await call();
              if (result.code !== 'ACCESS_DENIED' || !result.grantable || !get(id)) return result;
              const key = result.operation + '\0' + result.path;
              if (rejected.has(result.operation)) return rejected.get(result.operation) || result;
              if (refused.has(key)) return result;
              refused.add(key);
              const choice = await ask(result);
              if (choice?.code) {
                const refusal = { ok: false, code: choice.code, error: choice.error };
                if (choice.code === 'APPROVAL_DENIED') rejected.set(result.operation, refusal);
                return refusal;
              }
              if (!get(id) || !choice) {
                rejected.set(result.operation, null);
                return result;
              }
              if (choice === 'once') single.add(key);
              if (choice === 'session') {
                if (!session.has(id)) session.set(id, new Set());
                session.get(id).add(result.operation);
              }
              if (choice === 'always') {
                update(() => { get(id).permissions[result.operation] = true; });
              }
            }
          } finally { single.clear(); }
        });
      },
    };
  }
  return {
    add, bind, set, remove, get, chat, scope, trustCommands, setTerminalPolicy, setDiagnostics, setAndroidPolicy,
    chatsFor: (id) => Object.entries(data.chats).filter(([, state]) => state.used.includes(id)).map(([chatId]) => chatId),
    hasProjects: () => Object.keys(data.projects).length > 0 || !!data.retiredRoots?.length,
    protect(target, operation) {
      const roots = [...Object.values(data.projects).map(({ root }) => root), ...(data.retiredRoots || [])];
      if (protectedUpdatePath(target, operation)) throw denied(target, operation);
      if (!roots.length && !managedRoot) return target;
      // Resolve the closest existing ancestor to catch aliases through junctions and links.
      let ancestor = target;
      let info;
      for (;;) {
        try {
          info = fs.lstatSync(ancestor);
          break;
        } catch (error) {
          if (error.code !== 'ENOENT' || ancestor === path.dirname(ancestor)) throw error;
          ancestor = path.dirname(ancestor);
        }
      }
      if (info.isFile() && info.nlink > 1) throw denied(target, operation);
      let canonical;
      try { canonical = path.join(fs.realpathSync.native(ancestor), path.relative(ancestor, target)); }
      catch { throw denied(target, operation); }
      if (protectedUpdatePath(canonical, operation)) throw denied(target, operation);
      if (roots.some((root) => within(root, target) || within(root, canonical) ||
          (['delete', 'edit'].includes(operation) && (within(target, root) || within(canonical, root))))) throw denied(target, operation);
      return target;
    },
    canShare: (convId) => chat(convId).used.every((id) => get(id)?.permissions.share === true),
    list: () => Object.values(data.projects).map((project) => ({
      ...project,
      sessionCommandCount: commandSession.get(project.id)?.size || 0,
      sessionPermissions: [...(session.get(project.id) || [])],
      available: (() => { try { const identity = probe(project.root, 'list'); return !!identity?.isDirectory() && identity.dev === project.device && identity.ino === project.inode; } catch { return false; } })(),
      chats: Object.entries(data.chats).filter(([, state]) => state.active === project.id).map(([id]) => id),
    })),
  };
}

function isProjectConversation(file, id) {
  try { return !!JSON.parse(fs.readFileSync(file, 'utf8')).chats[String(id)]?.used?.length; }
  catch (error) { return error.code !== 'ENOENT'; }
}

function readCheckedFile(check, target, maxBytes = Infinity) {
  const fd = fs.openSync(check(target, 'read'), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    const current = fs.lstatSync(check(target, 'read'));
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== current.ino || stat.dev !== current.dev) throw denied(target, 'read');
    if (stat.size > maxBytes) throw new Error('Файл превышает лимит размера');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    return data.subarray(0, offset);
  } finally { fs.closeSync(fd); }
}

module.exports = { createWorkspacePermissions, isProjectConversation, readCheckedFile };

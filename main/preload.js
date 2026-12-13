'use strict';
// Preload: безопасный мост renderer <-> main (contextIsolation=true, nodeIntegration=false).
const { contextBridge, ipcRenderer } = require('electron');

const INVOKE_CHANNELS = [
  'app:ready',
  'settings:window',
  'settings:catalog',
  'voice:settings',
  'voice:engine',
  'voice:capture',
  'voice:transcribe',
  'intent:compile',
  'intent:settings',
  'generation:get',
  'generation:save',
  'generation:profile',
  'remote:settings',
  'remote:save',
  'remote:check',
  'documents:attach',
  'documents:setup',
  'browser:settings',
  'browser:save',
  'models:settings',
  'models:save',
  'models:state',
  'models:test',
  'models:abort-test',
  'models:cancel',
  'workspace:projects',
  'workspace:tools',
  'project:permissions',
  'workspace:automation',
  'workspace:policy',
  'workspace:logs',
  'workspace:link',
  'updates:state',
  'updates:check',
  'updates:preferences',
  'updates:apply',
  'updates:download',
  'updates:installer',
  'updates:migrate',
  'engine:status',
  'engine:gguf-state',
  'engine:gguf-select',
  'engine:gguf-restore',
  'engine:model',
  'engine:models-detail',
  'engine:ollama-options',
  'engine:update-ollama',
  'engine:delete-model',
  'engine:pull',
  'engine:cancel-pull',
  'engine:start',
  'engine:restart',
  'engine:check',
  'engine:journal', 'engine:auth-diagnostics',
  'engine:profiles',
  'engine:stop',
  'chat:send',
  'project:settings',
  'project:plan',
  'process:output',
  'process:stop',
  'project:progress',
  'diagnostics:record',
  'diagnostics:settings',
  'project:control',
  'emergency:stop',
  'agent:continue',
  'agent:limits',
  'app:quit',
  'win:minimize',
  'win:close',
  'conversations:list',
  'conversations:open',
  'conversations:new',
  'conversations:title',
  'conversations:delete',
  'tasks:list',
  'tasks:create',
  'tasks:update',
  'tasks:delete',
  'memory:list',
  'memory:add',
  'memory:delete',
  'loop:check',
  'loop:reset',
  'compression:status',
  'telegram:settings',
  'telegram:save',
  'telegram:disable',
  'telegram:check',
  'telegram:autostart',
];
const SEND_CHANNELS = ['chat:abort'];
const ON_CHANNELS = ['process:changed', 'engine:phase', 'voice:command', 'updates:state', 'diagnostics:recorded', 'project:changed', 'engine:pull-progress', 'monitor:tick', 'chat:delta', 'chat:reasoning', 'chat:step', 'workspace:event', 'workspace:metrics', 'workspace:draft', 'workspace:delegation', 'models:changed'];

contextBridge.exposeInMainWorld('api', {
  invoke(ch, payload) {
    if (!INVOKE_CHANNELS.includes(ch)) return Promise.reject(new Error('channel: ' + ch));
    if (['chat:send', 'intent:compile'].includes(ch)) {
      try {
        const json = JSON.stringify(payload) || '';
        if (json.length > 8 * 1024 * 1024 || new TextEncoder().encode(json).length > 8 * 1024 * 1024) {
          return Promise.resolve({ ok: false, error: 'Запрос превышает защитный предел 8 МиБ вместе с историей и вложениями.' });
        }
      } catch {
        return Promise.resolve({ ok: false, error: 'Некорректный формат запроса' });
      }
    }
    return ipcRenderer.invoke(ch, payload);
  },
  send(ch) {
    if (SEND_CHANNELS.includes(ch)) ipcRenderer.send(ch);
  },
  on(ch, cb) {
    if (!ON_CHANNELS.includes(ch)) return () => {};
    const listener = (evt, data) => cb(data);
    ipcRenderer.on(ch, listener);
    return () => ipcRenderer.removeListener(ch, listener);
  },
});

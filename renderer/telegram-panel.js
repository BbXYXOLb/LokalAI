'use strict';
(() => {
  const el=document.createElement('section');el.id='telegram-panel';
  el.innerHTML=`<h2>Telegram</h2><details><summary>Удалённый интерфейс LokalAI</summary>
  <p class="muted">Только личный чат владельца. Не вводите токен в чат модели. DPAPI не защищает от других процессов с теми же правами Windows.</p>
  <label>Telegram User ID <input id="tg-owner" inputmode="numeric" autocomplete="off"></label>
  <label>Токен (пусто — оставить прежний) <input id="tg-token" type="password" autocomplete="off"></label>
  <label><input id="tg-enabled" type="checkbox"> Включить и запускать при открытии LokalAI</label>
  <h3>Общая история и память</h3>
  <label><input id="tg-sharedHistory" type="checkbox"> Разрешить подключать существующие локальные диалоги</label>
  <label><input id="tg-sharedMemory" type="checkbox"> Разрешить читать общую локальную память</label>
  <p class="muted">Эти разрешения раскрывают данные владельцу бота; ответы проходят через Telegram. Подключённые диалоги в GUI используют только безопасные инструменты. Отключение разрешения не удаляет уже отправленную переписку.</p>
  <h3>Инструменты</h3>
  <label><input id="tg-stats" type="checkbox"> Статистика текста</label>
  <label><input id="tg-web" type="checkbox"> Публичный HTTPS-поиск и чтение (с подтверждением запросов)</label>
  <label><input id="tg-reader" type="checkbox"> Изолированный текстовый браузер (без скриптов и профиля)</label>
  <label><input id="tg-files" type="checkbox"> Создание TXT / Markdown / JSON / DOCX, чтение файлов песочницы и снимки браузера</label>
  <p class="muted">Внешний HTTPS-запрос и отправка файла требуют одноразового подтверждения. Терминал, системные файлы, cookies, произвольный JS и MCP недоступны. Вложения: до 10 МиБ.</p>
  <h3>Производительность</h3>
  <label>Шагов (0 — общая настройка, 1–200; общий потолок берётся из ядра) <input id="tg-steps" type="number" min="0" max="200" value="30"></label>
  <label>Контекст <select id="tg-contextBudget"><option value="0">Наследовать общий</option><option value="65536">65 536</option><option value="81920">81 920</option><option value="98304">98 304</option></select></label>
  <p class="muted" id="tg-effective"></p><p class="muted">Выходной лимит: 8192 по умолчанию или общий limits.maxOutputTokens. Одновременно — одна генерация. Изменения вступают в силу после сохранения/перезапуска worker.</p>
  <p class="muted">Для определения ID сохраните токен без включения и запустите telegram/control.js identify.</p>
  <div class="btn-row"><button id="tg-save">Сохранить</button><button id="tg-check">Проверить</button></div>
  <div class="btn-row"><button id="tg-auto-on" class="mini">Автозапуск Windows</button><button id="tg-auto-off" class="mini">Убрать</button></div><p id="tg-auto-info" class="muted"></p><p id="tg-info" class="muted"></p><details><summary>Журнал (без содержимого)</summary><pre id="tg-audit"></pre></details></details><button id="tg-disable" class="danger">Отключить удалённый доступ</button>`;
  document.querySelector('#dash-panel').append(el);const q=id=>el.querySelector('#tg-'+id),info=t=>q('info').textContent=t;
  const keys=['stats','web','reader','files'];
  async function refresh(fill=false){const r=await window.api.invoke('telegram:settings');if(fill){q('owner').value=r.config.owner;q('steps').value=r.config.steps;q('contextBudget').value=r.config.contextBudget||0;q('sharedHistory').checked=r.config.sharedHistory===true;q('sharedMemory').checked=r.config.sharedMemory===true;for(const k of keys)q(k).checked=r.config.permissions?.[k]===true;q('enabled').checked=r.config.enabled;}
    q('effective').textContent='Действует: '+r.effective.steps+' шагов; контекст '+r.effective.contextBudget+'; вход (оценка) '+r.effective.inputBudget+'; выход '+r.effective.maxTokens+'; общий потолок '+(r.shared?.maxAgentSteps||100)+'.';
    const reasons = { disabled:'Интеграция выключена. Отметьте «Включить» и сохраните.', owner:'Укажите числовой Telegram User ID.', heartbeat:'Фоновый процесс не отвечает. Сохраните настройки, чтобы запустить его снова.', runtime:'Не найден portable Node.js.', spawn:'Windows не смогла запустить фоновый процесс.', privileges:'Запустите LokalAI обычным пользователем, без прав администратора.', engine:'Для Telegram укажите адрес локальной модели 127.0.0.1.', lock:'Не удалось получить блокировку фонового процесса.', token:'Не удалось прочитать сохранённый токен Windows.', database:'Не удалось открыть базу Telegram или историю LokalAI.' };
    const states = {offline:'Не работает',connecting:'Подключение',polling:'Ожидание',connected:'Подключён',backoff:'Переподключение',unauthorized:'Токен отклонён',conflict:'Другой polling',webhook_conflict:'Активен webhook',error:'Ошибка'};
    info((r.configured ? 'Токен задан. ' : 'Токен не задан. ') + (reasons[r.status.reason] || states[r.status.state] || r.status.state) + (r.status.bot ? ' ' + r.status.bot : ''));q('audit').textContent=r.audit.map(x=>new Date(x.at).toLocaleString()+' '+x.event).join('\n');}
  q('save').onclick=async()=>{q('save').disabled=true;try{const token=q('token').value;q('token').value='';const r=await window.api.invoke('telegram:save',{owner:q('owner').value.trim(),token,steps:Number(q('steps').value),contextBudget:Number(q('contextBudget').value),permissions:Object.fromEntries(keys.map(k=>[k,q(k).checked])),sharedHistory:q('sharedHistory').checked,sharedMemory:q('sharedMemory').checked,enabled:q('enabled').checked});if(r.ok)await refresh(true);else info(r.error);}catch{info('Не удалось сохранить настройки');}finally{q('save').disabled=false;}};
  q('check').onclick=async()=>{const r=await window.api.invoke('telegram:check');info(r.ok?'Бот: @'+r.bot:r.error);};
  async function auto(action){const r=await window.api.invoke('telegram:autostart',action);q('auto-info').textContent=r.ok?({installed:'Задача автозапуска установлена',removed:'Задача удалена',not_installed:'Автозапуск не установлен'}[r.status]||r.status):r.error;}
  q('auto-on').onclick=()=>auto('Install');q('auto-off').onclick=()=>auto('Remove');q('disable').onclick=async()=>{const r=await window.api.invoke('telegram:disable');if(r.ok)await refresh(true);else info(r.error);};
  el.querySelector('summary').onclick=()=>refresh(false).catch(()=>{});refresh(true).catch(()=>info('Настройки недоступны'));const timer=setInterval(()=>{if(el.querySelector('details').open)refresh(false).catch(()=>{});},5000);window.addEventListener('pagehide',()=>clearInterval(timer),{once:true});
})();

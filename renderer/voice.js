'use strict';

window.LokalVoice = (() => {
  const ui = (id) => document.getElementById(id);
  const numberFields = new Set(['port', 'sensitivity', 'pauseMs', 'volume', 'rate']);
  const names = () => [preferences.name, ...preferences.aliases.split(',')];
  let preferences;
  let capture;
  let session = 0;
  let speaking = false;
  let cooldown = 0;
  let utterance;
  let last = { text: '', at: 0 };
  let speakTimer;
  let ipc;
  let onText;
  const synthesis = window.speechSynthesis;
  const localVoices = () => (synthesis?.getVoices() || []).filter((voice) => voice.localService && /^(ru|en)\b/i.test(voice.lang));

  function status(text) {
    ui('voice-status').textContent = text;
    ui('voice-result').textContent = text;
  }

  function showDevices(select, choices, choice) {
    const current = select.options[0].textContent;
    select.replaceChildren(new Option(current, ''), ...choices.map(([label, value]) => new Option(label, value)));
    if (choice && !choices.some(([, value]) => value === choice)) select.add(new Option('Ранее выбранное устройство или голос', choice));
    select.value = choice;
  }

  async function devices() {
    try {
      const options = (await navigator.mediaDevices.enumerateDevices()).filter(({ kind, deviceId }) => kind === 'audioinput' && deviceId);
      showDevices(ui('voice-settings').elements.microphone, options.map(({ label, deviceId }, i) => [label || 'Микрофон ' + (i + 1), deviceId]), preferences.microphone);
    } catch { /* OS has not granted device access. */ }
  }

  function showVoices() {
    showDevices(ui('voice-settings').elements.voice, localVoices().map((voice) => [voice.name, voice.voiceURI]), preferences.voice);
  }

  function wav(parts, sampleRate) {
    const source = new Float32Array(parts.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      source.set(part, offset);
      offset += part.length;
    }
    const ratio = sampleRate / 16000;
    const length = Math.floor(source.length / ratio);
    const bytes = new Uint8Array(44 + length * 2);
    const view = new DataView(bytes.buffer);
    for (const [position, tag] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']]) {
      bytes.set(new TextEncoder().encode(tag), position);
    }
    for (const [position, value] of [[4, bytes.length - 8], [16, 16], [24, 16000], [28, 32000], [40, length * 2]]) view.setUint32(position, value, true);
    for (const [position, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) view.setUint16(position, value, true);
    for (let i = 0; i < length; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.max(start + 1, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += source[j];
      view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, sum / (end - start))) * 32767), true);
    }
    return bytes;
  }

  function stop(message = 'Микрофон выключен') {
    session++;
    const prior = capture;
    capture = null;
    clearTimeout(prior?.idleTimer);
    prior?.stream?.getTracks().forEach((track) => track.stop());
    if (prior?.audio) void prior.audio.close().catch(() => {});
    if (ipc) void ipc('voice:capture', false).catch(() => {});
    ui('voice-level').hidden = true;
    ui('voice-global').hidden = true;
    ui('voice-listen').setAttribute('aria-pressed', 'false');
    ui('voice-record').textContent = 'Диктовать';
    status(message);
  }

  async function sendSegment(current) {
    const { audio, parts, mode, id } = current;
    current.parts = [];
    current.duration = 0;
    current.quiet = 0;
    current.busy = true;
    status('Локальное распознавание…');
    try {
      const result = await ipc('voice:transcribe', wav(parts, audio.sampleRate));
      if (id !== session) return;
      if (!result.ok) { stop(result.error || 'Распознавание недоступно'); return; }
      const text = (result.text || '').trim();
      const command = mode === 'wake' ? window.VoiceLanguage.wakeCommand(text, names()) : text;
      if (mode !== 'wake') stop(command ? 'Распознано: ' + command : 'Речь не распознана');
      else status(command ? 'Распознано: ' + command : 'Микрофон включён · ожидание имени');
      if (!command?.trim()) return;
      const key = window.VoiceLanguage.normalize(command);
      if (key === last.text && Date.now() - last.at < 4500) return;
      last = { text: key, at: Date.now() };
      await onText(command.trim());
    } catch { if (id === session) stop('Не удалось распознать речь'); }
    finally { current.busy = false; }
  }

  function frame(current, samples) {
    if (capture !== current || speaking || performance.now() < cooldown || current.busy) return;
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    const level = Math.sqrt(energy / samples.length);
    ui('voice-level').value = Math.min(1, level * 4);
    if (current.mode === 'test') return;
    const ms = samples.length * 1000 / current.audio.sampleRate;
    const voiced = level >= 0.008 + (100 - preferences.sensitivity) * 0.00055;
    if (!current.parts.length && !voiced) { current.lead = samples; return; }
    if (!current.parts.length && current.lead) current.parts.push(current.lead);
    current.parts.push(samples);
    current.duration += ms;
    current.quiet = voiced ? 0 : current.quiet + ms;
    if (current.duration >= 20000 || current.quiet >= preferences.pauseMs) {
      if (current.duration - current.quiet >= 110) void sendSegment(current);
      else { current.parts = []; current.duration = 0; current.quiet = 0; }
    }
  }

  async function start(mode) {
    if (!preferences) return;
    if (capture?.mode === mode) { stop(); return; }
    stop();
    if (mode === 'wake' && !preferences.wake) { status('Сначала разрешите активацию по имени в настройках'); return; }
    if (speaking) { silence(); return; }
    const id = session;
    const current = { mode, id, parts: [], duration: 0, quiet: 0, busy: false };
    capture = current;
    try {
      if (!(await ipc('voice:capture', true)).ok) throw new Error('Включите фоновую запись или откройте окно');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: {
        ...(preferences.microphone ? { deviceId: { exact: preferences.microphone } } : {}),
        channelCount: 1, echoCancellation: true, noiseSuppression: true,
      }, video: false });
      if (session !== id) { stream.getTracks().forEach((track) => track.stop()); return; }
      current.stream = stream;
      current.audio = new AudioContext();
      await current.audio.audioWorklet.addModule('voice-audio.js');
      if (session !== id) return;
      const input = current.audio.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(current.audio, 'voice-audio');
      const muted = current.audio.createGain();
      muted.gain.value = 0;
      input.connect(worklet).connect(muted).connect(current.audio.destination);
      worklet.port.onmessage = ({ data }) => frame(current, data);
      await current.audio.resume();
      if (session !== id) return;
      ui('voice-level').hidden = false;
      ui('voice-global').hidden = false;
      ui('voice-listen').setAttribute('aria-pressed', String(mode === 'wake'));
      if (mode === 'manual') ui('voice-record').textContent = 'Выключить микрофон';
      status(mode === 'wake' ? 'Микрофон включён · ожидание имени' : 'Микрофон включён');
      if (mode !== 'wake') current.idleTimer = setTimeout(() => { if (!current.busy) stop(); }, 25000);
      for (const track of stream.getTracks()) track.addEventListener('ended', () => { if (capture === current) stop('Микрофон отключён'); });
      await devices();
    } catch (error) {
      if (session === id) stop('Микрофон недоступен. Проверьте разрешение и выбранное устройство.');
    }
  }

  function silence() {
    clearTimeout(speakTimer);
    utterance = null;
    synthesis?.cancel();
    speaking = false;
    cooldown = performance.now() + 700;
    ui('voice-silence').hidden = true;
    if (capture) { capture.parts = []; capture.lead = null; capture.duration = 0; capture.quiet = 0; }
  }

  function speak(text, { test = false, notification } = {}) {
    if (!preferences || !synthesis || (!test && (!preferences.speak ||
        (notification && (!preferences.notifications.includes(notification) ||
        window.VoiceLanguage.quiet(preferences.quietFrom, preferences.quietTo)))))) return;
    const voice = localVoices().find((item) => item.voiceURI === preferences.voice) ||
      localVoices().find((item) => item.lang.startsWith(/[А-Яа-яЁё]/u.test(text) ? 'ru' : 'en'));
    if (!voice) { if (test) status('Для этого языка нужен локальный системный голос'); return; }
    const cleaned = text.replace(/```[\s\S]*?(?:```|$)/g, ' ')
      .split('\n').filter((line) => !/^(?: {4}|\t|\s*at |\s*[{[}]|\s*\d{4}-\d{2}-\d{2}[T ])/u.test(line)).join(' ')
      .replace(/https?:\/\/\S+/g, ' ').replace(/[*#`]+/g, '').trim();
    if (!cleaned) return;
    silence();
    speaking = true;
    const phrases = (cleaned.match(/[^.!?]+[.!?]?/g) || [cleaned]).slice(0, 3).join(' ').slice(0, 340);
    utterance = new SpeechSynthesisUtterance(phrases);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.rate = preferences.rate;
    utterance.volume = preferences.volume;
    const current = utterance;
    current.onend = () => { if (utterance === current) silence(); };
    current.onerror = () => {
      if (utterance !== current) return;
      silence();
      if (test) status('Системный голос не удалось воспроизвести');
    };
    ui('voice-silence').hidden = false;
    speakTimer = setTimeout(silence, 35000);
    synthesis.speak(utterance);
  }

  function mount(invoke, handleText) {
    ipc = invoke;
    onText = handleText;
    const form = ui('voice-settings');
    function load(result) {
      if (!result?.settings) return;
      preferences = result.settings;
      for (const [key, value] of Object.entries(preferences)) {
        const input = form.elements[key];
        if (!input) continue;
        if (input.type === 'checkbox') input.checked = value;
        else input.value = value;
      }
      for (const input of form.querySelectorAll('[name="notice"]')) input.checked = preferences.notifications.includes(input.value);
      ui('voice-shortcut').textContent = result.shortcutAvailable ? 'Ctrl+Shift+Пробел — однократная запись или остановка озвучивания' :
        'Горячая клавиша Ctrl+Shift+Пробел доступна после сохранения настроек, если не занята другим приложением.';
      void devices();
      showVoices();
    }
    void ipc('voice:settings').then(load).catch(() => {});
    form.onsubmit = async (event) => {
      event.preventDefault();
      stop();
      const values = {};
      for (const input of form.elements) {
        if (!input.name || input.name === 'notice') continue;
        values[input.name] = input.type === 'checkbox' ? input.checked : numberFields.has(input.name) ? Number(input.value) : input.value;
      }
      values.notifications = [...form.querySelectorAll('[name="notice"]:checked')].map((input) => input.value);
      try {
        const result = await ipc('voice:settings', values);
        load(result);
        status(result.ok ? 'Голосовые настройки сохранены' : result.error || 'Ошибка сохранения');
      } catch { status('Ошибка сохранения'); }
    };
    synthesis?.addEventListener('voiceschanged', () => { if (preferences) showVoices(); });
    for (const button of ui('voice-engine-controls').querySelectorAll('button')) {
      button.onclick = async () => {
        button.disabled = true;
        try {
          const installing = button.dataset.voiceEngine === 'install';
          if (installing) ui('voice-engine-status').textContent = 'Скачиваем Whisper CPU и модель Base (около 145 МиБ)…';
          const result = await ipc('voice:engine', button.dataset.voiceEngine);
          const states = { stopped: 'остановлен', starting: 'запускается', running: 'процесс работает',
            stopping: 'останавливается', error: 'ошибка запуска' };
          if (!result.cancelled) ui('voice-engine-status').textContent = result.ok ?
            (installing ? 'Whisper установлен. Запустите STT и проверьте микрофон.' : 'Whisper · ' + states[result.state]) : result.error || 'Действие недоступно';
        } catch { ui('voice-engine-status').textContent = 'Не удалось изменить состояние Whisper'; }
        finally { button.disabled = false; }
      };
    }
    ui('voice-global').onclick = () => stop();
    ui('voice-record').onclick = () => start('manual');
    ui('voice-listen').onclick = () => start('wake');
    ui('voice-test-mic').onclick = () => start('test');
    ui('voice-test-tts').onclick = () => speak('Голосовой помощник LokalAI готов.', { test: true });
    ui('voice-silence').onclick = silence;
    window.addEventListener('pagehide', () => { stop(); silence(); }, { once: true });
  }
  return { mount, start, stop, speak, silence, toggle() { if (capture) stop(); else void start('manual'); } };
})();

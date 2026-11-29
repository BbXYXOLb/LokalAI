'use strict';
// CLI: тестовый запрос к модели (non-stream) + стриминг (флаг --stream).
const llm = require('./llm');

(async () => {
  const args = process.argv.slice(2);
  const useStream = args.includes('--stream');
  const prompt = args.filter((a) => a !== '--stream').join(' ') ||
    'Скажи, что ты такое, одним предложением.';

  const messages = [
    { role: 'system', content: 'Ты — локальный ассистент. Отвечай кратко и по делу.' },
    { role: 'user', content: prompt },
  ];

  if (useStream) {
    process.stdout.write('=== СТРИМ ===\n');
    process.stdout.write('');
    const r = await llm.chatStream(messages, {
      maxTokens: 400,
      onDelta: (d) => process.stdout.write(d),
      onReasoningDelta: (d) => process.stderr.write(d),
    });
    process.stdout.write('\n=== END ===\n');
    console.log('timing:', JSON.stringify(r.timing));
    return;
  }

  const r = await llm.chatComplete(messages, { maxTokens: 400 });
  if (r.reasoning) {
    console.log('=== REASONING ===');
    console.log(r.reasoning);
  }
  console.log('=== ОТВЕТ ===');
  console.log(r.content);
  console.log('=== USAGE ===');
  console.log(JSON.stringify(r.usage || {}));
  console.log('=== TIMING ===');
  console.log(`ms=${r.timing.ms}  tok/s=${r.timing.tokPerSec}`);
})().catch((e) => {
  console.error('ERROR:', e && e.message ? e.message : e);
  process.exit(1);
});

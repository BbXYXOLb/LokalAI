'use strict';

const { validateArgs } = require('./tools/contracts');

// A transport-only response schema. Never register it as an executable tool.
// Rebuild from complete frames, never from bytes of a rejected tool call.
function beginParts(schemas, name, remaining) {
  const target = schemas.find(s => s.function.name === name)?.function;
  if (!target || remaining < 2) return null;
  const properties = target.parameters?.properties || {};
  const fields = Object.keys(properties).filter(key => ['string','array'].includes(properties[key]?.type));
  if (!fields.length) return null;
  const parts = [];
  let previous;
  let field, base, total, bytes = 0;
  function request(limit) {
    const index = parts.length + 1;
    const size = Math.max(32, Math.floor(limit / 2));
    const text = {type:'string',minLength:1,maxLength:size};
    const array = {type:'array',minItems:1,maxItems:size};
    const parameters = {type:'object',additionalProperties:false,properties:{
      index:{type:'integer',const:index},
      total:total ? {type:'integer',const:total} : {type:'integer',minimum:2,maximum:remaining},
      ...(index === 1 && {field:{type:'string',enum:fields},base:{type:'object',properties,additionalProperties:false}}),
      part:field ? (properties[field].type === 'string' ? text : array) : {oneOf:[text,array]},
    }};
    parameters.required = Object.keys(parameters.properties);
    const description = 'Сборка аргументов '+name+'. Обязательные поля исходного вызова: ' +
      (target.parameters.required || []).join(', ') + '. Один вызов на часть. Нумерация с 1. total — число всех частей. ' +
      'В первой части field — имя большого поля, base — остальные аргументы без этого поля. ' +
      'part — продолжение строки или элементы массива, до '+size+' символов. Части соединяются без разделителей.';
    const schema = {type:'function',function:{name:'runtime_part',description,parameters}};
    // Bound repeated context to the immediately preceding accepted frame.
    const history = previous ? [{role:'assistant',content:JSON.stringify(previous)}] : [];
    return {schema,index,total,history,prompt: description+' Сформируй часть '+index+' с полным JSON. '+
      (field ? 'Продолжай поле '+JSON.stringify(field)+' без повторов.' : 'Начни заново. Предыдущая партия не исполнена.')};
  }

  function accept(reply, schema) {
    const call = reply.toolCalls?.[0];
    const args = call?.arguments;
    if (reply.toolCalls?.length !== 1 || call?.name !== schema.function.name ||
        validateArgs(schema.function.parameters,args)) throw new Error('Неверная схема или порядок частей');
    if (!parts.length) {
      ({field,base,total} = args);
      if (Object.hasOwn(base,field)) throw new Error('Повторяемое поле в базовых аргументах');
    }
    const value = args.part;
    if (!value.length || (properties[field].type === 'string') !== (typeof value === 'string'))
      throw new Error('Пустая часть или неверный тип поля');
    bytes += Buffer.byteLength(JSON.stringify(args));
    if (bytes > 4 * 1024 * 1024) throw new Error('Превышен размер буфера аргументов');
    parts.push(value);
    previous = args;
    if (parts.length < total) return null;
    const combined = {...base,[field]:typeof value === 'string' ? parts.join('') : parts.flat()};
    if (validateArgs(target.parameters,combined)) throw new Error('Собранные аргументы не соответствуют исходной схеме');
    return {id:call.id,name,arguments:combined};
  }
  return {request,accept};
}

module.exports = { beginParts };

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const gen = require('../core/generation');

test('legacy selections migrate without rewriting unrelated settings or changing execution limits', () => {
  assert.equal(gen.read({}).level,'standard');
  for (const [profile,level] of Object.entries({fast:'fast',normal:'standard',coding:'deep',deep:'deep',long:'maximum',custom:'standard'})) {
    const cfg = {generation:{profile,custom:{steps:73,temperature:0,thinking:'off'}},engine:{contextSize:32768},permission:false};
    const before = JSON.stringify(cfg);
    const migrated = gen.read(cfg);
    assert.equal(migrated.level,level);
    assert.deepEqual(gen.read({generation:JSON.parse(JSON.stringify(migrated))}),migrated);
    assert.equal(JSON.stringify(cfg),before);
    for (const name of Object.keys(gen.levels)) {
      const {level:active,thinking,...values} = gen.resolve(cfg,name);
      assert.equal(active,name);
      assert.equal(values.steps,73);
      assert.equal(values.temperature,0);
      assert.deepEqual(values,((({level,thinking,...common})=>common)(gen.resolve(cfg,'standard'))));
    }
  }
  assert.ok(gen.resolve({generation:{profile:'normal',custom:{repeatedActions:false}}}).repeatedActions);
});

test('native reasoning is capability gated and simple operations keep room for tool payloads', () => {
  for (const [name,level] of Object.entries(gen.levels)) {
    const config = gen.resolve({},name,131072);
    const effort = gen.effort(config,'project');
    assert.ok(effort.tokens <= level.reasoning && effort.tokens <= config.output/3);
    assert.ok(gen.effort(config,'action','Создай файл').tokens <= 128);
    assert.ok(gen.effort(config,'chat','Здравствуйте').tokens <= 384);
    assert.deepEqual(JSON.parse(JSON.stringify(gen.inference(effort,{}))),{thinking:'auto'});
    assert.equal(gen.inference(effort,{budget:true}).reasoningBudgetTokens,effort.tokens);
    assert.equal(gen.inference(effort,{template:true}).thinking,level.thinking);
    assert.equal(gen.inference(effort,{budget:true},true).reasoningBudgetTokens,0);
  }
});

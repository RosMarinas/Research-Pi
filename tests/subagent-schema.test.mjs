import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import codexDelegateExtension from '../.pi/extensions/codex-delegate.ts';

test('registered subagent schema exposes answer dictionaries without ACP-incompatible patternProperties', () => {
 const tools = new Map();
 codexDelegateExtension({ on() {}, registerCommand() {}, registerTool(tool) { tools.set(tool.name, tool); } });
 const parameters = tools.get('subagent').parameters;
 // Test the serialized declaration sent to providers, including the whole tool.
 const declaration = JSON.parse(JSON.stringify(parameters));
 assert.doesNotMatch(JSON.stringify(declaration), /"patternProperties"/);
 assert.equal(declaration.properties.answers.additionalProperties.type, 'array');
 const check = answers => Value.Check(parameters, { action: 'respond', answers });
 assert.equal(Value.Check(parameters, { action: 'start', role: 'advisor', task: 'Compare the evidence.' }), true);
 assert.equal(check({}), true);
 assert.equal(check({ question: ['Proceed'], another_question: [] }), true);
 assert.equal(check({ question: Array(8).fill('x'.repeat(1000)) }), true);
 for (const answers of [null, [], 'Proceed', { question: 'Proceed' }, { question: [1] },
  { question: ['x'.repeat(1001)] }, { question: Array(9).fill('Proceed') }]) {
  assert.equal(check(answers), false, 'reject invalid answers: ' + JSON.stringify(answers));
 }
});

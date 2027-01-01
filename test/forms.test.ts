import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answersIn, questionAnswers, questionForm, questionText } from '../src/forms.ts';

const COLOR = { index: 1, topic: 'Color', question: 'Red or blue?', options: ['Red', 'Blue'], optionDescriptions: ['Warm', ''], context: 'For the button.', detailedContext: '| A | B |\n|---|---|\n| 1 | 2 |\n' };

test('a question shows who asks, why, and the details as Markdown', () => {
  const { properties } = questionForm([COLOR], 'Writer') as any;
  assert.deepEqual(properties.q1, {
    type: 'string',
    title: 'Writer · Color',
    description: 'Red or blue?\n\nFor the button.\n\n| A | B |\n|---|---|\n| 1 | 2 |',
    oneOf: [{ const: 'Red', title: 'Red', description: 'Warm' }, { const: 'Blue', title: 'Blue' }],
  });
  assert.equal(properties.q1.description, questionText(COLOR), 'the status file names the question as T3 has it');
  assert.equal((questionForm([COLOR]) as any).properties.q1.title, 'Color');
});

test('a question with several choices asks for anything to add as part of the same question', () => {
  const form = questionForm([{ ...COLOR, multiSelect: true }], 'Writer') as any;
  assert.deepEqual(Object.keys(form.properties), ['q1', 'q1_other']);
  assert.equal(form.properties.q1_other.title, 'Writer · Color');
  assert.match(form.properties.q1_other.description, /add to your answer.*\n\n> Red or blue\?/);
  assert.equal(form.required, undefined, 'each can be skipped');
  const answer = questionAnswers([COLOR], { action: 'accept', content: { q1: ['Red', 'Blue'], q1_other: 'and green' } } as any, false);
  assert.equal(answer.answers[0]!.answer, 'Red, Blue, and green');
});

test("answers are read from T3's message only when it is that and nothing else", () => {
  const lead = questionText(COLOR);
  const size = { index: 2, topic: 'Size', question: 'Big or small?', options: ['Big', 'Small'] };
  const read = (text: string, questions = [COLOR, size] as any[]) => answersIn(questions, text)?.answers.map((a) => a.answer);
  assert.deepEqual(read(`${lead}\nRed\n\nBig or small?\nBig,\n\nor so`), ['Red', 'Big,\n\nor so']);
  assert.deepEqual(read('Big or small?\nBig'), ['No answer given', 'Big']);
  assert.equal(read('Red or blue?\nRed'), undefined, 'without what the card said below the question');
  assert.equal(read(`${lead}\n `), undefined, 'no answer');
  assert.equal(read(`Big or small?\nBig\n\n${lead}\nRed`), undefined, 'another order');
  assert.equal(read('Big or small?\nBig\n\nBig or small?\nSmall'), undefined, 'twice');
  assert.equal(read(`So: ${lead}\nRed`), undefined, 'something above it');
  const several = [{ ...COLOR, multiSelect: true }];
  const other = (questionForm(several) as any).properties.q1_other.description;
  assert.deepEqual(read(`${lead}\nRed, Blue\n\n${other}\nand green`, several), ['Red, Blue, and green']);
});

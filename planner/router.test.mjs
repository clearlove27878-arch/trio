import test from 'node:test';
import assert from 'node:assert/strict';
import { route } from './router.mjs';

const ZERO = { inputMin: 0, inputMax: 0, outputMin: 0, outputMax: 0 };
const ids = ({ tasks }) => tasks.map((task) => task.id);
test('识别策略不触发停用，另行明确说别用 DS 时仍遵守', () => {
  const owner = prompt => route({prompt,files:['结果.docx']}).tasks.find(t => t.id === 'build').owner;
  assert.equal(owner('撰写报告，复核识别策略，使用 DS 生成 Word 文档'), 'deepseek');
  assert.equal(owner('撰写报告，复核识别策略，别用 DS 生成 Word 文档'), 'codex');
});
const positive = (e) =>
  Object.values(e).every((n) => Number.isInteger(n) && n >= 0) &&
  e.inputMin <= e.inputMax &&
  e.outputMin <= e.outputMax &&
  e.inputMax > 0 &&
  e.outputMax > 0;

test('1 默认简单答疑仅 accept', () => {
  const r = route({ prompt: '什么是闭包？' });
  assert.deepEqual(ids(r), ['accept']);
  assert.deepEqual(r.tasks[0], { id: 'accept', title: '验收与交付', owner: 'codex', needs: [] });
  assert.deepEqual(r.estimate, ZERO);
});

test('2 antigravity 英文简单答疑', () => {
  const r = route({ prompt: 'Explain event loops briefly.', host: 'antigravity' });
  assert.deepEqual(ids(r), ['accept']);
  assert.equal(r.tasks[0].owner, 'antigravity');
  assert.deepEqual(r.estimate, ZERO);
});

test('3 明确中文审阅无文件', () => {
  const r = route({ prompt: '请审阅这个方案' });
  assert.deepEqual(ids(r), ['review', 'accept']);
  assert.deepEqual(r.tasks[0], { id: 'review', title: '对端只读评审', owner: 'antigravity', needs: [] });
  assert.deepEqual(r.tasks[1].needs, ['review']);
  assert.deepEqual(r.estimate, ZERO);
});

test('4 hard 困难问答无文件不生成 build', () => {
  const r = route({ prompt: '解释事件循环', difficulty: 'hard' });
  assert.deepEqual(ids(r), ['review', 'accept']);
  assert.deepEqual(r.estimate, ZERO);
});

test('5 小改且有文件由 host 接手', () => {
  const r = route({ prompt: '修复 README 中的拼写错误（小改）', files: ['README.md'] });
  assert.deepEqual(ids(r), ['build', 'accept']);
  assert.equal(r.tasks[0].owner, 'codex');
  assert.deepEqual(r.tasks[0].needs, []);
  assert.deepEqual(r.estimate, ZERO);
});

test('6 中文批量复杂编码使用 DS 并先审阅', () => {
  const r = route({
    prompt: '请批量重构这些文件，实现新的架构',
    files: ['a.mjs', 'b.mjs', 'c.mjs'],
  });
  assert.deepEqual(ids(r), ['review', 'build', 'accept']);
  assert.equal(r.tasks[0].owner, 'antigravity');
  assert.equal(r.tasks[1].owner, 'deepseek');
  assert.deepEqual(r.tasks[1].needs, ['review']);
  assert.deepEqual(r.tasks[2].needs, ['review', 'build']);
  assert.ok(positive(r.estimate));
});

test('7 英文点名且 ds 允许时推荐 DS', () => {
  const r = route({ prompt: 'Use DeepSeek to implement the login handler', files: ['auth.mjs'] });
  assert.deepEqual(ids(r), ['build', 'accept']);
  assert.equal(r.tasks[0].owner, 'deepseek');
  assert.ok(positive(r.estimate));
});

test('8 仅提及 DS 不选 DS', () => {
  const r = route({ prompt: 'DeepSeek 和 Codex 有什么区别？' });
  assert.deepEqual(ids(r), ['accept']);
  assert.deepEqual(r.estimate, ZERO);
});

test('9 明确禁用 DS 优先于点名和复杂度', () => {
  const r = route({
    prompt: '不要用 DeepSeek；用 DeepSeek 重构这些模块',
    files: ['a.mjs', 'b.mjs'],
  });
  assert.deepEqual(ids(r), ['review', 'build', 'accept']);
  assert.equal(r.tasks[1].owner, 'codex');
  assert.deepEqual(r.estimate, ZERO);
});

test('10 ds=false 点名不产生授权', () => {
  const r = route({ prompt: 'Use DeepSeek to implement this', files: ['a.mjs'], ds: false });
  assert.deepEqual(ids(r), ['build', 'accept']);
  assert.equal(r.tasks[0].owner, 'codex');
  assert.deepEqual(r.estimate, ZERO);
});

test('11 无文件不生成写任务', () => {
  const r = route({ prompt: '修复登录 bug' });
  assert.deepEqual(ids(r), ['accept']);
  assert.deepEqual(r.estimate, ZERO);
});

test('12 easy 下保留明确审阅且 build 由 host 负责', () => {
  const r = route({
    prompt: '请审阅并修复 README 拼写',
    files: ['README.md'],
    difficulty: 'easy',
  });
  assert.deepEqual(ids(r), ['review', 'build', 'accept']);
  assert.equal(r.tasks[1].owner, 'codex');
  assert.deepEqual(r.tasks[1].needs, ['review']);
  assert.deepEqual(r.tasks[2].needs, ['review', 'build']);
  assert.deepEqual(r.estimate, ZERO);
});

test('13 antigravity 主机复杂编码', () => {
  const r = route({
    host: 'antigravity',
    prompt: 'Implement a complex multi-file architecture refactor',
    files: ['a.mjs', 'b.mjs'],
  });
  assert.deepEqual(ids(r), ['review', 'build', 'accept']);
  assert.equal(r.tasks[0].owner, 'codex');
  assert.equal(r.tasks[1].owner, 'deepseek');
  assert.equal(r.tasks[2].owner, 'antigravity');
  assert.ok(positive(r.estimate));
});

test('14 DS 估算随文本、文件数和难度增加', () => {
  const less = route({ prompt: 'Use DeepSeek to implement a fix', files: ['a.mjs'] });
  const more = route({
    prompt: 'Use DeepSeek to implement a complex multi-file architecture refactor for the service layer',
    files: ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs'],
    difficulty: 'hard',
  });
  assert.ok(positive(less.estimate) && positive(more.estimate));
  assert.ok(more.estimate.inputMax > less.estimate.inputMax);
  assert.ok(more.estimate.outputMax > less.estimate.outputMax);
});

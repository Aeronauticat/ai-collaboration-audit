'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createHistory, materialize } = require('../scripts/prompt-history');
const { buildCandidates } = require('../scripts/improvement-candidates');

const hash = x => crypto.createHash('sha256').update(x).digest('hex');
function item(id, text, extra = {}) {
  return { id, category: 'countable', title: '测试止损方案', evidence: ['测试会话，已人工复核的失败序列'],
    reason: '测试明确动作', expected_effect: '测试减少重复重试', reference_effect: '测试外部观察，不作效果承诺',
    existing_rule_review: '测试规则中缺少此条', review_status: 'clear', steps: ['核对根因再恢复'], validation: ['检查重复重试'],
    change: { op: 'append', after: text }, ...extra };
}
function fixture(t, client = 'codex') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-2.1-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const folder of ['.codex', '.claude']) fs.mkdirSync(path.join(home, folder));
  const codex = path.join(home, '.codex', 'AGENTS.md'), claude = path.join(home, '.claude', 'CLAUDE.md');
  fs.writeFileSync(codex, '# Codex已有规则\n保留用户手改内容。\n', { mode: 0o640 });
  fs.writeFileSync(claude, '# Claude已有规则\n保留用户手改内容。\n');
  const reportFile = path.join(home, 'report.json');
  fs.writeFileSync(reportFile, JSON.stringify({ sources: { clients: ['claude', 'codex'] }, generated_at: new Date().toISOString() }));
  const proposalFile = path.join(home, 'proposal.json');
  const proposal = { version: '2.1', client, items: [item('P01', '规则一'), item('P02', '规则二')] };
  fs.writeFileSync(proposalFile, JSON.stringify(proposal));
  const service = createHistory({ home });
  const prepare = () => service.prepare({ client, reportFile, proposalFile });
  const accept = (directory, ids = 'P01') => service.approve({ client, directory, accept: ids, confirmation: `测试人类明确接受${ids}` });
  return { home, client, target: client === 'codex' ? codex : claude, other: client === 'codex' ? claude : codex,
    reportFile, proposalFile, proposal, service, prepare, accept };
}

test('prepare不修改全局规则；未审批无法执行', t => {
  const f = fixture(t), original = fs.readFileSync(f.target);
  const plan = f.prepare();
  assert.deepEqual(fs.readFileSync(f.target), original);
  assert.throws(() => f.service.apply({ client: f.client, directory: plan.directory }), /未获审批/);
  assert.deepEqual(fs.readFileSync(f.target), original);
  assert.ok(fs.readFileSync(plan.review, 'utf8').includes('预期效果'));
});

for (const client of ['claude', 'codex']) test(`${client}部分接受仅修改当前客户端并生成前后备份`, t => {
  const f = fixture(t, client), original = fs.readFileSync(f.target), other = fs.readFileSync(f.other);
  const mode = fs.statSync(f.target).mode & 0o777;
  const plan = f.prepare(); f.accept(plan.directory);
  const applied = f.service.apply({ client, directory: plan.directory });
  const content = fs.readFileSync(f.target, 'utf8');
  assert.ok(content.includes('规则一')); assert.ok(!content.includes('规则二')); assert.ok(content.includes('用户手改'));
  assert.deepEqual(fs.readFileSync(f.other), other);
  assert.deepEqual(fs.readFileSync(path.join(plan.directory, applied.before_file)), original);
  assert.equal(hash(fs.readFileSync(path.join(plan.directory, applied.after_file))), applied.after_sha256);
  assert.equal(hash(fs.readFileSync(f.target)), applied.after_sha256);
  assert.equal(fs.statSync(f.target).mode & 0o777, mode);
  assert.equal(fs.statSync(path.join(plan.directory, applied.before_file)).mode & 0o777, 0o600);
  assert.ok(applied.started_at.local.endsWith('+08:00')); assert.ok(applied.finished_at.utc.endsWith('Z'));
  assert.throws(() => f.service.apply({ client, directory: plan.directory }), /已经执行/);
  assert.equal(f.service.list(client)[0].state, 'applied');
  assert.ok(f.service.diff({ client, directory: plan.directory }).includes('+规则一'));
});

test('全部接受跳过已覆盖条目', t => {
  const f = fixture(t);
  f.proposal.items.push(item('P03', '', { review_status: 'already_covered', change: { op: 'no_change' } }));
  fs.writeFileSync(f.proposalFile, JSON.stringify(f.proposal));
  const plan = f.prepare(); f.accept(plan.directory, 'all');
  const result = f.service.apply({ client: 'codex', directory: plan.directory });
  assert.deepEqual(result.selected, ['P01', 'P02']);
  assert.ok(fs.readFileSync(f.target, 'utf8').includes('规则二'));
});

test('未明确选择、虚构编号或缺少授权记录均拒绝', t => {
  const f = fixture(t), plan = f.prepare();
  for (const accept of ['', 'P99', 'P01,P01']) assert.throws(() => f.accept(plan.directory, accept));
  assert.throws(() => f.service.approve({ client: 'codex', directory: plan.directory, accept: 'all' }), /授权记录/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(plan.directory, 'status.json'))).state, 'prepared');
});

test('审批前或审批后的其他修改不会被覆盖', t => {
  const f = fixture(t), plan = f.prepare();
  fs.appendFileSync(f.target, '新修改\n');
  assert.throws(() => f.accept(plan.directory), /全局规则已变化/);
  const newer = f.prepare(); f.accept(newer.directory);
  fs.appendFileSync(f.target, '审批后修改\n');
  const current = fs.readFileSync(f.target);
  assert.throws(() => f.service.apply({ client: 'codex', directory: newer.directory }), /审批后/);
  assert.deepEqual(fs.readFileSync(f.target), current);
});

test('方案变更和跨客户端执行拒绝', t => {
  const f = fixture(t), plan = f.prepare(); f.accept(plan.directory);
  assert.throws(() => f.service.apply({ client: 'claude', directory: plan.directory }), /绑定当前客户端/);
  fs.appendFileSync(path.join(plan.directory, 'plan.json'), '\n');
  assert.throws(() => f.service.apply({ client: 'codex', directory: plan.directory }), /方案已变化/);
});

test('局部替换保留其余文本，缺失/重复/重叠锚点和重复追加拒绝', () => {
  const original = '首段\n旧规则\n尾段\n';
  assert.equal(materialize(original, [item('P01', '', { change: { op: 'replace', before: '旧规则', after: '新规则' } })]), '首段\n新规则\n尾段\n');
  assert.throws(() => materialize(original, [item('P01', '', { change: { op: 'replace', before: '不存在', after: '新规则' } })]), /锚点/);
  assert.throws(() => materialize('重复重复', [item('P01', '', { change: { op: 'replace', before: '重复', after: '新' } })]), /锚点/);
  assert.throws(() => materialize('abcdef', [item('P01', '', { change: { op: 'replace', before: 'abc', after: 'x' } }),
    item('P02', '', { change: { op: 'replace', before: 'bcd', after: 'y' } })]), /重叠/);
  assert.throws(() => materialize(original, [item('P01', '旧规则')]), /已存在/);
});

test('缺失目标和冲突方案不写全局文件', t => {
  const f = fixture(t); fs.unlinkSync(f.target);
  assert.throws(() => f.prepare(), /ENOENT/); assert.ok(!fs.existsSync(f.target));
  fs.writeFileSync(f.target, '恢复测试文件');
  f.proposal.items[0].review_status = 'conflict'; fs.writeFileSync(f.proposalFile, JSON.stringify(f.proposal));
  assert.throws(() => f.prepare(), /存在冲突/);
});

test('恢复需要授权并备份恢复前后；有后续修改则停止', t => {
  const f = fixture(t), original = fs.readFileSync(f.target), plan = f.prepare();
  f.accept(plan.directory); f.service.apply({ client: 'codex', directory: plan.directory });
  assert.throws(() => f.service.restore({ client: 'codex', directory: plan.directory }), /授权记录/);
  const improved = fs.readFileSync(f.target); fs.appendFileSync(f.target, '后来修改');
  assert.throws(() => f.service.restore({ client: 'codex', directory: plan.directory, confirmation: '测试用户明确恢复' }), /其他修改/);
  fs.writeFileSync(f.target, improved);
  const restored = f.service.restore({ client: 'codex', directory: plan.directory, confirmation: '测试用户明确恢复' });
  assert.deepEqual(fs.readFileSync(f.target), original);
  assert.deepEqual(fs.readFileSync(path.join(plan.directory, restored.restore_before_file)), improved);
  assert.deepEqual(fs.readFileSync(path.join(plan.directory, restored.restore_after_file)), original);
  assert.equal(f.service.list('codex')[0].state, 'restored');
});

test('修改后备份失败不冒充成功，保留前备份并阻止重复apply', t => {
  const f = fixture(t), plan = f.prepare(); f.accept(plan.directory);
  const write = fs.writeFileSync;
  fs.writeFileSync = function (file, ...args) {
    if (typeof file === 'string' && /\/after-.*\.md$/.test(file)) throw new Error('测试磁盘失败');
    return write.call(fs, file, ...args);
  };
  try { assert.throws(() => f.service.apply({ client: 'codex', directory: plan.directory }), /执行未完成/); }
  finally { fs.writeFileSync = write; }
  const state = JSON.parse(fs.readFileSync(path.join(plan.directory, 'status.json')));
  assert.equal(state.state, 'failed'); assert.ok(fs.existsSync(path.join(plan.directory, state.before_file)));
  assert.ok(fs.readFileSync(f.target, 'utf8').includes('规则一'));
  assert.throws(() => f.service.apply({ client: 'codex', directory: plan.directory }), /未获审批/);
});

test('候选按当前客户端隔离，优先有效项且不凭空生成其他类型', () => {
  const report = { sources: { clients: ['codex', 'claude'] }, sessions_list: [
    { client: 'codex', session: 'a', consecutive_fails: 2, tool_failures: [] },
    { client: 'claude', session: 'b', consecutive_fails: 0, tool_failures: [] }],
    correction_analysis: { events: [{ client: 'codex', session: 'a', timestamp: '2026-12-01', types: ['incomplete_delivery'], followup_execution: 'a:1' },
      { client: 'claude', session: 'b', timestamp: '2026-12-01', types: ['communication_style'] }] } };
  const groups = buildCandidates(report).by_client;
  assert.deepEqual(groups[0].recommendations.map(x => x.id), ['retry-stop', 'delivery']);
  assert.deepEqual(groups[1].recommendations.map(x => x.id), ['answer-style']);
  assert.ok(groups[0].recommendations.every(x => x.evidence.review_required));
  assert.equal(buildCandidates({ sources: { clients: ['codex'] } }).by_client[0].recommendations.length, 0);
});

test('分析入口使用合成会话产出2.1候选，原统计仍保留且不写全局规则', t => {
  const f = fixture(t), source = path.join(f.home, 'synthetic-projects'), project = path.join(source, 'fixture');
  fs.mkdirSync(project, { recursive: true });
  const records = [
    { type: 'assistant', message: { model: 'test-model', content: [{ type: 'text', text: '测试答案' }] } },
    { type: 'user', userType: 'external', message: { content: '直接给答案，别绕弯子' } },
    { type: 'assistant', message: { model: 'test-model', content: [{ type: 'text', text: '测试修正' }] } },
    { type: 'system', subtype: 'turn_duration', durationMs: 100 }
  ].map((record, i) => ({ ...record, timestamp: new Date(Date.now() - 10000 + i * 1000).toISOString(), sessionId: 'synthetic-test' }));
  fs.writeFileSync(path.join(project, 'session.jsonl'), records.map(x => JSON.stringify(x)).join('\n'));
  const out = path.join(f.home, 'output'), before = fs.readFileSync(f.target);
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'analyze.js'), '--clients', 'claude', '--claude-projects', source, '--out', out], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(fs.readFileSync(out + '.json'));
  assert.equal(report.skill_version, '2.1'); assert.equal(report.sessions.count, 1); assert.ok(report.model_efficiency);
  assert.equal(report.prompt_improvement.by_client[0].recommendations[0].id, 'answer-style');
  assert.ok(fs.readFileSync(out + '.md', 'utf8').includes('第十八节') || fs.readFileSync(out + '.md', 'utf8').includes('十八、2.1版'));
  assert.deepEqual(fs.readFileSync(f.target), before);
});

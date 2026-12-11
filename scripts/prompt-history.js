#!/usr/bin/env node
'use strict';

// 仅本地文件操作。审批记录用于保存人类授权证据，不替代人类授权。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { CATEGORIES } = require('./improvement-candidates');

const VERSION = '2.1';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function time() {
  const now = new Date();
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(now);
  return { utc: now.toISOString(), local: local.replace(' ', 'T') + '+08:00',
    stamp: local.replace(/[- :]/g, '').replace('T', '-') + '-' + String(now.getMilliseconds()).padStart(3, '0') };
}
function save(file, value, exclusive = false) {
  fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2) + '\n',
    { mode: 0o600, flag: exclusive ? 'wx' : 'w' });
}
function string(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}必须是非空字符串`);
}
function plainFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`只支持普通文件，不自动修改链接：${file}`);
  return stat;
}
function atomicWrite(file, content, mode) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.audit-${crypto.randomUUID()}.tmp`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', mode & 0o777);
    fs.writeFileSync(descriptor, content); fs.fsyncSync(descriptor); fs.closeSync(descriptor); descriptor = null;
    fs.renameSync(temporary, file);
  } finally {
    if (descriptor != null) fs.closeSync(descriptor);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
function validateProposal(proposal, client) {
  if (!['claude', 'codex'].includes(client) || proposal.client !== client) throw new Error('方案必须绑定当前客户端claude或codex');
  if (proposal.version !== VERSION) throw new Error('方案version必须为2.1');
  if (!Array.isArray(proposal.items) || !proposal.items.length) throw new Error('方案items不能为空');
  const ids = new Set();
  for (const item of proposal.items) {
    if (!/^P\d{2,}$/.test(item.id) || ids.has(item.id)) throw new Error('方案编号须为不重复的P01、P02等');
    ids.add(item.id);
    if (!CATEGORIES[item.category]) throw new Error(`未知分类：${item.category}`);
    for (const field of ['title', 'reason', 'expected_effect', 'reference_effect', 'existing_rule_review']) string(item[field], `${item.id}.${field}`);
    for (const field of ['evidence', 'steps', 'validation']) {
      if (!Array.isArray(item[field]) || !item[field].length || item[field].some(x => typeof x !== 'string' || !x.trim())) throw new Error(`${item.id}.${field}须为非空字符串数组`);
    }
    if (!['clear', 'already_covered', 'conflict'].includes(item.review_status)) throw new Error(`${item.id}缺少规则冲突检查状态`);
    const change = item.change || {};
    if (!['append', 'replace', 'no_change'].includes(change.op)) throw new Error(`${item.id}未知修改操作`);
    if (change.op === 'no_change') continue;
    if (item.review_status !== 'clear') throw new Error(`${item.id}已覆盖或存在冲突，必须设为no_change并交用户处理`);
    string(change.after, `${item.id}.change.after`);
    if (change.op === 'replace') string(change.before, `${item.id}.change.before`);
  }
}
function materialize(original, items) {
  // 所有锚点相对于原始文件定位，防止一项修改意外改变另一项锚点。
  const replacements = [], additions = [];
  for (const item of items) {
    const c = item.change;
    if (c.op === 'no_change') continue;
    if (c.op === 'append') {
      if (original.includes(c.after.trim()) || additions.some(x => x.text.trim() === c.after.trim())) throw new Error(`${item.id}拟追加内容已存在或重复`);
      additions.push({ id: item.id, text: c.after }); continue;
    }
    const start = original.indexOf(c.before);
    if (start < 0 || original.indexOf(c.before, start + 1) >= 0) throw new Error(`${item.id}替换锚点缺失或不唯一`);
    const end = start + c.before.length;
    if (replacements.some(r => start < r.end && end > r.start)) throw new Error(`${item.id}与另一方案修改范围重叠，先合并方案再审批`);
    replacements.push({ start, end, text: c.after });
  }
  let output = original;
  for (const r of replacements.sort((a, b) => b.start - a.start)) output = output.slice(0, r.start) + r.text + output.slice(r.end);
  for (const a of additions) output += (output.endsWith('\n') ? '\n' : '\n\n') + a.text + (a.text.endsWith('\n') ? '' : '\n');
  return output;
}

function createHistory(options = {}) {
  const home = options.home || os.homedir();
  const root = options.root || path.join(home, '.ai-collaboration-audit', 'prompt-history');
  function target(client) {
    if (!['claude', 'codex'].includes(client)) throw new Error('必须明确当前客户端claude或codex，不能按报告占比推断');
    return path.join(home, client === 'claude' ? '.claude/CLAUDE.md' : '.codex/AGENTS.md');
  }
  function initialize() {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(root).isSymbolicLink()) throw new Error('备份目录不能是符号链接');
    fs.chmodSync(root, 0o700);
  }
  function locked(action) {
    initialize();
    const lock = path.join(root, '.lock');
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); }
    catch (e) { if (e.code === 'EEXIST') throw new Error('存在未结束操作锁；核对状态后人工处理，不自动重试'); throw e; }
    try { return action(); }
    finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  }
  function load(directory, client) {
    if (!client) throw new Error('每次操作必须明确--client');
    const dir = path.resolve(directory);
    if (path.dirname(dir) !== path.resolve(root) || fs.lstatSync(dir).isSymbolicLink()) throw new Error('只能读取本地历史目录的直接子目录');
    const proposal = json(path.join(dir, 'plan.json'));
    validateProposal(proposal, client);
    const manifest = json(path.join(dir, 'manifest.json'));
    if (manifest.client !== client || manifest.target !== target(client)) throw new Error('历史记录客户端或目标文件不匹配');
    if (manifest.plan_sha256 !== sha(fs.readFileSync(path.join(dir, 'plan.json')))) throw new Error('方案已变化，需重新prepare并审批');
    const baseline = fs.readFileSync(path.join(dir, 'baseline.md'));
    if (sha(baseline) !== manifest.before_sha256) throw new Error('基线备份校验失败');
    plainFile(manifest.target);
    return { dir, proposal, manifest, baseline };
  }
  function selection(proposal, accept) {
    if (typeof accept !== 'string' || !accept.trim()) throw new Error('必须明确选择all或方案编号');
    const available = proposal.items.filter(x => x.change.op !== 'no_change');
    const ids = accept === 'all' ? available.map(x => x.id) : accept.split(',').map(x => x.trim());
    if (!ids.length || ids.some(x => !available.some(p => p.id === x)) || new Set(ids).size !== ids.length) throw new Error('选择包含未知、重复或不可执行方案');
    return ids;
  }
  function prepare({ client, reportFile, proposalFile }) {
    return locked(() => {
      const file = target(client); const stat = plainFile(file);
      const original = fs.readFileSync(file);
      const report = json(reportFile), proposal = json(proposalFile);
      validateProposal(proposal, client);
      if (!(report.sources?.clients || []).includes(client)) throw new Error('报告未包含当前客户端，不能用另一客户端的数据制定修改');
      const writable = proposal.items.filter(x => x.change.op !== 'no_change');
      const candidate = materialize(original.toString('utf8'), writable);
      const timestamp = time(); const id = `${timestamp.stamp}-${client}-${crypto.randomBytes(3).toString('hex')}`;
      const dir = path.join(root, id); fs.mkdirSync(dir, { mode: 0o700 });
      save(path.join(dir, 'plan.json'), proposal, true);
      save(path.join(dir, 'baseline.md'), original, true);
      save(path.join(dir, 'candidate-all.md'), candidate, true);
      const manifest = { version: VERSION, id, client, target: file, created_at: timestamp,
        report_sha256: sha(fs.readFileSync(reportFile)), report_generated_at: report.generated_at || null,
        report_window: { since: report.window_since || report.sessions?.span_start || null, until: report.window_until || report.sessions?.span_end || null },
        plan_sha256: sha(fs.readFileSync(path.join(dir, 'plan.json'))), before_sha256: sha(original), file_mode: stat.mode & 0o777 };
      save(path.join(dir, 'manifest.json'), manifest, true);
      save(path.join(dir, 'status.json'), { state: 'prepared', at: timestamp }, true);
      const lines = [`# 2.1版全局规则改进方案`, '', `当前客户端：${client}`, `目标：${file}`, `准备时间：${timestamp.local}`,
        `方案校验：${manifest.plan_sha256}`, '', '尚未获得授权，未修改全局规则。可接受全部、指定编号、拒绝，或要求调整方案。', ''];
      for (const item of proposal.items) {
        lines.push(`## ${item.id} ${item.title}`, '', `分类：${CATEGORIES[item.category]}`, `现有规则核对：${item.existing_rule_review}`,
          `检查状态：${item.review_status}`, '', '证据：', ...item.evidence.map(x => `- ${x}`), '', `原因：${item.reason}`,
          `预期效果：${item.expected_effect}`, `参考效果与限制：${item.reference_effect}`, '', '具体步骤：', ...item.steps.map(x => `- ${x}`),
          '', '验证：', ...item.validation.map(x => `- ${x}`), '', `操作：${item.change.op}`, '');
        if (item.change.op !== 'no_change') {
          lines.push('修改前：', '~~~~text', item.change.before || '（追加）', '~~~~', '', '修改后：', '~~~~text', item.change.after, '~~~~', '');
        }
      }
      save(path.join(dir, 'review.md'), lines.join('\n'), true);
      return { state: 'prepared', directory: dir, review: path.join(dir, 'review.md'), ...manifest };
    });
  }
  function approve({ client, directory, accept, confirmation }) {
    string(confirmation, '用户明确授权记录');
    return locked(() => {
      const { dir, proposal, manifest, baseline } = load(directory, client);
      if (json(path.join(dir, 'status.json')).state !== 'prepared') throw new Error('仅待审批方案可接受审批；调整选择需重新prepare');
      if (sha(fs.readFileSync(manifest.target)) !== manifest.before_sha256) throw new Error('全局规则已变化，重新读取并prepare后再审批');
      const selected = selection(proposal, accept);
      const content = materialize(baseline.toString('utf8'), proposal.items.filter(x => selected.includes(x.id)));
      if (sha(Buffer.from(content)) === manifest.before_sha256) throw new Error('所选方案未产生修改');
      const approval = { at: time(), client, plan_sha256: manifest.plan_sha256, selected,
        user_confirmation: confirmation, approved_after_sha256: sha(Buffer.from(content)) };
      save(path.join(dir, 'approval.json'), approval, true);
      save(path.join(dir, 'status.json'), { state: 'approved', at: approval.at });
      return { state: 'approved', selected, directory: dir, target: manifest.target };
    });
  }
  function apply({ client, directory }) {
    return locked(() => {
      const { dir, proposal, manifest, baseline } = load(directory, client);
      if (json(path.join(dir, 'status.json')).state !== 'approved') throw new Error('未获审批或已经执行，不能修改全局规则');
      const approval = json(path.join(dir, 'approval.json'));
      if (approval.client !== client || approval.plan_sha256 !== manifest.plan_sha256) throw new Error('审批与方案不匹配');
      string(approval.user_confirmation, '用户授权记录');
      const ids = selection(proposal, approval.selected.join(','));
      const content = Buffer.from(materialize(baseline.toString('utf8'), proposal.items.filter(x => ids.includes(x.id))));
      if (sha(content) !== approval.approved_after_sha256) throw new Error('审批内容校验失败');
      const before = fs.readFileSync(manifest.target);
      if (sha(before) !== manifest.before_sha256) throw new Error('审批后全局规则发生变化；停止执行，重新prepare及审批');
      const start = time(); const beforeName = `before-${start.stamp}.md`;
      save(path.join(dir, beforeName), before, true);
      const transaction = { state: 'applying', started_at: start, selected: ids, before_file: beforeName,
        before_sha256: sha(before), planned_after_sha256: sha(content), plan_sha256: manifest.plan_sha256 };
      save(path.join(dir, 'status.json'), transaction);
      try {
        if (sha(fs.readFileSync(manifest.target)) !== sha(before)) throw new Error('备份后目标变化，停止修改');
        atomicWrite(manifest.target, content, manifest.file_mode);
        const after = fs.readFileSync(manifest.target);
        if (sha(after) !== sha(content)) throw new Error('写入后回读校验失败');
        const finish = time(); const afterName = `after-${finish.stamp}.md`;
        save(path.join(dir, afterName), after, true);
        const record = { ...transaction, state: 'applied', finished_at: finish, after_file: afterName, after_sha256: sha(after) };
        save(path.join(dir, 'status.json'), record);
        return { ...record, directory: dir, target: manifest.target };
      } catch (error) {
        save(path.join(dir, 'status.json'), { ...transaction, state: 'failed', failed_at: time(), error: error.message });
        throw new Error(`执行未完成；前备份保留在${dir}。${error.message}`);
      }
    });
  }
  function restore({ client, directory, confirmation }) {
    string(confirmation, '用户明确恢复授权记录');
    return locked(() => {
      const { dir, manifest } = load(directory, client);
      const record = json(path.join(dir, 'status.json'));
      if (record.state !== 'applied') throw new Error('只支持恢复已完成的改进；失败事务需要人工核对');
      const current = fs.readFileSync(manifest.target);
      if (sha(current) !== record.after_sha256) throw new Error('改进后已有其他修改，禁止整体恢复覆盖；需另制局部恢复方案');
      const old = fs.readFileSync(path.join(dir, record.before_file));
      if (sha(old) !== record.before_sha256) throw new Error('改进前备份校验失败');
      const start = time(), beforeName = `restore-before-${start.stamp}.md`;
      save(path.join(dir, beforeName), current, true);
      const state = { ...record, state: 'restoring', restore_started_at: start,
        restore_before_file: beforeName, restore_user_confirmation: confirmation };
      save(path.join(dir, 'status.json'), state);
      try {
        if (sha(fs.readFileSync(manifest.target)) !== sha(current)) throw new Error('备份后目标变化，停止恢复');
        atomicWrite(manifest.target, old, manifest.file_mode);
        const restored = fs.readFileSync(manifest.target);
        if (sha(restored) !== sha(old)) throw new Error('恢复回读校验失败');
        const finish = time(), afterName = `restore-after-${finish.stamp}.md`;
        save(path.join(dir, afterName), restored, true);
        const done = { ...state, state: 'restored', restore_finished_at: finish, restore_after_file: afterName, restore_after_sha256: sha(restored) };
        save(path.join(dir, 'status.json'), done);
        return { ...done, directory: dir, target: manifest.target };
      } catch (error) {
        save(path.join(dir, 'status.json'), { ...state, state: 'restore_failed', failed_at: time(), error: error.message }); throw error;
      }
    });
  }
  function list(client) {
    target(client);
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root).filter(x => fs.existsSync(path.join(root, x, 'manifest.json'))).map(id => {
      const dir = path.join(root, id), manifest = json(path.join(dir, 'manifest.json')), status = json(path.join(dir, 'status.json'));
      return { id, client: manifest.client, created_at: manifest.created_at, state: status.state,
        selected: status.selected || [], before_sha256: manifest.before_sha256, after_sha256: status.after_sha256 || null,
        started_at: status.started_at || null, finished_at: status.finished_at || null, directory: dir };
    }).filter(x => x.client === client).sort((a, b) => b.id.localeCompare(a.id));
  }
  function diff({ client, directory }) {
    const { dir } = load(directory, client);
    const record = json(path.join(dir, 'status.json'));
    const before = record.before_file || 'baseline.md', after = record.after_file || 'candidate-all.md';
    const result = spawnSync('diff', ['-u', path.join(dir, before), path.join(dir, after)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (![0, 1].includes(result.status)) throw new Error(result.error?.message || result.stderr || 'diff不可用');
    return result.stdout;
  }
  return { prepare, approve, apply, restore, list, diff };
}

function cli(argv) {
  const command = argv[0]; const values = {};
  for (let i = 1; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith('--') || argv[i + 1] == null || argv[i + 1].startsWith('--')) throw new Error('参数须为--name value');
    const key = argv[i].slice(2);
    if (!['client', 'report', 'proposal', 'plan', 'accept', 'user-confirmation'].includes(key) || key in values) throw new Error(`未知或重复参数：${key}`);
    values[key] = argv[i + 1];
  }
  const service = createHistory();
  const args = { client: values.client, directory: values.plan, reportFile: values.report, proposalFile: values.proposal,
    accept: values.accept, confirmation: values['user-confirmation'] };
  if (command === 'list') return service.list(args.client);
  if (!['prepare', 'approve', 'apply', 'restore', 'diff'].includes(command)) throw new Error('命令：prepare / approve / apply / list / diff / restore；每次必须--client claude或codex');
  if (command !== 'prepare' && !args.directory) throw new Error('缺少--plan目录');
  return service[command](args);
}
if (require.main === module) {
  try { const result = cli(process.argv.slice(2)); process.stdout.write(typeof result === 'string' ? result : JSON.stringify(result, null, 2) + '\n'); }
  catch (error) { process.stderr.write(`[err] ${error.message}\n`); process.exitCode = 1; }
}
module.exports = { createHistory, validateProposal, materialize };

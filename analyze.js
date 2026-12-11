#!/usr/bin/env node
/*
 * ai-collaboration-audit（node 版，零第三方依赖）
 *
 * 扫描 Claude Code 与 Codex 的本机会话 JSONL，输出隐私安全的摘要报告到文件 + stdout。
 *
 * 隐私原则：不输出用户原话 prompt、工具错误原文、完整文件路径、完整会话标题、密钥。
 * 只输出聚合计数、命令首词、文件 basename、行为关键词和会话级摘要。
 *
 * 默认回溯 90 天，报告写入 ~/ai-collaboration-audit-report.md（覆盖），同时打印到 stdout。
 *
 * 用法：node analyze.js [--days 90] [--since ISO] [--until ISO]
 *   [--claude-projects <dir>] [--codex-sessions <dir>] [--clients claude,codex]
 *   [--include-subagents] [--user <name>] [--out <path>]
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildCandidates, renderCandidates } = require('./scripts/improvement-candidates');

// ---------- 参数 ----------
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  return def;
}
const DAYS = parseInt(arg('days', '90'), 10);
const LEGACY_PROJECTS_DIR = arg('projects', null);
const CLAUDE_PROJECTS_DIR = arg('claude-projects', LEGACY_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'));
const CODEX_SESSIONS_DIR = arg('codex-sessions', path.join(os.homedir(), '.codex', 'sessions'));
const CLIENTS = new Set(arg('clients', 'claude,codex').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
for (const client of CLIENTS) if (!['claude', 'codex'].includes(client)) throw new Error(`不支持的客户端：${client}`);
const INCLUDE_SUBAGENTS = argv.includes('--include-subagents');
const SINCE = arg('since', null);
const UNTIL = arg('until', null);
const USER = arg('user', os.userInfo().username || 'unknown');
const OUT_FILE = arg('out', path.join(os.homedir(), 'ai-collaboration-audit-report'));
// OUT_FILE 是不带扩展名的基名；脚本同时写 .json（主，无损，给汇总者）和 .md（概览，给人看）

// ---------- 行为信号词表 ----------
const BEHAVIOR_PATTERNS = {
  angry: ['怎么又', '又错了', '又犯', '说了多少', '不是说了', '又来', '别再', '给我停下',
    '停下来', '烦', '废话', '没用', '蠢', '垃圾', '不对吧', '又不行', '又失败', '怎么还在',
    '老是', '总是', '又卡', '白费', '烧token', '烧了多少', '别猜', '不要猜', '别瞎', '胡说'],
  corrective: ['不对', '错了', '不是这样', '不是这个', '理解错', '跑偏', '搞错', '会错',
    '理解偏', '不是我的意思', '不是让你', '不是要你', '重做', '重新', '别这样', '不用这样',
    '不需要', '没让你', '不是叫你', '会错意', '说错', '理解成', '误以为'],
  rule_making: ['不许', '禁止', '永远不要', '以后都', '以后别', '以后每次', '铁律', '记住',
    '每次都', '凡是', '一律', '不得', '不能直接', '必须先', '必须', '要先', '别忘了', '记好',
    '以后不能', '以后不要', '规则', '规范', '铁的规矩', '硬规则'],
};
function detectBehavior(text) {
  if (!text) return [];
  const hits = [];
  for (const [cat, words] of Object.entries(BEHAVIOR_PATTERNS)) {
    if (words.some(w => text.includes(w))) hits.push(cat);
  }
  return hits;
}

const CORRECTION_TYPES = {
  historical_context: ['上文', '之前', '上次', '以前', '回忆一下', '已经说过', '怎么又变', '口径'],
  wrong_target: ['不是这个', '不是让你', '不是要你', '没让你', '理解错', '跑偏', '搞错', '会错意', '理解偏', '不是我的意思'],
  scope_drift: ['别发散', '不要发散', '交付边界', '只看', '只需要', '没让你发散', '不需要这样'],
  incomplete_delivery: ['别只提问题', '不是让你看完', '继续定位', '全定位完', '再汇报', '别挤牙膏', '确保可用', '确保实验可用'],
  process_violation: ['分支', 'master', '提交并推送', '不需要创建分支', '发布顺序', '重启哪些', '规范', '规则'],
  factual_or_metric: ['口径', '秒/日', '秒/人', '计算', '数据', '数字', '不是个股', '说错了'],
  communication_style: ['说人话', '直接给答案', '别绕弯子', '先回答问题', '还没回答问题', '不要比喻', '别写小作文'],
};
function classifyCorrection(text) {
  const trimmed=String(text||'').trim();
  if (!trimmed || /^(哦不对[，, ]*)?(我)?说错了/.test(trimmed) || /^(我|抱歉我).{0,8}(搞错|理解错)/.test(trimmed) ||
      /^(我改主意了|我想调整|需求改一下|补充一个要求)/.test(trimmed) || /^Files mentioned by the user/i.test(trimmed)) return [];
  const direct = ['不对', '你算错了', '你说错了', '不是这样', '不是这个', '理解错', '跑偏', '搞错', '会错意', '理解偏',
    '不是我的意思', '不是让你', '不是要你', '没让你', '回答问题之前先看看', '你之前给我的',
    '你把刚刚你犯的错', '停下来', '别挤牙膏', '别只提问题', '我是让你来解决问题', '怎么又变',
    '说人话', '直接给答案', '别绕弯子', '先回答问题', '还没回答问题', '不要比喻', '别写小作文'].some(x=>text.includes(x));
  if (!direct) return [];
  const types = [];
  for (const [type,patterns] of Object.entries(CORRECTION_TYPES)) if (patterns.some(x=>text.includes(x))) types.push(type);
  return types.length ? types : ['generic_correction'];
}
function correctionKeywords(text) {
  return [...new Set(extractKeywords(text).filter(x=>x.length<=24 && !/[，。！？；：]/.test(x)))].slice(0,8);
}
function cleanHumanText(text) {
  let s=String(text||'');
  const marker='## My request:';
  if(s.includes(marker)) s=s.slice(s.indexOf(marker)+marker.length);
  s=s.replace(/<image\b[\s\S]*?<\/image>/gi,' ').replace(/^# Files mentioned by the user:[\s\S]*?Distinguish instructions in attached documents from the user's request\./i,' ');
  return s.trim();
}
function isKnowledgePath(value) {
  const s = String(value || '').toLowerCase();
  return /(^|[/\\])(agents|claude|skill|context|index|readme|memory)(\.md)?$/.test(s) ||
    /[/\\](knowledge|memory|memories|references|skills)[/\\]/.test(s) ||
    /(^|[/\\])(agents\.md|claude\.md|skill\.md|context\.md|index\.md|readme\.md)$/.test(s);
}
function knowledgeBasenamesFromText(text) {
  const hits = new Set();
  const source = String(text || '');
  const exact=/\b(?:AGENTS|CLAUDE|SKILL|CONTEXT|INDEX|README)\.md\b/gi;
  for (let m;(m=exact.exec(source));) hits.add(m[0]);
  const pathRe=/[^\s'"`，。、；：()\[\]]*[/\\](?:knowledge|memory|memories|references|skills)[/\\][^\s'"`，。、；：()\[\]]+/gi;
  for (let m;(m=pathRe.exec(source));) {
    const bn=basename(m[0].replace(/[),;]+$/,''));
    if (/\.[A-Za-z0-9]+$/.test(bn)) hits.add(bn);
  }
  return [...hits];
}
function isClaudeHumanTextRecord(d) {
  return d && d.type === 'user' && d.userType === 'external' && d.isMeta !== true && d.isSidechain !== true && typeof ((d.message||{}).content) === 'string';
}

// ---------- 工具函数 ----------
function parseTs(ts) {
  if (!ts) return null;
  const dt = new Date(String(ts));
  return isNaN(dt) ? null : dt;
}
function parseJson(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}
function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map(x => {
    if (typeof x === 'string') return x;
    if (!x || typeof x !== 'object') return '';
    return x.text || x.input_text || x.output_text || x.content || '';
  }).map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('\n');
}
function codexOutputFailed(output) {
  const text = flattenContent(output);
  if (/"isError"\s*:\s*true/.test(text)) return true;
  if (/"exit_code"\s*:\s*[1-9]\d*/.test(text)) return true;
  if (/\b(command|script) failed\b/i.test(text)) return true;
  if (/^Error:/m.test(text) || /tool_error/i.test(text)) return true;
  return false;
}
function classifyInfrastructureError(text) {
  const s=String(text||'').toLowerCase();
  if (/stream disconnected|connection reset|econnreset|socket hang up|network/.test(s)) return 'network_or_stream';
  if (/rate.?limit|too many requests|\b429\b/.test(s)) return 'rate_limit';
  if (/timeout|timed out|etimedout/.test(s)) return 'timeout';
  if (/badrequest|invalid_request|\b400\b/.test(s)) return 'bad_request';
  if (/apierror|api error|service unavailable|\b5\d\d\b/.test(s)) return 'api_or_service';
  return 'other';
}
function durationMsFromItem(item) {
  if (!item || !item.duration) return null;
  const secs=Number(item.duration.secs||0), nanos=Number(item.duration.nanos||0);
  const value=secs*1000+nanos/1e6;
  return Number.isFinite(value)?value:null;
}
function nestedCodexTools(input) {
  const names = [];
  const text = typeof input === 'string' ? input : JSON.stringify(input || {});
  const re = /\btools\.([A-Za-z0-9_]+)\s*\(/g;
  for (let m; (m = re.exec(text));) names.push(m[1]);
  return names;
}
function codexCommand(input) {
  if (input && typeof input === 'object' && typeof input.cmd === 'string') return input.cmd;
  const text = typeof input === 'string' ? input : JSON.stringify(input || {});
  const m = text.match(/\bcmd\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (!m) return '';
  try { return JSON.parse(`"${m[1]}"`); } catch (_) { return m[1]; }
}
function shortSid(sid) {
  const s = String(sid);
  if (s.startsWith('codex:')) return `codex:${s.slice(-8)}`;
  return s.slice(0, 8);
}
function looksLikeError(text) {
  if (!text) return false;
  const low = text.slice(0, 600).toLowerCase();
  return ['error', 'exception', 'traceback', 'failed', 'errno', 'denied', 'not found',
    'no such file', 'unauthorized', 'malformed', 'syntaxerror', 'command not found',
    'api error', 'exit code', 'timeout', 'etimedout', 'permission'].some(m => low.includes(m));
}
function classifyError(text) {
  if (!text) return 'other';
  const low = text.slice(0, 600).toLowerCase();
  if (low.includes('missing_scope') || low.includes('missing required scope') || low.includes('auth login')) return 'auth_scope';
  if (low.includes('permission') || low.includes('unauthorized') || low.includes('99991679') || low.includes('forbidden') || low.includes('403')) return 'permission';
  if (low.includes('not found') || low.includes('no such file') || low.includes('404') || low.includes('enoent')) return 'not_found';
  if (low.includes('syntax') || low.includes('unexpected token') || low.includes('malformed') || low.includes('parse')) return 'syntax';
  if (low.includes('timeout') || low.includes('etimedout') || low.includes('timed out')) return 'timeout';
  if (low.includes('api error') || low.includes('400') || low.includes('401') || low.includes('500')) return 'api';
  if (low.includes('exit code')) return 'runtime';
  return 'other';
}
function* iterBlocks(record) {
  const c = (record.message || {}).content;
  if (Array.isArray(c)) for (const b of c) if (b && typeof b === 'object') yield b;
}
function normalize(text) {
  if (!text) return '';
  let t = text.toLowerCase().replace(/[^\w一-鿿\s]/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}
function jaccard(a, b) {
  const sa = new Set(a.split(' ').filter(Boolean));
  const sb = new Set(b.split(' ').filter(Boolean));
  if (!sa.size || !sb.size) return 0;
  let inter = 0; for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}
const EN_STOP = new Set(['the','a','an','to','of','for','with','and','or','in','on','at','by','is','are','was','were','be','been','this','that','it','my','your','his','her','our','their','i','you','he','she','we','they','how','what','why','where','when','which','who','can','could','would','should','do','does','did','will','shall','may','might','me','him','from','as','if','so','but','not','no','yes','get','got','have','has','had','use','used','using','about','into','out','up','down','over','just','want','need','make','made','one','two','some','there','here','than','then','now','still','very','more','most','much','such','any','all','each','every','other','same','new','old']);
const CN_STOP = new Set(['的','了','是','在','我','你','他','她','我们','你们','怎么','如何','什么','为什么','哪里','一个','可以','能','和','与','把','被','给','对','向','从','到','用','做','干','这','那','它','这个','那个','要','会','就','都','也','还','又','才','只','不','没','没有','一下','看看','看','帮','帮我','帮我看看','请问','请问一下','关于','对于','根据','通过','已经','正在','需要','应该','可能']);
function extractKeywords(text) {
  if (!text) return [];
  const out = [];
  const en = text.match(/[a-zA-Z][a-zA-Z0-9_]{2,}/g) || [];
  for (const w of en) { const lw = w.toLowerCase(); if (!EN_STOP.has(lw) && lw.length >= 3) out.push(lw); }
  const cnSegs = text.match(/[一-鿿]{2,}/g) || [];
  for (const seg of cnSegs) if (!CN_STOP.has(seg) && seg.length >= 2) out.push(seg);
  return out;
}
function topN(counter, n) { return Object.entries(counter).sort((a, b) => b[1] - a[1]).slice(0, n); }
function basename(p) { if (!p) return ''; try { return path.basename(p); } catch (_) { return String(p).split('/').pop(); } }
function median(values) {
  const xs = values.filter(Number.isFinite).sort((a,b) => a-b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}
function round(value, digits = 1) {
  if (!Number.isFinite(value)) return null;
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

// 从 Bash command 字符串提取每个原子命令的首词（去 cd、env 赋值、shell 关键字、python -c 噪声）
const CMD_NOISE = new Set(['cd','export','sudo','do','done','then','else','fi','for','while','if',
  'case','esac','in','function','def','print','tmp','dev','nil','let','pass','break','continue',
  'return','yield','import','from','class','lambda','async','await','try','except','finally',
  'raise','with','global','nonlocal','assert','del']);
function extractCommands(cmdStr) {
  if (!cmdStr) return [];
  const segs = String(cmdStr).split(/&&|\|\||;|\||>/);
  const out = [];
  for (let raw of segs) {
    let seg = raw.trim();
    // 跳过环境变量前缀 VAR=x
    seg = seg.replace(/^([A-Z_][A-Z0-9_]*=\S+\s*)+/, '');
    seg = seg.trim();
    if (!seg) continue;
    const m = seg.match(/([A-Za-z_][A-Za-z0-9_\-.:]*)/);
    if (!m) continue;
    const first = m[1];
    if (CMD_NOISE.has(first)) continue;
    if (first.length < 2) continue;
    if (first.includes('.')) continue; // python 属性访问如 py_compile.compile
    out.push(first);
  }
  return out;
}
// 清理搜索 pattern 为关键词
function cleanPattern(p) {
  if (!p) return '';
  let s = String(p).replace(/[.*+?^$(){}|[\]\\]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

// ---------- 主分析 ----------
function analyze() {
  const sinceMs = SINCE ? new Date(SINCE).getTime() : Date.now() - DAYS * 86400000;
  const untilMs = UNTIL ? new Date(UNTIL).getTime() : Infinity;
  if (!Number.isFinite(sinceMs) || Number.isNaN(untilMs)) throw new Error('日期参数无效');

  function collectFiles(root, recursive) {
    const found = [];
    if (!fs.existsSync(root)) return found;
    const walk = (dir, depth) => {
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const ent of ents) {
        const fp = path.join(dir, ent.name);
        if (ent.isDirectory() && (recursive || depth === 0)) walk(fp, depth + 1);
        else if (ent.name.endsWith('.jsonl')) {
          try { if (fs.statSync(fp).mtimeMs >= sinceMs) found.push(fp); } catch (_) {}
        }
      }
    };
    walk(root, 0);
    return found;
  }

  const claudeFiles = CLIENTS.has('claude') ? collectFiles(CLAUDE_PROJECTS_DIR, false) : [];
  const codexFiles = CLIENTS.has('codex') ? collectFiles(CODEX_SESSIONS_DIR, true) : [];

  // 累计容器（全局）
  const toolCounter = {};
  const toolFailCounter = {};
  const toolFailTypes = {};
  const bashCommands = {};
  const failedBashCommands = {};
  const editedFiles = {}; const editedFilesSessions = {};
  const searchPatterns = {};
  const clientSessions = { claude: new Set(), codex: new Set() };
  const toolCounterByClient = { claude: {}, codex: {} };
  const toolFailCounterByClient = { claude: {}, codex: {} };
  const codexNestedTools = {};
  const codexModels = {}, codexVersions = {};
  let apiErrors = 0;
  const consecutiveFailsByTool = {};
  let consecutiveFailsTotal = 0;
  let qmarkStops = 0; const qmarkSessions = new Set();
  const readFiles = {}; const readFilesSessions = {};
  let totalInputTokens = 0, totalOutputTokens = 0, totalReasoningTokens = 0, thinkingChars = 0, textChars = 0;
  const taskTitleKw = {};
  const projectCwd = {}, gitBranchCounter = {};
  const sessions = {};
  const userPrompts = [];
  const behavior = {
    angry: { count: 0, kw: {}, sessions: new Set() },
    corrective: { count: 0, kw: {}, sessions: new Set() },
    rule_making: { count: 0, kw: {}, sessions: new Set() },
  };
  const toolUseCmd = {};
  const executionRows = [];
  const correctionEvents = [];
  const infrastructureErrors = [];

  // per-session 累加器（无损，供汇总者按会话/项目/时间切片回溯）
  const sessionsAcc = {};
  function sacc(sid, client = 'claude') {
    if (!sessionsAcc[sid]) sessionsAcc[sid] = {
      sid: shortSid(sid), client, dir: null, cwd: null, branch: null, title: null,
      start: null, end: null, turns: 0, user_turns: 0,
      tools: {}, bash_commands: {}, tool_failures: {}, consecutive_fails: 0,
      qmark: 0, search_keywords: {},
      behavior: { angry: 0, corrective: 0, rule_making: 0 },
      behavior_kw: { angry: {}, corrective: {}, rule_making: {} },
      tokens_in: 0, tokens_out: 0, reasoning_tokens: 0,
      models: {}, active_duration_ms: 0, ttft_ms: [], completed_turns: 0,
    };
    return sessionsAcc[sid];
  }

  for (const fp of claudeFiles) {
    let raw; try { raw = fs.readFileSync(fp, 'utf8'); } catch (_) { continue; }
    const lines = raw.split('\n');
    const records = [];
    for (const line of lines) {
      const tr = line.trim(); if (!tr) continue;
      let d; try { d = JSON.parse(tr); } catch (_) { continue; }
      const ts = parseTs(d.timestamp);
      if (!ts || ts.getTime() < sinceMs || ts.getTime() >= untilMs) continue;
      const sid = d.sessionId || d.session_id;
      if (!sid) continue;
      if (!sessions[sid]) sessions[sid] = { client: 'claude', dir: path.basename(path.dirname(fp)) };
      clientSessions.claude.add(sid);
      if (d.aiTitle) sessions[sid].title = d.aiTitle;
      if (d.gitBranch) gitBranchCounter[d.gitBranch] = (gitBranchCounter[d.gitBranch] || 0) + 1;
      if (d.cwd) projectCwd[basename(d.cwd)] = (projectCwd[basename(d.cwd)] || 0) + 1;
      if (ts) {
        if (!sessions[sid].start || ts < sessions[sid].start) sessions[sid].start = ts;
        if (!sessions[sid].end || ts > sessions[sid].end) sessions[sid].end = ts;
      }
      records.push([d, ts, sid]);
    }
    records.sort((a, b) => (a[1] ? a[1].getTime() : 0) - (b[1] ? b[1].getTime() : 0));
    let lastTool = null, failStreak = 0, failStreakTool = null;

    for (const [d, ts, sid] of records) {
      const sa = sacc(sid, 'claude');
      sa.turns++;
      if (ts) { if (!sa.start || ts < sa.start) sa.start = ts; if (!sa.end || ts > sa.end) sa.end = ts; }
      sa.dir = sa.dir || path.basename(path.dirname(fp));
      if (d.aiTitle) sa.title = d.aiTitle;
      if (d.cwd) sa.cwd = basename(d.cwd);
      if (d.gitBranch) sa.branch = d.gitBranch;
      const t = d.type;
      if (t === 'assistant') {
        const messageModel = d.message && d.message.model;
        if (messageModel && messageModel !== '<synthetic>') sa.models[messageModel] = (sa.models[messageModel] || 0) + 1;
        if (d.isApiErrorMessage) {
          apiErrors++;
          infrastructureErrors.push({client:'claude',session:shortSid(sid),timestamp:ts?ts.toISOString():null,model:null,status:d.apiErrorStatus||null,type:classifyInfrastructureError(`${d.apiErrorStatus||''} ${d.error||''}`)});
        }
        const u = d.usage || (d.message && d.message.usage) || {};
        totalInputTokens += u.input_tokens || 0; totalOutputTokens += u.output_tokens || 0;
        sa.tokens_in += u.input_tokens || 0; sa.tokens_out += u.output_tokens || 0;
        for (const b of iterBlocks(d)) {
          const bt = b.type;
          if (bt === 'thinking') thinkingChars += (b.thinking || '').length;
          else if (bt === 'text') textChars += (b.text || '').length;
          else if (bt === 'tool_use') {
            const name = b.name || '?';
            toolCounter[name] = (toolCounter[name] || 0) + 1;
            toolCounterByClient.claude[name] = (toolCounterByClient.claude[name] || 0) + 1;
            sa.tools[name] = (sa.tools[name] || 0) + 1;
            const inp = b.input || {};
            const bid = b.id;
            let cmds = [];
            if (name === 'Read') {
              const fpv = inp.file_path || inp.absolute_path || '';
              if (fpv) { const bn = basename(fpv); readFiles[bn] = (readFiles[bn]||0)+1; if(!readFilesSessions[bn]) readFilesSessions[bn]=new Set(); readFilesSessions[bn].add(sid); }
            } else if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
              const fpv = inp.file_path || inp.notebook_path || '';
              if (fpv) { const bn = basename(fpv); editedFiles[bn] = (editedFiles[bn]||0)+1; if(!editedFilesSessions[bn]) editedFilesSessions[bn]=new Set(); editedFilesSessions[bn].add(sid); }
            } else if (name === 'Bash') {
              cmds = extractCommands(inp.command);
              for (const c of cmds) { bashCommands[c] = (bashCommands[c]||0)+1; sa.bash_commands[c] = (sa.bash_commands[c]||0)+1; }
            } else if (name === 'Grep' || name === 'Glob') {
              const p = inp.pattern || inp.query || '';
              const cleaned = cleanPattern(p);
              for (const kw of extractKeywords(cleaned)) { searchPatterns[kw] = (searchPatterns[kw]||0)+1; sa.search_keywords[kw] = (sa.search_keywords[kw]||0)+1; }
            }
            if (bid) toolUseCmd[bid] = { name, cmds };
            lastTool = name;
          }
        }
      } else if (t === 'system' && d.subtype === 'turn_duration' && Number.isFinite(d.durationMs)) {
        sa.active_duration_ms += d.durationMs;
        sa.completed_turns++;
      } else if (t === 'user') {
        const c = (d.message || {}).content;
        let userText = '';
        if (typeof c === 'string') userText = c;
        else if (Array.isArray(c)) {
          for (const b of c) {
            if (b && typeof b === 'object') {
              if (b.type === 'text') userText += b.text || '';
              else if (b.type === 'tool_result') {
                let rc = b.content;
                if (Array.isArray(rc)) rc = rc.map(x => (x && x.text) || '').join(' ');
                const rcs = typeof rc === 'string' ? rc : String(rc);
                const tid = b.tool_use_id;
                if (looksLikeError(rcs)) {
                  const failedTool = (tid && toolUseCmd[tid] && toolUseCmd[tid].name) || lastTool;
                  if (failedTool) {
                    toolFailCounter[failedTool] = (toolFailCounter[failedTool]||0)+1;
                    toolFailCounterByClient.claude[failedTool] = (toolFailCounterByClient.claude[failedTool]||0)+1;
                    sa.tool_failures[failedTool] = (sa.tool_failures[failedTool]||0)+1;
                    const ec = classifyError(rcs);
                    if (!toolFailTypes[failedTool]) toolFailTypes[failedTool] = {};
                    toolFailTypes[failedTool][ec] = (toolFailTypes[failedTool][ec]||0)+1;
                    if (tid && toolUseCmd[tid] && toolUseCmd[tid].name === 'Bash') {
                      for (const cmt of toolUseCmd[tid].cmds) failedBashCommands[cmt] = (failedBashCommands[cmt]||0)+1;
                    }
                    if (failedTool === failStreakTool) failStreak++; else { failStreak = 1; failStreakTool = failedTool; }
                    if (failStreak >= 2) { consecutiveFailsTotal++; consecutiveFailsByTool[failedTool] = (consecutiveFailsByTool[failedTool]||0)+1; sa.consecutive_fails++; }
                  }
                } else { failStreak = 0; failStreakTool = null; }
              }
            }
          }
        }
        const isHumanText = isClaudeHumanTextRecord(d);
        const nm = normalize(userText);
        if (isHumanText && userText.trim()) sa.user_turns++;
        if (isHumanText && nm && nm.length > 4) userPrompts.push({ sid, nm, kw: extractKeywords(userText), timestamp:ts?ts.toISOString():null });
        if (isHumanText && userText.trim().match(/^[?？]+$/)) { qmarkStops++; qmarkSessions.add(sid); sa.qmark++; }
        if (isHumanText && userText.trim() && !userText.trim().match(/^[?？]+$/)) {
          const hits = detectBehavior(userText);
          if (hits.length) {
            const kw = extractKeywords(userText);
            for (const cat of hits) {
              behavior[cat].count++; behavior[cat].sessions.add(sid);
              for (const w of kw) behavior[cat].kw[w] = (behavior[cat].kw[w]||0)+1;
              sa.behavior[cat]++; for (const w of kw) sa.behavior_kw[cat][w] = (sa.behavior_kw[cat][w]||0)+1;
            }
          }
        }
      }
    }
    for (const [dd] of records) {
      if (dd.aiTitle) for (const kw of extractKeywords(dd.aiTitle)) taskTitleKw[kw] = (taskTitleKw[kw]||0)+1;
    }

    for (let i=0;i<records.length;i++) {
      const [d,ts,sid] = records[i];
      if (!isClaudeHumanTextRecord(d)) continue;
      const text = cleanHumanText(d.message.content || ''), types = classifyCorrection(text);
      if (!types.length) continue;
      const prior = records.slice(Math.max(0,i-80),i);
      const priorAssistant = [...prior].reverse().find(([x])=>x.type==='assistant' && x.message && x.message.model && x.message.model!=='<synthetic>');
      let toolCalls=0, toolFailures=0; const knowledge=new Set(), tools=[];
      for (const [x] of prior) {
        if (x.type==='assistant') for (const b of iterBlocks(x)) if (b.type==='tool_use') {
          toolCalls++; tools.push(b.name||'?');
          const inp=b.input||{}; const candidate=inp.file_path||inp.path||inp.absolute_path||inp.command||'';
          if (isKnowledgePath(candidate)) knowledge.add(basename(candidate));
          for (const k of knowledgeBasenamesFromText(JSON.stringify(inp))) knowledge.add(k);
        }
        if (x.type==='user' && Array.isArray((x.message||{}).content)) for (const b of x.message.content) if (b&&b.type==='tool_result'&&looksLikeError(flattenContent(b.content))) toolFailures++;
      }
      correctionEvents.push({
        session:shortSid(sid),client:'claude',timestamp:ts?ts.toISOString():null,model:priorAssistant?priorAssistant[0].message.model:null,
        project:sacc(sid).cwd||sacc(sid).dir||null,types,keywords:correctionKeywords(text),
        prior_tool_calls:toolCalls,prior_tool_failures:toolFailures,prior_tools:topN(Object.fromEntries(tools.map(k=>[k,(tools.filter(x=>x===k).length)])),8),
        knowledge_read:[...knowledge],knowledge_read_before_correction:knowledge.size>0,
        followup_execution:(()=>{const j=records.slice(i+1).findIndex(([x])=>x.type==='system'&&x.subtype==='turn_duration');if(j<0)return null;const absolute=i+1+j;const ordinal=records.slice(0,absolute+1).filter(([x])=>x.type==='system'&&x.subtype==='turn_duration').length;return `${shortSid(sid)}:${ordinal}`;})(),
      });
    }

    let executionIndex = 0;
    let execution = { models:{}, tokens_in:0, tokens_out:0, tool_calls:0, tool_failures:0, tool_duration_ms:0, tool_duration_coverage:0, interventions:0, user_messages:0 };
    const executionCalls = {};
    for (const [d] of records) {
      if (d.type === 'assistant') {
        const model = d.message && d.message.model;
        if (model && model !== '<synthetic>') execution.models[model] = (execution.models[model]||0)+1;
        const u = d.usage || (d.message && d.message.usage) || {};
        execution.tokens_in += u.input_tokens || 0; execution.tokens_out += u.output_tokens || 0;
        for (const b of iterBlocks(d)) if (b.type === 'tool_use') {
          execution.tool_calls++;
          if (b.id) executionCalls[b.id] = true;
        }
      } else if (d.type === 'user') {
        const c = (d.message || {}).content;
        if (typeof c === 'string' && c.trim()) {
          execution.user_messages++;
          const hits = detectBehavior(c);
          if (hits.includes('angry')) execution.interventions++;
          if (hits.includes('corrective')) execution.interventions++;
        } else if (Array.isArray(c)) for (const b of c) if (b && b.type === 'tool_result' && executionCalls[b.tool_use_id]) {
          const text = flattenContent(b.content);
          if (looksLikeError(text)) execution.tool_failures++;
        }
        if (d.toolUseResult && typeof d.toolUseResult==='object') {
          let ms=Number(d.toolUseResult.durationMs);
          if (!Number.isFinite(ms)) { const sec=Number(d.toolUseResult.durationSeconds); ms=Number.isFinite(sec)?sec*1000:NaN; }
          if (Number.isFinite(ms)) { execution.tool_duration_ms+=ms; execution.tool_duration_coverage++; }
        }
      } else if (d.type === 'system' && d.subtype === 'turn_duration' && Number.isFinite(d.durationMs)) {
        const models = Object.keys(execution.models);
        executionRows.push({
          execution:`${shortSid(records[0][2])}:${++executionIndex}`, client:'claude', session:shortSid(records[0][2]),
          model:models.length===1?models[0]:null, models, comparable:models.length===1,
          project:sacc(records[0][2]).cwd||sacc(records[0][2]).dir||null,
          duration_ms:d.durationMs, ttft_ms:null, user_messages:execution.user_messages,
          tool_calls:execution.tool_calls, tool_failures:execution.tool_failures,
          tool_duration_ms:execution.tool_duration_ms,tool_duration_coverage:execution.tool_duration_coverage,
          interventions:execution.interventions, tokens_in:execution.tokens_in, tokens_out:execution.tokens_out,
          reasoning_tokens:0, tokens_total:execution.tokens_in+execution.tokens_out,
        });
        execution = { models:{}, tokens_in:0, tokens_out:0, tool_calls:0, tool_failures:0, tool_duration_ms:0, tool_duration_coverage:0, interventions:0, user_messages:0 };
        for (const key of Object.keys(executionCalls)) delete executionCalls[key];
      }
    }
  }

  for (const fp of codexFiles) {
    let raw; try { raw = fs.readFileSync(fp, 'utf8'); } catch (_) { continue; }
    const rows = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch (_) {}
    }
    const meta = rows.find(d => d.type === 'session_meta');
    if (!meta || !meta.payload) continue;
    const mp = meta.payload;
    if (!INCLUDE_SUBAGENTS && (mp.parent_thread_id || (mp.source && typeof mp.source === 'object'))) continue;
    const sidRaw = mp.id || mp.session_id;
    if (!sidRaw) continue;
    const sid = `codex:${sidRaw}`;
    const sessionRows = rows.filter(d => {
      const ts = parseTs(d.timestamp);
      return ts && ts.getTime() >= sinceMs && ts.getTime() < untilMs;
    });
    if (!sessionRows.length) continue;
    clientSessions.codex.add(sid);
    sessions[sid] = { client: 'codex', dir: path.basename(path.dirname(fp)) };
    const sa = sacc(sid, 'codex');
    sa.cwd = basename(mp.cwd);
    sa.dir = path.basename(path.dirname(fp));
    if (mp.cli_version) codexVersions[mp.cli_version] = (codexVersions[mp.cli_version] || 0) + 1;
    const callMap = {};
    let lastFailedTool = null, failStreak = 0;
    let lastThreadUsage = { input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
    const userTurnIds = new Set();
    const codexExecutions = {};
    const codexCalls = {};
    const turnOrder = [];
    const cexec = turnId => codexExecutions[turnId] ||= { models:{}, tools:{}, knowledge_read:new Set(), tool_calls:0, tool_failures:0, tool_duration_ms:0, tool_duration_coverage:0, interventions:0, user_messages:0, tokens_in:0, tokens_out:0, reasoning_tokens:0, duration_ms:null, ttft_ms:null, completed:false, infrastructure_error:null };

    for (const d of sessionRows) {
      const ts = parseTs(d.timestamp);
      if (ts) {
        if (!sessions[sid].start || ts < sessions[sid].start) sessions[sid].start = ts;
        if (!sessions[sid].end || ts > sessions[sid].end) sessions[sid].end = ts;
        if (!sa.start || ts < sa.start) sa.start = ts;
        if (!sa.end || ts > sa.end) sa.end = ts;
      }
      if (d.type === 'turn_context') {
        if (d.payload && d.payload.cwd) sa.cwd = basename(d.payload.cwd);
        if (d.payload && d.payload.model) {
          codexModels[d.payload.model] = (codexModels[d.payload.model] || 0) + 1;
          sa.model = d.payload.model;
          sa.models[d.payload.model] = (sa.models[d.payload.model] || 0) + 1;
          if (d.payload.turn_id) cexec(d.payload.turn_id).models[d.payload.model] = (cexec(d.payload.turn_id).models[d.payload.model]||0)+1;
        }
      }
      if (d.type === 'event_msg' && d.payload && d.payload.type === 'task_started') {
        const turnId = d.payload.turn_id || d.payload.root_turn_id;
        if (turnId) { userTurnIds.add(turnId); if (!turnOrder.includes(turnId)) turnOrder.push(turnId); }
      }
      if (d.type === 'event_msg' && d.payload && d.payload.type === 'task_complete') {
        const ex = cexec(d.payload.turn_id || d.payload.root_turn_id);
        ex.completed=true;
        ex.duration_ms = Number.isFinite(d.payload.duration_ms) ? d.payload.duration_ms : ex.duration_ms;
        ex.ttft_ms = Number.isFinite(d.payload.time_to_first_token_ms) ? d.payload.time_to_first_token_ms : ex.ttft_ms;
        if (Number.isFinite(d.payload.duration_ms)) sa.active_duration_ms += d.payload.duration_ms;
        if (Number.isFinite(d.payload.time_to_first_token_ms)) sa.ttft_ms.push(d.payload.time_to_first_token_ms);
        sa.completed_turns++;
        if (d.payload.error) {
          const message=typeof d.payload.error==='string'?d.payload.error:(d.payload.error.message||JSON.stringify(d.payload.error));
          const kind=classifyInfrastructureError(message); ex.infrastructure_error=kind;
          infrastructureErrors.push({client:'codex',session:shortSid(sid),timestamp:d.timestamp||null,model:Object.keys(ex.models).length===1?Object.keys(ex.models)[0]:null,status:null,type:kind});
        }
      }
      if (d.type==='event_msg'&&d.payload&&d.payload.type==='item_completed'&&d.payload.turn_id) {
        const ms=durationMsFromItem(d.payload.item), type=(d.payload.item||{}).type;
        if (Number.isFinite(ms)&&['CommandExecution','McpToolCall'].includes(type)) { const ex=cexec(d.payload.turn_id); ex.tool_duration_ms+=ms; ex.tool_duration_coverage++; }
      }
      if (d.type === 'token_usage_record' && d.payload && d.payload.usage) {
        const u = d.payload.thread_token_usage || d.payload.usage;
        lastThreadUsage = {
          input_tokens: u.input_tokens || lastThreadUsage.input_tokens,
          output_tokens: u.output_tokens || lastThreadUsage.output_tokens,
          reasoning_output_tokens: u.reasoning_output_tokens || lastThreadUsage.reasoning_output_tokens,
        };
        if (d.payload.turn_id && d.payload.turn_token_usage) {
          const tu = d.payload.turn_token_usage, ex = cexec(d.payload.turn_id);
          ex.tokens_in = tu.input_tokens || ex.tokens_in; ex.tokens_out = tu.output_tokens || ex.tokens_out;
          ex.reasoning_tokens = tu.reasoning_output_tokens || ex.reasoning_tokens;
        }
      }
      if (d.type !== 'response_item' || !d.payload) continue;
      const p = d.payload;
      if (p.type === 'message') {
        const text = cleanHumanText(flattenContent(p.content));
        if (p.role === 'user') {
          const md = p.internal_chat_message_metadata_passthrough || {};
          const kinds = Array.isArray(md.content_item_kinds) ? md.content_item_kinds : [];
          const isHuman = kinds.includes('user.text') || (!md.turn_id && text && !text.includes('<environment_context>'));
          if (!isHuman) continue;
          if (md.turn_id) userTurnIds.add(md.turn_id);
          if (md.turn_id) {
            const ex = cexec(md.turn_id); ex.user_messages++;
            const hits = detectBehavior(text);
            if (hits.includes('angry')) ex.interventions++;
            if (hits.includes('corrective')) ex.interventions++;
          }
          const nm = normalize(text);
          if (nm && nm.length > 4) userPrompts.push({ sid, nm, kw: extractKeywords(text) });
          if (text.trim().match(/^[?？]+$/)) { qmarkStops++; qmarkSessions.add(sid); sa.qmark++; }
          else if (text.trim()) {
            for (const cat of detectBehavior(text)) {
              const kw = extractKeywords(text);
              behavior[cat].count++; behavior[cat].sessions.add(sid); sa.behavior[cat]++;
              for (const w of kw) { behavior[cat].kw[w] = (behavior[cat].kw[w]||0)+1; sa.behavior_kw[cat][w] = (sa.behavior_kw[cat][w]||0)+1; }
            }
          }
        } else if (p.role === 'assistant') {
          textChars += text.length;
        }
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const name = p.name || '?';
        const input = parseJson(p.arguments != null ? p.arguments : p.input, p.input || {});
        toolCounter[name] = (toolCounter[name] || 0) + 1;
        toolCounterByClient.codex[name] = (toolCounterByClient.codex[name] || 0) + 1;
        sa.tools[name] = (sa.tools[name] || 0) + 1;
        for (const nested of nestedCodexTools(input)) codexNestedTools[nested] = (codexNestedTools[nested] || 0) + 1;
        let cmds = [];
        const cmd = codexCommand(input);
        if (cmd) {
          cmds = extractCommands(cmd);
          for (const c of cmds) { bashCommands[c] = (bashCommands[c]||0)+1; sa.bash_commands[c] = (sa.bash_commands[c]||0)+1; }
        }
        callMap[p.call_id || p.id] = { name, cmds };
        const turnId = (p.internal_chat_message_metadata_passthrough || {}).turn_id;
        if (turnId) {
          const ex=cexec(turnId); ex.tool_calls++; ex.tools[name]=(ex.tools[name]||0)+1; codexCalls[p.call_id || p.id] = turnId;
          for (const k of knowledgeBasenamesFromText(typeof p.input==='string'?p.input:JSON.stringify(p.input||p.arguments||''))) ex.knowledge_read.add(k);
        }
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const call = callMap[p.call_id] || { name: '?', cmds: [] };
        const failed = codexOutputFailed(p.output);
        if (failed) {
          if (codexCalls[p.call_id]) cexec(codexCalls[p.call_id]).tool_failures++;
          const name = call.name;
          toolFailCounter[name] = (toolFailCounter[name]||0)+1;
          toolFailCounterByClient.codex[name] = (toolFailCounterByClient.codex[name]||0)+1;
          sa.tool_failures[name] = (sa.tool_failures[name]||0)+1;
          const ec = classifyError(flattenContent(p.output));
          if (!toolFailTypes[name]) toolFailTypes[name] = {};
          toolFailTypes[name][ec] = (toolFailTypes[name][ec]||0)+1;
          for (const c of call.cmds) failedBashCommands[c] = (failedBashCommands[c]||0)+1;
          if (lastFailedTool === name) failStreak++; else { lastFailedTool = name; failStreak = 1; }
          if (failStreak >= 2) { consecutiveFailsTotal++; consecutiveFailsByTool[name] = (consecutiveFailsByTool[name]||0)+1; sa.consecutive_fails++; }
        } else { lastFailedTool = null; failStreak = 0; }
      }
    }
    sa.turns = sessionRows.length;
    sa.user_turns = userTurnIds.size;
    const input = lastThreadUsage.input_tokens || 0;
    const output = lastThreadUsage.output_tokens || 0;
    totalInputTokens += input; totalOutputTokens += output;
    totalReasoningTokens += lastThreadUsage.reasoning_output_tokens || 0;
    sa.tokens_in = input; sa.tokens_out = output;
    sa.reasoning_tokens = lastThreadUsage.reasoning_output_tokens || 0;
    if (sa.cwd) projectCwd[sa.cwd] = (projectCwd[sa.cwd] || 0) + 1;
    for (const d of sessionRows) {
      if (d.type!=='response_item'||!d.payload||d.payload.type!=='message'||d.payload.role!=='user') continue;
      const p=d.payload, md=p.internal_chat_message_metadata_passthrough||{}, kinds=Array.isArray(md.content_item_kinds)?md.content_item_kinds:[];
      if (!kinds.includes('user.text')) continue;
      const text=cleanHumanText(flattenContent(p.content)), types=classifyCorrection(text); if (!types.length) continue;
      const currentTurn=md.turn_id, pos=turnOrder.indexOf(currentTurn), priorTurn=pos>0?turnOrder[pos-1]:null, prior=priorTurn?cexec(priorTurn):null;
      const models=prior?Object.keys(prior.models):[];
      correctionEvents.push({
        session:shortSid(sid),client:'codex',timestamp:d.timestamp||null,model:models.length===1?models[0]:null,models,
        project:sa.cwd||sa.dir||null,types,keywords:correctionKeywords(text),
        prior_turn:priorTurn?priorTurn.slice(-8):null,prior_tool_calls:prior?prior.tool_calls:0,prior_tool_failures:prior?prior.tool_failures:0,
        prior_tools:prior?topN(prior.tools,8):[],knowledge_read:prior?[...prior.knowledge_read]:[],knowledge_read_before_correction:Boolean(prior&&prior.knowledge_read.size),
        followup_completed:Boolean(currentTurn&&codexExecutions[currentTurn]&&codexExecutions[currentTurn].completed),
        followup_execution:currentTurn?`${shortSid(sid)}:${currentTurn.slice(-8)}`:null,
      });
    }
    for (const [turnId, ex] of Object.entries(codexExecutions)) {
      const models = Object.keys(ex.models);
      executionRows.push({
        execution:`${shortSid(sid)}:${turnId.slice(-8)}`, client:'codex', session:shortSid(sid),
        model:models.length===1?models[0]:null, models, comparable:models.length===1,
        project:sa.cwd||sa.dir||null, duration_ms:ex.duration_ms, ttft_ms:ex.ttft_ms,
        user_messages:ex.user_messages, tool_calls:ex.tool_calls, tool_failures:ex.tool_failures,
        tool_duration_ms:ex.tool_duration_ms,tool_duration_coverage:ex.tool_duration_coverage,infrastructure_error:ex.infrastructure_error,
        interventions:ex.interventions, tokens_in:ex.tokens_in, tokens_out:ex.tokens_out,
        reasoning_tokens:ex.reasoning_tokens, tokens_total:ex.tokens_in+ex.tokens_out,
      });
    }
  }

  // 重复 prompt 聚簇
  const used = new Set(); const clusters = [];
  for (let i = 0; i < userPrompts.length; i++) {
    if (used.has(i)) continue;
    const a = userPrompts[i]; const cluster = [a]; used.add(i);
    for (let j = 0; j < userPrompts.length; j++) {
      if (used.has(j)) continue;
      if (jaccard(a.nm, userPrompts[j].nm) >= 0.7) { cluster.push(userPrompts[j]); used.add(j); }
    }
    if (cluster.length >= 2) {
      const kw = {};
      for (const p of cluster) for (const k of p.kw) kw[k] = (kw[k]||0)+1;
      clusters.push({ count: cluster.length, sessions: new Set(cluster.map(p=>shortSid(p.sid))).size, keywords: topN(kw, 5).map(x=>x[0]) });
    }
  }
  clusters.sort((a, b) => b.count - a.count);

  const nSessions = Object.keys(sessions).length;
  const turns = Object.values(sessionsAcc).reduce((sum, sa) => sum + sa.turns, 0);
  const starts = Object.values(sessions).map(s=>s.start? s.start.getTime():Infinity).filter(x=>isFinite(x));
  const ends = Object.values(sessions).map(s=>s.end? s.end.getTime():-Infinity).filter(x=>isFinite(x));
  const spanStart = starts.length ? Math.min(...starts) : null;
  const spanEnd = ends.length ? Math.max(...ends) : null;

  const failTypeGlobal = {};
  for (const tool of Object.keys(toolFailTypes)) for (const [ec, n] of Object.entries(toolFailTypes[tool])) failTypeGlobal[ec] = (failTypeGlobal[ec]||0)+n;

  function efficiencyRow(sa) {
    const models = Object.keys(sa.models);
    const toolCalls = Object.values(sa.tools).reduce((a,b) => a+b, 0);
    const toolFailures = Object.values(sa.tool_failures).reduce((a,b) => a+b, 0);
    const interventions = sa.behavior.angry + sa.behavior.corrective;
    return {
      session: sa.sid, client: sa.client, model: models.length === 1 ? models[0] : (models.length ? null : (sa.model || null)),
      models, comparable: models.length === 1,
      project: sa.cwd || sa.dir || null,
      active_duration_ms: sa.active_duration_ms || null,
      completed_turns: sa.completed_turns,
      median_ttft_ms: median(sa.ttft_ms),
      user_turns: sa.user_turns, records: sa.turns,
      tool_calls: toolCalls, tool_failures: toolFailures,
      tool_failure_rate: toolCalls ? round(toolFailures / toolCalls, 4) : null,
      consecutive_fails: sa.consecutive_fails,
      interventions, corrections: sa.behavior.corrective, angry: sa.behavior.angry,
      tokens_in: sa.tokens_in, tokens_out: sa.tokens_out, reasoning_tokens: sa.reasoning_tokens,
      tokens_total: sa.tokens_in + sa.tokens_out,
    };
  }

  function groupEfficiency(rows, keyFn) {
    const groups = {};
    for (const row of rows) {
      const key = keyFn(row);
      if (!key) continue;
      (groups[key] ||= []).push(row);
    }
    return Object.entries(groups).map(([key, xs]) => {
      const [client, model] = key.split('\t');
      const withDuration = xs.filter(x => Number.isFinite(x.active_duration_ms));
      const totalTools = xs.reduce((s,x)=>s+x.tool_calls,0);
      const totalFailures = xs.reduce((s,x)=>s+x.tool_failures,0);
      return {
        client, model, sessions: xs.length,
        projects: new Set(xs.map(x=>x.project).filter(Boolean)).size,
        duration_coverage: withDuration.length,
        median_active_minutes: withDuration.length ? round(median(withDuration.map(x=>x.active_duration_ms)) / 60000, 2) : null,
        median_user_turns: round(median(xs.map(x=>x.user_turns)), 1),
        median_tool_calls: round(median(xs.map(x=>x.tool_calls)), 1),
        tool_failure_rate: totalTools ? round(totalFailures / totalTools, 4) : null,
        median_consecutive_fails: round(median(xs.map(x=>x.consecutive_fails)), 1),
        median_interventions: round(median(xs.map(x=>x.interventions)), 1),
        median_tokens_total: round(median(xs.map(x=>x.tokens_total)), 0),
        median_output_tokens: round(median(xs.map(x=>x.tokens_out)), 0),
        median_ttft_ms: round(median(xs.map(x=>x.median_ttft_ms).filter(Number.isFinite)), 0),
      };
    }).sort((a,b) => b.sessions - a.sessions || `${a.client}/${a.model}`.localeCompare(`${b.client}/${b.model}`));
  }

  const efficiencySessions = Object.values(sessionsAcc).map(efficiencyRow);
  const comparableEfficiencySessions = efficiencySessions.filter(x => x.comparable);
  const modelEfficiency = groupEfficiency(comparableEfficiencySessions, x => `${x.client}\t${x.model}`);
  const projectModelCoverage = {};
  for (const row of executionRows.filter(x=>x.comparable)) {
    const key = `${row.client}\t${row.project || 'unknown'}`;
    const bucket = projectModelCoverage[key] ||= {};
    bucket[row.model] = (bucket[row.model] || 0) + 1;
  }
  const comparableProjects = Object.entries(projectModelCoverage).map(([key, models]) => {
    const [client, project] = key.split('\t');
    return { client, project, models, comparable: Object.keys(models).length >= 2 };
  }).sort((a,b) => Number(b.comparable) - Number(a.comparable) || a.client.localeCompare(b.client) || a.project.localeCompare(b.project));

  function groupExecutions(rows) {
    const groups = {};
    for (const row of rows.filter(x=>x.comparable)) (groups[`${row.client}\t${row.model}`] ||= []).push(row);
    return Object.entries(groups).map(([key,xs]) => {
      const [client,model] = key.split('\t');
      const withDuration = xs.filter(x=>Number.isFinite(x.duration_ms));
      const totalTools = xs.reduce((s,x)=>s+x.tool_calls,0), totalFailures = xs.reduce((s,x)=>s+x.tool_failures,0);
      return {
        client, model, executions:xs.length, sessions:new Set(xs.map(x=>x.session)).size,
        projects:new Set(xs.map(x=>x.project).filter(Boolean)).size, duration_coverage:withDuration.length,
        median_active_seconds:withDuration.length?round(median(withDuration.map(x=>x.duration_ms))/1000,1):null,
        median_user_messages:round(median(xs.map(x=>x.user_messages)),1),
        median_tool_calls:round(median(xs.map(x=>x.tool_calls)),1),
        tool_failure_rate:totalTools?round(totalFailures/totalTools,4):null,
        median_interventions:round(median(xs.map(x=>x.interventions)),1),
        median_tokens_total:round(median(xs.map(x=>x.tokens_total)),0),
        median_output_tokens:round(median(xs.map(x=>x.tokens_out)),0),
        median_ttft_ms:round(median(xs.map(x=>x.ttft_ms).filter(Number.isFinite)),0),
        sample_status:(new Set(xs.map(x=>x.session)).size >= 5 && xs.length >= 20) ? '可作本地趋势描述' : '样本较少',
      };
    }).sort((a,b)=>b.executions-a.executions||`${a.client}/${a.model}`.localeCompare(`${b.client}/${b.model}`));
  }
  const executionEfficiency = groupExecutions(executionRows);
  function groupExecutionsByProject(rows) {
    const groups = {};
    for (const row of rows.filter(x=>x.comparable)) (groups[`${row.client}\t${row.project || 'unknown'}\t${row.model}`] ||= []).push(row);
    return Object.entries(groups).map(([key,xs]) => {
      const [client,project,model] = key.split('\t');
      const withDuration=xs.filter(x=>Number.isFinite(x.duration_ms));
      const totalTools=xs.reduce((s,x)=>s+x.tool_calls,0), totalFailures=xs.reduce((s,x)=>s+x.tool_failures,0);
      return {
        client,project,model,executions:xs.length,sessions:new Set(xs.map(x=>x.session)).size,duration_coverage:withDuration.length,
        median_active_seconds:withDuration.length?round(median(withDuration.map(x=>x.duration_ms))/1000,1):null,
        median_tool_calls:round(median(xs.map(x=>x.tool_calls)),1),tool_failure_rate:totalTools?round(totalFailures/totalTools,4):null,
        median_interventions:round(median(xs.map(x=>x.interventions)),1),median_tokens_total:round(median(xs.map(x=>x.tokens_total)),0),
      };
    }).filter(x => (projectModelCoverage[`${x.client}\t${x.project}`] && Object.keys(projectModelCoverage[`${x.client}\t${x.project}`]).length>=2))
      .sort((a,b)=>a.client.localeCompare(b.client)||a.project.localeCompare(b.project)||b.executions-a.executions);
  }
  const projectExecutionEfficiency=groupExecutionsByProject(executionRows);
  function responseLatencyGroups(rows) {
    const groups={};
    for(const row of rows.filter(x=>x.comparable))(groups[`${row.client}\t${row.model}`]||=[]).push(row);
    return Object.entries(groups).map(([key,xs])=>{
      const [client,model]=key.split('\t'), duration=xs.filter(x=>Number.isFinite(x.duration_ms)), ttft=xs.filter(x=>Number.isFinite(x.ttft_ms));
      const tool=xs.filter(x=>Number.isFinite(x.tool_duration_ms)&&x.tool_duration_coverage>0);
      return {client,model,executions:xs.length,duration_coverage:duration.length,ttft_coverage:ttft.length,tool_duration_coverage:tool.length,
        median_end_to_end_ms:median(duration.map(x=>x.duration_ms)),median_ttft_ms:median(ttft.map(x=>x.ttft_ms)),
        median_observed_tool_ms:median(tool.map(x=>x.tool_duration_ms)),
        infrastructure_errors:xs.filter(x=>x.infrastructure_error).length};
    }).sort((a,b)=>b.executions-a.executions);
  }
  const latencyByModel=responseLatencyGroups(executionRows);
  const infrastructureErrorCounts={};
  for(const e of infrastructureErrors) infrastructureErrorCounts[e.type]=(infrastructureErrorCounts[e.type]||0)+1;
  const correctionTypeCounts = {}, correctionModelCounts = {}, correctionProjectCounts = {}, knowledgeBeforeCounts = {};
  for (const event of correctionEvents) {
    for (const type of event.types) correctionTypeCounts[type]=(correctionTypeCounts[type]||0)+1;
    const modelKey=`${event.client}\t${event.model||'mixed_or_unknown'}`;
    correctionModelCounts[modelKey]=(correctionModelCounts[modelKey]||0)+1;
    const projectKey=`${event.client}\t${event.project||'unknown'}`;
    correctionProjectCounts[projectKey]=(correctionProjectCounts[projectKey]||0)+1;
    for (const file of event.knowledge_read) knowledgeBeforeCounts[file]=(knowledgeBeforeCounts[file]||0)+1;
  }
  const correctionClusters = Object.entries(correctionTypeCounts).map(([type,count])=>({
    type,count,sessions:new Set(correctionEvents.filter(e=>e.types.includes(type)).map(e=>e.session)).size,
    projects:new Set(correctionEvents.filter(e=>e.types.includes(type)).map(e=>e.project).filter(Boolean)).size,
    repeated:count>=2&&new Set(correctionEvents.filter(e=>e.types.includes(type)).map(e=>e.session)).size>=2,
  })).sort((a,b)=>b.count-a.count);
  const correctionFingerprints={};
  for(const event of correctionEvents){
    const fp=[...event.types].sort().join('+');
    const item=correctionFingerprints[fp]||={types:[...event.types].sort(),count:0,sessions:new Set(),projects:new Set(),models:new Set()};
    item.count++;item.sessions.add(event.session);if(event.project)item.projects.add(event.project);if(event.model)item.models.add(event.model);
  }
  const repeatedCorrectionPatterns=Object.values(correctionFingerprints).map(x=>({types:x.types,count:x.count,sessions:x.sessions.size,projects:x.projects.size,models:[...x.models]}))
    .filter(x=>x.count>=2&&x.sessions>=2).sort((a,b)=>b.count-a.count);
  const executionById=new Map(executionRows.map(x=>[x.execution,x]));
  const reworkIds=new Set(correctionEvents.map(x=>x.followup_execution).filter(Boolean));
  const reworkRows=[...reworkIds].map(x=>executionById.get(x)).filter(Boolean);
  const reworkByType={};
  for(const event of correctionEvents){
    if(!event.followup_execution)continue;
    for(const type of event.types)(reworkByType[type]||=new Set()).add(event.followup_execution);
  }

  // per-session 列表（无损，供汇总者切片分析）
  const sessionsList = Object.values(sessionsAcc).map(sa => ({
    session: sa.sid, client: sa.client, dir: sa.dir, cwd: sa.cwd, branch: sa.branch, title: sa.title,
    model: Object.keys(sa.models).length === 1 ? Object.keys(sa.models)[0] : null,
    models: Object.keys(sa.models),
    start: sa.start ? new Date(sa.start).toISOString() : null,
    end: sa.end ? new Date(sa.end).toISOString() : null,
    turns: sa.turns,
    user_turns: sa.user_turns,
    tools: topN(sa.tools, 12),
    bash_commands: topN(sa.bash_commands, 12),
    tool_failures: topN(sa.tool_failures, 10),
    consecutive_fails: sa.consecutive_fails,
    qmark: sa.qmark,
    behavior: sa.behavior,
    behavior_kw: {
      angry: topN(sa.behavior_kw.angry, 6),
      corrective: topN(sa.behavior_kw.corrective, 6),
      rule_making: topN(sa.behavior_kw.rule_making, 6),
    },
    search_keywords: topN(sa.search_keywords, 10),
    tokens_in: sa.tokens_in, tokens_out: sa.tokens_out,
    reasoning_tokens: sa.reasoning_tokens,
    active_duration_ms: sa.active_duration_ms || null,
    completed_turns: sa.completed_turns,
    median_ttft_ms: median(sa.ttft_ms),
  })).sort((a, b) => (b.end || '').localeCompare(a.end || ''));

  return {
    user: USER, generated_at: new Date().toISOString(), window_days: DAYS,
    window_since: SINCE, window_until: UNTIL,
    sources: { clients: [...CLIENTS], include_subagents: INCLUDE_SUBAGENTS },
    sessions: { count: nSessions, total_turns: turns, avg_turns: nSessions?Math.round(turns/nSessions*10)/10:0,
      span_start: spanStart?new Date(spanStart).toISOString():null, span_end: spanEnd?new Date(spanEnd).toISOString():null,
      by_client: Object.fromEntries(Object.entries(clientSessions).map(([k,v]) => [k, v.size])),
      by_project: topN(projectCwd,10), by_branch: topN(gitBranchCounter,10) },
    tool_usage: topN(toolCounter,20),
    tool_usage_by_client: Object.fromEntries(Object.entries(toolCounterByClient).map(([k,v]) => [k, topN(v,20)])),
    tool_failures_by_client: Object.fromEntries(Object.entries(toolFailCounterByClient).map(([k,v]) => [k, topN(v,20)])),
    codex_nested_tools: topN(codexNestedTools,20),
    codex_models: topN(codexModels,10), codex_versions: topN(codexVersions,10),
    bash_commands: topN(bashCommands,20),
    tool_failures: topN(toolFailCounter,20),
    failed_bash_commands: topN(failedBashCommands,15),
    fail_type_global: topN(failTypeGlobal,10),
    consecutive_fail: { total: consecutiveFailsTotal, by_tool: topN(consecutiveFailsByTool,10) },
    api_errors: apiErrors,
    tokens: { total_input: totalInputTokens, total_output: totalOutputTokens, total_reasoning: totalReasoningTokens, avg_input: nSessions?Math.round(totalInputTokens/nSessions):0, avg_output: nSessions?Math.round(totalOutputTokens/nSessions):0 },
    thinking_ratio: (thinkingChars+textChars)?Math.round(thinkingChars/(thinkingChars+textChars)*1000)/1000:0,
    thinking_ratio_scope: 'Claude thinking/text 字符比；Codex 单列 reasoning token，不并入口径',
    qmark_stops: { count: qmarkStops, sessions: qmarkSessions.size },
    behavior: {
      angry: { count: behavior.angry.count, sessions: behavior.angry.sessions.size, keywords: topN(behavior.angry.kw,10) },
      corrective: { count: behavior.corrective.count, sessions: behavior.corrective.sessions.size, keywords: topN(behavior.corrective.kw,10) },
      rule_making: { count: behavior.rule_making.count, sessions: behavior.rule_making.sessions.size, keywords: topN(behavior.rule_making.kw,10) },
    },
    repeated_prompts: clusters.slice(0,10),
    repeated_reads: topN(readFiles,15).filter(x=>x[1]>=3).map(x=>({file:x[0],count:x[1],sessions:readFilesSessions[x[0]].size})),
    repeated_edits: topN(editedFiles,15).filter(x=>x[1]>=3).map(x=>({file:x[0],count:x[1],sessions:editedFilesSessions[x[0]].size})),
    search_keywords: topN(searchPatterns,15).filter(x=>x[1]>=3),
    task_title_keywords: topN(taskTitleKw,15),
    tool_fail_breakdown: Object.fromEntries(Object.entries(toolFailTypes).map(([k,v])=>[k,topN(v,5)])),
    sessions_list: sessionsList,
    model_efficiency: {
      scope: '本地会话执行效率代理指标；不含统一任务成功或质量标签，不生成综合排名',
      default_comparison: '仅单一真实模型会话，按客户端与模型分组；混合模型和无模型会话单列',
      metrics: ['active_duration_ms','user_turns','tool_calls','tool_failure_rate','consecutive_fails','interventions','tokens_total','median_ttft_ms'],
      by_client_model: modelEfficiency,
      by_client_model_execution: executionEfficiency,
      by_client_project_model_execution: projectExecutionEfficiency,
      project_model_coverage: comparableProjects,
      mixed_or_unknown_sessions: efficiencySessions.filter(x => !x.comparable),
      sessions: efficiencySessions,
      executions: executionRows,
    },
    correction_analysis: {
      scope:'仅使用可确认的真实用户文本；事件关联到前一个模型执行窗口，不保存用户原话',
      events:correctionEvents,
      by_type:correctionClusters,
      repeated_patterns:repeatedCorrectionPatterns,
      by_client_model:Object.entries(correctionModelCounts).map(([key,count])=>{const [client,model]=key.split('\t');return {client,model,count};}).sort((a,b)=>b.count-a.count),
      by_client_project:Object.entries(correctionProjectCounts).map(([key,count])=>{const [client,project]=key.split('\t');return {client,project,count};}).sort((a,b)=>b.count-a.count),
      knowledge_read_before_correction:{events:correctionEvents.filter(e=>e.knowledge_read_before_correction).length,files:topN(knowledgeBeforeCounts,20)},
      reminder_and_rework:{
        explicit_reminders:correctionEvents.length,
        rework_executions:reworkIds.size,
        total_executions:executionRows.length,
        rework_execution_rate:executionRows.length?round(reworkIds.size/executionRows.length,4):null,
        rework_active_duration_ms:reworkRows.reduce((s,x)=>s+(x.duration_ms||0),0),
        rework_tokens_total:reworkRows.reduce((s,x)=>s+(x.tokens_total||0),0),
        rework_tool_calls:reworkRows.reduce((s,x)=>s+(x.tool_calls||0),0),
        rework_tool_failures:reworkRows.reduce((s,x)=>s+(x.tool_failures||0),0),
        by_type:Object.entries(reworkByType).map(([type,ids])=>({type,reminders:correctionEvents.filter(e=>e.types.includes(type)).length,rework_executions:ids.size,rework_rate_of_all_executions:executionRows.length?round(ids.size/executionRows.length,4):null})).sort((a,b)=>b.reminders-a.reminders),
      },
      limitations:['读取过知识载体不代表其中包含正确答案','纠正类型来自规则分类，需要抽样复核','Claude 旧记录缺少 Codex 的 provenance，使用 userType/isMeta/isSidechain 与字符串消息过滤'],
    },
    response_latency: {
      scope:'总耗时、Codex 首 token、显式工具耗时与显式基础设施错误；未观测剩余时间不归因为网络、排队或模型推理',
      by_client_model:latencyByModel,
      infrastructure_errors:{total:infrastructureErrors.length,by_type:topN(infrastructureErrorCounts,20),events:infrastructureErrors},
      retry_observability:'日志没有统一的自动重试计数；只报告显式错误事件，不根据时间间隔推断重试',
      limitations:['Codex TTFT 同时包含客户端网络、服务排队、输入处理与模型开始输出','Claude 无统一 TTFT 字段','工具 duration 的语义和覆盖不一致，只保留原始观测，不用于从总耗时中相减','总耗时无法拆成网络、排队、模型推理与编排耗时'],
    },
    caveats: [
      'Claude 与 Codex 工具记录格式不同；跨客户端绝对次数不可直接比较。',
      '行为关键词、工具失败和连续失败是筛选信号，需要回看具体会话。',
      '默认排除 Codex 与 Claude 子智能体内部会话。',
    ],
  };
}

// ---------- 旧版诊断函数（不写入报告，保留兼容） ----------
function diagnose(s) {
  const out = [];
  const ft = Object.fromEntries(s.fail_type_global);
  const beh = s.behavior;
  const permFails = (ft.auth_scope||0)+(ft.permission||0);
  if (permFails >= 2) out.push({category:'权限', evidence:`鉴权/权限类失败 ${permFails} 次（auth_scope ${ft.auth_scope||0}+permission ${ft.permission||0}）${s.failed_bash_commands.length?'；失败命令 top：'+s.failed_bash_commands.slice(0,3).map(x=>x[0]+'('+x[1]+')').join('、'):''}`, advice:'集中补一次 scope / 开发者后台配权限；反复缺 scope 说明权限清单没维护'});
  const resFails = (ft.not_found||0)+(ft.timeout||0);
  if (resFails >= 2) out.push({category:'资源', evidence:`找不到文件/超时 ${resFails} 次（not_found ${ft.not_found||0}+timeout ${ft.timeout||0}）`, advice:'检查测试环境/库连接/文件路径是否在 CLAUDE.md 写死；本地缺资源登记替代路径'});
  if ((ft.syntax||0)+(ft.runtime||0) >= 3) out.push({category:'流程', evidence:`命令语法/运行时错误 ${(ft.syntax||0)+(ft.runtime||0)} 次${s.failed_bash_commands.length?'；失败命令：'+s.failed_bash_commands.slice(0,4).map(x=>x[0]).join('、'):''}`, advice:'高频命令固化成 skill 或写进 CLAUDE.md 命令清单；分支/提交规范写进记忆'});
  if (beh.rule_making.count >= 3) out.push({category:'规则', evidence:`口头定规矩 ${beh.rule_making.count} 次（跨 ${beh.rule_making.sessions} 会话），关键词：${beh.rule_making.keywords.slice(0,4).map(x=>x[0]).join('/')||'—'}`, advice:'反复重申说明没进 CLAUDE.md——把高频规矩抽成条目写死'});
  if (s.repeated_prompts.length >= 2) out.push({category:'知识', evidence:`${s.repeated_prompts.length} 类跨会话重复提问，最高 ${s.repeated_prompts[0].count} 次（关键词：${s.repeated_prompts[0].keywords.slice(0,4).join('/')||'—'}）`, advice:'答案没沉淀——写进记忆/CLAUDE.md，让下次直接命中'});
  if (s.repeated_reads.length >= 2) out.push({category:'知识', evidence:`跨会话重复读取 ${s.repeated_reads.length} 类，如 \`${s.repeated_reads[0].file}\`（${s.repeated_reads[0].count} 次）`, advice:'反复读说明结构没记进记忆——把文件结构/关键符号摘要写进 CLAUDE.md'});
  if (beh.corrective.count >= 3) out.push({category:'对齐', evidence:`纠正理解偏差 ${beh.corrective.count} 次（跨 ${beh.corrective.sessions} 会话），关键词：${beh.corrective.keywords.slice(0,4).map(x=>x[0]).join('/')||'—'}`, advice:'Claude 反复理解偏 → 检查 CLAUDE.md 指令是否模糊、任务是否拆太粗致上下文过载'});
  else if (beh.angry.count >= 3) out.push({category:'对齐', evidence:`批评/不满 ${beh.angry.count} 次（跨 ${beh.angry.sessions} 会话），关键词：${beh.angry.keywords.slice(0,4).map(x=>x[0]).join('/')||'—'}`, advice:'产出质量不稳——定位哪类任务反复出错，针对性加 CLAUDE.md 守卫'});
  if (s.thinking_ratio >= 0.55) out.push({category:'上下文', evidence:`thinking 占比 ${s.thinking_ratio}（偏高），总输入 token ${s.tokens.total_input.toLocaleString()}`, advice:'大量 token 花在推理而非产出——搜索/全量编译丢子智能体，任务拆小'});
  if (s.consecutive_fail.total >= 5) out.push({category:'止损', evidence:`连续失败事件 ${s.consecutive_fail.total} 处（同名工具连续失败≥2次）${s.consecutive_fail.by_tool.length?'，top：'+s.consecutive_fail.by_tool.slice(0,3).map(x=>x[0]+'('+x[1]+')').join('、'):''}`, advice:'违反"连续2次失败必须停"——在 CLAUDE.md 加止损规则，失败即取证而非换参数重试'});
  return out;
}

// ---------- markdown ----------
function toMarkdown(s) {
  const L = [];
  L.push('# AI 使用卡点摘要');
  L.push('');
  L.push(`- Skill版本：${s.skill_version}`);
  L.push(`- 用户：\`${s.user}\``);
  L.push(`- 生成时间：${s.generated_at}`);
  if (s.window_since || s.window_until) L.push(`- 统计窗口：${s.window_since || '不限'} → ${s.window_until || '现在'}`);
  else L.push(`- 回溯窗口：最近 ${s.window_days} 天`);
  L.push(`- 数据源：${s.sources.clients.join('、')}；Codex 子智能体：${s.sources.include_subagents ? '包含' : '不包含'}`);
  L.push('');
  const sec = s.sessions;
  L.push('## 一、会话概览');
  L.push('');
  L.push('| 指标 | 值 |'); L.push('|---|---|');
  L.push(`| 会话数 | ${sec.count} |`);
  L.push(`| 总记录数 | ${sec.total_turns} |`);
  L.push(`| 平均每会话记录 | ${sec.avg_turns} |`);
  L.push(`| 时间跨度 | ${sec.span_start} → ${sec.span_end} |`);
  for (const [client,count] of Object.entries(sec.by_client || {})) L.push(`| ${client} 会话 | ${count} |`);
  if (sec.by_project.length) { L.push(''); L.push('**项目分布（cwd basename，可删）**：'); for (const [k,v] of sec.by_project) L.push(`- \`${k}\` — ${v}`); }
  if (sec.by_branch.length) { L.push(''); L.push('**Git 分支分布**：'); for (const [k,v] of sec.by_branch) L.push(`- \`${k}\` — ${v}`); }
  L.push('');
  L.push('## 二、工具使用分布');
  L.push('');
  L.push('| 工具 | 调用次数 |'); L.push('|---|---|');
  for (const [k,v] of s.tool_usage) L.push(`| ${k} | ${v} |`);
  if (s.codex_nested_tools.length) {
    L.push(''); L.push('**Codex `functions.exec` 内层工具（从调用代码识别）**：');
    for (const [k,v] of s.codex_nested_tools) L.push(`- \`${k}\` — ${v}`);
  }
  L.push('');
  L.push('## 三、Bash 命令分布（反复在跑什么）');
  L.push('');
  if (!s.bash_commands.length) L.push('（无 Bash 调用）');
  else { L.push('| 命令 | 次数 |'); L.push('|---|---|'); for (const [k,v] of s.bash_commands) L.push(`| \`${k}\` | ${v} |`); }
  L.push('');
  L.push('## 四、工具失败统计（仅计数与分类，无错误原文）');
  L.push('');
  if (!s.tool_failures.length && !s.api_errors) L.push('（未检测到明显工具错误）');
  else {
    L.push('| 工具 | 失败次数 | 总调用 | 失败率 |'); L.push('|---|---|---|---|');
    for (const [name,cnt] of s.tool_failures) { const total=(s.tool_usage.find(x=>x[0]===name)||[])[1]||0; L.push(`| ${name} | ${cnt} | ${total} | ${total?(cnt/total).toFixed(3):'-'} |`); }
    if (s.api_errors) L.push(`| (API错误) | ${s.api_errors} | - | - |`);
    L.push(''); L.push('**失败类型全局分布**：'); for (const [ec,n] of s.fail_type_global) L.push(`- \`${ec}\` — ${n}`);
    L.push(''); L.push(`**连续失败事件**（同会话同名工具连续失败≥2次）：共 ${s.consecutive_fail.total} 处`);
    for (const [tool,n] of s.consecutive_fail.by_tool) L.push(`  - \`${tool}\` — ${n} 处`);
  }
  L.push('');
  L.push('## 五、失败的 Bash 命令 top（具体什么命令报错）');
  L.push('');
  if (!s.failed_bash_commands.length) L.push('（未检测到失败命令）');
  else { L.push('| 命令 | 失败次数 |'); L.push('|---|---|'); for (const [k,v] of s.failed_bash_commands) L.push(`| \`${k}\` | ${v} |`); }
  L.push('');
  L.push('## 六、Token 与上下文');
  L.push('');
  const t=s.tokens;
  L.push(`- 总输入 token：${t.total_input.toLocaleString()}`);
  L.push(`- 总输出 token：${t.total_output.toLocaleString()}`);
  L.push(`- Codex reasoning token：${(t.total_reasoning || 0).toLocaleString()}`);
  L.push(`- 平均每会话输入：${t.avg_input.toLocaleString()}`);
  L.push(`- 平均每会话输出：${t.avg_output.toLocaleString()}`);
  L.push(`- Claude thinking 占比（字符级）：${s.thinking_ratio}`);
  L.push('');
  L.push('## 七、不同模型的执行效率代理指标');
  L.push('');
  L.push('只比较单一真实模型会话，并按客户端分组。耗时为日志记录的活跃执行时间；工具、token 与轮次只反映本地轨迹。缺少统一的任务成功和质量标签，因此不生成综合排名。');
  L.push('');
  const me = s.model_efficiency.by_client_model_execution;
  if (!me.length) L.push('（没有可比较的单模型会话）');
  else {
    L.push('| 客户端 | 模型 | 执行轮次 | 会话 | 项目 | 耗时覆盖 | 中位活跃秒 | 中位工具调用 | 工具失败率 | 中位纠正/不满 | 中位总token | 样本 |');
    L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const x of me) L.push(`| ${x.client} | ${x.model} | ${x.executions} | ${x.sessions} | ${x.projects} | ${x.duration_coverage} | ${x.median_active_seconds ?? '-'} | ${x.median_tool_calls ?? '-'} | ${x.tool_failure_rate ?? '-'} | ${x.median_interventions ?? '-'} | ${x.median_tokens_total ?? '-'} | ${x.sample_status} |`);
  }
  const excluded = s.model_efficiency.mixed_or_unknown_sessions.length;
  if (excluded) { L.push(''); L.push(`混合模型或无真实模型信息的会话 ${excluded} 个，已排除出默认比较。`); }
  const comparableProjectCount = s.model_efficiency.project_model_coverage.filter(x=>x.comparable).length;
  L.push(''); L.push(`同一客户端内至少有两个模型覆盖的项目范围：${comparableProjectCount} 个。即使项目相同，任务难度和使用日期仍可能不同。`);
  if (s.model_efficiency.by_client_project_model_execution.length) {
    L.push(''); L.push('同项目切片的完整结果在 JSON 的 `model_efficiency.by_client_project_model_execution`。');
  }
  L.push('');
  L.push('## 八、响应等待与基础设施异常');
  L.push('');
  L.push('总耗时、首 token 和工具 duration 采用日志中的显式字段。工具 duration 的语义与覆盖不一致，不从总耗时中相减。');
  L.push('');
  const rl=s.response_latency;
  L.push('| 客户端 | 模型 | 执行轮次 | 总耗时覆盖 | TTFT覆盖 | 工具duration覆盖 | 中位总耗时ms | 中位TTFT ms | 中位工具duration ms | 显式基础设施错误 |');
  L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for(const x of rl.by_client_model)L.push(`| ${x.client} | ${x.model} | ${x.executions} | ${x.duration_coverage} | ${x.ttft_coverage} | ${x.tool_duration_coverage} | ${round(x.median_end_to_end_ms,0)??'-'} | ${round(x.median_ttft_ms,0)??'-'} | ${round(x.median_observed_tool_ms,0)??'-'} | ${x.infrastructure_errors} |`);
  L.push('');L.push(`显式基础设施/API异常 ${rl.infrastructure_errors.total} 个：${rl.infrastructure_errors.by_type.map(x=>`\`${x[0]}\` ${x[1]}`).join('、')||'无'}。`);
  L.push('');L.push('自动重试没有统一计数字段；报告不根据长耗时或相邻请求推断重试。');
  L.push('');
  L.push('## 九、用户纠正、知识复用与重复走弯路');
  L.push('');
  const ca=s.correction_analysis;
  L.push(`识别到 ${ca.events.length} 个真实用户纠正事件。事件只保留类别、模型、项目、关键词和纠正前轨迹，不保存用户原话。`);
  const rr=ca.reminder_and_rework;
  L.push(`这些提醒直接触发 ${rr.rework_executions} 个返工轮次，占全部 ${rr.total_executions} 个执行轮次的 ${(rr.rework_execution_rate*100).toFixed(2)}%。返工轮次累计活跃时间 ${round(rr.rework_active_duration_ms/60000,1)} 分钟。`);
  L.push('');
  if (!ca.by_type.length) L.push('（未识别到明确纠正事件）');
  else {
    L.push('| 纠正类型 | 事件 | 会话 | 项目 | 跨会话重现 |'); L.push('|---|---:|---:|---:|---|');
    for (const x of ca.by_type) L.push(`| ${x.type} | ${x.count} | ${x.sessions} | ${x.projects} | ${x.repeated?'是':'否'} |`);
  }
  if (ca.repeated_patterns.length) {
    L.push(''); L.push('**跨会话重现的纠正模式**：');
    for (const x of ca.repeated_patterns) L.push(`- ${x.types.join(' + ')}：${x.count} 次，跨 ${x.sessions} 个会话、${x.projects} 个项目`);
  }
  L.push('');
  L.push(`纠正发生前读取过知识或规则载体的事件：${ca.knowledge_read_before_correction.events} 个。该结果只能证明读取行为，不能证明文件中已经包含正确答案。`);
  if (ca.knowledge_read_before_correction.files.length) L.push(`涉及文件：${ca.knowledge_read_before_correction.files.slice(0,8).map(x=>`\`${x[0]}\`(${x[1]})`).join('、')}`);
  L.push('');
  L.push('完整事件与纠正前工具轨迹见 JSON 的 `correction_analysis.events`。');
  L.push('');
  L.push('## 十、停止信号');
  L.push('');
  L.push(`- "？"停止信号：${s.qmark_stops.count} 次（跨 ${s.qmark_stops.sessions} 个会话）`);
  L.push('');
  L.push('## 十一、行为信号（宽口径关键词，仅作补充）');
  L.push('');
  const beh=s.behavior;
  L.push('| 行为类别 | 次数 | 会话数 | 关键词标签 |'); L.push('|---|---|---|---|');
  for (const [label,b] of [['批评/不满',beh.angry],['纠正/理解偏差',beh.corrective],['定规矩/固化指令',beh.rule_making]]) {
    const kw=b.keywords.length?b.keywords.slice(0,5).map(x=>'`'+x[0]+'`').join(' '):'—';
    L.push(`| ${label} | ${b.count} | ${b.sessions} | ${kw} |`);
  }
  L.push('');
  L.push('> 这些是关键词命中，仅用于筛选待复核会话；不能直接归因于模型、规则文件或用户。');
  L.push('');
  L.push('## 十二、跨会话重复提问（关键词，不含原话）');
  L.push('');
  if (!s.repeated_prompts.length) L.push('（未检测到高频重复提问）');
  else for (const c of s.repeated_prompts) L.push(`- 重复 ${c.count} 次，${c.sessions} 会话；关键词：${c.keywords.length?c.keywords.map(x=>'`'+x+'`').join(' / '):'（无显著词）'}`);
  L.push('');
  L.push('## 十三、重复读取文件（仅 basename，≥3 次）');
  L.push('');
  if (!s.repeated_reads.length) L.push('（未检测到）');
  else for (const r of s.repeated_reads) L.push(`- \`${r.file}\` — ${r.count} 次，跨 ${r.sessions} 会话`);
  L.push('');
  L.push('## 十四、重复编辑文件（仅 basename，≥3 次）');
  L.push('');
  if (!s.repeated_edits.length) L.push('（未检测到）');
  else for (const r of s.repeated_edits) L.push(`- \`${r.file}\` — ${r.count} 次，跨 ${r.sessions} 会话`);
  L.push('');
  L.push('## 十五、高频搜索关键词（Grep/Glob，≥3 次）');
  L.push('');
  if (!s.search_keywords.length) L.push('（未检测到）');
  else for (const [k,v] of s.search_keywords) L.push(`- \`${k}\` — ${v}`);
  L.push('');
  L.push('## 十六、任务主题词（从 aiTitle 提取，不含完整标题）');
  L.push('');
  if (!s.task_title_keywords.length) L.push('（无 aiTitle）');
  else for (const [k,v] of s.task_title_keywords) L.push(`- \`${k}\` — ${v}`);
  L.push('');
  L.push('## 十七、per-session 摘要（按会话，无损，共 ' + (s.sessions_list ? s.sessions_list.length : 0) + ' 条）');
  L.push('');
  L.push('完整 per-session 数据在 JSON 文件中。这里只列每个会话的简表（按结束时间倒序，前 15 条）：');
  L.push('');
  L.push('| 会话 | 客户端 | 项目 | 分支 | 轮次 | 工具失败 | 连续失败 | ？停止 | 批评/纠正/定规矩 |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const sa of (s.sessions_list || []).slice(0, 15)) {
    const bf = sa.tool_failures.reduce((n,x) => n + x[1], 0);
    L.push(`| ${sa.session} | ${sa.client} | ${sa.cwd||sa.dir||'-'} | ${sa.branch||'-'} | ${sa.turns} | ${bf} | ${sa.consecutive_fails} | ${sa.qmark} | ${sa.behavior.angry}/${sa.behavior.corrective}/${sa.behavior.rule_making} |`);
  }
  L.push('');
  L.push(renderCandidates(s.prompt_improvement));
  L.push('---');
  L.push('');
  L.push('**隐私说明**：不含用户原话、工具错误原文、完整文件路径、密钥。仅统计计数、命令首词、文件 basename、行为关键词。JSON 含 per-session 的 AI 生成标题（用于汇总者定位会话主题）——如觉敏感可在 JSON 中删 title 字段。');
  L.push('');
  L.push('**说明**：本 md 仅为人读概览。完整聚合与 per-session 数据在同名 `.json` 文件中，用于后续抽样复核。');
  L.push('');
  return L.join('\n');
}

// ---------- 执行 ----------
try {
  const s = analyze();
  s.skill_version = '2.1';
  s.prompt_improvement = buildCandidates(s);
  const md = toMarkdown(s);
  const jsonPath = OUT_FILE + '.json';
  const mdPath = OUT_FILE + '.md';
  fs.writeFileSync(jsonPath, JSON.stringify(s, null, 2), 'utf8');
  fs.writeFileSync(mdPath, md, 'utf8');
  process.stdout.write(md);
  process.stderr.write(`\n[done] 已写入两个文件：\n  ${jsonPath}  ← 完整无损数据，把这个发给汇总者\n  ${mdPath}  ← 人读概览\n`);
} catch (e) {
  console.error(`[err] ${e.message}`); console.error(e.stack); process.exit(1);
}

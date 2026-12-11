'use strict';

const REFERENCE = 'https://tigertech.feishu.cn/wiki/HKsPw5yUIiYkFOk45ZtcK2VYndg';
const CATEGORIES = {
  mechanical: '可机械执行', countable: '可计数约束',
  task_judgment: '任务判断', writing_style: '文风要求',
};
const LABELS = {
  historical_context: '历史口径遗漏', wrong_target: '目标理解错误',
  scope_drift: '范围发散', incomplete_delivery: '交付未完成',
  process_violation: '流程违规', factual_or_metric: '事实或指标错误',
  communication_style: '回答方式或文风问题', generic_correction: '其他明确纠正',
};

const RECIPES = [
  { id: 'retry-stop', category: 'countable', types: [], priority: 1,
    title: '连续失败后停止重试并核对根因',
    reason: '连续失败值得复核是否在缺少新证据时反复重试；先定位具体失败序列，不能仅凭计数断言违反规则。',
    expected_effect: '减少无新证据的重复命令和无效工具开销。',
    steps: ['定位重复失败的操作及错误类型。', '检查现有规则是否已有同类止损条件。', '补齐触发条件、停止动作及取得新证据后恢复执行的条件。'],
    validation: ['比较同客户端的连续失败次数/会话。', '抽样检查停止后是否核对了前提，而非直接放弃任务。'],
    reference_effect: '个人观察：连续失败由每会话3.50降至1.43；不能承诺本地同等降幅。' },
  { id: 'delivery', category: 'task_judgment', types: ['incomplete_delivery'], priority: 1,
    title: '按请求类型明确完成条件',
    reason: '交付未完成事件需要核对用户要求与实际产物的差异，并把缺项转成可核验完成条件。',
    expected_effect: '减少交付缺项和用户催促继续完成的返工。',
    steps: ['复核任务要求、已授权操作和漏交内容。', '为答案、方案、排查、修改分别定义实际完成信号。', '结束前核对已完成项及确实无法继续的缺项，不扩大原任务。'],
    validation: ['比较交付未完成直接返工轮次/全部执行轮次。', '抽样核对产物是否满足原始完成条件。'],
    reference_effect: '个人观察：交付未完成由每会话0.50降至0.03；不是受控因果实验。' },
  { id: 'operation-check', category: 'mechanical', types: ['process_violation'], priority: 1,
    title: '把具体流程约束写成操作与验证步骤',
    reason: '流程违规有多种原因；应从具体事件选出可机械核对的步骤，不能把所有流程问题归因于缺少回读。',
    expected_effect: '提高操作完成声明的可信度，减少静默失败和重复解释。',
    steps: ['识别实际遗漏步骤及已有流程规则。', '规定该操作的前置检查、成功信号和必要回读。', '文件修改采用已读内容的局部替换，保留用户已有改动。'],
    validation: ['统计有实际验证的操作/需要验证的操作。', '复核验证是否成功以及结果与声明是否一致。'],
    reference_effect: '个人观察：82次验证动作，67个含push命令块中40个同块带验证；证明执行行为，不证明失败降幅。文档保护被评价有效但缺少前后计数。' },
  { id: 'task-state', category: 'task_judgment', types: ['historical_context', 'wrong_target', 'scope_drift'], priority: 2,
    title: '补强长任务的目标、口径与接续状态',
    reason: '目标理解、历史口径和范围发散需要区分初始理解错误与任务接续遗漏；通用提醒不能替代相关上下文。',
    expected_effect: '减少重复确认口径、处理错误对象和支线扩张。',
    steps: ['复核用户目标、操作对象及已经确认的口径。', '在已有任务记录中局部维护当前状态，不为简单问题强建文档。', '任务接续或转阶段时读取相关状态，检查下一动作是否推进原交付。'],
    validation: ['比较相关纠正直接返工率。', '复核任务是否继续处理用户点名的对象及层级。'],
    reference_effect: '个人观察：范围发散有所减少，但长任务仍出现目标理解错误；效果有限，需上下文管理配合。' },
  { id: 'evidence-metric', category: 'task_judgment', types: ['factual_or_metric'], priority: 2,
    title: '把事实判断与指标口径分开校验',
    reason: '取证行为不等于口径正确；需要定位实际错误的分母、窗口、单位或证据使用。',
    expected_effect: '减少指标计算错误及用线索替代事实的结论。',
    steps: ['关联原始任务、结果和错误结论。', '计算前明确窗口、分母、单位及样本范围。', '用已授权材料和确定性计算校验；未核验事实保持未核验状态。'],
    validation: ['比较事实或指标纠正直接返工率。', '用已知结果样例核对计算和口径。'],
    reference_effect: '个人观察：取证意识改善后仍有事实或指标纠正；prompt只能约束过程。' },
  { id: 'answer-style', category: 'writing_style', types: ['communication_style'], priority: 3,
    title: '用任务相关正反例约束回答方式',
    reason: '回答方式问题应以具体纠正为依据，避免把单个模型或任务的偏好扩大为所有任务的禁令。',
    expected_effect: '减少无效展开和需要用户再次索要答案的交互。',
    steps: ['定位冗长、绕弯或文风不合要求的实例。', '给出同类任务的短正反例及必须保留的信息。', '有确定答案时先交付答案，后文只保留影响判断的依据。'],
    validation: ['复核是否第一段回答了问题。', '统计回答方式纠正，检查简化后是否丢失必要信息。'],
    reference_effect: '实例中“先给答案”执行不稳定；文风要求部分为N/A，不标为已验证有效。' },
];

function buildCandidates(report) {
  const events = report.correction_analysis?.events || [];
  const clients = report.sources?.clients || [...new Set(events.map(x => x.client))];
  const byClient = clients.map(client => {
    const local = events.filter(x => x.client === client);
    const sessions = (report.sessions_list || []).filter(x => x.client === client);
    const retrySessions = sessions.filter(x => x.consecutive_fails > 0);
    const consecutive = retrySessions.reduce((sum, x) => sum + x.consecutive_fails, 0);
    const mistakeTypes = Object.entries(LABELS).map(([type, label]) => {
      const matches = local.filter(x => (x.types || []).includes(type));
      return { type, label, count: matches.length, sessions: new Set(matches.map(x => x.session)).size,
        repeated: new Set(matches.map(x => x.session)).size >= 2,
        rework_executions: new Set(matches.map(x => x.followup_execution).filter(Boolean)).size };
    }).filter(x => x.count).sort((a, b) => b.count - a.count);
    const recommendations = RECIPES.flatMap(recipe => {
      const matches = local.filter(x => recipe.types.some(type => (x.types || []).includes(type)));
      if (recipe.id === 'retry-stop' ? !consecutive : !matches.length) return [];
      const refs = matches.map(x => ({ session: x.session, timestamp: x.timestamp, types: x.types }));
      const sessionCount = recipe.id === 'retry-stop' ? retrySessions.length : new Set(matches.map(x => x.session)).size;
      return [{ ...recipe, category_label: CATEGORIES[recipe.category], client,
        evidence: { source: recipe.id === 'retry-stop' ? 'sessions_list.consecutive_fails' : 'correction_analysis.events',
          count: recipe.id === 'retry-stop' ? consecutive : matches.length, sessions: sessionCount,
          repeated: sessionCount >= 2, event_refs: refs, review_required: true },
        status: 'candidate_requires_review', reference: REFERENCE }];
    }).sort((a, b) => a.priority - b.priority || Number(b.evidence.repeated) - Number(a.evidence.repeated) || b.evidence.count - a.evidence.count);
    return { client, mistake_types: mistakeTypes, recommendations,
      tool_failures: sessions.reduce((sum, x) => sum + (x.tool_failures || []).reduce((s, pair) => s + pair[1], 0), 0) };
  });
  return { version: '2.1', approval_required: true, categories: CATEGORIES, reference: REFERENCE, by_client: byClient,
    limitations: ['候选来自规则分类与失败信号，必须复核原始任务及现有规则后才能制定修改。',
      '只修改当前执行客户端的全局规则，不按历史客户端占比推断当前客户端。',
      '权限、网络、服务异常不能靠修改prompt解决；不自动修改环境或扩权。',
      '实例效果为外部个人观察，不是本机预期降幅或因果证明。'] };
}

function renderCandidates(data) {
  const lines = ['## 十八、2.1版：犯错类型与改进候选', '',
    '以下候选尚未修改全局规则。执行skill的agent需要复核实例，给出详细方案和具体diff，等待用户选择全部、部分或不接受。', ''];
  for (const group of data.by_client) {
    lines.push(`### ${group.client}`, '');
    lines.push(group.mistake_types.length ? group.mistake_types.map(x => `${x.label}：${x.count}次，${x.sessions}个会话${x.repeated ? '（跨会话重现）' : '（单会话线索）'}`).join('；') : '未识别到明确用户纠正事件。');
    lines.push('');
    for (const item of group.recommendations) {
      lines.push(`- **${item.title}**（${item.category_label}，优先级${item.priority}）：${item.reason}`,
        `  预期效果：${item.expected_effect} 参考效果：${item.reference_effect}`);
    }
    if (!group.recommendations.length) lines.push('无候选；不为填满分类而添加规则。');
    if (group.tool_failures) lines.push('', `工具失败信号${group.tool_failures}次：需先区分操作、权限和基础设施原因。`);
    lines.push('');
  }
  lines.push(`分类与效果参考：[实例文档](${REFERENCE})。详细执行流程见skill的references/prompt-improvement.md。`, '');
  return lines.join('\n');
}

module.exports = { buildCandidates, renderCandidates, CATEGORIES };

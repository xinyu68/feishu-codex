// Only commands people can send directly. Card actions carry their own task or request IDs.
type Section = { title: string; commands: [command: string, description: string][] };

export function commandSections(group: boolean): Section[] {
  const tasks: Section = {
    title: '任务与回复',
    commands: [
      ['/help', '查看命令和快捷操作'],
      ['/tasks', group ? '查看本群运行中和排队的任务' : '查看运行中的任务，找回待回答的问题'],
      ['/status', group ? '查看本群会话是否空闲' : '查看当前项目、会话和运行状态'],
      ['/result', group ? '取回本群最近的完整回复，不会重新执行' : '取回最近的完整回复，不会重新执行'],
      ['/stop', group ? '停止自己的任务或取消自己的排队' : '请求停止当前会话的任务'],
    ],
  };
  if (group) return [tasks, {
    title: '仅机器人管理员',
    commands: [
      ['/enable', '立即启用本群，允许当前及未来成员使用本机 Codex'],
      ['/disable', '立即停用本群，取消排队并请求停止任务'],
    ],
  }];
  return [tasks, {
    title: '项目与会话',
    commands: [
      ['/new', '下次提问开启新会话，旧任务继续运行'],
      ['/recent', '跨项目查找最近的会话'],
      ['/project', '选择本机项目'],
      ['/session', '切换当前项目的会话，也可用 /sessions'],
    ],
  }, {
    title: '模型与额度',
    commands: [
      ['/usage', '查看套餐余量'],
      ['/model', '切换当前会话的模型'],
      ['/effort', '调整当前会话的推理强度'],
      ['/more', '打开更多设置和快捷操作'],
    ],
  }];
}

export function formatCommandHelp(group: boolean): string {
  return commandSections(group).map(({ title, commands }) =>
    ['**' + title + '**', ...commands.map(([name, description]) => name + ' ' + description)].join('\n')
  ).join('\n\n');
}

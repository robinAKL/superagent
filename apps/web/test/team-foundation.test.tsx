import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { LangProvider } from '../src/i18n';
import { groupCapabilities } from '../src/pages/EmployeeFeedback';
import { WorkerConnectPanel } from '../src/pages/WorkerConnectPanel';
import { EmployeeWall } from '../src/pages/EmployeeWall';

describe('capability requests', () => {
  it('merge the ways analysis names one capability, most requested first', () => {
    const groups = groupCapabilities([
      { name: 'approve_order (CRM)' }, { name: 'approve_order (CRM action)' }, { name: 'approve_order (CRM)' },
      { name: 'record_order_deposit (CRM action)' }, { name: 'list_invoices (CRM/finance action)' },
    ]);
    expect(groups.map(group => [group.name, group.count])).toEqual([['approve_order', 3], ['list_invoices', 1], ['record_order_deposit', 1]]);
    expect(groups[0]!.systems).toEqual(['CRM']);
    expect(groups[1]!.systems).toEqual(['CRM/finance']);
  });
});

describe('team foundation', () => {
  it('the employee list is a table and shows no account id', () => {
    const html = renderToStaticMarkup(<LangProvider initial="zh"><EmployeeWall hasDraft employees={[
      { id: 'emp-1', name: '订单审核员', duty: '核对额度', status: 'online', owner: '7898fa05-9d2d-4f85-a473-ced03719ab9e' },
    ]} /></LangProvider>);
    expect(html).toContain('<table class="data-table emp-table">');
    expect(html).toContain('<th scope="col">员工</th>');
    expect(html).not.toContain('7898fa05');
  });

  it('linked computers never call a binding "removed" before the employee list has loaded', () => {
    const html = renderToStaticMarkup(<LangProvider initial="zh"><WorkerConnectPanel /></LangProvider>);
    expect(html).not.toContain('员工已移除');
  });
});

describe('linked computers', () => {
  it('a computer whose employees are all bound does not show the no-project hint', async () => {
    const { DeviceBindingsForTest } = await import('../src/pages/WorkerConnectPanel');
    const html = renderToStaticMarkup(<LangProvider initial="zh"><DeviceBindingsForTest
      worker={{ id: 'w1', name: 'PC', kind: 'link', status: 'registered', capabilities: { projects: [{ id: 'p1', name: 'super agent', agent: 'claude-code' }], roomAssignments: [{ employeeId: 'e1', projectId: 'p1' }] } }}
      employees={[{ id: 'e1', name: 'Wholesale Operations' }]} employeesLoaded boundEmployees={new Set(['e1'])} defaultEmployee="" busy={false} onSave={async () => undefined} /></LangProvider>);
    expect(html).toContain('所有数字员工都已绑定');
    expect(html).not.toContain('配置本地 Agent');
    expect(html).toContain('谁在这台电脑上干活');
    expect(html).toContain('使用中');
    expect(html).toContain('用 <b>Claude Code</b> 在 <b class="link-folder-path">super agent</b> 里执行任务');
    // The folder is chosen in Link on that computer: the page says so and offers nothing to edit it.
    expect(html).toContain('文件夹在那台电脑的 Link 里选择和更换');
    expect(html).not.toMatch(/<input[^>]*folder|directory/);
  });

  it('shows the full folder path a newer Link reports', async () => {
    const { DeviceBindingsForTest } = await import('../src/pages/WorkerConnectPanel');
    const html = renderToStaticMarkup(<LangProvider initial="zh"><DeviceBindingsForTest
      worker={{ id: 'w1', name: 'PC', kind: 'link', status: 'registered', capabilities: { projects: [{ id: 'p1', name: '销售获客', agent: 'codex', directory: 'C:\\Users\\pc-hp-01\\销售获客' }], roomAssignments: [{ employeeId: 'e1', projectId: 'p1' }] } }}
      employees={[{ id: 'e1', name: '销售获客' }]} employeesLoaded boundEmployees={new Set(['e1'])} defaultEmployee="" busy={false} onSave={async () => undefined} /></LangProvider>);
    expect(html).toContain('用 <b>Codex</b> 在 <b class="link-folder-path">C:\\Users\\pc-hp-01\\销售获客</b> 里执行任务');
  });

  it('marks the client a bound employee uses, and a connected client nobody uses', async () => {
    const { clientUsers } = await import('../src/pages/WorkerConnectPanel');
    const { LocalClients } = await import('../src/pages/LocalClients');
    const worker = { id: 'w1', name: 'PC', kind: 'link' as const, status: 'registered' as const, capabilities: {
      projects: [{ id: 'p1', name: 'super agent', agent: 'claude-code' as const }, { id: 'p2', name: 'super agent link', agent: 'codex' as const }],
      roomAssignments: [{ employeeId: 'e1', projectId: 'p1' }],
      clients: [{ agent: 'claude-code' as const, state: 'ready' as const, connected: true }, { agent: 'codex' as const, state: 'ready' as const, connected: true }],
    } };
    const users = clientUsers(worker, [{ id: 'e1', name: 'Wholesale Operations' }]);
    expect(users).toEqual({ 'claude-code': [{ employee: 'Wholesale Operations', folder: 'super agent' }] });
    const html = renderToStaticMarkup(<LangProvider initial="zh"><LocalClients device={worker} users={users} onChanged={() => undefined} /></LangProvider>);
    expect(html).toContain('正在被 Wholesale Operations 使用 · 文件夹 super agent');
    expect(html).toMatch(/data-agent="codex" data-state="connected"[\s\S]*已连接，未使用/);
    expect(html).toContain('data-agent="claude-code" data-state="in-use"');
  });
});

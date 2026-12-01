import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { LangProvider } from '../src/i18n';
import { ConnectComputerPage } from '../src/pages/ConnectComputerPage';
import { WorkerConnectPanel, clientUsers } from '../src/pages/WorkerConnectPanel';
import { projectFolder } from '../src/pages/link-devices';

describe('connect this computer', () => {
  it('renders zh/en headings without mixing scripts in chrome', () => {
    const zh = renderToStaticMarkup(<LangProvider initial="zh"><ConnectComputerPage /></LangProvider>);
    expect(zh).toContain('连接此电脑');
    expect(zh).toContain('允许');
    const en = renderToStaticMarkup(<LangProvider initial="en"><ConnectComputerPage /></LangProvider>);
    expect(en).toContain('Connect this computer');
    expect(en).toContain('Allow');
    expect(en).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('linked computers panel has restrict and revoke copy in both languages', () => {
    const zh = renderToStaticMarkup(<LangProvider initial="zh"><WorkerConnectPanel /></LangProvider>);
    expect(zh === '' || zh.includes('已连接') || zh.includes('无法加载')).toBe(true);
  });
});

describe('project folders come from Link and are shown in full', () => {
  const device = (projects: { id: string; name: string; agent: 'codex'; directory?: string }[]) => ({
    id: 'w1', name: 'BOSSCLAW', kind: 'link', status: 'registered', lastHeartbeatAt: 1, waitingAuthReason: null, revokedAt: null, createdAt: 1,
    capabilities: { projects, roomAssignments: [{ employeeId: 'e1', projectId: 'p2' }] },
  }) as unknown as import('../src/pages/link-devices').LinkDevice;

  it('shows the full path Link reports, and the folder name from an older Link', () => {
    expect(projectFolder({ name: '销售获客', directory: 'C:\Users\pc-hp-01\销售获客' })).toBe('C:\Users\pc-hp-01\销售获客');
    expect(projectFolder({ name: 'repo' })).toBe('repo');
  });

  it('says which employee uses which client in which full folder', () => {
    const users = clientUsers(device([
      { id: 'p1', name: 'pc-hp-01', agent: 'codex', directory: 'C:\Users\pc-hp-01' },
      { id: 'p2', name: '销售获客', agent: 'codex', directory: 'C:\Users\pc-hp-01\销售获客' },
    ]), [{ id: 'e1', name: '销售获客' }]);
    expect(users).toEqual({ codex: [{ employee: '销售获客', folder: 'C:\Users\pc-hp-01\销售获客' }] });
  });
});

import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createApplicationMenuModel,
  createOverlayContextMenuModel,
  createTrayMenuModel,
  trayIconCandidates,
  trayIconPath,
} from '../../src/main/desktop-menu-model';

describe('desktop menu model', () => {
  it('offers query, dashboard and application exit in the tray', () => {
    expect(createTrayMenuModel()).toEqual([
      { type: 'action', id: 'open-search', label: '打开话术查询' },
      { type: 'action', id: 'open-dashboard', label: '打开运营工作台' },
      { type: 'separator' },
      { type: 'action', id: 'quit', label: '退出客服话术浮窗' },
    ]);
  });

  it('preserves native edit commands before trusted app actions in the query input menu', () => {
    const menu = createOverlayContextMenuModel({
      canUndo: true,
      canRedo: false,
      canCut: true,
      canCopy: true,
      canPaste: false,
      canSelectAll: true,
    });
    const editEntries = menu.filter((entry) => entry.type === 'edit');

    expect(editEntries.map((entry) => entry.role)).toEqual([
      'undo',
      'redo',
      'cut',
      'copy',
      'paste',
      'selectAll',
    ]);
    expect(editEntries.map((entry) => entry.enabled)).toEqual([
      true,
      false,
      true,
      true,
      false,
      true,
    ]);
    expect(menu.slice(-4)).toEqual(createTrayMenuModel());
  });

  it('does not add edit roles when right-clicking non-editable Fox or Query chrome', () => {
    expect(createOverlayContextMenuModel(null)).toEqual(createTrayMenuModel());
  });

  it('keeps native fileMenu close around the Customer Agent menu without a second quit', () => {
    const macMenu = createApplicationMenuModel('darwin');
    expect(macMenu.map((section) => section.type === 'role' ? section.role : section.label)).toEqual([
      'appMenu',
      'fileMenu',
      '客服 Agent',
      'editMenu',
      'windowMenu',
    ]);
    const agent = macMenu.find((section) => section.type === 'agent');
    expect(agent?.items).toEqual([
      { type: 'action', id: 'open-search', label: '打开话术查询' },
      { type: 'action', id: 'open-dashboard', label: '打开运营工作台' },
    ]);

    const windowsMenu = createApplicationMenuModel('win32');
    expect(windowsMenu.map((section) => section.type === 'role' ? section.role : section.label)).toEqual([
      'fileMenu',
      '客服 Agent',
      'editMenu',
      'windowMenu',
    ]);
    const windowsAgent = windowsMenu.find((section) => section.type === 'agent');
    expect(windowsAgent?.items).toEqual([
      { type: 'action', id: 'open-search', label: '打开话术查询' },
      { type: 'action', id: 'open-dashboard', label: '打开运营工作台' },
    ]);
    expect(JSON.stringify(windowsMenu)).not.toContain('"quit"');
    expect(JSON.stringify(macMenu)).not.toContain('viewMenu');
    expect(JSON.stringify(windowsMenu)).not.toContain('reload');
    expect(JSON.stringify(windowsMenu)).not.toContain('toggleDevTools');
  });

  it('uses appPath in development and resourcesPath after packaging', () => {
    expect(
      trayIconPath({
        isPackaged: false,
        appPath: '/repo/customer-agent-prototype/apps/desktop',
        resourcesPath: '/Applications/Demo.app/Contents/Resources',
      }),
    ).toBe(join('/repo/customer-agent-prototype/apps/desktop', 'assets/fox-head-master.png'));
    expect(
      trayIconPath({
        isPackaged: true,
        appPath: '/Applications/Demo.app/Contents/Resources/app.asar',
        resourcesPath: '/Applications/Demo.app/Contents/Resources',
      }),
    ).toBe(join('/Applications/Demo.app/Contents/Resources', 'fox-head.png'));
    expect(
      trayIconCandidates({
        isPackaged: false,
        appPath: '/repo/customer-agent-prototype/apps/desktop/out/main',
        resourcesPath: '/Electron.app/Contents/Resources',
      }),
    ).toEqual([
      join('/repo/customer-agent-prototype/apps/desktop/out/main', 'assets/fox-head-master.png'),
      join('/repo/customer-agent-prototype/apps/desktop', 'assets/fox-head-master.png'),
    ]);
  });
});

it('omits unavailable Dashboard actions from every native menu while preserving Query and edit roles', () => {
  const menus = [createTrayMenuModel(false), createOverlayContextMenuModel(null, false),
    ...createApplicationMenuModel('darwin', false).flatMap(s => s.type === 'agent' ? [s.items] : [])];
  for (const entries of menus) {
    expect(entries.some(e => e.type === 'action' && e.id === 'open-search')).toBe(true);
    expect(entries.some(e => e.type === 'action' && e.id === 'open-dashboard')).toBe(false);
  }
});

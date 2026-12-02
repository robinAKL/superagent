import { useEffect, useState } from 'react';
import { api } from '../api';
import { useT, type Dict } from '../i18n';

/**
 * Where a computer keeps the groups' work: Link's workspace root, and the folder it made for each group its
 * employees work in (group tasks run there; the company room's run in the employee's own project folder). Reported
 * by Link; the web only shows them.
 */
const TEXT = {
  en: { root: 'Group folders under', none: 'A folder for each group is made here when its first task arrives.', group: 'Group' },
  zh: { root: '群目录位于', none: '群里的第一个任务到达时，会在这里为它建一个目录。', group: '群' },
} satisfies Dict<string>;

export interface WorkspaceCapabilities {
  workspaceRoot?: string;
  groupFolders?: Array<{ roomId: string; directory: string }>;
}

let roomNames: Promise<Map<string, string>> | null = null;
function names(): Promise<Map<string, string>> {
  roomNames ??= api<{ rooms?: Array<{ id: string; name: string }> }>('/api/v1/room/rooms')
    .then(({ body }) => new Map((body.rooms ?? []).map((room) => [room.id, room.name])), () => new Map());
  return roomNames;
}

export function WorkspaceFolders({ capabilities }: { capabilities: WorkspaceCapabilities }) {
  const t = useT(TEXT);
  const [groups, setGroups] = useState<Map<string, string>>(new Map());
  useEffect(() => { void names().then(setGroups); }, []);
  if (!capabilities.workspaceRoot) return null;
  const folders = capabilities.groupFolders ?? [];
  return (
    <div className="workspace-folders" data-workspace-root={capabilities.workspaceRoot}>
      <p className="helper">{t('root')} <b className="link-folder-path">{capabilities.workspaceRoot}</b></p>
      {folders.length ? (
        <ul className="workspace-folder-list">
          {folders.map((folder) => (
            <li key={folder.roomId}>
              <span>{groups.get(folder.roomId) ?? `${t('group')} ${folder.roomId}`}</span>
              <small className="link-folder-path">{folder.directory}</small>
            </li>
          ))}
        </ul>
      ) : <p className="helper">{t('none')}</p>}
    </div>
  );
}

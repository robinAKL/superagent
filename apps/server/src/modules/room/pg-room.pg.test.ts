import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { PgClaimStore } from './claims.js';
import { loadRoomRows, saveRoomRows } from './pg-room.js';
import { CommandRoom, type EmployeeRef } from './room.js';

const databaseUrl = process.env.DATABASE_URL;
const live = databaseUrl ? it : it.skip;

const SCHEMA = `t41_${randomUUID().replace(/-/g, '')}`;

const DDL = `
CREATE SCHEMA "${SCHEMA}";
CREATE TABLE "${SCHEMA}".room_messages (
  id text NOT NULL,
  seq integer NOT NULL,
  tenant_id text NOT NULL,
  room_id text NOT NULL,
  author text NOT NULL,
  body text NOT NULL,
  client_message_id text NOT NULL,
  mentions jsonb NOT NULL,
  task_ids jsonb NOT NULL,
  kind text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, room_id, client_message_id)
);
CREATE TABLE "${SCHEMA}".room_tasks (
  id text NOT NULL,
  tenant_id text NOT NULL,
  room_id text NOT NULL,
  project_id text,
  message_id text NOT NULL,
  assignee_user_id text NOT NULL,
  employee_id text NOT NULL,
  title text NOT NULL,
  status text NOT NULL,
  waiting_reason text,
  context jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE "${SCHEMA}".room_members (
  tenant_id text NOT NULL,
  room_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (tenant_id, room_id, user_id)
);
ALTER TABLE "${SCHEMA}".room_messages ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "${SCHEMA}".room_messages ADD COLUMN sent_at timestamptz;
-- migration 0037 (messages Super Agent is still reading, answered after a restart)
ALTER TABLE "${SCHEMA}".room_messages ADD COLUMN awaiting jsonb;
CREATE TABLE "${SCHEMA}".rooms (
  tenant_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  purpose text NOT NULL DEFAULT '',
  employee_ids jsonb,
  member_user_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  -- migrations 0031 (milestones, MCP sources shared with the group) and 0032 (the group's folder on Link computers)
  milestones jsonb NOT NULL DEFAULT '[]'::jsonb,
  mcp_shares jsonb NOT NULL DEFAULT '[]'::jsonb,
  folder text,
  -- migration 0034 (one-to-one chats with a digital employee)
  direct_employee_id text,
  -- migration 0038 (the group's discussions)
  topics jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (tenant_id, id)
);
`;

const employees: EmployeeRef[] = [
  { id: 'emp-sales', name: '销售员工', ownerUserId: 'user-sales', status: 'active', promptVersion: 2, modelTier: 'default' },
];

async function withDatabase<T>(run: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  const admin = await pool.connect();
  try {
    await admin.query(DDL);
    return await run(pool);
  } finally {
    await admin.query('SET search_path TO public');
    await admin.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    admin.release();
    await pool.end();
  }
}

function bound(pool: pg.Pool) {
  return {
    async query<T>(sql: string, params: readonly unknown[]): Promise<{ rows: T[] }> {
      const client = await pool.connect();
      try {
        await client.query(`SET search_path TO "${SCHEMA}"`);
        const result = await client.query(sql, params as unknown[]);
        return { rows: result.rows as T[] };
      } finally {
        client.release();
      }
    },
  };
}

live('of many claims at the same moment exactly one stands, and the claim of a finished task passes to exactly one', async () => {
  await withDatabase(async (pool) => {
    // The table as the migration makes it, in this test's schema (its grant is for a role that may not exist here).
    const sql = readFileSync(new URL('../../../migrations/0038_room_board.sql', import.meta.url), 'utf8');
    const db = bound(pool);
    for (const part of sql.split(';').map((item) => item.replace(/^s*--.*$/gm, '').trim()).filter((item) => item && !item.startsWith('GRANT'))) await db.query(part, []);
    const wide = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    try {
      // Each server process has its own store, as during a deploy.
      const stores = Array.from({ length: 10 }, () => new PgClaimStore(bound(wide)));
      for (let round = 0; round < 10; round += 1) {
        const claim = (n: number) => ({ tenantId: 't', roomId: 'r', key: `object:file-${round}`, taskId: `task-${n}`, employeeId: `emp-${n}` });
        const first = await Promise.all(stores.map((store, n) => store.claim(claim(n))));
        const winner = first.findIndex((item) => item.granted);
        expect(first.filter((item) => item.granted)).toHaveLength(1);
        expect(new Set(first.map((item) => item.holder))).toEqual(new Set([`task-${winner}`]));
        expect((await stores[0]!.claim(claim(winner))).granted).toBe(true);
        const next = await Promise.all(stores.map((store, n) => (n === winner ? null : store.claim(claim(n), `task-${winner}`))));
        expect(next.filter((item) => item?.granted)).toHaveLength(1);
      }
      expect([...(await stores[0]!.objects('t', 'r')).values()].flat()).toHaveLength(10);
    } finally {
      await wide.end();
    }
  });
});

live('what the shared board keeps on tasks and groups survives a restart', async () => {
  await withDatabase(async (pool) => {
    const db = bound(pool);
    const people: EmployeeRef[] = [...employees, { id: 'emp-ops', name: '运营员工', ownerUserId: 'user-ops', status: 'active' }];
    const owner = { userId: 'user-owner', roles: ['owner' as const], projectScopes: [] };
    const service = new CommandRoom(people);
    const { tasks } = service.post({ roomId: 'room-1', tenantId: 't', authorUserId: 'user-owner', body: '分工', clientMessageId: 'b1', understood: { team: [
      { employeeId: 'emp-sales', work: '写初稿' }, { employeeId: 'emp-ops', work: '校对', after: 'emp-sales' },
    ] } });
    service.noteProgress(tasks![0]!, '一半', '收尾');
    service.noteExternal(tasks![0]!, '发布笔记', 'started');
    service.relate(tasks![1]!, tasks![0]!.id);
    service.supervise();
    service.startTopic({ roomId: 'room-1', tenantId: 't', viewer: owner, question: '标题用哪个？', participants: ['emp-sales', 'emp-ops'], clientMessageId: 'topic' });
    await saveRoomRows(db, service.snapshot(), 't');
    const restored = CommandRoom.restore(people, await loadRoomRows(db, 't'));
    const [one, two, turn] = restored.listTasks(owner);
    expect(one).toMatchObject({ progress: { text: '一半', next: '收尾' }, external: { what: '发布笔记', state: 'started' } });
    expect(two).toMatchObject({ after: one!.id, relatedTo: one!.id, block: { reason: '等 T-1 完成', who: 'system' } });
    expect(restored.listTopics(owner, 'room-1')).toEqual(service.listTopics(owner, 'room-1'));
    expect(turn!.topic).toEqual({ id: restored.listTopics(owner, 'room-1')[0]!.id, round: 1 });
  });
});

live('a message Super Agent was still reading survives a restart with who said it, and is let go once answered', async () => {
  await withDatabase(async (pool) => {
    const db = bound(pool);
    const service = new CommandRoom(employees);
    const posted = service.post({
      roomId: 'room-1', tenantId: 't', projectId: 'p1', authorUserId: 'user-owner', authorRoles: ['owner'], authorProjectScopes: ['p1'],
      body: '帮我整理询价草稿', clientMessageId: 'read-1', defer: true,
    });
    await saveRoomRows(db, service.snapshot(), 't');
    const restored = CommandRoom.restore(employees, await loadRoomRows(db, 't'));
    expect(restored.awaitingAnswers().map(({ message, input }) => [message.id, input.authorRoles, input.authorProjectScopes, input.projectId]))
      .toEqual([[posted.message.id, ['owner'], ['p1'], 'p1']]);
    restored.answerDeferred(posted.message.id, { employeeId: 'emp-sales', work: '整理询价草稿' });
    await saveRoomRows(db, restored.snapshot(), 't');
    expect(CommandRoom.restore(employees, await loadRoomRows(db, 't')).awaitingAnswers()).toEqual([]);
  });
});

live('a task saved before its computer was chosen keeps the project it is then given', async () => {
  await withDatabase(async (pool) => {
    const db = bound(pool);
    const service = new CommandRoom(employees);
    // The second task of a split is saved (with the first one's dispatch) before its own computer is chosen.
    const posted = service.post({ roomId: 'room-1', tenantId: 't', authorUserId: 'user-owner', body: '@销售员工 整理询价草稿', clientMessageId: 'late-1' });
    expect(posted.task!.projectId).toBeNull();
    await saveRoomRows(db, service.snapshot(), 't');
    posted.task!.projectId = 'project-of-its-computer';
    posted.task!.title = '整理询价草稿（改）';
    await saveRoomRows(db, service.snapshot(), 't');
    const owner = { userId: 'user-owner', roles: ['owner' as const], projectScopes: [] };
    const restored = CommandRoom.restore(employees, await loadRoomRows(db, 't')).listTasks(owner)[0]!;
    expect(restored).toMatchObject({ projectId: 'project-of-its-computer', title: '整理询价草稿（改）' });
  });
});

live('a restarted room reloads the conversation from Postgres and keeps the client-id dedup', async () => {
  await withDatabase(async (pool) => {
    const db = bound(pool);
    const service = new CommandRoom(employees);
    service.addMember('room-1', 'user-sales');
    const posted = service.post({
      roomId: 'room-1',
      tenantId: 't',
      projectId: 'p1',
      authorUserId: 'user-owner',
      body: '@销售员工 整理询价草稿',
      clientMessageId: 'c2',
    });
    service.report(posted.task!.id, 'user-sales', '询价草稿已整理', 'report-1');
    await saveRoomRows(db, service.snapshot(), 't');
    await saveRoomRows(db, service.snapshot(), 't');
    // a row written before migration 0006 has no kind; the room works it out on load
    await db.query(`UPDATE room_messages SET kind = NULL WHERE client_message_id = $1`, ['report-1']);

    const restored = CommandRoom.restore(employees, await loadRoomRows(db, 't'));
    const owner = { userId: 'user-owner', roles: ['owner' as const], projectScopes: [] };
    const messages = restored.eventsAfter('room-1', 0, owner);
    expect(messages.map((message) => message.body)).toEqual(['@销售员工 整理询价草稿', '询价草稿已整理']);
    expect(messages.map((message) => message.kind)).toEqual(['message', 'report']);
    expect(restored.listTasks(owner)).toHaveLength(1);
    expect(restored.listTasks(owner)[0]).toMatchObject({
      status: 'completed',
      title: '整理询价草稿',
      createdByUserId: 'user-owner',
      followupTo: null,
      approval: 'none',
      reviewedByUserId: null,
      promptSnapshot: { employeeId: 'emp-sales', promptVersion: 2, modelTier: 'default' },
    });
    // the completed result and a follow-up survive the next restart too
    const followup = restored.post({ roomId: 'room-1', tenantId: 't', authorUserId: 'user-owner', body: '请补充交期', clientMessageId: 'c3', followupTo: posted.task!.id });
    await saveRoomRows(db, restored.snapshot(), 't');
    const second = CommandRoom.restore(employees, await loadRoomRows(db, 't'));
    expect(second.listTasks(owner).find((task) => task.id === posted.task!.id)).toMatchObject({ status: 'completed', reviewedByUserId: null });
    expect(second.listTasks(owner).find((task) => task.id === followup.task!.id)).toMatchObject({ followupTo: posted.task!.id, projectId: 'p1' });
    const again = restored.post({
      roomId: 'room-1',
      tenantId: 't',
      projectId: 'p1',
      authorUserId: 'user-owner',
      body: '@销售员工 整理询价草稿',
      clientMessageId: 'c2',
    });
    expect(again.duplicate).toBe(true);
    expect(restored.eventsAfter('room-1', 0, owner).filter((message) => message.clientMessageId === 'c2')).toHaveLength(1);
  });
});

live('a one-to-one chat with a digital employee survives a restart, still out of the group list', async () => {
  await withDatabase(async (pool) => {
    const db = bound(pool);
    const service = new CommandRoom(employees);
    const me = { userId: 'user-me', roles: ['employee' as const], projectScopes: [] };
    const chat = service.openDirect(me, 'emp-sales');
    const posted = service.post({ roomId: chat.id, tenantId: 't', authorUserId: me.userId, authorRoles: me.roles, body: '整理本周询价', clientMessageId: 'd1' });
    expect(posted.task?.employeeId).toBe('emp-sales');
    await saveRoomRows(db, service.snapshot(), 't');

    const restored = CommandRoom.restore(employees, await loadRoomRows(db, 't'));
    expect(restored.roomInfo(chat.id)?.direct).toEqual({ employeeId: 'emp-sales' });
    expect(restored.directChats(me).get('emp-sales')?.id).toBe(chat.id);
    expect(restored.listRooms(me).map((room) => room.id)).toEqual(['room-1']);
    expect(restored.openDirect(me, 'emp-sales').id).toBe(chat.id);
    expect(restored.eventsAfter(chat.id, 0, me).map((message) => message.body)).toEqual(['整理本周询价']);
  });
});

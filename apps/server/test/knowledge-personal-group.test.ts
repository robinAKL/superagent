import type { UserContext } from '@superagent/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { knowledgeHooks, type KnowledgeReader } from '../src/modules/knowledge/domain.js';
import { MemoryKnowledgeRepository } from '../src/modules/knowledge/repository.js';
import { KnowledgeService } from '../src/modules/knowledge/service.js';

/**
 * P5: everyone has their own knowledge, and every group has its own. Personal knowledge is read by its owner and the
 * digital employees they answer for; a group's by the people and the digital employees in the group.
 */
const tenantId = 'kb-t';
const member = (userId: string, roles: UserContext['roles'] = ['employee']): UserContext => ({ tenantId, userId, roles, projectScopes: [] });
const alice = member('alice'), bob = member('bob'), carol = member('carol'), boss = member('boss', ['owner']);

// alice and bob are in room-2; carol is in no group; the owner is in every group.
const groups: Record<string, string[]> = { alice: ['room-1', 'room-2'], bob: ['room-1', 'room-2'], carol: ['room-1'], boss: ['room-1', 'room-2'] };
const saved = { ...knowledgeHooks };
afterEach(() => { Object.assign(knowledgeHooks, saved); });
function useGroups() {
  knowledgeHooks.roomsOf = (ctx) => groups[ctx.userId] ?? [];
  knowledgeHooks.inRoom = (ctx, roomId) => (groups[ctx.userId] ?? []).includes(roomId);
}

const titles = async (service: KnowledgeService, reader: KnowledgeReader, q: string) => (await service.search(reader, q)).hits.map((hit) => `${hit.title}:${hit.scope}`).sort();

describe('personal and group knowledge', () => {
  it('any member adds to their own knowledge; only they (and their employees) find it', async () => {
    useGroups();
    const service = new KnowledgeService({ repo: new MemoryKnowledgeRepository() });
    await service.uploadLocal(alice, { name: 'alice-notes.md', text: '报价规则：老客户九五折。' });
    expect(await titles(service, alice, '报价')).toEqual(['alice-notes.md:personal']);
    expect(await titles(service, bob, '报价')).toEqual([]);
    expect(await titles(service, boss, '报价')).toEqual([]); // an owner does not read someone's personal notes
    // alice's digital employee reads as alice, inside its group.
    expect(await titles(service, { ...alice, knowledgeRooms: ['room-2'] }, '报价')).toEqual(['alice-notes.md:personal']);
    const library = await service.library(alice);
    expect(library).toMatchObject({ scope: 'personal', items: [{ title: 'alice-notes.md', addedBy: 'alice', canRemove: true }] });
  });

  it('a group\'s knowledge is read by the people in it and by digital employees working in it', async () => {
    useGroups();
    const service = new KnowledgeService({ repo: new MemoryKnowledgeRepository() });
    await service.uploadLocal(alice, { name: 'spec.md', text: '官网首页：导航最多五项。', roomId: 'room-2' });
    expect(await titles(service, bob, '导航')).toEqual(['spec.md:group']);
    expect(await titles(service, boss, '导航')).toEqual(['spec.md:group']);
    expect(await titles(service, carol, '导航')).toEqual([]);
    // carol's employee working in room-2 reads it; working elsewhere it does not.
    expect(await titles(service, { ...carol, knowledgeRooms: ['room-2'] }, '导航')).toEqual(['spec.md:group']);
    expect(await titles(service, { ...carol, knowledgeRooms: ['room-1'] }, '导航')).toEqual([]);
    expect((await service.library(bob, 'room-2')).items.map((item) => [item.title, item.canRemove])).toEqual([['spec.md', false]]);
    await expect(service.library(carol, 'room-2')).rejects.toMatchObject({ code: 'room_denied' });
  });

  it('only people in a group add to its knowledge; the uploader or a manager takes a file out', async () => {
    useGroups();
    const service = new KnowledgeService({ repo: new MemoryKnowledgeRepository() });
    await expect(service.uploadLocal(carol, { name: 'x.md', text: '内容', roomId: 'room-2' })).rejects.toMatchObject({ code: 'room_denied' });
    await service.uploadLocal(alice, { name: 'plan.md', text: '里程碑：月底上线。', roomId: 'room-2' });
    const [item] = (await service.library(alice, 'room-2')).items;
    await expect(service.removeLocal(bob, item!.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(service.removeLocal(carol, item!.id)).rejects.toMatchObject({ code: 'not_found' });
    await service.removeLocal(alice, item!.id);
    expect(await titles(service, bob, '里程碑')).toEqual([]);
    expect((await service.library(alice, 'room-2')).items).toEqual([]);
  });

  it('personal and group knowledge are apart: the same file name in both is two documents', async () => {
    useGroups();
    const service = new KnowledgeService({ repo: new MemoryKnowledgeRepository() });
    await service.uploadLocal(alice, { name: 'notes.md', text: '私人：预算上限十万。' });
    await service.uploadLocal(alice, { name: 'notes.md', text: '群里：预算按季度报。', roomId: 'room-2' });
    expect(await titles(service, alice, '预算')).toEqual(['notes.md:group', 'notes.md:personal']);
    expect(await titles(service, bob, '预算')).toEqual(['notes.md:group']);
  });
});

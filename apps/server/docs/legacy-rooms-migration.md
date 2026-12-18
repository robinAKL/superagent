# Legacy command-room → v2 groups migration

Maps old SuperAgent command-room tables onto AgentRoom enterprise groups (refactor plan §4–§5, migration rev5). Schema DDL for the destination already landed in `0039`–`0043`. Partial unique index for legacy agent seats is `0044_v2_legacy_seat_indexes.sql` (auto-migrate safe).

**Data copy is NOT an auto-migration.** It lives in `apps/server/data-migrations/legacy_rooms_to_groups.sql` and runs only through `scripts/legacy-rooms-migrate.ts` with an explicit confirm flag. `fly.toml` boot `migrate.js` must never apply it.

## Old → new

| Old | New | Notes |
|---|---|---|
| `rooms` | `groups` | `group.id = room.id`; `legacy_room_id = room.id`. `kind = direct` when `direct_employee_id` set, else `project`. `mode = open`. `milestones` copied. |
| `rooms.member_user_ids` + `room_members` | `group_seats` (`kind=human`) | One seat per user; `role=manager` for `rooms.created_by`, else `member`. `user_id` set. |
| `rooms.employee_ids` + `employees` | `group_seats` (`kind=agent`) | `NULL` employee_ids = every employee in the tenant. `legacy_employee_id`, `owner_user_id`, `display_name=employees.name`, `adapter='codex'` default. |
| `room_messages` | `group_messages` | Same `seq` when positive; `author` → `author_seat_id` (human/agent seat). `super-agent` / empty → `NULL` (System). `attachments` jsonb kept as refs. |
| `room_tasks` | `group_tasks` | Status map below; `employee_id` → `owner_seat_id`; title; `done_when` from `context.doneWhen` if present. |
| `room_claims` | *(retained)* | Not copied; v2 board uses `group_task_events`. |
| `room_documents` / secrets | *(retained)* | Follow-up; attachment bytes stay in object storage / sealed tables. |

### Task status map

| `room_tasks.status` | `group_tasks.state` |
|---|---|
| `waiting`, `assigned` | `todo` |
| `running` | `in_progress` |
| `completed`, `reported` | `done` |
| `cancelled` | `cancelled` |
| other | `todo` |

## Brain / LLM deprecation (no DROP)

`COMMENT ON TABLE` marks as deprecated (platform brain removed; Agents hold model keys):

- `llm_budget`, `llm_config`, `llm_usage`, `model_capabilities`

Legacy `rooms` / `room_*` tables stay readable until a later cut-over removes the old room module.

## Backup & rollback

1. **Backup (required before apply):**  
   `npx tsx apps/server/scripts/legacy-rooms-migrate.ts --backup --url "$DATABASE_URL"`  
   Copies `rooms`, `room_members`, `room_messages`, `room_tasks`, `employees` into schema `legacy_backup_<timestamp>`.
2. **Apply (manual only):**  
   `npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url "$DATABASE_URL" --backup --apply --i-confirm-legacy-data-migrate`  
   Runs DDL migrate (indexes) then `data-migrations/legacy_rooms_to_groups.sql`. Without `--i-confirm-legacy-data-migrate`, `--apply` exits 2.
3. **Rollback (data only):** delete rows where `groups.legacy_room_id IS NOT NULL` (CASCADE seats/messages/tasks), then optionally restore from `legacy_backup_*`. Partial unique indexes from `0044` and `COMMENT ON TABLE` deprecations are **not** rolled back by that delete.
4. **Production:** do not run until Robin confirms. Dry-run only on a clone of real legacy data (e.g. `:5433`).

## Idempotency

- Groups: `ON CONFLICT DO NOTHING` / unique `(tenant_id, legacy_room_id)`.
- Seats: unique on human `user_id` (0039) and on `legacy_employee_id` (0044 partial index).
- Messages: unique `(tenant_id, group_id, client_message_id)`.
- Tasks: primary key `(tenant_id, group_id, id)` with `id = room_tasks.id`.
- Re-running produces zero new rows when already migrated.

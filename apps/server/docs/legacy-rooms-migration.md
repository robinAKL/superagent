# Legacy command-room → v2 groups migration

Maps old SuperAgent command-room tables onto AgentRoom enterprise groups (refactor plan §4–§5, migration rev5). Schema DDL for the destination already landed in `0039`–`0043`. This document and `0044_v2_legacy_rooms_migrate.sql` move **data**.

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
   `node apps/server/scripts/legacy-rooms-migrate.mjs --backup --url "$DATABASE_URL"`  
   Copies `rooms`, `room_members`, `room_messages`, `room_tasks`, `employees` into schema `legacy_backup_<timestamp>`.
2. **Apply:** same script with `--apply` (runs `0044` via `migrate()` if not applied, then data upserts if using the script’s JS path — preferred entry is the SQL migration through `npm run db:migrate`).
3. **Rollback (data only):** delete rows where `groups.legacy_room_id IS NOT NULL` (CASCADE seats/messages/tasks), then optionally restore from `legacy_backup_*`. Schema DDL is not rolled back.
4. **Production:** do not run until Robin confirms. Dry-run only on a clone (e.g. `:5433`).

## Idempotency

- Groups: `ON CONFLICT DO NOTHING` / unique `(tenant_id, legacy_room_id)`.
- Seats: unique on human `user_id` and on `legacy_employee_id` (partial indexes added in 0044).
- Messages: unique `(tenant_id, group_id, client_message_id)`.
- Tasks: primary key `(tenant_id, group_id, id)` with `id = room_tasks.id`.
- Re-running produces zero new rows when already migrated.

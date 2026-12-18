# Legacy command-room → v2 groups migration

Maps old SuperAgent command-room tables onto AgentRoom enterprise groups (refactor plan §4–§5, migration rev5). Schema DDL for the destination already landed in `0039`–`0043`. Partial unique index for legacy agent seats is `0044_v2_legacy_seat_indexes.sql` (auto-migrate safe).

**Data copy is NOT an auto-migration.** It lives in `apps/server/data-migrations/legacy_rooms_to_groups.sql` and runs only through `scripts/legacy-rooms-migrate.ts` with an explicit confirm flag. `fly.toml` boot `migrate.js` must never apply it.

## Old → new

| Old | New | Notes |
|---|---|---|
| `rooms` | `groups` | `group.id = room.id`; `legacy_room_id = room.id`. `kind = direct` when `direct_employee_id` set, else `project`. `mode = open`. `milestones` copied. `ON CONFLICT (tenant_id, id) DO NOTHING` — if a v2 group already occupies that id, the room is **not** migrated; spot-check prints `roomsNotMigrated`. |
| `rooms.member_user_ids` + `room_members` | `group_seats` (`kind=human`) | One seat per user; `role=manager` for `rooms.created_by`, else `member`. `user_id` set. |
| `rooms.employee_ids` + `employees` | `group_seats` (`kind=agent`) | `NULL` employee_ids = every employee in the tenant. `legacy_employee_id`, `owner_user_id`, `display_name=employees.name`, `adapter='codex'` default. |
| `room_messages` | `group_messages` | `seq > 0` kept; `seq <= 0` remapped to `max(positive seq)+rank` so the `(tenant,group,seq)` PK never collides. `author` → `author_seat_id` (human/agent seat). `super-agent` / empty → `NULL` (System). Worker `reply`/`report` rows store `author = assignee_user_id`; those resolve via `room_tasks.employee_id` → agent seat before the human `user_id` match. Re-attribution for already-migrated rows: `data-migrations/backfill_group_message_authors.sql`. |
| `room_messages.mentions` | `group_messages.mentions` | Legacy values were employee ids / user ids / display names. Each entry is mapped to a **seat id** (`legacy_employee_id`, `user_id`, or display-name match). Unmapped mentions are **dropped** (not copied as raw strings). |
| `room_tasks` | `group_tasks` | Status map below; `employee_id` → `owner_seat_id`; title; `done_when` from `context.doneWhen` if present. Timestamps come from `room_tasks.created_at` / `updated_at` (backfilled in the data SQL when those columns were missing — see below). |
| `room_claims` | *(retained)* | Not copied; v2 board uses `group_task_events`. |
| `room_documents` / secrets | *(retained)* | Follow-up; attachment bytes stay in object storage / sealed tables. |

### Task timestamps

Legacy `room_tasks` historically had **no** `created_at` / `updated_at`. The data SQL:

1. `ALTER TABLE room_tasks ADD COLUMN IF NOT EXISTS created_at/updated_at`
2. Backfills from linked `room_messages.sent_at` and `context.completedAt`
3. Copies those columns into `group_tasks` (not `now()`)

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

1. **Apply (manual only; backup on by default):**  
   `npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url "$DATABASE_URL" --apply --i-confirm-legacy-data-migrate`  
   Runs **only** `data-migrations/legacy_rooms_to_groups.sql` inside one transaction (does **not** call `migrate()`). Copies legacy tables into schema `legacy_backup_<timestamp>` unless `--no-backup` is passed. Without `--i-confirm-legacy-data-migrate`, `--apply` exits 2.
2. **Spot-check / counts (no write):**  
   `npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url "$DATABASE_URL" --spot-check`  
   Prints before counts, `seqNonPositive`, `roomsNotMigrated` (rooms whose id already exists in `groups` or otherwise skipped), and up to 3 migrated groups.
3. **Rollback (data only):** delete rows where `groups.legacy_room_id IS NOT NULL` (CASCADE seats/messages/tasks), then optionally restore from `legacy_backup_*`. Partial unique indexes from `0044` and `COMMENT ON TABLE` deprecations are **not** rolled back by that delete. The `room_tasks.created_at/updated_at` columns added by the data SQL also remain.
4. **Production:** do not run until Robin confirms. Dry-run only on a clone of real legacy data (e.g. `:5433`).

## Idempotency

- Groups: `ON CONFLICT DO NOTHING` / unique `(tenant_id, legacy_room_id)`.
- Seats: unique on human `user_id` (0039) and on `legacy_employee_id` (0044 partial index).
- Messages: unique `(tenant_id, group_id, client_message_id)`.
- Tasks: primary key `(tenant_id, group_id, id)` with `id = room_tasks.id`.
- Re-running produces zero new rows when already migrated.

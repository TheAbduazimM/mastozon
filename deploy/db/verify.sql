-- =============================================================================
-- MASTAZON — проверка схемы после установки (только чтение).
--   sudo -u postgres psql -d mastazon -f verify.sql
-- Ожидаемые значения:
--   server_version_num >= 180000 (PostgreSQL 18/19)
--   28 таблиц, 2 записи в schema_migrations, uuid_version = 7
-- =============================================================================

\echo '--- PostgreSQL ---'
SELECT version() AS server_version,
       current_setting('server_version_num')::int AS server_version_num,
       current_database() AS database,
       current_user AS user;

\echo '--- Таблицы (ожидается 28) ---'
SELECT count(*) AS table_count
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE';

SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name;

\echo '--- Индексы и триггеры ---'
SELECT count(*) AS index_count FROM pg_indexes WHERE schemaname = 'public';
SELECT count(*) AS user_triggers FROM pg_trigger WHERE NOT tgisinternal;

\echo '--- Миграции (ожидается 001 и 002) ---'
SELECT version, applied_at FROM schema_migrations ORDER BY version;

\echo '--- Проверка UUIDv7 (третья группа UUID должна начинаться с 7) ---'
SELECT uuidv7() AS sample_uuid,
       substring(uuidv7()::text, 15, 1) AS uuid_version;

\echo '--- Справочники ---'
SELECT (SELECT count(*) FROM genres) AS genres,
       (SELECT count(*) FROM tags) AS tags,
       (SELECT count(*) FROM studios) AS studios;

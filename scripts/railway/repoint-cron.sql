-- Re-point Supabase pg_cron jobs from the Lovable host to the new Railway address.
-- Not a migration: run it by hand once the Railway deploy answers on /healthz.
--
--   psql "$SUPABASE_DB_URL" -v new_origin='https://your-app.up.railway.app' -f scripts/railway/repoint-cron.sql
--
-- Without COMMIT at the end it only shows what would change, so the first run is a dry run:
-- read the list, then rerun with -v apply=1.

\if :{?new_origin}
\else
  \echo 'Set -v new_origin=https://your-app.up.railway.app'
  \quit
\endif

BEGIN;

CREATE TEMP TABLE _repoint ON COMMIT DROP AS
SELECT jobid,
       jobname,
       command AS old_command,
       regexp_replace(
         command,
         'https://(e-marq|project--fe3353ab-9ea3-4fcd-945e-8a76c46212c9)\.lovable\.app',
         rtrim(:'new_origin', '/'),
         'g'
       ) AS new_command
FROM cron.job
WHERE command ~ 'https://(e-marq|project--fe3353ab-9ea3-4fcd-945e-8a76c46212c9)\.lovable\.app';

SELECT jobid, jobname FROM _repoint ORDER BY jobname;

SELECT cron.alter_job(job_id := jobid, command := new_command) FROM _repoint;

\if :{?apply}
  COMMIT;
  \echo 'Cron jobs updated.'
\else
  ROLLBACK;
  \echo 'Dry run: nothing changed. Rerun with -v apply=1 to apply.'
\endif

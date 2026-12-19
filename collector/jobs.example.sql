-- Adapt this query to the monitored database. Emit one JSON object and nothing else.
-- During rollback coverage, add the old section as a sibling in jsonb_build_object.
SELECT jsonb_build_object('scheduled_jobs', jsonb_build_object(
  'failed', COALESCE((SELECT jsonb_agg(f) FROM (
      SELECT id, kind, schedule_id, source, requested_at, finished_at,
             left(error_message, 200) AS error_message
      FROM job_runs
      WHERE status = 'FAILED' AND requested_at > now() - interval '7 days'
      ORDER BY requested_at DESC LIMIT 50) f), '[]'::jsonb),
  'schedules', COALESCE((SELECT jsonb_agg(s) FROM (
      SELECT a.id, a.kind, a.name, a.recurrence, a.frequency, a.frequency_interval,
             a.frequency_time, a.starts_at,
             (SELECT max(e.requested_at) FROM job_runs e WHERE e.schedule_id = a.id) AS last_run_at,
             (SELECT e.status FROM job_runs e WHERE e.schedule_id = a.id
                ORDER BY e.requested_at DESC LIMIT 1) AS last_status
      FROM job_schedules a
      WHERE a.status = 'ACTIVE' AND a.deleted_at IS NULL
      ORDER BY a.name LIMIT 50) s), '[]'::jsonb),
  'now', now()));

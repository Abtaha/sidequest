ALTER TABLE "sq_profiles" ADD COLUMN "weekly_availability" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
-- Recover expired onboarding presets that were recorded twice, one week apart.
WITH legacy AS (
  SELECT a.user_id, a.start AT TIME ZONE 'Asia/Seoul' AS local_start,
         a."end" AT TIME ZONE 'Asia/Seoul' AS local_end
  FROM sq_availability a
  WHERE a."end" <= now()
    AND NOT EXISTS (
      SELECT 1 FROM sq_availability future
      WHERE future.user_id = a.user_id AND future."end" > now()
    )
    AND EXISTS (
      SELECT 1 FROM sq_scout_messages msg
      WHERE msg.user_id = a.user_id AND msg.role = 'user'
        AND msg.content LIKE 'My interests: %. Social preference: %. Usual budget preference: %.'
        AND (a.start AT TIME ZONE 'Asia/Seoul')::date
          - (msg.created_at AT TIME ZONE 'Asia/Seoul')::date BETWEEN 1 AND 14
    )
), recurring AS (
  SELECT DISTINCT a.user_id, extract(isodow FROM a.local_start)::int AS day,
         extract(hour FROM a.local_start)::int * 60 AS start_minute,
         extract(hour FROM a.local_end)::int * 60 AS end_minute
  FROM legacy a
  JOIN legacy b ON b.user_id = a.user_id
    AND b.local_start = a.local_start + interval '7 days'
    AND b.local_end = a.local_end + interval '7 days'
  WHERE a.local_start::date = a.local_end::date
    AND (
      (extract(isodow FROM a.local_start) <= 5 AND (a.local_start::time, a.local_end::time) IN (
        (time '09:00', time '12:00'), (time '12:00', time '18:00'), (time '18:00', time '22:00')
      ))
      OR
      (extract(isodow FROM a.local_start) >= 6 AND (a.local_start::time, a.local_end::time) = (time '09:00', time '22:00'))
    )
), schedules AS (
  SELECT user_id, jsonb_agg(
    jsonb_build_object('day', day, 'start', start_minute, 'end', end_minute)
    ORDER BY day, start_minute
  ) AS windows
  FROM recurring GROUP BY user_id
)
UPDATE sq_profiles p SET weekly_availability = schedules.windows
FROM schedules
WHERE p.user_id = schedules.user_id AND p.weekly_availability = '[]'::jsonb;

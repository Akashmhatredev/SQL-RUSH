-- ============================================================================
-- SQL Rush — Beginner Mode, part 3: admin access to lessons
-- ============================================================================
--
-- Normally a lesson opens when the one before it is complete, and a lesson's steps
-- are played in order. This file adds:
--
--   * Admins can open every lesson, and every step inside it, whatever their progress.
--   * Per-learner overrides, set from Admin → Users → Learning:
--       access 'unlocked'  the lesson opens even if the one before it isn't done
--       access 'locked'    the lesson stays closed, even for review
--       steps_open         the learner may jump between the lesson's steps in any order
--     A module ("stage") is changed by setting all of its lessons at once.
--   * A completed lesson can always be reviewed (unless an admin locked it).
--
--   admin_learn_state()       any learner's progress, in the same shape as learn_get_state()
--   admin_learn_set_access()  lock, unlock or reset lessons and their steps for a learner
--   admin_learn_overview()    learner counts per lesson and the most recent learners
--
-- Overrides never award XP: XP still needs the knowledge check, the challenge and the
-- lesson to be completed through learn_complete(). Safe to re-run.
-- ============================================================================

create table if not exists public.learn_access (
  user_id uuid not null references public.profiles (id) on delete cascade,
  lesson_id text not null references public.learn_lessons (id) on delete cascade,
  -- null: the normal rule (open once the lesson before it is complete)
  access text check (access in ('unlocked', 'locked')),
  steps_open boolean not null default false,
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (user_id, lesson_id),
  -- A row with nothing overridden is deleted instead.
  constraint learn_access_not_empty check (access is not null or steps_open)
);

comment on table public.learn_access is 'Admin overrides of Beginner Mode lesson access per learner: unlock or lock a lesson, or let its steps be played in any order.';

alter table public.learn_access enable row level security;
revoke all on public.learn_access from anon, authenticated;
grant select on public.learn_access to authenticated;

-- Learners see their own overrides (the roadmap shows them); admins see everyone's.
-- No write grants: only admin_learn_set_access() writes.
drop policy if exists "Learners read their own lesson access" on public.learn_access;
create policy "Learners read their own lesson access"
  on public.learn_access for select to authenticated
  using ((select auth.uid()) = user_id or (select public.is_admin()));

-- ----------------------------------------------------------------------------
-- Unlock rule (replaces the version in 20261127000001_beginner_mode.sql)
-- ----------------------------------------------------------------------------

-- May this learner open the lesson at this position? In order:
--   an admin                         always
--   locked by an admin               never: raises "An admin has locked this lesson."
--   unlocked by an admin             yes
--   already completed                yes (review)
--   the lesson before it is complete yes (or it's the first lesson)
-- learn_open_lesson() and learn_complete() call this and raise "Finish the previous
-- lesson…" when it returns false.
create or replace function private.learn_unlocked(p_user uuid, p_position smallint)
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_lesson text;
  v_access text;
begin
  if exists (select 1 from public.profiles where id = p_user and role = 'admin') then
    return true;
  end if;
  select id into v_lesson from public.learn_lessons where position = p_position;
  select access into v_access from public.learn_access where user_id = p_user and lesson_id = v_lesson;
  if v_access = 'locked' then
    raise exception 'An admin has locked this lesson.' using errcode = 'P0001';
  end if;
  if v_access = 'unlocked' then
    return true;
  end if;
  if exists (
    select 1 from public.learn_progress
    where user_id = p_user and lesson_id = v_lesson and status = 'completed'
  ) then
    return true;
  end if;
  return not exists (
    select 1
    from (
      select id from public.learn_lessons where position < p_position order by position desc limit 1
    ) prev
    where not exists (
      select 1 from public.learn_progress lp
      where lp.user_id = p_user and lp.lesson_id = prev.id and lp.status = 'completed'
    )
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- Learner state (shared by learn_get_state and admin_learn_state)
-- ----------------------------------------------------------------------------

-- Everything about one learner. Read-only: before the first lesson it returns zeros
-- without creating anything. p_tz null means the learner's stored time zone.
create or replace function private.learn_state(p_user uuid, p_tz text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  l public.learners;
  v_tz text;
  v_today date;
  a public.learn_activity;
begin
  select * into l from public.learners where user_id = p_user;
  v_tz := case
    when p_tz is not null and private.learn_tz(p_tz) = p_tz then p_tz
    when l.user_id is not null then l.time_zone
    else 'UTC'
  end;
  v_today := greatest(private.learn_today(v_tz), l.last_active_day);
  select * into a from public.learn_activity where user_id = p_user and day = v_today;

  return jsonb_build_object(
    'xp', coalesce(l.xp, 0),
    'lessonsCompleted', coalesce(l.lessons_completed, 0),
    'modulesCompleted', coalesce(l.modules_completed, 0),
    'streak', case when l.last_active_day is not null and v_today - l.last_active_day <= 1 then l.streak else 0 end,
    'bestStreak', coalesce(l.best_streak, 0),
    'lastActiveDay', l.last_active_day,
    'today', v_today,
    'timeZone', v_tz,
    'dailyGoal', coalesce(l.daily_goal, 1),
    'todayLessons', coalesce(cardinality(a.lesson_ids), 0),
    'goalMetToday', coalesce(a.goal_met, false),
    'lastLessonId', l.last_lesson_id,
    'lastCompletedLessonId', l.last_completed_lesson_id,
    'isAdmin', exists (select 1 from public.profiles where id = p_user and role = 'admin'),
    'access', coalesce((
      select jsonb_object_agg(x.lesson_id, jsonb_build_object(
          'access', x.access,
          'stepsOpen', x.steps_open,
          'updatedAt', x.updated_at
        ))
      from public.learn_access x
      where x.user_id = p_user
    ), '{}'::jsonb),
    'lessons', coalesce((
      select jsonb_object_agg(p.lesson_id, private.learn_progress_json(p))
      from public.learn_progress p
      where p.user_id = p_user
    ), '{}'::jsonb),
    'activity', coalesce((
      select jsonb_agg(jsonb_build_object(
          'day', d.day,
          'xp', d.xp,
          'lessons', cardinality(d.lesson_ids),
          'goalMet', d.goal_met
        ) order by d.day desc)
      from (
        select * from public.learn_activity where user_id = p_user order by day desc limit 60
      ) d
    ), '[]'::jsonb),
    'recentXp', coalesce((
      select jsonb_agg(jsonb_build_object('kind', e.kind, 'ref', e.ref, 'xp', e.xp, 'at', e.created_at)
          order by e.created_at desc, e.id desc)
      from (
        select * from public.learn_xp_events where user_id = p_user order by created_at desc, id desc limit 20
      ) e
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.learn_get_state(p_tz text default 'UTC')
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'Sign in to save your learning progress.' using errcode = '28000';
  end if;
  return private.learn_state(v_uid, p_tz);
end;
$$;

-- ----------------------------------------------------------------------------
-- Admin API
-- ----------------------------------------------------------------------------

create or replace function public.admin_learn_state(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.profiles where id = p_user) then
    raise exception 'User not found.' using errcode = 'P0002';
  end if;
  return private.learn_state(p_user, null);
end;
$$;

-- Changes access for one learner and a set of lessons (one lesson, a module, or all).
--   p_access      'unlocked', 'locked', 'default' (back to the normal rule) or null (leave as is)
--   p_steps_open  true (any order), false (in order) or null (leave as is)
-- Returns the learner's state afterwards.
create or replace function public.admin_learn_set_access(
  p_user uuid,
  p_lessons text[],
  p_access text default null,
  p_steps_open boolean default null
)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_admin uuid := (select auth.uid());
  v_lesson text;
  v_old_access text;
  v_old_steps boolean;
  v_new_access text;
  v_new_steps boolean;
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.profiles where id = p_user) then
    raise exception 'User not found.' using errcode = 'P0002';
  end if;
  if p_lessons is null or cardinality(p_lessons) = 0 or cardinality(p_lessons) > 100 then
    raise exception 'Pick at least one lesson.' using errcode = '22023';
  end if;
  select x into v_lesson
  from unnest(p_lessons) x
  where not exists (select 1 from public.learn_lessons ll where ll.id = x)
  limit 1;
  if found then
    raise exception 'Unknown lesson: %', coalesce(v_lesson, 'null') using errcode = 'P0002';
  end if;
  if p_access is not null and p_access not in ('unlocked', 'locked', 'default') then
    raise exception 'Access must be unlocked, locked or default.' using errcode = '22023';
  end if;
  if p_access is null and p_steps_open is null then
    raise exception 'Nothing to change.' using errcode = '22023';
  end if;

  for v_lesson in select distinct x from unnest(p_lessons) x loop
    v_old_access := null;
    v_old_steps := null;
    select access, steps_open into v_old_access, v_old_steps
      from public.learn_access where user_id = p_user and lesson_id = v_lesson;
    v_new_access := case
      when p_access is null then v_old_access
      when p_access = 'default' then null
      else p_access
    end;
    v_new_steps := coalesce(p_steps_open, v_old_steps, false);
    if v_new_access is null and not v_new_steps then
      delete from public.learn_access where user_id = p_user and lesson_id = v_lesson;
    else
      insert into public.learn_access (user_id, lesson_id, access, steps_open, updated_by)
      values (p_user, v_lesson, v_new_access, v_new_steps, v_admin)
      on conflict (user_id, lesson_id) do update set
        access = excluded.access,
        steps_open = excluded.steps_open,
        updated_by = excluded.updated_by,
        updated_at = now();
    end if;
  end loop;

  return private.learn_state(p_user, null);
end;
$$;

-- Course-wide numbers for Admin → Learning.
create or replace function public.admin_learn_overview()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'Admins only.' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'learners', (select count(*) from public.learners),
    'lessonsCompleted', (select count(*) from public.learn_progress where status = 'completed'),
    'overrides', (select count(*) from public.learn_access),
    'lessons', coalesce((
      select jsonb_object_agg(ll.id, jsonb_build_object(
          'started', (select count(*) from public.learn_progress lp where lp.lesson_id = ll.id),
          'completed', (
            select count(*) from public.learn_progress lp where lp.lesson_id = ll.id and lp.status = 'completed'
          ),
          'unlocked', (select count(*) from public.learn_access x where x.lesson_id = ll.id and x.access = 'unlocked'),
          'locked', (select count(*) from public.learn_access x where x.lesson_id = ll.id and x.access = 'locked')
        ))
      from public.learn_lessons ll
    ), '{}'::jsonb),
    'recent', coalesce((
      select jsonb_agg(jsonb_build_object(
          'userId', r.user_id,
          'username', r.username,
          'displayName', r.display_name,
          'avatarUrl', r.avatar_url,
          'xp', r.xp,
          'lessonsCompleted', r.lessons_completed,
          'streak', r.streak,
          'lastActiveDay', r.last_active_day,
          'updatedAt', r.updated_at
        ) order by r.updated_at desc)
      from (
        select l.user_id, p.username, p.display_name, p.avatar_url, l.xp, l.lessons_completed,
          case when l.last_active_day is not null
            and private.learn_today(l.time_zone) - l.last_active_day <= 1 then l.streak else 0 end as streak,
          l.last_active_day, l.updated_at
        from public.learners l
        join public.profiles p on p.id = l.user_id
        order by l.updated_at desc
        limit 25
      ) r
    ), '[]'::jsonb)
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- Function privileges
-- ----------------------------------------------------------------------------

revoke execute on all functions in schema private from public, anon, authenticated;

revoke execute on function public.learn_get_state(text) from public, anon;
revoke execute on function public.admin_learn_state(uuid) from public, anon;
revoke execute on function public.admin_learn_set_access(uuid, text[], text, boolean) from public, anon;
revoke execute on function public.admin_learn_overview() from public, anon;

grant execute on function public.learn_get_state(text) to authenticated;
grant execute on function public.admin_learn_state(uuid) to authenticated;
grant execute on function public.admin_learn_set_access(uuid, text[], text, boolean) to authenticated;
grant execute on function public.admin_learn_overview() to authenticated;

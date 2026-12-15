-- Word Versus: all objects are prefixed wv_ and live beside (not inside) existing tables.
create table if not exists public.wv_players (
  id uuid primary key default gen_random_uuid(),
  secret uuid not null unique default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);
create table if not exists public.wv_answers (
  id int generated always as identity primary key,
  word text not null unique
);
create table if not exists public.wv_rooms (
  code text primary key,
  round int not null default 1,
  answer text not null,
  finished boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.wv_members (
  room_code text not null references public.wv_rooms(code) on delete cascade,
  player_id uuid not null references public.wv_players(id) on delete cascade,
  joined_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  primary key (room_code, player_id)
);
create table if not exists public.wv_guesses (
  room_code text not null references public.wv_rooms(code) on delete cascade,
  round int not null,
  player_id uuid not null references public.wv_players(id) on delete cascade,
  idx int not null,
  word text not null,
  marks text not null,
  created_at timestamptz not null default now(),
  primary key (room_code, round, player_id, idx)
);
create table if not exists public.wv_results (
  room_code text not null,
  round int not null,
  player_id uuid not null references public.wv_players(id) on delete cascade,
  solved boolean not null,
  guesses int not null,
  answer text not null,
  finished_at timestamptz not null default now(),
  primary key (room_code, round, player_id)
);
create index if not exists wv_results_player_idx on public.wv_results(player_id);
create index if not exists wv_members_player_idx on public.wv_members(player_id);

-- Locked down: no policies, so the tables are reachable only through the functions below.
alter table public.wv_players enable row level security;
alter table public.wv_answers enable row level security;
alter table public.wv_rooms enable row level security;
alter table public.wv_members enable row level security;
alter table public.wv_guesses enable row level security;
alter table public.wv_results enable row level security;

-- Functions (dumped from the live database)
CREATE OR REPLACE FUNCTION public.wv_clean_name(p_name text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  select coalesce(nullif(left(btrim(regexp_replace(coalesce(p_name,''), '[[:cntrl:]<>]', '', 'g')), 16), ''), 'Player')
$function$
;

CREATE OR REPLACE FUNCTION public.wv_create_room(p_secret uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare pid uuid := wv_me(p_secret); v_code text; alphabet text := 'BCDFGHJKLMNPQRSTVWXZ'; i int;
begin
  loop
    v_code := '';
    for i in 1..5 loop
      v_code := v_code || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
    end loop;
    begin
      insert into wv_rooms(code, answer) values (v_code, wv_pick_answer(null));
      exit;
    exception when unique_violation then null;
    end;
  end loop;
  insert into wv_members(room_code, player_id) values (v_code, pid);
  return wv_state_json(pid, v_code);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_finish_check(p_code text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r wv_rooms; pending int; donecount int;
begin
  select * into r from wv_rooms where code = p_code for update;
  if not found or r.finished then return; end if;
  select count(*) filter (where not d.done and m.last_seen > now() - interval '150 seconds'),
         count(*) filter (where d.done)
    into pending, donecount
  from wv_members m
  cross join lateral (
    select (coalesce(bool_or(g.marks = 'ggggg'), false) or count(*) >= 6) as done
    from wv_guesses g
    where g.room_code = p_code and g.round = r.round and g.player_id = m.player_id
  ) d
  where m.room_code = p_code;
  if pending = 0 and donecount > 0 then
    insert into wv_results(room_code, round, player_id, solved, guesses, answer)
    select p_code, r.round, g.player_id, bool_or(g.marks = 'ggggg'), count(*), r.answer
    from wv_guesses g
    where g.room_code = p_code and g.round = r.round
    group by g.player_id
    having bool_or(g.marks = 'ggggg') or count(*) >= 6
    on conflict do nothing;
    update wv_rooms set finished = true, updated_at = now() where code = p_code;
  end if;
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_guess(p_secret uuid, p_code text, p_word text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare pid uuid := wv_me(p_secret); r wv_rooms; w text := lower(btrim(p_word)); my_n int; my_solved boolean;
begin
  if w !~ '^[a-z]{5}$' then raise exception 'bad word'; end if;
  select * into r from wv_rooms where code = p_code for update;
  if not found then raise exception 'room not found'; end if;
  if r.finished then raise exception 'round over'; end if;
  update wv_members set last_seen = now() where room_code = p_code and player_id = pid;
  if not found then raise exception 'not in room'; end if;
  select count(*), coalesce(bool_or(marks = 'ggggg'), false) into my_n, my_solved
  from wv_guesses where room_code = p_code and round = r.round and player_id = pid;
  if my_solved or my_n >= 6 then raise exception 'already done'; end if;
  if exists (
    select 1 from wv_members m
    where m.room_code = p_code and m.player_id <> pid
      and m.last_seen > now() - interval '150 seconds'
      and (select count(*) from wv_guesses g where g.room_code = p_code and g.round = r.round
             and g.player_id = m.player_id) < my_n
      and not exists (select 1 from wv_guesses g where g.room_code = p_code and g.round = r.round
             and g.player_id = m.player_id and g.marks = 'ggggg')
  ) then raise exception 'waiting'; end if;
  insert into wv_guesses(room_code, round, player_id, idx, word, marks)
  values (p_code, r.round, pid, my_n, w, wv_score(w, r.answer));
  perform wv_finish_check(p_code);
  return wv_state_json(pid, p_code);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_join(p_secret uuid, p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare pid uuid := wv_me(p_secret); v_code text := upper(btrim(p_code));
begin
  perform 1 from wv_rooms where code = v_code for update;
  if not found then raise exception 'room not found'; end if;
  if not exists (select 1 from wv_members where room_code = v_code and player_id = pid) then
    if (select count(*) from wv_members where room_code = v_code) >= 8 then
      raise exception 'room full';
    end if;
    insert into wv_members(room_code, player_id) values (v_code, pid);
  else
    update wv_members set last_seen = now() where room_code = v_code and player_id = pid;
  end if;
  return wv_state_json(pid, v_code);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_leave(p_secret uuid, p_code text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare pid uuid := wv_me(p_secret);
begin
  update wv_members set last_seen = now() - interval '140 seconds'
  where room_code = p_code and player_id = pid;
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_me(p_secret uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v uuid;
begin
  select id into v from wv_players where secret = p_secret;
  if v is null then raise exception 'unknown player'; end if;
  return v;
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_next(p_secret uuid, p_code text, p_round integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare pid uuid := wv_me(p_secret); r wv_rooms;
begin
  select * into r from wv_rooms where code = p_code for update;
  if not found then raise exception 'room not found'; end if;
  if not exists (select 1 from wv_members where room_code = p_code and player_id = pid) then
    raise exception 'not in room';
  end if;
  if r.round = p_round and r.finished then
    update wv_rooms set round = round + 1, answer = wv_pick_answer(r.answer), finished = false,
           updated_at = now() where code = p_code;
  end if;
  update wv_members set last_seen = now() where room_code = p_code and player_id = pid;
  return wv_state_json(pid, p_code);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_pick_answer(p_not text)
 RETURNS text
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select word from wv_answers where word is distinct from p_not order by random() limit 1
$function$
;

CREATE OR REPLACE FUNCTION public.wv_register(p_name text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare p wv_players;
begin
  insert into wv_players(name) values (wv_clean_name(p_name)) returning * into p;
  return jsonb_build_object('id', p.id, 'secret', p.secret, 'name', p.name);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_rename(p_secret uuid, p_name text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare p wv_players;
begin
  update wv_players set name = wv_clean_name(p_name) where secret = p_secret returning * into p;
  if not found then raise exception 'unknown player'; end if;
  return jsonb_build_object('id', p.id, 'name', p.name);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_score(guess text, answer text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
declare res text[] := array['x','x','x','x','x']; rem text := ''; i int; c text; p int;
begin
  for i in 1..5 loop
    if substr(guess,i,1) = substr(answer,i,1) then res[i] := 'g';
    else rem := rem || substr(answer,i,1); end if;
  end loop;
  for i in 1..5 loop
    if res[i] <> 'g' then
      c := substr(guess,i,1); p := position(c in rem);
      if p > 0 then res[i] := 'y'; rem := overlay(rem placing '' from p for 1); end if;
    end if;
  end loop;
  return array_to_string(res,'');
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_state(p_secret uuid, p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare pid uuid := wv_me(p_secret);
begin
  update wv_members set last_seen = now() where room_code = p_code and player_id = pid;
  if not found then raise exception 'not in room'; end if;
  perform wv_finish_check(p_code);
  return wv_state_json(pid, p_code);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_state_json(p_pid uuid, p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r wv_rooms; my_done boolean; my_n int; reveal boolean; players jsonb; hist jsonb; h2h jsonb;
begin
  select * into r from wv_rooms where code = p_code;
  if not found then raise exception 'room not found'; end if;
  select count(*), (coalesce(bool_or(marks = 'ggggg'), false) or count(*) >= 6) into my_n, my_done
  from wv_guesses where room_code = p_code and round = r.round and player_id = p_pid;
  reveal := my_done or r.finished;

  select coalesce(jsonb_agg(s.x order by s.joined_at), '[]'::jsonb) into players
  from (
    select m.joined_at, jsonb_build_object(
      'id', p.id, 'name', p.name,
      'online', m.last_seen > now() - interval '150 seconds',
      'count', (select count(*) from wv_guesses g where g.room_code = p_code and g.round = r.round
                 and g.player_id = m.player_id),
      'solved', exists(select 1 from wv_guesses g where g.room_code = p_code and g.round = r.round
                        and g.player_id = m.player_id and g.marks = 'ggggg'
                        and (reveal or m.player_id = p_pid or g.idx < my_n)),
      'guesses', coalesce((
        select jsonb_agg(jsonb_build_object('marks', g.marks,
                 'word', case when reveal or g.player_id = p_pid then g.word end) order by g.idx)
        from wv_guesses g
        where g.room_code = p_code and g.round = r.round and g.player_id = m.player_id
          and (reveal or m.player_id = p_pid or g.idx < my_n)), '[]'::jsonb)
    ) as x
    from wv_members m join wv_players p on p.id = m.player_id
    where m.room_code = p_code
  ) s;

  select coalesce(jsonb_object_agg(k, c), '{}'::jsonb) into hist
  from (select case when solved then guesses::text else 'x' end as k, count(*) as c
        from wv_results where player_id = p_pid group by 1) t;

  select coalesce(jsonb_object_agg(opp, jsonb_build_object('w', w, 'l', l, 't', t)), '{}'::jsonb) into h2h
  from (
    select b.player_id as opp,
      count(*) filter (where a.solved and (not b.solved or a.guesses < b.guesses)) as w,
      count(*) filter (where b.solved and (not a.solved or b.guesses < a.guesses)) as l,
      count(*) filter (where (a.solved and b.solved and a.guesses = b.guesses)
                          or (not a.solved and not b.solved)) as t
    from wv_results a
    join wv_results b on b.room_code = a.room_code and b.round = a.round and b.player_id <> a.player_id
    where a.player_id = p_pid
      and b.player_id in (select player_id from wv_members where room_code = p_code)
    group by b.player_id
  ) q;

  return jsonb_build_object('code', r.code, 'round', r.round, 'finished', r.finished,
    'answer', case when reveal then r.answer end, 'me', p_pid,
    'players', players, 'hist', hist, 'h2h', h2h);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_watch(p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r wv_rooms; players jsonb; tally jsonb; vis int;
begin
  select * into r from wv_rooms where code = upper(btrim(p_code));
  if not found then raise exception 'room not found'; end if;
  perform wv_finish_check(r.code);
  select * into r from wv_rooms where code = r.code;

  if r.finished then vis := 6;
  else
    select min(q.c) into vis from (
      select (select count(*) from wv_guesses g where g.room_code = r.code and g.round = r.round
                and g.player_id = m.player_id) as c,
             exists(select 1 from wv_guesses g where g.room_code = r.code and g.round = r.round
                and g.player_id = m.player_id and g.marks = 'ggggg') as s
      from wv_members m
      where m.room_code = r.code and m.last_seen > now() - interval '150 seconds'
    ) q where not q.s and q.c < 6;
    vis := coalesce(vis, 6);
  end if;

  select coalesce(jsonb_agg(s.x order by s.joined_at), '[]'::jsonb) into players
  from (
    select m.joined_at, jsonb_build_object(
      'id', p.id, 'name', p.name,
      'online', m.last_seen > now() - interval '150 seconds',
      'count', (select count(*) from wv_guesses g where g.room_code = r.code and g.round = r.round
                 and g.player_id = m.player_id),
      'solved', exists(select 1 from wv_guesses g where g.room_code = r.code and g.round = r.round
                        and g.player_id = m.player_id and g.marks = 'ggggg' and g.idx < vis),
      'guesses', coalesce((
        select jsonb_agg(jsonb_build_object('marks', g.marks, 'word', g.word) order by g.idx)
        from wv_guesses g
        where g.room_code = r.code and g.round = r.round and g.player_id = m.player_id
          and g.idx < vis), '[]'::jsonb)
    ) as x
    from wv_members m join wv_players p on p.id = m.player_id
    where m.room_code = r.code
  ) s;

  select coalesce(jsonb_object_agg(player_id, jsonb_build_object('w', w, 't', t, 'played', played)), '{}'::jsonb) into tally
  from (
    select a.player_id,
      count(*) filter (where a.solved and a.guesses = b.best and b.pc > 1 and b.nbest = 1) as w,
      count(*) filter (where b.pc > 1 and ((a.solved and a.guesses = b.best and b.nbest > 1) or b.best is null)) as t,
      count(*) as played
    from wv_results a
    join (
      select x.round, count(*) as pc, min(x.guesses) filter (where x.solved) as best,
             (select count(*) from wv_results y where y.room_code = r.code and y.round = x.round and y.solved
                and y.guesses = (select min(z.guesses) from wv_results z where z.room_code = r.code and z.round = x.round and z.solved)) as nbest
      from wv_results x where x.room_code = r.code group by x.round
    ) b on b.round = a.round
    where a.room_code = r.code
    group by a.player_id
  ) q;

  return jsonb_build_object('code', r.code, 'round', r.round, 'finished', r.finished,
    'answer', case when r.finished then r.answer end, 'players', players, 'tally', tally);
end $function$
;

CREATE OR REPLACE FUNCTION public.wv_whoami(p_secret uuid)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object('id', id, 'name', name) from wv_players where secret = p_secret
$function$
;

-- Only the public API is callable from the browser.
revoke execute on function public.wv_score(text,text), public.wv_me(uuid), public.wv_clean_name(text),
  public.wv_pick_answer(text), public.wv_finish_check(text), public.wv_state_json(uuid,text)
  from public, anon, authenticated;
grant execute on function public.wv_register(text), public.wv_whoami(uuid), public.wv_rename(uuid,text),
  public.wv_create_room(uuid), public.wv_join(uuid,text), public.wv_state(uuid,text),
  public.wv_leave(uuid,text), public.wv_guess(uuid,text,text), public.wv_next(uuid,text,int),
  public.wv_watch(text)
  to anon, authenticated;

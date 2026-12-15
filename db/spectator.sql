-- Spectator mode: read-only view of a room with every player's letters. Apply after schema.sql.
create or replace function public.wv_watch(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r wv_rooms; players jsonb; tally jsonb;
begin
  select * into r from wv_rooms where code = upper(btrim(p_code));
  if not found then raise exception 'room not found'; end if;
  perform wv_finish_check(r.code);
  select * into r from wv_rooms where code = r.code;

  select coalesce(jsonb_agg(s.x order by s.joined_at), '[]'::jsonb) into players
  from (
    select m.joined_at, jsonb_build_object(
      'id', p.id, 'name', p.name,
      'online', m.last_seen > now() - interval '150 seconds',
      'solved', exists(select 1 from wv_guesses g where g.room_code = r.code and g.round = r.round
                        and g.player_id = m.player_id and g.marks = 'ggggg'),
      'guesses', coalesce((
        select jsonb_agg(jsonb_build_object('marks', g.marks, 'word', g.word) order by g.idx)
        from wv_guesses g
        where g.room_code = r.code and g.round = r.round and g.player_id = m.player_id), '[]'::jsonb)
    ) as x
    from wv_members m join wv_players p on p.id = m.player_id
    where m.room_code = r.code
  ) s;

  -- per-player tally for this room: rounds won outright, tied, and played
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
end $$;
revoke execute on function public.wv_watch(text) from public;
grant execute on function public.wv_watch(text) to anon, authenticated;

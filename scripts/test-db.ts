/**
 * Database tests for the Supabase migrations, run in-process on PGlite (PostgreSQL in WASM).
 *
 *   npm run test:db
 *
 * A small shim recreates what Supabase provides (the auth schema, auth.uid(),
 * the anon/authenticated roles and their default grants), then every file in
 * supabase/migrations is applied and exercised:
 *
 *   - normalize_sql / normalize_text match lib/validation.ts on thousands of inputs
 *   - scoring matches lib/scoring.ts
 *   - sign-up creates a profile
 *   - RLS: players can't read answer keys, write scores or promote themselves
 *   - full classic / daily / endless / practice runs through the game RPCs
 *   - server-side timing, pause budget, leaderboards and admin functions
 *   - Beginner Mode: catalog parity with lib/learn, unlocks, XP once per activity,
 *     module bonus, daily goal, streaks in the learner's time zone and RLS
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { normalizeSql, normalizeText } from "../lib/validation";
import { questionTimer } from "../lib/config";
import { LEARN_BADGES, LESSONS, MODULES } from "../lib/learn/curriculum";
import { LEARN_XP, learnLevelFor } from "../lib/learn/rules";
import { scoreAnswer } from "../lib/scoring";
import { DIFFICULTIES, type Difficulty, type Question } from "../types/question";

type Row = Record<string, unknown>;

const db = new PGlite();
let passed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
  } else {
    failures.push(
      detail === undefined ? name : `${name}\n      ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
    );
    console.log(`  ✗ ${name}`);
  }
}

async function rows<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}
async function one<T = Row>(sql: string, params: unknown[] = []): Promise<T> {
  const r = await rows<T>(sql, params);
  if (!r.length) throw new Error(`No rows: ${sql}`);
  return r[0];
}

/** Run `fn` as a signed-in user (or anon when `userId` is null), like PostgREST does. */
async function as<T>(userId: string | null, fn: () => Promise<T>): Promise<T> {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId ?? ""]);
  await db.exec(`set role ${userId ? "authenticated" : "anon"}`);
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
  }
}

async function fails(fn: () => Promise<unknown>, pattern?: RegExp): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return pattern && !pattern.test(message) ? null : message;
  }
}

const rpc = async <T = Row>(fn: string, args: Record<string, unknown> = {}) => {
  const names = Object.keys(args);
  const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as result`;
  return (await one<{ result: T }>(sql, Object.values(args))).result;
};

// ---------------------------------------------------------------------------
// Supabase shim
// ---------------------------------------------------------------------------

async function bootstrap() {
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create role supabase_auth_admin nologin;

    create schema auth;
    create table auth.users (
      id uuid primary key default gen_random_uuid(),
      email text,
      raw_user_meta_data jsonb,
      raw_app_meta_data jsonb,
      email_confirmed_at timestamptz,
      created_at timestamptz default now(),
      last_sign_in_at timestamptz
    );
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated, supabase_auth_admin;
    grant execute on function auth.uid() to anon, authenticated;
    grant insert, select, update on auth.users to supabase_auth_admin;
    grant usage on schema public to anon, authenticated, service_role;

    -- Supabase's defaults: new public objects are fully granted to the API roles.
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

    create publication supabase_realtime;
  `);
}

async function migrate() {
  const dir = path.join(process.cwd(), "supabase", "migrations");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    await db.exec(readFileSync(path.join(dir, file), "utf8"));
    console.log(`  applied ${file}`);
  }
}

function loadBank(): Question[] {
  return DIFFICULTIES.flatMap((d) =>
    JSON.parse(readFileSync(path.join(process.cwd(), "data", "questions", `${d}.json`), "utf8")),
  );
}

/** OAuth sign-ups arrive confirmed; a magic-link request creates an unconfirmed user. */
async function createUser(email: string, meta: Row, provider = "github", confirmed = true): Promise<string> {
  await db.exec("set role supabase_auth_admin");
  try {
    const { id } = await one<{ id: string }>(
      "insert into auth.users (email, raw_user_meta_data, raw_app_meta_data, email_confirmed_at) values ($1, $2, $3, case when $4 then now() end) returning id",
      [email, meta, { provider }, confirmed],
    );
    return id;
  } finally {
    await db.exec("reset role");
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function testNormalizationParity(bank: Question[]) {
  console.log("\n▸ normalize_sql / normalize_text parity with lib/validation.ts");
  const inputs = new Set<string>();
  const variants = (sql: string) => [
    sql,
    sql.toUpperCase(),
    sql.toLowerCase(),
    sql.replace(/\s+/g, "\n   "),
    `${sql} -- trailing comment`,
    `/* leading\n comment */ ${sql}`,
    sql.replace(/'/g, '"'),
    sql.replace(/'/g, "’"),
    sql.replace(/ = /g, "="),
    sql.replace(/,/g, " , "),
    sql.replace(/\(/g, " ( ").replace(/\)/g, " ) "),
    sql.replace(/ JOIN /gi, " INNER JOIN "),
    sql.replace(/ LEFT JOIN /gi, " LEFT OUTER JOIN "),
    sql.replace(/ != /g, " <> "),
    `${sql};;`,
    `\`${sql}\``,
    sql.replace(/ AS /gi, " "),
    sql.replace(/ DESC/gi, " desc").replace(/ ORDER BY ([a-z_.]+)/gi, " ORDER BY $1 ASC"),
    `  \t${sql}\t\n`,
  ];
  for (const q of bank) {
    for (const sql of [q.answer, ...(q.alternatives ?? []), q.query ?? "", ...(q.options ?? [])]) {
      if (sql) for (const v of variants(sql)) inputs.add(v);
    }
  }
  const all = [...inputs];
  const got = await rows<{ v: string }>(
    "select public.normalize_sql(x) as v from unnest($1::text[]) with ordinality as t(x, i) order by i",
    [all],
  );
  let mismatches = 0;
  all.forEach((input, i) => {
    const expected = normalizeSql(input);
    if (got[i].v !== expected) {
      mismatches++;
      if (mismatches <= 5) check(`normalize_sql(${JSON.stringify(input)})`, false, { ts: expected, sql: got[i].v });
    }
  });
  check(`normalize_sql matches on ${all.length} inputs`, mismatches === 0, `${mismatches} mismatches`);

  const texts = bank.flatMap((q) => [...(q.options ?? []), q.answer, ` ${q.answer}\n\n `]);
  const gotText = await rows<{ v: string }>(
    "select public.normalize_text(x) as v from unnest($1::text[]) with ordinality as t(x, i) order by i",
    [texts],
  );
  const textMismatches = texts.filter((t, i) => gotText[i].v !== normalizeText(t)).length;
  check(`normalize_text matches on ${texts.length} inputs`, textMismatches === 0, `${textMismatches} mismatches`);
}

async function testSignup() {
  console.log("\n▸ sign-up trigger");
  const a = await createUser("ada@example.com", {
    user_name: "Ada-Lovelace",
    full_name: "Ada Lovelace",
    avatar_url: "https://avatars.example.com/ada.png",
  });
  const b = await createUser("ada.l@example.com", { user_name: "ada_lovelace", name: "Ada L" }, "google");
  const c = await createUser("x@example.com", { name: "张伟", picture: "http://insecure.example.com/p.png" }, "google");
  const pa = await one<Row>("select * from public.profiles where id = $1", [a]);
  const pb = await one<Row>("select * from public.profiles where id = $1", [b]);
  const pc = await one<Row>("select * from public.profiles where id = $1", [c]);
  check("GitHub username becomes the profile username", pa.username === "ada_lovelace", pa.username);
  check(
    "display name and avatar come from OAuth metadata",
    pa.display_name === "Ada Lovelace" && pa.avatar_url === "https://avatars.example.com/ada.png",
  );
  check("duplicate usernames get a numeric suffix", /^ada_lovelace_\d{4}$/.test(String(pb.username)), pb.username);
  check(
    "non-ASCII names fall back to the email prefix or 'player'",
    /^[a-z0-9_]{3,24}$/.test(String(pc.username)),
    pc.username,
  );
  check("non-https avatars are dropped instead of failing sign-up", pc.avatar_url === null);
  check("new players start as 'player' at level 1", pa.role === "player" && pa.level === 1 && pa.xp === 0);
  return { a, b, c };
}

async function testRls(users: { a: string; b: string }) {
  console.log("\n▸ row level security & grants");
  const { a, b } = users;

  const visible = await as(a, () => rows("select id from public.questions limit 5"));
  check("players cannot read the questions table (answer key)", visible.length === 0);
  const anonQuestions = await fails(() => as(null, () => rows("select id from public.questions")));
  check("anon has no access to questions at all", anonQuestions !== null);

  const profiles = await as(null, () => rows("select username, xp from public.profiles"));
  check("profiles are publicly readable (leaderboards)", profiles.length >= 2);

  await as(a, () => rows("update public.profiles set display_name = 'Countess' where id = $1", [a]));
  const updated = await one<Row>(
    "select display_name, updated_at > created_at as touched from public.profiles where id = $1",
    [a],
  );
  check("players can edit their own display name", updated.display_name === "Countess");
  check("updated_at trigger runs for players", updated.touched === true);

  const roleEscalation = await fails(() =>
    as(a, () => rows("update public.profiles set role = 'admin' where id = $1", [a])),
  );
  check("players cannot change their own role", roleEscalation !== null, "update succeeded");
  const xpEdit = await fails(() => as(a, () => rows("update public.profiles set xp = 999999 where id = $1", [a])));
  check("players cannot set their own XP", xpEdit !== null);

  await as(a, () => rows("update public.profiles set display_name = 'Hacked' where id = $1", [b]));
  const other = await one<Row>("select display_name from public.profiles where id = $1", [b]);
  check("players cannot edit other profiles", other.display_name !== "Hacked");

  const scoreInsert = await fails(() =>
    as(a, () =>
      rows(
        "insert into public.scores (user_id, session_id, mode, ranked, score, xp_earned, answered, correct, wrong, end_reason) values ($1, gen_random_uuid(), 'classic', true, 999999, 0, 1, 1, 0, 'complete')",
        [a],
      ),
    ),
  );
  check("players cannot insert scores directly", scoreInsert !== null);
  const sessionInsert = await fails(() =>
    as(a, () =>
      rows("insert into public.game_sessions (user_id, mode, difficulty, types) values ($1, 'classic', 'easy', '{}')", [
        a,
      ]),
    ),
  );
  check("players cannot create sessions directly", sessionInsert !== null);
  const achievementInsert = await fails(() =>
    as(a, () => rows("insert into public.user_achievements (user_id, achievement_id) values ($1, 'sql-master')", [a])),
  );
  check("players cannot award themselves achievements", achievementInsert !== null);
  const daily = await fails(() => as(a, () => rows("select * from public.daily_challenges")));
  check("daily challenge plans are not readable", daily !== null);

  const anonStart = await fails(() => as(null, () => rpc("start_game", { p_mode: "classic" })));
  check("anon cannot start games", anonStart !== null);
  const privateCall = await fails(() => as(a, () => rows("select private.finish_session(gen_random_uuid(), 'quit')")));
  check("private schema functions are not callable by players", privateCall !== null);
  const adminCall = await fails(() => as(a, () => rows("select * from public.admin_list_users()")), /Admins only/);
  check("admin functions reject players", adminCall !== null);
  const achievementEdit = await as(a, () => rows("update public.achievements set threshold = 1 returning id"));
  check("players cannot edit achievement definitions", achievementEdit.length === 0);
}

interface Payload {
  id: number;
  index: number;
  total: number | null;
  difficulty: Difficulty;
  type: Question["type"];
  options: string[];
  tokenPool: { key: string; text: string }[];
  hint: string | null;
  timer: number;
  secondsLeft: number | null;
  schemaTables: string[];
  [key: string]: unknown;
}

interface Result {
  correct: boolean;
  timedOut: boolean;
  points: number;
  xp: number;
  combo: number;
  timeBonus: number;
  basePoints: number;
  secondsLeft: number;
  streak: number;
  tierUp: boolean;
  gameOver: boolean;
  unlocked: { id: string }[];
  solution: { answer: string; tokens: string[] | null; explanation: string };
  state: { lives: number; score: number; tier: number; answered: number; pauseBudgetMs: number };
  summary: Row | null;
}

function rightAnswer(q: Question) {
  if (q.type === "write-sql" || q.type === "fix-query") return { kind: "text", value: q.answer.toLowerCase() };
  if (q.type === "drag-drop") return { kind: "order", value: q.tokens };
  return { kind: "choice", value: q.answer };
}
function wrongAnswer(q: Question) {
  if (q.type === "write-sql" || q.type === "fix-query") return { kind: "text", value: "SELECT 'nope'" };
  if (q.type === "drag-drop") return { kind: "order", value: [...(q.tokens ?? [])].reverse() };
  return { kind: "choice", value: (q.options ?? []).find((o) => o !== q.answer) ?? "x" };
}

async function testGameplay(users: { a: string; b: string }, bank: Map<number, Question>) {
  console.log("\n▸ classic run through the game RPCs");
  const { a, b } = users;

  const start = await as(a, () => rpc<Row>("start_game", { p_mode: "classic", p_difficulty: "easy", p_types: null }));
  check("classic run plans 15 questions", start.total === 15 && start.lives === 3, start);
  const sessionId = start.sessionId as string;

  const leak = await as(b, () => fails(() => rpc("next_question", { p_session_id: sessionId })));
  check("another player cannot draw questions from my run", leak !== null);

  let streak = 0;
  let totalPoints = 0;
  const unlocked: string[] = [];
  for (let i = 0; i < 15; i++) {
    const q = await as(a, () => rpc<Payload>("next_question", { p_session_id: sessionId }));
    if (i === 0) {
      const again = await as(a, () => rpc<Payload>("next_question", { p_session_id: sessionId }));
      check("reloading returns the question already in play", again.id === q.id);
      check("payload never includes the answer", !("answer" in q) && !("explanation" in q) && !("tokens" in q));
      check(
        "payload has the timer for its type and schema tables",
        q.timer === questionTimer(q.difficulty, q.type) && Array.isArray(q.schemaTables),
        q,
      );
      check("hints are hidden outside practice", q.hint === null);
    }
    const src = bank.get(q.id)!;
    if (q.type === "drag-drop") {
      check(
        "builder pool keys are neutral",
        q.tokenPool.every((t, k) => t.key === `p${k}`),
      );
    }
    const correct = i !== 5 && i !== 9; // two deliberate mistakes
    const res = await as(a, () =>
      rpc<Result>("submit_answer", {
        p_session_id: sessionId,
        p_answer: correct ? rightAnswer(src) : wrongAnswer(src),
        p_paused_ms: 0,
        p_reveal: false,
        p_timed_out: false,
      }),
    );
    check(`Q${i + 1} (${src.type}) judged ${correct ? "correct" : "wrong"}`, res.correct === correct, res);
    streak = correct ? streak + 1 : 0;
    const expected = scoreAnswer({
      difficulty: src.difficulty,
      type: src.type,
      correct,
      streak,
      secondsLeft: res.secondsLeft,
      timed: true,
      practice: false,
    });
    check(`Q${i + 1} score matches lib/scoring.ts`, res.points === expected.points && res.xp === expected.xp, {
      sql: [res.points, res.xp],
      ts: [expected.points, expected.xp],
    });
    check(`Q${i + 1} returns the solution`, res.solution.answer === src.answer && !!res.solution.explanation);
    totalPoints += res.points;
    unlocked.push(...res.unlocked.map((u) => u.id));
    if (i === 0)
      check("first-query unlocks on the first correct answer", unlocked.includes("first-query"), res.unlocked);
    if (i === 14) {
      check("last answer finishes the run", res.gameOver && res.summary?.recorded === true, res.summary);
      check("run score matches the sum of answers", res.state.score === totalPoints);
      check("correct-10 unlocked during the run", unlocked.includes("correct-10"), unlocked);
    } else {
      check(`Q${i + 1} does not end the run`, !res.gameOver);
    }
  }
  const score = await one<Row>("select * from public.scores where session_id = $1", [sessionId]);
  check(
    "score row written",
    score.score === totalPoints && score.correct === 13 && score.wrong === 2 && score.ranked === true,
  );
  check("accuracy is generated", Number(score.accuracy) === 86.67, score.accuracy);
  const p = await one<Row>("select * from public.profiles where id = $1", [a]);
  check(
    "profile aggregates updated",
    p.games_played === 1 && p.questions_answered === 15 && p.questions_correct === 13,
  );
  check("profile high score and total score", p.high_score === totalPoints && Number(p.total_score) === totalPoints);
  check("day streak started", p.day_streak === 1 && p.last_played_on !== null);
  check("level recomputed from XP", p.level === (Number(p.xp) >= 300 ? 2 : 1), p);
  const answers = await one<{ n: number }>("select count(*)::int as n from public.game_answers where session_id = $1", [
    sessionId,
  ]);
  check("every answer stored", answers.n === 15);
  const ended = await as(a, () => fails(() => rpc("next_question", { p_session_id: sessionId })));
  check("finished runs refuse more questions", ended !== null);
}

async function testLivesAndTiming(userId: string, bank: Map<number, Question>) {
  console.log("\n▸ lives, server clock and pause budget");
  const timers = await rows<{ d: Difficulty; t: Question["type"]; s: number }>(
    "select d, t, public.question_timer(d, t) as s from unnest(enum_range(null::public.difficulty)) d, unnest(enum_range(null::public.question_type)) t",
  );
  check(
    "question_timer matches lib/config.ts QUESTION_TIMERS",
    timers.length === 20 && timers.every((r) => r.s === questionTimer(r.d, r.t)),
    timers.filter((r) => r.s !== questionTimer(r.d, r.t)),
  );
  const start = await as(userId, () => rpc<Row>("start_game", { p_mode: "classic", p_difficulty: "hard" }));
  const sessionId = start.sessionId as string;

  // Answer late: the server clock says the timer ran out 30s ago.
  let q = await as(userId, () => rpc<Payload>("next_question", { p_session_id: sessionId }));
  await db.query(
    "update public.game_sessions set current_served_at = now() - make_interval(secs => $2) where id = $1",
    [sessionId, q.timer + 30],
  );
  let res = await as(userId, () =>
    rpc<Result>("submit_answer", { p_session_id: sessionId, p_answer: rightAnswer(bank.get(q.id)!) }),
  );
  check("right answers after the timer are rejected", !res.correct && res.timedOut && res.state.lives === 2, res);

  // Paused for 15s of a 20s wait: 5s - 1.5s grace ≈ 3.5s effective.
  q = await as(userId, () => rpc<Payload>("next_question", { p_session_id: sessionId }));
  await db.query("update public.game_sessions set current_served_at = now() - interval '20 seconds' where id = $1", [
    sessionId,
  ]);
  res = await as(userId, () =>
    rpc<Result>("submit_answer", {
      p_session_id: sessionId,
      p_answer: rightAnswer(bank.get(q.id)!),
      p_paused_ms: 15000,
    }),
  );
  check(
    "reported pause time is forgiven",
    res.correct && Math.floor(res.secondsLeft) === Math.floor(q.timer - 3.5),
    res.secondsLeft,
  );
  check("pause budget is spent", res.state.pauseBudgetMs === 105000, res.state.pauseBudgetMs);

  // Claiming a huge pause only forgives what's left of the budget (105s): wait that plus the timer plus 10s.
  q = await as(userId, () => rpc<Payload>("next_question", { p_session_id: sessionId }));
  await db.query(
    "update public.game_sessions set current_served_at = now() - make_interval(secs => $2) where id = $1",
    [sessionId, 105 + q.timer + 10],
  );
  res = await as(userId, () =>
    rpc<Result>("submit_answer", {
      p_session_id: sessionId,
      p_answer: rightAnswer(bank.get(q.id)!),
      p_paused_ms: 999999,
    }),
  );
  check("pause claims beyond the budget don't help", !res.correct && res.state.pauseBudgetMs === 0, res);

  q = await as(userId, () => rpc<Payload>("next_question", { p_session_id: sessionId }));
  res = await as(userId, () =>
    rpc<Result>("submit_answer", { p_session_id: sessionId, p_answer: wrongAnswer(bank.get(q.id)!) }),
  );
  check(
    "losing the last life ends the run",
    res.gameOver && res.summary?.endReason === "lives" && res.state.lives === 0,
    res,
  );

  const revealInClassic = await as(userId, async () => {
    const s = await rpc<Row>("start_game", { p_mode: "classic", p_difficulty: "easy" });
    await rpc("next_question", { p_session_id: s.sessionId });
    return fails(() =>
      rpc("submit_answer", { p_session_id: s.sessionId, p_answer: { kind: "text", value: "" }, p_reveal: true }),
    );
  });
  check("reveal is refused outside practice", revealInClassic !== null);
}

async function testOtherModes(users: { a: string; b: string; c: string }, bank: Map<number, Question>) {
  console.log("\n▸ daily, endless, practice and quitting");
  const { a, b, c } = users;

  // Daily: same questions for everyone, one attempt.
  const da = await as(a, () => rpc<Row>("start_game", { p_mode: "daily" }));
  const db2 = await as(b, () => rpc<Row>("start_game", { p_mode: "daily" }));
  const plans = await rows<{ planned_ids: number[] }>(
    "select planned_ids from public.game_sessions where id in ($1, $2)",
    [da.sessionId, db2.sessionId],
  );
  check("daily challenge has 10 questions", da.total === 10);
  check(
    "everyone gets the same daily questions",
    JSON.stringify(plans[0].planned_ids) === JSON.stringify(plans[1].planned_ids),
  );
  const diffs = await rows<{ difficulty: string }>(
    "select q.difficulty from unnest($1::bigint[]) with ordinality as p(id, i) join public.questions q on q.id = p.id order by i",
    [plans[0].planned_ids],
  );
  check(
    "daily mix is 3 easy, 3 medium, 2 hard, 2 expert",
    diffs.map((d) => d.difficulty).join(",") === "easy,easy,easy,medium,medium,medium,hard,hard,expert,expert",
  );
  const resumed = await as(a, () => rpc<Row>("start_game", { p_mode: "daily" }));
  check(
    "starting the daily again resumes the same run",
    resumed.sessionId === da.sessionId && resumed.resumed === true,
  );
  for (let i = 0; i < 10; i++) {
    const q = await as(a, () => rpc<Payload>("next_question", { p_session_id: da.sessionId }));
    await as(a, () => rpc("submit_answer", { p_session_id: da.sessionId, p_answer: rightAnswer(bank.get(q.id)!) }));
  }
  const dailyScore = await one<Row>("select * from public.scores where session_id = $1", [da.sessionId]);
  check(
    "daily score stores the pattern and date",
    dailyScore.pattern === "1111111111" && dailyScore.challenge_date !== null && dailyScore.difficulty === null,
  );
  const again = await as(a, () => fails(() => rpc("start_game", { p_mode: "daily" }), /already played/));
  check("the daily challenge can only be played once", again !== null);
  const pa = await one<Row>("select daily_completed, perfect_runs from public.profiles where id = $1", [a]);
  check("daily completion and perfect run counted", pa.daily_completed === 1 && Number(pa.perfect_runs) >= 1, pa);
  const badges = await rows<{ achievement_id: string }>(
    "select achievement_id from public.user_achievements where user_id = $1",
    [a],
  );
  check(
    "daily-challenger and no-mistakes unlocked",
    ["daily-challenger", "no-mistakes"].every((id) => badges.some((x) => x.achievement_id === id)),
    badges,
  );

  // Player B abandons the daily without answering: starting something else closes it.
  await as(b, () => rpc("next_question", { p_session_id: db2.sessionId }));

  // Endless: difficulty climbs every 8 correct answers.
  const en = await as(b, () => rpc<Row>("start_game", { p_mode: "endless", p_difficulty: "easy" }));
  const closed = await one<Row>("select status from public.game_sessions where id = $1", [db2.sessionId]);
  check("starting a new run closes the previous one", closed.status === "abandoned", closed);
  const blockedDaily = await as(b, () => fails(() => rpc("start_game", { p_mode: "daily" }), /already played/));
  check("a daily you've seen a question of counts as your attempt", blockedDaily !== null);
  let tierUps = 0;
  let lastDifficulty = "";
  for (let i = 0; i < 9; i++) {
    const q = await as(b, () => rpc<Payload>("next_question", { p_session_id: en.sessionId }));
    lastDifficulty = q.difficulty;
    const res = await as(b, () =>
      rpc<Result>("submit_answer", { p_session_id: en.sessionId, p_answer: rightAnswer(bank.get(q.id)!) }),
    );
    if (res.tierUp) tierUps++;
  }
  check("endless moves up a tier after 8 correct", tierUps === 1 && lastDifficulty === "medium", {
    tierUps,
    lastDifficulty,
  });
  const quit = await as(b, () => rpc<Row>("end_game", { p_session_id: en.sessionId }));
  check("quitting records the run", quit.recorded === true && quit.endReason === "quit", quit);

  // Practice: hints, reveals, no lives, unranked.
  const pr = await as(c, () =>
    rpc<Row>("start_game", { p_mode: "practice", p_difficulty: "medium", p_types: "{drag-drop}" }),
  );
  let q = await as(c, () => rpc<Payload>("next_question", { p_session_id: pr.sessionId }));
  check("practice respects the chosen types", q.type === "drag-drop");
  check("practice is untimed", q.secondsLeft === null);
  const revealed = await as(c, () =>
    rpc<Result>("submit_answer", {
      p_session_id: pr.sessionId,
      p_answer: { kind: "order", value: [] },
      p_reveal: true,
    }),
  );
  check(
    "practice reveal returns the solution without cost",
    revealed.solution.tokens !== null && revealed.state.lives === 3 && revealed.points === 0,
  );
  for (let i = 0; i < 4; i++) {
    q = await as(c, () => rpc<Payload>("next_question", { p_session_id: pr.sessionId }));
    const res = await as(c, () =>
      rpc<Result>("submit_answer", { p_session_id: pr.sessionId, p_answer: wrongAnswer(bank.get(q.id)!) }),
    );
    check("practice never ends on mistakes", !res.gameOver && res.state.lives === 3);
  }
  q = await as(c, () => rpc<Payload>("next_question", { p_session_id: pr.sessionId }));
  const good = await as(c, () =>
    rpc<Result>("submit_answer", { p_session_id: pr.sessionId, p_answer: rightAnswer(bank.get(q.id)!) }),
  );
  const expected = scoreAnswer({
    difficulty: "medium",
    type: q.type,
    correct: true,
    streak: 1,
    secondsLeft: 0,
    timed: false,
    practice: true,
  });
  check("practice scoring matches lib/scoring.ts", good.points === expected.points && good.xp === expected.xp, good);
  await as(c, () => rpc("end_game", { p_session_id: pr.sessionId }));
  const practiceScore = await one<Row>("select ranked from public.scores where session_id = $1", [pr.sessionId]);
  check("practice runs are unranked", practiceScore.ranked === false);
}

async function testLeaderboards(users: { a: string; b: string; c: string }) {
  console.log("\n▸ leaderboards & stats");
  for (const board of ["global", "daily", "weekly", "highest", "challenge"]) {
    const list = await as(null, () =>
      rows<{ rank: string; value: string; username: string }>("select * from public.get_leaderboard($1, 10)", [board]),
    );
    const values = list.map((r) => Number(r.value));
    check(
      `${board} leaderboard is readable by anon and sorted`,
      list.length > 0 && values.every((v, i) => i === 0 || values[i - 1] >= v),
      list,
    );
  }
  const challenge = await rows("select * from public.get_leaderboard('challenge', 10)");
  check("challenge board only has today's daily players", challenge.length === 1);
  const mine = await as(users.c, () =>
    rows<{ user_id: string }>("select * from public.get_leaderboard('global', 1, $1)", [users.c]),
  );
  check("a player's own rank can be looked up", mine.length === 1 && mine[0].user_id === users.c);
  const best = await rows<{ value: string }>("select * from public.get_leaderboard('highest', 10, $1)", [users.c]);
  const ranked = await one<{ best: number }>(
    "select coalesce(max(score), 0)::int as best from public.scores where user_id = $1 and ranked",
    [users.c],
  );
  const practice = await one<{ best: number }>(
    "select coalesce(max(score), 0)::int as best from public.scores where user_id = $1 and not ranked",
    [users.c],
  );
  check(
    "practice scores never count on score boards",
    practice.best > 0 && Number(best[0]?.value ?? 0) === ranked.best,
    { board: best[0]?.value, ranked: ranked.best, practice: practice.best },
  );
  const stats = await as(users.a, () => rpc<{ byDifficulty: Row[]; byType: Row[]; bests: Row[] }>("get_my_stats"));
  check(
    "get_my_stats returns breakdowns",
    stats.byDifficulty.length > 0 && stats.byType.length > 0 && stats.bests.length > 0,
    stats,
  );
}

async function testAdmin(users: { a: string; b: string }) {
  console.log("\n▸ admin");
  const { a, b } = users;
  await db.query("update public.profiles set role = 'admin' where id = $1", [a]);

  const count = await as(a, () => one<{ n: number }>("select count(*)::int as n from public.questions"));
  check("admins can read the question bank", count.n === 400);

  const bad = await as(a, () =>
    fails(() =>
      rows(
        "insert into public.questions (difficulty, type, topic, question, answer, explanation, options) values ('easy', 'multiple-choice', 'SELECT', 'Pick one of these', 'D', 'because', array['A','B','C'])",
      ),
    ),
  );
  check("DB rejects malformed questions", bad !== null);
  const created = await as(a, () =>
    one<{ id: number }>(
      "insert into public.questions (difficulty, type, topic, question, answer, explanation, tokens) values ('easy', 'drag-drop', 'SELECT', 'Build the query', 'SELECT * FROM products', 'Because.', array['SELECT *', 'FROM products']) returning id",
    ),
  );
  check("admins can create questions and ids continue after the seed", created.id > 400, created);
  const edited = await as(a, () =>
    rows("update public.questions set is_active = false where id = $1 returning id", [created.id]),
  );
  check("admins can edit questions", edited.length === 1);
  const deleted = await as(a, () => rows("delete from public.questions where id = $1 returning id", [created.id]));
  check("admins can delete questions", deleted.length === 1);

  const users2 = await as(a, () => rows<Row>("select * from public.admin_list_users('ada', 10, 0)"));
  check(
    "admin_list_users searches and includes emails",
    users2.length === 2 && users2.every((u) => String(u.email).includes("@")),
    users2,
  );
  const selfDemote = await as(a, () =>
    fails(() => rpc("admin_set_role", { p_user: a, p_role: "player" }), /own admin/),
  );
  check("admins cannot demote themselves", selfDemote !== null);
  await as(a, () => rpc("admin_set_role", { p_user: b, p_role: "admin" }));
  const promoted = await one<Row>("select role from public.profiles where id = $1", [b]);
  check("admins can promote users", promoted.role === "admin");
  await as(a, () => rpc("admin_set_role", { p_user: b, p_role: "player" }));
  const overview = await as(a, () => rpc<Row>("admin_overview"));
  check("admin_overview reports counts", overview.questions === 400 && Number(overview.users) === 3, overview);
  const achievement = await as(a, () =>
    rows(
      "insert into public.achievements (id, title, description, icon, metric, threshold) values ('marathon', 'Marathon', 'Play 50 games.', 'timer', 'games_played', 50) returning id",
    ),
  );
  check("admins can create achievements", achievement.length === 1);
  const allScores = await as(a, () => one<{ n: number }>("select count(*)::int as n from public.game_answers"));
  check("admins can read everyone's answers", allScores.n > 30);
}

async function testUserManagement(users: { a: string; b: string; c: string }) {
  console.log("\n▸ bootstrap admins & user management");
  const { a, b } = users;
  const roleOf = async (id: string) => (await one<Row>("select role from public.profiles where id = $1", [id])).role;

  const seeded = await one<{ n: number }>(
    "select count(*)::int as n from private.admin_emails where email = 'akash.mhatre.dev@gmail.com'",
  );
  check("the owner's email is a bootstrap admin", seeded.n === 1);
  await db.query("insert into private.admin_emails (email) values ('boss@example.com'), ('magic@example.com')");
  const boss = await createUser("Boss@Example.com", { name: "Boss" }, "google");
  check("bootstrap emails become admins on a confirmed sign-up", (await roleOf(boss)) === "admin");
  const magic = await createUser("magic@example.com", {}, "email", false);
  check("an unconfirmed bootstrap email stays a player", (await roleOf(magic)) === "player");
  await db.exec("set role supabase_auth_admin");
  await db.query("update auth.users set email_confirmed_at = now() where id = $1", [magic]);
  await db.exec("reset role");
  check("confirming a bootstrap email grants admin", (await roleOf(magic)) === "admin");

  const auth = await as(a, () => one<Row>("select * from public.admin_get_user($1)", [b]));
  check(
    "admin_get_user returns sign-in details",
    auth.email === "ada.l@example.com" && auth.provider === "google",
    auth,
  );
  const playerRead = await fails(
    () => as(b, () => rows("select * from public.admin_get_user($1)", [a])),
    /Admins only/,
  );
  check("players cannot read sign-in details", playerRead !== null);

  const update = (by: string, args: Row) =>
    as(by, () =>
      rpc("admin_update_user", {
        p_user: b,
        p_username: "renamed_b",
        p_display_name: "Bee",
        p_avatar_url: "",
        p_role: "player",
        p_xp: 2600,
        ...args,
      }),
    );
  await update(a, {});
  const edited = await one<Row>("select * from public.profiles where id = $1", [b]);
  check(
    "admins can edit names, avatar and XP, and the level follows",
    edited.username === "renamed_b" &&
      edited.display_name === "Bee" &&
      edited.avatar_url === null &&
      edited.xp === 2600 &&
      edited.level === 4,
    edited,
  );
  const taken = await fails(() => update(a, { p_username: "ada_lovelace" }), /duplicate|unique/i);
  check("admin edits keep usernames unique", taken !== null);
  const playerEdit = await fails(() => update(b, {}), /Admins only/);
  check("players cannot call admin_update_user", playerEdit !== null);
  const selfDemote = await fails(() => update(a, { p_user: a, p_username: "ada_lovelace" }), /own admin/);
  check("admins cannot demote themselves through an edit", selfDemote !== null);

  await as(a, () =>
    rows("insert into public.user_achievements (user_id, achievement_id) values ($1, 'sql-master')", [b]),
  );
  const awarded = await rows(
    "select 1 from public.user_achievements where user_id = $1 and achievement_id = 'sql-master'",
    [b],
  );
  check("admins can award achievements", awarded.length === 1);
  const revoked = await as(a, () =>
    rows("delete from public.user_achievements where user_id = $1 and achievement_id = 'sql-master' returning 1", [b]),
  );
  check("admins can revoke achievements", revoked.length === 1);
  const playerRevoke = await as(b, () =>
    rows("delete from public.user_achievements where user_id = $1 returning 1", [b]),
  );
  check("players cannot revoke achievements", playerRevoke.length === 0);

  const before = await one<{ n: number }>("select count(*)::int as n from public.scores where user_id = $1", [b]);
  await as(a, () => rpc("admin_reset_progress", { p_user: b }));
  const after = await one<Row>(
    `select p.xp, p.level, p.games_played, p.questions_answered,
       (select count(*)::int from public.scores where user_id = p.id) as scores,
       (select count(*)::int from public.game_answers where user_id = p.id) as answers,
       (select count(*)::int from public.user_achievements where user_id = p.id) as badges
     from public.profiles p where p.id = $1`,
    [b],
  );
  check(
    "admin_reset_progress clears games, scores, answers, badges and stats",
    before.n > 0 &&
      after.xp === 0 &&
      after.level === 1 &&
      after.games_played === 0 &&
      after.questions_answered === 0 &&
      after.scores === 0 &&
      after.answers === 0 &&
      after.badges === 0,
    { before: before.n, after },
  );

  const doomed = await createUser("spam@example.com", { name: "Spam" }, "email");
  const ownDelete = await as(a, () => fails(() => rpc("admin_delete_user", { p_user: a }), /own account/));
  check("admins cannot delete themselves", ownDelete !== null);
  const adminDelete = await as(a, () => fails(() => rpc("admin_delete_user", { p_user: boss }), /admin role/));
  check("admins must be demoted before deletion", adminDelete !== null);
  const playerDelete = await fails(() => as(b, () => rpc("admin_delete_user", { p_user: doomed })), /Admins only/);
  check("players cannot delete accounts", playerDelete !== null);
  await as(a, () => rpc("admin_delete_user", { p_user: doomed }));
  const gone = await one<{ n: number }>(
    "select (select count(*) from auth.users where id = $1) + (select count(*) from public.profiles where id = $1) as n",
    [doomed],
  );
  check("admin_delete_user removes the account and its profile", Number(gone.n) === 0, gone);
}

// ---------------------------------------------------------------------------
// Beginner Mode
// ---------------------------------------------------------------------------

interface Complete {
  xpGained: number;
  xpBefore: number;
  xpAfter: number;
  awards: { kind: string; ref: string; xp: number }[];
  streak: number;
  bestStreak: number;
  streakExtended: boolean;
  todayLessons: number;
  dailyGoal: number;
  goalMetNow: boolean;
  moduleCompleted: string | null;
  unlocked: { id: string }[];
  lesson: { status: string; checkDone: boolean; challengeDone: boolean; perfect: boolean };
}

async function testLearning(admin: string) {
  console.log("\n▸ beginner mode: catalog, progress, XP, streaks");

  // Catalog and rules stay in sync with lib/learn.
  const mods = await as(null, () =>
    rows<Row>("select id, position, title from public.learn_modules order by position"),
  );
  check(
    "learn_modules matches lib/learn/curriculum.ts MODULES (anon can read it)",
    JSON.stringify(mods.map((m) => [m.id, m.position, m.title])) ===
      JSON.stringify(MODULES.map((m) => [m.id, m.number, m.title])),
    mods,
  );
  const lessons = await as(null, () =>
    rows<Row>("select id, module_id, position, title from public.learn_lessons order by position"),
  );
  check(
    "learn_lessons matches lib/learn/curriculum.ts LESSONS",
    JSON.stringify(lessons.map((l) => [l.id, l.module_id, l.position, l.title])) ===
      JSON.stringify(LESSONS.map((l) => [l.id, l.moduleId, l.position, l.title])),
    lessons.filter((l, i) => l.id !== LESSONS[i]?.id || l.title !== LESSONS[i]?.title),
  );
  const badges = await rows<Row>(
    "select id, title, description, icon, metric::text, threshold, lesson_ids, sort_order from public.achievements where id like 'learn-%' order by sort_order",
  );
  check(
    "learning badges match LEARN_BADGES",
    JSON.stringify(
      badges.map((b) => [b.id, b.title, b.description, b.icon, b.metric, b.threshold, b.lesson_ids, b.sort_order]),
    ) ===
      JSON.stringify(
        LEARN_BADGES.map((b) => [
          b.id,
          b.title,
          b.description,
          b.icon,
          b.metric,
          b.threshold,
          b.lessonIds,
          b.sortOrder,
        ]),
      ),
    badges,
  );
  const xps = [0, 1, 149, 150, 449, 450, 899, 900, 1499, 1500, 2449, 2450, 99999];
  const levels = await rows<{ v: number }>(
    "select private.learn_level_for_xp(x) as v from unnest($1::int[]) with ordinality as t(x, i) order by i",
    [xps],
  );
  check(
    "private.learn_level_for_xp matches lib/learn/rules.ts",
    xps.every((x, i) => levels[i].v === learnLevelFor(x).index),
    levels.map((l) => l.v),
  );
  const kinds = Object.keys(LEARN_XP) as (keyof typeof LEARN_XP)[];
  const amounts = await rows<{ v: number }>(
    "select private.learn_xp_for(k) as v from unnest($1::text[]) with ordinality as t(k, i) order by i",
    [kinds],
  );
  check(
    "private.learn_xp_for matches LEARN_XP",
    kinds.every((k, i) => amounts[i].v === LEARN_XP[k]),
    amounts,
  );
  const badShape = await fails(() =>
    rows(
      "insert into public.achievements (id, title, description, metric, threshold) values ('bad-lessons', 'Bad', 'Bad.', 'lessons', 1)",
    ),
  );
  check("a 'lessons' badge needs lesson ids", badShape !== null);
  const tooHigh = await fails(() =>
    rows(
      "insert into public.achievements (id, title, description, metric, threshold, lesson_ids) values ('bad-lessons', 'Bad', 'Bad.', 'lessons', 3, array['where'])",
    ),
  );
  check("a 'lessons' badge can't need more lessons than it lists", tooHigh !== null);

  const l1 = await createUser("learner.one@example.com", { name: "Learner One" }, "google");
  const l2 = await createUser("learner.two@example.com", { name: "Learner Two" }, "google");
  const utcToday = (await one<{ d: string }>("select ((now() at time zone 'utc')::date)::text as d")).d;
  const dayOffset = async (n: number) =>
    (await one<{ d: string }>("select (($1::date) + $2::int)::text as d", [utcToday, n])).d;
  const learnCount = async (table: string, user: string, extra = "") =>
    (await one<{ n: number }>(`select count(*)::int as n from public.${table} where user_id = $1 ${extra}`, [user])).n;

  // Before the first lesson
  const empty = await as(l1, () => rpc<Row>("learn_get_state", { p_tz: "UTC" }));
  check(
    "learn_get_state returns zeros for a new learner without writing anything",
    empty.xp === 0 &&
      empty.streak === 0 &&
      empty.dailyGoal === 1 &&
      empty.today === utcToday &&
      Object.keys(empty.lessons as object).length === 0 &&
      (await learnCount("learners", l1)) === 0,
    empty,
  );
  const anonState = await fails(() => as(null, () => rpc("learn_get_state", { p_tz: "UTC" })));
  check("anon cannot call the learning RPCs", anonState !== null);
  const anonProgress = await fails(() => as(null, () => rows("select * from public.learn_progress")));
  check("anon cannot read learning progress", anonProgress !== null);

  // Unlocks
  const locked = await as(l1, () =>
    fails(() => rpc("learn_open_lesson", { p_lesson: "what-is-a-database", p_tz: "UTC" }), /previous lesson/),
  );
  check("a lesson stays locked until the one before it is complete", locked !== null);
  const unknown = await as(l1, () =>
    fails(() => rpc("learn_open_lesson", { p_lesson: "no-such-lesson", p_tz: "UTC" }), /doesn't exist/),
  );
  check("unknown lessons are rejected", unknown !== null);
  const notOpened = await as(l1, () =>
    fails(() => rpc("learn_complete", { p_lesson: "what-is-data", p_part: "check", p_tz: "UTC" }), /Open the lesson/),
  );
  check("a lesson must be opened before parts are recorded", notOpened !== null);

  const opened = await as(l1, () => rpc<Row>("learn_open_lesson", { p_lesson: "what-is-data", p_tz: "UTC" }));
  check("opening the first lesson starts it at step 0", opened.status === "started" && opened.step === 0, opened);

  // Saving a place inside a lesson
  await as(l1, () =>
    rpc("learn_save_progress", { p_lesson: "what-is-data", p_step: 3, p_state: { draft: "SELECT * FROM students" } }),
  );
  const saved = await one<Row>("select step, state from public.learn_progress where user_id = $1", [l1]);
  check(
    "learn_save_progress stores the step and unfinished work",
    saved.step === 3 && (saved.state as Row).draft === "SELECT * FROM students",
    saved,
  );
  const huge = await as(l1, () =>
    fails(
      () => rpc("learn_save_progress", { p_lesson: "what-is-data", p_step: 3, p_state: { blob: "x".repeat(17000) } }),
      /too large/,
    ),
  );
  check("oversized lesson state is rejected", huge !== null);
  const badStep = await as(l1, () =>
    fails(() => rpc("learn_save_progress", { p_lesson: "what-is-data", p_step: 500, p_state: null })),
  );
  check("out-of-range steps are rejected", badStep !== null);
  const unopenedSave = await as(l1, () =>
    fails(() => rpc("learn_save_progress", { p_lesson: "select", p_step: 1, p_state: null }), /Open the lesson/),
  );
  check("progress can't be saved for a lesson that was never opened", unopenedSave !== null);

  // Parts and XP
  const early = await as(l1, () =>
    fails(
      () => rpc("learn_complete", { p_lesson: "what-is-data", p_part: "lesson", p_tz: "UTC" }),
      /knowledge check and the challenge/,
    ),
  );
  check("a lesson can't be completed before its check and challenge", early !== null);
  const badPart = await as(l1, () =>
    fails(() => rpc("learn_complete", { p_lesson: "what-is-data", p_part: "everything", p_tz: "UTC" })),
  );
  check("unknown lesson parts are rejected", badPart !== null);

  const unlocked = new Set<string>();
  const complete = async (user: string, lesson: string, part: string, perfect = false, tz = "UTC") => {
    const r = await as(user, () =>
      rpc<Complete>("learn_complete", { p_lesson: lesson, p_part: part, p_perfect: perfect, p_tz: tz }),
    );
    for (const u of r.unlocked) unlocked.add(u.id);
    return r;
  };

  const check1 = await complete(l1, "what-is-data", "check");
  check(
    "the knowledge check pays 10 XP and starts a streak",
    check1.xpGained === LEARN_XP.check && check1.streak === 1 && check1.streakExtended && check1.lesson.checkDone,
    check1,
  );
  const check2 = await complete(l1, "what-is-data", "check");
  check(
    "repeating the check pays nothing and the day counts once",
    check2.xpGained === 0 && check2.streak === 1 && !check2.streakExtended,
    check2,
  );
  check("the ledger holds one row per activity", (await learnCount("learn_xp_events", l1, "and kind = 'check'")) === 1);
  const challenge = await complete(l1, "what-is-data", "challenge");
  check("the challenge pays 30 XP", challenge.xpGained === LEARN_XP.challenge, challenge);
  const done = await complete(l1, "what-is-data", "lesson", true);
  check(
    "finishing perfectly pays the lesson, the perfect bonus and the daily goal",
    done.xpGained === LEARN_XP.lesson + LEARN_XP.perfect + LEARN_XP.daily_goal &&
      done.goalMetNow &&
      done.todayLessons === 1 &&
      done.lesson.status === "completed" &&
      done.lesson.perfect &&
      done.xpAfter === 100,
    done,
  );
  check(
    "'First Steps' unlocks with the first lesson",
    done.unlocked.some((u) => u.id === "learn-first-steps"),
  );
  const profileXp = await one<Row>("select xp from public.profiles where id = $1", [l1]);
  check("learning XP never touches the competitive XP", profileXp.xp === 0);

  await as(l1, () => rpc("learn_open_lesson", { p_lesson: "what-is-data", p_tz: "UTC" }));
  const review = await complete(l1, "what-is-data", "lesson", true);
  check(
    "reviewing a finished lesson pays nothing and keeps it completed",
    review.xpGained === 0 && review.lesson.status === "completed" && review.todayLessons === 1 && !review.goalMetNow,
    review,
  );

  // The rest of module 1 (not perfect)
  let last: Complete | null = null;
  for (const lesson of ["what-is-a-database", "what-is-a-table", "rows-and-columns", "primary-keys"]) {
    await as(l1, () => rpc("learn_open_lesson", { p_lesson: lesson, p_tz: "UTC" }));
    await complete(l1, lesson, "check");
    await complete(l1, lesson, "challenge");
    last = await complete(l1, lesson, "lesson");
    if (lesson === "rows-and-columns") {
      check(
        "'Table Detective' unlocks after Rows and columns",
        last.unlocked.some((u) => u.id === "learn-table-detective"),
      );
    }
  }
  check(
    "finishing every lesson in a module pays the module bonus once",
    last?.moduleCompleted === "database-explorer" &&
      last.awards.some((a) => a.kind === "module" && a.xp === LEARN_XP.module) &&
      (await learnCount("learn_xp_events", l1, "and kind = 'module'")) === 1,
    last,
  );
  check("the daily goal pays once per day", (await learnCount("learn_xp_events", l1, "and kind = 'daily_goal'")) === 1);
  const state = await as(l1, () => rpc<Row>("learn_get_state", { p_tz: "UTC" }));
  const ledger = await one<{ n: number }>(
    "select coalesce(sum(xp), 0)::int as n from public.learn_xp_events where user_id = $1",
    [l1],
  );
  check(
    "learn_get_state reports totals, resume pointers and today's activity",
    state.xp === 440 &&
      state.xp === ledger.n &&
      state.lessonsCompleted === 5 &&
      state.modulesCompleted === 1 &&
      state.lastLessonId === "primary-keys" &&
      state.lastCompletedLessonId === "primary-keys" &&
      state.todayLessons === 5 &&
      state.goalMetToday === true &&
      state.streak === 1 &&
      (state.activity as Row[])[0]?.day === utcToday &&
      (state.recentXp as Row[]).length > 0 &&
      (state.lessons as Record<string, Row>)["primary-keys"]?.status === "completed",
    state,
  );
  const nextOpen = await as(l1, () => rpc<Row>("learn_open_lesson", { p_lesson: "what-is-sql", p_tz: "UTC" }));
  check("finishing a lesson unlocks the next one (across modules)", nextOpen.status === "started");

  // Streaks
  await db.query("update public.learners set last_active_day = $2::date, streak = 4 where user_id = $1", [
    l1,
    await dayOffset(-1),
  ]);
  const extended = await complete(l1, "what-is-sql", "check");
  check(
    "learning the day after the last session adds one to the streak",
    extended.streak === 5 && extended.bestStreak === 5 && extended.streakExtended,
    extended,
  );
  const sameDay = await complete(l1, "what-is-sql", "challenge");
  check("more learning the same day leaves the streak alone", sameDay.streak === 5 && !sameDay.streakExtended, sameDay);
  await db.query("update public.learners set last_active_day = $2::date where user_id = $1", [l1, await dayOffset(-3)]);
  const broken = await as(l1, () => rpc<Row>("learn_get_state", { p_tz: "UTC" }));
  check("a missed day shows the streak as 0", broken.streak === 0 && broken.bestStreak === 5, broken);
  const restarted = await complete(l1, "what-is-sql", "lesson");
  check(
    "learning after a gap restarts the streak at 1",
    restarted.streak === 1 && restarted.bestStreak === 5,
    restarted,
  );

  // Daily goal per local day
  const goalFour = await as(l1, () => fails(() => rpc("learn_set_goal", { p_goal: 4 }), /daily goal/));
  check("daily goals other than 1, 2, 3 or 5 are rejected", goalFour !== null);
  await as(l1, () => rpc("learn_set_goal", { p_goal: 2 }));
  await db.query("update public.learn_xp_events set ref = $2 where user_id = $1 and kind = 'daily_goal'", [
    l1,
    await dayOffset(-1),
  ]);
  await db.query("update public.learn_activity set day = $2::date where user_id = $1 and day = $3::date", [
    l1,
    await dayOffset(-1),
    utcToday,
  ]);
  const one1 = await complete(l1, "what-is-data", "lesson");
  check(
    "one lesson doesn't meet a goal of two",
    !one1.goalMetNow && one1.todayLessons === 1 && one1.dailyGoal === 2,
    one1,
  );
  const one2 = await complete(l1, "what-is-data", "lesson");
  check("the same lesson twice still counts once towards the goal", !one2.goalMetNow && one2.todayLessons === 1, one2);
  const two = await complete(l1, "what-is-a-table", "lesson");
  check(
    "a new day's goal pays again once it is reached",
    two.goalMetNow &&
      two.xpGained === LEARN_XP.daily_goal &&
      (await learnCount("learn_xp_events", l1, "and kind = 'daily_goal'")) === 2,
    two,
  );

  // Time zones
  const east = await as(l2, () => rpc<Row>("learn_get_state", { p_tz: "Pacific/Kiritimati" }));
  const west = await as(l2, () => rpc<Row>("learn_get_state", { p_tz: "Pacific/Pago_Pago" }));
  const tzGap = (await one<{ n: number }>("select ($1::date - $2::date)::int as n", [east.today, west.today])).n;
  check(
    "'today' follows the learner's time zone (UTC+14 vs UTC-11)",
    east.timeZone === "Pacific/Kiritimati" && west.timeZone === "Pacific/Pago_Pago" && tzGap >= 1,
    { east: east.today, west: west.today },
  );
  const bogus = await as(l2, () => rpc<Row>("learn_get_state", { p_tz: "Mars/Olympus_Mons" }));
  const offset = await as(l2, () => rpc<Row>("learn_get_state", { p_tz: "+05:30" }));
  check(
    "unknown time zones and raw offsets fall back to UTC",
    bogus.timeZone === "UTC" && bogus.today === utcToday && offset.timeZone === "UTC",
    { bogus, offset },
  );
  await as(l2, () => rpc("learn_open_lesson", { p_lesson: "what-is-data", p_tz: "Asia/Kolkata" }));
  await complete(l2, "what-is-data", "check", false, "Not/AZone");
  const stored = await one<Row>("select time_zone from public.learners where user_id = $1", [l2]);
  const fallback = await as(l2, () => rpc<Row>("learn_get_state", { p_tz: null }));
  check(
    "a valid time zone is remembered and an invalid one doesn't overwrite it",
    stored.time_zone === "Asia/Kolkata" && fallback.timeZone === "Asia/Kolkata",
    { stored, fallback: fallback.timeZone },
  );
  await db.query("update public.learners set last_active_day = $2::date where user_id = $1", [l2, east.today]);
  const travelled = await as(l2, () => rpc<Row>("learn_get_state", { p_tz: "Pacific/Pago_Pago" }));
  check(
    "flying west can't move 'today' back before the last day learned",
    travelled.today === east.today,
    travelled.today,
  );

  // The 'lessons' metric counts the listed lessons
  await db.query(
    "insert into public.learn_progress (user_id, lesson_id, status, check_done, challenge_done) select $1, unnest(array['where', 'and-or', 'in-between']), 'completed', true, true",
    [l2],
  );
  const partial = await one<{ r: Row[] }>("select private.award_achievements($1) as r", [l2]);
  check(
    "'Filter Master' waits for all four filtering lessons",
    !partial.r.some((u) => u.id === "learn-filter-master"),
    partial.r,
  );
  await db.query(
    "insert into public.learn_progress (user_id, lesson_id, status, check_done, challenge_done) values ($1, 'like', 'completed', true, true)",
    [l2],
  );
  const full = await one<{ r: Row[] }>("select private.award_achievements($1) as r", [l2]);
  check(
    "'Filter Master' unlocks with the fourth",
    full.r.some((u) => u.id === "learn-filter-master"),
    full.r,
  );

  // RLS: learners only see and change their own data through the RPCs
  const othersProgress = await as(l2, () => rows("select * from public.learn_progress where user_id = $1", [l1]));
  const othersTotals = await as(l2, () => rows("select * from public.learners where user_id = $1", [l1]));
  const othersXp = await as(l2, () => rows("select * from public.learn_xp_events where user_id = $1", [l1]));
  const othersDays = await as(l2, () => rows("select * from public.learn_activity where user_id = $1", [l1]));
  check(
    "learners cannot read each other's progress",
    othersProgress.length + othersTotals.length + othersXp.length + othersDays.length === 0,
  );
  const ownRows = await as(l1, () => rows("select * from public.learn_progress"));
  check("learners can read their own progress", ownRows.length >= 6, ownRows.length);
  const forgedXp = await fails(() =>
    as(l1, () =>
      rows("insert into public.learn_xp_events (user_id, kind, ref, xp) values ($1, 'module', 'x', 9999)", [l1]),
    ),
  );
  check("learners cannot write XP events", forgedXp !== null);
  const boostedXp = await fails(() =>
    as(l1, () => rows("update public.learners set xp = 99999 where user_id = $1", [l1])),
  );
  check("learners cannot edit their totals", boostedXp !== null);
  const forgedProgress = await fails(() =>
    as(l2, () =>
      rows(
        "insert into public.learn_progress (user_id, lesson_id, status) values ($1, 'window-functions', 'completed')",
        [l2],
      ),
    ),
  );
  check("learners cannot mark lessons complete directly", forgedProgress !== null);
  const wipedDays = await fails(() => as(l1, () => rows("delete from public.learn_activity where user_id = $1", [l1])));
  check("learners cannot delete their activity", wipedDays !== null);
  const privateLearn = await fails(() =>
    as(l1, () => rows("select private.learn_award($1, 'module', 'x', current_date)", [l1])),
  );
  check("private learning functions are not callable by players", privateLearn !== null);
  const adminSees = await as(admin, () =>
    one<{ n: number }>("select count(*)::int as n from public.learn_progress where user_id = $1", [l1]),
  );
  check("admins can read learners' progress", adminSees.n >= 6);

  check(
    "learning badges arrive in `unlocked`",
    unlocked.has("learn-first-steps") && unlocked.has("learn-table-detective"),
    [...unlocked],
  );

  // Resetting a player clears learning too
  await as(admin, () => rpc("admin_reset_progress", { p_user: l1 }));
  const leftovers =
    (await learnCount("learners", l1)) +
    (await learnCount("learn_progress", l1)) +
    (await learnCount("learn_xp_events", l1)) +
    (await learnCount("learn_activity", l1)) +
    (await learnCount("user_achievements", l1));
  check("admin_reset_progress clears learning progress and badges", leftovers === 0, leftovers);
}

async function testLearnAccess(admin: string) {
  console.log("\n▸ beginner mode: admin access, lesson locks and unlocks");

  const u = await createUser("access.one@example.com", { name: "Access One" }, "google");
  const other = await createUser("access.two@example.com", { name: "Access Two" }, "google");
  const open = (user: string, lesson: string) =>
    as(user, () => rpc<Row>("learn_open_lesson", { p_lesson: lesson, p_tz: "UTC" }));
  const finish = async (user: string, lesson: string) => {
    await open(user, lesson);
    for (const part of ["check", "challenge", "lesson"]) {
      await as(user, () => rpc("learn_complete", { p_lesson: lesson, p_part: part, p_tz: "UTC" }));
    }
  };
  const setAccess = (lessons: string[], access: string | null, stepsOpen: boolean | null = null, user = u) =>
    as(admin, () =>
      rpc<Row>("admin_learn_set_access", {
        p_user: user,
        p_lessons: lessons,
        p_access: access,
        p_steps_open: stepsOpen,
      }),
    );
  const accessRows = async (user = u) =>
    (await one<{ n: number }>("select count(*)::int as n from public.learn_access where user_id = $1", [user])).n;

  // Only admins can use the admin API
  const playerSet = await as(u, () =>
    fails(
      () => rpc("admin_learn_set_access", { p_user: u, p_lessons: ["where"], p_access: "unlocked" }),
      /Admins only/,
    ),
  );
  const playerState = await as(u, () => fails(() => rpc("admin_learn_state", { p_user: other }), /Admins only/));
  const playerOverview = await as(u, () => fails(() => rpc("admin_learn_overview"), /Admins only/));
  check(
    "players cannot call the admin learning functions",
    playerSet !== null && playerState !== null && playerOverview !== null,
  );
  const anonSet = await fails(() =>
    as(null, () => rpc("admin_learn_set_access", { p_user: u, p_lessons: ["where"], p_access: "unlocked" })),
  );
  check("anon cannot call the admin learning functions", anonSet !== null);
  const forged = await fails(() =>
    as(u, () =>
      rows("insert into public.learn_access (user_id, lesson_id, access) values ($1, 'where', 'unlocked')", [u]),
    ),
  );
  check("learners cannot unlock lessons by writing learn_access", forged !== null);

  // Input validation
  const unknownLesson = await as(admin, () =>
    fails(
      () => rpc("admin_learn_set_access", { p_user: u, p_lessons: ["nope"], p_access: "unlocked" }),
      /Unknown lesson/,
    ),
  );
  const unknownUser = await as(admin, () =>
    fails(
      () =>
        rpc("admin_learn_set_access", {
          p_user: "00000000-0000-0000-0000-000000000000",
          p_lessons: ["where"],
          p_access: "unlocked",
        }),
      /User not found/,
    ),
  );
  const badAccess = await as(admin, () =>
    fails(() => rpc("admin_learn_set_access", { p_user: u, p_lessons: ["where"], p_access: "open" }), /Access must/),
  );
  const noLessons = await as(admin, () =>
    fails(() => rpc("admin_learn_set_access", { p_user: u, p_lessons: [], p_access: "unlocked" }), /at least one/),
  );
  const nothing = await as(admin, () =>
    fails(() => rpc("admin_learn_set_access", { p_user: u, p_lessons: ["where"] }), /Nothing to change/),
  );
  check(
    "admin_learn_set_access rejects unknown lessons and users, bad values and empty changes",
    [unknownLesson, unknownUser, badAccess, noLessons, nothing].every((e) => e !== null),
    { unknownLesson, unknownUser, badAccess, noLessons, nothing },
  );

  // Unlocking a lesson out of order
  const before = await as(u, () => fails(() => open(u, "where"), /previous lesson/));
  check("a lesson far ahead starts locked", before !== null);
  const afterUnlock = await setAccess(["where"], "unlocked");
  check(
    "admin_learn_set_access returns the learner's state with the override",
    (afterUnlock.access as Record<string, Row>).where?.access === "unlocked" && afterUnlock.isAdmin === false,
    afterUnlock.access,
  );
  const who = await one<Row>("select updated_by from public.learn_access where user_id = $1 and lesson_id = 'where'", [
    u,
  ]);
  check("the admin who changed it is recorded", who.updated_by === admin, who);
  await finish(u, "where");
  const afterWhere = await as(u, () => rpc<Row>("learn_get_state", { p_tz: "UTC" }));
  check(
    "an unlocked lesson can be played and pays XP as usual",
    (afterWhere.lessons as Record<string, Row>).where?.status === "completed" &&
      afterWhere.xp === LEARN_XP.check + LEARN_XP.challenge + LEARN_XP.lesson + LEARN_XP.daily_goal,
    afterWhere,
  );
  check(
    "learners see their own overrides in learn_get_state",
    (afterWhere.access as Record<string, Row>).where?.access === "unlocked",
  );
  const nextAfterUnlocked = await open(u, "order-by");
  check("finishing an unlocked lesson opens the one after it", nextAfterUnlocked.status === "started");
  const skipped = await as(u, () => fails(() => open(u, "select"), /previous lesson/));
  check("lessons that were skipped stay locked", skipped !== null);

  // A completed lesson stays open for review once the override is removed
  await setAccess(["where"], "default");
  const review = await open(u, "where");
  check("a completed lesson can still be reviewed after its unlock is removed", review.status === "completed");
  check("a reset with nothing left overridden deletes the row", (await accessRows()) === 0);

  // Locking
  await setAccess(["what-is-data", "where"], "locked");
  const lockedNew = await as(u, () => fails(() => open(u, "what-is-data"), /admin has locked/));
  const lockedDone = await as(u, () => fails(() => open(u, "where"), /admin has locked/));
  check("a locked lesson can't be opened, even one already completed", lockedNew !== null && lockedDone !== null, {
    lockedNew,
    lockedDone,
  });
  const lockedComplete = await as(u, () =>
    fails(() => rpc("learn_complete", { p_lesson: "where", p_part: "lesson", p_tz: "UTC" }), /admin has locked/),
  );
  check("no XP can be recorded in a locked lesson", lockedComplete !== null);

  // Whole modules
  const sqlBeginner = MODULES.find((m) => m.id === "sql-beginner")!.lessons.map((l) => l.id);
  await setAccess(sqlBeginner, "unlocked");
  const moduleOpen: boolean[] = [];
  for (const id of sqlBeginner)
    moduleOpen.push(
      await open(u, id).then(
        () => true,
        () => false,
      ),
    );
  check("unlocking a module opens all of its lessons", moduleOpen.every(Boolean), moduleOpen);
  await setAccess(sqlBeginner, "locked");
  const moduleLocked: boolean[] = [];
  for (const id of sqlBeginner)
    moduleLocked.push(
      await open(u, id).then(
        () => false,
        () => true,
      ),
    );
  check("locking a module closes all of its lessons", moduleLocked.every(Boolean), moduleLocked);

  // Steps in any order, set independently of access
  const steps = await setAccess(["select"], null, true);
  const selectAccess = (steps.access as Record<string, Row>).select;
  check(
    "steps can be opened without changing the lesson's lock",
    selectAccess?.stepsOpen === true && selectAccess?.access === "locked",
    selectAccess,
  );
  await setAccess(["select"], "default");
  const stepsOnly = await one<Row>(
    "select access, steps_open from public.learn_access where user_id = $1 and lesson_id = 'select'",
    [u],
  );
  check("resetting access keeps open steps", stepsOnly.access === null && stepsOnly.steps_open === true, stepsOnly);
  await setAccess(["select"], null, false);
  const gone = await rows("select 1 from public.learn_access where user_id = $1 and lesson_id = 'select'", [u]);
  check("closing the steps of a lesson with no lock deletes its row", gone.length === 0);

  // Admin view of a learner
  const adminView = await as(admin, () => rpc<Row>("admin_learn_state", { p_user: u }));
  const ownView = await as(u, () => rpc<Row>("learn_get_state", { p_tz: null }));
  check(
    "admin_learn_state shows the same progress the learner sees",
    adminView.xp === ownView.xp &&
      JSON.stringify(Object.keys(adminView.lessons as object).sort()) ===
        JSON.stringify(Object.keys(ownView.lessons as object).sort()) &&
      JSON.stringify(adminView.access) === JSON.stringify(ownView.access),
    { adminView: adminView.access, ownView: ownView.access },
  );
  const overview = await as(admin, () =>
    rpc<{ learners: number; overrides: number; lessons: Record<string, Row>; recent: Row[] }>("admin_learn_overview"),
  );
  check(
    "admin_learn_overview counts learners, completions and overrides",
    overview.learners >= 1 &&
      Number(overview.lessons.where?.completed) >= 1 &&
      Number(overview.lessons.where?.locked) >= 1 &&
      overview.overrides === (await accessRows()) &&
      overview.recent.some((r) => r.userId === u),
    overview,
  );

  // RLS on overrides
  const theirs = await as(other, () => rows("select * from public.learn_access where user_id = $1", [u]));
  const mine = await as(u, () => rows("select * from public.learn_access"));
  const adminReads = await as(admin, () => rows("select * from public.learn_access where user_id = $1", [u]));
  check(
    "learners read only their own overrides; admins read everyone's",
    theirs.length === 0 && mine.length > 0 && adminReads.length === mine.length,
    { theirs: theirs.length, mine: mine.length, admin: adminReads.length },
  );

  // Admins open every lesson
  const adminState = await as(admin, () => rpc<Row>("learn_get_state", { p_tz: "UTC" }));
  const adminOpens = await as(admin, () =>
    rpc<Row>("learn_open_lesson", { p_lesson: "window-functions", p_tz: "UTC" }),
  );
  check(
    "admins can open any lesson, and learn_get_state says they are an admin",
    adminState.isAdmin === true && adminOpens.status === "started",
    { adminState: adminState.isAdmin, adminOpens },
  );
  await setAccess(["window-functions"], "locked", null, admin);
  const adminLockedSelf = await as(admin, () =>
    rpc<Row>("learn_open_lesson", { p_lesson: "window-functions", p_tz: "UTC" }),
  );
  check("a lock doesn't stop an admin", adminLockedSelf.status === "started");
}

async function main() {
  console.log("Setting up PGlite with a Supabase shim…");
  await bootstrap();
  await migrate();
  const bank = loadBank();
  const byId = new Map(bank.map((q) => [q.id, q]));

  await testNormalizationParity(bank);
  const users = await testSignup();
  await testRls(users);
  await testGameplay(users, byId);
  await testLivesAndTiming(users.c, byId);
  await testOtherModes(users, byId);
  await testLeaderboards(users);
  await testAdmin(users);
  await testUserManagement(users);
  await testLearning(users.a);
  await testLearnAccess(users.a);

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

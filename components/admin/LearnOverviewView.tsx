import { ChevronDown, GraduationCap, Lock, ShieldCheck, Unlock, Users } from "lucide-react";
import Link from "next/link";
import { PlayerAvatar } from "@/components/common/PlayerAvatar";
import { ProgressBar } from "@/components/ui/progress-bar";
import { timeAgo } from "@/lib/date";
import { LESSONS, MODULES } from "@/lib/learn/curriculum";
import { cn } from "@/lib/utils";
import type { LearnOverview } from "@/services/admin";

export interface LessonSteps {
  minutes: number;
  steps: string[];
}

function Stat({ icon: Icon, label, value, chip }: { icon: typeof Users; label: string; value: number; chip: string }) {
  return (
    <div className="clay rounded-3xl p-4">
      <span className={cn("grid size-10 place-items-center rounded-2xl shadow-clay-sm", chip)}>
        <Icon className="size-5" aria-hidden />
      </span>
      <p className="mt-3 font-mono text-2xl font-bold text-ink-900">{value.toLocaleString()}</p>
      <p className="text-xs font-semibold text-ink-500">{label}</p>
    </div>
  );
}

/**
 * Admin → Learning: every lesson (with a link straight to any of its steps), how many
 * learners started and finished each one, and the most recent learners.
 */
export function LearnOverviewView({
  overview,
  error,
  content,
}: {
  overview: LearnOverview | null;
  error: string | null;
  content: Record<string, LessonSteps>;
}) {
  const learners = overview?.learners ?? 0;

  return (
    <div className="space-y-8">
      <p className="flex items-start gap-2 rounded-3xl bg-violet-50 p-4 text-sm font-semibold text-violet-900 ring-1 ring-violet-200">
        <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>
          As an admin, every lesson and every step is open to you, whatever your own progress. To lock or unlock
          lessons, modules or steps for one learner, open them from{" "}
          <Link href="/admin/users" className="font-bold underline">
            Users
          </Link>{" "}
          or the list below.
        </span>
      </p>

      {error ? (
        <p className="clay-inset rounded-3xl p-6 text-sm font-semibold text-ink-600" role="alert">
          {error}
        </p>
      ) : (
        overview && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat icon={Users} label="Learners" value={overview.learners} chip="bg-violet-100 text-violet-600" />
            <Stat
              icon={GraduationCap}
              label="Lessons completed"
              value={overview.lessonsCompleted}
              chip="bg-emerald-100 text-emerald-600"
            />
            <Stat
              icon={Unlock}
              label="Lesson overrides"
              value={overview.overrides}
              chip="bg-amber-100 text-amber-600"
            />
          </div>
        )
      )}

      <section aria-labelledby="catalog" className="space-y-4">
        <h2 id="catalog" className="text-lg font-extrabold text-ink-900">
          Lessons
        </h2>
        {MODULES.map((mod) => (
          <div key={mod.id} className="clay overflow-hidden rounded-3xl">
            <div className="flex items-center gap-3 bg-white/50 p-4">
              <span className="grid size-10 place-items-center rounded-2xl bg-white text-xl shadow-clay-sm" aria-hidden>
                {mod.emoji}
              </span>
              <div className="min-w-0">
                <p className="text-[11px] font-black uppercase tracking-[0.16em] text-ink-500">Module {mod.number}</p>
                <h3 className="truncate font-extrabold text-ink-900">{mod.title}</h3>
              </div>
            </div>
            <ol className="divide-y divide-ink-100">
              {LESSONS.filter((l) => l.moduleId === mod.id).map((l) => {
                const stats = overview?.lessons[l.id];
                const c = content[l.id];
                return (
                  <li key={l.id} className="px-4 py-3">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-white font-mono text-xs font-black text-ink-600 shadow-clay-sm">
                          {l.position}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-bold text-ink-900">
                            {l.title}{" "}
                            <span className="font-mono text-[11px] font-semibold text-ink-500">{l.concept}</span>
                          </p>
                          <p className="text-[11px] font-semibold text-ink-500">
                            {c ? `${c.steps.length} steps · ${c.minutes} min` : "No content"}
                            {stats && (
                              <>
                                {" "}
                                · {stats.started} started · {stats.completed} completed
                                {stats.unlocked > 0 && (
                                  <span className="text-emerald-700">
                                    {" "}
                                    · <Unlock className="inline size-3" aria-hidden /> {stats.unlocked}
                                  </span>
                                )}
                                {stats.locked > 0 && (
                                  <span className="text-rose-700">
                                    {" "}
                                    · <Lock className="inline size-3" aria-hidden /> {stats.locked}
                                  </span>
                                )}
                              </>
                            )}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-3 pl-11 sm:pl-0">
                        {stats && learners > 0 && (
                          <ProgressBar
                            value={stats.completed / learners}
                            className="h-1.5 flex-1 sm:w-28 sm:flex-none"
                            label={`${l.title}: share of learners who completed it`}
                          />
                        )}
                        <Link
                          href={`/learn/${l.id}`}
                          className="ml-auto inline-flex h-8 shrink-0 items-center justify-center rounded-xl bg-white px-3 text-xs font-bold text-violet-700 shadow-clay-sm transition-all hover:-translate-y-px"
                        >
                          Open lesson
                        </Link>
                      </div>
                    </div>
                    {c && c.steps.length > 0 && (
                      <details className="group mt-2 pl-11">
                        <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-xs font-bold text-ink-500 hover:text-violet-700 [&::-webkit-details-marker]:hidden">
                          <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden />
                          Jump to a step
                        </summary>
                        <ol className="mt-2 flex flex-wrap gap-1.5">
                          {[...c.steps, "Knowledge check", "Challenge"].map((title, i) => (
                            <li key={i}>
                              <Link
                                href={`/learn/${l.id}?step=${i < c.steps.length ? i + 1 : i === c.steps.length ? "check" : "challenge"}`}
                                className="inline-flex h-7 items-center gap-1 rounded-lg bg-white/80 px-2 text-[11px] font-semibold text-ink-700 shadow-clay-sm transition-colors hover:text-violet-700"
                              >
                                <span className="font-mono text-ink-400">
                                  {i < c.steps.length ? i + 1 : i === c.steps.length ? "✓" : "★"}
                                </span>
                                {title}
                              </Link>
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
        ))}
      </section>

      {overview && (
        <section aria-labelledby="recent-learners">
          <h2 id="recent-learners" className="mb-3 text-lg font-extrabold text-ink-900">
            Recent learners
          </h2>
          <ul
            className={cn(
              "divide-y divide-ink-100 overflow-hidden rounded-3xl",
              overview.recent.length ? "clay" : "clay-inset",
            )}
          >
            {overview.recent.map((r) => (
              <li key={r.userId}>
                <Link
                  href={`/admin/users/${r.userId}#learning`}
                  className="flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-white/70"
                >
                  <PlayerAvatar name={r.displayName ?? r.username} src={r.avatarUrl} className="size-9" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-bold text-ink-900">{r.displayName ?? r.username}</p>
                    <p className="text-xs text-ink-500">
                      {r.lessonsCompleted}/{LESSONS.length} lessons · {r.streak}-day streak · active{" "}
                      {timeAgo(r.updatedAt)}
                    </p>
                  </div>
                  <p className="font-mono text-sm font-bold tabular-nums text-ink-900">{r.xp.toLocaleString()} XP</p>
                </Link>
              </li>
            ))}
            {overview.recent.length === 0 && (
              <li className="p-8 text-center text-sm font-semibold text-ink-500">No one has started a lesson yet.</li>
            )}
          </ul>
        </section>
      )}
    </div>
  );
}

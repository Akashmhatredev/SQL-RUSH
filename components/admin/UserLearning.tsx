"use client";

import { Check, ExternalLink, Footprints, LoaderCircle, Lock, RotateCcw, Star, Unlock } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { setLearnAccessAction } from "@/app/admin/actions";
import { useToasts } from "@/components/providers/ToastProvider";
import { ProgressBar } from "@/components/ui/progress-bar";
import { Switch } from "@/components/ui/switch";
import { timeAgo } from "@/lib/date";
import { LESSONS, MODULES } from "@/lib/learn/curriculum";
import type { LearnerState } from "@/lib/learn/progress";
import { accessNote, lessonStatuses, lessonStepLabel, moduleProgress, type LessonStatus } from "@/lib/learn/roadmap";
import { learnLevelFor } from "@/lib/learn/rules";
import { cn } from "@/lib/utils";
import type { LessonAccessChange } from "@/services/admin";

type Access = LessonAccessChange;

const ACCESS_OPTIONS: { value: Access; label: string; icon: typeof Lock; hint: string }[] = [
  { value: "default", label: "Normal", icon: RotateCcw, hint: "Opens once the lesson before it is complete" },
  { value: "unlocked", label: "Unlocked", icon: Unlock, hint: "Open now, whatever came before" },
  { value: "locked", label: "Locked", icon: Lock, hint: "Closed, even for review" },
];

const STATUS_STYLE: Record<LessonStatus, { label: string; chip: string; icon: string }> = {
  completed: { label: "Completed", chip: "bg-emerald-100 text-emerald-800", icon: "bg-emerald-500 text-white" },
  current: { label: "In progress", chip: "bg-violet-100 text-violet-800", icon: "bg-violet-600 text-white" },
  available: { label: "Ready to start", chip: "bg-sky-100 text-sky-800", icon: "bg-white text-violet-600" },
  locked: { label: "Locked", chip: "bg-ink-100 text-ink-600", icon: "bg-ink-100 text-ink-400" },
};

/** The shared override of a set of lessons, or null when they differ. */
function commonAccess(state: LearnerState, ids: string[]): Access | null {
  const values = new Set(ids.map((id) => state.access?.[id]?.access ?? "default"));
  return values.size === 1 ? ([...values][0] as Access) : null;
}

function AccessPicker({
  value,
  onChange,
  label,
  disabled,
}: {
  /** null = mixed (a module whose lessons differ). */
  value: Access | null;
  onChange: (next: Access) => void;
  label: string;
  disabled: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex shrink-0 rounded-2xl bg-ink-100/80 p-1 shadow-clay-pressed"
    >
      {ACCESS_OPTIONS.map((o) => {
        const on = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            title={o.hint}
            disabled={disabled}
            onClick={() => !on && onChange(o.value)}
            className={cn(
              "inline-flex h-8 items-center gap-1 rounded-xl px-2.5 text-xs font-bold transition-all disabled:cursor-not-allowed disabled:opacity-60",
              on
                ? o.value === "locked"
                  ? "bg-rose-500 text-white shadow-clay-sm"
                  : o.value === "unlocked"
                    ? "bg-emerald-500 text-white shadow-clay-sm"
                    : "bg-white text-ink-900 shadow-clay-sm"
                : "text-ink-600 hover:bg-white/70 hover:text-ink-900",
            )}
          >
            <o.icon className="size-3.5" aria-hidden />
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function StepsSwitch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled: boolean;
}) {
  return (
    <label
      className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-bold text-ink-700"
      title="Let them skip ahead and jump to any step, the knowledge check or the challenge"
    >
      <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} aria-label={label} />
      <span>Any step</span>
    </label>
  );
}

/**
 * Admin → Users → one user → Beginner Mode: what they've done, and controls to unlock or lock
 * lessons, whole modules or the whole course for them, and to let them play a lesson's steps
 * in any order.
 */
export function UserLearning({
  userId,
  name,
  initial,
  stepCounts,
}: {
  userId: string;
  name: string;
  initial: LearnerState;
  /** Steps per lesson, for "Step 4 of 9". */
  stepCounts: Record<string, number>;
}) {
  const router = useRouter();
  const { push } = useToasts();
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  const statuses = lessonStatuses(state);
  const modules = moduleProgress(state);
  const level = learnLevelFor(state.xp);
  const allIds = LESSONS.map((l) => l.id);
  const overrides = Object.keys(state.access ?? {}).length;
  const disabled = busy !== null;

  const apply = (key: string, ids: string[], access: Access | null, steps: boolean | null) => {
    setBusy(key);
    startTransition(async () => {
      const res = await setLearnAccessAction(userId, ids, access, steps);
      push({ kind: res.ok ? "success" : "error", title: res.message ?? (res.ok ? "Saved" : "Couldn't save") });
      if (res.ok && res.state) setState(res.state);
      else if (!res.ok) router.refresh();
      setBusy(null);
    });
  };

  const stats: { label: string; value: string }[] = [
    { label: "Learning level", value: `${level.emoji} ${level.name}` },
    { label: "Learning XP", value: state.xp.toLocaleString() },
    { label: "Lessons", value: `${state.lessonsCompleted} of ${LESSONS.length}` },
    { label: "Modules", value: `${state.modulesCompleted} of ${MODULES.length}` },
    { label: "Streak (best)", value: `${state.streak} (${state.bestStreak})` },
    { label: "Last active", value: state.lastActiveDay ?? "never" },
    { label: "Daily goal", value: `${state.todayLessons}/${state.dailyGoal} today` },
    { label: "Time zone", value: state.timeZone },
  ];

  return (
    <div className="space-y-4">
      <div className="clay rounded-3xl p-4 sm:p-5">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          {stats.map((s) => (
            <div key={s.label} className="min-w-0">
              <dt className="text-[11px] font-bold uppercase tracking-wide text-ink-500">{s.label}</dt>
              <dd className="truncate font-mono text-sm font-semibold text-ink-900">{s.value}</dd>
            </div>
          ))}
        </dl>
        {state.isAdmin && (
          <p className="mt-4 rounded-2xl bg-violet-50 p-3 text-sm font-semibold text-violet-900 ring-1 ring-violet-200">
            {name} is an admin, so every lesson and step is already open to them. These settings only take effect if
            their role changes.
          </p>
        )}
        <div className="mt-4 flex flex-col gap-3 border-t border-ink-100 pt-4 lg:flex-row lg:items-center">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-extrabold text-ink-900">Whole course</p>
            <p className="text-xs text-ink-500">
              {overrides ? `${overrides} lesson${overrides === 1 ? " has" : "s have"} an override.` : "No overrides."}{" "}
              Normal: each lesson opens when the one before it is complete.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <AccessPicker
              value={commonAccess(state, allIds)}
              onChange={(a) => apply("all", allIds, a, null)}
              label={`Access to every lesson for ${name}`}
              disabled={disabled}
            />
            <StepsSwitch
              checked={allIds.every((id) => state.access?.[id]?.stepsOpen)}
              onChange={(v) => apply("all-steps", allIds, null, v)}
              label={`Let ${name} jump to any step in every lesson`}
              disabled={disabled}
            />
            {busy?.startsWith("all") && (
              <LoaderCircle className="size-4 animate-spin text-ink-500" aria-label="Saving" />
            )}
          </div>
        </div>
      </div>

      {MODULES.map((mod, mi) => {
        const ids = mod.lessons.map((l) => l.id);
        const p = modules[mi];
        return (
          <section key={mod.id} className="clay overflow-hidden rounded-3xl" aria-labelledby={`admin-module-${mod.id}`}>
            <div className="flex flex-col gap-3 bg-white/50 p-4 lg:flex-row lg:items-center">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span
                  className="grid size-11 shrink-0 place-items-center rounded-2xl bg-white text-2xl shadow-clay-sm"
                  aria-hidden
                >
                  {mod.emoji}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-black uppercase tracking-[0.16em] text-ink-500">Module {mod.number}</p>
                  <h3 id={`admin-module-${mod.id}`} className="truncate font-extrabold text-ink-900">
                    {mod.title}
                  </h3>
                  <div className="mt-1 flex items-center gap-2">
                    <ProgressBar value={p.done / p.total} className="h-1.5 max-w-40" label={`${mod.title} progress`} />
                    <span className="font-mono text-[11px] font-bold text-ink-600">
                      {p.done}/{p.total}
                    </span>
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <AccessPicker
                  value={commonAccess(state, ids)}
                  onChange={(a) => apply(`m:${mod.id}`, ids, a, null)}
                  label={`Access to module ${mod.number}, ${mod.title}`}
                  disabled={disabled}
                />
                <StepsSwitch
                  checked={ids.every((id) => state.access?.[id]?.stepsOpen)}
                  onChange={(v) => apply(`m:${mod.id}`, ids, null, v)}
                  label={`Let ${name} jump to any step in module ${mod.number}`}
                  disabled={disabled}
                />
                {busy === `m:${mod.id}` && (
                  <LoaderCircle className="size-4 animate-spin text-ink-500" aria-label="Saving" />
                )}
              </div>
            </div>

            <ol className="divide-y divide-ink-100">
              {LESSONS.filter((l) => l.moduleId === mod.id).map((l) => {
                const status = statuses[l.id];
                const progress = state.lessons[l.id];
                const note = accessNote(state, l.id);
                const override = state.access?.[l.id];
                const style = STATUS_STYLE[status];
                const where = lessonStepLabel(state, l, stepCounts[l.id]);
                return (
                  <li key={l.id} className="flex flex-col gap-3 px-4 py-3 lg:flex-row lg:items-center">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span
                        className={cn(
                          "grid size-9 shrink-0 place-items-center rounded-full font-mono text-xs font-black shadow-clay-sm",
                          style.icon,
                        )}
                        aria-hidden
                      >
                        {status === "completed" ? (
                          <Check className="size-4" strokeWidth={3} />
                        ) : status === "locked" ? (
                          <Lock className="size-3.5" />
                        ) : (
                          l.position
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-bold text-ink-900">
                          {l.title}{" "}
                          <span className="font-mono text-[11px] font-semibold text-ink-500">{l.concept}</span>
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-semibold text-ink-500">
                          <span className={cn("rounded-full px-2 py-0.5 font-bold", style.chip)}>
                            {status === "locked" && note === "locked" ? "Locked by an admin" : style.label}
                          </span>
                          {where && <span>{where}</span>}
                          {progress?.status === "completed" && progress.completedAt && (
                            // Relative time differs between the server render and hydration.
                            <span suppressHydrationWarning>{timeAgo(progress.completedAt)}</span>
                          )}
                          {progress?.perfect && (
                            <span className="inline-flex items-center gap-0.5 text-amber-700">
                              <Star className="size-3 fill-current" aria-hidden /> perfect
                            </span>
                          )}
                          {progress && progress.status !== "completed" && (
                            <span>
                              Check {progress.checkDone ? "✓" : "–"} · Challenge {progress.challengeDone ? "✓" : "–"}
                            </span>
                          )}
                          {override?.stepsOpen && (
                            <span className="inline-flex items-center gap-1 text-sky-700">
                              <Footprints className="size-3" aria-hidden /> any step
                            </span>
                          )}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 pl-12 lg:pl-0">
                      <AccessPicker
                        value={override?.access ?? "default"}
                        onChange={(a) => apply(l.id, [l.id], a, null)}
                        label={`Access to ${l.title}`}
                        disabled={disabled}
                      />
                      <StepsSwitch
                        checked={!!override?.stepsOpen}
                        onChange={(v) => apply(l.id, [l.id], null, v)}
                        label={`Let ${name} jump to any step in ${l.title}`}
                        disabled={disabled}
                      />
                      <Link
                        href={`/learn/${l.id}`}
                        className="grid size-8 place-items-center rounded-xl text-ink-500 transition-all hover:bg-white hover:text-violet-700 hover:shadow-clay-sm"
                        aria-label={`Open ${l.title} yourself`}
                        title="Open this lesson (as you)"
                      >
                        <ExternalLink className="size-4" aria-hidden />
                      </Link>
                      {busy === l.id && (
                        <LoaderCircle className="size-4 animate-spin text-ink-500" aria-label="Saving" />
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>
        );
      })}
    </div>
  );
}

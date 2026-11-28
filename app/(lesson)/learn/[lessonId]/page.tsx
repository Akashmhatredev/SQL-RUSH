import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LessonPlayer } from "@/components/learn/lesson/LessonPlayer";
import { LESSONS, lessonOutline, moduleOutline } from "@/lib/learn/curriculum";
import { getLesson } from "@/lib/learn/lessons";

// Rendered per request (not prerendered) like the rest of the app: the root layout reads the
// session cookie, and a static page would treat a signed-in learner as a guest.

export async function generateMetadata({ params }: { params: Promise<{ lessonId: string }> }): Promise<Metadata> {
  const { lessonId } = await params;
  const outline = lessonOutline(lessonId);
  const lesson = getLesson(lessonId);
  if (!outline || !lesson) return {};
  return { title: `${outline.title} · Learn SQL`, description: lesson.summary };
}

/** ?step=3 (1-based), ?step=check or ?step=challenge → the player's step index. */
function parseStep(raw: string | string[] | undefined, stepCount: number): number | undefined {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (v === "check") return stepCount;
  if (v === "challenge") return stepCount + 1;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= stepCount ? n - 1 : undefined;
}

export default async function LessonPage({
  params,
  searchParams,
}: {
  params: Promise<{ lessonId: string }>;
  searchParams: Promise<{ step?: string | string[] }>;
}) {
  const [{ lessonId }, { step }] = await Promise.all([params, searchParams]);
  const outline = lessonOutline(lessonId);
  const lesson = getLesson(lessonId);
  if (!outline || !lesson) notFound();
  const mod = moduleOutline(outline.moduleId)!;
  const next = LESSONS[outline.position] ?? null;
  const prev = LESSONS[outline.position - 2] ?? null;
  // Only this lesson's content is sent to the browser. ?step= is honoured only for admins
  // and learners whose steps an admin opened (the player checks).
  return (
    <LessonPlayer
      key={lessonId}
      lesson={lesson}
      outline={outline}
      module={mod}
      next={next}
      prev={prev}
      startAt={parseStep(step, lesson.steps.length)}
    />
  );
}

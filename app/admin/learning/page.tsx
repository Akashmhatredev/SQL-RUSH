import { Map as MapIcon } from "lucide-react";
import Link from "next/link";
import { LearnOverviewView, type LessonSteps } from "@/components/admin/LearnOverviewView";
import { PageHeader } from "@/components/admin/PageHeader";
import { Button } from "@/components/ui/button";
import { LESSON_CONTENT } from "@/lib/learn/lessons";
import { createClient } from "@/lib/supabase/server";
import { getLearnOverview, type LearnOverview } from "@/services/admin";

export const metadata = { title: "Learning" };

export default async function AdminLearningPage() {
  const supabase = await createClient();
  let overview: LearnOverview | null = null;
  let error: string | null = null;
  try {
    overview = await getLearnOverview(supabase);
  } catch (e) {
    error = e instanceof Error ? e.message : "Couldn't load Beginner Mode stats.";
  }
  const content: Record<string, LessonSteps> = Object.fromEntries(
    Object.values(LESSON_CONTENT).map((l) => [l.id, { minutes: l.minutes, steps: l.steps.map((s) => s.title) }]),
  );

  return (
    <>
      <PageHeader
        title="Learning"
        description="Beginner Mode: open any lesson or step, and see how far learners have got."
        actions={
          <Button variant="primary" size="sm" asChild>
            <Link href="/learn">
              <MapIcon aria-hidden /> Open the roadmap
            </Link>
          </Button>
        }
      />
      <LearnOverviewView overview={overview} error={error} content={content} />
    </>
  );
}

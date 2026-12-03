import Link from "next/link";
import { getServerMe, getServerDashboardSummary } from "@/lib/server-api";
import {
  getGreeting,
  formatDateHeader,
  calculateMacroProgress,
  DEFAULT_PROTEIN_TARGET,
  DEFAULT_CARB_TARGET,
  DEFAULT_FAT_TARGET,
  DEFAULT_FIBER_TARGET,
  DashboardMeal,
} from "@/lib/dashboard-utils";
import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import { DashboardTelemetryStrip } from "@/components/dashboard/DashboardTelemetryStrip";
import { DashboardCharts } from "@/components/dashboard/DashboardCharts";
import { DashboardMealLog } from "@/components/dashboard/DashboardMealLog";
import { DashboardMacroTargets } from "@/components/dashboard/DashboardMacroTargets";

export const metadata = {
  title: "Dashboard Pasien | Jimamet",
  description: "Monitoring nutrisi harian, analisis kalori, dan evaluasi makronutrien.",
};

export default async function DashboardPage() {
  const [meRes, summaryRes] = await Promise.all([
    getServerMe(),
    getServerDashboardSummary(),
  ]);

  const user = meRes.data;
  const summary = summaryRes.data || {
    total_calories: 0,
    target_calories: 2000,
    total_protein: 0,
    total_carbs: 0,
    total_fat: 0,
    total_fiber: 0,
    meals: [],
    weekly_data: [],
  };

  const greeting = getGreeting();
  const dateFormatted = formatDateHeader();
  const progress = calculateMacroProgress(summary);
  const displayName = user?.full_name?.split(" ")[0] || user?.username || "Pasien";

  const proteinTarget = summaryRes.data?.target_protein || DEFAULT_PROTEIN_TARGET;
  const carbTarget = summaryRes.data?.target_carbs || DEFAULT_CARB_TARGET;
  const fatTarget = summaryRes.data?.target_fat || DEFAULT_FAT_TARGET;
  const fiberTarget = summaryRes.data?.target_fiber || DEFAULT_FIBER_TARGET;

  const macroProgressBars = [
    { name: "Protein", value: progress.protein, target: proteinTarget, unit: "g", color: "#c85a32" },
    { name: "Karbohidrat", value: progress.carbs, target: carbTarget, unit: "g", color: "#d9822b" },
    { name: "Lemak", value: progress.fat, target: fatTarget, unit: "g", color: "#2b6f77" },
    { name: "Serat", value: Math.round((summary.total_fiber || 0) * 10) / 10, target: fiberTarget, unit: "g", color: "#588157" },
  ];

  const meals = (summary.meals || []) as DashboardMeal[];
  const excessCalories = Math.round(progress.calories - progress.calorieTarget);

  return (
    <div className="flex flex-col gap-6">
      {/* ── Page Header (SSR Pre-rendered) ── */}
      <DashboardHeader
        greeting={greeting}
        displayName={displayName}
        dateFormatted={dateFormatted}
      />

      {/* ── Calorie Excess Clinical Warning Banner ── */}
      {excessCalories > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-macro-protein/30 bg-macro-protein/8 px-5 py-4">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-macro-protein text-white font-mono text-sm font-bold">
              !
            </span>
            <div>
              <h3 className="font-headline text-sm font-bold text-on-surface">
                Asupan Energi Melebihi Target Harian (+{excessCalories.toLocaleString("id-ID")} kkal)
              </h3>
              <p className="mt-0.5 text-xs text-on-surface-variant leading-relaxed">
                Pertimbangkan pengurangan porsi pada jadwal makan berikutnya dan pilih alternatif menu rendah kalori tinggi serat/protein.
              </p>
            </div>
          </div>
          <Link
            href="/dashboard/coach"
            className="shrink-0 rounded-md bg-primary px-3.5 py-2 font-headline text-xs font-semibold text-on-primary no-underline transition-colors hover:bg-primary-container"
          >
            Tanya Alternatif Menu di NutriCoach →
          </Link>
        </div>
      )}

      {/* ── 4-Column Clinical Telemetry Strip ── */}
      <DashboardTelemetryStrip
        progress={progress}
        targets={{
          protein: proteinTarget,
          carbs: carbTarget,
          fat: fatTarget,
        }}
      />

      {/* ── Charts Row (Interactive Client Component) ── */}
      <DashboardCharts
        weeklyData={summary.weekly_data || []}
        todayCalories={progress.calories}
        targetCalories={progress.calorieTarget}
        protein={progress.protein}
        carbs={progress.carbs}
        fat={progress.fat}
      />

      {/* ── Bottom Row (Log Konsumsi & Target Makronutrien) ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <DashboardMealLog meals={meals} />
        <DashboardMacroTargets macroProgressBars={macroProgressBars} />
      </div>
    </div>
  );
}

export interface DashboardMeal {
  id?: number | string;
  food_name?: string;
  nama_makanan?: string;
  recorded_at?: string;
  tanggal?: string;
  calories?: number;
  kalori?: number;
  protein?: number;
  carbs?: number;
  fat?: number;
}

export const DEFAULT_CALORIE_TARGET = 2000;
export const DEFAULT_PROTEIN_TARGET = 60;
export const DEFAULT_CARB_TARGET = 200;
export const DEFAULT_FAT_TARGET = 60;
export const DEFAULT_FIBER_TARGET = 25;

export interface MacroProgress {
  calories: number;
  calorieTarget: number;
  caloriePct: number;
  protein: number;
  proteinPct: number;
  carbs: number;
  carbPct: number;
  fat: number;
  fatPct: number;
}

const WIB_TIMEZONE = "Asia/Jakarta";

export function getGreeting(now: Date = new Date()): string {
  const h = Number(
    new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hour12: false,
      timeZone: WIB_TIMEZONE,
    }).format(now)
  );
  if (h >= 5 && h < 11) return "Selamat Pagi";
  if (h >= 11 && h < 15) return "Selamat Siang";
  if (h >= 15 && h < 18) return "Selamat Sore";
  return "Selamat Malam";
}

export function formatTime(iso?: string): string {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleTimeString("id-ID", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: WIB_TIMEZONE,
    });
  } catch {
    return "-";
  }
}

export function formatDateHeader(now: Date = new Date()): string {
  return now.toLocaleDateString("id-ID", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: WIB_TIMEZONE,
  });
}

export function calculateMacroProgress(summary: {
  total_calories?: number;
  target_calories?: number;
  target_protein?: number;
  target_carbs?: number;
  target_fat?: number;
  total_protein?: number;
  total_carbs?: number;
  total_fat?: number;
}): MacroProgress {
  const calorieTarget = summary.target_calories || DEFAULT_CALORIE_TARGET;
  const proteinTarget = summary.target_protein || DEFAULT_PROTEIN_TARGET;
  const carbTarget = summary.target_carbs || DEFAULT_CARB_TARGET;
  const fatTarget = summary.target_fat || DEFAULT_FAT_TARGET;

  const calories = summary.total_calories || 0;
  const caloriePct = Math.min((calories / calorieTarget) * 100, 100);

  const protein = Number(summary.total_protein) || 0;
  const proteinPct = Math.min((protein / proteinTarget) * 100, 100);

  const carbs = Number(summary.total_carbs) || 0;
  const carbPct = Math.min((carbs / carbTarget) * 100, 100);

  const fat = Number(summary.total_fat) || 0;
  const fatPct = Math.min((fat / fatTarget) * 100, 100);

  return {
    calories,
    calorieTarget,
    caloriePct,
    protein,
    proteinPct,
    carbs,
    carbPct,
    fat,
    fatPct,
  };
}

export function buildWeeklyCalorieData(
  weeklyData: Array<{ date: string; calories: number }> = [],
  todayCalories: number = 0,
  targetCalories: number = DEFAULT_CALORIE_TARGET
) {
  return Array.from({ length: 7 }).map((_, i) => {
    const d = new Date(Date.now() - (6 - i) * 86_400_000);
    // Align with backend WIB (Asia/Jakarta) ISO date keys regardless of server UTC timezone
    const isoDate = new Intl.DateTimeFormat("en-CA", { timeZone: WIB_TIMEZONE }).format(d);
    const dayName = d.toLocaleDateString("id-ID", { weekday: "short", timeZone: WIB_TIMEZONE });
    const apiDay = weeklyData.find((w) => w.date === isoDate);
    const val = apiDay ? apiDay.calories : 0;

    if (i === 6) {
      return { day: "Hari Ini", value: todayCalories, target: targetCalories };
    }
    return { day: dayName, value: val, target: targetCalories };
  });
}

export function buildNutrientDonutSegments(
  prot: number,
  carbs: number,
  fat: number
) {
  const rawSum = prot + carbs + fat;
  const total = rawSum || 1;

  return {
    rawSum,
    segments: [
      { name: "Protein", pct: rawSum ? Math.round((prot / total) * 100) : 0, color: "#c85a32", value: prot },
      { name: "Karbohidrat", pct: rawSum ? Math.round((carbs / total) * 100) : 0, color: "#d9822b", value: carbs },
      { name: "Lemak", pct: rawSum ? Math.round((fat / total) * 100) : 0, color: "#2b6f77", value: fat },
    ],
  };
}

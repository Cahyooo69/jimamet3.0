import { formatFoodLabel } from "@/lib/food-labels";

export interface MealRecord {
  id: string;
  date: string;
  time: string;
  recordedAt: string;
  name: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  imageUrl: string | null;
}

const WIB_TIMEZONE = "Asia/Jakarta";

export function formatDate(isoStr: string): string {
  try {
    const d = new Date(isoStr);
    return d.toLocaleDateString("id-ID", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: WIB_TIMEZONE,
    });
  } catch {
    return isoStr;
  }
}

export function formatTime(isoStr: string): string {
  try {
    const d = new Date(isoStr);
    return d.toLocaleTimeString("id-ID", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: WIB_TIMEZONE,
    });
  } catch {
    return "-";
  }
}

export function mapRawFoodRecords(data: unknown[]): MealRecord[] {
  if (!Array.isArray(data)) return [];

  return data.map((item) => {
    const r = item as Record<string, unknown>;
    const images = r.images as Record<string, unknown> | null;
    const imageUrl = (images?.file_path as string) || (r.image as string) || (r.gambar_url as string) || null;
    const rawDate = (r.tanggal as string) || (r.recorded_at as string) || new Date().toISOString();

    return {
      id: (r.id_analysis as string) || (r.id as string) || Math.random().toString(),
      date: formatDate(rawDate),
      time: formatTime(rawDate),
      recordedAt: rawDate,
      name: formatFoodLabel((r.nama_makanan as string) || (r.food_name as string) || "Makanan"),
      calories: Number((r.kalori as number) ?? (r.calories as number) ?? 0) || 0,
      protein: Number((r.protein as number) ?? 0) || 0,
      carbs: Number((r.karbohidrat as number) ?? (r.carbs as number) ?? 0) || 0,
      fat: Number((r.lemak as number) ?? (r.fat as number) ?? 0) || 0,
      fiber: Number((r.fiber as number) ?? 0) || 0,
      sugar: Number((r.sugar as number) ?? 0) || 0,
      imageUrl,
    };
  });
}

export function filterMealRecords(records: MealRecord[], searchQuery: string): MealRecord[] {
  const query = searchQuery.trim().toLowerCase();
  if (!query) return records;
  return records.filter((item) => (item.name || "").toLowerCase().includes(query));
}

export function groupMealsByDateHeader(meals: MealRecord[]): Record<string, MealRecord[]> {
  return meals.reduce<Record<string, MealRecord[]>>((acc, item) => {
    if (!acc[item.date]) acc[item.date] = [];
    acc[item.date].push(item);
    return acc;
  }, {});
}

export function calculateMacroSummary(meals: MealRecord[]) {
  return {
    totalCal: meals.reduce((s, i) => s + i.calories, 0),
    totalProtein: Math.round(meals.reduce((s, i) => s + i.protein, 0) * 10) / 10,
    totalCarbs: Math.round(meals.reduce((s, i) => s + i.carbs, 0) * 10) / 10,
    totalFat: Math.round(meals.reduce((s, i) => s + i.fat, 0) * 10) / 10,
  };
}

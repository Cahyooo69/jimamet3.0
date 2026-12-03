import { formatFoodLabel } from "@/lib/food-labels";
import {
  AnalysisResult,
  BaseNutrition,
  DetectionBox,
  NutrientResult,
  generateNutritionFeedback,
} from "@/lib/food-detection";
import type { CatalogFoodItem } from "@/lib/api";

export const MIN_PORTION_GRAMS = 1;
export const MAX_PORTION_GRAMS = 2000;

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function clampGrams(grams: number, fallback = 100): number {
  const num = Number(grams);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(MIN_PORTION_GRAMS, Math.min(MAX_PORTION_GRAMS, Math.round(num)));
}

function buildNutrientRows(
  protein: number,
  carbs: number,
  fat: number,
  fiber: number,
  sugar: number
): NutrientResult[] {
  return [
    {
      name: "Protein",
      value: protein,
      unit: "g",
      pct: Math.min(100, Math.round((protein / 50) * 100)),
      color: "#c85a32",
    },
    {
      name: "Karbohidrat",
      value: carbs,
      unit: "g",
      pct: Math.min(100, Math.round((carbs / 300) * 100)),
      color: "#d9822b",
    },
    {
      name: "Lemak",
      value: fat,
      unit: "g",
      pct: Math.min(100, Math.round((fat / 65) * 100)),
      color: "#2b6f77",
    },
    {
      name: "Serat",
      value: fiber,
      unit: "g",
      pct: Math.min(100, Math.round((fiber / 25) * 100)),
      color: "#588157",
    },
    {
      name: "Gula",
      value: sugar,
      unit: "g",
      pct: Math.min(100, Math.round((sugar / 50) * 100)),
      color: "#a8385d",
    },
  ];
}

export function scaleAnalysisResultByGrams(
  baseResult: AnalysisResult,
  grams: number
): AnalysisResult {
  if (baseResult.nutritionUnavailable) {
    return baseResult;
  }

  const base = baseResult.baseNutrition;
  const refGrams = base.servingGrams > 0 ? base.servingGrams : 100;
  const unit = base.servingUnit || "g";
  const targetGrams = clampGrams(grams, refGrams);
  const scale = targetGrams / refGrams;

  const calories = Math.round(base.calories * scale);
  const protein = round1(base.protein * scale);
  const carbs = round1(base.carbs * scale);
  const fat = round1(base.fat * scale);
  const fiber = round1(base.fiber * scale);
  const sugar = round1(base.sugar * scale);

  const isDefaultPortion = targetGrams === refGrams;
  const multiplierText = round1(scale);
  const portionLabel = isDefaultPortion
    ? `${targetGrams}${unit} (1× porsi standar)`
    : `${targetGrams}${unit} (${multiplierText}× dari ${refGrams}${unit})`;

  return {
    ...baseResult,
    calories,
    portion: portionLabel,
    portionGrams: targetGrams,
    nutrients: buildNutrientRows(protein, carbs, fat, fiber, sugar),
    recommendation: isDefaultPortion
      ? baseResult.recommendation
      : generateNutritionFeedback(baseResult.foodName, calories, protein, carbs, fat),
  };
}

export function buildAnalysisResultFromCatalog(
  item: CatalogFoodItem,
  grams?: number
): AnalysisResult {
  const defaultGrams = clampGrams(item.serving_grams || 100, 100);
  const targetGrams = clampGrams(grams ?? defaultGrams, defaultGrams);
  const defaultScale = defaultGrams / 100;

  const baseNutrition: BaseNutrition = {
    calories: (Number(item.calories_100g) || 0) * defaultScale,
    protein: (Number(item.protein_100g) || 0) * defaultScale,
    carbs: (Number(item.carbs_100g) || 0) * defaultScale,
    fat: (Number(item.fat_100g) || 0) * defaultScale,
    fiber: (Number(item.fiber_100g) || 0) * defaultScale,
    sugar: (Number(item.sugar_100g) || 0) * defaultScale,
    servingGrams: defaultGrams,
    servingUnit: "g",
  };

  const displayName = formatFoodLabel(item.food_name);
  const isNutritionist = item.source === "nutritionist";
  const defaultCals = Math.round(baseNutrition.calories);
  const defaultProt = round1(baseNutrition.protein);
  const defaultCarbs = round1(baseNutrition.carbs);
  const defaultFat = round1(baseNutrition.fat);
  const defaultFiber = round1(baseNutrition.fiber);
  const defaultSugar = round1(baseNutrition.sugar);

  const baseResult: AnalysisResult = {
    foodName: displayName,
    confidence: 100,
    calories: defaultCals,
    portion: `${defaultGrams}g (1× porsi standar)`,
    portionGrams: defaultGrams,
    baseNutrition,
    nutrients: buildNutrientRows(
      defaultProt,
      defaultCarbs,
      defaultFat,
      defaultFiber,
      defaultSugar
    ),
    tags: isNutritionist
      ? ["Tervalidasi Ahli Gizi", "Input Manual"]
      : ["Data Gizi Indonesia", "Input Manual"],
    recommendation: generateNutritionFeedback(
      displayName,
      defaultCals,
      defaultProt,
      defaultCarbs,
      defaultFat
    ),
    nutritionUnavailable: false,
  };

  return targetGrams === defaultGrams
    ? baseResult
    : scaleAnalysisResultByGrams(baseResult, targetGrams);
}

export function buildAnalysisResultFromDetection(top: DetectionBox): AnalysisResult {
  const nut = top.nutrition || {};
  const cals = Math.round(Number(nut.calories) || 0);
  const protein = round1(Number(nut.protein) || 0);
  const carbs = round1(Number(nut.carbs) || 0);
  const fat = round1(Number(nut.fat) || 0);
  const fiber = round1(Number(nut.fiber) || 0);
  const sugar = round1(Number(nut.sugar) || 0);
  const servingGrams = clampGrams(Number(nut.serving_size) || 100, 100);
  const servingUnit = nut.serving_unit || "g";
  const isUnavailable = nut.source === "unavailable" || nut.source === "unmatched";

  const baseNutrition: BaseNutrition = {
    calories: Number(nut.calories) || 0,
    protein: Number(nut.protein) || 0,
    carbs: Number(nut.carbs) || 0,
    fat: Number(nut.fat) || 0,
    fiber: Number(nut.fiber) || 0,
    sugar: Number(nut.sugar) || 0,
    servingGrams,
    servingUnit,
  };

  const portionLabel =
    Number(nut.serving_size) > 0
      ? `~${servingGrams}${servingUnit} (1× porsi standar)`
      : `100${servingUnit} (1× porsi standar)`;

  return {
    foodName: formatFoodLabel(top.food_name),
    confidence: top.confidence,
    calories: cals,
    portion: portionLabel,
    portionGrams: servingGrams,
    baseNutrition,
    nutrients: buildNutrientRows(protein, carbs, fat, fiber, sugar),
    tags: isUnavailable
      ? ["Data Tidak Tersedia"]
      : nut.source === "nutritionist"
      ? ["Tervalidasi Ahli Gizi", "Real-time Low Latency"]
      : nut.source === "csv"
      ? ["Data Akurat (Dataset)", "Real-time Low Latency"]
      : nut.source?.startsWith("rag_ai")
      ? ["Estimasi AI + Referensi RAG"]
      : ["Estimasi AI"],
    recommendation: isUnavailable
      ? "Layanan AI sedang tidak tersedia. Silakan coba analisis ulang beberapa saat lagi."
      : nut.source === "nutritionist"
      ? "Data kalori dan makronutrisi divalidasi langsung oleh Ahli Gizi di katalog Jimamet."
      : nut.source === "csv"
      ? "Data kalori dan makronutrisi divalidasi langsung dari basis data gizi makanan Indonesia."
      : nut.source?.startsWith("rag_ai")
      ? "Estimasi makronutrisi dipandu oleh referensi pangan terdekat dari basis data gizi makanan Indonesia (RAG)."
      : "Nutrisi di atas merupakan estimasi model berdasarkan komposisi porsi makanan standar.",
    nutritionUnavailable: isUnavailable,
  };
}

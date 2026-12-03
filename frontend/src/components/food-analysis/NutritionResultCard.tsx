"use client";

import { useEffect, useState } from "react";
import { AnalysisResult } from "@/lib/food-detection";
import { MAX_PORTION_GRAMS, MIN_PORTION_GRAMS } from "@/lib/food-analysis-utils";

const MULTIPLIER_PRESETS = [
  { label: "0.5×", factor: 0.5 },
  { label: "1×", factor: 1 },
  { label: "1.5×", factor: 1.5 },
  { label: "2×", factor: 2 },
] as const;

const GRAM_PRESETS = [50, 100, 150, 200, 250] as const;

interface NutritionResultCardProps {
  result: AnalysisResult;
  portionGrams: number;
  basePortionGrams: number;
  onPortionChange: (grams: number) => void;
  saveStatus: "" | "saving" | "saved";
  onSave: () => void;
  onReset: () => void;
}

export function NutritionResultCard({
  result,
  portionGrams,
  basePortionGrams,
  onPortionChange,
  saveStatus,
  onSave,
  onReset,
}: NutritionResultCardProps) {
  const [draftGrams, setDraftGrams] = useState<string | null>(null);
  useEffect(() => {
    setDraftGrams(null);
  }, [result.foodName, basePortionGrams]);
  const unit = result.baseNutrition?.servingUnit || "g";
  const displayedGrams = draftGrams ?? String(portionGrams);

  const applyPortion = (next: number) => {
    setDraftGrams(null);
    onPortionChange(next);
  };

  const handleGramsInputChange = (raw: string) => {
    setDraftGrams(raw);
    const parsed = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(parsed) && parsed >= MIN_PORTION_GRAMS && parsed <= MAX_PORTION_GRAMS) {
      onPortionChange(parsed);
    }
  };

  const handleGramsBlur = () => {
    if (draftGrams === null) return;
    const parsed = Number(draftGrams);
    setDraftGrams(null);
    if (!Number.isFinite(parsed) || parsed < MIN_PORTION_GRAMS) {
      return;
    }
    const clamped = Math.max(MIN_PORTION_GRAMS, Math.min(MAX_PORTION_GRAMS, Math.round(parsed)));
    onPortionChange(clamped);
  };

  const stepPortion = (delta: number) => {
    const next = Math.max(MIN_PORTION_GRAMS, Math.min(MAX_PORTION_GRAMS, portionGrams + delta));
    applyPortion(next);
  };

  return (
    <div className="bg-surface-lowest border border-surface-high rounded-lg p-6 flex flex-col gap-5">
      {/* Food Header */}
      <div className="flex justify-between items-start gap-3 pb-4 border-b border-surface-container">
        <div>
          <h2 className="font-headline text-xl font-bold text-on-surface tracking-tight">{result.foodName}</h2>
          <span className="font-mono text-xs text-outline">{result.portion}</span>
        </div>
        <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-primary-fixed text-primary rounded-sm font-mono text-[11px] font-semibold shrink-0">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
            <polyline points="22 4 12 14.01 9 11.01" />
          </svg>
          {result.confidence}% akurat
        </div>
      </div>

      {/* Calorie Ring */}
      <div className="flex items-center gap-5 p-4 bg-surface-low border border-surface-high rounded-md">
        <div className="shrink-0">
          <svg viewBox="0 0 120 120" width="110" height="110">
            <circle cx="60" cy="60" r="50" fill="none" stroke="var(--surface-container)" strokeWidth="10" />
            <circle cx="60" cy="60" r="50" fill="none" stroke="#143625" strokeWidth="10" strokeDasharray={`${Math.min(1, result.calories / 800) * 314} 314`} strokeLinecap="round" transform="rotate(-90 60 60)" />
            <text x="60" y="56" textAnchor="middle" fontSize="22" fontWeight="700" fill="var(--on-surface)" fontFamily="Space Mono, monospace">
              {result.calories}
            </text>
            <text x="60" y="72" textAnchor="middle" fontSize="11" fill="var(--outline)" fontFamily="Space Mono, monospace">
              kkal
            </text>
          </svg>
        </div>
        <div className="flex flex-wrap gap-2">
          {result.tags.map((tag) => (
            <span key={tag} className="px-2.5 py-1 rounded-sm font-mono text-[11px] font-semibold bg-surface-lowest border border-surface-high text-on-surface">
              {tag}
            </span>
          ))}
        </div>
      </div>

      {/* Unified Portion Adjuster (for both AI-detected & manual catalog foods) */}
      {!result.nutritionUnavailable && (
        <div className="flex flex-col gap-3 rounded-md border border-primary/20 bg-surface-low/80 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="result-portion-grams" className="font-mono text-[11px] font-semibold uppercase tracking-wider text-primary">
              Atur Porsi ({unit})
            </label>
            {portionGrams !== basePortionGrams ? (
              <button
                type="button"
                onClick={() => applyPortion(basePortionGrams)}
                className="cursor-pointer font-mono text-[11px] font-semibold text-primary hover:underline"
              >
                Reset ke standar ({basePortionGrams}{unit})
              </button>
            ) : (
              <span className="font-mono text-[11px] text-outline">
                Standar: {basePortionGrams}{unit}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center rounded-md border border-surface-high bg-surface-lowest overflow-hidden">
              <button
                type="button"
                aria-label="Kurangi 25 gram"
                onClick={() => stepPortion(-25)}
                disabled={portionGrams <= MIN_PORTION_GRAMS}
                className="px-2.5 py-2 font-mono text-xs font-bold text-on-surface-variant hover:bg-surface-low hover:text-on-surface cursor-pointer transition-colors disabled:opacity-40"
              >
                −25
              </button>
              <input
                id="result-portion-grams"
                type="number"
                inputMode="numeric"
                min={MIN_PORTION_GRAMS}
                max={MAX_PORTION_GRAMS}
                step={5}
                value={displayedGrams}
                onChange={(e) => handleGramsInputChange(e.target.value)}
                onBlur={handleGramsBlur}
                className="w-20 border-x border-surface-high bg-transparent px-2 py-2 text-center font-mono text-sm font-bold text-on-surface outline-none focus:bg-primary-fixed/20"
              />
              <button
                type="button"
                aria-label="Tambah 25 gram"
                onClick={() => stepPortion(25)}
                disabled={portionGrams >= MAX_PORTION_GRAMS}
                className="px-2.5 py-2 font-mono text-xs font-bold text-on-surface-variant hover:bg-surface-low hover:text-on-surface cursor-pointer transition-colors disabled:opacity-40"
              >
                +25
              </button>
            </div>
            <span className="font-mono text-xs font-semibold text-on-surface-variant">{unit}</span>

            <div className="flex flex-wrap items-center gap-1.5 ml-auto">
              {MULTIPLIER_PRESETS.map((preset) => {
                const target = Math.max(
                  MIN_PORTION_GRAMS,
                  Math.min(MAX_PORTION_GRAMS, Math.round(basePortionGrams * preset.factor))
                );
                const active = portionGrams === target;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => applyPortion(target)}
                    className={`cursor-pointer rounded-md px-2.5 py-1.5 font-mono text-[11px] font-semibold transition-colors ${
                      active
                        ? "bg-primary text-on-primary"
                        : "border border-surface-high bg-surface-lowest text-on-surface-variant hover:border-primary/40 hover:text-on-surface"
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[10px] text-outline mr-1">Cepat:</span>
            {GRAM_PRESETS.map((g) => {
              const active = portionGrams === g;
              return (
                <button
                  key={g}
                  type="button"
                  onClick={() => applyPortion(g)}
                  className={`cursor-pointer rounded-full px-2.5 py-0.5 font-mono text-[11px] font-medium transition-colors ${
                    active
                      ? "bg-primary-fixed text-primary border border-primary/30 font-semibold"
                      : "border border-surface-high bg-surface-lowest text-on-surface-variant hover:border-outline-variant hover:text-on-surface"
                  }`}
                >
                  {g}{unit}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {result.nutritionUnavailable && (
        <div className="flex gap-3 p-3.5 rounded-md bg-error-container text-error border border-error/25 text-xs">
          <div>
            <h4 className="font-bold mb-0.5">Data Nutrisi Tidak Tersedia</h4>
            <p>Layanan mengalami gangguan sementara. Silakan coba lagi beberapa saat kemudian.</p>
          </div>
        </div>
      )}

      {/* Nutrients List */}
      <div className="flex flex-col gap-3">
        <h4 className="font-mono text-[11px] font-semibold uppercase tracking-wider text-outline">Detail Komposisi Makronutrien</h4>
        {result.nutrients.map((n) => (
          <div key={n.name} className="grid grid-cols-[100px_1fr_64px] items-center gap-3">
            <span className="text-[13px] font-medium text-on-surface">{n.name}</span>
            <div className="h-1.5 bg-surface-container rounded-full overflow-hidden">
              <div className="h-full rounded-full transition-all duration-300" style={{ width: `${n.pct}%`, background: n.color }} />
            </div>
            <span className="font-mono text-xs font-semibold text-on-surface text-right tabular-nums">
              {n.value} {n.unit}
            </span>
          </div>
        ))}
      </div>

      {/* NutriCoach Recommendation */}
      <div className="flex gap-3 p-4 rounded-md bg-surface-low border border-surface-high">
        <div className="w-8 h-8 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="16" x2="12" y2="12" />
            <line x1="12" y1="8" x2="12.01" y2="8" />
          </svg>
        </div>
        <div>
          <h4 className="font-headline text-xs font-bold text-on-surface mb-1">Catatan Klinis NutriCoach</h4>
          <p className="text-xs text-on-surface-variant leading-relaxed">{result.recommendation}</p>
        </div>
      </div>

      {/* Action Buttons */}
      <div className="flex gap-2.5 pt-2">
        <button
          className="flex-1 inline-flex items-center justify-center gap-2 py-3 px-4 bg-primary hover:bg-primary-container text-on-primary border-none rounded-md font-headline text-[13px] font-semibold cursor-pointer transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
          onClick={onSave}
          disabled={saveStatus !== "" || result.nutritionUnavailable}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
            <polyline points="17 21 17 13 7 13 7 21" />
            <polyline points="7 3 7 8 15 8" />
          </svg>
          {saveStatus === "saving" ? "Menyimpan..." : saveStatus === "saved" ? "✓ Tersimpan!" : "Simpan ke Riwayat"}
        </button>
        <button onClick={onReset} className="py-3 px-4 bg-surface-lowest hover:bg-surface-low text-on-surface border border-surface-high rounded-md font-headline text-[13px] font-semibold cursor-pointer transition-colors">
          Reset
        </button>
      </div>
    </div>
  );
}

import { getServerConsultations, getServerMe } from "@/lib/server-api";
import { ConsultationListView, ConsultationItem, ConsultationFilter } from "@/components/nutritionist/ConsultationListView";

const VALID_FILTERS: ConsultationFilter[] = ["semua", "pending", "active", "completed", "cancelled"];

export default async function KonsultasiPage({
  searchParams,
}: {
  searchParams?: Promise<{ status?: string }>;
}) {
  const [res, meRes, resolvedParams] = await Promise.all([
    getServerConsultations(),
    getServerMe("ahli_gizi"),
    searchParams ?? Promise.resolve({} as { status?: string }),
  ]);
  const initialConsultations: ConsultationItem[] = res.ok && Array.isArray(res.data) ? res.data : [];
  const rawFilter = resolvedParams?.status as ConsultationFilter | undefined;
  const initialFilter: ConsultationFilter = rawFilter && VALID_FILTERS.includes(rawFilter) ? rawFilter : "semua";
  const currentNutritionist = meRes.ok && meRes.data
    ? { id: meRes.data.id, username: meRes.data.username, full_name: meRes.data.full_name }
    : null;

  return (
    <ConsultationListView
      initialConsultations={initialConsultations}
      initialFilter={initialFilter}
      currentNutritionist={currentNutritionist}
    />
  );
}

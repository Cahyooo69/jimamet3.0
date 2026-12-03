import Link from "next/link";
import { getServerPatientDetails, getServerChat } from "@/lib/server-api";
import {
  PatientDetailClient,
  PatientProfile,
  FoodRecord,
  ChatMsg,
} from "@/components/nutritionist/PatientDetailClient";

export default async function ConsultationChatPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id: consultationId } = await params;

  const [detailsRes, chatRes] = await Promise.all([
    getServerPatientDetails(consultationId),
    getServerChat(consultationId),
  ]);

  if (detailsRes.status === 403 || chatRes.status === 403) {
    return (
      <div className="mx-auto max-w-lg rounded-xl border border-surface-high bg-surface-lowest p-8 text-center">
        <h2 className="font-headline text-lg font-bold text-on-surface">
          Konsultasi Sedang Ditangani Ahli Gizi Lain
        </h2>
        <p className="mt-2 text-sm text-on-surface-variant">
          Sesi konsultasi ini terkunci untuk menjaga privasi dan konsistensi penanganan klinis.
        </p>
        <Link
          href="/ahli-gizi/pasien"
          className="mt-5 inline-flex items-center rounded-md bg-primary px-4 py-2 text-xs font-semibold text-on-primary no-underline hover:bg-primary-container"
        >
          Kembali ke Antrean Konsultasi
        </Link>
      </div>
    );
  }

  if (!detailsRes.ok || !detailsRes.data) {
    return (
      <div className="mx-auto max-w-lg rounded-xl border border-surface-high bg-surface-lowest p-8 text-center">
        <h2 className="font-headline text-lg font-bold text-on-surface">
          Konsultasi Tidak Ditemukan
        </h2>
        <p className="mt-2 text-sm text-on-surface-variant">
          Sesi ini mungkin sudah dihapus atau tautan tidak valid.
        </p>
        <Link
          href="/ahli-gizi/pasien"
          className="mt-5 inline-flex items-center rounded-md bg-primary px-4 py-2 text-xs font-semibold text-on-primary no-underline hover:bg-primary-container"
        >
          Kembali ke Antrean Konsultasi
        </Link>
      </div>
    );
  }

  const details = detailsRes.data;
  const initialProfile = (details.profile as PatientProfile | null) || null;
  const initialFoodHistory = (details.food_history as FoodRecord[]) || [];
  const initialFoodHistoryError = Boolean(details.food_history_error);
  const rawStatus = details.consultation?.status || "pending";
  const initialHandledBy = details.consultation?.handled_by || "";
  const initialStatus =
    rawStatus === "pending" && initialHandledBy.trim() ? "active" : rawStatus;
  const initialCatatan = details.consultation?.nutritionist_notes || "";
  const initialCoachMessage = details.consultation?.coach_message || "";
  const initialChat = (chatRes.data as ChatMsg[]) || [];

  return (
    <PatientDetailClient
      consultationId={consultationId}
      initialProfile={initialProfile}
      initialFoodHistory={initialFoodHistory}
      initialFoodHistoryError={initialFoodHistoryError}
      initialStatus={initialStatus}
      initialHandledBy={initialHandledBy}
      initialCoachMessage={initialCoachMessage}
      initialCatatan={initialCatatan}
      initialChat={initialChat}
    />
  );
}

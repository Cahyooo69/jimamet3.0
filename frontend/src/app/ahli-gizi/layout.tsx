"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { apiGetMe, apiListConsultations, apiListFoodRequests, apiLogout } from "@/lib/api";

const MIN_MENU_WIDTH = 180;
const MAX_MENU_WIDTH = 360;
const DEFAULT_MENU_WIDTH = 240;

export default function AhliGiziLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [user, setUser] = useState<{ full_name?: string; specialization?: string; spesialisasi?: string } | null>(null);
  const [pendingCatalogCount, setPendingCatalogCount] = useState(0);
  const [pendingConsultCount, setPendingConsultCount] = useState(0);
  const [sessionError, setSessionError] = useState("");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [desktopMenuOpen, setDesktopMenuOpen] = useState(true);
  const [menuWidth, setMenuWidth] = useState(DEFAULT_MENU_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
  const draggingRef = useRef(false);

  useEffect(() => {
    let active = true;
    apiGetMe()
      .then(async ({ ok, status, data }) => {
        if (!active) return;
        if (status === 401) {
          router.replace("/login?role=ahli_gizi");
          return;
        }
        if (!ok) {
          setSessionError("Gagal memverifikasi sesi portal Ahli Gizi.");
          return;
        }
        const role = data?.role;
        if (role !== "nutritionist" && role !== "ahli_gizi") {
          await apiLogout().catch(() => {});
          if (active) router.replace("/login?role=ahli_gizi");
          return;
        }
        setUser(data);
      })
      .catch(() => {
        if (active) setSessionError("Tidak dapat terhubung ke server.");
      });
    return () => {
      active = false;
    };
  }, [router]);

  useEffect(() => {
    let active = true;
    const loadCounts = () => {
      apiListFoodRequests(true)
        .then(({ ok, data }) => {
          if (active && ok && data?.counts) {
            setPendingCatalogCount(Number(data.counts.pending || 0));
          }
        })
        .catch(() => {});
      apiListConsultations()
        .then(({ ok, data }) => {
          if (active && ok && Array.isArray(data)) {
            const pending = data.filter(
              (c: { status?: string; handled_by?: string }) =>
                c.status === "pending" && !c.handled_by?.trim()
            ).length;
            setPendingConsultCount(pending);
          }
        })
        .catch(() => {});
    };
    loadCounts();
    const timer = setInterval(loadCounts, 30000);
    window.addEventListener("ag-badges-refresh", loadCounts);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("ag-badges-refresh", loadCounts);
    };
  }, [pathname]);

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    draggingRef.current = true;
    setIsResizing(true);

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      const nextWidth = Math.min(MAX_MENU_WIDTH, Math.max(MIN_MENU_WIDTH, moveEvent.clientX));
      setMenuWidth(nextWidth);
    };

    const onMouseUp = () => {
      draggingRef.current = false;
      setIsResizing(false);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }, []);

  const handleLogout = async () => {
    await apiLogout().catch(() => {});
    router.replace("/login?role=ahli_gizi");
  };

  if (sessionError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-surface p-6">
        <div className="max-w-sm w-full rounded-xl border border-surface-high bg-surface-lowest p-6 text-center">
          <p className="text-sm font-medium text-on-surface mb-4">{sessionError}</p>
          <button
            onClick={() => window.location.reload()}
            className="cursor-pointer rounded-md bg-primary px-4 py-2 text-xs font-semibold text-on-primary hover:bg-primary-container"
          >
            Muat Ulang
          </button>
        </div>
      </div>
    );
  }

  const navItems = [
    {
      href: "/ahli-gizi",
      label: "Ringkasan",
      badge: 0,
      icon: (
        <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <rect x="14" y="14" width="7" height="7" rx="1" />
        </svg>
      ),
    },
    {
      href: "/ahli-gizi/pasien",
      label: "Konsultasi Pasien",
      badge: pendingConsultCount,
      icon: (
        <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
        </svg>
      ),
    },
    {
      href: "/ahli-gizi/katalog",
      label: "Katalog Makanan",
      badge: pendingCatalogCount,
      icon: (
        <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      ),
    },
  ];

  return (
    <div className="flex min-h-screen bg-surface font-body">
      {/* Mobile Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 bg-on-surface/40 min-[901px]:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* ── Sidebar Menu ── */}
      <aside
        style={{ "--menu-width": `${menuWidth}px` } as React.CSSProperties}
        className={`fixed inset-y-0 left-0 z-40 flex flex-col bg-inverse-surface px-4 py-5 text-inverse-on-surface shrink-0 transition-transform duration-200 min-[901px]:sticky min-[901px]:top-0 min-[901px]:h-screen min-[901px]:w-(--menu-width) max-[900px]:w-64 ${
          mobileMenuOpen ? "translate-x-0" : "-translate-x-full"
        } ${desktopMenuOpen ? "min-[901px]:translate-x-0" : "min-[901px]:hidden"}`}
      >
        <div className="mb-6 flex items-center justify-between gap-2 border-b border-white/8 px-1 pb-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-white/10 bg-white/6 p-1">
              <Image src="/jimamet_logo.webp" alt="Jimamet Logo" width={28} height={28} className="object-contain" />
            </span>
            <div className="min-w-0">
              <div className="font-headline text-[14px] font-bold tracking-[-0.02em] text-inverse-on-surface truncate">
                Jimamet Expert
              </div>
              <div className="mt-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#8fa899] truncate">
                Portal Ahli Gizi
              </div>
            </div>
          </div>

          {/* Close / Collapse Sidebar Button */}
          <button
            type="button"
            onClick={() => {
              setDesktopMenuOpen(false);
              setMobileMenuOpen(false);
            }}
            title="Tutup sidebar menu"
            aria-label="Tutup sidebar menu"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/10 bg-white/5 text-[#b8c7be] hover:bg-white/12 hover:text-white cursor-pointer transition-colors"
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="9" y1="3" x2="9" y2="21" />
              <polyline points="15 9 12 12 15 15" />
            </svg>
          </button>
        </div>

        <nav className="flex flex-1 flex-col gap-1 overflow-y-auto">
          {navItems.map((item) => {
            const active = item.href === "/ahli-gizi" ? pathname === item.href : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileMenuOpen(false)}
                className={`flex items-center gap-2.5 rounded-md px-3 py-2.5 text-[13px] font-medium whitespace-nowrap transition-all no-underline ${
                  active
                    ? "bg-primary-fixed font-semibold text-primary"
                    : "text-[#b8c7be] hover:bg-white/6 hover:text-inverse-on-surface"
                }`}
              >
                {item.icon}
                <span className="truncate flex-1">{item.label}</span>
                {item.badge > 0 && (
                  <span className="ml-auto inline-flex min-w-5 items-center justify-center rounded-full bg-macro-protein px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                    {item.badge}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>

        <div className="flex flex-col gap-3 border-t border-white/8 pt-4">
          <div className="flex items-center gap-2.5 px-1">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary-container font-headline text-sm font-bold text-primary-fixed">
              {user?.full_name?.[0]?.toUpperCase() ?? "A"}
            </div>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-inverse-on-surface truncate">
                {user?.full_name ?? "Ahli Gizi"}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[#8fa899] truncate">
                {user?.specialization || user?.spesialisasi || "Gizi Klinik"}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="flex w-full cursor-pointer items-center gap-2 rounded-md border border-white/10 bg-white/4 px-3 py-2 text-xs font-medium text-[#b8c7be] transition-all hover:border-[#ffb4ab]/30 hover:bg-[#ba1a1a]/25 hover:text-[#ffb4ab]"
            onClick={handleLogout}
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
            <span className="truncate">Keluar</span>
          </button>
        </div>

        {/* Desktop Resize Handle */}
        <div
          onMouseDown={handleResizeStart}
          title="Geser untuk mengatur lebar sidebar"
          className={`hidden min-[901px]:flex absolute inset-y-0 -right-1 w-2 cursor-col-resize items-center justify-center group z-50 ${
            isResizing ? "bg-primary-fixed/40" : "hover:bg-primary-fixed/25"
          }`}
        >
          <span
            className={`h-8 w-0.5 rounded-full transition-colors ${
              isResizing ? "bg-primary-fixed" : "bg-white/0 group-hover:bg-primary-fixed/70"
            }`}
          />
        </div>
      </aside>

      {/* ── Main Content ── */}
      <div className="flex min-h-screen flex-1 flex-col min-w-0">
        {/* Mobile Header */}
        <header className="hidden max-[900px]:flex items-center justify-between border-b border-surface-high bg-inverse-surface px-4 py-3 text-inverse-on-surface">
          <div className="flex items-center gap-2.5">
            <Image src="/jimamet_logo.webp" alt="Jimamet Logo" width={26} height={26} className="object-contain" />
            <span className="font-headline text-sm font-bold">Jimamet Expert</span>
          </div>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="Buka menu"
            className="flex h-9 w-9 items-center justify-center rounded-md border border-white/15 bg-transparent text-inverse-on-surface cursor-pointer"
          >
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="3" y1="6" x2="21" y2="6" />
              <line x1="3" y1="12" x2="21" y2="12" />
              <line x1="3" y1="18" x2="21" y2="18" />
            </svg>
          </button>
        </header>

        <main className="flex-1 px-7 py-5 max-[900px]:px-4 max-[900px]:py-4">
          {/* Desktop reopen button when sidebar menu is closed */}
          {!desktopMenuOpen && (
            <div className="hidden min-[901px]:flex items-center mb-3">
              <button
                type="button"
                onClick={() => setDesktopMenuOpen(true)}
                className="inline-flex items-center gap-2 rounded-lg border border-surface-high bg-surface-lowest px-3 py-1.5 text-xs font-semibold text-on-surface-variant shadow-2xs hover:border-outline-variant hover:text-on-surface cursor-pointer transition-colors"
              >
                <svg className="w-3.5 h-3.5 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="2" />
                  <line x1="9" y1="3" x2="9" y2="21" />
                  <polyline points="14 9 17 12 14 15" />
                </svg>
                Buka Menu
              </button>
            </div>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}

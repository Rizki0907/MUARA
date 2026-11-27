import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Fuel,
  Gauge,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  Truck,
} from 'lucide-react';
import { allSpbus, tbbmHubs } from '../../data';
import type { CvrptwRoute, SpbuStation, TbbmHub } from '../../types/muara';
import { cn } from '../../utils/cn';
import { Badge } from '../ui/Badge';
import { RouteMapCanvas } from './RouteMapCanvas';

interface RouteOptimizationSimulatorProps {
  routes: CvrptwRoute[];
  selectedRouteId: string;
  onSelectRouteId: (routeId: string) => void;
  ragApproved: boolean;
  ragPenaltyPhi: number;
  ragDocId?: string;
}

type SimMode = 'cvrptw' | 'reactive' | 'compare';

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function RouteOptimizationSimulator({
  routes,
  selectedRouteId,
  onSelectRouteId,
  ragApproved,
  ragPenaltyPhi,
  ragDocId,
}: RouteOptimizationSimulatorProps) {
  const [mode, setMode] = useState<SimMode>('compare');
  const [truckCapOverride, setTruckCapOverride] = useState<number | null>(null);
  const [manualCongestionPct, setManualCongestionPct] = useState<number>(0);
  const [useBackupTbbm, setUseBackupTbbm] = useState<boolean>(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [progress, setProgress] = useState<number>(0); // 0 to 1
  const [speed, setSpeed] = useState<1 | 2>(1);

  const rafRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number | null>(null);

  const tbbmMap = useMemo(() => {
    const m = new Map<string, TbbmHub>();
    for (const t of tbbmHubs) m.set(t.tbbm_id, t);
    return m;
  }, []);

  const spbuMap = useMemo(() => {
    const m = new Map<string, SpbuStation>();
    for (const s of allSpbus) m.set(s.id, s);
    return m;
  }, []);

  const route = useMemo(
    () => routes.find((r) => r.route_id === selectedRouteId) ?? routes[0],
    [routes, selectedRouteId]
  );

  // Reset overrides when route changes
  useEffect(() => {
    setTruckCapOverride(null);
    setUseBackupTbbm(false);
    setProgress(0);
    setIsPlaying(false);
  }, [route?.route_id]);

  // Animation loop for tanker truck playback
  useEffect(() => {
    if (!isPlaying) {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      lastTimeRef.current = null;
      return;
    }
    const tick = (now: number) => {
      if (lastTimeRef.current == null) lastTimeRef.current = now;
      const dt = (now - lastTimeRef.current) / 1000;
      lastTimeRef.current = now;
      setProgress((prev) => {
        const next = prev + dt * 0.14 * speed;
        if (next >= 1) {
          setIsPlaying(false);
          return 1;
        }
        return next;
      });
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [isPlaying, speed]);

  const primaryTbbm = route ? tbbmMap.get(route.tbbm_origin) : undefined;
  const stops = useMemo(() => {
    if (!route) return [];
    return route.multi_drop_stops
      .split('->')
      .map((id) => spbuMap.get(id.trim()))
      .filter((s): s is SpbuStation => Boolean(s));
  }, [route, spbuMap]);

  // Nearest alternative TBBM for cross-terminal backup simulation
  const backupTbbm = useMemo(() => {
    if (!primaryTbbm || stops.length === 0) return undefined;
    const avgLat = stops.reduce((a, s) => a + s.lat, 0) / stops.length;
    const avgLon = stops.reduce((a, s) => a + s.lon, 0) / stops.length;
    let best: TbbmHub | undefined;
    let bestDist = Infinity;
    for (const hub of tbbmHubs) {
      if (hub.tbbm_id === primaryTbbm.tbbm_id) continue;
      const d = haversineKm(hub.lat, hub.lon, avgLat, avgLon);
      if (d < bestDist) {
        bestDist = d;
        best = hub;
      }
    }
    return best;
  }, [primaryTbbm, stops]);

  const activeTbbm = useBackupTbbm && backupTbbm ? backupTbbm : primaryTbbm;
  const activeTruckCap = truckCapOverride ?? route?.assigned_truck_capacity_kl ?? 24;
  const compartmentCount = Math.max(2, Math.round(activeTruckCap / 8));

  // Road compatibility check
  const incompatibleStops = useMemo(
    () => stops.filter((s) => activeTruckCap > s.maxTrk),
    [stops, activeTruckCap]
  );

  // Effective disruption penalty
  const effectivePenaltyPct =
    manualCongestionPct + (ragApproved ? Math.round(ragPenaltyPhi * 100) : 0);

  // Compute simulated distances, shifts, emissions, and costs
  const simMetrics = useMemo(() => {
    if (!route || !activeTbbm || stops.length === 0) {
      return null;
    }

    const baseReactiveKm = route.reactive_single_drop_km;
    const baseOptimizedKm = route.cvrptw_optimized_km;

    // If switched to backup TBBM, scale road distance by relative haversine loop ratio
    let originScale = 1.0;
    if (useBackupTbbm && primaryTbbm && backupTbbm) {
      const primDist = haversineKm(primaryTbbm.lat, primaryTbbm.lon, stops[0].lat, stops[0].lon);
      const backDist = haversineKm(backupTbbm.lat, backupTbbm.lon, stops[0].lat, stops[0].lon);
      originScale = Math.max(0.72, Math.min(1.38, backDist / Math.max(1, primDist)));
    }

    // Dynamic road weight d'_OSRM = d_OSRM * (1 + phi)
    // When RAG is approved, detour avoids the worst congestion (only +28% of raw penalty vs +100% reactive)
    const reactiveKm = baseReactiveKm * (1 + (effectivePenaltyPct / 100) * 0.45);
    const optimizedKm =
      baseOptimizedKm *
      originScale *
      (1 + (effectivePenaltyPct / 100) * (ragApproved ? 0.14 : 0.28));

    const savedKm = Math.max(0, reactiveKm - optimizedKm);
    const savedPct = reactiveKm > 0 ? (savedKm / reactiveKm) * 100 : 0;

    // Shift hours breakdown:
    // Loading at TBBM: 0.45 hr; Driving: km / 38 km/h (slower if congestion); Unloading + settling: 45 min (0.75 hr) per stop
    const unloadingHr = route.unloading_settling_min / 60;
    const loadingHr = 0.45;
    const baseDriveHr = Math.max(0.5, route.total_amt_shift_hr - unloadingHr - loadingHr);
    const driveFactor =
      originScale * (1 + (effectivePenaltyPct / 100) * (ragApproved ? 0.18 : 0.42));
    const driveHr = baseDriveHr * driveFactor;
    const totalShiftHr = loadingHr + driveHr + unloadingHr;

    // Reactive shift estimate (single-drop round trips without consolidation)
    const reactiveDriveHr = baseDriveHr * (baseReactiveKm / Math.max(1, baseOptimizedKm)) * 1.08;
    const reactiveShiftHr = loadingHr * stops.length + reactiveDriveHr + unloadingHr;

    // Emissions & cost delta (aligned with pipeline constants: 0.92 kg CO2e/km, Rp14.500/km * 1.65)
    const co2SavedKg = savedKm * 0.92;
    const costSavedIdr = savedKm * 14500 * 1.65;

    // Leg timing for timeline bar
    const perStopUnload = unloadingHr / Math.max(1, stops.length);
    const legCount = stops.length + 1;
    const perLegDrive = driveHr / legCount;

    return {
      reactiveKm,
      optimizedKm,
      savedKm,
      savedPct,
      loadingHr,
      driveHr,
      unloadingHr,
      totalShiftHr,
      reactiveShiftHr,
      hsseCompliant: totalShiftHr <= 8.0,
      co2SavedKg,
      costSavedIdr,
      perStopUnload,
      perLegDrive,
    };
  }, [route, activeTbbm, primaryTbbm, backupTbbm, useBackupTbbm, stops, effectivePenaltyPct, ragApproved]);

  // Context SPBUs within corridor bounds around active TBBM & target stops
  const contextSpbus = useMemo(() => {
    if (!activeTbbm || stops.length === 0) return [];
    const pts = [
      { lat: activeTbbm.lat, lon: activeTbbm.lon },
      ...stops.map((s) => ({ lat: s.lat, lon: s.lon })),
    ];
    const minLat = Math.min(...pts.map((p) => p.lat)) - 0.08;
    const maxLat = Math.max(...pts.map((p) => p.lat)) + 0.08;
    const minLon = Math.min(...pts.map((p) => p.lon)) - 0.08;
    const maxLon = Math.max(...pts.map((p) => p.lon)) + 0.08;
    const stopIds = new Set(stops.map((s) => s.id));
    return allSpbus
      .filter(
        (s) =>
          !stopIds.has(s.id) &&
          s.lat >= minLat &&
          s.lat <= maxLat &&
          s.lon >= minLon &&
          s.lon <= maxLon
      )
      .slice(0, 42);
  }, [activeTbbm, stops]);

  if (!route || !simMetrics || !activeTbbm) return null;

  const shiftRatioPct = Math.min(100, (simMetrics.totalShiftHr / 9.5) * 100);
  const hsseLimitPct = (8.0 / 9.5) * 100;

  return (
    <div className="space-y-6">
      {/* SIMULATOR TOP CONTROL BAR */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4 pb-5 border-b border-[var(--border-hairline)]">
        <div className="flex flex-wrap items-center gap-3">
          <label className="text-[11px] font-sub font-semibold text-[var(--text-secondary)]">
            Pilih Rute Terkalibrasi:
          </label>
          <select
            value={route.route_id}
            onChange={(e) => onSelectRouteId(e.target.value)}
            className="px-3 py-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-xs font-mono-num text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)] max-w-[340px]"
          >
            {routes.map((r) => (
              <option key={r.route_id} value={r.route_id}>
                {r.route_id} · {r.tbbm_origin} → {r.target_cluster_id} ({r.target_corridor})
              </option>
            ))}
          </select>

          <Badge variant={simMetrics.hsseCompliant ? 'green' : 'red'}>
            {simMetrics.hsseCompliant ? 'HSSE Patuh ≤ 8 Jam' : 'Peringatan Shift > 8 Jam'}
          </Badge>
        </div>

        {/* Mode Switcher */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] p-0.5 text-[11px] font-sub">
            {(
              [
                ['compare', 'Bandingkan Keduanya'],
                ['cvrptw', 'MUARA Multi-Drop'],
                ['reactive', 'Reaktif Single-Drop'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                onClick={() => setMode(k)}
                className={cn(
                  'px-2.5 py-1 rounded transition-colors',
                  mode === k
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold shadow-xs'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                )}
              >
                {lbl}
              </button>
            ))}
          </div>

          <button
            onClick={() => {
              if (progress >= 1) setProgress(0);
              setIsPlaying((p) => !p);
            }}
            className="px-3 py-1.5 rounded-md bg-[var(--accent-blue)] text-white text-xs font-sub font-semibold inline-flex items-center gap-1.5 hover:opacity-95 transition-opacity"
          >
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            {isPlaying ? 'Jeda' : progress >= 1 ? 'Putar Ulang' : 'Simulasikan Truk'}
          </button>

          <button
            onClick={() => setSpeed((s) => (s === 1 ? 2 : 1))}
            className="px-2.5 py-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-xs font-mono-num text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            title="Kecepatan animasi"
          >
            {speed}x
          </button>

          <button
            onClick={() => {
              setIsPlaying(false);
              setProgress(0);
              setManualCongestionPct(0);
              setTruckCapOverride(null);
              setUseBackupTbbm(false);
            }}
            className="p-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            title="Reset simulasi"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* MAIN GRID: ROUTE CANVAS (LEFT 8) + LIVE CONTROLS & COMPARTMENT (RIGHT 4) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT: INTERACTIVE ROUTE CANVAS */}
        <div className="lg:col-span-8 space-y-4">
          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] overflow-hidden">
            {/* Canvas Header Bar */}
            <div className="px-4 py-2.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="font-sub font-semibold text-[var(--text-primary)] flex items-center gap-2">
                <Truck className="w-3.5 h-3.5 text-[var(--accent-blue)]" />
                <span>
                  {activeTbbm.name} → {route.target_corridor}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono-num text-[var(--text-muted)]">
                <span>TTD Min: {route.min_station_ttd_hr.toFixed(1)} jam</span>
                <span>·</span>
                <span>
                  Hambatan d&apos;<sub>OSRM</sub>: +{effectivePenaltyPct}%
                </span>
                {ragApproved && (
                  <span className="text-[var(--accent-green)] font-semibold">
                    · RAG {ragDocId} Aktif
                  </span>
                )}
              </div>
            </div>

            {/* Google Maps-style Interactive Leaflet + OSRM Route Stage */}
            <div className="relative bg-[var(--bg-canvas)]">
              <RouteMapCanvas
                route={route}
                activeTbbm={activeTbbm}
                primaryTbbm={primaryTbbm}
                useBackupTbbm={useBackupTbbm}
                stops={stops}
                contextSpbus={contextSpbus}
                mode={mode}
                activeTruckCap={activeTruckCap}
                progress={progress}
                ragApproved={ragApproved}
                manualCongestionPct={manualCongestionPct}
                effectivePenaltyPct={effectivePenaltyPct}
                optimizedKm={simMetrics.optimizedKm}
                reactiveKm={simMetrics.reactiveKm}
                totalShiftHr={simMetrics.totalShiftHr}
              />

              {/* Compact Map Legend Overlay */}
              <div className="px-4 py-2 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] flex flex-wrap items-center justify-between gap-3 text-[11px] text-[var(--text-secondary)]">
                <div className="flex flex-wrap items-center gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-4 h-1 rounded-full bg-[var(--gmap-route-inner)] border border-[var(--gmap-route-outer)] inline-block" />
                    Rute Multi-Drop CVRPTW (OSRM)
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-4 h-0.5 border-t-2 border-dashed border-[var(--gmap-route-traffic)] inline-block" />
                    Reaktif Single-Drop
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-4 h-0.5 border-t-2 border-dashed border-[var(--gmap-route-return)] inline-block" />
                    Kembali ke TBBM
                  </span>
                </div>
                <span className="font-mono-num text-[var(--text-muted)]">
                  Progres Armada: {Math.round(progress * 100)}%
                </span>
              </div>
            </div>
          </div>

          {/* LIVE AMT SHIFT TIMELINE BAR (HSSE <= 8 JAM) */}
          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-sub font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-[var(--accent-green)]" />
                Lini Masa Shift Awak Mobil Tangki (Batas HSSE ≤ 8,0 Jam)
              </div>
              <div className="text-xs font-mono-num">
                MUARA:{' '}
                <strong
                  className={
                    simMetrics.hsseCompliant
                      ? 'text-[var(--accent-green)]'
                      : 'text-[var(--accent-red)]'
                  }
                >
                  {simMetrics.totalShiftHr.toFixed(2)} jam
                </strong>{' '}
                <span className="text-[var(--text-muted)]">
                  (Reaktif FCFS: ~{simMetrics.reactiveShiftHr.toFixed(2)} jam)
                </span>
              </div>
            </div>

            {/* Stacked Shift Bar with 8.0h Vertical Threshold */}
            <div className="relative pt-1 pb-5">
              <div className="h-6 w-full rounded bg-[var(--bg-subtle)] overflow-hidden flex border border-[var(--border-hairline)]">
                {/* Loading */}
                <div
                  style={{ width: `${(simMetrics.loadingHr / 9.5) * 100}%` }}
                  className="bg-slate-500 text-white text-[9px] font-mono-num flex items-center justify-center truncate"
                  title={`Isi muatan di TBBM: ${simMetrics.loadingHr.toFixed(2)} jam`}
                >
                  Isi
                </div>
                {/* Driving */}
                <div
                  style={{ width: `${(simMetrics.driveHr / 9.5) * 100}%` }}
                  className={cn(
                    'text-white text-[10px] font-mono-num flex items-center justify-center truncate',
                    simMetrics.hsseCompliant ? 'bg-[var(--accent-blue)]' : 'bg-[var(--accent-red)]'
                  )}
                  title={`Perjalanan jalan raya: ${simMetrics.driveHr.toFixed(2)} jam`}
                >
                  Jalan ({simMetrics.driveHr.toFixed(1)}j)
                </div>
                {/* Unloading + Settling 45 mnt/SPBU */}
                <div
                  style={{ width: `${(simMetrics.unloadingHr / 9.5) * 100}%` }}
                  className="bg-[var(--accent-green)] text-white text-[10px] font-mono-num flex items-center justify-center truncate"
                  title={`Bongkar + settling 45 mnt/SPBU: ${simMetrics.unloadingHr.toFixed(2)} jam`}
                >
                  Bongkar ({route.unloading_settling_min}m)
                </div>
              </div>

              {/* 8.0 Hour Hard Constraint Marker */}
              <div
                style={{ left: `${hsseLimitPct}%` }}
                className="absolute top-0 bottom-0 border-l-2 border-dashed border-[var(--accent-red)] pointer-events-none"
              >
                <span className="absolute -bottom-0.5 -translate-x-1/2 whitespace-nowrap text-[10px] font-mono-num font-bold text-[var(--accent-red)]">
                  Batas 8,0 jam
                </span>
              </div>
              <div
                style={{ left: `${shiftRatioPct}%` }}
                className="sr-only"
              />
            </div>

            {/* Step-by-step leg sequence */}
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono-num text-[var(--text-secondary)]">
              <span className="px-2 py-0.5 rounded bg-[var(--bg-subtle)] font-semibold text-[var(--text-primary)]">
                {activeTbbm.tbbm_id}
              </span>
              {stops.map((s) => (
                <span key={s.id} className="inline-flex items-center gap-1.5">
                  <ArrowRight className="w-3 h-3 text-[var(--text-muted)]" />
                  <span className="px-2 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
                    {s.id} (45m)
                  </span>
                </span>
              ))}
              <ArrowRight className="w-3 h-3 text-[var(--text-muted)]" />
              <span className="px-2 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                Kembali {activeTbbm.tbbm_id}
              </span>
            </div>
          </div>
        </div>

        {/* RIGHT: WHAT-IF DISPATCHER CONTROLS + COMPARTMENT ALLOCATOR + DELTA METRICS */}
        <div className="lg:col-span-4 space-y-4">
          {/* Live Delta Impact Metrics */}
          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-4 space-y-3">
            <div className="text-[11px] font-sub font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5">
              <Gauge className="w-3.5 h-3.5 text-[var(--accent-blue)]" />
              Hasil Optimasi Trip Ini (CVRPTW vs Reaktif)
            </div>

            <div className="grid grid-cols-2 gap-3 pt-1">
              <div className="p-2.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
                <div className="text-[10px] font-sub text-[var(--text-muted)]">Jarak MUARA</div>
                <div className="font-mono-num text-lg font-bold text-[var(--accent-blue)]">
                  {simMetrics.optimizedKm.toFixed(1)} km
                </div>
                <div className="text-[10px] font-mono-num text-[var(--text-muted)]">
                  Reaktif: {simMetrics.reactiveKm.toFixed(1)} km
                </div>
              </div>

              <div className="p-2.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
                <div className="text-[10px] font-sub text-[var(--text-muted)]">Jarak Dihemat</div>
                <div className="font-mono-num text-lg font-bold text-[var(--accent-green)]">
                  -{simMetrics.savedKm.toFixed(1)} km
                </div>
                <div className="text-[10px] font-mono-num text-[var(--accent-green)]">
                  Efisiensi {simMetrics.savedPct.toFixed(1)}%
                </div>
              </div>

              <div className="p-2.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
                <div className="text-[10px] font-sub text-[var(--text-muted)]">Reduksi Emisi</div>
                <div className="font-mono-num text-base font-bold text-[var(--text-primary)]">
                  -{simMetrics.co2SavedKg.toFixed(1)} kg
                </div>
                <div className="text-[10px] text-[var(--text-muted)]">CO₂e (0,92 kg/km)</div>
              </div>

              <div className="p-2.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
                <div className="text-[10px] font-sub text-[var(--text-muted)]">Hemat Darurat</div>
                <div className="font-mono-num text-base font-bold text-[var(--text-primary)]">
                  Rp{(simMetrics.costSavedIdr / 1_000_000).toFixed(2)} jt
                </div>
                <div className="text-[10px] text-[var(--text-muted)]">Tarif darurat 1,65x</div>
              </div>
            </div>
          </div>

          {/* Discrete 8 KL Compartment Visualizer & Truck Selector */}
          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-sub font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5">
                <Fuel className="w-3.5 h-3.5 text-[var(--accent-blue)]" />
                Kompartemen Truk (Kelipatan 8 KL)
              </span>
              <span className="text-[10px] font-mono-num text-[var(--text-muted)]">
                {compartmentCount} sekat × 8 KL
              </span>
            </div>

            <div className="grid grid-cols-3 gap-1.5">
              {[16, 24, 32].map((cap) => (
                <button
                  key={cap}
                  onClick={() => setTruckCapOverride(cap)}
                  className={cn(
                    'py-1.5 rounded border text-xs font-mono-num transition-colors',
                    activeTruckCap === cap
                      ? 'bg-[var(--accent-blue)] text-white border-[var(--accent-blue)] font-semibold'
                      : 'bg-[var(--bg-canvas)] border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  )}
                >
                  {cap} KL
                </button>
              ))}
            </div>

            {/* Visual Compartment Slots */}
            <div className="grid grid-cols-4 gap-1.5 pt-1">
              {Array.from({ length: compartmentCount }).map((_, idx) => {
                const isPertalite = idx < Math.ceil(compartmentCount * 0.6);
                return (
                  <div
                    key={idx}
                    className={cn(
                      'rounded px-2 py-2 text-center border',
                      isPertalite
                        ? 'bg-[var(--accent-green)]/12 border-[var(--accent-green)]/40 text-[var(--accent-green)]'
                        : 'bg-[var(--accent-blue)]/12 border-[var(--accent-blue)]/40 text-[var(--accent-blue)]'
                    )}
                  >
                    <div className="font-mono-num text-xs font-bold">8 KL</div>
                    <div className="text-[9px] font-sub">
                      {isPertalite ? 'Pertalite' : 'Biosolar'}
                    </div>
                  </div>
                );
              })}
            </div>

            {incompatibleStops.length > 0 ? (
              <div className="p-2.5 rounded bg-[var(--accent-red)]/10 border border-[var(--accent-red)]/30 text-[11px] text-[var(--accent-red)] flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  <strong>Peringatan Kelas Jalan:</strong> {incompatibleStops.map((s) => s.id).join(', ')}{' '}
                  hanya mendukung truk maks{' '}
                  <strong>{Math.min(...incompatibleStops.map((s) => s.maxTrk))} KL</strong>. Turunkan
                  kapasitas truk agar lolos kendala kelas jalan.
                </span>
              </div>
            ) : (
              <div className="text-[11px] text-[var(--accent-green)] inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Seluruh SPBU tujuan lolos batas kelas jalan ({activeTruckCap} KL).
              </div>
            )}
          </div>

          {/* Dynamic Disruption & Backup TBBM Simulator */}
          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-4 space-y-3">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-sub font-semibold text-[var(--text-primary)]">
                Simulasi Gangguan Jalur (Kemacetan / Banjir)
              </span>
              <span className="font-mono-num font-bold text-[var(--accent-blue)]">
                +{manualCongestionPct}%
              </span>
            </div>

            <input
              type="range"
              min={0}
              max={50}
              step={5}
              value={manualCongestionPct}
              onChange={(e) => setManualCongestionPct(Number(e.target.value))}
              className="w-full accent-[var(--accent-blue)] cursor-pointer"
            />

            {backupTbbm && (
              <label className="flex items-start gap-2.5 pt-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={useBackupTbbm}
                  onChange={(e) => setUseBackupTbbm(e.target.checked)}
                  className="mt-0.5 accent-[var(--accent-blue)]"
                />
                <span className="text-[11px] leading-snug text-[var(--text-secondary)]">
                  Aktifkan <strong>Alih Suplai Lintas TBBM</strong> (SOP-PPN-JTB-01) dari{' '}
                  <strong className="text-[var(--text-primary)]">{backupTbbm.name}</strong>
                </span>
              </label>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

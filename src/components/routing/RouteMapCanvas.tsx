import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Layers, Navigation, Satellite } from 'lucide-react';
import type { CvrptwRoute, SpbuStation, TbbmHub } from '../../types/muara';
import { cn } from '../../utils/cn';

type SimMode = 'cvrptw' | 'reactive' | 'compare';
type MapLayerStyle = 'road' | 'satellite' | 'dark';

interface RouteMapCanvasProps {
  route: CvrptwRoute;
  activeTbbm: TbbmHub;
  primaryTbbm?: TbbmHub;
  useBackupTbbm: boolean;
  stops: SpbuStation[];
  contextSpbus: SpbuStation[];
  mode: SimMode;
  activeTruckCap: number;
  progress: number;
  ragApproved: boolean;
  manualCongestionPct: number;
  effectivePenaltyPct: number;
  optimizedKm: number;
  reactiveKm: number;
  totalShiftHr: number;
}

const TILE_LAYERS: Record<
  MapLayerStyle,
  { url: string; attribution: string; label: string }
> = {
  road: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri · OpenStreetMap Contributors',
    label: 'Peta Jalan',
  },
  satellite: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri World Imagery',
    label: 'Satelit',
  },
  dark: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap Contributors',
    label: 'Gelap',
  },
};

// In-memory cache for real OSRM driving road geometries
const osrmCache = new Map<string, [number, number][]>();

function buildCurvedFallback(pts: [number, number][], curveSign = 1): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const [lat1, lon1] = pts[i];
    const [lat2, lon2] = pts[i + 1];
    const dLat = lat2 - lat1;
    const dLon = lon2 - lon1;
    const midLat = (lat1 + lat2) / 2 - dLon * 0.08 * curveSign;
    const midLon = (lon1 + lon2) / 2 + dLat * 0.08 * curveSign;
    const steps = 16;
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const u = 1 - t;
      out.push([
        u * u * lat1 + 2 * u * t * midLat + t * t * lat2,
        u * u * lon1 + 2 * u * t * midLon + t * t * lon2,
      ]);
    }
  }
  if (pts.length > 0) out.push(pts[pts.length - 1]);
  return out;
}

async function fetchOsrmPolyline(waypoints: [number, number][]): Promise<[number, number][] | null> {
  if (waypoints.length < 2) return null;
  const key = waypoints.map(([lat, lon]) => `${lon.toFixed(4)},${lat.toFixed(4)}`).join(';');
  if (osrmCache.has(key)) return osrmCache.get(key)!;

  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5500);
    const res = await fetch(
      `https://router.project-osrm.org/route/v1/driving/${key}?overview=full&geometries=geojson`,
      { signal: controller.signal }
    );
    window.clearTimeout(timer);
    if (!res.ok) return null;
    const json = await res.json();
    const coords = json?.routes?.[0]?.geometry?.coordinates as [number, number][] | undefined;
    if (!coords || coords.length < 2) return null;
    const latLngs: [number, number][] = coords.map(([lon, lat]) => [lat, lon]);
    osrmCache.set(key, latLngs);
    return latLngs;
  } catch {
    return null;
  }
}

function interpolateAlongPath(path: [number, number][], progress: number): [number, number] {
  if (path.length === 0) return [-7.5, 112.7];
  if (path.length === 1 || progress <= 0) return path[0];
  if (progress >= 1) return path[path.length - 1];

  const cum: number[] = [0];
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    const d = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    total += d;
    cum.push(total);
  }
  if (total === 0) return path[0];

  const target = progress * total;
  for (let i = 1; i < cum.length; i++) {
    if (target <= cum[i] || i === cum.length - 1) {
      const seg = cum[i] - cum[i - 1];
      const t = seg > 0 ? (target - cum[i - 1]) / seg : 0;
      return [
        path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t,
        path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t,
      ];
    }
  }
  return path[path.length - 1];
}

function readToken(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export function RouteMapCanvas({
  route,
  activeTbbm,
  primaryTbbm,
  useBackupTbbm,
  stops,
  contextSpbus,
  mode,
  activeTruckCap,
  progress,
  ragApproved,
  manualCongestionPct,
  effectivePenaltyPct,
  optimizedKm,
  reactiveKm,
  totalShiftHr,
}: RouteMapCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileRef = useRef<L.TileLayer | null>(null);
  const layersRef = useRef<L.LayerGroup | null>(null);
  const truckMarkerRef = useRef<L.Marker | null>(null);

  const [layerStyle, setLayerStyle] = useState<MapLayerStyle>('road');
  const [osrmRoadPath, setOsrmRoadPath] = useState<[number, number][] | null>(null);
  const [osrmLive, setOsrmLive] = useState<boolean>(false);

  // Ordered loop waypoints: TBBM -> Stop 1 -> Stop 2 ... -> TBBM
  const loopWaypoints = useMemo<[number, number][]>(() => {
    const pts: [number, number][] = [[activeTbbm.lat, activeTbbm.lon]];
    for (const s of stops) pts.push([s.lat, s.lon]);
    pts.push([activeTbbm.lat, activeTbbm.lon]);
    return pts;
  }, [activeTbbm.lat, activeTbbm.lon, stops]);

  // Fetch real OSRM road polyline whenever origin/stops change
  useEffect(() => {
    let cancelled = false;
    setOsrmRoadPath(null);
    setOsrmLive(false);

    fetchOsrmPolyline(loopWaypoints).then((coords) => {
      if (!cancelled && coords) {
        setOsrmRoadPath(coords);
        setOsrmLive(true);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [loopWaypoints]);

  // Active path (real OSRM roads if loaded, smooth curved fallback immediately)
  const activeRoadPath = useMemo<[number, number][]>(() => {
    if (osrmRoadPath && osrmRoadPath.length >= 2) return osrmRoadPath;
    return buildCurvedFallback(loopWaypoints, ragApproved || manualCongestionPct > 0 ? 1.5 : 1);
  }, [osrmRoadPath, loopWaypoints, ragApproved, manualCongestionPct]);

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      zoomControl: false,
      attributionControl: true,
      scrollWheelZoom: true,
    });

    L.control.zoom({ position: 'bottomright' }).addTo(map);
    const layerGroup = L.layerGroup().addTo(map);

    mapRef.current = map;
    layersRef.current = layerGroup;

    return () => {
      map.remove();
      mapRef.current = null;
      tileRef.current = null;
      layersRef.current = null;
      truckMarkerRef.current = null;
    };
  }, []);

  // Swap tile basemap when layerStyle changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (tileRef.current) {
      map.removeLayer(tileRef.current);
    }
    const spec = TILE_LAYERS[layerStyle];
    tileRef.current = L.tileLayer(spec.url, {
      attribution: spec.attribution,
      maxZoom: 18,
    }).addTo(map);
    tileRef.current.bringToBack();
  }, [layerStyle]);

  // Render Google-Maps-style route polylines, pins, hazard badges, and ETA callouts
  useEffect(() => {
    const map = mapRef.current;
    const group = layersRef.current;
    if (!map || !group) return;

    group.clearLayers();
    truckMarkerRef.current = null;

    const routeOuter = readToken('--gmap-route-outer', '#174ea6');
    const routeInner = readToken('--gmap-route-inner', '#4285f4');
    const routeReturn = readToken('--gmap-route-return', '#1e8e3e');
    const routeTraffic = readToken('--gmap-route-traffic', '#ea4335');
    const routeAmber = readToken('--gmap-route-amber', '#fbbc04');
    const routeAlt = readToken('--gmap-route-alt', '#5f6368');

    // 1. Subtle context SPBUs around corridor
    for (const s of contextSpbus) {
      L.circleMarker([s.lat, s.lon], {
        radius: s.iso ? 4 : 3,
        color: s.iso ? routeTraffic : routeAlt,
        weight: 1,
        fillColor: s.iso ? routeTraffic : '#ffffff',
        fillOpacity: s.iso ? 0.55 : 0.45,
      })
        .bindTooltip(`${s.id} · ${s.kab} (${s.cap} KL)`, { direction: 'top' })
        .addTo(group);
    }

    // 2. Reactive Single-Drop routes (Google Maps alternate grey/red dashed style)
    const origLat = primaryTbbm ? primaryTbbm.lat : activeTbbm.lat;
    const origLon = primaryTbbm ? primaryTbbm.lon : activeTbbm.lon;
    if (mode === 'reactive' || mode === 'compare') {
      stops.forEach((s, idx) => {
        const reactPts = buildCurvedFallback(
          [
            [origLat, origLon],
            [s.lat, s.lon],
          ],
          idx % 2 === 0 ? -1.1 : 1.1
        );
        // Casing
        L.polyline(reactPts, {
          color: '#ffffff',
          weight: mode === 'reactive' ? 6 : 4.5,
          opacity: 0.75,
        }).addTo(group);
        // Inner red dashed
        L.polyline(reactPts, {
          color: routeTraffic,
          weight: mode === 'reactive' ? 3.5 : 2.4,
          dashArray: '7 7',
          opacity: mode === 'reactive' ? 0.92 : 0.65,
        }).addTo(group);
      });

      // Reactive floating Google Maps alternate pill
      if (stops.length > 0) {
        const midLat = (origLat + stops[0].lat) / 2 - 0.015;
        const midLon = (origLon + stops[0].lon) / 2;
        const reactPill = L.divIcon({
          className: '',
          html: `<div style="background:#ffffff;color:#b91c1c;border:1.5px solid #ef4444;border-radius:8px;padding:3px 8px;font-family:'Space Grotesk',sans-serif;font-size:11px;font-weight:700;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.18);">Reaktif: ${reactiveKm.toFixed(1)} km</div>`,
          iconSize: [120, 26],
          iconAnchor: [60, 13],
        });
        L.marker([midLat, midLon], { icon: reactPill, interactive: false }).addTo(group);
      }
    }

    // 3. MUARA Multi-Drop CVRPTW Route (Google Maps Blue Casing + Traffic Highlight)
    if (mode === 'cvrptw' || mode === 'compare') {
      const splitIdx = Math.max(2, Math.floor(activeRoadPath.length * 0.72));
      const outboundPath = activeRoadPath.slice(0, splitIdx);
      const returnPath = activeRoadPath.slice(Math.max(0, splitIdx - 1));

      // Outbound Google Maps outer dark blue border + bright blue inner core
      L.polyline(outboundPath, {
        color: routeOuter,
        weight: 8,
        opacity: 0.9,
        lineJoin: 'round',
        lineCap: 'round',
      }).addTo(group);

      L.polyline(outboundPath, {
        color: routeInner,
        weight: 4.5,
        opacity: 1,
        lineJoin: 'round',
        lineCap: 'round',
      }).addTo(group);

      // Traffic / RAG disruption highlight segment on first leg
      if (ragApproved || manualCongestionPct > 0) {
        const hazStart = Math.floor(outboundPath.length * 0.22);
        const hazEnd = Math.min(outboundPath.length, Math.floor(outboundPath.length * 0.45));
        const hazSeg = outboundPath.slice(hazStart, hazEnd);
        if (hazSeg.length >= 2) {
          L.polyline(hazSeg, {
            color: effectivePenaltyPct >= 25 ? routeTraffic : routeAmber,
            weight: 5,
            opacity: 0.96,
            lineCap: 'round',
          }).addTo(group);

          const hazMid = hazSeg[Math.floor(hazSeg.length / 2)];
          const hazIcon = L.divIcon({
            className: '',
            html: `<div style="background:#dc2626;color:#ffffff;border:2px solid #ffffff;border-radius:999px;padding:2px 8px;font-family:'Space Grotesk',sans-serif;font-size:10px;font-weight:700;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.28);">! Hambatan +${effectivePenaltyPct}%</div>`,
            iconSize: [120, 24],
            iconAnchor: [60, 24],
          });
          L.marker(hazMid, { icon: hazIcon, interactive: false }).addTo(group);
        }
      }

      // Return leg to TBBM (Google Maps green dashed)
      if (returnPath.length >= 2) {
        L.polyline(returnPath, {
          color: '#ffffff',
          weight: 6,
          opacity: 0.75,
        }).addTo(group);
        L.polyline(returnPath, {
          color: routeReturn,
          weight: 3.5,
          dashArray: '6 6',
          opacity: 0.92,
        }).addTo(group);
      }

      // Floating Google Maps Primary Blue Route Callout Pill
      const calloutPt = outboundPath[Math.floor(outboundPath.length * 0.55)] ?? outboundPath[0];
      const muaraPill = L.divIcon({
        className: '',
        html: `<div style="background:#1a73e8;color:#ffffff;border:2px solid #ffffff;border-radius:8px;padding:3px 9px;font-family:'Space Grotesk',sans-serif;font-size:11px;font-weight:700;white-space:nowrap;box-shadow:0 3px 10px rgba(26,115,232,0.42);">MUARA: ${optimizedKm.toFixed(1)} km · ${totalShiftHr.toFixed(1)} jam</div>`,
        iconSize: [165, 28],
        iconAnchor: [82, 28],
      });
      L.marker(calloutPt, { icon: muaraPill, interactive: false }).addTo(group);
    }

    // 4. Ghost original TBBM marker if switched to Backup TBBM
    if (useBackupTbbm && primaryTbbm) {
      const ghostIcon = L.divIcon({
        className: '',
        html: `<div style="background:#64748b;color:#ffffff;border:2px solid #ffffff;border-radius:6px;padding:2px 6px;font-family:'Space Grotesk',sans-serif;font-size:10px;font-weight:700;white-space:nowrap;opacity:0.8;">${primaryTbbm.tbbm_id} (Terkendala)</div>`,
        iconSize: [110, 22],
        iconAnchor: [55, 11],
      });
      L.marker([primaryTbbm.lat, primaryTbbm.lon], { icon: ghostIcon }).addTo(group);
    }

    // 5. Active TBBM Origin Pin (Google Maps style bold badge)
    const tbbmIcon = L.divIcon({
      className: '',
      html: `<div style="display:flex;flex-direction:column;align-items:center;">
        <div style="background:#004c97;color:#ffffff;border:2.5px solid #ffffff;border-radius:8px;padding:3px 8px;font-family:'Space Grotesk',sans-serif;font-size:10.5px;font-weight:700;white-space:nowrap;box-shadow:0 3px 10px rgba(0,0,0,0.3);">${activeTbbm.tbbm_id}${useBackupTbbm ? ' (Backup)' : ''}</div>
        <div style="width:12px;height:12px;border-radius:999px;background:#004c97;border:2.5px solid #ffffff;margin-top:-2px;box-shadow:0 2px 6px rgba(0,0,0,0.3);"></div>
      </div>`,
      iconSize: [110, 36],
      iconAnchor: [55, 32],
    });
    L.marker([activeTbbm.lat, activeTbbm.lon], { icon: tbbmIcon })
      .bindPopup(
        `<div style="font-family:'Plus Jakarta Sans',sans-serif;font-size:12px;"><strong>${activeTbbm.name}</strong><br/>Kapasitas: ${activeTbbm.capacity_kl.toLocaleString('id-ID')} KL · Armada: ${activeTbbm.fleet_count} truk</div>`
      )
      .addTo(group);

    // 6. SPBU Target Stop Teardrop Pins (Google Maps Red/Green Drop Pins)
    stops.forEach((s, idx) => {
      const roadConflict = activeTruckCap > s.maxTrk;
      const pinBg = roadConflict ? '#ea4335' : '#1e8e3e';
      const stopIcon = L.divIcon({
        className: '',
        html: `<div style="display:flex;flex-direction:column;align-items:center;">
          <div style="width:26px;height:26px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:${pinBg};border:2.5px solid #ffffff;box-shadow:0 3px 8px rgba(0,0,0,0.32);display:flex;align-items:center;justify-content:center;">
            <span style="transform:rotate(45deg);color:#ffffff;font-family:'Space Grotesk',sans-serif;font-size:11px;font-weight:700;">${idx + 1}</span>
          </div>
          <div style="margin-top:3px;background:#ffffff;color:#111317;border:1px solid #cbd5e1;border-radius:5px;padding:1px 5px;font-family:'Space Grotesk',sans-serif;font-size:9.5px;font-weight:700;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,0.18);">${s.id}</div>
        </div>`,
        iconSize: [64, 48],
        iconAnchor: [32, 30],
      });
      L.marker([s.lat, s.lon], { icon: stopIcon })
        .bindPopup(
          `<div style="font-family:'Plus Jakarta Sans',sans-serif;font-size:12px;"><strong>Stop #${idx + 1}: ${s.name} (${s.id})</strong><br/>${s.kab} · Tangki ${s.cap} KL<br/>Kelas jalan: ${s.rc} (maks truk ${s.maxTrk} KL)</div>`
        )
        .addTo(group);
    });

    // 7. Animated Tanker Truck Marker
    if (mode === 'cvrptw' || mode === 'compare') {
      const initPos = interpolateAlongPath(activeRoadPath, progress);
      const truckIcon = L.divIcon({
        className: '',
        html: `<div style="width:30px;height:30px;border-radius:999px;background:#1a73e8;border:3px solid #ffffff;box-shadow:0 3px 12px rgba(26,115,232,0.55);display:flex;align-items:center;justify-content:center;color:#ffffff;font-family:'Space Grotesk',sans-serif;font-size:9.5px;font-weight:700;">${activeTruckCap}</div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15],
      });
      truckMarkerRef.current = L.marker(initPos, {
        icon: truckIcon,
        zIndexOffset: 1000,
      }).addTo(group);
    }

    // Fit map cleanly to active route bounds
    const bounds = L.latLngBounds(activeRoadPath);
    if (primaryTbbm && useBackupTbbm) {
      bounds.extend([primaryTbbm.lat, primaryTbbm.lon]);
    }
    map.fitBounds(bounds, { padding: [46, 46], maxZoom: 13 });
  }, [
    route.route_id,
    activeTbbm,
    primaryTbbm,
    useBackupTbbm,
    stops,
    contextSpbus,
    mode,
    activeTruckCap,
    activeRoadPath,
    ragApproved,
    manualCongestionPct,
    effectivePenaltyPct,
    optimizedKm,
    reactiveKm,
    totalShiftHr,
  ]);

  // Smoothly move truck marker without redrawing the whole map
  useEffect(() => {
    if (!truckMarkerRef.current) return;
    const pos = interpolateAlongPath(activeRoadPath, progress);
    truckMarkerRef.current.setLatLng(pos);
  }, [progress, activeRoadPath]);

  return (
    <div
      className={cn(
        'relative w-full h-[360px] sm:h-[420px] bg-[var(--bg-canvas)]',
        layerStyle === 'road' && 'gmap-road-tiles',
        layerStyle === 'dark' && 'gmap-dark-tiles'
      )}
    >
      <div ref={containerRef} className="w-full h-full z-0" />

      {/* Google Maps-style Floating Layer Switcher (Top Right) */}
      <div className="absolute top-3 right-3 z-[400] flex items-center gap-1 rounded-md bg-[var(--bg-surface)]/95 backdrop-blur border border-[var(--border-strong)] p-1 shadow-md text-[11px] font-sub">
        {(
          [
            ['road', 'Peta Jalan', Layers],
            ['satellite', 'Satelit', Satellite],
            ['dark', 'Gelap', Navigation],
          ] as const
        ).map(([k, lbl, Icon]) => (
          <button
            key={k}
            onClick={() => setLayerStyle(k)}
            className={cn(
              'px-2 py-1 rounded inline-flex items-center gap-1 transition-colors',
              layerStyle === k
                ? 'bg-[var(--accent-blue)] text-white font-semibold'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            )}
          >
            <Icon className="w-3 h-3" />
            <span className="hidden sm:inline">{lbl}</span>
          </button>
        ))}
      </div>

      {/* Live OSRM Road Geometry Status Badge (Top Left) */}
      <div className="absolute top-3 left-3 z-[400] px-2.5 py-1 rounded-md bg-[var(--bg-surface)]/95 backdrop-blur border border-[var(--border-strong)] shadow-sm text-[10.5px] font-mono-num text-[var(--text-primary)] flex items-center gap-1.5">
        <span
          className={cn(
            'w-2 h-2 rounded-full',
            osrmLive ? 'bg-[var(--accent-green)]' : 'bg-amber-500'
          )}
        />
        {osrmLive ? 'Jalur Jalan Raya OSRM Aktif' : 'Memuat Jalur Jalan Raya OSRM...'}
      </div>
    </div>
  );
}

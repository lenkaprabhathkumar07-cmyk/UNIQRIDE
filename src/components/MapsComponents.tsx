/// <reference types="google.maps" />
import React, { useEffect, useRef, useState } from 'react';
import {
  AdvancedMarker,
  Map as GoogleMap,
  Pin,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import { MapPin, Navigation } from 'lucide-react';

export interface SelectedLocation {
  address: string;
  lat: number;
  lng: number;
}

interface PlaceAutocompleteInputProps {
  label: string;
  placeholder: string;
  value: SelectedLocation | null;
  onSelect: (loc: SelectedLocation) => void;
}

export function PlaceAutocompleteInput({
  label,
  placeholder,
  value,
  onSelect,
}: PlaceAutocompleteInputProps) {
  const placesLib = useMapsLibrary('places');
  const [inputValue, setInputValue] = useState(value?.address || '');
  const [suggestions, setSuggestions] = useState<google.maps.places.AutocompleteSuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [mapsUnavailable, setMapsUnavailable] = useState(false);
  const sessionTokenRef = useRef<google.maps.places.AutocompleteSessionToken | null>(null);

  useEffect(() => {
    const onQuota = () => setMapsUnavailable(true);
    window.addEventListener('gmp-quota-exceeded', onQuota);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuota);
  }, []);

  useEffect(() => {
    if (!placesLib || mapsUnavailable) return;
    if (!inputValue.trim() || (value && value.address === inputValue)) {
      setSuggestions([]);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const { AutocompleteSessionToken, AutocompleteSuggestion } = placesLib;
        if (!sessionTokenRef.current) {
          sessionTokenRef.current = new AutocompleteSessionToken();
        }
        setIsLoading(true);
        const res = await AutocompleteSuggestion.fetchAutocompleteSuggestions({
          input: inputValue,
          sessionToken: sessionTokenRef.current,
          includedRegionCodes: ['in'],
        });
        if (!cancelled) {
          setSuggestions(res?.suggestions || []);
          setOpen(true);
        }
      } catch (err) {
        console.error('Places autocomplete error:', err);
        if (!cancelled) {
          setSuggestions([]);
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }, 240);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [placesLib, inputValue, value, mapsUnavailable]);

  const handleSelectSuggestion = async (suggestion: google.maps.places.AutocompleteSuggestion) => {
    if (!suggestion.placePrediction) return;
    try {
      const place = suggestion.placePrediction.toPlace();
      await place.fetchFields({
        fields: ['displayName', 'formattedAddress', 'location'],
      });
      const loc = place.location;
      const address = place.formattedAddress || place.displayName || suggestion.placePrediction.text.text;
      if (loc) {
        const selected: SelectedLocation = {
          address,
          lat: loc.lat(),
          lng: loc.lng(),
        };
        setInputValue(address);
        setOpen(false);
        setSuggestions([]);
        sessionTokenRef.current = null;
        onSelect(selected);
      }
    } catch (err) {
      console.error('Place fetchFields error:', err);
    }
  };

  const handleUseCurrentGps = () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords = {
          address: `Current GPS (${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)})`,
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        };
        setInputValue(coords.address);
        setOpen(false);
        onSelect(coords);
      },
      () => {
        // Ignore if denied
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  };

  return (
    <div className="relative space-y-1.5">
      <div className="flex items-center justify-between">
        <label className="text-xs font-semibold text-emerald-950">{label}</label>
        <button
          type="button"
          onClick={handleUseCurrentGps}
          className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 hover:text-emerald-900"
        >
          <Navigation className="w-3 h-3" />
          Use GPS
        </button>
      </div>
      <div className="relative">
        <MapPin className="w-4 h-4 text-emerald-700 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          value={inputValue}
          onChange={(e) => {
            setInputValue(e.target.value);
            if (!e.target.value.trim()) setOpen(false);
          }}
          placeholder={placeholder}
          className="w-full pl-9 pr-3 py-2.5 text-sm bg-white border border-emerald-900/15 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-600"
        />
      </div>
      {isLoading && <p className="text-[11px] text-slate-500">Searching Google Places...</p>}

      {open && suggestions.length > 0 && (
        <ul className="absolute z-30 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-xl shadow-lg max-h-52 overflow-y-auto divide-y divide-slate-100">
          {suggestions.map((s, idx) => (
            <li key={idx}>
              <button
                type="button"
                onClick={() => handleSelectSuggestion(s)}
                className="w-full text-left px-3 py-2.5 text-xs hover:bg-emerald-50 text-slate-800 flex items-start gap-2"
              >
                <MapPin className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                <span>{s.placePrediction?.text.text}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function BoundsFitter({
  points,
}: {
  points: { lat: number; lng: number }[];
}) {
  const map = useMap();
  useEffect(() => {
    if (!map || points.length === 0) return;
    if (points.length === 1) {
      map.setCenter(points[0]);
      map.setZoom(15);
      return;
    }
    const bounds = new google.maps.LatLngBounds();
    for (const p of points) {
      bounds.extend(p);
    }
    map.fitBounds(bounds, 48);
  }, [map, points]);
  return null;
}

interface RideLiveMapProps {
  pickup: { lat: number; lng: number; label?: string };
  drop: { lat: number; lng: number; label?: string };
  driverLocation?: { lat: number; lng: number } | null;
  heightClass?: string;
}

export function RideLiveMap({
  pickup,
  drop,
  driverLocation,
  heightClass = 'h-52',
}: RideLiveMapProps) {
  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined;
  const points = [pickup, drop, ...(driverLocation ? [driverLocation] : [])];

  if (!apiKey) {
    return (
      <div className={`${heightClass} w-full rounded-xl bg-emerald-950/5 border border-emerald-900/15 flex flex-col items-center justify-center p-4 text-center`}>
        <MapPin className="w-5 h-5 text-emerald-700 mb-1" />
        <p className="text-xs font-medium text-emerald-950">
          Pickup ({pickup.lat.toFixed(4)}, {pickup.lng.toFixed(4)}) → Drop ({drop.lat.toFixed(4)}, {drop.lng.toFixed(4)})
        </p>
        {driverLocation && (
          <p className="text-[11px] font-mono-tabular text-emerald-700 mt-1">
            Live EV Bike GPS: {driverLocation.lat.toFixed(5)}, {driverLocation.lng.toFixed(5)}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className={`${heightClass} w-full rounded-xl overflow-hidden border border-emerald-900/15`}>
      <GoogleMap
        mapId="DEMO_MAP_ID"
        defaultCenter={driverLocation || pickup}
        defaultZoom={14}
        gestureHandling="greedy"
        disableDefaultUI
        internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
        style={{ width: '100%', height: '100%' }}
      >
        <BoundsFitter points={points} />
        <AdvancedMarker position={pickup} title={pickup.label || 'Pickup'}>
          <Pin background="#0B291E" borderColor="#061A13" glyphColor="#FFFFFF" />
        </AdvancedMarker>
        <AdvancedMarker position={drop} title={drop.label || 'Destination'}>
          <Pin background="#16A34A" borderColor="#14532D" glyphColor="#FFFFFF" />
        </AdvancedMarker>
        {driverLocation && (
          <AdvancedMarker position={driverLocation} title="EV Bike Live Location">
            <div className="px-2 py-1 rounded-full bg-emerald-600 text-white text-[10px] font-bold shadow-md border-2 border-white">
              EV BIKE
            </div>
          </AdvancedMarker>
        )}
      </GoogleMap>
    </div>
  );
}

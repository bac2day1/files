import { useEffect, useRef, useState } from 'react';
import { divIcon, map, marker, tileLayer, type Map as LeafletMap } from 'leaflet';
import 'leaflet/dist/leaflet.css';

const pin = divIcon({ className: 'photo-pin', iconSize: [26, 26], iconAnchor: [13, 31] });

export default function PhotoMap({ gps }: { gps: string }) {
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<LeafletMap | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const coords = gps.split(',');
  const [lat, lng] = coords.map(Number);
  const valid = coords.length === 2 && coords.every((part) => part.trim() !== '') &&
    lat !== undefined && lng !== undefined && Math.abs(lat) <= 85.051129 && Math.abs(lng) <= 180;
  useEffect(() => {
    if (!valid) return;
    const node = container.current!;
    const street = map(node, { worldCopyJump: true, minZoom: 2 }).setView([lat, lng], 15);
    view.current = street;
    street.attributionControl.setPrefix(false);
    tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors',
      maxZoom: 19, referrerPolicy: 'origin', updateWhenIdle: true,
    }).on('loading', () => setUnavailable(false)).on('tileerror', () => setUnavailable(true)).addTo(street);
    marker([lat, lng], { icon: pin, title: 'Photo location', interactive: false, keyboard: false }).addTo(street);
    const observer = new ResizeObserver(() => street.invalidateSize({ animate: false }));
    observer.observe(node);
    return () => {
      observer.disconnect();
      street.remove();
      view.current = null;
    };
  }, [lat, lng, valid]);

  if (!valid) return <small className="muted">Street map unavailable for these coordinates.</small>;
  return <div className="photo-map" onTouchStart={(e) => e.stopPropagation()} onTouchEnd={(e) => e.stopPropagation()}>
    <div ref={container} className="photo-streets" role="region" aria-label="Photo location map" />
    <button type="button" className="photo-recenter" onClick={() => view.current?.panTo([lat, lng])}>Recenter</button>
    {unavailable && <small role="status">Some streets couldn’t load. Check your connection.</small>}
  </div>;
}

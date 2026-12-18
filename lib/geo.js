// Locations are stored as the text "lat, lng" (encrypted at rest).
const RE = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

function parseLoc(s) {
  const m = RE.exec(String(s || ''));
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 ? { lat, lng } : null;
}

// Great-circle distance in metres
function distance(a, b) {
  const R = 6371000, rad = d => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const inside = (point, zone) => distance(point, zone) <= zone.radius_m;

// null = nothing to flag; otherwise a short code the dashboard shows
function zoneFlag(loc, zones) {
  if (!zones.length) return null;
  const p = parseLoc(loc);
  if (!p) return 'no-location';
  return zones.some(z => inside(p, z)) ? null : 'outside-zone';
}

module.exports = { parseLoc, distance, inside, zoneFlag };

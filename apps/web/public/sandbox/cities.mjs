export const DEFAULT_CITY_KEY = 'valencia-city';

export const PRIMARY_CITIES = Object.freeze([
  Object.freeze({ key: 'valencia-city', label: 'Valencia', icon: 'valencia' }),
  Object.freeze({ key: 'asturias-uvieu', label: 'Asturias', icon: 'asturias' }),
  Object.freeze({ key: 'taichung', label: 'Taichung', icon: 'taichung' }),
  Object.freeze({ key: 'sf-hills', label: 'San Francisco', icon: 'san-francisco' }),
]);

export const SHOWCASE_CITIES = Object.freeze([
  Object.freeze({ key: 'valencia-city', label: 'Valencia', group: 'Spain', city: 'valencia-city' }),
  Object.freeze({ key: 'asturias-uvieu', label: 'Asturias · Oviedo', group: 'Asturias', city: 'asturias-city' }),
  Object.freeze({ key: 'asturias-covadonga', label: 'Asturias · Covadonga', group: 'Asturias', city: 'asturias-city' }),
  Object.freeze({ key: 'asturias-picos', label: 'Asturias · Picos de Europa', group: 'Asturias', city: 'asturias-city' }),
  Object.freeze({ key: 'asturias-mina', label: 'Asturias · Pozu Sotón', group: 'Asturias', city: 'asturias-city' }),
  Object.freeze({ key: 'asturias-galeria', label: 'Asturias · Galería 7', group: 'Asturias', city: 'asturias-city' }),
  Object.freeze({ key: 'asturias-musel', label: 'Asturias · El Musel', group: 'Asturias', city: 'asturias-city' }),
  Object.freeze({ key: 'taichung', label: 'Taichung', group: 'Taiwan', city: 'taichung' }),
  Object.freeze({ key: 'sf-hills', label: 'San Francisco', group: 'USA', city: 'san-francisco' }),
  Object.freeze({ key: 'seidor-go', label: 'Seidor GO Office', group: 'Interior', city: 'seidor-go' }),
]);

export function showcaseCity(key) {
  return SHOWCASE_CITIES.find((c) => c.key === key) || null;
}

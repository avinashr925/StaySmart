import axios from "axios";
import mongoose from "mongoose";
import GeodataCache from "../models/geodataCache";
import { logger } from "../utils/logger";

const WEATHER_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const ATTRACTIONS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const USER_AGENT = "StaySmart-Vacation-Rentals/1.0 (https://stay-smart-bice.vercel.app)";

interface NearbyAttraction {
  id: string;
  name: string;
  type: "Tourism" | "Dining";
  distance: string;
  distKm: number;
  details: string;
}

function isValidCoordinates(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    !(lat === 0 && lng === 0) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  );
}

function dedupeAndSortAttractions(items: NearbyAttraction[]): NearbyAttraction[] {
  const seenNames = new Set<string>();
  return items
    .filter((el) => {
      if (!el.name) return false;
      const lower = el.name.trim().toLowerCase();
      if (!lower || seenNames.has(lower)) return false;
      seenNames.add(lower);
      return true;
    })
    .sort((a, b) => {
      if (a.distKm > 0 && b.distKm > 0) return a.distKm - b.distKm;
      if (a.distKm > 0) return -1;
      if (b.distKm > 0) return 1;
      return 0;
    });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Helper to generate a cache key clustered to ~1.1km grid
function getGeoKey(lat: number, lng: number, type: string) {
  const roundedLat = Number(lat).toFixed(2);
  const roundedLng = Number(lng).toFixed(2);
  return `${type}-${roundedLat}-${roundedLng}`;
}

function calculateDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function formatDistance(distKm: number): string {
  if (distKm < 1) {
    return `${Math.round(distKm * 1000)} m`;
  }
  return `${distKm.toFixed(1)} km`;
}

export async function getCachedWeather(lat: number, lng: number) {
  const key = getGeoKey(lat, lng, "weather");
  
  try {
    if (mongoose.connection.readyState === 1) {
      const cached = await GeodataCache.findOne({ key });
      if (cached && Date.now() - cached.updatedAt.getTime() < WEATHER_TTL_MS) {
        return cached.data;
      }
    }

    // Cache miss or expired - fetch from Open-Meteo
    logger.info(`Fetching weather forecast from Open-Meteo for [${lat}, ${lng}]`);
    const response = await axios.get(
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current_weather=true`,
      { timeout: 8000 }
    );

    const weatherData = response.data;
    if (weatherData && weatherData.current_weather) {
      if (mongoose.connection.readyState === 1) {
        await GeodataCache.findOneAndUpdate(
          { key },
          { key, type: "weather", data: weatherData },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        ).catch(() => {});
      }
      return weatherData;
    }
  } catch (err: any) {
    logger.warn(`Failed to fetch weather from Open-Meteo: ${err.message}.`);
  }

  // Fallback data: return null to indicate weather is temporarily unavailable
  return null;
}

async function fetchFromOverpass(numLat: number, numLng: number): Promise<NearbyAttraction[]> {
  // Query nodes & ways only (relations are slow on public Overpass instances),
  // with separate capped output blocks so one category cannot crowd out the other.
  const overpassQuery = `[out:json][timeout:8];(nw(around:10000,${numLat},${numLng})["tourism"~"attraction|viewpoint|museum|theme_park|gallery|artwork|zoo|beach_resort"];nw(around:10000,${numLat},${numLng})["historic"~"monument|memorial|castle|ruins|fort"];nw(around:10000,${numLat},${numLng})["natural"="beach"];nw(around:10000,${numLat},${numLng})["leisure"~"park|nature_reserve|water_park"];);out center qt 15;(nw(around:5000,${numLat},${numLng})["amenity"~"restaurant|cafe|bar|pub|fast_food|bakery"];);out center qt 15;`;

  const overpassEndpoints = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
  ];

  for (const endpoint of overpassEndpoints) {
    try {
      const response = await axios.post(
        endpoint,
        `data=${encodeURIComponent(overpassQuery)}`,
        {
          headers: {
            "User-Agent": USER_AGENT,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          timeout: 6000,
        }
      );

      if (response.data && Array.isArray(response.data.elements) && response.data.elements.length > 0) {
        const mapped = response.data.elements
          .filter((el: any) => el.tags && el.tags.name && el.tags.name.trim())
          .map((el: any): NearbyAttraction => {
            const itemLat = Number(el.lat ?? el.center?.lat);
            const itemLng = Number(el.lon ?? el.center?.lon);
            const hasCoords = isValidCoordinates(itemLat, itemLng);
            const distKm = hasCoords ? calculateDistanceKm(numLat, numLng, itemLat, itemLng) : 0;
            const isTourism = Boolean(
              el.tags.tourism || el.tags.historic || el.tags.natural || el.tags.leisure
            );
            const rawType: "Tourism" | "Dining" = isTourism ? "Tourism" : "Dining";
            const details = el.tags.cuisine
              ? `${el.tags.cuisine} cuisine`
              : el.tags.tourism ||
                el.tags.historic ||
                el.tags.natural ||
                el.tags.leisure ||
                el.tags.amenity ||
                (isTourism ? "Sightseeing" : "Dining");

            return {
              id: `ovp_${el.id}`,
              name: el.tags.name.trim(),
              type: rawType,
              distance: hasCoords ? formatDistance(distKm) : "Nearby",
              distKm,
              details,
            };
          });

        if (mapped.length > 0) {
          return dedupeAndSortAttractions(mapped);
        }
      }
    } catch (endpointErr: any) {
      logger.warn(`Overpass endpoint ${endpoint} failed: ${endpointErr.message}`);
    }
  }

  return [];
}

async function fetchFromPhoton(
  numLat: number,
  numLng: number,
  category: "Tourism" | "Dining",
  city: string
): Promise<NearbyAttraction[]> {
  try {
    const trimmedCity = city.trim();
    const query =
      category === "Dining"
        ? trimmedCity
          ? `restaurant ${trimmedCity}`
          : "restaurant"
        : trimmedCity
        ? `tourist attraction ${trimmedCity}`
        : "attraction";

    const params = new URLSearchParams({
      q: query,
      limit: "10",
      lang: "en",
    });

    const hasOrigin = isValidCoordinates(numLat, numLng);
    if (hasOrigin) {
      params.set("lat", String(numLat));
      params.set("lon", String(numLng));
    }

    const response = await axios.get(`https://photon.komoot.io/api/?${params.toString()}`, {
      headers: { "User-Agent": USER_AGENT },
      timeout: 5000,
    });

    const features = response.data?.features;
    if (!Array.isArray(features) || features.length === 0) {
      return [];
    }

    const items = features
      .filter((f: any) => {
        const name = f?.properties?.name;
        if (!name || typeof name !== "string" || !name.trim()) return false;
        const osmKey = f.properties.osm_key;
        const osmValue = f.properties.osm_value;
        if (
          osmKey === "boundary" ||
          osmValue === "administrative" ||
          osmValue === "city" ||
          osmValue === "town"
        ) {
          return false;
        }
        return true;
      })
      .map((f: any, idx: number): NearbyAttraction | null => {
        const coords = f.geometry?.coordinates;
        const itemLng = Array.isArray(coords) ? Number(coords[0]) : NaN;
        const itemLat = Array.isArray(coords) ? Number(coords[1]) : NaN;
        const hasCoords = isValidCoordinates(itemLat, itemLng);
        const distKm =
          hasOrigin && hasCoords ? calculateDistanceKm(numLat, numLng, itemLat, itemLng) : 0;

        if (hasOrigin && hasCoords && distKm > 35) {
          return null;
        }

        const props = f.properties;
        return {
          id: `pho_${props.osm_type || "n"}_${props.osm_id || idx}`,
          name: String(props.name).trim(),
          type: category,
          distance: hasOrigin && hasCoords ? formatDistance(distKm) : "Nearby",
          distKm,
          details: props.osm_value || props.osm_key || (category === "Tourism" ? "Sightseeing" : "Dining"),
        };
      })
      .filter((x: NearbyAttraction | null): x is NearbyAttraction => x !== null);

    return dedupeAndSortAttractions(items);
  } catch (err: any) {
    logger.warn(`Photon fallback (${category}) failed: ${err.message}`);
    return [];
  }
}

async function fetchFromWikipedia(numLat: number, numLng: number): Promise<NearbyAttraction[]> {
  if (!isValidCoordinates(numLat, numLng)) return [];
  try {
    const params = new URLSearchParams({
      action: "query",
      list: "geosearch",
      gscoord: `${numLat}|${numLng}`,
      gsradius: "10000",
      gslimit: "10",
      format: "json",
    });

    const response = await axios.get(`https://en.wikipedia.org/w/api.php?${params.toString()}`, {
      headers: { "User-Agent": USER_AGENT },
      timeout: 5000,
    });

    const list = response.data?.query?.geosearch;
    if (!Array.isArray(list) || list.length === 0) return [];

    const items: NearbyAttraction[] = list
      .filter((item: any) => item?.title && typeof item.title === "string")
      .map((item: any): NearbyAttraction => {
        const distMeters = Number(item.dist);
        const distKm = Number.isFinite(distMeters) ? distMeters / 1000 : 0;
        return {
          id: `wiki_${item.pageid}`,
          name: item.title.trim(),
          type: "Tourism",
          distance: Number.isFinite(distMeters) ? formatDistance(distKm) : "Nearby",
          distKm,
          details: "Landmark",
        };
      });

    return dedupeAndSortAttractions(items);
  } catch (err: any) {
    logger.warn(`Wikipedia GeoSearch fallback failed: ${err.message}`);
    return [];
  }
}

async function fetchFromNominatim(
  numLat: number,
  numLng: number,
  city: string,
  country: string,
  needTourism: boolean,
  needDining: boolean
): Promise<NearbyAttraction[]> {
  const trimmedCity = city.trim();
  if (!trimmedCity) return [];

  const locationQuery = country.trim() ? `${trimmedCity}, ${country.trim()}` : trimmedCity;
  const hasOrigin = isValidCoordinates(numLat, numLng);
  const queries: Array<{ q: string; type: "Tourism" | "Dining" }> = [];
  if (needTourism) queries.push({ q: `attractions in ${locationQuery}`, type: "Tourism" });
  if (needDining) queries.push({ q: `restaurants in ${locationQuery}`, type: "Dining" });

  const collected: NearbyAttraction[] = [];

  for (let i = 0; i < queries.length; i++) {
    const { q, type } = queries[i];
    if (i > 0) {
      await sleep(1100); // Respect Nominatim's 1 req/sec usage policy
    }
    try {
      const response = await axios.get(
        `https://nominatim.openstreetmap.org/search?format=jsonv2&q=${encodeURIComponent(q)}&limit=8`,
        {
          headers: { "User-Agent": USER_AGENT },
          timeout: 6000,
        }
      );

      if (!Array.isArray(response.data)) continue;

      response.data.forEach((item: any, idx: number) => {
        if (!item?.name && !item?.display_name) return;
        if (item.category === "boundary" || item.type === "administrative") return;

        const itemLat = Number(item.lat);
        const itemLng = Number(item.lon);
        const hasCoords = isValidCoordinates(itemLat, itemLng);
        const distKm =
          hasOrigin && hasCoords ? calculateDistanceKm(numLat, numLng, itemLat, itemLng) : 0;

        if (hasOrigin && hasCoords && distKm > 50) return;

        const placeName = String(item.name || item.display_name.split(",")[0]).trim();
        collected.push({
          id: `osm_${item.place_id || `${type}_${idx}`}`,
          name: placeName,
          type,
          distance: hasOrigin && hasCoords ? formatDistance(distKm) : "Nearby",
          distKm,
          details: item.type || item.category || (type === "Tourism" ? "Sightseeing" : "Dining"),
        });
      });
    } catch (nomErr: any) {
      logger.warn(`Nominatim fallback (${type}) failed: ${nomErr.message}`);
    }
  }

  return dedupeAndSortAttractions(collected);
}

export async function getCachedAttractions(lat: number, lng: number, city = "", country = "") {
  const numLat = Number(lat);
  const numLng = Number(lng);
  const hasOrigin = isValidCoordinates(numLat, numLng);
  const trimmedCity = String(city || "").trim();
  const trimmedCountry = String(country || "").trim();

  if (!hasOrigin && !trimmedCity) {
    return [];
  }

  const key = hasOrigin
    ? getGeoKey(numLat, numLng, "attractions")
    : `attractions-city-${trimmedCity.toLowerCase()}-${trimmedCountry.toLowerCase()}`;

  let staleData: NearbyAttraction[] = [];

  try {
    if (mongoose.connection.readyState === 1) {
      const cached = await GeodataCache.findOne({ key });
      if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
        if (Date.now() - cached.updatedAt.getTime() < ATTRACTIONS_TTL_MS) {
          return cached.data;
        }
        staleData = cached.data;
      }
    }

    let combined: NearbyAttraction[] = [];

    // 1) Primary source: OSM Overpass API (when valid coordinates exist)
    if (hasOrigin) {
      logger.info(`Fetching nearby attractions from Overpass for [${numLat}, ${numLng}]`);
      combined = await fetchFromOverpass(numLat, numLng);
    }

    const countByType = (list: NearbyAttraction[]) => ({
      tourism: list.filter((a) => a.type === "Tourism").length,
      dining: list.filter((a) => a.type === "Dining").length,
    });

    // 2) Fast parallel fallbacks for any missing/thin category (Photon + Wikipedia GeoSearch)
    let counts = countByType(combined);
    if (counts.tourism < 3 || counts.dining < 3) {
      const fallbackJobs: Promise<NearbyAttraction[]>[] = [];
      if (counts.dining < 3) {
        fallbackJobs.push(fetchFromPhoton(numLat, numLng, "Dining", trimmedCity));
      }
      if (counts.tourism < 3) {
        fallbackJobs.push(fetchFromPhoton(numLat, numLng, "Tourism", trimmedCity));
        if (hasOrigin) {
          fallbackJobs.push(fetchFromWikipedia(numLat, numLng));
        }
      }

      const settled = await Promise.allSettled(fallbackJobs);
      for (const result of settled) {
        if (result.status === "fulfilled" && result.value.length > 0) {
          combined.push(...result.value);
        }
      }
      combined = dedupeAndSortAttractions(combined);
    }

    // 3) Final fallback: sequential Nominatim lookup by city/country (respects 1 req/sec policy)
    counts = countByType(combined);
    if ((counts.tourism === 0 || counts.dining === 0) && trimmedCity) {
      const nomResults = await fetchFromNominatim(
        numLat,
        numLng,
        trimmedCity,
        trimmedCountry,
        counts.tourism === 0,
        counts.dining === 0
      );
      if (nomResults.length > 0) {
        combined = dedupeAndSortAttractions([...combined, ...nomResults]);
      }
    }

    if (combined.length > 0) {
      if (mongoose.connection.readyState === 1) {
        await GeodataCache.findOneAndUpdate(
          { key },
          { key, type: "attractions", data: combined },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        ).catch(() => {});
      }
      return combined;
    }
  } catch (err: any) {
    logger.warn(`Failed to fetch attractions: ${err.message}.`);
  }

  // Return stale cached data if live providers are temporarily unreachable
  return staleData;
}

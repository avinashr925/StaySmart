import axios from "axios";
import mongoose from "mongoose";
import GeodataCache from "../models/geodataCache";
import { logger } from "../utils/logger";

const WEATHER_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const ATTRACTIONS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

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

export async function getCachedAttractions(lat: number, lng: number, city = "", country = "") {
  if (!lat || !lng || isNaN(Number(lat)) || isNaN(Number(lng))) {
    return [];
  }

  const numLat = Number(lat);
  const numLng = Number(lng);
  const key = getGeoKey(numLat, numLng, "attractions");

  try {
    if (mongoose.connection.readyState === 1) {
      const cached = await GeodataCache.findOne({ key });
      if (cached && Date.now() - cached.updatedAt.getTime() < ATTRACTIONS_TTL_MS) {
        return cached.data;
      }
    }

    // Cache miss - query OSM Overpass API for real nodes, ways, and relations
    logger.info(`Fetching nearby attractions from Overpass for [${numLat}, ${numLng}]`);
    
    const overpassQuery = `[out:json][timeout:12];(nwr(around:5000,${numLat},${numLng})["tourism"~"attraction|viewpoint|museum|theme_park|gallery|artwork|zoo"];nwr(around:3000,${numLat},${numLng})["amenity"~"restaurant|cafe|bar|pub"];nwr(around:5000,${numLat},${numLng})["historic"~"monument|memorial|castle|ruins|fort"];);out center 25;`;
    
    const overpassEndpoints = [
      "https://overpass-api.de/api/interpreter",
      "https://overpass.kumi.systems/api/interpreter",
    ];

    let elements: any[] = [];

    for (const endpoint of overpassEndpoints) {
      try {
        const response = await axios.post(
          endpoint,
          `data=${encodeURIComponent(overpassQuery)}`,
          {
            headers: {
              "User-Agent": "StaySmart-Vacation-Rentals/1.0",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            timeout: 10000,
          }
        );

        if (response.data && Array.isArray(response.data.elements) && response.data.elements.length > 0) {
          elements = response.data.elements;
          break;
        }
      } catch (endpointErr: any) {
        logger.warn(`Overpass endpoint ${endpoint} failed: ${endpointErr.message}`);
      }
    }

    if (elements.length > 0) {
      const seenNames = new Set<string>();
      const attractions = elements
        .filter((el: any) => el.tags && el.tags.name && el.tags.name.trim())
        .map((el: any) => {
          const itemLat = el.lat || el.center?.lat;
          const itemLng = el.lon || el.center?.lon;
          const distKm = itemLat && itemLng ? calculateDistanceKm(numLat, numLng, itemLat, itemLng) : 0;
          const isTourism = !!(el.tags.tourism || el.tags.historic);
          const rawType = isTourism ? "Tourism" : "Dining";
          const details = el.tags.cuisine
            ? `${el.tags.cuisine} cuisine`
            : el.tags.tourism || el.tags.historic || el.tags.amenity || (isTourism ? "Sightseeing" : "Dining");

          return {
            id: String(el.id),
            name: el.tags.name.trim(),
            type: rawType,
            distance: distKm > 0 ? formatDistance(distKm) : "Nearby",
            distKm,
            details,
          };
        })
        .filter((el: any) => {
          const lower = el.name.toLowerCase();
          if (seenNames.has(lower)) return false;
          seenNames.add(lower);
          return true;
        })
        .sort((a: any, b: any) => a.distKm - b.distKm);

      if (attractions.length > 0) {
        if (mongoose.connection.readyState === 1) {
          await GeodataCache.findOneAndUpdate(
            { key },
            { key, type: "attractions", data: attractions },
            { upsert: true, new: true, setDefaultsOnInsert: true }
          ).catch(() => {});
        }
        return attractions;
      }
    }

    // Fallback: If Overpass is unavailable, query OSM Nominatim for real POIs in that city
    if (city) {
      try {
        const [tourRes, restRes] = await Promise.allSettled([
          axios.get(`https://nominatim.openstreetmap.org/search?format=json&q=attractions+in+${encodeURIComponent(city)}&limit=10`, {
            headers: { "User-Agent": "StaySmart-Vacation-Rentals/1.0" },
            timeout: 6000,
          }),
          axios.get(`https://nominatim.openstreetmap.org/search?format=json&q=restaurants+in+${encodeURIComponent(city)}&limit=10`, {
            headers: { "User-Agent": "StaySmart-Vacation-Rentals/1.0" },
            timeout: 6000,
          }),
        ]);

        const rawList: any[] = [];
        if (tourRes.status === "fulfilled" && Array.isArray(tourRes.value.data)) {
          tourRes.value.data.forEach((item: any) => rawList.push({ ...item, _isTour: true }));
        }
        if (restRes.status === "fulfilled" && Array.isArray(restRes.value.data)) {
          restRes.value.data.forEach((item: any) => rawList.push({ ...item, _isTour: false }));
        }

        const seenNames = new Set<string>();
        const realPlaces = rawList
          .filter((item: any) => {
            if (!item.name && !item.display_name) return false;
            if (item.category === "boundary" || item.type === "administrative") return false;
            return true;
          })
          .map((item: any, idx: number) => {
            const itemLat = Number(item.lat);
            const itemLng = Number(item.lon);
            const distKm = itemLat && itemLng ? calculateDistanceKm(numLat, numLng, itemLat, itemLng) : 0;
            const placeName = item.name || item.display_name.split(",")[0];

            return {
              id: `osm_${item.place_id || idx}`,
              name: placeName,
              type: item._isTour ? "Tourism" : "Dining",
              distance: distKm > 0 ? formatDistance(distKm) : "Nearby",
              distKm,
              details: item.type || item.category || (item._isTour ? "Sightseeing" : "Dining"),
            };
          })
          .filter((el: any) => {
            const lower = el.name.toLowerCase();
            if (seenNames.has(lower)) return false;
            seenNames.add(lower);
            return true;
          })
          .sort((a: any, b: any) => a.distKm - b.distKm);

        if (realPlaces.length > 0) {
          if (mongoose.connection.readyState === 1) {
            await GeodataCache.findOneAndUpdate(
              { key },
              { key, type: "attractions", data: realPlaces },
              { upsert: true, new: true, setDefaultsOnInsert: true }
            ).catch(() => {});
          }
          return realPlaces;
        }
      } catch (nomErr: any) {
        logger.warn(`Nominatim fallback failed: ${nomErr.message}`);
      }
    }
  } catch (err: any) {
    logger.warn(`Failed to fetch attractions: ${err.message}.`);
  }

  return [];
}

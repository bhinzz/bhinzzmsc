# BHINZZ MUSIC API — YouTube Data API v3
# Kontrak endpoint /api/search dan /api/home dipertahankan agar frontend lama tetap kompatibel.
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
import json
import os
import time

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET"],
    allow_headers=["*"],
)

YOUTUBE_API_KEY = os.getenv("YOUTUBE_API_KEY", "").strip()
YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search"
CACHE_TTL = 1800
search_cache = {}
home_cache = {"data": None, "timestamp": 0}
trending_cache = {"data": None, "timestamp": 0}


def format_results(items):
    cleaned = []
    for item in items or []:
        video_id = (item.get("id") or {}).get("videoId")
        snippet = item.get("snippet") or {}
        if not video_id:
            continue
        thumbnails = snippet.get("thumbnails") or {}
        thumbnail = (
            (thumbnails.get("maxres") or {}).get("url")
            or (thumbnails.get("high") or {}).get("url")
            or (thumbnails.get("medium") or {}).get("url")
            or (thumbnails.get("default") or {}).get("url")
            or ""
        )
        cleaned.append({
            "videoId": video_id,
            "title": snippet.get("title") or "Judul tidak diketahui",
            "artist": snippet.get("channelTitle") or "Artis tidak diketahui",
            "thumbnail": thumbnail,
        })
    return cleaned


def youtube_search(query: str, limit: int = 12):
    query = (query or "").strip()
    if not query:
        return []
    if not YOUTUBE_API_KEY:
        raise RuntimeError("API key belum dipasang. Tambahkan YOUTUBE_API_KEY di Environment Variables Vercel.")

    cache_key = f"{query.lower()}::{limit}"
    now = time.time()
    cached = search_cache.get(cache_key)
    if cached and now - cached["timestamp"] < CACHE_TTL:
        return cached["data"]

    params = urlencode({
        "part": "snippet",
        "q": query,
        "type": "video",
        "videoCategoryId": "10",
        "maxResults": max(1, min(int(limit), 50)),
        "order": "relevance",
        "safeSearch": "moderate",
        "key": YOUTUBE_API_KEY,
    })
    request = Request(
        f"{YOUTUBE_SEARCH_URL}?{params}",
        headers={"Accept": "application/json", "User-Agent": "BHINZZ-MUSIC/1.0"},
    )
    try:
        with urlopen(request, timeout=12) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except HTTPError as exc:
        # Jangan teruskan URL/query mentah yang mengandung API key ke respons publik.
        if exc.code == 403:
            raise RuntimeError("YouTube Data API menolak permintaan. Periksa kuota, billing, dan pembatasan API key.")
        if exc.code == 400:
            raise RuntimeError("Permintaan pencarian YouTube tidak valid.")
        raise RuntimeError(f"YouTube Data API mengalami kendala (HTTP {exc.code}).")
    except (URLError, TimeoutError):
        raise RuntimeError("Tidak dapat terhubung ke YouTube Data API. Coba lagi nanti.")

    data = format_results(payload.get("items", []))
    search_cache[cache_key] = {"data": data, "timestamp": now}
    return data


def format_popular_videos(items):
    cleaned = []
    for item in items or []:
        video_id = item.get("id")
        snippet = item.get("snippet") or {}
        if not video_id:
            continue
        thumbnails = snippet.get("thumbnails") or {}
        thumbnail = (
            (thumbnails.get("maxres") or {}).get("url")
            or (thumbnails.get("high") or {}).get("url")
            or (thumbnails.get("medium") or {}).get("url")
            or (thumbnails.get("default") or {}).get("url")
            or ""
        )
        cleaned.append({
            "videoId": video_id,
            "title": snippet.get("title") or "Judul tidak diketahui",
            "artist": snippet.get("channelTitle") or "Artis tidak diketahui",
            "thumbnail": thumbnail,
        })
    return cleaned


def youtube_most_popular_music(limit: int = 12):
    now = time.time()
    if trending_cache["data"] is not None and now - trending_cache["timestamp"] < CACHE_TTL:
        return trending_cache["data"]
    if not YOUTUBE_API_KEY:
        raise RuntimeError("API key belum dipasang. Tambahkan YOUTUBE_API_KEY di Environment Variables Vercel.")
    params = urlencode({
        "part": "snippet",
        "chart": "mostPopular",
        "regionCode": "ID",
        "videoCategoryId": "10",
        "maxResults": max(1, min(int(limit), 50)),
        "key": YOUTUBE_API_KEY,
    })
    request = Request(f"https://www.googleapis.com/youtube/v3/videos?{params}", headers={"Accept": "application/json"})
    try:
        with urlopen(request, timeout=12) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except HTTPError as exc:
        if exc.code == 403:
            raise RuntimeError("YouTube Data API menolak permintaan trending. Periksa kuota dan pembatasan API key.")
        raise RuntimeError(f"YouTube Data API mengalami kendala (HTTP {exc.code}).")
    except (URLError, TimeoutError):
        raise RuntimeError("Tidak dapat terhubung ke YouTube Data API. Coba lagi nanti.")
    data = format_popular_videos(payload.get("items", []))
    trending_cache["data"] = data
    trending_cache["timestamp"] = now
    return data


@app.get("/api/search")
def search_music(query: str):
    try:
        return {"status": "success", "data": youtube_search(query, 12)}
    except Exception as exc:
        return {"status": "error", "message": str(exc)}


@app.get("/api/trending")
def get_trending_music():
    try:
        return {"status": "success", "data": youtube_most_popular_music(12)}
    except Exception as exc:
        return {"status": "error", "message": str(exc)}


@app.get("/api/home")
def get_home_data():
    now = time.time()
    if home_cache["data"] is not None and now - home_cache["timestamp"] < CACHE_TTL:
        return {"status": "success", "data": home_cache["data"]}

    queries = {
        "recent": "lagu indonesia hits terbaru",
        "anyar": "lagu pop indonesia rilis terbaru",
        "gembira": "lagu ceria gembira semangat",
        "charts": "top lagu indonesia populer",
        "galau": "lagu galau sedih indonesia populer",
        "baru": "lagu viral terbaru indonesia",
        "tiktok": "lagu viral tiktok indonesia",
        "artists": "penyanyi pop indonesia populer",
    }
    try:
        data = {key: youtube_search(query, 8 if key != "recent" else 4) for key, query in queries.items()}
        home_cache["data"] = data
        home_cache["timestamp"] = now
        return {"status": "success", "data": data}
    except Exception as exc:
        return {"status": "error", "message": str(exc)}
      

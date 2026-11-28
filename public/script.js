// --- 0. REGISTER PWA & CUSTOM INSTALL BUTTON ---
let deferredPrompt;
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(err => console.log('PWA gagal terdaftar:', err));
    });
}

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); 
    deferredPrompt = e;
    const installBtn = document.getElementById('installAppBtn');
    if(installBtn) {
        installBtn.style.display = 'flex'; 
        installBtn.addEventListener('click', async () => {
            deferredPrompt.prompt();
            const { outcome } = await deferredPrompt.userChoice;
            if(outcome === 'accepted') {
                installBtn.style.display = 'none'; 
            }
            deferredPrompt = null;
        });
    }
});

// --- 1. INDEXEDDB SETUP (SannMusicDB) ---
let db = null;
let dbReady = false;
try {
    if (!('indexedDB' in window)) throw new Error('Browser tidak mendukung IndexedDB');
    const request = indexedDB.open("SannMusicDB", 2);
    request.onupgradeneeded = function(e) {
        db = e.target.result;
        if (!db.objectStoreNames.contains('playlists')) db.createObjectStore('playlists', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('liked_songs')) db.createObjectStore('liked_songs', { keyPath: 'videoId' });
        if (!db.objectStoreNames.contains('play_history')) db.createObjectStore('play_history', { keyPath: 'id', autoIncrement: true });
    };
    request.onsuccess = function(e) {
        db = e.target.result;
        dbReady = true;
        db.onversionchange = () => db.close();
        renderLibraryUI();
        renderSearchHistory();
        renderRecap();
        renderRecommendation();
    };
    request.onerror = function() {
        console.error('IndexedDB gagal dibuka:', request.error);
        showToast('Penyimpanan lokal gagal dibuka. Musik tetap bisa dicari.');
    };
    request.onblocked = function() {
        console.warn('IndexedDB tertahan oleh tab lain.');
        showToast('Tutup tab BHINZZ MUSIC lain lalu muat ulang.');
    };
} catch (error) {
    console.error('IndexedDB tidak tersedia:', error);
    setTimeout(() => showToast('Penyimpanan lokal tidak tersedia. Fitur playlist dibatasi.'), 0);
}

// Riwayat pemutaran lokal. Database lama tidak dihapus; hanya menambah object store baru.
let historyRecordId = null;
let historyLastSavedTime = 0;
let historyFlushTimer = null;
let historyPending = false;
let recapPeriod = 'year';
let recapSlides = [];
let recapSlideIndex = 0;
let recapSlideTimer = null;
let sleepTimerHandle = null;
let shuffleEnabled = false;
let repeatEnabled = false;
let previousTrackSnapshot = null;
let currentQueue = [];
let queueIndex = -1;
let pendingActionTrack = null;

function savePlayHistoryStart(track) {
    if (!db || !dbReady || !track) return;
    const tx = db.transaction('play_history', 'readwrite');
    const req = tx.objectStore('play_history').add({
        videoId: track.videoId, title: track.title, artist: track.artist || 'Artis tidak diketahui',
        img: track.img || track.thumbnail || '', playedAt: Date.now(), secondsPlayed: 0
    });
    req.onsuccess = () => { historyRecordId = req.result; historyLastSavedTime = 0; historyPending = true; refreshHistoryViews(); };
}

function flushPlayHistory() {
    if (!db || !dbReady || historyRecordId === null || !historyPending || activeProvider !== 'audius') return;
    const currentTime = Number(audioPlayer.currentTime) || 0;
    if (currentTime < historyLastSavedTime) { historyLastSavedTime = currentTime; return; }
    const delta = currentTime - historyLastSavedTime;
    if (delta < 0.5) return;
    historyLastSavedTime = currentTime;
    const tx = db.transaction('play_history', 'readwrite');
    const store = tx.objectStore('play_history');
    const req = store.get(historyRecordId);
    req.onsuccess = () => {
        if (!req.result) return;
        const row = req.result;
        row.secondsPlayed = (Number(row.secondsPlayed) || 0) + delta;
        store.put(row);
    };
}

function getPlayHistory(callback) {
    if (!db || !dbReady || !db.objectStoreNames.contains('play_history')) { callback([]); return; }
    const tx = db.transaction('play_history', 'readonly');
    const req = tx.objectStore('play_history').getAll();
    req.onsuccess = () => callback((req.result || []).sort((a, b) => b.playedAt - a.playedAt));
    req.onerror = () => callback([]);
}

function refreshHistoryViews() {
    renderSearchHistory();
    renderRecap();
}

// --- 2. AUDIO PLAYER + AUDIUS API ---
// YouTube Music tetap menjadi katalog/pencarian. Audio diputar dari track
// Audius yang memang tersedia melalui API; tidak mengekstrak audio YouTube.
const AUDIUS_API = 'https://api.audius.co/v1';
const AUDIUS_APP_NAME = 'BHINZZ_MUSIC';
const audioPlayer = document.getElementById('audio-player') || new Audio();
// Web Audio needs CORS permission from the streaming host to process cross-origin audio.
audioPlayer.crossOrigin = 'anonymous';
let soundMode = 'normal';
let soundAudioContext = null;
let soundSourceNode = null;
let soundFilterNode = null;
let soundPannerNode = null;
let soundDryGain = null;
let soundWetGain = null;
let soundConvolver = null;
let soundLfo = null;
let soundLfoGain = null;
let soundEffectsReady = false;
let isPlaying = false;
let currentTrack = null;
let activeProvider = 'none';
let progressInterval = null;
let playbackRequestId = 0;
let youtubePlayer = null;
let youtubePlayerReady = false;
let pendingYouTubeTrack = null;

// Callback resmi YouTube IFrame Player API.
window.onYouTubeIframeAPIReady = function () {
    youtubePlayerReady = true;
    if (pendingYouTubeTrack) startYouTubeEmbed(pendingYouTubeTrack);
};

function setPlayButtonState(playing) {
    isPlaying = Boolean(playing);
    const playIconPath = "M8 5v14l11-7z";
    const pauseIconPath = "M6 19h4V5H6v14zm8-14v14h4V5h-4z";
    const path = isPlaying ? pauseIconPath : playIconPath;
    const mainPlayBtn = document.getElementById('mainPlayBtn');
    const miniPlayBtn = document.getElementById('miniPlayBtn');
    if (mainPlayBtn) mainPlayBtn.innerHTML = `<path d="${path}"></path>`;
    if (miniPlayBtn) miniPlayBtn.innerHTML = `<path d="${path}"></path>`;
    const islandPlay = document.getElementById('islandPlay');
    if (islandPlay) islandPlay.textContent = isPlaying ? 'Ⅱ' : '▶';
    if ('mediaSession' in navigator) {
        try { navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused'; } catch (_) {}
    }
}

function normalizeMusicText(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/\([^)]*(official|audio|video|lyrics?|visualizer|mv|hd|4k|remaster|live)[^)]*\)/gi, ' ')
        .replace(/\[[^\]]*(official|audio|video|lyrics?|visualizer|mv|hd|4k|remaster|live)[^\]]*\]/gi, ' ')
        .replace(/\b(official music video|official video|official audio|lyrics video|lyric video|visualizer|music video|audio|lyrics|lyric|hd|4k|remastered)\b/gi, ' ')
        .replace(/\b(feat\.?|ft\.?)\b.*$/i, ' ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function tokenSimilarity(a, b) {
    const aa = new Set(normalizeMusicText(a).split(' ').filter(Boolean));
    const bb = new Set(normalizeMusicText(b).split(' ').filter(Boolean));
    if (!aa.size || !bb.size) return 0;
    let overlap = 0;
    aa.forEach(token => { if (bb.has(token)) overlap++; });
    return overlap / new Set([...aa, ...bb]).size;
}

const SOUND_MODE_NAMES = { normal:'Normal', sped:'Sped up', slowed:'Slowed + reverb', nightcore:'Nightcore', lofi:'Lo-fi', '8d':'8D', concert:'Konser' };

function buildReverbImpulse(context, seconds, decay) {
    const length = Math.max(1, Math.floor(context.sampleRate * seconds));
    const impulse = context.createBuffer(2, length, context.sampleRate);
    for (let channel = 0; channel < 2; channel++) {
        const data = impulse.getChannelData(channel);
        for (let i = 0; i < length; i++) {
            const fade = Math.pow(1 - i / length, decay);
            data[i] = (Math.random() * 2 - 1) * fade;
        }
    }
    return impulse;
}

function setupSoundEffects() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return false;
    try {
        if (!soundAudioContext) {
            soundAudioContext = new AudioContextClass();
            soundSourceNode = soundAudioContext.createMediaElementSource(audioPlayer);
            soundFilterNode = soundAudioContext.createBiquadFilter();
            soundFilterNode.type = 'peaking';
            soundFilterNode.frequency.value = 1200;
            soundFilterNode.Q.value = 0.7;
            soundPannerNode = soundAudioContext.createStereoPanner ? soundAudioContext.createStereoPanner() : null;
            soundDryGain = soundAudioContext.createGain();
            soundWetGain = soundAudioContext.createGain();
            soundConvolver = soundAudioContext.createConvolver();
            soundConvolver.buffer = buildReverbImpulse(soundAudioContext, 2.2, 2.4);
            soundSourceNode.connect(soundFilterNode);
            if (soundPannerNode) soundFilterNode.connect(soundPannerNode);
            const outputNode = soundPannerNode || soundFilterNode;
            outputNode.connect(soundDryGain);
            soundDryGain.connect(soundAudioContext.destination);
            outputNode.connect(soundConvolver);
            soundConvolver.connect(soundWetGain);
            soundWetGain.connect(soundAudioContext.destination);
            soundEffectsReady = true;
        }
        if (soundAudioContext.state === 'suspended') soundAudioContext.resume().catch(() => {});
        return true;
    } catch (error) {
        console.warn('Efek suara tidak dapat diinisialisasi:', error);
        soundEffectsReady = false;
        return false;
    }
}

function stopSoundLfo() {
    if (soundLfo) {
        try { soundLfo.stop(); } catch (_) {}
        try { soundLfo.disconnect(); } catch (_) {}
        soundLfo = null;
    }
    if (soundLfoGain) {
        try { soundLfoGain.disconnect(); } catch (_) {}
        soundLfoGain = null;
    }
    if (soundPannerNode && soundAudioContext) {
        try { soundPannerNode.pan.cancelScheduledValues(soundAudioContext.currentTime); soundPannerNode.pan.setTargetAtTime(0, soundAudioContext.currentTime, 0.08); } catch (_) {}
    }
}

function applySoundMode(mode) {
    if (activeProvider === 'youtube') { showToast('Efek audio hanya tersedia untuk audio Audius.'); return; }
    if (!SOUND_MODE_NAMES[mode]) return;
    soundMode = mode;
    const ready = setupSoundEffects();
    stopSoundLfo();
    const now = soundAudioContext ? soundAudioContext.currentTime : 0;
    const target = (param, value, timeConstant = 0.12) => {
        if (!param || !soundAudioContext) return;
        try { param.cancelScheduledValues(now); param.setTargetAtTime(value, now, timeConstant); } catch (_) { param.value = value; }
    };
    audioPlayer.playbackRate = ({ normal:1, sped:1.18, slowed:0.82, nightcore:1.4, lofi:1, '8d':1, concert:1 })[mode];
    if (ready) {
        soundFilterNode.type = mode === 'lofi' ? 'lowpass' : 'peaking';
        soundFilterNode.frequency.setTargetAtTime(mode === 'lofi' ? 5200 : 1200, now, 0.12);
        soundFilterNode.Q.setTargetAtTime(mode === 'lofi' ? 0.65 : 0.7, now, 0.12);
        soundFilterNode.gain.setTargetAtTime(mode === 'lofi' ? -2.5 : 0, now, 0.12);
        target(soundDryGain.gain, ({ normal:1, sped:1, slowed:0.78, nightcore:1, lofi:1, '8d':1, concert:0.72 })[mode]);
        target(soundWetGain.gain, ({ normal:0, sped:0, slowed:0.42, nightcore:0, lofi:0.04, '8d':0, concert:0.62 })[mode]);
        if (mode === 'concert' || mode === 'slowed') {
            soundConvolver.buffer = buildReverbImpulse(soundAudioContext, mode === 'concert' ? 3.8 : 2.4, mode === 'concert' ? 1.8 : 2.6);
        } else if (mode === 'normal') {
            soundConvolver.buffer = buildReverbImpulse(soundAudioContext, 1.2, 3.2);
        }
        if (mode === '8d' && soundPannerNode && soundAudioContext.createOscillator) {
            soundLfo = soundAudioContext.createOscillator();
            soundLfoGain = soundAudioContext.createGain();
            soundLfo.type = 'sine';
            soundLfo.frequency.value = 0.12;
            soundLfoGain.gain.value = 0.88;
            soundLfo.connect(soundLfoGain);
            soundLfoGain.connect(soundPannerNode.pan);
            soundLfo.start();
        }
    }
    document.querySelectorAll('.sound-mode-option').forEach(button => {
        const active = button.dataset.mode === mode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-checked', active ? 'true' : 'false');
    });
    const label = document.getElementById('currentSoundModeLabel');
    if (label) label.textContent = SOUND_MODE_NAMES[mode];
    const note = document.getElementById('soundModeNote');
    if (note) {
        if (!ready && mode !== 'normal') note.textContent = 'Browser tidak mendukung pemrosesan efek penuh. Kecepatan dasar tetap diterapkan jika didukung.';
        else note.textContent = mode === '8d' ? 'Efek stereo 8D paling terasa menggunakan headset.' : 'Efek diproses langsung di perangkatmu.';
    }
    if (mode !== 'normal' && activeProvider !== 'audius') showToast('Efek akan terdengar saat audio Audius diputar.');
    return ready;
}

function openSoundModeModal() {
    const modal = document.getElementById('soundModeModal');
    if (modal) modal.style.display = 'flex';
    applySoundMode(soundMode);
}
function closeSoundModeModal() {
    const modal = document.getElementById('soundModeModal');
    if (modal) modal.style.display = 'none';
}

async function findAudiusMatch(track) {
    const query = `${track.title || ''} ${track.artist || ''}`.trim();
    const url = `${AUDIUS_API}/tracks/search?${new URLSearchParams({ query, limit: '15', app_name: AUDIUS_APP_NAME })}`;
    const response = await fetch(url, { headers: { 'Accept': 'application/json' } });
    if (!response.ok) throw new Error(`Audius search HTTP ${response.status}`);
    const payload = await response.json();
    const candidates = Array.isArray(payload.data) ? payload.data : [];

    const ranked = candidates
        .filter(item => item && item.id && item.title && item.is_stream_gated !== true && item.is_available !== false && item.is_unlisted !== true)
        .map(item => {
            const artist = item.user?.name || item.artist || '';
            const titleScore = tokenSimilarity(track.title, item.title);
            const artistScore = tokenSimilarity(track.artist, artist);
            return { item, artist, titleScore, artistScore, score: titleScore * 0.72 + artistScore * 0.28 };
        })
        .sort((a, b) => b.score - a.score);

    // Ambang ketat supaya tidak salah memutar lagu yang judulnya mirip.
    return ranked.find(match => match.titleScore >= 0.72 && match.artistScore >= 0.40 && match.score >= 0.64) || null;
}

function setPlayerSourceLink(href, label) {
    const link = document.getElementById('playerSourceLink');
    if (!link) return;
    link.href = href || '#';
    link.textContent = label || '';
    link.style.display = label ? 'inline-block' : 'none';
}

function updateMediaSession() {
    if (!('mediaSession' in navigator) || !currentTrack || typeof MediaMetadata === 'undefined') return;
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: currentTrack.title || 'Unknown title',
            artist: currentTrack.artist || 'Unknown artist',
            album: 'BHINZZ MUSIC',
            artwork: currentTrack.img ? [
                { src: currentTrack.img, sizes: '96x96' },
                { src: currentTrack.img, sizes: '128x128' },
                { src: currentTrack.img, sizes: '256x256' },
                { src: currentTrack.img, sizes: '512x512' }
            ] : []
        });
        const handlers = {
            play: () => {
                if (activeProvider === 'audius') audioPlayer.play().catch(err => console.warn('Media play gagal:', err));
                else if (activeProvider === 'youtube' && youtubePlayer) youtubePlayer.playVideo();
            },
            pause: () => {
                if (activeProvider === 'audius') audioPlayer.pause();
                else if (activeProvider === 'youtube' && youtubePlayer) youtubePlayer.pauseVideo();
            },
            nexttrack: () => playNextSimilarSong(),
            seekto: details => {
                if (activeProvider === 'audius' && Number.isFinite(details.seekTime)) audioPlayer.currentTime = details.seekTime;
                else if (activeProvider === 'youtube' && youtubePlayer && Number.isFinite(details.seekTime)) youtubePlayer.seekTo(details.seekTime, true);
            }
        };
        Object.entries(handlers).forEach(([action, handler]) => {
            try { navigator.mediaSession.setActionHandler(action, handler); } catch (_) {}
        });
    } catch (error) {
        console.warn('Media Session tidak tersedia penuh:', error);
    }
}

function showYouTubePlayerSurface() {
    const artContainer = document.querySelector('.player-art-container');
    const art = document.getElementById('playerArt');
    if (!artContainer) return null;
    if (art) art.style.display = 'none';
    let host = document.getElementById('youtubePlayerHost');
    if (!host) {
        host = document.createElement('div');
        host.id = 'youtubePlayerHost';
        host.className = 'youtube-player-host';
        const mount = document.createElement('div');
        mount.id = 'youtubePlayerMount';
        host.appendChild(mount);
        artContainer.appendChild(host);
    }
    host.style.display = 'block';
    return host;
}

function hideYouTubePlayerSurface() {
    const host = document.getElementById('youtubePlayerHost');
    if (host) host.style.display = 'none';
    const art = document.getElementById('playerArt');
    if (art) art.style.display = '';
}

function startYouTubeEmbed(track) {
    if (!track || !track.videoId) return;
    pendingYouTubeTrack = track;
    activeProvider = 'youtube';
    audioPlayer.pause();
    audioPlayer.removeAttribute('src');
    audioPlayer.load();
    stopProgressBar();
    setPlayButtonState(false);
    setPlayerSourceLink(`https://www.youtube.com/watch?v=${encodeURIComponent(track.videoId)}`, 'Putar melalui YouTube');
    showYouTubePlayerSurface();
    showToast('Memuat pemutar YouTube resmi…');

    if (!youtubePlayerReady || !window.YT || !window.YT.Player) return;

    try {
        if (youtubePlayer && typeof youtubePlayer.destroy === 'function') {
            youtubePlayer.destroy();
            youtubePlayer = null;
        }
        const mount = document.getElementById('youtubePlayerMount');
        if (!mount) return;
        mount.innerHTML = '';
        youtubePlayer = new YT.Player('youtubePlayerMount', {
            width: '100%',
            height: '100%',
            videoId: track.videoId,
            playerVars: {
                autoplay: 1,
                controls: 1,
                playsinline: 1,
                rel: 0,
                modestbranding: 1,
                origin: window.location.origin
            },
            events: {
                onReady: event => {
                    if (pendingYouTubeTrack?.videoId !== track.videoId) return;
                    event.target.playVideo();
                    updateMediaSession();
                },
                onStateChange: event => {
                    if (pendingYouTubeTrack?.videoId !== track.videoId) return;
                    if (event.data === YT.PlayerState.PLAYING) {
                        activeProvider = 'youtube';
                        setPlayButtonState(true);
                        startProgressBar();
                        updateMediaSession();
                        if (!historyPending && currentTrack) savePlayHistoryStart(currentTrack);
                    } else if (event.data === YT.PlayerState.PAUSED) {
                        setPlayButtonState(false);
                        stopProgressBar();
                        flushPlayHistory();
                    } else if (event.data === YT.PlayerState.ENDED) {
                        flushPlayHistory();
                        historyPending = false;
                        historyRecordId = null;
                        setPlayButtonState(false);
                        stopProgressBar();
                        if ('mediaSession' in navigator) {
                            try { navigator.mediaSession.playbackState = 'none'; } catch (_) {}
                        }
                        playNextSimilarSong();
                    }
                },
                onError: event => {
                    console.warn('YouTube embed error:', event.data);
                    setPlayButtonState(false);
                    stopProgressBar();
                    showToast('Video ini tidak dapat diputar di pemutar tertanam. Coba buka YouTube.');
                }
            }
        });
    } catch (error) {
        console.error('Gagal membuat YouTube Player:', error);
        showToast('Pemutar YouTube gagal dimuat. Coba buka sumber YouTube.');
    }
}

async function startAudiusPlayback(track) {
    const requestId = ++playbackRequestId;
    activeProvider = 'loading';
    setPlayButtonState(false);
    stopProgressBar();
    setPlayerSourceLink(`https://www.youtube.com/watch?v=${encodeURIComponent(track.videoId || '')}`, 'Mencari versi audio berizin…');

    try {
        const match = await findAudiusMatch(track);
        if (requestId !== playbackRequestId) return;
        if (!match) {
            startYouTubeEmbed(track);
            return;
        }

        if (youtubePlayer && typeof youtubePlayer.destroy === 'function') {
            youtubePlayer.destroy();
            youtubePlayer = null;
        }
        hideYouTubePlayerSurface();

        const item = match.item;
        const streamUrl = `${AUDIUS_API}/tracks/${encodeURIComponent(item.id)}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
        const artwork = item.artwork?.['480x480'] || item.artwork?.['150x150'] || item.cover_art || track.img;
        currentTrack.audiusTrackId = item.id;
        currentTrack.audiusUrl = item.permalink ? (item.permalink.startsWith('http') ? item.permalink : `https://audius.co${item.permalink}`) : 'https://audius.co';
        currentTrack.audiusArtist = match.artist;
        activeProvider = 'audius';
        if (artwork) {
            document.getElementById('playerArt').src = artwork;
            document.getElementById('miniPlayerImg').src = artwork;
            document.getElementById('playerBg').style.backgroundImage = `url('${artwork}')`;
        }
        setPlayerSourceLink(currentTrack.audiusUrl, `Audio via Audius · ${match.artist || track.artist}`);
        updateMediaSession();
        audioPlayer.pause();
        setupSoundEffects();
        audioPlayer.src = streamUrl;
        audioPlayer.load();
        try {
            await audioPlayer.play();
        } catch (playError) {
            if (playError && playError.name === 'NotAllowedError') {
                showToast('Sumber siap. Tekan tombol Play sekali lagi untuk mulai.');
                return;
            }
            throw playError;
        }
    } catch (error) {
        if (requestId !== playbackRequestId) return;
        console.warn('Audius tidak tersedia, beralih ke YouTube:', error);
        startYouTubeEmbed(track);
    }
}

function playNextSimilarSong() {
    if (!currentTrack) return;
    if (currentQueue.length && queueIndex >= 0 && queueIndex + 1 < currentQueue.length) {
        queueIndex = shuffleEnabled ? Math.floor(Math.random() * currentQueue.length) : queueIndex + 1;
        const queued = currentQueue[queueIndex];
        const img = getHighResImage(queued.thumbnail || queued.img || '');
        const data = encodeURIComponent(JSON.stringify({videoId:queued.videoId,title:queued.title,artist:queued.artist||'Artis',img}));
        playMusic(queued.videoId,data);
        return;
    }
    fetch(`/api/search?query=${encodeURIComponent(currentTrack.artist + ' official audio')}`)
        .then(response => response.json())
        .then(result => {
            if (result.status === 'success' && result.data.length > 0) {
                const relatedSongs = result.data.filter(t => t.videoId !== currentTrack.videoId);
                if (relatedSongs.length) {
                    const nextTrack = shuffleEnabled ? relatedSongs[Math.floor(Math.random() * relatedSongs.length)] : relatedSongs[0];
                    const img = getHighResImage(nextTrack.thumbnail || 'https://placehold.co/140x140/282828/FFFFFF?text=Music');
                    const trackData = encodeURIComponent(JSON.stringify({ videoId: nextTrack.videoId, title: nextTrack.title, artist: nextTrack.artist || 'Unknown', img }));
                    playMusic(nextTrack.videoId, trackData);
                }
            }
        })
        .catch(error => console.error('Gagal mencari lagu berikutnya:', error));
}

function playMusic(videoId, encodedTrackData) {
    try {
        if (queueIndex >= 0 && currentQueue[queueIndex]?.videoId !== videoId) { currentQueue = []; queueIndex = -1; }
        flushPlayHistory();
        previousTrackSnapshot = currentTrack ? { ...currentTrack } : previousTrackSnapshot;
        currentTrack = JSON.parse(decodeURIComponent(encodedTrackData));
        historyPending = false;
        historyRecordId = null;
        historyLastSavedTime = 0;
    } catch (error) {
        console.error('Data lagu tidak valid:', error);
        showToast('Data lagu tidak valid. Coba pilih lagu lain.');
        return;
    }

    checkIfLiked(currentTrack.videoId);
    document.getElementById('miniPlayer').style.display = 'flex';
    document.getElementById('miniPlayerImg').src = currentTrack.img;
    document.getElementById('miniPlayerTitle').innerText = currentTrack.title;
    document.getElementById('miniPlayerArtist').innerText = currentTrack.artist;
    document.getElementById('playerArt').src = currentTrack.img;
    document.getElementById('playerTitle').innerText = currentTrack.title;
    document.getElementById('playerArtist').innerText = currentTrack.artist;
    document.getElementById('playerHeaderTitle').innerText = 'BHINZZ MUSIC';
    document.getElementById('playerBg').style.backgroundImage = `url('${currentTrack.img}')`;
    updateDynamicIslandTrack();
    document.getElementById('progressBar').value = 0;
    document.getElementById('currentTime').innerText = '0:00';
    document.getElementById('totalTime').innerText = '0:00';
    updateMediaSession();
    startAudiusPlayback(currentTrack);
}

function togglePlay() {
    if (activeProvider === 'audius') {
        if (audioPlayer.paused) audioPlayer.play().catch(error => { console.error(error); showToast('Tidak bisa melanjutkan audio.'); });
        else audioPlayer.pause();
        return;
    }
    if (activeProvider === 'youtube' && youtubePlayer) {
        const state = youtubePlayer.getPlayerState();
        if (state === YT.PlayerState.PLAYING) youtubePlayer.pauseVideo();
        else youtubePlayer.playVideo();
        return;
    }
    showToast('Pemutar sedang disiapkan. Coba lagi sebentar.');
}

function handleAudioPlay() {
    setPlayButtonState(true);
    startProgressBar();
    updateMediaSession();
    if (historyPending === false && currentTrack) savePlayHistoryStart(currentTrack);
    if (historyFlushTimer) clearInterval(historyFlushTimer);
    historyFlushTimer = setInterval(flushPlayHistory, 12000);
}
function handleAudioPause() {
    flushPlayHistory();
    setPlayButtonState(false);
    stopProgressBar();
    if (historyFlushTimer) { clearInterval(historyFlushTimer); historyFlushTimer = null; }
}
function handleAudioEnded() {
    flushPlayHistory();
    historyPending = false;
    historyRecordId = null;
    setPlayButtonState(false);
    stopProgressBar();
    if ('mediaSession' in navigator) { try { navigator.mediaSession.playbackState = 'none'; } catch (_) {} }
    playNextSimilarSong();
}
function handleAudioError() {
    if (activeProvider === 'audius') {
        activeProvider = 'none';
        setPlayButtonState(false);
        showToast('Sumber audio tidak bisa diputar. Coba lagu lain.');
    }
}
audioPlayer.addEventListener('play', handleAudioPlay);
audioPlayer.addEventListener('pause', handleAudioPause);
audioPlayer.addEventListener('ended', handleAudioEnded);
audioPlayer.addEventListener('error', handleAudioError);
audioPlayer.addEventListener('loadedmetadata', () => {
    if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && Number.isFinite(audioPlayer.duration)) {
        try { navigator.mediaSession.setPositionState({ duration: audioPlayer.duration, playbackRate: audioPlayer.playbackRate, position: audioPlayer.currentTime }); } catch (_) {}
    }
});

function expandPlayer() {
    document.getElementById('playerModal').style.display = 'flex';
}

function minimizePlayer() {
    document.getElementById('playerModal').style.display = 'none';
}

function formatTime(seconds) {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function startProgressBar() {
    stopProgressBar();
    progressInterval = setInterval(() => {
        let current = 0;
        let duration = 0;
        if (activeProvider === 'audius') {
            current = audioPlayer.currentTime;
            duration = audioPlayer.duration;
        } else if (activeProvider === 'youtube' && youtubePlayer && typeof youtubePlayer.getDuration === 'function') {
            current = youtubePlayer.getCurrentTime() || 0;
            duration = youtubePlayer.getDuration() || 0;
        } else {
            return;
        }
        if (!Number.isFinite(duration) || duration <= 0) return;
        const percent = (current / duration) * 100;
        const progressBar = document.getElementById('progressBar');
        progressBar.value = percent;
        progressBar.style.background = `linear-gradient(to right, white ${percent}%, rgba(255,255,255,0.2) ${percent}%)`;
        document.getElementById('currentTime').innerText = formatTime(current);
        document.getElementById('totalTime').innerText = '-' + formatTime(Math.max(0, duration-current));
        const miniProgress = document.getElementById('miniProgress');
        if (miniProgress) miniProgress.style.width = `${percent}%`;
        const islandProgress = document.getElementById('islandProgress');
        if (islandProgress) islandProgress.style.width = `${percent}%`;
        const islandCurrent = document.getElementById('islandCurrentTime');
        const islandRemaining = document.getElementById('islandRemainingTime');
        if (islandCurrent) islandCurrent.textContent = formatTime(current);
        if (islandRemaining) islandRemaining.textContent = '-' + formatTime(Math.max(0,duration-current));
        if ('mediaSession' in navigator && navigator.mediaSession.setPositionState) {
            try { navigator.mediaSession.setPositionState({ duration, playbackRate: activeProvider === 'audius' ? audioPlayer.playbackRate : 1, position: current }); } catch (_) {}
        }
    }, 1000);
}

function stopProgressBar() {
    if (progressInterval) clearInterval(progressInterval);
    progressInterval = null;
}

function seekTo(value) {
    let duration = 0;
    if (activeProvider === 'audius') duration = audioPlayer.duration;
    else if (activeProvider === 'youtube' && youtubePlayer && typeof youtubePlayer.getDuration === 'function') duration = youtubePlayer.getDuration();
    if (Number.isFinite(duration) && duration > 0) {
        const seekTime = (Number(value) / 100) * duration;
        if (activeProvider === 'audius') audioPlayer.currentTime = seekTime;
        else if (activeProvider === 'youtube') youtubePlayer.seekTo(seekTime, true);
        const percent = Number(value);
        document.getElementById('progressBar').style.background = `linear-gradient(to right, white ${percent}%, rgba(255,255,255,0.2) ${percent}%)`;
    }
}

// --- CUSTOM TOAST NOTIFICATION ---
let toastTimeout;
function showToast(message) {
    const toast = document.getElementById('customToast');
    toast.innerText = message;
    toast.classList.add('show');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
        toast.classList.remove('show');
    }, 3000);
}

// --- 3. SISTEM NAVIGASI ---
function switchView(viewName) {
    const target = document.getElementById('view-' + viewName);
    if (!target) return;
    const current = document.querySelector('.view-section.active');
    document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active'));
    // Restart the entrance animation on each actual navigation without rebuilding page content.
    void target.offsetWidth;
    target.classList.add('active');
    const navItems = document.querySelectorAll('.bottom-nav .nav-item');
    navItems.forEach(nav => nav.classList.remove('active'));
    if (viewName === 'home') navItems[0]?.classList.add('active');
    else if (viewName === 'search') navItems[1]?.classList.add('active');
    else if (viewName === 'library' || viewName === 'recap' || viewName === 'island-settings') {
        navItems[2]?.classList.add('active');
        if (viewName === 'library') renderLibraryUI();
        if (viewName === 'recap') renderRecap();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

// --- 4. RENDER KOMPONEN UI ---
const dotsSvg = '<svg class="dots-icon" viewBox="0 0 24 24"><path d="M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"></path></svg>';

function getHighResImage(url) {
    if (!url) return url;
    if (url.match(/=w\d+-h\d+/)) {
        return url.replace(/=w\d+-h\d+[^&]*/g, '=w512-h512-l90-rj');
    }
    return url;
}

function createListHTML(track) {
    let img = track.thumbnail ? track.thumbnail : (track.img ? track.img : 'https://placehold.co/48x48/282828/FFFFFF?text=Music');
    img = getHighResImage(img); 
    const artist = track.artist ? track.artist : 'Unknown';
    const trackData = encodeURIComponent(JSON.stringify({videoId: track.videoId, title: track.title, artist: artist, img: img}));
    
    return `
        <div class="v-item" onclick="playMusic('${track.videoId}', '${trackData}')">
            <img src="${img}" class="v-img" onerror="this.src='https://placehold.co/48x48/282828/FFFFFF?text=Music'">
            <div class="v-info">
                <div class="v-title">${track.title}</div>
                <div class="v-sub">${artist}</div>
            </div>
            <button class="track-more" aria-label="Aksi lagu" onclick="event.stopPropagation();openTrackActions('${trackData}')">•••</button>
        </div>
    `;
}

function createCardHTML(track, isArtist = false) {
    let img = track.thumbnail ? track.thumbnail : (track.img ? track.img : 'https://placehold.co/140x140/282828/FFFFFF?text=Music');
    img = getHighResImage(img); 
    const artist = track.artist ? track.artist : 'Unknown';
    const trackData = encodeURIComponent(JSON.stringify({videoId: track.videoId, title: track.title, artist: artist, img: img}));
    
    const clickAction = isArtist ? `openArtistView('${track.title}')` : `playMusic('${track.videoId}', '${trackData}')`;
    const imgClass = isArtist ? 'h-img artist-img' : 'h-img';

    return `
        <div class="h-card" onclick="${clickAction}">
            <img src="${img}" class="${imgClass}" onerror="this.src='https://placehold.co/140x140/282828/FFFFFF?text=Music'">
            <div class="h-title">${track.title}</div>
            <div class="h-sub">${isArtist ? 'Artis' : artist}</div>
        </div>
    `;
}

let homeDisplayedVideoIds = new Set();

async function fetchAndRender(query, containerId, formatType, isArtist = false, isHome = false) {
    try {
        const response = await fetch(`/api/search?query=${encodeURIComponent(query)}`);
        const result = await response.json();
        
        if (result.status === 'success') {
            let limit = containerId === 'recentList' ? 4 : (formatType === 'list' ? 4 : 8);
            let tracks = [];
            
            for (let t of result.data) {
                if (isHome) {
                    if (!homeDisplayedVideoIds.has(t.videoId)) {
                        tracks.push(t);
                        homeDisplayedVideoIds.add(t.videoId);
                    }
                } else {
                    tracks.push(t);
                }
                if (tracks.length >= limit) break;
            }

            let html = '';
            tracks.forEach(t => html += formatType === 'list' ? createListHTML(t) : createCardHTML(t, isArtist));
            document.getElementById(containerId).innerHTML = html;
        }
    } catch (error) {
        console.error(`Gagal memuat ${containerId}:`, error);
        const container = document.getElementById(containerId);
        if (container) container.innerHTML = '<div style="color:var(--text-sub);padding:12px;">Gagal memuat data. Coba muat ulang.</div>';
    }
}

function renderTrackArray(tracks, containerId, formatType='card') {
    const container=document.getElementById(containerId);
    if(!container)return;
    const safeTracks=Array.isArray(tracks)?tracks:[];
    container.innerHTML=safeTracks.length?safeTracks.slice(0,formatType==='list'?8:10).map(t=>formatType==='list'?createListHTML(t):createCardHTML(t)).join(''):'<div class="soft-loading">Belum ada data dari katalog.</div>';
}

function loadHomeData() {
    homeDisplayedVideoIds.clear();
    // Satu endpoint ber-cache untuk mengurangi jumlah pencarian dan pemakaian kuota API.
    fetch('/api/home').then(response=>response.json()).then(result=>{
        if(result.status!=='success'||!result.data)throw new Error(result.message||'Data beranda tidak tersedia');
        const data=result.data;
        renderTrackArray(data.recent,'recentList','list');
        renderTrackArray(data.anyar,'rowAnyar');
        renderTrackArray(data.gembira,'rowGembira');
        renderTrackArray(data.charts,'rowCharts');
        renderTrackArray(data.galau,'rowGalau');
        renderTrackArray(data.baru,'rowBaru');
        renderTrackArray(data.tiktok,'rowTiktok');
        renderTrackArray(data.artists,'rowArtists');
        renderTrackArray(data.charts,'rowHitsHariIni');
        renderTrackArray(data.tiktok,'rowUntukTiktok');
        renderTrackArray(data.anyar,'rowAlbumSingle');
        loadSpeedDial([...(data.recent||[]),...(data.charts||[]),...(data.baru||[])]);
        renderRecommendation(data.artists||[]);
        loadTrendingList();
    }).catch(error=>{
        console.error('Gagal memuat beranda:',error);
        document.querySelectorAll('#recentList,#rowAnyar,#rowGembira,#rowCharts,#rowGalau,#rowBaru,#rowTiktok,#rowArtists,#rowHitsHariIni,#rowUntukTiktok,#rowAlbumSingle').forEach(el=>{el.innerHTML='<div class="soft-loading">Gagal memuat katalog. Periksa API Key dan kuota YouTube Data API.</div>';});
    });
}

function selectSearchCategory(category){const input=document.getElementById('searchInput');const query=category==='Tangga Lagu'?'lagu trending Indonesia':category==='Musik Indonesia'?'lagu Indonesia populer':category;input.value=query;input.dispatchEvent(new Event('input'));}

function renderSearchCategories() {
    const categories = [
        { title: 'Dibuat Untuk Kamu', color: '#8d67ab', img: 'https://images.unsplash.com/photo-1614613535308-eb5fbd3d2c17?w=100&q=80' },
        { title: 'Rilis Mendatang', color: '#188653', img: 'https://images.unsplash.com/photo-1507838153414-b4b713384a76?w=100&q=80' },
        { title: 'Rilis Baru', color: '#739c18', img: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=100&q=80' },
        { title: 'Ramadan', color: '#188653', img: 'https://images.unsplash.com/photo-1584551246679-0daf3d275d0f?w=100&q=80' },
        { title: 'Pop', color: '#477d95', img: 'https://images.unsplash.com/photo-1459749411175-04bf5292ceea?w=100&q=80' },
        { title: 'Indie', color: '#e1118c', img: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=100&q=80' },
        { title: 'Musik Indonesia', color: '#e8115b', img: 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=100&q=80' },
        { title: 'Tangga Lagu', color: '#8d67ab', img: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=100&q=80' },
        { title: 'Peringkat Podcast', color: '#1e3264', img: 'https://images.unsplash.com/photo-1593697821252-0c9137d9fc45?w=100&q=80' },
        { title: 'K-pop', color: '#e8115b', img: 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?w=100&q=80' }
    ];
    let html = '';
    categories.forEach(cat => { html += `<button class="category-card" onclick="selectSearchCategory('${cat.title}')" style="background-color: ${cat.color};"><div class="category-title">${cat.title}</div><img src="${cat.img}" class="category-img" alt=""></button>`; });
    document.getElementById('categoryGrid').innerHTML = html;
}

let searchTimeout;
document.getElementById('searchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimeout);
    const query = e.target.value.trim();
    if (query.length === 0) {
        document.getElementById('searchCategoriesUI').style.display = 'block';
        document.getElementById('searchResultsUI').style.display = 'none';
        document.getElementById('searchHistorySection').style.display = 'block';
        return;
    }
    document.getElementById('searchCategoriesUI').style.display = 'none';
    document.getElementById('searchHistorySection').style.display = 'none';
    document.getElementById('searchResultsUI').style.display = 'block';

    searchTimeout = setTimeout(async () => {
        document.getElementById('searchResults').innerHTML = '<div style="color:var(--text-sub); text-align:center;">Mencari musik...</div>';
        try {
            const response = await fetch(`/api/search?query=${encodeURIComponent(query)}`);
            const result = await response.json();
            if (result.status === 'success') {
                let html = '';
                result.data.forEach(t => html += createListHTML(t));
                document.getElementById('searchResults').innerHTML = html || '<div class="soft-loading">Tidak ada hasil.</div>';
            }
        } catch (error) {
            console.error('Pencarian gagal:', error);
            document.getElementById('searchResults').innerHTML =
                '<div style="color:var(--text-sub);text-align:center;padding:16px;">Pencarian gagal. Coba lagi.</div>';
        }
    }, 800);
});

let currentArtistTracks = [];

function playFirstArtistTrack() {
    if (!currentArtistTracks.length) {
        showToast('Lagu artis belum tersedia.');
        return;
    }
    const firstTrack = currentArtistTracks[0];
    const img = getHighResImage(firstTrack.thumbnail || firstTrack.img || 'https://placehold.co/48x48/282828/FFFFFF?text=Music');
    const artist = firstTrack.artist || 'Unknown';
    const trackData = encodeURIComponent(JSON.stringify({
        videoId: firstTrack.videoId, title: firstTrack.title, artist, img
    }));
    playMusic(firstTrack.videoId, trackData);
}

async function openArtistView(artistName) {
    currentArtistTracks = [];
    document.getElementById('artistNameDisplay').innerText = artistName;
    document.getElementById('artistTracksContainer').innerHTML = '<div style="color:var(--text-sub); text-align:center;">Memuat lagu artis...</div>';
    switchView('artist');

    try {
        const response = await fetch(`/api/search?query=${encodeURIComponent(artistName + " official audio")}`);
        const result = await response.json();
        if (result.status === 'success') {
            currentArtistTracks = Array.isArray(result.data) ? result.data : [];
            let html = '';
            result.data.forEach(track => { html += createListHTML(track); });
            document.getElementById('artistTracksContainer').innerHTML = html;
            
            if(result.data.length > 0) {
                const firstTrack = result.data[0];
                let img = firstTrack.thumbnail ? firstTrack.thumbnail : (firstTrack.img ? firstTrack.img : 'https://placehold.co/48x48/282828/FFFFFF?text=Music');
                img = getHighResImage(img);
                const artist = firstTrack.artist ? firstTrack.artist : 'Unknown';
                const trackData = encodeURIComponent(JSON.stringify({videoId: firstTrack.videoId, title: firstTrack.title, artist: artist, img: img}));
                document.querySelector('.artist-play-btn').setAttribute('onclick', `playMusic('${firstTrack.videoId}', '${trackData}')`);
            }
        }
    } catch(e) {
        console.error('Gagal memuat halaman artis:', e);
        document.getElementById('artistTracksContainer').innerHTML =
            '<div style="color:var(--text-sub);text-align:center;padding:16px;">Gagal memuat lagu artis.</div>';
    }
}

function checkIfLiked(videoId) {
    const btnLikeSong = document.getElementById('btnLikeSong');
    const miniLikeBtn = document.getElementById('miniLikeBtn');
    if (!btnLikeSong || !db || !dbReady) {
        if (btnLikeSong) {
            btnLikeSong.classList.remove('liked');
            btnLikeSong.style.fill = 'white';
        }
        if (miniLikeBtn) miniLikeBtn.classList.remove('liked');
        return;
    }
    try {
        const tx = db.transaction("liked_songs", "readonly");
        const request = tx.objectStore("liked_songs").get(videoId);
        request.onsuccess = function() {
            if (request.result) {
                btnLikeSong.classList.add('liked');
                btnLikeSong.style.fill = '#8b5347';
                if (miniLikeBtn) miniLikeBtn.classList.add('liked');
            } else {
                btnLikeSong.classList.remove('liked');
                btnLikeSong.style.fill = '#8b5347';
                if (miniLikeBtn) miniLikeBtn.classList.remove('liked');
            }
        };
        request.onerror = () => console.error('Gagal memeriksa lagu favorit:', request.error);
    } catch (error) {
        console.error('Gagal mengakses lagu favorit:', error);
    }
}

function toggleLike() {
    if (!currentTrack) return;
    if (!db || !dbReady) { showToast('Penyimpanan belum siap. Coba lagi sebentar.'); return; }
    const tx = db.transaction("liked_songs", "readwrite");
    const store = tx.objectStore("liked_songs");
    const getReq = store.get(currentTrack.videoId);

    getReq.onsuccess = function() {
        const btnLikeSong = document.getElementById('btnLikeSong');
        if(getReq.result) {
            store.delete(currentTrack.videoId);
            btnLikeSong.classList.remove('liked');
            btnLikeSong.style.fill = '#8b5347';
            document.getElementById('miniLikeBtn')?.classList.remove('liked');
        } else {
            store.put(currentTrack);
            btnLikeSong.classList.add('liked');
            btnLikeSong.style.fill = '#8b5347';
            document.getElementById('miniLikeBtn')?.classList.add('liked');
        }
        renderLibraryUI();
    };
}

function renderLibraryUI() {
    if (!db || !dbReady) return;
    const container = document.getElementById('libraryContainer');
    let html = '';

    const tx = db.transaction("liked_songs", "readonly");
    const req = tx.objectStore("liked_songs").getAll();
    
    req.onsuccess = function() {
        const likedCount = req.result.length;
        html += `
            <div class="lib-item" onclick="openPlaylistView('liked')">
                <div class="lib-item-img liked">
                    <svg viewBox="0 0 24 24" style="fill:white; width:28px; height:28px;"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"></path></svg>
                </div>
                <div class="lib-item-info">
                    <div class="lib-item-title">Lagu yang Disukai</div>
                    <div class="lib-item-sub"><svg class="pin-icon" viewBox="0 0 24 24"><path d="M12 2L15 8l6 1-4.5 4.5L18 20l-6-3-6 3 1.5-6.5L3 9l6-1z"></path></svg> Playlist • ${likedCount} lagu</div>
                </div>
            </div>
        `;

        const txP = db.transaction("playlists", "readonly");
        const reqP = txP.objectStore("playlists").getAll();
        reqP.onsuccess = function() {
            const playlists = reqP.result;
            playlists.forEach(p => {
                html += `
                    <div class="lib-item" onclick="openPlaylistView('${p.id}')">
                        <img src="${p.img || 'https://via.placeholder.com/120?text=+'}" class="lib-item-img" onerror="this.src='https://via.placeholder.com/120?text=+'">
                        <div class="lib-item-info">
                            <div class="lib-item-title">${p.name}</div>
                            <div class="lib-item-sub">Playlist • BHINZZ</div>
                        </div>
                    </div>
                `;
            });

            container.innerHTML = html;
        };
    };
}

let currentPlaylistTracks = [];

function openPlaylistView(id) {
    if (!db || !dbReady) { showToast('Penyimpanan belum siap. Coba lagi sebentar.'); return; }
    switchView('playlist');
    const container = document.getElementById('playlistTracksContainer');
    container.innerHTML = '<div style="color:var(--text-sub); text-align:center;">Memuat daftar lagu...</div>';

    if (id === 'liked') {
        document.getElementById('playlistNameDisplay').innerText = "Lagu yang Disukai";
        document.getElementById('playlistImageDisplay').src = "1ced33a183cb33692d94252ad74fa4d9 (1).jpg";
        
        const tx = db.transaction("liked_songs", "readonly");
        const req = tx.objectStore("liked_songs").getAll();
        req.onsuccess = () => {
            currentPlaylistTracks = req.result;
            document.getElementById('playlistStatsDisplay').innerText = `${req.result.length} lagu disimpan`;
            renderTracksInPlaylist(req.result);
        };
    } else {
        const tx = db.transaction("playlists", "readonly");
        const req = tx.objectStore("playlists").get(id);
        req.onsuccess = () => {
            const p = req.result;
            currentPlaylistTracks = p.tracks || [];
            document.getElementById('playlistNameDisplay').innerText = p.name;
            document.getElementById('playlistImageDisplay').src = p.img || 'https://via.placeholder.com/240/282828/ffffff?text=+';
            const trackCount = p.tracks ? p.tracks.length : 0;
            document.getElementById('playlistStatsDisplay').innerText = `${trackCount} lagu disimpan`;
            renderTracksInPlaylist(p.tracks || []);
        };
    }
}

function playFirstPlaylistTrack() {
    if(currentPlaylistTracks && currentPlaylistTracks.length > 0) {
        const firstTrack = currentPlaylistTracks[0];
        const trackData = encodeURIComponent(JSON.stringify(firstTrack));
        playMusic(firstTrack.videoId, trackData);
    }
}

function renderTracksInPlaylist(tracks) {
    const container = document.getElementById('playlistTracksContainer');
    if (!tracks || tracks.length === 0) {
        container.innerHTML = '<div style="color:var(--text-sub); text-align:center;">Playlist ini masih kosong.</div>';
        return;
    }
    let html = '';
    tracks.forEach(t => html += createListHTML(t));
    container.innerHTML = html;
}

let base64PlaylistImage = '';

function openCreatePlaylist() { document.getElementById('createPlaylistModal').style.display = 'block'; }
function closeCreatePlaylist() {
    document.getElementById('createPlaylistModal').style.display = 'none';
    document.getElementById('cpName').value = '';
    document.getElementById('cpPreview').src = 'https://via.placeholder.com/120x120?text=+';
    base64PlaylistImage = '';
}

function previewImage(event) {
    const file = event.target.files[0];
    const reader = new FileReader();
    reader.onloadend = () => {
        document.getElementById('cpPreview').src = reader.result;
        base64PlaylistImage = reader.result;
    };
    if(file) reader.readAsDataURL(file);
}

function saveNewPlaylist() {
    if (!db || !dbReady) { showToast('Penyimpanan belum siap. Coba lagi sebentar.'); return; }
    const name = document.getElementById('cpName').value || "Playlist baruku";
    const newPlaylist = { id: Date.now().toString(), name: name, img: base64PlaylistImage, tracks: [] };
    
    const tx = db.transaction("playlists", "readwrite");
    tx.objectStore("playlists").put(newPlaylist);
    tx.oncomplete = function() {
        closeCreatePlaylist();
        renderLibraryUI();
    };
}

function openAddToPlaylistModal() {
    if (!currentTrack) { showToast('Pilih lagu terlebih dahulu.'); return; }
    if (!db || !dbReady) { showToast('Penyimpanan belum siap. Coba lagi sebentar.'); return; }
    const tx = db.transaction("playlists", "readonly");
    const req = tx.objectStore("playlists").getAll();
    req.onsuccess = () => {
        let html = '';
        req.result.forEach(p => {
            html += `
                <div class="lib-item" onclick="addTrackToPlaylist('${p.id}')" style="margin-bottom: 12px; cursor: pointer;">
                    <img src="${p.img || 'https://via.placeholder.com/50'}" style="width:50px; height:50px; object-fit:cover; border-radius:4px;" onerror="this.src='https://via.placeholder.com/50'">
                    <div style="color:white; font-size:16px;">${p.name}</div>
                </div>`;
        });
        if(req.result.length === 0) html = '<div style="color:#a7a7a7; text-align:center;">Belum ada playlist. Buat dulu di Koleksi Kamu.</div>';
        document.getElementById('addToPlaylistList').innerHTML = html;
        document.getElementById('addToPlaylistModal').style.display = 'flex';
    };
}

function closeAddToPlaylistModal() { document.getElementById('addToPlaylistModal').style.display = 'none'; }

function addTrackToPlaylist(playlistId) {
    if (!db || !dbReady) { showToast('Penyimpanan belum siap. Coba lagi sebentar.'); return; }
    const tx = db.transaction("playlists", "readwrite");
    const store = tx.objectStore("playlists");
    const req = store.get(playlistId);
    req.onsuccess = () => {
        const p = req.result;
        if(!p.tracks) p.tracks = [];
        if(!p.tracks.find(t => t.videoId === currentTrack.videoId)) {
            p.tracks.push(currentTrack);
            store.put(p);
            showToast('Ditambahkan ke ' + p.name); // Notifikasi Modern
        } else {
            showToast('Sudah ada di ' + p.name); // Notifikasi Modern
        }
        closeAddToPlaylistModal();
    };
}

// --- 5. RIWAYAT, RECAP, HOME FEATURES & INTERAKSI TAMBAHAN ---
function renderSearchHistory() {
    getPlayHistory(rows => {
        const recent = document.getElementById('recentPlayedSearch');
        const most = document.getElementById('mostPlayedSearch');
        if (!recent || !most) return;
        const unique = [];
        const seen = new Set();
        rows.forEach(row => { if (!seen.has(row.videoId)) { seen.add(row.videoId); unique.push(row); } });
        recent.innerHTML = unique.length ? unique.slice(0, 12).map(row => {
            const data = encodeURIComponent(JSON.stringify({videoId:row.videoId,title:row.title,artist:row.artist,img:row.img}));
            return `<div class="h-card history-card" onclick="playMusic('${row.videoId}','${data}')"><img class="h-img" src="${row.img || 'https://placehold.co/160x160?text=Music'}" alt=""><div class="h-title">${escapeHtml(row.title)}</div><div class="h-sub">${escapeHtml(row.artist)}</div></div>`;
        }).join('') : '<div class="soft-loading">Belum ada lagu yang benar-benar diputar.</div>';
        const counts = new Map();
        rows.forEach(row => { const old = counts.get(row.videoId) || {...row, count:0}; old.count++; counts.set(row.videoId, old); });
        const ranked = [...counts.values()].sort((a,b)=>b.count-a.count).slice(0,8);
        most.innerHTML = ranked.length ? ranked.map((row,index) => {
            const data = encodeURIComponent(JSON.stringify({videoId:row.videoId,title:row.title,artist:row.artist,img:row.img}));
            return `<div class="v-item" onclick="playMusic('${row.videoId}','${data}')"><span class="rank-number">${index+1}</span><img class="v-img" src="${row.img || 'https://placehold.co/48x48?text=Music'}" alt=""><div class="v-info"><div class="v-title">${escapeHtml(row.title)}</div><div class="v-sub">${escapeHtml(row.artist)} · ${row.count} kali diputar</div></div></div>`;
        }).join('') : '<div class="soft-loading">Belum ada data pemutaran.</div>';
    });
}

function renderRecap() {
    const yearNode = document.getElementById('recapYear');
    if (!yearNode) return;
    yearNode.textContent = new Date().getFullYear();
    getPlayHistory(rows => {
        const now = Date.now();
        const filtered = rows.filter(row => {
            if (recapPeriod === 'all') return true;
            if (recapPeriod === '30') return now - row.playedAt <= 30*24*60*60*1000;
            return new Date(row.playedAt).getFullYear() === new Date().getFullYear();
        });
        const seconds = filtered.reduce((sum,row)=>sum+(Number(row.secondsPlayed)||0),0);
        const songs = new Set(filtered.map(row=>row.videoId));
        const artists = new Set(filtered.map(row=>row.artist).filter(Boolean));
        document.getElementById('recapMinutes').textContent = Math.floor(seconds/60).toLocaleString('id-ID');
        document.getElementById('recapTrackCount').textContent = `${songs.size} lagu`;
        document.getElementById('recapArtistCount').textContent = `${artists.size} artis`;
        renderRecapTopTracks(filtered);
    });
}

function renderRecapTopTracks(sourceRows) {
    getPlayHistory(rows => {
        const base = sourceRows || rows.filter(row => {
            if (recapPeriod === 'all') return true;
            if (recapPeriod === '30') return Date.now()-row.playedAt <= 30*24*60*60*1000;
            return new Date(row.playedAt).getFullYear() === new Date().getFullYear();
        });
        const totals = new Map();
        base.forEach(row => { const item=totals.get(row.videoId)||{...row,count:0,seconds:0}; item.count++; item.seconds+=(Number(row.secondsPlayed)||0); totals.set(row.videoId,item); });
        const ranked=[...totals.values()].sort((a,b)=>b.seconds-a.seconds || b.count-a.count).slice(0,10);
        const container=document.getElementById('recapTopTracks');
        if(container) container.innerHTML=ranked.length?ranked.map((row,i)=>`<div class="v-item"><span class="rank-number">${i+1}</span><img class="v-img" src="${row.img||''}" alt=""><div class="v-info"><div class="v-title">${escapeHtml(row.title)}</div><div class="v-sub">${escapeHtml(row.artist)} · ${Math.floor(row.seconds/60)} menit</div></div></div>`).join(''):'<div class="soft-loading">Belum ada riwayat untuk periode ini. Putar lagu terlebih dahulu.</div>';
    });
}

function openRecapView(){switchView('recap');}
function watchRecap(){getPlayHistory(rows=>{const now=Date.now();const filtered=rows.filter(row=>{if(recapPeriod==='all')return true;if(recapPeriod==='30')return now-row.playedAt<=30*86400000;return new Date(row.playedAt).getFullYear()===new Date().getFullYear();});if(!filtered.length){showToast('Belum ada riwayat pemutaran untuk ditonton.');return;}const minutes=Math.floor(filtered.reduce((sum,row)=>sum+(Number(row.secondsPlayed)||0),0)/60);const counts=new Map();filtered.forEach(row=>{const item=counts.get(row.videoId)||{...row,count:0};item.count++;counts.set(row.videoId,item);});const top=[...counts.values()].sort((a,b)=>b.count-a.count)[0];const artistCounts=new Map();filtered.forEach(row=>artistCounts.set(row.artist,(artistCounts.get(row.artist)||0)+1));const topArtist=[...artistCounts.entries()].sort((a,b)=>b[1]-a[1])[0];recapSlides=[{eyebrow:'WAKTU YANG KAMU HABISKAN',title:minutes.toLocaleString('id-ID'),body:'menit mendengarkan musik di BHINZZ MUSIC'},{eyebrow:'LAGU YANG PALING SERING KAMU PUTAR',title:top?.title||'Belum ada',body:top?`${top.artist} · ${top.count} kali diputar`:'Data belum tersedia',image:top?.img},{eyebrow:'ARTIS YANG SERING KAMU DENGARKAN',title:topArtist?.[0]||'Belum ada',body:topArtist?`${topArtist[1]} sesi pemutaran`:'Data belum tersedia'}];recapSlideIndex=0;document.getElementById('recapWatchModal').style.display='flex';renderRecapSlide();if(recapSlideTimer)clearInterval(recapSlideTimer);recapSlideTimer=setInterval(()=>{if(recapSlideIndex<recapSlides.length-1){nextRecapSlide();}else closeRecapWatch();},4200);});}
function renderRecapSlide(){const slide=recapSlides[recapSlideIndex];if(!slide)return;const target=document.getElementById('recapWatchSlide');target.innerHTML=`<small>${escapeHtml(slide.eyebrow)}</small>${slide.image?`<img src="${slide.image}" alt="Cover lagu">`:''}<strong>${escapeHtml(slide.title)}</strong><p>${escapeHtml(slide.body)}</p>`;const progress=document.getElementById('recapWatchProgress');progress.innerHTML=recapSlides.map((_,i)=>`<span class="${i<=recapSlideIndex?'done':''}"></span>`).join('');}
function nextRecapSlide(){if(recapSlideIndex<recapSlides.length-1){recapSlideIndex++;renderRecapSlide();}else closeRecapWatch();}
function closeRecapWatch(){if(recapSlideTimer)clearInterval(recapSlideTimer);recapSlideTimer=null;document.getElementById('recapWatchModal').style.display='none';}
function shareRecap(){const text=`Recap BHINZZ MUSIC ${new Date().getFullYear()} — ${document.getElementById('recapMinutes')?.textContent||0} menit didengarkan.`; if(navigator.share) navigator.share({title:'Recap BHINZZ MUSIC',text}).catch(()=>{}); else if(navigator.clipboard) navigator.clipboard.writeText(text).then(()=>showToast('Ringkasan Recap disalin.')); else showToast('Fitur bagikan tidak didukung browser.');}
function openIslandSettings(){switchView('island-settings');}
function saveIslandSettings(){const style=document.getElementById('islandStyle')?.value||'classic';const radius=document.getElementById('islandRadius')?.value||28;document.documentElement.dataset.islandStyle=style;document.documentElement.style.setProperty('--island-radius',`${radius}px`);try{localStorage.setItem('bhinzzIslandSettings',JSON.stringify({style,radius}));}catch(_){}showToast('Tampilan Dynamic Island disimpan.');}
function updateDynamicIslandTrack(){if(!currentTrack)return;const island=document.getElementById('dynamicIsland');if(island)island.style.display='block';['islandCover','islandExpandedCover'].forEach(id=>{const el=document.getElementById(id);if(el)el.src=currentTrack.img||'';});const title=document.getElementById('islandTitle');const artist=document.getElementById('islandArtist');if(title)title.textContent=currentTrack.title||'BHINZZ MUSIC';if(artist)artist.textContent=currentTrack.artist||'Artis tidak diketahui';}
function toggleDynamicIsland(){document.getElementById('dynamicIsland')?.classList.toggle('expanded');}
function openSleepTimer(){document.getElementById('sleepTimerModal').style.display='flex';}
function closeSleepTimer(){document.getElementById('sleepTimerModal').style.display='none';}
function setSleepTimer(minutes){if(sleepTimerHandle)clearTimeout(sleepTimerHandle);sleepTimerHandle=setTimeout(()=>{audioPlayer.pause();showToast('Timer tidur selesai. Musik dijeda.');sleepTimerHandle=null;},minutes*60*1000);closeSleepTimer();showToast(`Musik akan berhenti dalam ${minutes} menit.`);}
function openTrackActions(encodedTrackData){try{pendingActionTrack=JSON.parse(decodeURIComponent(encodedTrackData));}catch(_){showToast('Data lagu tidak valid.');return;}document.getElementById('trackActionTitle').textContent=pendingActionTrack.title||'Aksi lagu';const target=document.getElementById('trackActionPlaylists');if(!db||!dbReady){target.innerHTML='<small>Penyimpanan playlist belum siap.</small>';}else{const tx=db.transaction('playlists','readonly');const req=tx.objectStore('playlists').getAll();req.onsuccess=()=>{target.innerHTML=req.result.length?req.result.map(pl=>`<button class="track-action-playlist" onclick="addPendingTrackToPlaylist('${pl.id}')">${escapeHtml(pl.name)}</button>`).join(''):'<small>Belum ada playlist. Buat playlist melalui Pustaka.</small>';};}document.getElementById('trackActionModal').style.display='flex';}
function closeTrackActions(){document.getElementById('trackActionModal').style.display='none';}
function playPendingTrack(){if(!pendingActionTrack)return;const data=encodeURIComponent(JSON.stringify(pendingActionTrack));playMusic(pendingActionTrack.videoId,data);closeTrackActions();}
function addPendingTrackToPlaylist(playlistId){if(!pendingActionTrack||!db||!dbReady)return;const tx=db.transaction('playlists','readwrite');const store=tx.objectStore('playlists');const req=store.get(playlistId);req.onsuccess=()=>{const playlist=req.result;if(!playlist)return;playlist.tracks=playlist.tracks||[];if(!playlist.tracks.some(t=>t.videoId===pendingActionTrack.videoId)){playlist.tracks.push(pendingActionTrack);store.put(playlist);showToast('Lagu ditambahkan ke '+playlist.name);}else showToast('Lagu sudah ada di playlist.');closeTrackActions();};}
function showQueue(){document.getElementById('queueModal').style.display='flex';}
function toggleShuffle(){shuffleEnabled=!shuffleEnabled;document.getElementById('shuffleBtn')?.classList.toggle('control-active',shuffleEnabled);showToast(shuffleEnabled?'Mode acak aktif.':'Mode acak nonaktif.');}
function toggleRepeat(){repeatEnabled=!repeatEnabled;if(audioPlayer)audioPlayer.loop=repeatEnabled;document.getElementById('repeatBtn')?.classList.toggle('control-active',repeatEnabled);showToast(repeatEnabled?'Ulangi lagu aktif.':'Ulangi lagu nonaktif.');}
function playPreviousTrack(){if(previousTrackSnapshot){const t=previousTrackSnapshot;const data=encodeURIComponent(JSON.stringify(t));playMusic(t.videoId,data);return;}getPlayHistory(rows=>{const previous=rows.find(row=>row.videoId!==currentTrack?.videoId);if(previous){const data=encodeURIComponent(JSON.stringify({videoId:previous.videoId,title:previous.title,artist:previous.artist,img:previous.img}));playMusic(previous.videoId,data);}else showToast('Belum ada lagu sebelumnya.');});}
function shareCurrentTrack(){if(!currentTrack)return showToast('Belum ada lagu yang diputar.');const url=currentTrack.videoId?`https://www.youtube.com/watch?v=${encodeURIComponent(currentTrack.videoId)}`:location.href; if(navigator.share)navigator.share({title:currentTrack.title,text:`${currentTrack.title} — ${currentTrack.artist}`,url}).catch(()=>{});else if(navigator.clipboard)navigator.clipboard.writeText(url).then(()=>showToast('Tautan lagu disalin.'));else showToast('Fitur bagikan tidak didukung browser.');}
function startVoiceSearch(){const SpeechRecognition=window.SpeechRecognition||window.webkitSpeechRecognition;if(!SpeechRecognition){showToast('Pencarian suara tidak didukung browser ini.');return;}switchView('search');const recognition=new SpeechRecognition();recognition.lang='id-ID';recognition.interimResults=false;recognition.onresult=e=>{const input=document.getElementById('searchInput');input.value=e.results[0][0].transcript;input.dispatchEvent(new Event('input'));};recognition.onerror=()=>showToast('Pencarian suara tidak berhasil.');recognition.start();}
function escapeHtml(value){return String(value||'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}

function loadSpeedDial(sourceTracks=[]){const grid=document.getElementById('speedDialGrid');if(!grid)return;const unique=[];const seen=new Set();(sourceTracks||[]).forEach(t=>{if(t?.videoId&&!seen.has(t.videoId)){seen.add(t.videoId);unique.push(t);}});if(!unique.length){grid.innerHTML='<div class="soft-loading">Pilihan musik belum tersedia.</div>';return;}grid.innerHTML=unique.slice(0,6).map(t=>{const img=getHighResImage(t.thumbnail||'');const data=encodeURIComponent(JSON.stringify({videoId:t.videoId,title:t.title,artist:t.artist||'Artis',img}));return `<button class="speed-dial-item" onclick="playMusic('${t.videoId}','${data}')"><img src="${img}" alt=""><span>${escapeHtml(t.title)}</span><b>›</b></button>`;}).join('');}

function renderRecommendation(artistTracks=[]){const name=document.getElementById('recommendedArtistName');const target=document.getElementById('playlistRecommend');if(!name||!target)return;getPlayHistory(rows=>{const artist=rows[0]?.artist||artistTracks[0]?.artist||'Pilihan untukmu';name.textContent=artist;if(db&&dbReady){const tx=db.transaction('playlists','readonly');const req=tx.objectStore('playlists').getAll();req.onsuccess=()=>{const playlists=req.result||[];if(playlists.length){target.innerHTML=playlists.slice(0,8).map(pl=>`<div class="h-card" onclick="openPlaylistView('${pl.id}')"><img class="h-img" src="${pl.img||'https://placehold.co/160x160?text=Playlist'}" alt=""><div class="h-title">${escapeHtml(pl.name)}</div><div class="h-sub">Playlist kamu</div></div>`).join('');return;}renderArtistTrackCards(artistTracks,artist,target);};}else renderArtistTrackCards(artistTracks,artist,target);});}
function renderArtistTrackCards(tracks,artist,target){target.innerHTML=tracks.length?tracks.slice(0,6).map(t=>{const img=getHighResImage(t.thumbnail||'');const data=encodeURIComponent(JSON.stringify({videoId:t.videoId,title:t.title,artist:t.artist||artist,img}));return `<div class="h-card" onclick="playMusic('${t.videoId}','${data}')"><img class="h-img" src="${img}" alt=""><div class="h-title">${escapeHtml(t.title)}</div><div class="h-sub">Pilihan lagu · ${escapeHtml(t.artist||artist)}</div></div>`;}).join(''):'<div class="soft-loading">Rekomendasi belum tersedia.</div>';}

function loadTrendingList(){const target=document.getElementById('trendingList');if(!target)return;fetch('/api/trending').then(r=>r.json()).then(result=>{if(result.status!=='success'||!result.data?.length){target.innerHTML='<div class="soft-loading">Data trending YouTube belum tersedia.</div>';return;}currentQueue=result.data.slice(0,12);queueIndex=-1;target.innerHTML=currentQueue.slice(0,8).map(t=>{const img=getHighResImage(t.thumbnail||'');const data=encodeURIComponent(JSON.stringify({videoId:t.videoId,title:t.title,artist:t.artist||'Artis',img}));return `<div class="v-item" onclick="setQueueIndex('${t.videoId}');playMusic('${t.videoId}','${data}')"><img class="v-img" src="${img}" alt=""><div class="v-info"><div class="v-title">${escapeHtml(t.title)}</div><div class="v-sub">${escapeHtml(t.artist||'Artis')}</div></div><button class="track-more" aria-label="Aksi lagu" onclick="event.stopPropagation();openTrackActions('${data}')">•••</button></div>`;}).join('');}).catch(()=>{target.innerHTML='<div class="soft-loading">Gagal memuat trending YouTube.</div>';});}
function setQueueIndex(videoId){queueIndex=currentQueue.findIndex(t=>t.videoId===videoId);}
function playAllTrending(){if(!currentQueue.length){showToast('Daftar trending belum tersedia.');return;}queueIndex=0;const t=currentQueue[0];const img=getHighResImage(t.thumbnail||'');const data=encodeURIComponent(JSON.stringify({videoId:t.videoId,title:t.title,artist:t.artist||'Artis',img}));playMusic(t.videoId,data);showToast('Memutar daftar trending.');}

// Controls and progressive layout behaviour
let lastScrollY=0;
window.addEventListener('scroll',()=>{const y=window.scrollY;document.body.classList.toggle('is-scrolled',y>90&&y>=lastScrollY);if(y<30)document.body.classList.remove('is-scrolled');lastScrollY=y;},{passive:true});
document.addEventListener('click',e=>{const chip=e.target.closest('.mood-chip');if(chip){document.querySelectorAll('.mood-chip').forEach(x=>x.classList.remove('active'));chip.classList.add('active');switchView('search');const input=document.getElementById('searchInput');input.value=chip.dataset.query||chip.textContent;input.dispatchEvent(new Event('input'));}const filter=e.target.closest('.recap-filter');if(filter){document.querySelectorAll('.recap-filter').forEach(x=>x.classList.remove('active'));filter.classList.add('active');recapPeriod=filter.dataset.period||'year';renderRecap();}});
const volumeSlider=document.getElementById('volumeSlider');
if(volumeSlider){const isIOS=/iPad|iPhone|iPod/.test(navigator.userAgent)||(/Macintosh/.test(navigator.userAgent)&&navigator.maxTouchPoints>1);if(isIOS||!('volume' in audioPlayer)||typeof audioPlayer.volume!=='number'){document.getElementById('volumeRow').style.display='none';}else{volumeSlider.addEventListener('input',()=>{audioPlayer.volume=Number(volumeSlider.value);});}}
const radiusSlider=document.getElementById('islandRadius');if(radiusSlider)radiusSlider.addEventListener('input',()=>document.documentElement.style.setProperty('--island-radius',`${radiusSlider.value}px`));
window.addEventListener('pagehide',flushPlayHistory);

window.onload = () => {
    loadHomeData();
    renderSearchCategories();
    renderSearchHistory();
    renderRecap();
    try{const settings=JSON.parse(localStorage.getItem('bhinzzIslandSettings')||'null');if(settings){document.documentElement.dataset.islandStyle=settings.style||'classic';document.documentElement.style.setProperty('--island-radius',`${settings.radius||28}px`);if(document.getElementById('islandStyle'))document.getElementById('islandStyle').value=settings.style||'classic';if(document.getElementById('islandRadius'))document.getElementById('islandRadius').value=settings.radius||28;}}catch(_){}
};


/* --- DIAGNOSTIK & KOMPATIBILITAS INLINE BUTTON --- */
window.addEventListener('error', function(event) {
    console.error('BHINZZ MUSIC runtime error:', event.error || event.message);
});
window.addEventListener('unhandledrejection', function(event) {
    console.error('BHINZZ MUSIC promise error:', event.reason);
});
Object.assign(window, {
    switchView, playMusic, togglePlay, expandPlayer, minimizePlayer, seekTo,
    openArtistView, playFirstArtistTrack, playFirstPlaylistTrack,
    openPlaylistView, openCreatePlaylist, closeCreatePlaylist, saveNewPlaylist,
    openAddToPlaylistModal, closeAddToPlaylistModal, addTrackToPlaylist,
    toggleLike, previewImage, playNextSimilarSong, openRecapView, shareRecap,
    openIslandSettings, saveIslandSettings, toggleDynamicIsland, openSleepTimer,
    closeSleepTimer, setSleepTimer, showQueue, shareCurrentTrack, startVoiceSearch,
    renderRecapTopTracks, toggleShuffle, toggleRepeat, playPreviousTrack,
    playAllTrending, setQueueIndex, watchRecap, nextRecapSlide, closeRecapWatch,
    selectSearchCategory, openTrackActions, closeTrackActions, playPendingTrack, addPendingTrackToPlaylist
});

(() => {
  const socket = io();

  let ytPlayer = null;
  let ytReady = false;
  let currentVideoId = null;
  let creatingPlayerPromise = null;
  let suppressLeaderStateSync = false; // evita loop quando aplicar sync recebido
  let lastLeaderStateSent = null;      // evita spam de eventos repetidos


  function loadYouTubeAPI() {
    return new Promise((resolve, reject) => {
      // Já carregou?
      if (window.YT && typeof window.YT.Player === "function") return resolve();

      // Evita duplicar script
      if (document.querySelector('script[data-yt-iframe-api="1"]')) {
        const check = setInterval(() => {
          if (window.YT && typeof window.YT.Player === "function") {
            clearInterval(check);
            resolve();
          }
        }, 50);
        setTimeout(() => {
          clearInterval(check);
          reject(new Error("YT API timeout"));
        }, 8000);
        return;
      }

      const tag = document.createElement("script");
      tag.src = "https://www.youtube.com/iframe_api";
      tag.async = true;
      tag.dataset.ytIframeApi = "1";
      tag.onerror = () => reject(new Error("Falha ao carregar iframe_api"));

      window.onYouTubeIframeAPIReady = () => resolve();
      document.head.appendChild(tag);

      setTimeout(() => {
        if (!(window.YT && typeof window.YT.Player === "function")) {
          reject(new Error("YT API timeout"));
        }
      }, 8000);
    });
  }

  async function ensurePlayer() {
    if (ytPlayer && ytReady) return;
    if (creatingPlayerPromise) return creatingPlayerPromise;

    creatingPlayerPromise = (async () => {
      await loadYouTubeAPI();

      await new Promise((resolve, reject) => {
        const el = document.getElementById("player");
        if (!el) return reject(new Error("#player não existe na página"));

        ytReady = false;
        ytPlayer = new window.YT.Player("player", {
          width: "100%",
          height: "100%",
          videoId: "",
          playerVars: {
            autoplay: 1,
            controls: 1,
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
            enablejsapi: 1,
            origin: window.location.origin, // <-- CRÍTICO pro localhost
          },
          events: {
            onReady: () => {
              ytReady = true;
              resolve();
            },
            onError: (e) => reject(new Error("YT Player error: " + (e?.data ?? ""))),

            onStateChange: () => {
              // Só o líder sincroniza
              if (!leaderKey) return;
              if (suppressLeaderStateSync) return;
              if (!ytPlayer) return;

              const st = ytPlayer.getPlayerState?.();

              // 1 = PLAYING, 2 = PAUSED
              if (st === 1 || st === 2) {
                const isPlaying = (st === 1);

                // evita mandar o mesmo estado várias vezes
                if (lastLeaderStateSent === isPlaying) return;
                lastLeaderStateSent = isPlaying;

                sendLeaderSync(isPlaying);
              }
            },
          },
        });
      });
    })();

    try {
      await creatingPlayerPromise;
    } finally {
      creatingPlayerPromise = null;
    }
  }

  async function playVideo(videoId, shouldPlay) {
    if (!videoId) return;

    try {
      await ensurePlayer();
    } catch (e) {
      console.warn("Player não inicializou. Se tiver AdBlock, desative pra localhost.", e);
      return;
    }

    if (!ytPlayer || typeof ytPlayer.loadVideoById !== "function") {
      console.warn("YT Player inválido (provável bloqueio por extensão).");
      return;
    }

    if (currentVideoId !== videoId) {
      currentVideoId = videoId;
      ytPlayer.loadVideoById({ videoId });
    }

    if (shouldPlay) ytPlayer.playVideo();
    else ytPlayer.pauseVideo();
  }

  function getCurrentTimeSafe() {
    try { return ytPlayer?.getCurrentTime ? ytPlayer.getCurrentTime() : 0; }
    catch { return 0; }
  }

  function sendLeaderSync(isPlayingOverride = null) {
    if (!leaderKey) return; // só líder envia
    if (!ytPlayer) return;
    const videoId = currentVideoId;
    const positionSec = getCurrentTimeSafe();
    const isPlaying =
      isPlayingOverride !== null ? isPlayingOverride : (ytPlayer.getPlayerState?.() === 1);

    socket.emit("leader:sync", { roomCode, leaderKey, videoId, isPlaying, positionSec }, () => { });
  }



  const $ = (id) => document.getElementById(id);

  const params = new URLSearchParams(location.search);
  const roomCode = (params.get("room") || localStorage.getItem("mr:roomCode") || "").trim().toUpperCase();
  const name = (localStorage.getItem("mr:name") || "").trim();
  const leaderKey = localStorage.getItem("mr:leaderKey") || "";

  const roomTitle = document.querySelector(".roomTitle");
  const membersCount = $("membersCount");
  const copyCodeBtn = $("copyCodeBtn");

  const roleBadge = $("roleBadge");
  const leaderControls = $("leaderControls");
  const skipBtn = $("skipBtn");
  const pauseBtn = $("pauseBtn");
  const resumeBtn = $("resumeBtn");

  const searchInput = $("searchInput");
  const resultsEl = $("results");
  const queueEl = $("queue");
  const logEl = $("log");

  if (!roomCode) {
    location.href = "/";
    return;
  }

  roomTitle.textContent = `#${roomCode}`;

  // --- role UI ---
  const isLeaderLocal = Boolean(leaderKey);
  roleBadge.textContent = isLeaderLocal ? "Líder" : "Visitante";
  roleBadge.classList.toggle("leader", isLeaderLocal);
  leaderControls.style.display = isLeaderLocal ? "flex" : "none";

  copyCodeBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(roomCode);
      copyCodeBtn.textContent = "Copiado!";
      setTimeout(() => (copyCodeBtn.textContent = "Copiar código"), 1200);
    } catch {
      alert(roomCode);
    }
  });

  // --- join room via socket ---
  function joinRoom() {
    // Se é líder (tem leaderKey), a sala foi criada nessa aba.
    // Se não, entra normal.
    if (!name) {
      localStorage.removeItem("mr:leaderKey");
      location.href = "/";
      return;
    }

    if (!isLeaderLocal) {
      socket.emit("room:join", { roomCode, name }, (res) => {
        if (!res?.ok) location.href = "/";
      });
    } else {
      socket.emit("room:claimLeader", { roomCode, name, leaderKey }, (res) => {
        if (!res?.ok) {
          // leaderKey inválida ou sala realmente sumiu
          localStorage.removeItem("mr:leaderKey");
          location.href = "/";
        }
      });
    }

  }

  joinRoom();

  setInterval(() => {
    if (!leaderKey) return;
    if (!ytPlayer) return;
    const st = ytPlayer.getPlayerState?.();
    if (st === 1) sendLeaderSync(true); // PLAYING
  }, 2000);

  socket.emit("player:requestSync", { roomCode }, () => { });

  // --- leader controls ---
  function emitLeader(ev, payload = {}) {
    socket.emit(ev, { roomCode, leaderKey, ...payload }, (res) => {
      if (!res?.ok) console.warn(ev, res?.error);
    });
  }

  pauseBtn?.addEventListener("click", () => { emitLeader("leader:pause"); sendLeaderSync(false); });
  resumeBtn?.addEventListener("click", () => { emitLeader("leader:resume"); sendLeaderSync(true); });
  skipBtn?.addEventListener("click", () => emitLeader("leader:skip"));


  // --- search debounce + results ---
  let t = null;
  let lastQ = "";
  async function doSearch(q) {
    const query = (q || "").trim();
    if (query.length < 3) {
      resultsEl.innerHTML = `<div class="empty">Digite pelo menos 3 letras…</div>`;
      return;
    }

    resultsEl.innerHTML = `<div class="empty">Buscando…</div>`;
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
      const json = await res.json();
      const list = json?.results || [];
      if (!list.length) {
        resultsEl.innerHTML = `<div class="empty">Nada encontrado.</div>`;
        return;
      }
      resultsEl.innerHTML = list.map(renderResult).join("");
      // bind
      resultsEl.querySelectorAll("[data-add]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const raw = btn.getAttribute("data-track");
          try {
            const track = JSON.parse(raw);

            // ✅ pega detalhes só quando adiciona (1 request por música adicionada)
            try {
              const rr = await fetch(`/api/video?id=${encodeURIComponent(track.id)}`);
              const jj = await rr.json();
              if (jj?.ok && jj.video) {
                track.duration = jj.video.duration ?? track.duration;
                track.views = jj.video.views ?? track.views;
              }
            } catch (e) {
              console.warn("video details failed", e);
            }

            socket.emit("queue:add", { roomCode, track }, (r) => {
              if (!r?.ok) console.warn("queue:add failed", r?.error);
            });
          } catch (e) {
            console.warn("invalid track payload", e);
          }
        });
      });

    } catch (e) {
      resultsEl.innerHTML = `<div class="empty">Falha na busca.</div>`;
    }
  }

  function fmtViews(n) {
    const v = Number(n || 0);
    if (v >= 1e9) return (v / 1e9).toFixed(1).replace(".0", "") + " bi";
    if (v >= 1e6) return (v / 1e6).toFixed(1).replace(".0", "") + " mi";
    if (v >= 1e3) return (v / 1e3).toFixed(1).replace(".0", "") + " mil";
    return String(v);
  }

  function esc(s) {
    return String(s || "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function renderResult(tr) {
    const safe = {
      id: tr.id,
      title: tr.title,
      artists: tr.artists,
      duration: tr.duration,
      views: tr.views,
      thumbnail: tr.thumbnail,
    };
    const payload = esc(JSON.stringify(safe));
    return `
      <div class="item">
        <img class="thumb" src="${esc(tr.thumbnail)}" alt="" />
        <div class="meta">
          <div class="title">${esc(tr.title)}</div>
          <div class="sub">
            <span>${esc(tr.artists || "")}</span>
            <span class="dot">•</span>
            <span>${esc(tr.duration || "—")}</span>
            <span class="dot">•</span>
            <span>${fmtViews(tr.views)} views</span>
          </div>
        </div>
        <button class="btn small primary" data-add="1" data-track="${payload}">Adicionar</button>
      </div>
    `;
  }

  searchInput.addEventListener("input", (e) => {
    const q = e.target.value;
    if (q === lastQ) return;
    lastQ = q;
    clearTimeout(t);
    t = setTimeout(() => doSearch(q), 600);
  });

  // initial
  resultsEl.innerHTML = `<div class="empty">Digite para buscar…</div>`;

  // --- render queue + log ---
  function renderQueue(queue = []) {
    if (!queue.length) {
      queueEl.innerHTML = `<div class="empty">Fila vazia.</div>`;
      return;
    }

    queueEl.innerHTML = queue
      .map((tr, idx) => {
        const canControl = isLeaderLocal;
        return `
          <div class="qitem">
            <div class="qnum">${idx + 1}</div>
            <img class="thumb" src="${esc(tr.thumbnail)}" alt="" />
            <div class="meta">
              <div class="title">${esc(tr.title)}</div>
              <div class="sub">
                <span>${esc(tr.artists || "")}</span>
                <span class="dot">•</span>
                <span>por <b>${esc(tr.addedBy || "—")}</b></span>
              </div>
            </div>

            ${canControl
            ? `
                <div class="qactions">
                  <button class="btn small" data-up="${idx}">↑</button>
                  <button class="btn small" data-down="${idx}">↓</button>
                  <button class="btn small danger" data-remove="${idx}">Remover</button>
                </div>
              `
            : `<div class="qactions muted">Só o líder controla</div>`
          }
          </div>
        `;
      })
      .join("");

    if (!isLeaderLocal) return;

    queueEl.querySelectorAll("[data-remove]").forEach((b) => {
      b.addEventListener("click", () => {
        const i = Number(b.getAttribute("data-remove"));
        emitLeader("leader:remove", { index: i });
      });
    });

    queueEl.querySelectorAll("[data-up]").forEach((b) => {
      b.addEventListener("click", () => {
        const i = Number(b.getAttribute("data-up"));
        if (i <= 0) return;
        emitLeader("leader:move", { from: i, to: i - 1 });
      });
    });

    queueEl.querySelectorAll("[data-down]").forEach((b) => {
      b.addEventListener("click", () => {
        const i = Number(b.getAttribute("data-down"));
        emitLeader("leader:move", { from: i, to: i + 1 });
      });
    });
  }

  function renderLog(list = []) {
    if (!list.length) {
      logEl.innerHTML = `<div class="empty">Sem eventos ainda.</div>`;
      return;
    }
    logEl.innerHTML = list
      .map((e) => {
        const t = new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        return `<div class="logItem"><span class="time">${t}</span><span class="txt">${esc(e.text)}</span></div>`;
      })
      .join("");
  }

  socket.on("player:sync", async ({ playback }) => {
    if (!playback?.videoId) return;

    await ensurePlayer();
    // Evita loop: o líder também recebe o sync que ele mesmo enviou
    if (leaderKey) {
      suppressLeaderStateSync = true;
      setTimeout(() => (suppressLeaderStateSync = false), 600);
    }


    // troca vídeo e já entra no segundo certo
    if (currentVideoId !== playback.videoId) {
      currentVideoId = playback.videoId;
      ytPlayer.loadVideoById({ videoId: playback.videoId, startSeconds: playback.positionSec || 0 });
    } else {
      // corrige drift
      const local = getCurrentTimeSafe();
      const target = Number(playback.positionSec || 0);
      if (Math.abs(local - target) > 1.2) ytPlayer.seekTo(target, true);
    }

    // play/pause
    if (playback.isPlaying) ytPlayer.playVideo();
    else ytPlayer.pauseVideo();
  });

  socket.on("room:update", (data) => {
    if (!data || data.roomCode !== roomCode) return;
    membersCount.textContent = String(data.membersCount || 0);

    // pause/resume UI
    const paused = Boolean(data.isPaused);
    pauseBtn?.classList.toggle("hidden", paused);
    resumeBtn?.classList.toggle("hidden", !paused);

    renderQueue(data.queue || []);
    renderLog(data.log || []);
  });

  socket.on("room:closed", () => {
    alert("O líder saiu. A sala foi encerrada.");
    localStorage.removeItem("mr:leaderKey");
    localStorage.removeItem("mr:roomCode");
    location.href = "/";
  });
})();
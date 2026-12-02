
const SUPABASE_URL = "https://iwetqhjjghsojkrmilxo.supabase.co";
const SUPABASE_KEY = "sb_publishable_tosVRbDQMqIXV9FdU0dIjA_vo2icPDC";

const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

let gender = "male";
let mode = "register";
let currentUser = null;
let stream = null;

let activeSession = null;
let searching = false;
let muted = false;
let finishing = false;

let searchTimer = null;
let searchRun = 0;

function show(id) {
  ["auth", "home", "search", "chat"].forEach(x => {
    document.getElementById(x).classList.add("hidden");
  });
  document.getElementById(id).classList.remove("hidden");
}

function chooseGender(value) {
  gender = value;
  document.getElementById("male").classList.toggle("active", value === "male");
  document.getElementById("female").classList.toggle("active", value === "female");
}

function switchMode() {
  mode = mode === "register" ? "login" : "register";

  document.getElementById("genderFields").classList.toggle("hidden", mode === "login");
  document.getElementById("authTitle").textContent =
    mode === "register" ? "Aramıza katıl!" : "Tekrar hoş geldin.";
  document.getElementById("authButton").textContent =
    mode === "register" ? "HESAP OLUŞTUR" : "GİRİŞ YAP";
  document.getElementById("switchButton").textContent =
    mode === "register" ? "Zaten hesabın var mı? Giriş yap" : "Hesabın yok mu? Kayıt ol";

  document.getElementById("authError").textContent = "";
}

function makeLoginEmail(username) {
  return username.trim().toLowerCase() + "@alokimo.local";
}

async function authenticate() {
  const username = document.getElementById("username").value.trim();
  const password = document.getElementById("password").value;
  const error = document.getElementById("authError");

  error.textContent = "";

  if (username.length < 3) {
    error.textContent = "Kullanıcı adı en az 3 karakter olmalı.";
    return;
  }

  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) {
    error.textContent = "Kullanıcı adında sadece harf, rakam, nokta, tire ve alt çizgi kullan.";
    return;
  }

  if (password.length < 6) {
    error.textContent = "Şifre en az 6 karakter olmalı.";
    return;
  }

  const button = document.getElementById("authButton");
  button.disabled = true;

  try {
    const email = makeLoginEmail(username);

    if (mode === "register") {
      const { data, error: e } = await db.auth.signUp({
        email,
        password,
        options: {
          data: {
            username,
            gender
          }
        }
      });

      if (e) throw e;

      if (data.session && data.user) {
        currentUser = data.user;
        await ensureProfile(username);
        openHome();
      } else {
        error.textContent = "Hesap oluşturuldu. Şimdi kullanıcı adınla giriş yap.";
        switchMode();
      }
    } else {
      const { data, error: e } = await db.auth.signInWithPassword({
        email,
        password
      });

      if (e) throw e;

      currentUser = data.user;
      await ensureProfile(currentUser.user_metadata?.username || username);
      openHome();
    }
  } catch (e) {
    error.textContent = e.message || "Bir hata oluştu.";
  } finally {
    button.disabled = false;
  }
}

async function ensureProfile(username) {
  if (!currentUser) return;

  const { error } = await db.from("profiles").upsert({
    id: currentUser.id,
    username,
    gender: currentUser.user_metadata?.gender || gender
  }, { onConflict: "id" });

  if (error) throw error;
}

function openHome() {
  document.getElementById("welcomeName").textContent =
    "Hoş geldin, " + (currentUser?.user_metadata?.username || "arkadaşım");

  show("home");
}

async function loadUser() {
  const { data, error } = await db.auth.getSession();

  if (error) {
    show("auth");
    return;
  }

  currentUser = data.session?.user || null;

  if (currentUser) {
    const { data: profile } = await db.from("profiles")
      .select("username")
      .eq("id", currentUser.id)
      .maybeSingle();

    if (!profile) {
      await ensureProfile(currentUser.user_metadata?.username || "Kullanıcı");
    }

    openHome();
  } else {
    show("auth");
  }
}

/* Mikrofon sohbetler arasında açık kalır. */
async function getMicrophone() {
  // Her yeni aramada eski mobil mikrofon izini yeniden kullanma.
  // Bazı telefon tarayıcıları görüşme kapandıktan sonra eski izi canlı
  // gösterse de ses örneklerini göndermeyi bırakabiliyor.
  const oldStream = stream;
  stream = null;

  if (oldStream) {
    oldStream.getTracks().forEach(track => {
      track.onmute = null;
      track.onunmute = null;
      track.onended = null;
      track.stop();
    });
  }

  const freshStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1
    },
    video: false
  });

  const freshTrack = freshStream.getAudioTracks().find(
    track => track.readyState === "live"
  );

  if (!freshTrack) {
    freshStream.getTracks().forEach(track => track.stop());
    throw new Error("Telefon mikrofonundan canlı ses alınamadı.");
  }

  freshTrack.enabled = !muted;
  freshTrack.onmute = () => console.warn("Mikrofon kaynağı sustu");
  freshTrack.onunmute = () => console.log("Mikrofon kaynağı yeniden açıldı");
  freshTrack.onended = () => console.error("Mikrofon izi sona erdi");

  stream = freshStream;
}

/* Her sohbetin sinyali kendi oturumuna gönderilir. */
async function sendSignal(session, payload) {
  if (!session || session.closed || activeSession !== session) return;

  const { error } = await db.from("direct_voice_signals").insert({
    match_id: session.matchId,
    sender_id: currentUser.id,
    receiver_id: session.partnerId,
    payload
  });

  if (error) {
    console.error("Sinyal gönderilemedi:", error.message);
  }
}

/* Gelen sinyaller sırayla işlenir. */
function enqueueSignal(session, row) {
  if (!session || session.closed || activeSession !== session) return;
  if (!row?.id || session.seen.has(row.id) || session.queuedSignals.has(row.id)) return;

  // Aynı kayıt hem Realtime hem 700ms yedek sorgudan gelirse iki kez işlenmesin.
  session.queuedSignals.add(row.id);

  session.queue = session.queue
    .then(() => processSignal(session, row))
    .catch(error => console.error("Sinyal kuyruğu hatası:", error))
    .finally(() => session.queuedSignals.delete(row.id));
}

async function processSignal(session, row) {
  if (session.closed || activeSession !== session) return;
  if (session.seen.has(row.id)) return;

  if (row.match_id !== session.matchId) return;
  if (row.sender_id === currentUser.id) return;

  const pc = session.pc;
  const payload = row.payload || {};

  try {
    if (payload.type === "candidate" && payload.candidate) {
      const candidate = new RTCIceCandidate(payload.candidate);

      if (pc.remoteDescription) {
        await pc.addIceCandidate(candidate);
      } else {
        session.pendingCandidates.push(candidate);
      }
    }

    else if (payload.type === "offer") {
      // Bu oturumda kabul edilemeyecek eski/çakışan teklifi tekrar tekrar
      // kuyruğa sokma; aynı sinyalin işlenmesini sonlandır.
      if (pc.signalingState !== "stable") {
        session.seen.add(row.id);
        return;
      }

      await pc.setRemoteDescription(
        new RTCSessionDescription(payload.offer)
      );

      await flushCandidates(session);

      if (session.closed || activeSession !== session) return;

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      await sendSignal(session, {
        type: "answer",
        answer: pc.localDescription
      });
    }

    else if (payload.type === "answer") {
      if (pc.signalingState === "have-local-offer") {
        await pc.setRemoteDescription(
          new RTCSessionDescription(payload.answer)
        );

        await flushCandidates(session);
      }
    }

    else if (payload.type === "hello") {
      if (payload.username) {
        document.getElementById("partnerName").textContent = payload.username;
      }
    }

    else if (payload.type === "end") {
      session.seen.add(row.id);
      await remoteEnded(session);
      return;
    }

    session.seen.add(row.id);

  } catch (e) {
    console.error("Sinyal işlenemedi:", e);
  }
}

/* Remote description gelmeden gelen ICE adayları burada bekletilir. */
async function flushCandidates(session) {
  while (
    session.pendingCandidates.length > 0 &&
    session.pc.remoteDescription &&
    !session.closed &&
    activeSession === session
  ) {
    const candidate = session.pendingCandidates.shift();

    try {
      await session.pc.addIceCandidate(candidate);
    } catch (e) {
      console.warn("ICE adayı eklenemedi:", e);
    }
  }
}

/* Realtime kaçırırsa veritabanından sinyalleri tekrar alır. */
async function fetchSignals(session) {
  if (session.closed || activeSession !== session || session.fetchingSignals) return;
  session.fetchingSignals = true;

  const { data, error } = await db.from("direct_voice_signals")
    .select("*")
    .eq("match_id", session.matchId)
    .eq("receiver_id", currentUser.id)
    .gt("created_at", session.startedAt)
    .order("created_at", { ascending: true })
    .limit(200);

  if (error) {
    console.error("Sinyaller okunamadı:", error.message);
    session.fetchingSignals = false;
    return;
  }

  (data || []).forEach(row => enqueueSignal(session, row));
  session.fetchingSignals = false;
}

/* Her eşleşme için sıfırdan ayrı WebRTC oturumu açılır. */
async function setupPeer(matchId, partnerId, partnerName) {
  const session = {
    matchId,
    partnerId,
    pc: null,
    channel: null,
    pollTimer: null,
    failureTimer: null,
    seen: new Set(),
    queuedSignals: new Set(),
    pendingCandidates: [],
    fetchingSignals: false,
    queue: Promise.resolve(),
    closed: false,
    startedAt: new Date(Date.now() - 2000).toISOString()
  };

  activeSession = session;

  const pc = new RTCPeerConnection({
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" }
    ]
  });

  session.pc = pc;

  // Her yeni görüşmede canlı mikrofon izini yeniden doğrula ve göndericiye ekle.
  const microphoneTracks = stream?.getAudioTracks() || [];
  const microphoneTrack = microphoneTracks.find(
    track => track.readyState === "live"
  );

  if (!microphoneTrack) {
    console.error("Gönderilecek canlı mikrofon izi bulunamadı", microphoneTracks);
    throw new Error("Mikrofon hazır değil. Aramayı yeniden başlatıp mikrofon iznini kontrol et.");
  }

  microphoneTrack.enabled = !muted;
  const microphoneSender = pc.addTrack(microphoneTrack, stream);

  // Gönderici transceiver'ının yönünü açıkça çift yönlü yap.
  const audioTransceiver = pc.getTransceivers().find(
    transceiver => transceiver.sender === microphoneSender
  );
  if (audioTransceiver) audioTransceiver.direction = "sendrecv";

  console.log("Mikrofon gönderici hazır:", {
    trackState: microphoneTrack.readyState,
    enabled: microphoneTrack.enabled,
    muted: microphoneTrack.muted,
    direction: audioTransceiver?.direction
  });

  microphoneTrack.onmute = () => console.warn("Mikrofon track sustu");
  microphoneTrack.onunmute = () => console.log("Mikrofon track ses göndermeye devam ediyor");
  microphoneTrack.onended = () => console.error("Mikrofon track sona erdi");

  // Mobilde tek yönlü ses sorununu ölçmek için gerçek WebRTC istatistikleri.

  document.getElementById("partnerName").textContent =
    partnerName || "Yeni arkadaş";

  const audio = document.getElementById("remoteAudio");

  // Önceki görüşmenin sesini tamamen ayır; yeni görüşmede aynı audio
  // elementi temiz bir kaynakla yeniden kullanılır.
  audio.pause();
  audio.srcObject = null;
  audio.muted = false;
  audio.volume = 1;
  audio.autoplay = true;
  audio.playsInline = true;

  const playRemoteAudio = async () => {
    if (activeSession !== session || session.closed || !audio.srcObject) return;
    audio.muted = false;
    audio.volume = 1;
    try {
      await audio.play();
    } catch (e) {
      console.warn("Uzak ses oynatılamadı; tekrar denenecek:", e.message);
    }
  };

  pc.ontrack = async event => {
    if (activeSession !== session || session.closed) return;

    // WebRTC bazı tarayıcılarda track'i stream'den önce bildirebilir.
    let remoteStream = event.streams && event.streams[0];
    if (!remoteStream) {
      remoteStream = new MediaStream();
      remoteStream.addTrack(event.track);
    }

    audio.srcObject = remoteStream;
    event.track.onunmute = () => {
      if (activeSession === session && !session.closed) {
        playRemoteAudio();
      }
    };

    await playRemoteAudio();
  };

  audio.oncanplay = playRemoteAudio;

  // Telefonda ekranda mikrofon gönderimi ve bağlantı kalitesi görünür.
  const audioCard = document.querySelector("#chat .audio-card");
  const originalAudioCardText = audioCard?.textContent || "Ses bağlantısı aktif";
  session.statsTimer = setInterval(async () => {
    if (session.closed || activeSession !== session) return;
    try {
      const stats = await pc.getStats();
      let sent = 0;
      let received = 0;
      let rtt = null;
      stats.forEach(report => {
        if (report.type === "outbound-rtp" && report.kind === "audio" && !report.isRemote) {
          sent = report.bytesSent || 0;
        }
        if (report.type === "inbound-rtp" && report.kind === "audio" && !report.isRemote) {
          received = report.bytesReceived || 0;
        }
        if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
          rtt = report.currentRoundTripTime;
        }
      });
      const track = stream?.getAudioTracks()[0];
      if (audioCard) {
        audioCard.textContent =
          "Mikrofon: " + (track ? track.readyState + (track.enabled ? " / açık" : " / kapalı") : "yok") +
          " · Gönderilen: " + sent + " B · Alınan: " + received + " B" +
          " · ICE: " + pc.iceConnectionState +
          (rtt !== null ? " · RTT: " + Math.round(rtt * 1000) + " ms" : "");
      }
    } catch (error) {
      console.warn("Ses istatistikleri okunamadı:", error);
    }
  }, 2000);

  pc.onicecandidate = event => {
    if (event.candidate && activeSession === session && !session.closed) {
      sendSignal(session, {
        type: "candidate",
        candidate: event.candidate.toJSON()
      });
    }
  };

  pc.onconnectionstatechange = () => {
    if (activeSession !== session || session.closed) return;

    if (pc.connectionState === "connected") {
      clearTimeout(session.failureTimer);
      const connectionLabel = document.querySelector("#chat .status");
      if (connectionLabel) connectionLabel.textContent = "● BAĞLANTI KURULDU";
      // İkinci ve sonraki eşleşmelerde de ses oynatmayı yeniden başlat.
      const remoteAudio = document.getElementById("remoteAudio");
      if (remoteAudio && remoteAudio.srcObject) {
        remoteAudio.muted = false;
        remoteAudio.volume = 1;
        remoteAudio.play().catch(error => {
          console.warn("Ses oynatma yeniden denenemedi:", error.message);
        });
      }
    }

    if (pc.connectionState === "failed") {
      clearTimeout(session.failureTimer);
      session.failureTimer = setTimeout(() => {
        if (activeSession === session && !session.closed) {
          remoteEnded(session);
        }
      }, 4000);
    }
  };

  /* Önce realtime kanalı kurulur. */
  session.channel = db.channel(
    "voice-" + matchId + "-" + currentUser.id + "-" + crypto.randomUUID()
  );

  session.channel
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "direct_voice_signals",
      filter: "receiver_id=eq." + currentUser.id
    }, event => {
      if (event.new.match_id === session.matchId) {
        enqueueSignal(session, event.new);
      }
    });

  /*
   * Realtime aboneliğini bekleyip 6 saniyeye kadar gecikme yaratma.
   * Abonelik arka planda açılır; bu sırada ilk WebRTC sinyalleri gönderilir.
   * Realtime kaçırırsa kısa aralıklı veritabanı kontrolü yedek görevi görür.
   */
  session.channel.subscribe(status => {
    if (status === "SUBSCRIBED") {
      console.log("Ses sinyali kanalı hazır:", matchId);
      fetchSignals(session);
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
      console.warn("Realtime durumu:", status, "- yedek sinyal kontrolü çalışıyor.");
    }
  });

  if (session.closed || activeSession !== session) return;

  show("chat");

  session.pollTimer = setInterval(() => {
    fetchSignals(session);
  }, 1200);

  /* İlk sinyal kontrolünü arka planda başlat; offer oluşturmayı bekletme. */
  fetchSignals(session);

  if (session.closed || activeSession !== session) return;

  await sendSignal(session, {
    type: "hello",
    username: currentUser.user_metadata?.username || "Kullanıcı"
  });

  /* İki taraftan yalnızca bir tanesi offer oluşturur. */
  if (currentUser.id < partnerId) {
    const offer = await pc.createOffer();

    if (session.closed || activeSession !== session) return;

    await pc.setLocalDescription(offer);

    await sendSignal(session, {
      type: "offer",
      offer: pc.localDescription
    });
  }
}

/* Yeni kullanıcı arama. */
async function findMatch(runId) {
  if (!searching || runId !== searchRun) return;

  document.getElementById("searchMessage").textContent =
    "Rastgele bir kullanıcı aranıyor...";

  try {
    const { data, error } = await db.rpc("find_voice_match");

    if (error) throw error;
    if (!searching || runId !== searchRun) return;

    const result = Array.isArray(data) ? data[0] : data;

    if (result?.matched && result.match_id && result.partner_id) {
      searching = false;
      clearTimeout(searchTimer);

      const matchId = result.match_id;
      const partnerId = result.partner_id;

      const { data: profile } = await db.from("profiles")
        .select("username")
        .eq("id", partnerId)
        .maybeSingle();

      if (runId !== searchRun) return;

      await setupPeer(
        matchId,
        partnerId,
        profile?.username || "Yeni arkadaş"
      );

      return;
    }

    searchTimer = setTimeout(() => findMatch(runId), 1000);

  } catch (e) {
    if (runId !== searchRun) return;

    searching = false;

    document.getElementById("homeError").textContent =
      "Eşleşme hatası: " + e.message;

    show("home");
  }
}

async function startSearch() {
  if (!currentUser || searching || finishing || activeSession) return;

  if (!window.isSecureContext) {
    document.getElementById("homeError").textContent =
      "Mikrofon için HTTPS bağlantısı gerekir.";
    return;
  }

  try {
    await getMicrophone();
  } catch (e) {
    document.getElementById("homeError").textContent =
      "Mikrofon açılamadı: " + e.message;
    return;
  }

  searching = true;
  const runId = ++searchRun;

  document.getElementById("homeError").textContent = "";
  show("search");

  await findMatch(runId);
}

/* Yalnızca aktif oturum kapatılır. Mikrofon durdurulmaz. */
async function cleanupSession() {
  const session = activeSession;

  if (!session) return;

  activeSession = null;
  session.closed = true;

  clearInterval(session.pollTimer);
  clearInterval(session.statsTimer);
  clearTimeout(session.failureTimer);

  if (session.pc) {
    session.pc.ontrack = null;
    session.pc.onicecandidate = null;
    session.pc.onconnectionstatechange = null;

    try {
      session.pc.close();
    } catch (e) {}
  }

  if (session.channel) {
    try {
      await db.removeChannel(session.channel);
    } catch (e) {
      console.warn("Kanal kapatılamadı:", e);
    }
  }

  session.pendingCandidates = [];
  session.seen.clear();

  const audio = document.getElementById("remoteAudio");
  audio.oncanplay = null;
  audio.pause();
  audio.srcObject = null;
  audio.muted = false;
  audio.volume = 1;
}

/* Supabase eşleşmesini kapatır. */
async function leaveMatch() {
  const { error } = await db.rpc("leave_voice_match");

  if (error) {
    console.error("Eşleşmeden çıkış hatası:", error.message);
  }
}

/* Karşı taraf bitirirse otomatik yeni kişi aranır. */
async function remoteEnded(session) {
  if (finishing || activeSession !== session) return;

  finishing = true;

  await cleanupSession();
  await leaveMatch();

  finishing = false;
  startSearch();
}

/* Sonraki kişi. */
async function nextPerson() {
  if (finishing) return;

  finishing = true;

  const session = activeSession;

  if (session) {
    await sendSignal(session, { type: "end" });
  }

  await cleanupSession();
  await leaveMatch();

  finishing = false;
  startSearch();
}

/* Sohbeti tamamen bitir. */
async function endChat() {
  if (finishing) return;

  finishing = true;

  const session = activeSession;

  if (session) {
    await sendSignal(session, { type: "end" });
  }

  await cleanupSession();
  await leaveMatch();

  finishing = false;
  show("home");
}

/* Aramayı iptal et. */
async function endSearch() {
  if (finishing) return;

  finishing = true;
  searching = false;
  searchRun++;

  clearTimeout(searchTimer);

  await leaveMatch();

  finishing = false;
  show("home");
}

function toggleMute() {
  muted = !muted;

  if (stream) {
    stream.getAudioTracks().forEach(track => {
      track.enabled = !muted;
    });
  }

  if (activeSession?.pc) {
    const sender = activeSession.pc.getSenders().find(
      item => item.track?.kind === "audio"
    );
    if (sender?.track) sender.track.enabled = !muted;
    console.log("Mikrofon gönderim durumu:", muted ? "kapalı" : "açık");
  }

  document.getElementById("muteButton").textContent =
    muted ? "🔇 Mikrofonu aç" : "🎙️ Mikrofonu kapat";
}

async function logout() {
  if (finishing) return;

  finishing = true;

  searching = false;
  searchRun++;
  clearTimeout(searchTimer);

  const session = activeSession;

  if (session) {
    await sendSignal(session, { type: "end" });
  }

  await cleanupSession();
  await leaveMatch();

  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }

  await db.auth.signOut();

  currentUser = null;
  muted = false;
  finishing = false;

  show("auth");
}

db.auth.onAuthStateChange((_event, session) => {
  currentUser = session?.user || null;
});

window.addEventListener("beforeunload", () => {
  if (activeSession?.pc) {
    activeSession.pc.close();
  }

  if (stream) {
    stream.getTracks().forEach(track => track.stop());
  }
});

loadUser();

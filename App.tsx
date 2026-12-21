import React, { useEffect, useMemo, useRef, useState } from "react";
import { Alert, AppState, Linking, Platform, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Notifications from "expo-notifications";
import { setAudioModeAsync, useAudioPlayer } from "expo-audio";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import { isSupported, areActivitiesEnabled, startLiveActivity, updateLiveActivity, endLiveActivity, getLiveActivityState } from "react-native-live-activity-kit";

const LOCATION_TASK = "maria-run-background-location";
const STORAGE_KEY = "maria-run-programs-v1";
const HISTORY_KEY = "maria-run-history-v1";
const GPS_SESSION_KEY = "maria-run-gps-session-v1";
const LIVE_ACTIVITY_ID_KEY = "maria-run-live-activity-id-v1";
const GPS_MIN_ACCURACY_METERS = 65;
let gpsWriteQueue: Promise<void> = Promise.resolve();

type Program = { id: string; name: string; warm: number; work: number; rest: number; rounds: number; cool: number };
type Phase = { title: string; seconds: number; round?: number; kind: "warm" | "work" | "rest" | "cool" };
type GpsPoint = { latitude: number; longitude: number; timestamp: number; accuracy?: number | null };
type PhaseMetric = { title: string; kind: Phase["kind"]; round?: number; durationSeconds: number; distanceMeters: number; averageSpeedKmh: number | null; maxSpeedKmh: number | null; gpsSamples: number };
type HistoryItem = { date: string; program: string; durationSeconds: number; distanceMeters: number; averagePaceSecondsPerKm: number | null; averageSpeedKmh?: number | null; maxSpeedKmh?: number | null; phaseMetrics?: PhaseMetric[] };

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    // Foreground phase voice is played by expo-audio; avoid a second sound from the banner.
    shouldPlaySound: false,
    shouldSetBadge: false,
  }),
});

async function appendGpsLocations(locations: Location.LocationObject[]) {
  gpsWriteQueue = gpsWriteQueue.then(async () => {
    const saved = await AsyncStorage.getItem(GPS_SESSION_KEY);
    const points: GpsPoint[] = saved ? JSON.parse(saved) : [];
    for (const location of locations) {
      const { latitude, longitude, accuracy } = location.coords;
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
      if (accuracy != null && accuracy > GPS_MIN_ACCURACY_METERS) continue;
      const next: GpsPoint = { latitude, longitude, timestamp: location.timestamp, accuracy };
      const previous = points[points.length - 1];
      if (previous) {
        const elapsedSeconds = (next.timestamp - previous.timestamp) / 1000;
        if (elapsedSeconds <= 0) continue;
        const meters = distanceBetween(previous, next);
        if (meters / elapsedSeconds > 15 || meters < 1.2) continue;
      }
      points.push(next);
    }
    await AsyncStorage.setItem(GPS_SESSION_KEY, JSON.stringify(points));
  }).catch(() => {});
  await gpsWriteQueue;
}
TaskManager.defineTask(LOCATION_TASK, async ({ data, error }) => {
  if (error || !data) return;
  const locations = (data as { locations?: Location.LocationObject[] }).locations ?? [];
  if (locations.length) await appendGpsLocations(locations);
});

export default function App() {
  const [programs, setPrograms] = useState<Program[]>([]);
  const [name, setName] = useState("Fractionné Maria");
  const [warm, setWarm] = useState("10");
  const [work, setWork] = useState("30");
  const [rest, setRest] = useState("45");
  const [rounds, setRounds] = useState("10");
  const [cool, setCool] = useState("5");
  const [selected, setSelected] = useState<Program | null>(null);
  const [running, setRunning] = useState(false);
  const [paused, setPaused] = useState(false);
  const [phaseIndex, setPhaseIndex] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [status, setStatus] = useState("Prête à courir ?");
  const [gpsStatus, setGpsStatus] = useState("GPS non démarré");
  const [historyCount, setHistoryCount] = useState(0);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [distanceMeters, setDistanceMeters] = useState(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [liveSpeedKmh, setLiveSpeedKmh] = useState<number | null>(null);
  const [gpsSampleCount, setGpsSampleCount] = useState(0);
  const [activeTab, setActiveTab] = useState<"home" | "programs" | "run" | "stats" | "profile">("home");
  const [expandedHistory, setExpandedHistory] = useState<string | null>(null);

  const deadlineRef = useRef<number | null>(null);
  const remainingRef = useRef(0);
  const phaseIndexRef = useRef(0);
  const phasesRef = useRef<Phase[]>([]);
  const notificationsRef = useRef<string[]>([]);
  const liveActivityIdRef = useRef<string | null>(null);
  const liveActivityRestoreInFlightRef = useRef(false);
  const gpsSubscriptionRef = useRef<Location.LocationSubscription | null>(null);
  const workoutStartedAtRef = useRef<number | null>(null);
  const pausedDurationRef = useRef(0);
  const pauseStartedAtRef = useRef<number | null>(null);
  const finishedRef = useRef(false);
  const timelineOffsetRef = useRef(0);
  const phaseStartedAtRef = useRef<number | null>(null);
  const phaseSegmentsRef = useRef<Array<{ index: number; startAt: number; endAt: number }>>([]);
  const pauseWindowsRef = useRef<Array<{ startAt: number; endAt: number }>>([]);
  // These same short voice clips are used in-app and as native notification sounds
  // so Maria hears the same coach cues with the phone unlocked or locked.
  const goVoice = useAudioPlayer(require("./assets/go-maria.wav"));
  const recoveryVoice = useAudioPlayer(require("./assets/repos-maria.wav"));

  useEffect(() => {
    (async () => {
      const saved = await AsyncStorage.getItem(STORAGE_KEY);
      if (saved) setPrograms(JSON.parse(saved));
      const hist = await AsyncStorage.getItem(HISTORY_KEY);
      if (hist) {
        const parsedHistory: HistoryItem[] = JSON.parse(hist);
        setHistory(parsedHistory);
        setHistoryCount(parsedHistory.length);
      }
      await setAudioModeAsync({
        playsInSilentMode: true,
        shouldPlayInBackground: true,
        interruptionMode: "duckOthers",
      });
    })().catch(() => setStatus("Impossible de charger les données"));
  }, []);

  const phases = useMemo(() => selected ? makePhases(selected) : [], [selected]);

  function makePhases(p: Program): Phase[] {
    const result: Phase[] = [];
    if (p.warm > 0) result.push({ title: "Échauffement", seconds: p.warm, kind: "warm" });
    for (let i = 1; i <= p.rounds; i++) {
      result.push({ title: "Effort intense", seconds: p.work, round: i, kind: "work" });
      if (i < p.rounds) result.push({ title: "Récupération", seconds: p.rest, round: i, kind: "rest" });
    }
    if (p.cool > 0) result.push({ title: "Retour au calme", seconds: p.cool, kind: "cool" });
    return result;
  }

  async function saveProgram() {
    const p: Program = {
      id: String(Date.now()), name: name.trim() || "Mon fractionné",
      warm: Math.max(0, Number(warm) || 0) * 60,
      work: Math.max(1, Number(work) || 30),
      rest: Math.max(1, Number(rest) || 45),
      rounds: Math.max(1, Math.min(50, Number(rounds) || 1)),
      cool: Math.max(0, Number(cool) || 0) * 60,
    };
    const next = [...programs, p];
    setPrograms(next);
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    setStatus("Programme enregistré ♡");
  }

  function phaseLabel(phase: Phase) {
    return phase.kind === "work" ? "GO MARIA !" :
      phase.kind === "rest" ? "REPOS MARIA" :
      phase.kind === "warm" ? "ÉCHAUFFEMENT" : "RETOUR AU CALME";
  }

  function phaseStatus(phase: Phase) {
    return phase.kind === "work" ? "INTENSE" :
      phase.kind === "rest" ? "RÉCUPÉRATION" : "SÉANCE";
  }

  function phaseColor(phase: Phase) {
    return phase.kind === "work" ? "#E77DA8" : "#A995D8";
  }

  function playPhaseVoice(phase: Phase) {
    const player = phase.kind === "work" ? goVoice :
      phase.kind === "rest" || phase.kind === "cool" ? recoveryVoice : null;
    if (!player) return;
    // seekTo est asynchrone : sans l'attendre, play() repart de la fin du son déjà joué
    // et s'arrête aussitôt (une fois sur deux, aucune voix).
    player.seekTo(0)
      .then(() => player.play())
      .catch(() => {
        // The scheduled native notification remains the fallback when the app is backgrounded.
      });
  }

  async function updateActivityForPhase(phase: Phase, index: number) {
    const id = liveActivityIdRef.current;
    if (!id) return;
    const total = phasesRef.current.reduce((sum, item) => sum + item.seconds, 0);
    const completed = phasesRef.current.slice(0, index).reduce((sum, item) => sum + item.seconds, 0);
    await updateLiveActivity(id, {
      state: {
        title: phaseLabel(phase),
        subtitle: phase.round ? `Tour ${phase.round} / ${selected?.rounds ?? "—"}` : "Maria Run",
        body: phase.kind === "work" ? "Effort intense" : phase.kind === "rest" ? "Récupération" : phase.title,
        status: phaseStatus(phase),
        date: Date.now() + phase.seconds * 1000,
        progress: total > 0 ? completed / total : 0,
        imageName: "figure.run",
        tintColorHex: phaseColor(phase),
        leading: phase.round ? `${phase.round}/${selected?.rounds ?? ""}` : "MARIA",
        trailing: phase.kind === "work" ? "GO" : phase.kind === "rest" ? "REPOS" : "RUN",
      },
      // Pas d'« alert » ici : iOS jouerait le son par défaut de la Live Activity à la place de la voix.
    });
  }

  async function scheduleCues(sequence: Phase[], firstDeadline: number) {
    await Notifications.cancelAllScheduledNotificationsAsync();
    notificationsRef.current = [];
    let cursor = firstDeadline;
    for (let i = 1; i < sequence.length; i++) {
      const next = sequence[i];
      const title = next.kind === "work" ? "Allez Maria, on accélère !" :
        next.kind === "rest" || next.kind === "cool" ? "On ralentit, Maria." : "Échauffement, Maria !";
      const body = next.round ? `Tour ${next.round} · ${next.kind === "work" ? "Effort intense" : "Récupération"}` : "Continue à ton rythme ♡";
      const customSound = next.kind === "work" ? "go-maria.wav" :
        next.kind === "rest" || next.kind === "cool" ? "repos-maria.wav" : "maria-transition.wav";
      const id = await Notifications.scheduleNotificationAsync({
        content: { title, body, sound: customSound },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(cursor) },
      });
      notificationsRef.current.push(id);
      cursor += next.seconds * 1000;
    }
    const endId = await Notifications.scheduleNotificationAsync({
      content: { title: "Bravo Maria !", body: "Ta séance est terminée ♡", sound: "maria-transition.wav" },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(cursor) },
    });
    notificationsRef.current.push(endId);
  }

  async function readGpsDistance() {
    await gpsWriteQueue;
    const saved = await AsyncStorage.getItem(GPS_SESSION_KEY);
    const points: GpsPoint[] = saved ? JSON.parse(saved) : [];
    let distance = 0;
    for (let i = 1; i < points.length; i++) distance += distanceBetween(points[i - 1], points[i]);
    return { points, distance };
  }

  async function stopGps() {
    gpsSubscriptionRef.current?.remove();
    gpsSubscriptionRef.current = null;
    const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK).catch(() => false);
    if (started) await Location.stopLocationUpdatesAsync(LOCATION_TASK).catch(() => {});
  }

  async function startGps(resetSession = true) {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== "granted") { setGpsStatus("Autorisation GPS refusée · distance indisponible"); return; }
    if (resetSession) {
      await stopGps();
      await AsyncStorage.setItem(GPS_SESSION_KEY, "[]");
      setGpsSampleCount(0);
    }
    gpsSubscriptionRef.current?.remove();
    gpsSubscriptionRef.current = await Location.watchPositionAsync({
      accuracy: Location.Accuracy.BestForNavigation,
      timeInterval: 1000,
      distanceInterval: 2,
      mayShowUserSettingsDialog: true,
    }, location => {
      void appendGpsLocations([location]).then(async () => {
        const { points, distance } = await readGpsDistance();
        setDistanceMeters(distance);
        setGpsSampleCount(points.length);
        const last = points[points.length - 1];
        const previous = points.length > 1 ? points[points.length - 2] : undefined;
        if (last && previous) {
          const seconds = (last.timestamp - previous.timestamp) / 1000;
          const speed = seconds > 0 ? distanceBetween(previous, last) / seconds * 3.6 : 0;
          setLiveSpeedKmh(speed >= 2 && speed <= 30 ? speed : null);
        }
      }).catch(() => {});
    });
    const bg = await Location.requestBackgroundPermissionsAsync().catch(() => ({ status: "denied" as const }));
    if (bg.status === "granted") {
      const existing = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK).catch(() => false);
      if (!existing) await Location.startLocationUpdatesAsync(LOCATION_TASK, {
        accuracy: Location.Accuracy.BestForNavigation, timeInterval: 1000, distanceInterval: 2,
        pausesUpdatesAutomatically: false, showsBackgroundLocationIndicator: true,
        activityType: Location.ActivityType.Fitness,
        foregroundService: { notificationTitle: "Maria Run", notificationBody: "Suivi GPS de ta séance en cours" },
      });
      setGpsStatus("GPS actif · suivi avant et écran verrouillé");
    } else {
      setGpsStatus("GPS actif · garde l'app ouverte pour le suivi");
    }
  }

  async function startWorkout() {
    if (!selected || running) return;
    const sequence = makePhases(selected);
    if (!sequence.length) return;

    // Permissions are requested only when the user explicitly starts a workout.
    // GPS remains optional: refusing location never blocks the interval timer.
    await startGps().catch(() => setGpsStatus("GPS indisponible"));
    const notificationPermissions = await Notifications.getPermissionsAsync().catch(() => ({ granted: false }));
    if (!notificationPermissions.granted) {
      await Notifications.requestPermissionsAsync().catch(() => ({ granted: false }));
    }

    phasesRef.current = sequence;
    phaseIndexRef.current = 0;
    timelineOffsetRef.current = 0;
    phaseSegmentsRef.current = [];
    pauseWindowsRef.current = [];
    phaseStartedAtRef.current = Date.now();
    finishedRef.current = false;
    workoutStartedAtRef.current = Date.now();
    pausedDurationRef.current = 0;
    pauseStartedAtRef.current = null;
    setDistanceMeters(0);
    setElapsedSeconds(0);
    setLiveSpeedKmh(null);
    setPaused(false);
    setRunning(true);
    liveActivityIdRef.current = null;

    // Set first phase synchronously before starting the timer effect.
    beginPhase(0, sequence);
    const first = sequence[0];

    if (Platform.OS === "ios" && isSupported && areActivitiesEnabled()) {
      try {
        const activity = await startLiveActivity({
          attributes: { name: selected.name },
          state: {
            title: phaseLabel(first),
            subtitle: first.round ? `Tour ${first.round} / ${selected.rounds}` : "Maria Run",
            body: first.kind === "work" ? "Effort intense" : first.kind === "rest" ? "Récupération" : first.title,
            status: phaseStatus(first),
            date: Date.now() + first.seconds * 1000,
            progress: 0,
            imageName: "figure.run",
            tintColorHex: phaseColor(first),
            leading: first.round ? ` ${first.round}/${selected.rounds}` : "MARIA",
            trailing: first.kind === "work" ? "GO" : first.kind === "rest" ? "REPOS" : "RUN",
          },
        });
        liveActivityIdRef.current = activity.id;
        await AsyncStorage.setItem(LIVE_ACTIVITY_ID_KEY, activity.id);
      } catch {
        setStatus("Séance lancée · activité en direct indisponible.");
      }
    } else if (Platform.OS === "ios") {
      setStatus("Active les Activités en direct dans les réglages iOS.");
    }

    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: "duckOthers",
    }).catch(() => {});
    await scheduleCues(sequence, deadlineRef.current ?? Date.now()).catch(() => {
      setStatus("Séance lancée ; alertes programmées indisponibles.");
    });
  }

  function beginPhase(index: number, sequence = phasesRef.current) {
    if (index >= sequence.length) { void finishWorkout(); return; }
    const phase = sequence[index];
    phaseIndexRef.current = index;
    phaseStartedAtRef.current = Date.now();
    setPhaseIndex(index);
    remainingRef.current = phase.seconds;
    setRemaining(phase.seconds);
    deadlineRef.current = Date.now() + phase.seconds * 1000;
    setStatus(phase.title + (phase.round ? ` · Tour ${phase.round}` : ""));

    if (liveActivityIdRef.current) void updateActivityForPhase(phase, index).catch(() => {});

    playPhaseVoice(phase);
  }

  function syncTimerToNow() {
    if (!running || paused || !workoutStartedAtRef.current || !phasesRef.current.length) return;
    const now = Date.now();
    const sessionElapsed = Math.max(0, Math.floor((now - workoutStartedAtRef.current - pausedDurationRef.current) / 1000));
    const timelineElapsed = Math.max(0, Math.floor((now - workoutStartedAtRef.current - pausedDurationRef.current + timelineOffsetRef.current) / 1000));
    setElapsedSeconds(sessionElapsed);

    let cumulative = 0;
    let targetIndex = phasesRef.current.length - 1;
    let phaseElapsed = 0;
    for (let i = 0; i < phasesRef.current.length; i++) {
      const duration = phasesRef.current[i].seconds;
      if (timelineElapsed < cumulative + duration) {
        targetIndex = i;
        phaseElapsed = timelineElapsed - cumulative;
        break;
      }
      cumulative += duration;
    }

    const completedDuration = phasesRef.current.slice(0, targetIndex).reduce((sum, p) => sum + p.seconds, 0);
    const newRemaining = Math.max(0, phasesRef.current[targetIndex].seconds - phaseElapsed);
    if (targetIndex !== phaseIndexRef.current) {
      const previousIndex = phaseIndexRef.current;
      const previousStartedAt = phaseStartedAtRef.current;
      if (previousStartedAt != null && targetIndex > previousIndex) {
        const previousCompletedDuration = phasesRef.current.slice(0, previousIndex + 1).reduce((sum, phase) => sum + phase.seconds, 0);
        const previousEndAt = workoutStartedAtRef.current + previousCompletedDuration * 1000 + pausedDurationRef.current - timelineOffsetRef.current;
        phaseSegmentsRef.current.push({ index: previousIndex, startAt: previousStartedAt, endAt: Math.max(previousStartedAt, previousEndAt) });
      }
      phaseStartedAtRef.current = now - phaseElapsed * 1000;
      // The app may have slept through multiple intervals: jump to the phase that
      // actually corresponds to elapsed wall time instead of replaying missed phases.
      phaseIndexRef.current = targetIndex;
      setPhaseIndex(targetIndex);
      setStatus(phasesRef.current[targetIndex].title);
      const phase = phasesRef.current[targetIndex];
      if (liveActivityIdRef.current) void updateActivityForPhase(phase, targetIndex).catch(() => {});
      playPhaseVoice(phase);
    }
    const endAt = (workoutStartedAtRef.current ?? now) + (completedDuration + phasesRef.current[targetIndex].seconds) * 1000 + pausedDurationRef.current - timelineOffsetRef.current;
    deadlineRef.current = endAt;
    remainingRef.current = newRemaining;
    setRemaining(newRemaining);

    if (timelineElapsed >= phasesRef.current.reduce((sum, p) => sum + p.seconds, 0)) {
      void finishWorkout();
    }
  }

  useEffect(() => {
    if (!running || paused) return;
    const id = setInterval(syncTimerToNow, 250);
    return () => clearInterval(id);
  }, [running, paused]);

  async function restoreLiveActivity() {
    if (Platform.OS !== "ios" || !isSupported || !areActivitiesEnabled() || !running || paused || finishedRef.current) return;
    if (liveActivityRestoreInFlightRef.current) return;
    liveActivityRestoreInFlightRef.current = true;
    try {
      syncTimerToNow();
      const phase = phasesRef.current[phaseIndexRef.current];
      if (!phase || finishedRef.current) return;

      let savedId = liveActivityIdRef.current;
      if (!savedId) savedId = await AsyncStorage.getItem(LIVE_ACTIVITY_ID_KEY);
      if (savedId) {
        const activityState = await getLiveActivityState(savedId).catch(() => "unknown" as const);
        if (activityState === "active" || activityState === "stale" || activityState === "pending") {
          liveActivityIdRef.current = savedId;
          await updateActivityForPhase({ ...phase, seconds: remainingRef.current }, phaseIndexRef.current).catch(() => {});
          return;
        }
      }

      // iOS reports a user-swiped Live Activity as dismissed. Create a fresh card
      // for the current phase without restarting the workout timer.
      const activity = await startLiveActivity({
        attributes: { name: selected?.name ?? "Maria Run" },
        state: {
          title: phaseLabel(phase),
          subtitle: phase.round ? `Tour ${phase.round} / ${selected?.rounds ?? "—"}` : "Maria Run",
          body: phase.kind === "work" ? "Effort intense" : phase.kind === "rest" ? "Récupération" : phase.title,
          status: phaseStatus(phase),
          date: Date.now() + remainingRef.current * 1000,
          progress: phasesRef.current.length > 0
            ? phasesRef.current.slice(0, phaseIndexRef.current).reduce((sum, item) => sum + item.seconds, 0) /
              phasesRef.current.reduce((sum, item) => sum + item.seconds, 0)
            : 0,
          imageName: "figure.run",
          tintColorHex: phaseColor(phase),
          leading: phase.round ? `${phase.round}/${selected?.rounds ?? ""}` : "MARIA",
          trailing: phase.kind === "work" ? "GO" : phase.kind === "rest" ? "REPOS" : "RUN",
        },
      });
      liveActivityIdRef.current = activity.id;
      await AsyncStorage.setItem(LIVE_ACTIVITY_ID_KEY, activity.id);
    } catch {
      setStatus("Séance en cours · impossible de restaurer l’activité en direct.");
    } finally {
      liveActivityRestoreInFlightRef.current = false;
    }
  }

  useEffect(() => {
    const sub = AppState.addEventListener("change", state => {
      if (state === "active") {
        syncTimerToNow();
        void restoreLiveActivity();
      }
    });
    return () => sub.remove();
  }, [running, paused]);

  useEffect(() => {
    if (!running || paused) return;
    const id = setInterval(() => {
      readGpsDistance().then(({ distance }) => setDistanceMeters(distance)).catch(() => {});
    }, 3000);
    return () => clearInterval(id);
  }, [running, paused]);

  async function pauseWorkout() {
    if (!running) return;
    if (!paused) {
      syncTimerToNow();
      if (finishedRef.current) return;
      const pauseRemaining = deadlineRef.current
        ? Math.max(0, Math.ceil((deadlineRef.current - Date.now()) / 1000))
        : remainingRef.current;
      remainingRef.current = pauseRemaining;
      setRemaining(pauseRemaining);
      setPaused(true);
      pauseStartedAtRef.current = Date.now();
      await Notifications.cancelAllScheduledNotificationsAsync();
      await Notifications.dismissAllNotificationsAsync().catch(() => {});
      goVoice.pause();
      recoveryVoice.pause();
      await stopGps();
      setStatus("Séance en pause");
      if (liveActivityIdRef.current) {
        await updateLiveActivity(liveActivityIdRef.current, {
          state: { title: "PAUSE", subtitle: "Maria Run", body: "Séance en pause", status: "PAUSE", tintColorHex: "#A995D8" },
        }).catch(() => {});
      }
    } else {
      const pauseStarted = pauseStartedAtRef.current;
      if (pauseStarted) {
        const resumedAt = Date.now();
        pausedDurationRef.current += resumedAt - pauseStarted;
        pauseWindowsRef.current.push({ startAt: pauseStarted, endAt: resumedAt });
      }
      pauseStartedAtRef.current = null;
      await startGps(false).catch(() => setGpsStatus("GPS à relancer dans les réglages"));
      const phase = phasesRef.current[phaseIndexRef.current];
      const resumeRemaining = remainingRef.current;
      deadlineRef.current = Date.now() + resumeRemaining * 1000;
      if (phase) {
        const future = [{ ...phase, seconds: resumeRemaining }, ...phasesRef.current.slice(phaseIndexRef.current + 1)];
        await scheduleCues(future, deadlineRef.current);
        if (liveActivityIdRef.current) await updateActivityForPhase({ ...phase, seconds: resumeRemaining }, phaseIndexRef.current).catch(() => {});
      }
      setStatus("On reprend !");
      setPaused(false);
    }
  }

  async function previousPhase() {
    if (!running || paused || phaseIndexRef.current <= 0) return;
    syncTimerToNow();
    if (finishedRef.current) return;
    const now = Date.now();
    const currentPhase = phasesRef.current[phaseIndexRef.current];
    if (currentPhase && phaseStartedAtRef.current != null) phaseSegmentsRef.current.push({ index: phaseIndexRef.current, startAt: phaseStartedAtRef.current, endAt: now });
    const currentElapsed = Math.max(0, currentPhase.seconds - remainingRef.current);
    timelineOffsetRef.current -= (currentElapsed + phasesRef.current[phaseIndexRef.current - 1].seconds) * 1000;
    await Notifications.cancelAllScheduledNotificationsAsync();
    const previousIndex = phaseIndexRef.current - 1;
    beginPhase(previousIndex);
    await scheduleCues(phasesRef.current.slice(previousIndex), deadlineRef.current ?? Date.now()).catch(() => {});
  }

  async function skipPhase() {
    if (!running || paused) return;
    syncTimerToNow();
    if (finishedRef.current) return;
    const now = Date.now();
    const currentPhase = phasesRef.current[phaseIndexRef.current];
    if (currentPhase && phaseStartedAtRef.current != null) {
      phaseSegmentsRef.current.push({ index: phaseIndexRef.current, startAt: phaseStartedAtRef.current, endAt: now });
      phaseStartedAtRef.current = null;
    }
    const remainingMs = Math.max(0, (deadlineRef.current ?? now) - now);
    timelineOffsetRef.current += remainingMs;
    const nextIndex = phaseIndexRef.current + 1;
    if (nextIndex >= phasesRef.current.length) {
      await finishWorkout();
      return;
    }
    await Notifications.cancelAllScheduledNotificationsAsync();
    beginPhase(nextIndex);
    const future = phasesRef.current.slice(nextIndex);
    await scheduleCues(future, deadlineRef.current ?? Date.now()).catch(() => setStatus("Étape suivante lancée ; alertes indisponibles."));
  }

  async function finishWorkout() {
    if (finishedRef.current) return;
    finishedRef.current = true;
    const now = Date.now();
    const startedAt = workoutStartedAtRef.current;
    const activeElapsed = startedAt
      ? Math.max(0, Math.floor((now - startedAt - pausedDurationRef.current - (pauseStartedAtRef.current ? now - pauseStartedAtRef.current : 0)) / 1000))
      : 0;
    const pauseWindows = [...pauseWindowsRef.current, ...(pauseStartedAtRef.current ? [{ startAt: pauseStartedAtRef.current, endAt: now }] : [])];

    setRunning(false);
    setPaused(false);
    deadlineRef.current = null;
    await Notifications.cancelAllScheduledNotificationsAsync();
    await Notifications.dismissAllNotificationsAsync().catch(() => {});
    goVoice.pause();
    recoveryVoice.pause();
    if (liveActivityIdRef.current) {
      await endLiveActivity(liveActivityIdRef.current, {
        state: { title: "BRAVO MARIA !", subtitle: "Séance terminée ♡", status: "TERMINÉ", progress: 1, tintColorHex: "#E77DA8" },
        dismissalPolicy: "default",
      }).catch(() => {});
      liveActivityIdRef.current = null;
    }
    await AsyncStorage.removeItem(LIVE_ACTIVITY_ID_KEY).catch(() => {});

    // Stop both the foreground watcher and the background task before reading
    // the final GPS samples, so no subscription survives a completed workout.
    await stopGps().catch(() => {});
    const { points, distance } = await readGpsDistance().catch(() => ({ points: [] as GpsPoint[], distance: 0 }));
    setDistanceMeters(distance);
    setElapsedSeconds(activeElapsed);
    setGpsStatus("Séance terminée");
    const pace = distance >= 50 && activeElapsed > 0 ? activeElapsed / (distance / 1000) : null;
    if (phaseStartedAtRef.current != null) {
      phaseSegmentsRef.current.push({ index: phaseIndexRef.current, startAt: phaseStartedAtRef.current, endAt: now });
      phaseStartedAtRef.current = null;
    }
    const phaseMetrics = phaseSegmentsRef.current.map(segment => {
      const phase = phasesRef.current[segment.index];
      const samples = points.filter(point => point.timestamp >= segment.startAt && point.timestamp <= segment.endAt && !pauseWindows.some(pause => point.timestamp >= pause.startAt && point.timestamp <= pause.endAt));
      let phaseDistance = 0;
      const speeds: number[] = [];
      for (let i = 1; i < samples.length; i++) {
        const seconds = (samples[i].timestamp - samples[i - 1].timestamp) / 1000;
        const meters = distanceBetween(samples[i - 1], samples[i]);
        if (seconds <= 0 || seconds > 5 || meters < 1) continue;
        const speed = meters / seconds;
        if (speed > 0.5 && speed <= 12) { phaseDistance += meters; speeds.push(speed * 3.6); }
      }
      const pausedMs = pauseWindows.reduce((sum, pause) => sum + Math.max(0, Math.min(segment.endAt, pause.endAt) - Math.max(segment.startAt, pause.startAt)), 0);
      const durationSeconds = Math.max(0, (segment.endAt - segment.startAt - pausedMs) / 1000);
      return { title: phase?.title ?? "Phase", kind: phase?.kind ?? "work", round: phase?.round, durationSeconds: Math.round(durationSeconds), distanceMeters: Math.round(phaseDistance), averageSpeedKmh: samples.length >= 3 && durationSeconds >= 8 ? phaseDistance / durationSeconds * 3.6 : null, maxSpeedKmh: speeds.length >= 3 ? Math.max(...speeds.slice(0, -2).map((_, index) => (speeds[index] + speeds[index + 1] + speeds[index + 2]) / 3)) : null, gpsSamples: samples.length };
    });
    const item: HistoryItem = {
      date: new Date().toISOString(),
      program: selected?.name ?? "Séance",
      durationSeconds: activeElapsed,
      distanceMeters: Math.round(distance),
      averagePaceSecondsPerKm: pace == null ? null : Math.round(pace),
      averageSpeedKmh: distance >= 50 && activeElapsed > 0 ? distance / activeElapsed * 3.6 : null,
      maxSpeedKmh: (() => { const valid = phaseMetrics.flatMap(metric => metric.maxSpeedKmh == null ? [] : [metric.maxSpeedKmh]); return valid.length ? Math.max(...valid) : null; })(),
      phaseMetrics,
    };
    const old: HistoryItem[] = JSON.parse((await AsyncStorage.getItem(HISTORY_KEY)) || "[]");
    old.unshift(item);
    await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(old));
    setHistory(old);
    setHistoryCount(old.length);
    // Raw GPS samples are only needed to calculate this workout. Keep the
    // aggregated history, then remove precise coordinates from local storage.
    await AsyncStorage.removeItem(GPS_SESSION_KEY).catch(() => {});
    setGpsSampleCount(0);
    setLiveSpeedKmh(null);
    setStatus("Bravo Maria, séance terminée ♡");
  }

  const current = phasesRef.current[phaseIndex];
  const clock = `${Math.floor(remaining / 60).toString().padStart(2, "0")}:${(remaining % 60).toString().padStart(2, "0")}`;
  const paceText = distanceMeters >= 50 && elapsedSeconds > 0
    ? formatPace(elapsedSeconds / (distanceMeters / 1000))
    : "—";

  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.screen}>
        <ScrollView contentContainerStyle={styles.container}>
          <Text style={styles.brand}>maria<Text style={{ color: "#E77DA8" }}>run</Text> ✿</Text>
          <Text style={styles.subtitle}>TON RYTHME, TA COURSE</Text>

          {activeTab === "home" && <>
            <View style={styles.hero}><Text style={styles.heroSmall}>BIENVENUE MARIA</Text><Text style={styles.heroTitle}>Chaque foulée{"\n"}te fait avancer.</Text><Text style={styles.heroCopy}>Ton espace running, pensé rien que pour toi ♡</Text></View>
            <Text style={styles.heading}>Ton espace running</Text>
            <View style={styles.card}>
              <Text style={styles.programName}>Prête pour ta prochaine séance ?</Text>
              <Text style={styles.muted}>{programs.length} programme(s) · {history.length} séance(s) enregistrée(s)</Text>
              <Action title="Créer ou choisir un programme" onPress={() => setActiveTab("programs")} />
              <Action title="Démarrer une séance" secondary disabled={!selected} onPress={() => setActiveTab("run")} />
            </View>
            <Text style={styles.heading}>Dernière séance</Text>
            {history[0] ? <View style={styles.card}>
              <Text style={styles.programName}>{history[0].program}</Text>
              <Text style={styles.muted}>{formatDate(history[0].date)} · {formatDuration(history[0].durationSeconds)}</Text>
              <View style={styles.statsRow}>
                <View style={styles.stat}><Text style={styles.statValue}>{(history[0].distanceMeters / 1000).toFixed(2)} km</Text><Text style={styles.muted}>Distance</Text></View>
                <View style={styles.stat}><Text style={styles.statValue}>{history[0].averageSpeedKmh != null ? history[0].averageSpeedKmh.toFixed(1) : "—"}</Text><Text style={styles.muted}>km/h moy.</Text></View>
                <View style={styles.stat}><Text style={styles.statValue}>{history[0].maxSpeedKmh != null ? history[0].maxSpeedKmh.toFixed(1) : "—"}</Text><Text style={styles.muted}>km/h max.</Text></View>
              </View>
              <Action title="Voir mes statistiques" secondary onPress={() => setActiveTab("stats")} />
            </View> : <Text style={styles.muted}>Tes premières performances apparaîtront ici.</Text>}
          </>}

          {activeTab === "programs" && <>
            <Text style={styles.heading}>Créer un fractionné</Text>
            <View style={styles.card}>
              <Field label="Nom du programme" value={name} onChange={setName} />
              <View style={styles.row}>
                <Field label="Échauffement (min)" value={warm} onChange={setWarm} numeric />
                <Field label="Effort (sec)" value={work} onChange={setWork} numeric />
              </View>
              <View style={styles.row}>
                <Field label="Récupération (sec)" value={rest} onChange={setRest} numeric />
                <Field label="Nombre de tours" value={rounds} onChange={setRounds} numeric />
              </View>
              <Field label="Retour au calme (min)" value={cool} onChange={setCool} numeric />
              <Action title="Enregistrer le programme" onPress={saveProgram} />
            </View>
            <Text style={styles.heading}>Mes programmes</Text>
            {programs.length === 0 ? <Text style={styles.muted}>Crée ton premier entraînement juste au-dessus.</Text> :
              programs.map(p => <TouchableOpacity key={p.id} style={[styles.program, selected?.id === p.id && styles.selected]} onPress={() => setSelected(p)}>
                <View style={{ flex: 1 }}><Text style={styles.programName}>{p.name}</Text><Text style={styles.muted}>{p.rounds} tours · {p.work}s effort / {p.rest}s récup</Text></View><Text style={styles.pick}>{selected?.id === p.id ? "CHOISI ✓" : "CHOISIR"}</Text>
              </TouchableOpacity>)}
            {selected && <View style={styles.card}><Text style={styles.programName}>Programme sélectionné</Text><Text style={styles.muted}>{selected.name}</Text><Action title="Aller à la course" onPress={() => setActiveTab("run")} /></View>}
          </>}

          {activeTab === "run" && <>
            <Text style={styles.heading}>Séance en cours</Text>
            <View style={styles.card}>
              <Text style={styles.phase}>{current?.title ?? status}</Text>
              <Text style={styles.clock}>{running ? clock : "00:00"}</Text>
              <Text style={styles.muted}>{current?.round ? `Tour ${current.round} / ${selected?.rounds ?? "—"}` : status}</Text>
              {!running ? <Action title={selected ? "Démarrer ma séance" : "Choisis un programme"} disabled={!selected} onPress={startWorkout} /> :
                <>
                  <View style={styles.row}><Action title="Précédent" secondary disabled={paused || phaseIndex <= 0} onPress={previousPhase} /><Action title={paused ? "Reprendre" : "Pause"} onPress={pauseWorkout} /><Action title="Passer" secondary disabled={paused} onPress={skipPhase} /></View>
                  <Action title="Terminer la séance" secondary onPress={() => Alert.alert("Terminer la séance ?", "Ta séance et les données déjà collectées seront enregistrées.", [{ text: "Continuer", style: "cancel" }, { text: "Terminer", style: "destructive", onPress: () => void finishWorkout() }])} />
                </>}
            </View>
            <View style={styles.card}>
              <Text style={styles.programName}>Suivi de la séance</Text>
              <View style={styles.statsRow}>
                <View style={styles.stat}><Text style={styles.statValue}>{(distanceMeters / 1000).toFixed(2)} km</Text><Text style={styles.muted}>Distance</Text></View>
                <View style={styles.stat}><Text style={styles.statValue}>{liveSpeedKmh != null ? formatPace(3600 / liveSpeedKmh) : paceText}/km</Text><Text style={styles.muted}>Allure {liveSpeedKmh != null ? "instantanée" : "moyenne"}</Text></View>
                <View style={styles.stat}><Text style={styles.statValue}>{liveSpeedKmh != null ? liveSpeedKmh.toFixed(1) : "—"}</Text><Text style={styles.muted}>km/h</Text></View>
                <View style={styles.stat}><Text style={styles.statValue}>{formatDuration(elapsedSeconds)}</Text><Text style={styles.muted}>Temps actif</Text></View>
              </View>
            </View>
            {!selected && <View style={styles.card}><Text style={styles.muted}>Choisis d'abord un programme.</Text><Action title="Voir les programmes" onPress={() => setActiveTab("programs")} /></View>}
          </>}

          {activeTab === "stats" && <>
            <Text style={styles.heading}>Tes statistiques</Text>
            {(() => {
              const totalDistance = history.reduce((sum, item) => sum + item.distanceMeters, 0);
              const totalDuration = history.reduce((sum, item) => sum + item.durationSeconds, 0);
              const pacedSessions = history.filter(item => item.averagePaceSecondsPerKm != null && item.distanceMeters >= 100);
              const averagePace = pacedSessions.length
                ? pacedSessions.reduce((sum, item) => sum + (item.averagePaceSecondsPerKm ?? 0), 0) / pacedSessions.length
                : null;
              const bestPace = pacedSessions.length
                ? Math.min(...pacedSessions.map(item => item.averagePaceSecondsPerKm ?? Infinity))
                : null;
              const weeks = Array.from({ length: 6 }, (_, index) => {
                const weekStart = new Date();
                weekStart.setHours(0, 0, 0, 0);
                weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7) - (5 - index) * 7);
                const weekEnd = new Date(weekStart);
                weekEnd.setDate(weekEnd.getDate() + 7);
                const distance = history.filter(item => {
                  const date = new Date(item.date);
                  return date >= weekStart && date < weekEnd;
                }).reduce((sum, item) => sum + item.distanceMeters, 0);
                return { label: weekStart.toLocaleDateString("fr-FR", { day: "2-digit", month: "short" }).replace(".", ""), distance };
              });
              const maxWeek = Math.max(1, ...weeks.map(week => week.distance));
              return <>
                <View style={styles.card}>
                  <Text style={styles.programName}>Vue d'ensemble</Text>
                  <View style={styles.statsGrid}>
                    <View style={styles.analyticsMetric}><Text style={styles.analyticsValue}>{history.length}</Text><Text style={styles.analyticsLabel}>Séances</Text></View>
                    <View style={styles.analyticsMetric}><Text style={styles.analyticsValue}>{(totalDistance / 1000).toFixed(1)} km</Text><Text style={styles.analyticsLabel}>Distance totale</Text></View>
                    <View style={styles.analyticsMetric}><Text style={styles.analyticsValue}>{formatDuration(totalDuration)}</Text><Text style={styles.analyticsLabel}>Temps de course</Text></View>
                    <View style={styles.analyticsMetric}><Text style={styles.analyticsValue}>{averagePace != null ? formatPace(averagePace) : "—"}</Text><Text style={styles.analyticsLabel}>Allure moyenne /km</Text></View>
                  </View>
                  <View style={styles.analyticsDivider} />
                  <View style={styles.statsRow}>
                    <View style={styles.stat}><Text style={styles.statValue}>{bestPace != null ? formatPace(bestPace) : "—"}</Text><Text style={styles.muted}>Meilleure allure moyenne</Text></View>
                    <View style={styles.stat}><Text style={styles.statValue}>{history.filter(item => item.distanceMeters > 0).length}</Text><Text style={styles.muted}>Séances avec distance</Text></View>
                  </View>
                </View>

                <View style={styles.card}>
                  <Text style={styles.programName}>Volume hebdomadaire</Text>
                  <Text style={styles.muted}>Distance parcourue · 6 dernières semaines</Text>
                  <View style={styles.weekChart}>
                    {weeks.map((week, index) => <View key={week.label + index} style={styles.weekColumn}>
                      <Text style={styles.weekValue}>{week.distance > 0 ? (week.distance / 1000).toFixed(1) : "—"}</Text>
                      <View style={styles.weekTrack}>
                        <View style={[styles.weekBar, { height: Math.max(4, (week.distance / maxWeek) * 104), opacity: week.distance > 0 ? 1 : 0.22 }]} />
                      </View>
                      <Text style={styles.weekLabel}>{week.label}</Text>
                    </View>)}
                  </View>
                </View>

                <Text style={styles.heading}>Historique des séances</Text>
                {history.length === 0 ? <Text style={styles.muted}>Tes séances apparaîtront ici.</Text> : history.map((item, index) => {
                  const itemKey = item.date + "-" + index;
                  const expanded = expandedHistory === itemKey;
                  const validPhases = (item.phaseMetrics ?? []).filter(metric => metric.kind === "work" && metric.averageSpeedKmh != null && metric.distanceMeters >= 5);
                  return <View key={itemKey} style={styles.card}>
                    <TouchableOpacity activeOpacity={0.8} onPress={() => setExpandedHistory(expanded ? null : itemKey)}>
                      <View style={styles.historyTopRow}>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.programName}>{item.program}</Text>
                          <Text style={styles.muted}>{formatDate(item.date)} · {formatDuration(item.durationSeconds)}</Text>
                        </View>
                        <Text style={styles.historyChevron}>{expanded ? "−" : "+"}</Text>
                      </View>
                      <View style={styles.statsRow}>
                        <View style={styles.stat}><Text style={styles.statValue}>{(item.distanceMeters / 1000).toFixed(2)} km</Text><Text style={styles.muted}>Distance</Text></View>
                        <View style={styles.stat}><Text style={styles.statValue}>{item.averagePaceSecondsPerKm != null ? formatPace(item.averagePaceSecondsPerKm) : "—"}</Text><Text style={styles.muted}>Allure /km</Text></View>
                        <View style={styles.stat}><Text style={styles.statValue}>{formatDuration(item.durationSeconds)}</Text><Text style={styles.muted}>Durée</Text></View>
                      </View>
                    </TouchableOpacity>
                    {expanded && <>
                      <View style={styles.analyticsDivider} />
                      <Text style={styles.historyHeading}>Détail des phases</Text>
                      {(item.phaseMetrics ?? []).length === 0 ? <Text style={styles.muted}>Aucun détail de phase disponible pour cette séance.</Text> :
                        (item.phaseMetrics ?? []).map((metric, phaseIndex) => {
                          const pace = metric.averageSpeedKmh != null && metric.averageSpeedKmh > 0
                            ? formatPace(3600 / metric.averageSpeedKmh)
                            : "—";
                          const isEffort = metric.kind === "work";
                          return <View key={phaseIndex} style={styles.phaseAnalyticsRow}>
                            <View style={[styles.phaseDot, { backgroundColor: isEffort ? "#E77DA8" : "#A995D8" }]} />
                            <View style={{ flex: 1 }}>
                              <Text style={styles.historyName}>{metric.title}{metric.round ? " · Tour " + metric.round : ""}</Text>
                              <Text style={styles.muted}>{formatDuration(metric.durationSeconds)} · {(metric.distanceMeters / 1000).toFixed(2)} km</Text>
                            </View>
                            <View style={styles.phasePace}>
                              <Text style={styles.phasePaceValue}>{pace}</Text>
                              <Text style={styles.analyticsLabel}>min/km</Text>
                            </View>
                          </View>;
                        })}
                      {validPhases.length >= 2 && <>
                        <Text style={styles.historyHeading}>Comparaison des efforts</Text>
                        {validPhases.map((metric, phaseIndex) => {
                          const fastest = Math.max(...validPhases.map(phase => phase.averageSpeedKmh ?? 0));
                          const ratio = fastest > 0 ? (metric.averageSpeedKmh ?? 0) / fastest : 0;
                          return <View key={phaseIndex} style={styles.effortBarRow}>
                            <Text style={styles.effortBarLabel}>#{metric.round ?? phaseIndex + 1}</Text>
                            <View style={styles.effortBarTrack}><View style={[styles.effortBarFill, { width: Math.max(3, ratio * 100) + "%" }]} /></View>
                            <Text style={styles.effortBarValue}>{formatPace(3600 / (metric.averageSpeedKmh ?? 1))}</Text>
                          </View>;
                        })}
                      </>}
                    </>}
                  </View>;
                })}
              </>;
            })()}
          </>}

          {activeTab === "profile" && <>
            <Text style={styles.heading}>Profil & paramètres</Text>
            <View style={styles.card}>
              <Text style={styles.programName}>Maria Run</Text>
              <Text style={styles.muted}>Ton rythme, ta course ♡</Text>
              <Text style={styles.note}>Les programmes et l'historique sont conservés localement sur cet iPhone. Les anciennes séances restent compatibles ; leurs détails GPS ne peuvent pas être reconstruits rétroactivement.</Text>
            </View>
            <View style={styles.card}>
              <Text style={styles.programName}>Confidentialité</Text>
              <Text style={styles.muted}>Les programmes, statistiques et données GPS de la séance en cours sont enregistrés sur ton appareil. Maria Run ne propose pas de compte ni de synchronisation vers un serveur Maria Run.</Text>
              <Text style={styles.note}>Pour consulter la politique complète, contacte-nous ou ouvre le document public.</Text>
              <Action title="Lire la politique de confidentialité" secondary onPress={() => Linking.openURL("https://raw.githubusercontent.com/Joranlt/maria-run/feat/analytics-v3/PRIVACY_POLICY.md").catch(() => {})} />
              <Action title="Contacter la confidentialité" secondary onPress={() => Linking.openURL("mailto:laot.joran@gmail.com?subject=Maria%20Run%20-%20Confidentialit%C3%A9").catch(() => {})} />
            </View>
          </>}
        </ScrollView>
        <View style={styles.tabBar}>
          {([["home", "Accueil", "⌂"], ["programs", "Programmes", "▤"], ["run", "Course", "▶"], ["stats", "Stats", "▥"], ["profile", "Profil", "♡"]] as const).map(([key, label, glyph]) =>
            <TouchableOpacity key={key} style={styles.tabButton} onPress={() => setActiveTab(key)}>
              <Text style={[styles.tabGlyph, activeTab === key && styles.tabActive]}>{glyph}</Text>
              <Text style={[styles.tabLabel, activeTab === key && styles.tabActive]}>{label}</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    </SafeAreaView>
  );
}
function distanceBetween(a: Pick<GpsPoint, "latitude" | "longitude">, b: Pick<GpsPoint, "latitude" | "longitude">) {
  const toRad = (degrees: number) => degrees * Math.PI / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function getPerformanceInsight(item: HistoryItem) {
  const efforts = (item.phaseMetrics ?? []).filter(metric => metric.kind === "work" && metric.averageSpeedKmh != null);
  if (efforts.length < 3) return "Pas assez de mesures GPS fiables pour analyser la régularité de tes efforts. Garde le GPS activé et laisse quelques secondes entre chaque transition.";
  const midpoint = Math.ceil(efforts.length / 2);
  const firstHalf = efforts.slice(0, midpoint).reduce((sum, metric) => sum + (metric.averageSpeedKmh ?? 0), 0) / midpoint;
  const second = efforts.slice(midpoint);
  const secondHalf = second.reduce((sum, metric) => sum + (metric.averageSpeedKmh ?? 0), 0) / second.length;
  const change = ((secondHalf - firstHalf) / firstHalf) * 100;
  if (change <= -8) return "Tes dernières répétitions ralentissent nettement. Essaie de partir un peu moins vite pour conserver une intensité plus régulière.";
  if (change >= 8) return "Tu as accéléré sur la deuxième moitié : belle montée en puissance. Vérifie que tu gardes une récupération suffisante.";
  return "Tes efforts sont plutôt réguliers sur l'ensemble de la séance. Essaie de conserver cette constance sur ton prochain entraînement.";
}

function formatPace(secondsPerKm: number) {
  if (!Number.isFinite(secondsPerKm) || secondsPerKm <= 0) return "—";
  const total = Math.round(secondsPerKm);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function formatDuration(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60).toString().padStart(2, "0")}:${(safe % 60).toString().padStart(2, "0")}`;
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Date inconnue" : date.toLocaleDateString("fr-FR", { day: "2-digit", month: "short", year: "numeric" });
}

function Field({ label, value, onChange, numeric = false }: { label: string; value: string; onChange: (v: string) => void; numeric?: boolean }) {
  return <View style={{ flex: 1, marginBottom: 12 }}><Text style={styles.label}>{label}</Text><TextInput value={value} onChangeText={onChange} keyboardType={numeric ? "number-pad" : "default"} style={styles.input} /></View>;
}
function Action({ title, onPress, secondary = false, disabled = false }: { title: string; onPress: () => void; secondary?: boolean; disabled?: boolean }) {
  return <TouchableOpacity disabled={disabled} onPress={onPress} style={[styles.button, secondary && styles.buttonSecondary, disabled && { opacity: .4 }]}><Text style={[styles.buttonText, secondary && { color: "#A64E78" }]}>{title}</Text></TouchableOpacity>;
}
const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: "#FFF9FC" }, screen: { flex: 1 }, container: { padding: 20, paddingBottom: 28 },
  tabBar: { flexDirection: "row", backgroundColor: "#FFFFFF", borderTopWidth: 1, borderTopColor: "#F0DCE6", paddingTop: 8, paddingBottom: 8 },
  tabButton: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 3 }, tabGlyph: { fontSize: 19, color: "#948694" }, tabLabel: { fontSize: 9, color: "#948694", fontWeight: "700", marginTop: 2 }, tabActive: { color: "#C25E8A" },
  brand: { fontSize: 30, fontWeight: "900", letterSpacing: -1, color: "#30283A" }, subtitle: { fontSize: 10, letterSpacing: 2, color: "#948694", marginTop: 1, marginBottom: 18 },
  hero: { backgroundColor: "#E991B4", borderRadius: 24, padding: 22, marginBottom: 24 },
  heroSmall: { fontSize: 11, color: "#FFF", fontWeight: "800", letterSpacing: 1.5 }, heroTitle: { fontSize: 30, lineHeight: 34, color: "#FFF", fontWeight: "900", marginVertical: 10 }, heroCopy: { color: "#FFF", fontSize: 13 },
  heading: { fontSize: 19, fontWeight: "900", color: "#30283A", marginTop: 12, marginBottom: 12 },
  card: { backgroundColor: "#FFF", borderColor: "#F0DCE6", borderWidth: 1, borderRadius: 20, padding: 16, marginBottom: 12 },
  row: { flexDirection: "row", gap: 10 }, label: { fontSize: 11, color: "#8A8190", fontWeight: "800", marginBottom: 6 },
  input: { backgroundColor: "#FFFAFC", borderColor: "#F0DCE6", borderWidth: 1, borderRadius: 11, padding: 11, color: "#30283A", fontSize: 15 },
  button: { backgroundColor: "#E77DA8", borderRadius: 13, padding: 14, alignItems: "center", justifyContent: "center", flex: 1, marginTop: 6 },
  buttonSecondary: { backgroundColor: "#F9EAF1" }, buttonText: { color: "#FFF", fontWeight: "900" },
  program: { backgroundColor: "#FFF", borderWidth: 1, borderColor: "#F0DCE6", borderRadius: 15, padding: 14, marginBottom: 9, flexDirection: "row", alignItems: "center" },
  selected: { borderColor: "#E77DA8", backgroundColor: "#FFF5F9" }, programName: { fontSize: 15, fontWeight: "900", color: "#30283A" }, pick: { fontSize: 10, color: "#C25E8A", fontWeight: "900" },
  muted: { fontSize: 12, color: "#8A8190", marginTop: 5 }, phase: { fontSize: 13, color: "#C25E8A", fontWeight: "900", letterSpacing: 1, textAlign: "center", textTransform: "uppercase" },
  clock: { fontSize: 64, fontWeight: "900", letterSpacing: -3, textAlign: "center", color: "#30283A", marginVertical: 6 },
  note: { fontSize: 11, color: "#A18E9B", lineHeight: 16, marginTop: 12 },
  statsRow: { flexDirection: "row", justifyContent: "space-between", marginTop: 14, marginBottom: 8, gap: 8 },
  stat: { flex: 1, alignItems: "center" }, statValue: { fontSize: 15, fontWeight: "900", color: "#30283A" },
  historyList: { marginTop: 12, borderTopWidth: 1, borderTopColor: "#F0DCE6", paddingTop: 10 },
  historyHeading: { fontSize: 12, fontWeight: "900", color: "#30283A", marginBottom: 8 },
  historyItem: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: "#F7EAF0" },
  historyName: { fontSize: 13, fontWeight: "800", color: "#30283A" },
  statsGrid: { flexDirection: "row", flexWrap: "wrap", marginTop: 16, rowGap: 18 },
  analyticsMetric: { width: "50%", paddingRight: 8 },
  analyticsValue: { fontSize: 24, fontWeight: "900", color: "#30283A", letterSpacing: -0.5 },
  analyticsLabel: { fontSize: 10, color: "#948694", fontWeight: "700", marginTop: 4 },
  analyticsDivider: { height: 1, backgroundColor: "#F0DCE6", marginVertical: 14 },
  weekChart: { height: 160, flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", marginTop: 18 },
  weekColumn: { flex: 1, alignItems: "center", justifyContent: "flex-end", height: "100%" },
  weekValue: { fontSize: 9, color: "#8A8190", marginBottom: 5 },
  weekTrack: { height: 108, width: 22, justifyContent: "flex-end", backgroundColor: "#FBF2F7", borderRadius: 8, overflow: "hidden" },
  weekBar: { width: "100%", backgroundColor: "#D77AA5", borderRadius: 8, minHeight: 4 },
  weekLabel: { fontSize: 9, color: "#8A8190", marginTop: 7 },
  historyTopRow: { flexDirection: "row", alignItems: "center" },
  historyChevron: { fontSize: 25, fontWeight: "500", color: "#C25E8A", paddingHorizontal: 8 },
  phaseAnalyticsRow: { flexDirection: "row", alignItems: "center", paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: "#F7EAF0", gap: 9 },
  phaseDot: { width: 8, height: 8, borderRadius: 4 },
  phasePace: { alignItems: "flex-end", minWidth: 58 },
  phasePaceValue: { fontSize: 16, fontWeight: "900", color: "#30283A" },
  effortBarRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 9 },
  effortBarLabel: { width: 25, fontSize: 11, fontWeight: "800", color: "#8A8190" },
  effortBarTrack: { flex: 1, height: 9, borderRadius: 8, backgroundColor: "#F7EAF0", overflow: "hidden" },
  effortBarFill: { height: "100%", borderRadius: 8, backgroundColor: "#E77DA8" },
  effortBarValue: { width: 52, textAlign: "right", fontSize: 11, fontWeight: "800", color: "#30283A" },

});

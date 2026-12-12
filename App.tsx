import React, { useEffect, useMemo, useRef, useState } from "react";
import { Alert, AppState, Platform, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Notifications from "expo-notifications";
import * as Speech from "expo-speech";
import { AudioModule, setAudioModeAsync, useAudioPlayer } from "expo-audio";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import { isSupported, areActivitiesEnabled, startLiveActivity, updateLiveActivity, endLiveActivity } from "react-native-live-activity-kit";

const LOCATION_TASK = "maria-run-background-location";
const STORAGE_KEY = "maria-run-programs-v1";
const HISTORY_KEY = "maria-run-history-v1";

type Program = { id: string; name: string; warm: number; work: number; rest: number; rounds: number; cool: number };
type Phase = { title: string; seconds: number; round?: number; kind: "warm" | "work" | "rest" | "cool" };

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

// The task must be defined at module scope so iOS can restore it in the background.
TaskManager.defineTask(LOCATION_TASK, ({ data, error }) => {
  if (error) return;
  const locations = (data as any)?.locations ?? [];
  // A production version will persist filtered GPS points here.
  // This starter deliberately avoids logging or uploading location data.
  void locations;
});

Notifications.setNotificationChannelAsync?.("workout", {
  name: "Consignes de course",
  importance: Notifications.AndroidImportance.HIGH,
  sound: "default",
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
  const deadlineRef = useRef<number | null>(null);
  const phaseIndexRef = useRef(0);
  const phaseStartRef = useRef<number | null>(null);
  const phasesRef = useRef<Phase[]>([]);
  const notificationsRef = useRef<string[]>([]);
  const liveActivityIdRef = useRef<string | null>(null);
  const beep = useAudioPlayer(require("./assets/beep.wav"));

  useEffect(() => {
    (async () => {
      const saved = await AsyncStorage.getItem(STORAGE_KEY);
      if (saved) setPrograms(JSON.parse(saved));
      const hist = await AsyncStorage.getItem(HISTORY_KEY);
      if (hist) setHistoryCount(JSON.parse(hist).length);
      await Notifications.requestPermissionsAsync();
      await setAudioModeAsync({
        playsInSilentMode: true,
        shouldPlayInBackground: true,
        interruptionMode: "doNotMix",
      });
    })().catch(() => setStatus("Impossible de charger les données"));
  }, []);

  useEffect(() => {
    if (!running || paused) return;
    // Horloge unique basée sur une échéance absolue : pas de dérive et démarrage immédiat.
    const id = setInterval(() => {
      const deadline = deadlineRef.current;
      if (!deadline) return;
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemaining(left);
      if (left <= 0) {
        const next = phaseIndexRef.current + 1;
        if (next >= phasesRef.current.length) {
          void finishWorkout();
        } else {
          beginPhase(next);
        }
      }
    }, 200);
    return () => clearInterval(id);
  }, [running, paused]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", state => {
      // Recalculate from absolute timestamps on resume; never count ticks as elapsed time.
      if (state === "active" && running && !paused && deadlineRef.current) {
        setRemaining(Math.max(0, Math.ceil((deadlineRef.current - Date.now()) / 1000)));
      }
    });
    return () => sub.remove();
  }, [running, paused]);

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

  async function scheduleCues(sequence: Phase[]) {
    await Notifications.cancelAllScheduledNotificationsAsync();
    notificationsRef.current = [];
    // Chaque alerte annonce la phase qui va commencer.
    let cursor = Date.now();
    for (let i = 1; i < sequence.length; i++) {
      cursor += sequence[i - 1].seconds * 1000;
      const next = sequence[i];
      const title = next.kind === "work" ? "Go, Maria !" :
        next.kind === "rest" ? "Repos, Maria !" :
        next.kind === "cool" ? "Retour au calme, Maria !" :
        "Échauffement, Maria !";
      const body = next.round ? `Tour ${next.round} · ${next.kind === "work" ? "Effort intense" : "Récupération"}` : "Continue à ton rythme ♡";
      const customSound = next.kind === "work" ? "go-maria.wav" :
        next.kind === "rest" ? "repos-maria.wav" : "maria-transition.wav";
      const id = await Notifications.scheduleNotificationAsync({
        content: { title, body, sound: customSound },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(cursor) },
      });
      notificationsRef.current.push(id);
    }
    cursor += sequence[sequence.length - 1].seconds * 1000;
    const endId = await Notifications.scheduleNotificationAsync({
      content: { title: "Bravo Maria !", body: "Ta séance est terminée ♡", sound: "maria-transition.wav" },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(cursor) },
    });
    notificationsRef.current.push(endId);
  }

  async function startGps() {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== "granted") { setGpsStatus("Autorisation GPS refusée"); return; }
    const bg = await Location.requestBackgroundPermissionsAsync();
    if (bg.status !== "granted") { setGpsStatus("GPS en arrière-plan non autorisé"); return; }
    const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK);
    if (!started) {
      await Location.startLocationUpdatesAsync(LOCATION_TASK, {
        accuracy: Location.Accuracy.BestForNavigation,
        timeInterval: 1000,
        distanceInterval: 2,
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        foregroundService: { notificationTitle: "Maria Run", notificationBody: "Suivi GPS de ta séance en cours" },
      });
    }
    setGpsStatus("Suivi GPS autorisé");
  }

  async function startWorkout() {
    if (!selected || running) return;
    const sequence = makePhases(selected);
    if (!sequence.length) return;
    // Initialiser la première phase AVANT d'activer l'effet du chronomètre.
    phasesRef.current = sequence;
    phaseIndexRef.current = 0;
    setPaused(false);
    beginPhase(0, sequence);
    setRunning(true);
    setStatus("Séance en cours — le chronomètre est lancé.");
    liveActivityIdRef.current = null;
    if (Platform.OS === "ios" && isSupported && areActivitiesEnabled()) {
      try {
        const first = sequence[0];
        const firstTitle = first.kind === "work" ? "GO MARIA !" :
          first.kind === "rest" ? "REPOS MARIA" :
          first.kind === "warm" ? "ÉCHAUFFEMENT" : "RETOUR AU CALME";
        const activity = await startLiveActivity({
          attributes: { name: selected.name },
          state: {
            title: firstTitle,
            subtitle: first.round ? `Tour ${first.round} / ${selected.rounds}` : "Maria Run",
            body: first.kind === "work" ? "Effort intense" : first.kind === "rest" ? "Récupération" : first.title,
            status: first.kind === "work" ? "INTENSE" : first.kind === "rest" ? "RÉCUPÉRATION" : "SÉANCE",
            date: Date.now() + first.seconds * 1000,
            progress: 0,
            imageName: "figure.run",
            tintColorHex: first.kind === "work" ? "#E77DA8" : "#A995D8",
            leading: first.round ? `${first.round}/${selected.rounds}` : "MARIA",
            trailing: first.kind === "work" ? "GO" : first.kind === "rest" ? "REPOS" : "RUN"
          }
        });
        liveActivityIdRef.current = activity.id;
      } catch {
        setStatus("Séance lancée · widget écran verrouillé indisponible.");
      }
    } else if (Platform.OS === "ios") {
      setStatus("Active les Activités en direct dans les réglages iOS.");
    }
    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: "doNotMix"
    }).catch(() => {});
    await scheduleCues(sequence).catch(() => setStatus("Séance lancée ; alertes de secours indisponibles."));
    await startGps().catch(() => setGpsStatus("GPS indisponible"));
  }

  function beginPhase(index: number, sequence = phasesRef.current) {
    if (index >= sequence.length) { void finishWorkout(); return; }
    const phase = sequence[index];
    phaseIndexRef.current = index;
    setPhaseIndex(index);
    setRemaining(phase.seconds);
    phaseStartRef.current = Date.now();
    deadlineRef.current = Date.now() + phase.seconds * 1000;
    setStatus(phase.title + (phase.round ? ` · Tour ${phase.round}` : ""));
    const headline =
      phase.kind === "work" ? "GO MARIA !" :
      phase.kind === "rest" ? "REPOS MARIA" :
      phase.kind === "warm" ? "ÉCHAUFFEMENT" : "RETOUR AU CALME";
    const liveState = {
      title: headline,
      subtitle: phase.round ? `Tour ${phase.round} / ${selected?.rounds ?? "—"}` : "Maria Run",
      body: phase.kind === "work" ? "Effort intense" : phase.kind === "rest" ? "Récupération" : phase.title,
      status: phase.kind === "work" ? "INTENSE" : phase.kind === "rest" ? "RÉCUPÉRATION" : "SÉANCE",
      date: Date.now() + phase.seconds * 1000,
      progress: 0,
      imageName: "figure.run",
      tintColorHex: phase.kind === "work" ? "#E77DA8" : "#A995D8",
      leading: phase.round ? `${phase.round}/${selected?.rounds ?? ""}` : "MARIA",
      trailing: phase.kind === "work" ? "GO" : phase.kind === "rest" ? "REPOS" : "RUN"
    };
    if (liveActivityIdRef.current) {
      void updateLiveActivity(liveActivityIdRef.current, { state: liveState }).catch(() => {});
    }
    // Annonce parlée lorsque l'application est au premier plan.
    // Les notifications programmées ci-dessus restent le signal de secours écran verrouillé.
    const spokenMessage =
      phase.kind === "work" ? "Go, Maria !" :
      phase.kind === "rest" ? "Repos, Maria !" :
      phase.kind === "warm" ? "Échauffement terminé, Maria !" :
      "Retour au calme, Maria !";
    Speech.stop();
    Speech.speak(spokenMessage, {
      language: "fr-FR",
      rate: 0.95,
      pitch: 1.08,
      volume: 1.0
    });
    // Le petit bip reste en complément pour rendre la transition plus perceptible.
    try { beep.seekTo(0); beep.play(); } catch {}
  }

  function advancePhase() {
    const next = phaseIndexRef.current + 1;
    if (next >= phasesRef.current.length) { void finishWorkout(); return; }
    beginPhase(next);
  }

  async function pauseWorkout() {
    if (!running) return;
    if (!paused) {
      setPaused(true);
      await Notifications.cancelAllScheduledNotificationsAsync();
      setStatus("Séance en pause");
      if (liveActivityIdRef.current) {
        await updateLiveActivity(liveActivityIdRef.current, {
          state: { title: "PAUSE", subtitle: "Maria Run", body: "Séance en pause", status: "PAUSE", tintColorHex: "#A995D8" }
        }).catch(() => {});
      }
    } else {
      // Préparer d'abord la nouvelle échéance et les alertes, puis relancer l'horloge.
      // Ainsi, le timer ne peut pas repartir avec l'ancienne échéance.
      const current = phasesRef.current.slice(phaseIndexRef.current);
      if (current.length) {
        current[0] = { ...current[0], seconds: remaining };
        await scheduleCues(current);
      }
      deadlineRef.current = Date.now() + remaining * 1000;
      setStatus("On reprend !");
      setPaused(false);
      setRunning(true);
      const phase = phasesRef.current[phaseIndexRef.current];
      if (liveActivityIdRef.current && phase) {
        const headline = phase.kind === "work" ? "GO MARIA !" : phase.kind === "rest" ? "REPOS MARIA" : phase.title.toUpperCase();
        await updateLiveActivity(liveActivityIdRef.current, {
          state: {
            title: headline,
            subtitle: phase.round ? `Tour ${phase.round} / ${selected?.rounds ?? "—"}` : "Maria Run",
            body: phase.kind === "work" ? "Effort intense" : phase.kind === "rest" ? "Récupération" : phase.title,
            status: phase.kind === "work" ? "INTENSE" : phase.kind === "rest" ? "RÉCUPÉRATION" : "SÉANCE",
            date: Date.now() + remaining * 1000,
            progress: 0,
            imageName: "figure.run",
            tintColorHex: phase.kind === "work" ? "#E77DA8" : "#A995D8",
            leading: phase.round ? `${phase.round}/${selected?.rounds ?? ""}` : "MARIA",
            trailing: phase.kind === "work" ? "GO" : phase.kind === "rest" ? "REPOS" : "RUN"
          }
        }).catch(() => {});
      }
    }
  }

  async function finishWorkout() {
    setRunning(false); setPaused(false); deadlineRef.current = null;
    await Notifications.cancelAllScheduledNotificationsAsync();
    if (liveActivityIdRef.current) {
      await endLiveActivity(liveActivityIdRef.current, {
        state: { title: "BRAVO MARIA !", subtitle: "Séance terminée ♡", status: "TERMINÉ", progress: 1, tintColorHex: "#E77DA8" },
        dismissalPolicy: "default"
      }).catch(() => {});
      liveActivityIdRef.current = null;
    }
    const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK).catch(() => false);
    if (started) await Location.stopLocationUpdatesAsync(LOCATION_TASK);
    const item = { date: new Date().toISOString(), program: selected?.name ?? "Séance", durationSeconds: phasesRef.current.reduce((s,p)=>s+p.seconds,0) };
    const old = JSON.parse((await AsyncStorage.getItem(HISTORY_KEY)) || "[]");
    old.unshift(item);
    await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(old));
    setHistoryCount(old.length);
    setStatus("Bravo Maria, séance terminée ♡");
  }

  const current = phasesRef.current[phaseIndex];
  const clock = `${Math.floor(remaining/60).toString().padStart(2,"0")}:${(remaining%60).toString().padStart(2,"0")}`;

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.container}>
        <Text style={styles.brand}>maria<Text style={{color:"#E77DA8"}}>run</Text> ✿</Text>
        <Text style={styles.subtitle}>TON RYTHME, TA COURSE</Text>
        <View style={styles.hero}><Text style={styles.heroSmall}>BIENVENUE MARIA</Text><Text style={styles.heroTitle}>Chaque foulée{"\n"}te fait avancer.</Text><Text style={styles.heroCopy}>Ton espace running, pensé rien que pour toi ♡</Text></View>

        <Text style={styles.heading}>Créer un fractionné</Text>
        <View style={styles.card}>
          <Field label="Nom du programme" value={name} onChange={setName}/>
          <View style={styles.row}>
            <Field label="Échauffement (min)" value={warm} onChange={setWarm} numeric/>
            <Field label="Effort (sec)" value={work} onChange={setWork} numeric/>
          </View>
          <View style={styles.row}>
            <Field label="Récupération (sec)" value={rest} onChange={setRest} numeric/>
            <Field label="Nombre de tours" value={rounds} onChange={setRounds} numeric/>
          </View>
          <Field label="Retour au calme (min)" value={cool} onChange={setCool} numeric/>
          <Action title="Enregistrer le programme" onPress={saveProgram}/>
        </View>

        <Text style={styles.heading}>Mes programmes</Text>
        {programs.length === 0 ? <Text style={styles.muted}>Crée ton premier entraînement juste au-dessus.</Text> :
          programs.map(p => <TouchableOpacity key={p.id} style={[styles.program, selected?.id===p.id && styles.selected]} onPress={()=>setSelected(p)}>
            <View style={{flex:1}}><Text style={styles.programName}>{p.name}</Text><Text style={styles.muted}>{p.rounds} tours · {p.work}s effort / {p.rest}s récup</Text></View><Text style={styles.pick}>{selected?.id===p.id ? "CHOISI ✓" : "CHOISIR"}</Text>
          </TouchableOpacity>)}

        <Text style={styles.heading}>Séance en cours</Text>
        <View style={styles.card}>
          <Text style={styles.phase}>{current?.title ?? status}</Text>
          <Text style={styles.clock}>{running ? clock : "00:00"}</Text>
          <Text style={styles.muted}>{current?.round ? `Tour ${current.round}` : status}</Text>
          {!running ? <Action title={selected ? "Démarrer ma séance" : "Choisis un programme"} disabled={!selected} onPress={startWorkout}/> :
            <View style={styles.row}><Action title={paused ? "Reprendre" : "Pause"} onPress={pauseWorkout}/><Action title="Terminer" secondary onPress={finishWorkout}/></View>}
        </View>
        <View style={styles.card}>
          <Text style={styles.programName}>Suivi de la séance</Text>
          <Text style={styles.muted}>{gpsStatus}</Text>
          <Text style={styles.muted}>Historique enregistré : {historyCount} séance(s)</Text>
          <Text style={styles.note}>Les notifications servent actuellement de consignes de secours sur écran verrouillé. Le widget de séance (Activité en direct Apple) sera ajouté dans une prochaine version native.</Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function Field({label,value,onChange,numeric=false}:{label:string;value:string;onChange:(v:string)=>void;numeric?:boolean}) {
  return <View style={{flex:1,marginBottom:12}}><Text style={styles.label}>{label}</Text><TextInput value={value} onChangeText={onChange} keyboardType={numeric?"number-pad":"default"} style={styles.input}/></View>;
}
function Action({title,onPress,secondary=false,disabled=false}:{title:string;onPress:()=>void;secondary?:boolean;disabled?:boolean}) {
  return <TouchableOpacity disabled={disabled} onPress={onPress} style={[styles.button,secondary&&styles.buttonSecondary,disabled&&{opacity:.4}]}><Text style={[styles.buttonText,secondary&&{color:"#A64E78"}]}>{title}</Text></TouchableOpacity>;
}
const styles = StyleSheet.create({
  safe:{flex:1,backgroundColor:"#FFF9FC"},container:{padding:20,paddingBottom:50},
  brand:{fontSize:30,fontWeight:"900",letterSpacing:-1,color:"#30283A"},subtitle:{fontSize:10,letterSpacing:2,color:"#948694",marginTop:1,marginBottom:18},
  hero:{backgroundColor:"#E991B4",borderRadius:24,padding:22,marginBottom:24},
  heroSmall:{fontSize:11,color:"#FFF",fontWeight:"800",letterSpacing:1.5},heroTitle:{fontSize:30,lineHeight:34,color:"#FFF",fontWeight:"900",marginVertical:10},heroCopy:{color:"#FFF",fontSize:13},
  heading:{fontSize:19,fontWeight:"900",color:"#30283A",marginTop:12,marginBottom:12},
  card:{backgroundColor:"#FFF",borderColor:"#F0DCE6",borderWidth:1,borderRadius:20,padding:16,marginBottom:12},
  row:{flexDirection:"row",gap:10},label:{fontSize:11,color:"#8A8190",fontWeight:"800",marginBottom:6},
  input:{backgroundColor:"#FFFAFC",borderColor:"#F0DCE6",borderWidth:1,borderRadius:11,padding:11,color:"#30283A",fontSize:15},
  button:{backgroundColor:"#E77DA8",borderRadius:13,padding:14,alignItems:"center",justifyContent:"center",flex:1,marginTop:6},
  buttonSecondary:{backgroundColor:"#F9EAF1"},buttonText:{color:"#FFF",fontWeight:"900"},
  program:{backgroundColor:"#FFF",borderWidth:1,borderColor:"#F0DCE6",borderRadius:15,padding:14,marginBottom:9,flexDirection:"row",alignItems:"center"},
  selected:{borderColor:"#E77DA8",backgroundColor:"#FFF5F9"},programName:{fontSize:15,fontWeight:"900",color:"#30283A"},pick:{fontSize:10,color:"#C25E8A",fontWeight:"900"},
  muted:{fontSize:12,color:"#8A8190",marginTop:5},phase:{fontSize:13,color:"#C25E8A",fontWeight:"900",letterSpacing:1,textAlign:"center",textTransform:"uppercase"},
  clock:{fontSize:64,fontWeight:"900",letterSpacing:-3,textAlign:"center",color:"#30283A",marginVertical:6},
  note:{fontSize:11,color:"#A18E9B",lineHeight:16,marginTop:12}
});

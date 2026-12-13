"use client";
import { useThree, type ThreeEvent } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { AvatarLook, Goal, Measures, MuscleId, Sex } from "@/lib/types";
import type { HumanPackage } from "./hf/runtime";
import { HumanAvatar, MUSCLES, NEUTRAL, UNI, applySetup, baseConfig, cfgOf, fit, loadPkg, makeSetup, paintSkin, scaleTo, type Params, type Setup } from "./engine";

export interface RealProps {
  sex: Sex;
  look: AvatarLook;
  heightCm: number;
  /** Mensurations affichées (sans projection). */
  target: Measures;
  /** Projection : on ajuste départ et arrivée une fois, puis on interpole avec t. */
  proj?: { from: Measures; to: Measures; t: number; goal: Goal } | null;
  /** Silhouette objectif en transparence. */
  ghost?: Measures | null;
  muscles?: boolean;
  selected?: MuscleId | null;
  onSelect?: (id: MuscleId) => void;
  onState?: (s: "ready" | "error", msg?: string) => void;
}

const ghostMat = new THREE.MeshBasicMaterial({ color: "#39ff88", transparent: true, opacity: 0.13, depthWrite: false, side: THREE.DoubleSide });
const CACHE = new Map<string, Params>();
const key = (m: Measures) => [m.chest, m.waist, m.hips, m.thigh, m.arm].map((v) => v.toFixed(1)).join("|");

export default function RealBody(p: RealProps) {
  const { gl, scene } = useThree();
  const [pkg, setPkg] = useState<HumanPackage | null>(null);
  const onState = useRef(p.onState);
  useEffect(() => { onState.current = p.onState; });
  useEffect(() => {
    let off = false;
    loadPkg().then((k) => { if (!off) setPkg(k); }).catch((e) => { console.warn("Avatar réaliste indisponible", e); onState.current?.("error", "chargement : " + String((e as Error)?.message ?? e)); });
    return () => { off = true; };
  }, []);
  useEffect(() => {
    const pm = new THREE.PMREMGenerator(gl), env = pm.fromScene(new RoomEnvironment(), 0.04).texture, prev = scene.environment;
    // eslint-disable-next-line react-hooks/immutability
    scene.environment = env; scene.environmentIntensity = 0.5;
    return () => { scene.environment = prev; env.dispose(); pm.dispose(); };
  }, [gl, scene]);

  const small = typeof window !== "undefined" && Math.min(window.innerWidth, window.innerHeight) < 700;
  const av = useMemo(() => { if (!pkg) return null; const a = new HumanAvatar(pkg); a.textureSize = small ? "1k" : "2k"; a.normalMaps = false; paintSkin(a.skinMat); return a; }, [pkg, small]);
  const gh = useMemo(() => { if (!pkg) return null; const a = new HumanAvatar(pkg); a.textureSize = "1k"; a.normalMaps = false; a.body.material = ghostMat; a.body.renderOrder = 5; return a; }, [pkg]);
  useEffect(() => () => { av?.dispose(); gh?.dispose(); }, [av, gh]);

  const { sex, look, heightCm } = p;
  const setupKey = `${sex}|${look.skin}|${look.hair}|${look.hairColor}|${look.top}|${look.bottom}|${Math.round(heightCm)}`;
  const st = useMemo<Setup | null>(() => {
    if (!pkg || !av) return null;
    try {
      const s = makeSetup(pkg, av, baseConfig(sex, look, heightCm), look, setupKey);
      applySetup(av, s);
      return s;
    } catch (e) { console.warn(e); setTimeout(() => onState.current?.("error", "préparation : " + String((e as Error)?.message ?? e))); return null; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pkg, av, setupKey]);
  useEffect(() => { UNI.uTop.value.set(look.topColor); UNI.uBot.value.set(look.bottomColor); UNI.uShoe.value.set(look.shoeColor); }, [look.topColor, look.bottomColor, look.shoeColor]);

  // Ajustements mémorisés (le calcul prend quelques centaines de ms)
  const fitM = (m: Measures, start: Params = NEUTRAL, free = [0, 1, 2, 3, 4, 5]) => {
    if (!pkg || !st) return NEUTRAL;
    const k = `${st.key}|${key(m)}|${free.join("")}|${start.map((v) => v.toFixed(2)).join(",")}`;
    let r = CACHE.get(k);
    if (!r) { r = fit(pkg, st, m, heightCm, start, free); CACHE.set(k, r); }
    return r;
  };
  const from = p.proj?.from ?? p.target, to = p.proj?.to, goal = p.proj?.goal;
  const kFrom = key(from), kTo = to ? key(to) : "", kGhost = p.ghost ? key(p.ghost) : "", ghostM = p.ghost;
  const free = goal === "muscle" ? [1, 2, 4, 5] : [0, 2, 3, 4];
  /* eslint-disable react-hooks/exhaustive-deps */
  const pFrom = useMemo(() => fitM(from), [st, kFrom]);
  const pTo = useMemo(() => (to ? fitM(to, pFrom, free) : null), [st, pFrom, kTo, goal]);
  const pGhost = useMemo(() => (ghostM ? (kGhost === kTo ? pTo : fitM(ghostM, pFrom, free)) : null), [st, pFrom, pTo, kGhost, goal]);
  /* eslint-enable react-hooks/exhaustive-deps */
  const t = p.proj?.t ?? 0;
  const shown = useMemo(() => (pTo ? pFrom.map((v, i) => v + (pTo[i] - v) * t) : pFrom), [pFrom, pTo, t]);

  // Mise à jour du maillage (une seule à la fois, la dernière demande gagne)
  const [ready, setReady] = useState(false);
  const busy = useRef(false), want = useRef<Params | null>(null);
  useEffect(() => {
    if (!av || !st) return;
    want.current = shown;
    if (busy.current) return;
    busy.current = true;
    (async () => {
      try {
        while (want.current) { const q = want.current; want.current = null; await av.setConfig(cfgOf(st.base, q)); scaleTo(av, heightCm); }
        setReady(true); onState.current?.("ready");
      } catch (e) { console.warn(e); onState.current?.("error", "forme : " + String((e as Error)?.message ?? e)); }
      busy.current = false;
    })();
  }, [av, st, shown, heightCm]);
  useEffect(() => {
    if (!gh || !st || !pGhost) return;
    gh.setConfig(cfgOf(st.base, pGhost)).then(() => {
      gh.group.traverse((o) => { if ((o as THREE.Mesh).isMesh && o !== gh.body) o.visible = false; });
      gh.body.material = ghostMat; scaleTo(gh, heightCm);
    }).catch(() => {});
  }, [gh, st, pGhost, heightCm]);

  useEffect(() => { UNI.uShow.value = p.muscles ? 1 : 0; UNI.uSel.value = p.selected ? MUSCLES.indexOf(p.selected) + 1 : -1; }, [p.muscles, p.selected]);

  const click = (e: ThreeEvent<MouseEvent>) => {
    if (!p.onSelect || !av || e.delta > 6 || !e.face || e.object !== av.body) return;
    const v = Math.round(av.body.geometry.getAttribute("aReg")?.getX(e.face.a) ?? 0);
    if (v > 0) { e.stopPropagation(); p.onSelect(MUSCLES[v - 1]); }
  };
  if (!av || !ready) return null;
  return (
    <group>
      <primitive object={av.group} onClick={click} />
      {gh && p.ghost && <primitive object={gh.group} />}
    </group>
  );
}

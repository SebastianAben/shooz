"use client";

import { useEffect, useRef } from "react";
import type { ThemeId } from "@/contracts/game";
import type { SkinDefinition } from "@/contracts/skins";
import { mountLocker } from "@/engine/locker/player";
import { useDevicePixelRatio } from "@/components/tabs/LockerRoomCanvas";

/** The smallest Locker Room the engine draws, and where the seated player's head is in it. */
const ROOM = { width: 168, height: 234 };
const HEAD = { x: 95, y: 96 };
/** Art rows that should fit the frame: head to waist. */
const ROWS = 79;

/** The player in the equipped skin, cut out of the Locker Room at whole device pixels. */
export function SkinPortrait({
  skin,
  theme,
  reducedMotion,
}: {
  readonly skin: SkinDefinition;
  readonly theme: ThemeId;
  readonly reducedMotion: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dpr = useDevicePixelRatio();

  useEffect(() => {
    const canvas = canvasRef.current;
    const box = canvas?.parentElement;
    if (!canvas || !box) return;
    let room: ReturnType<typeof mountLocker> | null = null;
    const measure = () => {
      const { width, height } = box.getBoundingClientRect();
      const scale = Math.max(1, Math.round((height * dpr) / ROWS));
      canvas.style.width = `${(ROOM.width * scale) / dpr}px`;
      canvas.style.height = `${(ROOM.height * scale) / dpr}px`;
      canvas.style.left = `${Math.round((width * dpr) / 2 - HEAD.x * scale) / dpr}px`;
      canvas.style.top = `${-(HEAD.y * scale) / dpr}px`;
      return { width: ROOM.width * scale, height: ROOM.height * scale, dpr: 1, theme, reduced: reducedMotion };
    };
    try {
      room = mountLocker(canvas, [skin], skin.id, measure());
    } catch (error) {
      // No canvas support: the name of the skin stands next to the frame.
      console.warn("Portrait unavailable", error);
      return;
    }
    const mounted = room;
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(() => mounted.update(measure())) : null;
    observer?.observe(box);
    return () => {
      observer?.disconnect();
      mounted.dispose();
    };
  }, [skin, theme, reducedMotion, dpr]);

  return <canvas ref={canvasRef} aria-hidden="true" />;
}

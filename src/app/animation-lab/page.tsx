import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AnimationLabView } from "@/prototypes/animation-lab/AnimationLabView";
import { ProductionClipInspector } from "@/prototypes/animation-lab/ProductionClipInspector";
import { devToolsAllowed } from "@/server/devTools";

export const metadata: Metadata = {
  title: "Animation Lab — Shooz",
};

export default function AnimationLabPage() {
  if (!devToolsAllowed()) notFound();
  return (
    <div className="h-dvh overflow-y-auto overscroll-contain">
      <AnimationLabView />
      <div className="px-[max(0.75rem,env(safe-area-inset-left))] pb-6">
        <ProductionClipInspector />
      </div>
    </div>
  );
}

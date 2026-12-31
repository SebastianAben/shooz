"use client";

import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { AccountProfile } from "@/contracts/account";
import { GOAL_TIERS, type ThemeId } from "@/contracts/game";
import type { SkinDefinition } from "@/contracts/skins";
import { yearRound } from "@/components/tabs/festiveSkins";
import { amount } from "@/components/tabs/gachaText";
import { DivisionBadge } from "@/components/ranked/DivisionBadge";
import { getDivisionMeta } from "@/components/ranked/rankedText";
import { useDevicePixelRatio } from "@/components/tabs/LockerRoomCanvas";
import { PANEL_QUERY } from "@/components/tabs/lockerRoomView";
import { isHigherDivision } from "@/engine/ranked/ladder";
import { GOAL_TIER_TOKENS, SKIN_RARITY_TOKENS } from "@/ui/tokens";
import { SkinPortrait } from "./SkinPortrait";
import { SkinShirt } from "./SkinShirt";
import type { AccountController } from "./useAccount";

export interface ProfilePageProps {
  readonly account: AccountController;
  readonly getProfile: () => Promise<AccountProfile>;
  readonly skins: readonly SkinDefinition[];
  readonly equippedSkin: SkinDefinition;
  readonly ownedSkinIds: readonly string[] | null;
  readonly theme: ThemeId;
  readonly reducedMotion: boolean;
  readonly onBack: () => void;
  readonly onToast: (text: string) => void;
}

function subscribePanel(onChange: () => void): () => void {
  const query = window.matchMedia?.(PANEL_QUERY);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
}

function Stat({ label, value, color }: { readonly label: string; readonly value: number | null | undefined; readonly color?: string }) {
  return (
    <div className="profile__stat">
      <dt>{label}</dt>
      <dd className="font-display text-display-2 tabular" style={color ? { color } : undefined}>
        {typeof value === "number" ? amount(value) : "–"}
      </dd>
    </div>
  );
}

export function ProfilePage({
  account,
  getProfile,
  skins,
  equippedSkin,
  ownedSkinIds,
  theme,
  reducedMotion,
  onBack,
  onToast,
}: ProfilePageProps) {
  const dpr = useDevicePixelRatio();
  const isWide = useSyncExternalStore(subscribePanel, () => window.matchMedia?.(PANEL_QUERY).matches ?? false, () => false);
  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [failed, setFailed] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const load = useCallback(
    () => getProfile().then((next) => { setProfile(next); setFailed(false); }, () => setFailed(true)),
    [getProfile]
  );
  useEffect(() => {
    void load();
  }, [load]);

  const leave = async (action: () => Promise<void>) => {
    setLeaving(true);
    try {
      await action();
    } catch {
      onToast("You are still signed in. The server could not be reached.");
      setLeaving(false);
    }
  };

  const badges = [...(profile?.ranked?.badges ?? [])].sort((a, b) => (isHigherDivision(a.division, b.division) ? -1 : 1));
  const rarity = SKIN_RARITY_TOKENS[equippedSkin.rarity];
  const owns = (skin: SkinDefinition) => ownedSkinIds?.includes(skin.id) ?? false;
  const collection = [...skins.filter(owns), ...skins.filter((skin) => !owns(skin))];
  const festiveOwned = skins.filter((skin) => skin.isSeasonalChristmas && owns(skin)).length;
  const mostGoals = Math.max(1, ...GOAL_TIERS.map((tier) => profile?.goals[tier] ?? 0));

  return (
    <section className="profile" aria-labelledby="profile-title">
      <button
        type="button"
        onClick={onBack}
        aria-label="Back to main menu"
        data-sfx="tap"
        className="profile__back tactile-press inline-flex h-11 items-center gap-1.5 rounded-control border border-line-strong bg-raised px-3 text-sm font-semibold text-fg"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        Back
      </button>

      <div className="profile__card notch-panel">
        <div className="profile__photo" style={{ borderColor: rarity.colorVar }}>
          <SkinPortrait skin={equippedSkin} theme={theme} reducedMotion={reducedMotion} />
        </div>
        <div className="grid min-w-0 content-start gap-0.5">
          <h2 id="profile-title" className="profile__name font-display text-gold">
            {account.displayName ?? "Player"}
          </h2>
          <p className="text-sm font-semibold text-fg">
            <span style={{ color: rarity.colorVar }}>
              <span aria-hidden="true">{rarity.glyph}</span> {equippedSkin.rarity}
            </span>{" "}
            {equippedSkin.name}
          </p>
          <p className="text-sm text-fg-secondary">
            {profile
              ? `Playing since ${new Date(profile.playingSinceIso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`
              : "\u00a0"}
          </p>
          <button
            type="button"
            onClick={() => account.openSheet("name")}
            data-sfx="tap"
            className="tactile-press -mb-2 min-h-11 justify-self-start text-sm font-semibold text-fg-secondary underline underline-offset-4 hover:text-fg"
          >
            Change name
          </button>
        </div>
      </div>

      <div className="profile__main">
        {failed ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border border-line bg-surface p-3 text-sm font-semibold text-fg">
            Your numbers could not be loaded.
            <button type="button" onClick={() => void load()} className="btn btn-secondary">
              <span className="btn-face h-11 px-4 text-sm">Try again</span>
            </button>
          </div>
        ) : null}
        <dl className="profile__stats" aria-busy={!profile && !failed}>
          <Stat label="Daily streak" value={profile?.streak.current} color="var(--shooz-gold)" />
          <Stat label="Best streak" value={profile?.streak.best} />
          <Stat label="Matches" value={profile?.matchesPlayed} />
          <Stat label="Best Daily" value={profile?.bestDailyScore} color="var(--shooz-gold)" />
          <Stat label="Best Casual" value={profile?.bestCasualScore} color="var(--shooz-emerald)" />
        </dl>

        {profile?.ranked ? (
          <div className="profile__box" data-testid="profile-ranked">
            <h3>
              Ranked
              <span className="tabular text-fg">
                {amount(profile.ranked.matchesPlayed)} {profile.ranked.matchesPlayed === 1 ? "match" : "matches"}
              </span>
            </h3>
            <div className="flex items-center gap-3">
              <DivisionBadge division={profile.ranked.division} size={48} className="shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="text-base font-semibold text-fg">{getDivisionMeta(profile.ranked.division).label}</p>
                {isHigherDivision(profile.ranked.bestDivision, profile.ranked.division) ? (
                  <p className="text-sm text-fg-secondary">Best: {getDivisionMeta(profile.ranked.bestDivision).label}</p>
                ) : null}
              </div>
              <p className="shrink-0 text-right text-xs font-semibold text-fg-secondary">
                Rating
                <span className="tabular block font-display text-display-2 font-normal text-gold">{amount(profile.ranked.rating)}</span>
              </p>
            </div>
            {badges.length > 0 ? (
              <ul aria-label="Weekly badges" className="mt-3 flex flex-wrap gap-x-4 gap-y-2 border-t border-line pt-3">
                {badges.map(({ division, weeks }) => (
                  <li key={division} title={getDivisionMeta(division).label} className="flex items-center gap-1.5">
                    <DivisionBadge division={division} size={32} />
                    <span className="sr-only">{getDivisionMeta(division).label}: </span>
                    <span className="tabular text-sm font-semibold text-fg">×{amount(weeks)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <div className="profile__box">
          <h3>Goals scored</h3>
          <dl className="grid">
            {GOAL_TIERS.map((tier) => {
              const token = GOAL_TIER_TOKENS[tier];
              const goals = profile?.goals[tier];
              return (
                <div key={tier} className="profile__goal">
                  <dt>{token.shortLabel}</dt>
                  <dd>
                    <span aria-hidden="true" className="profile__bar">
                      <i style={{ width: `${(100 * (goals ?? 0)) / mostGoals}%`, background: token.colorVar }} />
                    </span>
                    <span className="tabular min-w-9 text-right">{goals === undefined ? "–" : amount(goals)}</span>
                  </dd>
                </div>
              );
            })}
          </dl>
        </div>

        <div className="profile__box">
          <h3>
            Collection
            {ownedSkinIds ? (
              <span className="tabular text-fg">
                {yearRound(skins).filter(owns).length} of {yearRound(skins).length}
                {festiveOwned > 0 ? ` + ${festiveOwned} Christmas` : null}
              </span>
            ) : null}
          </h3>
          <ul className="profile__shirts">
            {collection.map((skin) => (
              <SkinShirt key={skin.id} skin={skin} dpr={dpr} size={isWide ? 2 : 1.5} owned={owns(skin)} />
            ))}
          </ul>
        </div>
      </div>

      <div className="profile__actions">
        <button type="button" disabled={leaving} onClick={() => void leave(account.signOut)} className="tactile-press">
          Sign out <span className="font-normal text-fg-muted">This device</span>
        </button>
        <button type="button" disabled={leaving} onClick={() => void leave(account.signOutEverywhere)} className="tactile-press">
          Sign out everywhere
        </button>
        <button type="button" disabled={leaving} onClick={() => account.openSheet("delete")} className="tactile-press text-danger">
          Delete account
        </button>
        <a href="/privacy" className="justify-self-start py-3 text-sm text-fg-secondary underline underline-offset-4">
          Privacy
        </a>
      </div>

    </section>
  );
}
